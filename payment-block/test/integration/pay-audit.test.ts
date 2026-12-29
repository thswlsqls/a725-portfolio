// 결제 장부·규칙 값의 append-only 감사와 웹훅 동시·순서 시나리오. Docker(Postgres)가 필요하다.
// 모의 PG는 웹훅을 스스로 보내지 않는다(`webhookUrl` 없음). 도착 순서는 시험이 게이트웨이에 직접 보내 정한다. 주문은 저장소로 만든다(데이터 API 없음).
import { execFile } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import postgres, { type Sql, type TransactionSql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGateway, createPgMock, createPgPayStore, prepareAppDb, preparePayDb, readProducts, tossProvider, type PayStore } from "../../src/index.js";

const run = promisify(execFile);
/** 생성 앱의 DB와 같은 이미지. */
const PG_IMAGE = "postgres:18@sha256:3a4264520e121176619f54ff867d12774bc81e95e7b84db58d63bccdb6144b81";
const GROUP = ["--label", "com.docker.compose.project=a725-payment-block"];
const name = `pay-audit-it-${randomUUID()}`;
const adminPassword = randomBytes(16).toString("hex");
const payPassword = randomBytes(16).toString("hex");
const APP = "audit-it";
const AMOUNT = 20_000;
const KEYS = { secretKey: "test_sk_audit", clientKey: "test_ck_audit" };
const products = readProducts(JSON.stringify({ deposit: { type: "deposit", name: "예약금", ref_table: "slots" } }));

let admin: Sql;
let payDb: Sql;
/** 연결 하나뿐인 app_pay. 앞 트랜잭션이 건 `pay.actor`가 빈 문자열로 남은 연결을 다시 쓴다. */
let payOne: Sql;
let store: PayStore;
let gateway: string;
let mock: string;
const servers: Server[] = [];

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

beforeAll(async () => {
  await run("docker", ["run", "-d", ...GROUP, "--name", name, "-p", "127.0.0.1::5432", "-e", "POSTGRES_USER=app", "-e", "POSTGRES_DB=app", "-e", `POSTGRES_PASSWORD=${adminPassword}`, PG_IMAGE]);
  const end = Date.now() + 60_000;
  while (!(await run("docker", ["exec", name, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "app", "-d", "app"]).then(() => true, () => false))) {
    if (Date.now() > end) throw new Error("postgres did not start");
    await new Promise((r) => setTimeout(r, 200));
  }
  const port = Number(/127\.0\.0\.1:(\d+)/.exec((await run("docker", ["port", name, "5432"])).stdout)?.[1]);
  const connect = (user: string, password: string, max: number) => postgres({ host: "127.0.0.1", port, database: "app", user, password, max, onnotice: () => undefined });
  admin = connect("app", adminPassword, 1);
  await prepareAppDb(admin, { authenticator: randomBytes(16).toString("hex"), migrator: randomBytes(16).toString("hex") });
  await preparePayDb(admin, { appId: APP, password: payPassword, holdMinutes: 10 });
  // 두 번 불러도 트리거·권한이 그대로다.
  await preparePayDb(admin, { appId: APP, password: payPassword, holdMinutes: 10 });
  payDb = connect("app_pay", payPassword, 4);
  payOne = connect("app_pay", payPassword, 1);
  store = createPgPayStore(payDb, APP);
  await store.setRules({ deposit: { amount: 15_000 } }, 10);
  mock = await listen(createPgMock({ mode: "toss", publicUrl: "http://pg.test", ...KEYS }));
  const gatewayPort = await freePort();
  gateway = `http://127.0.0.1:${gatewayPort}`;
  const provider = tossProvider({ apiBase: mock, secretKey: KEYS.secretKey, clientKey: KEYS.clientKey, windowUrl: `${mock}/toss/window` });
  const server = createGateway({ appId: APP, dataApiUrl: "http://127.0.0.1:9", signingKey: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey, pay: { products, store, provider, publicUrl: gateway, appOrigin: "http://app.test" } });
  servers.push(server);
  await new Promise<void>((r) => server.listen(gatewayPort, "127.0.0.1", r));
}, 600_000);

afterAll(async () => {
  try {
    for (const s of servers) await new Promise((r) => s.close(r));
    await Promise.all([admin?.end(), payDb?.end(), payOne?.end()]);
  } finally {
    await run("docker", ["rm", "-f", "-v", name]).catch(() => undefined);
  }
});

const newOrder = () => store.createOrder({ product: "deposit", ref: "1", vars: {}, amount: AMOUNT, returnPath: "/done" });
/** 결제창 인증까지(토스 IN_PROGRESS). 결제 키를 돌려준다. */
async function authorize(orderId: string): Promise<string> {
  const form = new URLSearchParams({ ...KEYS, orderId, amount: String(AMOUNT), orderName: "예약금", successUrl: `${gateway}/pay/success`, failUrl: `${gateway}/pay/fail` });
  const res = await fetch(`${mock}/toss/window`, { method: "POST", redirect: "manual", body: form });
  return new URL(res.headers.get("location") ?? "").searchParams.get("paymentKey") ?? "";
}
const pgCall = (path: string, body: unknown) => fetch(`${mock}${path}`, {
  method: "POST", headers: { Authorization: `Basic ${Buffer.from(`${KEYS.secretKey}:`).toString("base64")}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
});
/** 성공 주소를 거치지 않고 결제사에서 승인한다(장부는 아직 pending). */
async function approved(orderId: string): Promise<string> {
  const key = await authorize(orderId);
  expect((await pgCall("/v1/payments/confirm", { paymentKey: key, orderId, amount: AMOUNT })).status).toBe(200);
  return key;
}
const hook = (paymentKey: string, status: string, orderId?: string) => fetch(`${gateway}/pay/webhook`, {
  method: "POST", body: JSON.stringify({ eventType: "PAYMENT_STATUS_CHANGED", createdAt: new Date().toISOString(), data: { paymentKey, status, ...(orderId === undefined ? {} : { orderId }) } }),
});
const order = async (id: string) => (await admin<{ status: string; provider_payment_id: string | null }[]>`SELECT status, provider_payment_id FROM pay.orders WHERE id = ${id}`)[0];
const orderAudit = async (id: string) => (await admin<{ op: string; actor: string; status: string }[]>`
  SELECT op, actor, record->>'status' AS status FROM platform.audit_log WHERE table_name = 'pay.orders' AND record->>'id' = ${id} ORDER BY id`).map((r) => [r.op, r.actor, r.status]);
const pgStatus = async (key: string) => ((await (await fetch(`${mock}/_test/records`)).json()) as { payments: { paymentKey: string; status: string }[] }).payments.find((p) => p.paymentKey === key)?.status;

describe("append-only audit", () => {
  it("a price change, a new order and ten concurrent webhooks leave three audit rows with different actors", async () => {
    const [{ last } = { last: 0 }] = await admin<{ last: number }[]>`SELECT coalesce(max(id), 0)::int AS last FROM platform.audit_log`;
    await store.setRules({ deposit: { amount: AMOUNT } }, 10);
    const id = await newOrder();
    const key = await approved(id);
    expect((await Promise.all(Array.from({ length: 10 }, () => hook(key, "DONE")))).map((r) => r.status)).toEqual(Array(10).fill(200));
    const rows = async () => (await admin<{ table_name: string; op: string; actor: string; record: { amount?: number; status?: string }; old_record: { amount?: number } | null }[]>`
      SELECT table_name, op, actor, record, old_record FROM platform.audit_log WHERE id > ${last} ORDER BY id`)
      .map((r) => [r.table_name, r.op, r.actor, r.record.amount, r.record.status, r.old_record?.amount]);
    const three = [
      ["platform.pay_rules", "UPDATE", `owner:${APP}`, AMOUNT, undefined, 15_000],
      ["pay.orders", "INSERT", "checkout", AMOUNT, "pending", undefined],
      ["pay.orders", "UPDATE", "webhook:toss", AMOUNT, "paid", AMOUNT],
    ];
    expect(await rows()).toEqual(three);
    expect(await order(id)).toEqual({ status: "paid", provider_payment_id: key });
    // 값이 바뀌지 않는 UPDATE는 감사 행을 남기지 않는다.
    await store.setRules({ deposit: { amount: AMOUNT } }, 10);
    await payDb.begin(async (tx) => { await tx`SELECT set_config('pay.actor', 'checkout', true)`; await tx`UPDATE pay.orders SET status = status WHERE id = ${id}`; });
    expect(await rows()).toEqual(three);
  });

  it("a write without pay.actor is refused, also on a reused connection where it reads as an empty string", async () => {
    await payOne.begin(async (tx) => { await tx`SELECT set_config('pay.actor', 'checkout', true)`; });
    expect(await payOne`SELECT current_setting('pay.actor', true) AS v`).toEqual([{ v: "" }]);
    const insert = (sql: Sql | TransactionSql) => sql`INSERT INTO pay.orders (id, app_id, product, ref, amount, return_path) VALUES (${randomUUID()}, ${APP}, 'deposit', '1', 1, '/')`;
    await expect(insert(payOne)).rejects.toThrow(/set pay\.actor/);
    await expect(payOne.begin((tx) => tx`UPDATE platform.pay_settings SET hold_minutes = hold_minutes + 1`)).rejects.toThrow(/set pay\.actor/);
    await expect(payOne.begin(async (tx) => { await tx`SELECT set_config('pay.actor', 'anyone', true)`; await insert(tx); })).rejects.toThrow(/set pay\.actor/);
    expect(await admin`SELECT hold_minutes FROM platform.pay_settings`).toEqual([{ hold_minutes: 10 }]);
  });

  it("neither the block role nor the audit owner can update, delete or truncate audit rows", async () => {
    for (const statement of ["UPDATE platform.audit_log SET actor = 'checkout'", "DELETE FROM platform.audit_log", "TRUNCATE platform.audit_log"]) {
      await expect(payDb.unsafe(statement)).rejects.toThrow(/permission denied for table audit_log/);
      await expect(admin.begin(async (tx) => { await tx.unsafe("SET LOCAL ROLE app_audit_owner"); await tx.unsafe(statement); })).rejects.toThrow(/permission denied for table audit_log/);
    }
    await expect(payDb`SELECT 1 FROM platform.audit_log LIMIT 1`).rejects.toThrow(/permission denied for table audit_log/);
    expect(await admin`SELECT rolcanlogin FROM pg_roles WHERE rolname = 'app_audit_owner'`).toEqual([{ rolcanlogin: false }]);
  });

  it("when the audit write fails the ledger change rolls back and the webhook answers 5xx", async () => {
    const id = await newOrder();
    const key = await approved(id);
    await admin`ALTER TABLE platform.audit_log ADD CONSTRAINT audit_down CHECK (false) NOT VALID`;
    try {
      const res = await hook(key, "DONE");
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(await order(id)).toEqual({ status: "pending", provider_payment_id: null });
    } finally {
      await admin`ALTER TABLE platform.audit_log DROP CONSTRAINT audit_down`;
    }
    // 결제사가 다시 보내면 반영된다.
    expect((await hook(key, "DONE")).status).toBe(200);
    expect(await orderAudit(id)).toEqual([["INSERT", "checkout", "pending"], ["UPDATE", "webhook:toss", "paid"]]);
  });
});

describe("toss-style webhook order and concurrency", () => {
  it("a cancel webhook that arrives before the completion webhook leaves the re-read state, never paid", async () => {
    const id = await newOrder();
    const key = await approved(id);
    expect((await pgCall(`/v1/payments/${key}/cancel`, { cancelReason: "손님 요청" })).status).toBe(200);
    expect((await hook(key, "CANCELED")).status).toBe(200);
    expect((await hook(key, "DONE")).status).toBe(200);
    expect([await pgStatus(key), (await order(id))?.status]).toEqual(["CANCELED", "canceled"]);
    expect(await orderAudit(id)).toEqual([["INSERT", "checkout", "pending"], ["UPDATE", "webhook:toss", "canceled"]]);
  });

  it("order X's real payment key sent as order Y's webhook leaves Y untouched with 200 and confirms X", async () => {
    const x = await newOrder();
    const y = await newOrder();
    const key = await approved(x);
    expect((await hook(key, "DONE", y)).status).toBe(200);
    expect(await order(y)).toEqual({ status: "pending", provider_payment_id: null });
    expect(await orderAudit(y)).toEqual([["INSERT", "checkout", "pending"]]);
    expect(await order(x)).toEqual({ status: "paid", provider_payment_id: key });
  });

  it("the success URL approval and webhooks for the same payment at once turn the order paid once", async () => {
    const id = await newOrder();
    const key = await authorize(id);
    const success = fetch(`${gateway}/pay/success?orderId=${id}&paymentKey=${key}&amount=${AMOUNT}`, { redirect: "manual" });
    const [page, ...hooks] = await Promise.all([success, ...Array.from({ length: 5 }, () => hook(key, "DONE"))]);
    expect([page?.status, ...hooks.map((r) => r.status)]).toEqual([303, 200, 200, 200, 200, 200]);
    expect((await hook(key, "DONE")).status).toBe(200);
    expect([await pgStatus(key), await order(id)]).toEqual(["DONE", { status: "paid", provider_payment_id: key }]);
    const audit = await orderAudit(id);
    expect(audit.filter(([op]) => op === "UPDATE")).toHaveLength(1);
    expect(audit[1]?.[2]).toBe("paid");
    expect(await admin`SELECT count(*)::int AS n FROM pay.orders WHERE provider_payment_id = ${key}`).toEqual([{ n: 1 }]);
  });
});

describe("webhook bodies", () => {
  it("an unsigned webhook leaves its row without the body, and the re-read still turns the order paid", async () => {
    const id = await newOrder();
    const key = await approved(id);
    const last = (await admin<{ last: string }[]>`SELECT coalesce(max(id), 0)::text AS last FROM pay.events`)[0]!.last;
    expect((await hook(key, "DONE", id)).status).toBe(200);
    expect(await admin`SELECT provider, signature, body FROM pay.events WHERE id > ${last}::bigint`).toEqual([{ provider: "toss", signature: "absent", body: "" }]);
    expect(await order(id)).toEqual({ status: "paid", provider_payment_id: key });
    // 이 파일의 웹훅은 모두 서명이 없다(provider에 webhookSecret이 없다). 앞 시험들이 남긴 행도 본문이 없다.
    const [all] = await admin<{ rows: number; bodies: number }[]>`SELECT count(*)::int AS rows, count(*) FILTER (WHERE body <> '')::int AS bodies FROM pay.events`;
    expect(all!.rows).toBeGreaterThan(1);
    expect(all!.bodies).toBe(0);
  });
});

describe("app_pay role limits", () => {
  it("an app_pay connection carries the 08 P1 limits, and a statement past 3s is cut with 57014", async () => {
    const show = async (name: string) => (await payOne.unsafe<{ v: string }[]>(`SELECT current_setting('${name}') AS v`))[0]?.v;
    expect(await show("statement_timeout")).toBe("3s");
    expect(await show("idle_in_transaction_session_timeout")).toBe("10s");
    expect(await show("lock_timeout")).toBe("1s");
    expect(await show("transaction_timeout")).toBe("15s");
    await expect(payOne`SELECT pg_sleep(4)`).rejects.toMatchObject({ code: "57014" });
  });

  it("app_pay is capped at 5 connections and holds the reserved-connection privilege through an inheriting grant", async () => {
    const [row] = await admin<{ limit: number; member: boolean; privileges: boolean }[]>`
      SELECT rolconnlimit AS limit, pg_has_role('app_pay', 'pg_use_reserved_connections', 'MEMBER') AS member,
        pg_has_role('app_pay', 'pg_use_reserved_connections', 'USAGE') AS privileges FROM pg_roles WHERE rolname = 'app_pay'`;
    // USAGE는 권한을 물려받았는지다. app_pay는 NOINHERIT라 상속 권한 부여가 없으면 MEMBER만 참이다.
    expect(row).toEqual({ limit: 5, member: true, privileges: true });
  });
});
