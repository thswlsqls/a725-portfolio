// 결제 확정 블록 수용 시험. 모델 실행 없이 브라우저 → 고정 앱 → 결제 페이지 → PG 모의 서버 → 게이트웨이 → 장부를 잇는다.
// 판정은 화면이 아니라 모의 PG 기록(`/_test/records`)과 `pay.orders`를 읽는다(①은 화면도). Docker(Postgres·PostgREST)와 호스트의 playwright-core 크로미움이 필요하다.
// 게이트웨이·모의 PG·고정 앱은 이 프로세스에서 돈다. 실행기 내부 네트워크에서 모의 PG를 띄우는 배선은 이 시험에서 보지 않는다.
import { execFile } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { chromium, type Browser, type Page } from "playwright-core";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyAppSchema, createGateway, createPgMock, createPgPayStore, jwksOf, payApp, POSTGREST_IMAGE, POSTGREST_PORT, postgrestEnv, prepareAppDb, preparePayDb, readProducts,
  stripeProvider, tossProvider,
} from "../../src/index.js";

const run = promisify(execFile);
/** 생성 앱의 DB와 같은 이미지. */
const PG_IMAGE = "postgres:18@sha256:3a4264520e121176619f54ff867d12774bc81e95e7b84db58d63bccdb6144b81";
const GROUP = ["--label", "com.docker.compose.project=a725-payment-block"];
const name = `pay-acceptance-it-${randomUUID()}`;
const passwords = { authenticator: randomBytes(16).toString("hex"), migrator: randomBytes(16).toString("hex") };
const adminPassword = randomBytes(16).toString("hex");
const payPassword = randomBytes(16).toString("hex");
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const products = readProducts(JSON.stringify({ deposit: { type: "deposit", name: "예약금", ref_table: "slots" } }));
const AMOUNT = 15_000;
const KEYS = {
  toss: { secretKey: "test_sk_acceptance", clientKey: "test_ck_acceptance", webhookSecret: "toss-hook-key" },
  stripe: { secretKey: "sk_test_accept", clientKey: "pk_test_acceptance", webhookSecret: "whsec_acceptance" },
} as const;
type Mode = keyof typeof KEYS;

async function hostPort(container: string, port: number): Promise<number> {
  const { stdout } = await run("docker", ["port", container, String(port)]);
  const found = /127\.0\.0\.1:(\d+)/.exec(stdout);
  if (found?.[1] === undefined) throw new Error(`no 127.0.0.1 port for ${container}: ${stdout}`);
  return Number(found[1]);
}

async function until(what: string, ok: () => Promise<boolean>, limitMs = 60_000): Promise<void> {
  const end = Date.now() + limitMs;
  while (!(await ok().catch(() => false))) {
    if (Date.now() > end) throw new Error(`${what} did not happen in ${limitMs} ms`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** 게이트웨이와 모의 PG가 서로의 주소를 알아야 해서 포트를 먼저 정한다. */
async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

const servers: Server[] = [];
const listen = async (server: Server, port: number) => {
  servers.push(server);
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
};

let admin: Sql;
let payDb: Sql;
let browser: Browser;
/** 장부가 주문을 실제로 `paid`로 바꾼 횟수(주문 ID별). */
const paidTimes = new Map<string, number>();
const stacks = {} as Record<Mode, { app: string; gateway: string; mock: string }>;

async function startMode(mode: Mode, dataApi: string): Promise<void> {
  const [app, gateway, mock] = await Promise.all([freePort(), freePort(), freePort()]).then((ports) => ports.map((p) => `http://127.0.0.1:${p}`)) as [string, string, string];
  const keys = KEYS[mode];
  const store = createPgPayStore(payDb, `pay-${mode}`);
  const provider = mode === "toss"
    ? tossProvider({ apiBase: mock, secretKey: keys.secretKey, webhookSecret: keys.webhookSecret, windowUrl: `${mock}/toss/window`, clientKey: keys.clientKey })
    : stripeProvider({ apiBase: mock, secretKey: keys.secretKey, webhookSecret: keys.webhookSecret });
  await listen(createGateway({
    appId: `pay-${mode}`, dataApiUrl: dataApi, signingKey: privateKey, appOrigin: app,
    pay: {
      products, provider, publicUrl: gateway, appOrigin: app,
      store: { ...store, markPaid: async (id, key, actor) => { const done = await store.markPaid(id, key, actor); if (done) paidTimes.set(id, (paidTimes.get(id) ?? 0) + 1); return done; } },
    },
  }), Number(new URL(gateway).port));
  await listen(createPgMock({ mode, publicUrl: mock, webhookUrl: `${gateway}/pay/webhook`, ...keys, ...(mode === "stripe" ? { duplicateEvents: 2 } : {}) }), Number(new URL(mock).port));
  await listen(payApp(gateway), Number(new URL(app).port));
  stacks[mode] = { app, gateway, mock };
}

beforeAll(async () => {
  await run("docker", ["network", "create", ...GROUP, name]);
  await run("docker", ["run", "-d", ...GROUP, "--name", `${name}-db`, "--network", name, "--network-alias", "appdb", "-p", "127.0.0.1::5432",
    "-e", "POSTGRES_USER=app", "-e", "POSTGRES_DB=app", "-e", `POSTGRES_PASSWORD=${adminPassword}`, PG_IMAGE]);
  await until("postgres", async () => (await run("docker", ["exec", `${name}-db`, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "app", "-d", "app"]), true));
  const port = await hostPort(`${name}-db`, 5432);
  const connect = (user: string, password: string, max = 1) => postgres({ host: "127.0.0.1", port, database: "app", user, password, max, onnotice: () => undefined });
  admin = connect("app", adminPassword);
  await prepareAppDb(admin, passwords);
  await preparePayDb(admin, { appId: "pay-toss", password: payPassword, holdMinutes: 30 });
  payDb = connect("app_pay", payPassword, 4);
  const migrator = connect("app_migrator", passwords.migrator);
  await applyAppSchema({
    admin, migrator, permissions: JSON.stringify({ tables: { slots: { read: "public" } } }),
    migrations: [{ name: "0001_slots.sql", sql: "CREATE TABLE slots (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, label text NOT NULL);\nINSERT INTO slots (label) VALUES ('10:00');" }],
  });
  await migrator.end();
  const env = postgrestEnv({ dbHost: "appdb", dbName: "app", authenticatorPassword: passwords.authenticator, jwks: jwksOf(privateKey, "app-gateway") });
  await run("docker", ["run", "-d", ...GROUP, "--name", `${name}-api`, "--network", name, "-p", `127.0.0.1::${POSTGREST_PORT}`,
    ...Object.keys(env).flatMap((k) => ["-e", k]), POSTGREST_IMAGE], { env: { ...process.env, ...env } });
  const dataApi = `http://127.0.0.1:${await hostPort(`${name}-api`, POSTGREST_PORT)}`;
  await until("postgrest", async () => (await fetch(`${dataApi}/slots`)).status === 200);
  await createPgPayStore(payDb, "pay-toss").setRules({ deposit: { amount: AMOUNT } }, 30);
  await startMode("toss", dataApi);
  await startMode("stripe", dataApi);
  browser = await chromium.launch();
});

afterAll(async () => {
  try {
    await browser?.close();
    for (const s of servers) await new Promise((r) => s.close(r));
    await admin?.end();
    await payDb?.end();
  } finally {
    for (const args of [["rm", "-f", "-v", `${name}-api`, `${name}-db`], ["network", "rm", name]]) await run("docker", args).catch(() => undefined);
  }
});

interface Records {
  calls: { method: string; path: string; idempotencyKey?: string; status: number }[];
  webhooks: { url: string; type: string; signed: boolean; status: number | "error" }[];
  payments: Record<string, unknown>[];
}
const records = async (mode: Mode) => (await (await fetch(`${stacks[mode].mock}/_test/records`)).json()) as Records;
const order = async (id: string) => (await admin<{ status: string; amount: number; provider_payment_id: string | null; paid_at: Date | null }[]>`
  SELECT status, amount, provider_payment_id, paid_at FROM pay.orders WHERE id = ${id}`)[0];
const events = async (needle: string) => (await admin<{ signature: string }[]>`SELECT signature FROM pay.events WHERE body LIKE ${`%${needle}%`} ORDER BY id`).map((e) => e.signature);
const confirms = async () => (await records("toss")).calls.filter((c) => c.path === "/v1/payments/confirm");
const auth = (mode: Mode) => (mode === "toss" ? `Basic ${Buffer.from(`${KEYS.toss.secretKey}:`).toString("base64")}` : `Bearer ${KEYS.stripe.secretKey}`);

/** 고정 앱에서 결제 버튼 → 결제 페이지에서 이름·연락처 → 결제사 화면까지. 주문 ID를 돌려준다. */
async function toProvider(page: Page, mode: Mode): Promise<string> {
  await page.goto(stacks[mode].app);
  await page.getByRole("button", { name: "예약금 결제" }).click();
  await page.waitForURL(`${stacks[mode].gateway}/pay/*`);
  const id = new URL(page.url()).pathname.split("/").pop() ?? "";
  await page.getByLabel("이름", { exact: true }).fill("김손님");
  await page.getByLabel("연락처", { exact: true }).fill("010-1234-5678");
  await page.getByRole("button", { name: "결제하기" }).click();
  await page.waitForURL(`${stacks[mode].mock}/**`);
  return id;
}

/** 브라우저 없이 주문을 만들고 결제 페이지를 제출해 결제사 주소를 받는다. */
async function startOrder(mode: Mode): Promise<{ id: string; location: URL }> {
  const made = await fetch(`${stacks[mode].gateway}/pay/checkout`, { method: "POST", body: JSON.stringify({ product: "deposit", ref: "1", returnPath: "/done" }) });
  const id = ((await made.json()) as { url: string }).url.split("/").pop() ?? "";
  const sent = await fetch(`${stacks[mode].gateway}/pay/${id}`, { method: "POST", redirect: "manual", body: new URLSearchParams({ name: "김손님", phone: "01012345678" }) });
  return { id, location: new URL(sent.headers.get("location") ?? "") };
}

const webhookShaped = (mode: Mode, id: string) => fetch(`${stacks[mode].gateway}/pay/webhook`, {
  method: "POST",
  body: JSON.stringify(mode === "toss"
    ? { eventType: "PAYMENT_STATUS_CHANGED", createdAt: new Date().toISOString(), data: { paymentKey: id, status: "DONE", totalAmount: AMOUNT } }
    : { id: "evt_forged", object: "event", type: "checkout.session.completed", data: { object: { id, payment_status: "paid" } } }),
});

describe("pay page", () => {
  it("the pay page HTML and response headers carry no provider secret key", async () => {
    for (const mode of ["toss", "stripe"] as const) {
      const { id } = await startOrder(mode);
      const page = await fetch(`${stacks[mode].gateway}/pay/${id}`);
      const seen = (await page.text()) + JSON.stringify([...page.headers]);
      const sent = await fetch(`${stacks[mode].gateway}/pay/${id}`, { method: "POST", redirect: "manual", body: new URLSearchParams({ name: "김손님", phone: "01012345678" }) });
      for (const secret of [KEYS.toss.secretKey, KEYS.stripe.secretKey, KEYS.toss.webhookSecret, KEYS.stripe.webhookSecret]) {
        expect(seen + JSON.stringify([...sent.headers])).not.toContain(secret);
      }
      expect(seen).toContain("15,000원");
    }
  });
});

describe("toss-style block acceptance", () => {
  let paidId = "";
  let paidKey = "";

  it("① paying shows the confirmation on the app screen, and the ledger and the PG agree on the amount", async () => {
    const page = await browser.newPage();
    paidId = await toProvider(page, "toss");
    await page.getByRole("button", { name: "카드 승인" }).click();
    await page.waitForURL(`${stacks.toss.app}/done`);
    await expect.poll(() => page.locator("#status").textContent()).toBe("paid");
    await page.close();
    const row = await order(paidId);
    paidKey = row?.provider_payment_id ?? "";
    expect(row).toMatchObject({ status: "paid", amount: AMOUNT });
    const payment = (await records("toss")).payments.find((p) => p.paymentKey === paidKey);
    expect(payment).toMatchObject({ orderId: paidId, status: "DONE", totalAmount: AMOUNT, customerName: "김손님", customerMobilePhone: "01012345678" });
    expect((await confirms()).filter((c) => c.idempotencyKey === paidId)).toEqual([{ method: "POST", path: "/v1/payments/confirm", idempotencyKey: paidId, status: 200 }]);
    expect(paidTimes.get(paidId)).toBe(1);
  });

  it("② a success URL with a changed amount does not confirm", async () => {
    const page = await browser.newPage();
    // 결제창이 보내는 303의 금액을 바꿔 브라우저에 돌려준다.
    await page.route(`${stacks.toss.mock}/toss/window`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const real = await route.fetch({ maxRedirects: 0 });
      const to = new URL(real.headers().location ?? "");
      to.searchParams.set("amount", "100");
      await route.fulfill({ status: 303, headers: { location: to.href } });
    });
    const id = await toProvider(page, "toss");
    const before = (await confirms()).length;
    const [response] = await Promise.all([page.waitForResponse(`${stacks.toss.gateway}/pay/success?**`), page.getByRole("button", { name: "카드 승인" }).click()]);
    expect(response.status()).toBe(400);
    await page.close();
    expect((await order(id))?.status).toBe("pending");
    expect((await confirms()).length).toBe(before);
  });

  it("③ the same webhook twice leaves one ledger row turned paid once", async () => {
    const before = (await order(paidId))?.paid_at;
    const sent = await fetch(`${stacks.toss.mock}/_test/webhook`, { method: "POST", body: JSON.stringify({ id: paidKey, times: 2 }) });
    expect(((await sent.json()) as { statuses: unknown[] }).statuses).toEqual([200, 200]);
    expect(await admin`SELECT count(*)::int AS n FROM pay.orders WHERE provider_payment_id = ${paidKey}`).toEqual([{ n: 1 }]);
    expect((await order(paidId))?.paid_at).toEqual(before);
    expect(paidTimes.get(paidId)).toBe(1);
    expect(await events(paidKey)).toContain("valid");
  });

  it("④ a success URL or a webhook-shaped request without a payment does not confirm", async () => {
    const { id, location } = await startOrder("toss");
    const success = await fetch(`${stacks.toss.gateway}/pay/success?orderId=${id}&paymentKey=tgen_forged&amount=${AMOUNT}`, { redirect: "manual" });
    expect(success.status).toBe(303);
    // 결제창에서 인증만 하고 승인하지 않은 결제(IN_PROGRESS)도 웹훅 모양 요청으로는 확정되지 않는다.
    const window = await fetch(`${stacks.toss.mock}/toss/window`, { method: "POST", redirect: "manual", body: location.searchParams });
    const inProgress = new URL(window.headers.get("location") ?? "").searchParams.get("paymentKey") ?? "";
    for (const key of ["tgen_forged", inProgress]) expect((await webhookShaped("toss", key)).status).toBe(200);
    expect(await order(id)).toMatchObject({ status: "pending", provider_payment_id: null });
    expect(paidTimes.has(id)).toBe(false);
    expect((await records("toss")).calls.filter((c) => c.path === "/v1/payments/confirm" && c.status === 200).map((c) => c.idempotencyKey)).not.toContain(id);
  });

  it("⑤ a cancel at the PG reaches the ledger as refunded through the webhook", async () => {
    const cancel = await fetch(`${stacks.toss.mock}/v1/payments/${paidKey}/cancel`, {
      method: "POST", headers: { Authorization: auth("toss"), "Content-Type": "application/json" }, body: JSON.stringify({ cancelReason: "손님 요청" }),
    });
    expect(cancel.status).toBe(200);
    await until("refund", async () => (await order(paidId))?.status === "refunded", 10_000);
    expect((await records("toss")).webhooks.every((w) => w.url === `${stacks.toss.gateway}/pay/webhook`)).toBe(true);
  });
});

describe("stripe-style block acceptance", () => {
  let paidId = "";
  let session = "";

  it("① paying shows the confirmation on the app screen once the signed webhooks arrive", async () => {
    const page = await browser.newPage();
    paidId = await toProvider(page, "stripe");
    session = new URL(page.url()).pathname.split("/").pop() ?? "";
    await page.getByRole("button", { name: "결제" }).click();
    await page.waitForURL(`${stacks.stripe.app}/done`);
    // 성공 주소는 확정하지 않으므로 웹훅이 장부를 바꿀 때까지 다시 읽는다.
    await until("paid on screen", async () => (await page.reload(), (await page.locator("#status").textContent()) === "paid"), 10_000);
    await page.close();
    expect(await order(paidId)).toMatchObject({ status: "paid", amount: AMOUNT, provider_payment_id: session });
    expect((await records("stripe")).payments.find((s) => s.id === session)).toMatchObject({ client_reference_id: paidId, amount_total: AMOUNT, payment_status: "paid" });
  });

  it("③ the duplicated completed event and two more resends leave one row turned paid once", async () => {
    await until("both events", async () => (await events(session)).length >= 2, 10_000);
    const sent = await fetch(`${stacks.stripe.mock}/_test/webhook`, { method: "POST", body: JSON.stringify({ id: session, times: 2 }) });
    expect(((await sent.json()) as { statuses: unknown[] }).statuses).toEqual([200, 200]);
    expect(await events(session)).toEqual(["valid", "valid", "valid", "valid"]);
    expect(await admin`SELECT count(*)::int AS n FROM pay.orders WHERE provider_payment_id = ${session}`).toEqual([{ n: 1 }]);
    expect(paidTimes.get(paidId)).toBe(1);
  });

  let open = { id: "", session: "" };

  it("② a success URL with a changed amount does not confirm", async () => {
    const { id, location } = await startOrder("stripe");
    open = { id, session: location.pathname.split("/").pop() ?? "" };
    const page = await browser.newPage();
    await page.goto(`${stacks.stripe.gateway}/pay/success?orderId=${id}&amount=1`);
    expect(page.url()).toBe(`${stacks.stripe.app}/done`);
    await page.close();
    expect((await order(id))?.status).toBe("pending");
  });

  it("④ a webhook-shaped request for a forged or unpaid session does not confirm", async () => {
    for (const id of ["cs_test_forged", open.session]) expect((await webhookShaped("stripe", id)).status).toBe(200);
    expect(await order(open.id)).toMatchObject({ status: "pending", provider_payment_id: null });
    expect(paidTimes.has(open.id)).toBe(false);
  });

  it("⑤ an expired session is recorded and leaves the ledger pending", async () => {
    const expire = await fetch(`${stacks.stripe.mock}/v1/checkout/sessions/${open.session}/expire`, { method: "POST", headers: { Authorization: auth("stripe") } });
    expect(expire.status).toBe(200);
    await until("expired event", async () => (await admin`SELECT 1 FROM pay.events WHERE body LIKE ${`%checkout.session.expired%${open.session}%`}`).length === 1, 10_000);
    expect((await order(open.id))?.status).toBe("pending");
  });
});
