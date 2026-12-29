// PG 모의 서버(src/pg-mock.ts)를 160 결제사 어댑터로 부른다. 어댑터가 그대로 통하면 모의 서버의 칸 이름·헤더가 어댑터가 확인한 결제사 계약과 같다(Docker 없음).
import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { pgMockFromEnv } from "../src/pg-mock-main.js";
import { createPgMock, PG_MOCK_PORT, stripeProvider, TOSS_CONFIRM_WINDOW_MS, tossProvider, type Order, type PgMockOptions } from "../src/index.js";

const TOSS = { secretKey: "test_sk_mock", clientKey: "test_ck_mock", webhookSecret: "toss-hook-key" };
const STRIPE = { secretKey: "sk_test_mock", clientKey: "pk_test_mock", webhookSecret: "whsec_mock" };

const servers: Server[] = [];
const listen = async (server: Server) => {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

/** 모의 서버가 보낸 웹훅을 받는 쪽. */
const received: { headers: IncomingHttpHeaders; raw: Buffer }[] = [];
let hookUrl: string;

beforeAll(async () => {
  hookUrl = await listen(createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c)).on("end", () => {
      received.push({ headers: req.headers, raw: Buffer.concat(chunks) });
      res.writeHead(200).end();
    });
  }));
});

afterAll(async () => {
  for (const s of servers) await new Promise((r) => s.close(r));
});

afterEach(() => {
  received.length = 0;
  vi.useRealTimers();
});

const mock = async (o: Omit<PgMockOptions, "publicUrl" | "webhookUrl">) => {
  const server = createPgMock({ ...o, publicUrl: "http://pg.test", webhookUrl: `${hookUrl}/hook` });
  return listen(server);
};
const header = (h: IncomingHttpHeaders) => (name: string) => { const v = h[name.toLowerCase()]; return typeof v === "string" ? v : undefined; };
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(ok()).toBe(true);
};
const records = async (base: string) => (await (await fetch(`${base}/_test/records`)).json()) as {
  calls: { method: string; path: string; idempotencyKey?: string; status: number }[];
  webhooks: { url: string; type: string; signed: boolean; status: number }[];
  payments: Record<string, unknown>[];
};
const order = (id: string, amount: number): Order => ({
  id, product: "deposit", ref: "1", vars: {}, amount, status: "pending", returnPath: "/done", createdAt: new Date(), paidAt: null, providerPaymentId: null, late: false,
});

/** 토스식 결제창에서 카드 승인을 누른 것처럼 하고 성공 주소의 쿼리를 돌려준다. */
async function authorize(base: string, orderId: string, amount: number): Promise<URLSearchParams> {
  const q = new URLSearchParams({ clientKey: TOSS.clientKey, orderId, amount: String(amount), orderName: "예약금", customerName: "홍길동", successUrl: "https://pay.test/pay/success", failUrl: "https://pay.test/pay/fail" });
  const window = await fetch(`${base}/toss/window?${q.toString()}`);
  expect(window.status).toBe(200);
  expect(await window.text()).toContain("카드 승인");
  const approve = await fetch(`${base}/toss/window`, { method: "POST", body: q, redirect: "manual" });
  expect(approve.status).toBe(303);
  const back = new URL(approve.headers.get("location") ?? "");
  expect(back.origin + back.pathname).toBe("https://pay.test/pay/success");
  return back.searchParams;
}

describe("toss mode", () => {
  it("two confirms with the same Idempotency-Key approve once, and the signed webhook passes the adapter", async () => {
    const base = await mock({ mode: "toss", ...TOSS });
    const toss = tossProvider({ apiBase: base, ...TOSS });
    const back = await authorize(base, "order-1", 20_000);
    expect(back.get("orderId")).toBe("order-1");
    expect(back.get("amount")).toBe("20000");
    const paymentKey = back.get("paymentKey") ?? "";

    const both = await Promise.all([1, 2].map(async () => toss.confirm?.(paymentKey, order("order-1", 20_000))));
    expect(both).toEqual([1, 2].map(() => ({ id: paymentKey, orderId: "order-1", amount: 20_000, state: "paid" })));
    const r = await records(base);
    expect(r.calls.filter((c) => c.path === "/v1/payments/confirm").map((c) => [c.idempotencyKey, c.status])).toEqual([["order-1", 200], ["order-1", 200]]);
    expect(r.payments).toMatchObject([{ paymentKey, orderId: "order-1", totalAmount: 20_000, status: "DONE", customerName: "홍길동" }]);

    await until(() => received.length === 1);
    const hook = received[0]!;
    expect(toss.signature(header(hook.headers), hook.raw)).toBe("valid");
    expect(toss.webhookTarget(hook.raw)).toBe(paymentKey);
    expect(await toss.lookup(paymentKey)).toEqual({ id: paymentKey, orderId: "order-1", amount: 20_000, state: "paid" });
  });

  it("a different amount, an unknown payment key or a confirm 10 minutes after authorization is refused", async () => {
    const base = await mock({ mode: "toss", ...TOSS });
    const toss = tossProvider({ apiBase: base, ...TOSS });
    const paymentKey = (await authorize(base, "order-2", 5_000)).get("paymentKey") ?? "";

    expect(await toss.confirm?.(paymentKey, order("order-2", 4_000))).toBeUndefined();
    expect(await toss.confirm?.("tgen_unknown", order("order-x", 5_000))).toBeUndefined();
    // 멱등 키(주문 ID)가 같으면 첫 응답이 다시 오므로 만료는 다른 주문으로 본다.
    const lateKey = (await authorize(base, "order-2b", 5_000)).get("paymentKey") ?? "";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + TOSS_CONFIRM_WINDOW_MS + 1_000);
    expect(await toss.confirm?.(lateKey, order("order-2b", 5_000))).toBeUndefined();
    const r = await records(base);
    expect(r.payments).toMatchObject([{ paymentKey, status: "IN_PROGRESS" }, { paymentKey: lateKey, status: "EXPIRED", approvedAt: null }]);
    expect(r.calls.filter((c) => c.path === "/v1/payments/confirm").map((c) => c.status)).toEqual([400, 404, 400]);
    expect(await toss.lookup(lateKey)).toMatchObject({ state: "open" });
    expect(received).toEqual([]);
  });

  it("the cancel API makes the lookup CANCELED and sends a webhook; an unsigned resend reads absent", async () => {
    const base = await mock({ mode: "toss", ...TOSS });
    const toss = tossProvider({ apiBase: base, ...TOSS });
    const paymentKey = (await authorize(base, "order-3", 7_000)).get("paymentKey") ?? "";
    await toss.confirm?.(paymentKey, order("order-3", 7_000));
    await until(() => received.length === 1);

    const cancel = await fetch(`${base}/v1/payments/${paymentKey}/cancel`, {
      method: "POST", body: JSON.stringify({ cancelReason: "손님 요청" }),
      headers: { Authorization: `Basic ${Buffer.from(`${TOSS.secretKey}:`).toString("base64")}`, "Content-Type": "application/json" },
    });
    expect(cancel.status).toBe(200);
    await until(() => received.length === 2);
    expect(await toss.lookup(paymentKey)).toMatchObject({ state: "canceled" });
    expect(JSON.parse(received[1]!.raw.toString())).toMatchObject({ eventType: "PAYMENT_STATUS_CHANGED", data: { paymentKey, status: "CANCELED" } });

    const resend = await fetch(`${base}/_test/webhook`, { method: "POST", body: JSON.stringify({ id: paymentKey, times: 2, signed: false }) });
    expect(await resend.json()).toEqual({ statuses: [200, 200] });
    expect(received.slice(2).map((h) => toss.signature(header(h.headers), h.raw))).toEqual(["absent", "absent"]);
  });

  it("signWebhooks false sends no signature header", async () => {
    const base = await mock({ mode: "toss", ...TOSS, signWebhooks: false });
    const toss = tossProvider({ apiBase: base, ...TOSS });
    const paymentKey = (await authorize(base, "order-4", 1_000)).get("paymentKey") ?? "";
    await toss.confirm?.(paymentKey, order("order-4", 1_000));
    await until(() => received.length === 1);
    expect(toss.signature(header(received[0]!.headers), received[0]!.raw)).toBe("absent");
    expect((await records(base)).webhooks).toEqual([{ url: `${hookUrl}/hook`, type: "PAYMENT_STATUS_CHANGED", signed: false, status: 200 }]);
  });

  it("a wrong secret key is 401 and a wrong client key does not open the window", async () => {
    const base = await mock({ mode: "toss", ...TOSS });
    await expect(tossProvider({ apiBase: base, secretKey: "test_sk_other" }).lookup("tgen_x")).rejects.toThrow("toss answered 401");
    expect((await fetch(`${base}/toss/window?clientKey=test_ck_other&orderId=o&amount=1&successUrl=x&failUrl=y`)).status).toBe(401);
    expect(() => createPgMock({ mode: "toss", publicUrl: "http://pg.test", secretKey: "live_sk_real", clientKey: TOSS.clientKey })).toThrow("toss needs test keys");
  });
});

describe("stripe mode", () => {
  it("a paid hosted session sends checkout.session.completed as many times as set, signed, and the lookup reads paid", async () => {
    const base = await mock({ mode: "stripe", ...STRIPE, duplicateEvents: 2 });
    const stripe = stripeProvider({ apiBase: base, ...STRIPE });
    const url = await stripe.start(order("order-5", 30_000), { productName: "이용권", customerName: "김손님", customerPhone: "01012345678", holdMinutes: 10, successUrl: "https://pay.test/pay/success?orderId=order-5", failUrl: "https://pay.test/pay/fail?orderId=order-5" });
    expect(url).toMatch(/^http:\/\/pg\.test\/stripe\/checkout\/cs_test_/);
    const hosted = `${base}${new URL(url).pathname}`;
    expect(await (await fetch(hosted)).text()).toContain("이용권 30000원");

    const pay = await fetch(hosted, { method: "POST", redirect: "manual" });
    expect(pay.headers.get("location")).toBe("https://pay.test/pay/success?orderId=order-5");
    await until(() => received.length === 2);
    const sessionId = new URL(url).pathname.split("/").pop() ?? "";
    for (const hook of received) {
      expect(JSON.parse(hook.raw.toString())).toMatchObject({ object: "event", type: "checkout.session.completed", data: { object: { id: sessionId, payment_status: "paid" } } });
      expect(stripe.signature(header(hook.headers), hook.raw)).toBe("valid");
      expect(stripe.webhookTarget(hook.raw)).toBe(sessionId);
    }
    expect(await stripe.lookup(sessionId)).toEqual({ id: sessionId, orderId: "order-5", amount: 30_000, state: "paid" });
    expect((await fetch(hosted)).status).toBe(410);
  });

  it("expires_at under 30 minutes is 400, the expire API sends checkout.session.expired, and a wrong key is 401", async () => {
    const base = await mock({ mode: "stripe", ...STRIPE });
    const auth = { Authorization: `Bearer ${STRIPE.secretKey}`, "Content-Type": "application/x-www-form-urlencoded" };
    const form = (expires: number) => new URLSearchParams({
      mode: "payment", client_reference_id: "order-6", success_url: "https://pay.test/s", expires_at: String(Math.floor(Date.now() / 1000) + expires),
      "line_items[0][quantity]": "1", "line_items[0][price_data][currency]": "krw", "line_items[0][price_data][unit_amount]": "9000", "line_items[0][price_data][product_data][name]": "x",
    });
    expect((await fetch(`${base}/v1/checkout/sessions`, { method: "POST", headers: auth, body: form(10 * 60) })).status).toBe(400);
    const created = (await (await fetch(`${base}/v1/checkout/sessions`, { method: "POST", headers: auth, body: form(31 * 60) })).json()) as { id: string; status: string };
    expect(created.status).toBe("open");

    expect((await fetch(`${base}/v1/checkout/sessions/${created.id}/expire`, { method: "POST", headers: auth })).status).toBe(200);
    await until(() => received.length === 1);
    expect(JSON.parse(received[0]!.raw.toString())).toMatchObject({ type: "checkout.session.expired", data: { object: { id: created.id, status: "expired", payment_status: "unpaid" } } });
    expect(await stripeProvider({ apiBase: base, ...STRIPE }).lookup(created.id)).toMatchObject({ state: "open" });
    await expect(stripeProvider({ apiBase: base, secretKey: "sk_test_other" }).lookup(created.id)).rejects.toThrow("stripe answered 401");
    const r = await records(base);
    expect(r.calls.map((c) => `${c.method} ${c.path.replace(created.id, "<id>")} ${c.status}`)).toEqual([
      "POST /v1/checkout/sessions 400", "POST /v1/checkout/sessions 200", "POST /v1/checkout/sessions/<id>/expire 200", "GET /v1/checkout/sessions/<id> 200", "GET /v1/checkout/sessions/<id> 401",
    ]);
    expect(r.payments).toMatchObject([{ id: created.id, amount_total: 9_000, client_reference_id: "order-6" }]);
  });
});

describe("pgMockFromEnv", () => {
  const env = { PG_MOCK_MODE: "toss", PG_MOCK_PUBLIC_URL: "http://pg-mock:8090", PG_MOCK_SECRET_KEY: TOSS.secretKey, PG_MOCK_CLIENT_KEY: TOSS.clientKey };

  it("reads the mode, keys and defaults, and refuses a missing value or a bad mode without echoing keys", () => {
    expect(pgMockFromEnv(env)).toEqual({ port: PG_MOCK_PORT, options: { mode: "toss", publicUrl: "http://pg-mock:8090", secretKey: TOSS.secretKey, clientKey: TOSS.clientKey, signWebhooks: true, duplicateEvents: 1 } });
    expect(pgMockFromEnv({ ...env, PG_MOCK_WEBHOOK_URL: "http://app-backend:8080/pay/webhook", PG_MOCK_SIGN_WEBHOOKS: "false", PG_MOCK_DUPLICATE_EVENTS: "2" }).options)
      .toMatchObject({ webhookUrl: "http://app-backend:8080/pay/webhook", signWebhooks: false, duplicateEvents: 2 });
    for (const name of Object.keys(env)) expect(() => pgMockFromEnv({ ...env, [name]: "" })).toThrow(`pg-mock: ${name} is required`);
    expect(() => pgMockFromEnv({ ...env, PG_MOCK_MODE: "paypal" })).toThrow("PG_MOCK_MODE must be toss or stripe");
  });

  it("pg-mock-main reaches only node built-ins and this package's files (the container has no node_modules)", () => {
    const src = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
    const imports = (file: string) => [...readFileSync(join(src, file), "utf8").matchAll(/^import (?!type )[^;]*?from "([^"]+)";/gms)].map(([, spec = ""]) => spec);
    expect([...imports("pg-mock-main.ts"), ...imports("pg-mock.ts")].filter((s) => !s.startsWith("node:"))).toEqual(["./pg-mock.js"]);
  });
});
