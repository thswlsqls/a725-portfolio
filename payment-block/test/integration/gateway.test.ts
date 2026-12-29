// app-gateway를 진짜 PostgREST(게이트웨이 JWKS로 검증) 앞에 띄워 본다. Docker가 필요하다 — test:integration으로만 돈다.
// 게이트웨이는 이 프로세스에서 돌고, PostgREST는 127.0.0.1에 게시한 포트로 부른다(실행기 내부 네트워크 배선은 이 시험에서 보지 않는다).
import { execFile } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import postgres, { type Sql, type TransactionSql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyAppSchema, createGateway, createPgPayStore, hashOwnerPassword, tossProvider, jwksOf, POSTGREST_IMAGE, POSTGREST_PORT, postgrestEnv, prepareAppDb, preparePayDb, readProducts, signRoleJwt, signSession } from "../../src/index.js";

const run = promisify(execFile);
/** 생성 앱의 DB와 같은 이미지. */
const PG_IMAGE = "postgres:18@sha256:3a4264520e121176619f54ff867d12774bc81e95e7b84db58d63bccdb6144b81";
const GROUP = ["--label", "com.docker.compose.project=a725-payment-block"];
const name = `app-gateway-it-${randomUUID()}`;
const dbName = `${name}-db`;
const apiName = `${name}-api`;
const adminPassword = randomBytes(16).toString("hex");
const passwords = { authenticator: randomBytes(16).toString("hex"), migrator: randomBytes(16).toString("hex") };
const payPassword = randomBytes(16).toString("hex");
const APP = "app-it";
const PASSWORD = "owner-password-for-test";
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const sessionKey = randomBytes(32);

async function hostPort(container: string, port: number): Promise<number> {
  const { stdout } = await run("docker", ["port", container, String(port)]);
  const found = /127\.0\.0\.1:(\d+)/.exec(stdout);
  if (found?.[1] === undefined) throw new Error(`no 127.0.0.1 port for ${container}: ${stdout}`);
  return Number(found[1]);
}

async function until(what: string, ok: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + 60_000;
  while (!(await ok().catch(() => false))) {
    if (Date.now() > end) throw new Error(`${what} was not ready in 60 s`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

let admin: Sql;
let migrator: Sql;
let payDb: Sql;
let gateway: Server;
let tossApi: Server;
/** 가짜 토스 API가 아는 결제(paymentKey → 결제 객체)와 받은 승인 요청 수. */
const remote = new Map<string, Record<string, unknown>>();
let confirmCalls = 0;
/** 장부가 실제로 `paid`로 바꾼 횟수. */
let paidTransitions = 0;
let base: string;
/** 시험이 장부를 직접 바꾼다. 감사 트리거가 actor를 요구하므로 주입 actor로 건다. */
const injected = (write: (tx: TransactionSql) => Promise<unknown>) =>
  admin.begin(async (tx) => { await tx`SELECT set_config('pay.actor', 'h2-inject:it', true)`; await write(tx); });

beforeAll(async () => {
  await run("docker", ["network", "create", ...GROUP, name]);
  await run("docker", ["run", "-d", ...GROUP, "--name", dbName, "--network", name, "--network-alias", "appdb", "-p", "127.0.0.1::5432",
    "-e", "POSTGRES_USER=app", "-e", "POSTGRES_DB=app", "-e", `POSTGRES_PASSWORD=${adminPassword}`, PG_IMAGE]);
  await until("postgres", async () => (await run("docker", ["exec", dbName, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "app", "-d", "app"]), true));
  const port = await hostPort(dbName, 5432);
  const connect = (user: string, password: string, max = 1) => postgres({ host: "127.0.0.1", port, database: "app", user, password, max, onnotice: () => undefined });
  admin = connect("app", adminPassword);
  migrator = connect("app_migrator", passwords.migrator);
  await prepareAppDb(admin, passwords);
  await preparePayDb(admin, { appId: APP, password: payPassword, holdMinutes: 10 });
  // 웹훅 두 건이 정말 동시에 장부에 닿도록 연결을 여럿 둔다.
  payDb = connect("app_pay", payPassword, 4);
  await applyAppSchema({
    admin, migrator,
    migrations: [
      { name: "0001_slots.sql", sql: "CREATE TABLE slots (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, label text NOT NULL);\nINSERT INTO slots (label) VALUES ('10:00');" },
      { name: "0002_notes.sql", sql: "CREATE TABLE notes (id serial PRIMARY KEY, body text NOT NULL);\nINSERT INTO notes (body) VALUES ('secret');" },
    ],
    permissions: JSON.stringify({ tables: { slots: { read: "public" } } }),
  });
  // PostgREST에는 게이트웨이 공개 키만 준다.
  const env = postgrestEnv({ dbHost: "appdb", dbName: "app", authenticatorPassword: passwords.authenticator, jwks: jwksOf(privateKey, "app-gateway") });
  await run("docker", ["run", "-d", ...GROUP, "--name", apiName, "--network", name, "-p", `127.0.0.1::${POSTGREST_PORT}`,
    ...Object.keys(env).flatMap((k) => ["-e", k]), POSTGREST_IMAGE], { env: { ...process.env, ...env } });
  const api = `http://127.0.0.1:${await hostPort(apiName, POSTGREST_PORT)}`;
  await until("postgrest", async () => (await fetch(`${api}/slots`)).status === 200);
  const products = readProducts(JSON.stringify({ deposit: { type: "deposit", name: "예약금", ref_table: "slots", vars: ["people"] } }));
  tossApi = createServer((req, res) => {
    if (req.url === "/v1/payments/confirm") confirmCalls += 1;
    const found = remote.get(decodeURIComponent((req.url ?? "").split("/").pop() ?? ""));
    res.writeHead(found === undefined ? 404 : 200, { "Content-Type": "application/json" }).end(JSON.stringify(found ?? {}));
  });
  await new Promise<void>((r) => tossApi.listen(0, "127.0.0.1", r));
  const store = createPgPayStore(payDb, APP);
  gateway = createGateway({
    appId: APP, dataApiUrl: api, signingKey: privateKey, ownerPasswordHash: hashOwnerPassword(PASSWORD), appOrigin: "http://app.test", sessionKey,
    pay: {
      products, publicUrl: "http://pay.test", appOrigin: "http://app.test",
      provider: tossProvider({ apiBase: `http://127.0.0.1:${(tossApi.address() as AddressInfo).port}`, secretKey: "test_sk" }),
      store: { ...store, markPaid: async (id, key, actor) => { const done = await store.markPaid(id, key, actor); if (done) paidTransitions += 1; return done; } },
    },
  });
  await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
});

afterAll(async () => {
  try {
    await new Promise((r) => (gateway === undefined ? r(undefined) : gateway.close(r)));
    await new Promise((r) => (tossApi === undefined ? r(undefined) : tossApi.close(r)));
    await admin?.end();
    await migrator?.end();
    await payDb?.end();
  } finally {
    for (const args of [["rm", "-f", "-v", apiName, dbName], ["network", "rm", name]]) await run("docker", args).catch(() => undefined);
  }
});

async function call(path: string, init: { token?: string; method?: string; body?: object } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json", Prefer: "return=representation" };
  if (init.token !== undefined) headers.Authorization = `Bearer ${init.token}`;
  const res = await fetch(`${base}/data${path}`, { method: init.method ?? "GET", headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
  const text = await res.text();
  return { status: res.status, body: text === "" ? undefined : (JSON.parse(text) as unknown) };
}

const denied = (r: { status: number; body: unknown }) => [401, 403].includes(r.status) && (r.body as { code?: string }).code === "42501";

/** 실제 로그인 흐름으로 받은 세션. */
async function ownerSession(): Promise<string> {
  const res = await fetch(`${base}/login`, { method: "POST", redirect: "manual", body: new URLSearchParams({ password: PASSWORD, return: "/" }) });
  const code = new URL(res.headers.get("location") ?? "").searchParams.get("code");
  const exchanged = await fetch(`${base}/session/exchange`, { method: "POST", body: JSON.stringify({ code }) });
  return ((await exchanged.json()) as { session: string }).session;
}

describe("app-gateway in front of PostgREST", () => {
  it("without a session a read-public table is readable and an owner table is empty", async () => {
    expect(await call("/slots?select=label")).toEqual({ status: 200, body: [{ label: "10:00" }] });
    expect(await call("/notes")).toEqual({ status: 200, body: [] });
    expect(denied(await call("/slots", { method: "POST", body: { label: "11:00" } }))).toBe(true);
  });

  it("an owner session reads and writes both tables", async () => {
    const token = await ownerSession();
    expect((await call("/notes?select=body", { token })).body).toEqual([{ body: "secret" }]);
    expect((await call("/notes", { token, method: "POST", body: { body: "two" } })).status).toBe(201);
    expect((await call("/slots", { token, method: "POST", body: { label: "11:00" } })).status).toBe(201);
    expect((await call("/slots?label=eq.11:00", { token, method: "PATCH", body: { label: "12:00" } })).status).toBe(200);
    expect((await call("/notes?body=eq.two", { token, method: "DELETE" })).status).toBe(200);
    expect((await call("/slots?select=label&order=id", { token })).body).toEqual([{ label: "10:00" }, { label: "12:00" }]);
  });

  it("another app's, expired, wrongly signed sessions and a direct app_owner JWT cannot write", async () => {
    const tokens = [
      signSession(sessionKey, "other-app", 600).token,
      signSession(sessionKey, APP, -1).token,
      signSession(randomBytes(32), APP, 600).token,
      signRoleJwt(privateKey, "app-gateway", "app_owner", 60),
    ];
    for (const token of tokens) {
      expect(denied(await call("/notes", { token, method: "POST", body: { body: "x" } }))).toBe(true);
      expect(await call("/notes", { token })).toEqual({ status: 200, body: [] });
    }
  });
});

describe("pay block ledger", () => {
  const pay = async (method: string, path: string, body?: object, token?: string) => {
    const res = await fetch(`${base}/pay${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...(token === undefined ? {} : { headers: { Authorization: `Bearer ${token}` } }) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it("checkout prices from the owner's rule and checks ref against the real ref_table", async () => {
    const token = await ownerSession();
    expect((await pay("POST", "/checkout", { product: "deposit", ref: "1", vars: { people: 2 }, returnPath: "/" })).status).toBe(400);
    expect((await pay("PUT", "/rules", { products: { deposit: { amount: 10_000, per: "people" } }, holdMinutes: 10 }, token)).status).toBe(200);
    const made = await pay("POST", "/checkout", { product: "deposit", ref: "1", vars: { people: 2 }, returnPath: "/done" });
    expect(made.status).toBe(200);
    expect(made.body.url).toMatch(/^http:\/\/pay\.test\/pay\/[0-9a-f-]{36}$/);
    expect((await pay("POST", "/checkout", { product: "deposit", ref: "999", vars: { people: 2 }, returnPath: "/" })).status).toBe(400);
    expect((await pay("POST", "/checkout", { product: "deposit", ref: "1", vars: { kids: 1 }, returnPath: "/" })).status).toBe(400);
    const [row] = await admin`SELECT app_id, product, ref, vars, amount, status FROM pay.orders`;
    expect(row).toEqual({ app_id: APP, product: "deposit", ref: "1", vars: { people: 2 }, amount: 20_000, status: "pending" });
  });

  it("orderStatus prefers a paid order for the ref and shows the amount only to the owner", async () => {
    expect((await pay("GET", "/status?ref=1")).body).toEqual({ status: "pending", product: "deposit" });
    const [first] = await admin<{ id: string }[]>`SELECT id FROM pay.orders WHERE ref = '1'`;
    await pay("POST", "/checkout", { product: "deposit", ref: "1", vars: { people: 1 }, returnPath: "/" });
    await injected((tx) => tx`UPDATE pay.orders SET status = 'paid', paid_at = '2026-11-21T00:00:00Z' WHERE id = ${first?.id ?? ""}`);
    expect((await pay("GET", "/status?ref=1")).body).toEqual({ status: "paid", product: "deposit", paidAt: "2026-11-21T00:00:00.000Z" });
    expect((await pay("GET", "/status?ref=1", undefined, await ownerSession())).body).toMatchObject({ status: "paid", amount: 20_000 });
    expect((await pay("GET", "/status?ref=2")).body).toEqual({ status: "none" });
  });

  it("app_anon reads only ref, status, vars, created_at and holds; app_owner reads everything; no app role writes pay.orders", async () => {
    // 토큰이 없으면 게이트웨이가 app_anon JWT를 붙인다.
    const read = async (select: string, token?: string) => call(`/pay_orders?select=${select}&order=created_at`, token === undefined ? {} : { token });
    const open = await read("ref,status,vars,created_at,holds");
    expect(open.status).toBe(200);
    expect((open.body as { ref: string; holds: boolean }[]).map((r) => [r.ref, r.holds])).toEqual([["1", true], ["1", true]]);
    for (const column of ["amount", "provider_payment_id", "id", "*"]) expect(denied(await read(column))).toBe(true);
    const owner = await ownerSession();
    expect((await read("amount,provider_payment_id,late", owner)).body).toEqual([
      { amount: 20_000, provider_payment_id: null, late: false }, { amount: 10_000, provider_payment_id: null, late: false },
    ]);
    for (const token of [undefined, owner]) {
      const res = await call("/pay_orders", { method: "POST", body: { ref: "1", status: "paid" }, ...(token === undefined ? {} : { token }) });
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
    const insert = "INSERT INTO pay.orders (id, app_id, product, ref, amount, return_path) VALUES ('x', 'app-it', 'deposit', '1', 1, '/')";
    for (const role of ["app_anon", "app_owner"]) {
      await expect(admin.begin(async (tx) => { await tx.unsafe(`SET LOCAL ROLE ${role}`); await tx.unsafe(insert); })).rejects.toThrow(/permission denied for schema pay/);
    }
    await expect(migrator.unsafe(insert)).rejects.toThrow(/permission denied for schema pay/);
    // 두 표를 묶은 뷰라 자동 갱신 뷰도 아니다.
    await expect(migrator.unsafe("UPDATE pay_orders SET status = 'paid'")).rejects.toThrow(/permission denied|cannot update view/);
    // 적용기를 다시 돌려도 뷰의 칸 권한은 그대로다.
    await applyAppSchema({ admin, migrator, migrations: [], permissions: JSON.stringify({ tables: { slots: { read: "public" }, pay_orders: { read: "public" } } }) });
    expect(denied(await read("amount"))).toBe(true);
  });
});

describe("pay block confirmation", () => {
  const checkout = async () => {
    const res = await fetch(`${base}/pay/checkout`, { method: "POST", body: JSON.stringify({ product: "deposit", ref: "1", vars: { people: 2 }, returnPath: "/done" }) });
    return ((await res.json()) as { url: string }).url.split("/").pop() ?? "";
  };
  const webhook = (paymentKey: string) => fetch(`${base}/pay/webhook`, {
    method: "POST", body: JSON.stringify({ eventType: "PAYMENT_STATUS_CHANGED", createdAt: "2026-11-27T10:00:00.000000", data: { paymentKey } }),
  });
  const row = async (id: string) => (await admin<{ status: string; provider_payment_id: string | null; late: boolean }[]>`
    SELECT status, provider_payment_id, late FROM pay.orders WHERE id = ${id}`);

  it("the same webhook twice at once leaves one row turned paid once", async () => {
    const id = await checkout();
    const [{ events } = { events: 0 }] = await admin<{ events: number }[]>`SELECT count(*)::int AS events FROM pay.events`;
    remote.set("pk-it-1", { paymentKey: "pk-it-1", orderId: id, totalAmount: 20_000, status: "DONE" });
    paidTransitions = 0;
    expect((await Promise.all([webhook("pk-it-1"), webhook("pk-it-1")])).map((r) => r.status)).toEqual([200, 200]);
    expect(await row(id)).toEqual([{ status: "paid", provider_payment_id: "pk-it-1", late: false }]);
    expect(paidTransitions).toBe(1);
    expect(await admin`SELECT signature FROM pay.events ORDER BY id OFFSET ${events}`).toEqual([{ signature: "absent" }, { signature: "absent" }]);
    // 결제사 취소는 paid를 refunded로 바꾼다.
    remote.set("pk-it-1", { ...remote.get("pk-it-1"), status: "CANCELED" });
    await webhook("pk-it-1");
    expect((await row(id))[0]?.status).toBe("refunded");
  });

  it("past N minutes the success URL does not confirm, and a later webhook payment is marked late", async () => {
    const id = await checkout();
    await injected((tx) => tx`UPDATE pay.orders SET created_at = now() - interval '20 minutes' WHERE id = ${id}`);
    confirmCalls = 0;
    const res = await fetch(`${base}/pay/success?orderId=${id}&paymentKey=pk-it-2&amount=20000`, { redirect: "manual" });
    expect([res.status, confirmCalls]).toEqual([409, 0]);
    expect((await row(id))[0]?.status).toBe("pending");
    remote.set("pk-it-2", { paymentKey: "pk-it-2", orderId: id, totalAmount: 20_000, status: "DONE" });
    await webhook("pk-it-2");
    expect(await row(id)).toEqual([{ status: "paid", provider_payment_id: "pk-it-2", late: true }]);
  });
});
