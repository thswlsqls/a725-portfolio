// 결제 확정(성공 주소 승인·웹훅 재조회)을 게이트웨이 앞에서 본다. 결제사 API는 가짜 HTTP 서버, 장부는 메모리 구현이다(Docker 없음).
// Postgres 장부의 "한 번만"·늦은 결제·취소는 test/integration/gateway.test.ts가 본다.
import { createHmac, generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createGateway, hashOwnerPassword, readProducts, stripeProvider, tossProvider, type Order, type PayProvider, type PayStore, type PayTheme } from "../src/index.js";

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const products = readProducts(JSON.stringify({ deposit: { type: "deposit", name: "예약금", ref_table: "slots" } }));
const TOSS_HOOK_KEY = "toss-security-key";
const STRIPE_HOOK_KEY = "whsec_test";

/** 가짜 결제사 API가 받은 요청. */
const calls: { method: string; path: string; headers: Record<string, string | string[] | undefined>; body: string }[] = [];
/** 결제사 쪽 결제(토스 paymentKey·Stripe 세션 ID → 결제 객체). */
const remote = new Map<string, Record<string, unknown>>();
let failLookups = false;
/** 승인 API가 같은 키의 앞 요청을 처리 중이라고 답한다. */
let failConfirm = false;

const orders = new Map<string, Order>();
const events: { provider: string; signature: string; body: string }[] = [];
let paidTransitions = 0;
/** 장부 쓰기마다 넘어온 감사 actor. */
const actors: string[] = [];
let hold = 10;
const store: PayStore = {
  rule: () => Promise.resolve(undefined),
  setRules: () => Promise.resolve(),
  createOrder: () => Promise.reject(new Error("not used here")),
  orderForRef: () => Promise.resolve(undefined),
  order: (id) => Promise.resolve(orders.get(id)),
  holdMinutes: () => Promise.resolve(hold),
  markPaid: (id, providerPaymentId, actor) => {
    actors.push(actor);
    const o = orders.get(id);
    if (o?.status !== "pending") return Promise.resolve(false);
    paidTransitions += 1;
    orders.set(id, { ...o, status: "paid", paidAt: new Date(), providerPaymentId, late: o.createdAt.getTime() <= Date.now() - hold * 60_000 });
    return Promise.resolve(true);
  },
  markCanceled: (id, providerPaymentId, actor) => {
    actors.push(actor);
    const o = orders.get(id);
    if (o === undefined || !(o.status === "pending" || (o.status === "paid" && o.providerPaymentId === providerPaymentId))) return Promise.resolve(false);
    orders.set(id, { ...o, status: o.status === "paid" ? "refunded" : "canceled" });
    return Promise.resolve(true);
  },
  recordEvent: (provider, signature, body) => { events.push({ provider, signature, body }); return Promise.resolve(); },
};

const servers: Server[] = [];
const listen = async (server: Server) => {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

let api: string;
let toss: string;
let stripe: string;
let stripeAdapter: ReturnType<typeof stripeProvider>;

const gatewayWith = (provider: PayProvider) =>
  listen(createGateway({ appId: "app-1", dataApiUrl: "http://127.0.0.1:9", signingKey: privateKey, pay: { products, store, provider, publicUrl: "https://pay.test", appOrigin: "https://app.test" } }));

beforeAll(async () => {
  api = await listen(createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c)).on("end", () => {
      const body = Buffer.concat(chunks).toString();
      const path = req.url ?? "";
      calls.push({ method: req.method ?? "", path, headers: req.headers, body });
      const reply = (status: number, value: unknown) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
      if (path === "/v1/payments/confirm" && failConfirm) return reply(409, { code: "IDEMPOTENT_REQUEST_PROCESSING" });
      if (path === "/v1/payments/confirm") {
        const { paymentKey, orderId, amount } = JSON.parse(body) as { paymentKey: string; orderId: string; amount: number };
        const payment = { paymentKey, orderId, totalAmount: amount, status: "DONE" };
        remote.set(paymentKey, payment);
        // 두 승인 요청이 겹치도록 조금 늦게 답한다.
        return void setTimeout(() => reply(200, payment), 20);
      }
      if (path === "/v1/checkout/sessions") return reply(200, { id: "cs_new", url: "https://checkout.test/cs_new" });
      if (failLookups) return reply(500, { message: "down" });
      const found = remote.get(decodeURIComponent(path.split("/").pop() ?? ""));
      return found === undefined ? reply(404, { code: "NOT_FOUND_PAYMENT" }) : reply(200, found);
    });
  }));
  toss = await gatewayWith(tossProvider({ apiBase: api, secretKey: "test_sk", webhookSecret: TOSS_HOOK_KEY }));
  stripeAdapter = stripeProvider({ apiBase: api, secretKey: "sk_test", webhookSecret: STRIPE_HOOK_KEY });
  stripe = await gatewayWith(stripeAdapter);
});

afterAll(async () => {
  for (const s of servers) await new Promise((r) => s.close(r));
});

beforeEach(() => {
  calls.length = 0;
  events.length = 0;
  remote.clear();
  orders.clear();
  paidTransitions = 0;
  actors.length = 0;
  failLookups = false;
  failConfirm = false;
  hold = 10;
  orders.set("order-1", {
    id: "order-1", product: "deposit", ref: "1", vars: {}, amount: 20_000, status: "pending", returnPath: "/done",
    createdAt: new Date(), paidAt: null, providerPaymentId: null, late: false,
  });
});

const success = (base: string, query: string) => fetch(`${base}/pay/success?${query}`, { redirect: "manual" });
const hook = (base: string, body: string, headers: Record<string, string> = {}) => fetch(`${base}/pay/webhook`, { method: "POST", body, headers });
const tossEvent = (paymentKey: string) => JSON.stringify({ eventType: "PAYMENT_STATUS_CHANGED", createdAt: "2026-11-27T10:00:00.000000", data: { paymentKey, orderId: "order-1", status: "DONE" } });
const confirms = () => calls.filter((c) => c.path === "/v1/payments/confirm");

describe("toss success URL", () => {
  it("an amount that differs from the ledger sends no confirm request", async () => {
    const res = await success(toss, "orderId=order-1&paymentKey=pk-1&amount=100");
    expect(res.status).toBe(400);
    expect(confirms()).toEqual([]);
    expect(orders.get("order-1")?.status).toBe("pending");
  });

  it("the same success URL opened twice at once sends one idempotency key and marks paid once", async () => {
    const both = await Promise.all([1, 2].map(() => success(toss, "orderId=order-1&paymentKey=pk-1&amount=20000&paymentType=NORMAL")));
    expect(both.map((r) => [r.status, r.headers.get("location")])).toEqual([[303, "https://app.test/done"], [303, "https://app.test/done"]]);
    expect(confirms().map((c) => [c.headers["idempotency-key"], c.headers.authorization, JSON.parse(c.body) as unknown])).toEqual([1, 2].map(() => [
      "order-1", `Basic ${Buffer.from("test_sk:").toString("base64")}`, { paymentKey: "pk-1", orderId: "order-1", amount: 20_000 },
    ]));
    expect(paidTransitions).toBe(1);
    expect(actors).toEqual(["success-url", "success-url"]);
    expect(orders.get("order-1")).toMatchObject({ status: "paid", providerPaymentId: "pk-1", late: false });
    // 이미 paid면 다시 승인하지 않고 돌려보낸다.
    expect((await success(toss, "orderId=order-1&paymentKey=pk-1&amount=20000")).status).toBe(303);
    expect(confirms()).toHaveLength(2);
  });

  it("sends the customer back without marking paid when the provider does not approve", async () => {
    failConfirm = true;
    const res = await success(toss, "orderId=order-1&paymentKey=pk-1&amount=20000");
    expect([res.status, res.headers.get("location"), confirms().length]).toEqual([303, "https://app.test/done", 1]);
    expect(orders.get("order-1")?.status).toBe("pending");
  });

  it("an order older than N minutes is not confirmed", async () => {
    orders.set("order-1", { ...orders.get("order-1")!, createdAt: new Date(Date.now() - 11 * 60_000) });
    expect((await success(toss, "orderId=order-1&paymentKey=pk-1&amount=20000")).status).toBe(409);
    expect(confirms()).toEqual([]);
    expect((await success(toss, "orderId=nope&paymentKey=pk-1&amount=20000")).status).toBe(404);
  });
});

describe("toss webhook", () => {
  it("an unsigned webhook changes the ledger only by what the re-read payment says", async () => {
    remote.set("pk-1", { paymentKey: "pk-1", orderId: "order-1", totalAmount: 20_000, status: "IN_PROGRESS" });
    expect((await hook(toss, tossEvent("pk-1"))).status).toBe(200);
    expect(orders.get("order-1")?.status).toBe("pending");
    // 결제사가 모르는 결제나 금액이 다른 결제도 바꾸지 않는다.
    expect((await hook(toss, tossEvent("pk-unknown"))).status).toBe(200);
    remote.set("pk-2", { paymentKey: "pk-2", orderId: "order-1", totalAmount: 1, status: "DONE" });
    await hook(toss, tossEvent("pk-2"));
    expect(orders.get("order-1")?.status).toBe("pending");
    remote.set("pk-1", { ...remote.get("pk-1"), status: "DONE" });
    await hook(toss, tossEvent("pk-1"));
    expect(orders.get("order-1")).toMatchObject({ status: "paid", providerPaymentId: "pk-1" });
    expect(actors).toEqual(["webhook:toss"]);
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ["GET", "/v1/payments/pk-1"], ["GET", "/v1/payments/pk-unknown"], ["GET", "/v1/payments/pk-2"], ["GET", "/v1/payments/pk-1"],
    ]);
    // 서명 없는 웹훅은 본문을 남기지 않는다. 다시 조회와 장부 반영은 위와 같이 돈다.
    expect(events.map((e) => [e.signature, e.body])).toEqual([["absent", ""], ["absent", ""], ["absent", ""], ["absent", ""]]);
  });

  it("records whether the signature matched and still decides by the re-read; cancels reach the ledger", async () => {
    const body = tossEvent("pk-1");
    const time = "2026-11-27T10:00:00+09:00";
    const sig = createHmac("sha256", TOSS_HOOK_KEY).update(`${body}:${time}`).digest("base64");
    remote.set("pk-1", { paymentKey: "pk-1", orderId: "order-1", totalAmount: 20_000, status: "CANCELED" });
    await hook(toss, body, { "tosspayments-webhook-signature": `v1:bm9wZQ==,v1:${sig}`, "tosspayments-webhook-transmission-time": time });
    await hook(toss, body, { "tosspayments-webhook-signature": `v1:${sig}`, "tosspayments-webhook-transmission-time": "other" });
    // 서명이 맞은 웹훅만 원문을 남기고, 틀린 웹훅은 빈 글이다. 둘 다 다시 조회해 취소를 장부에 반영한다.
    expect(events).toEqual([{ provider: "toss", signature: "valid", body }, { provider: "toss", signature: "invalid", body: "" }]);
    expect(orders.get("order-1")?.status).toBe("canceled");
    expect(actors).toEqual(["webhook:toss", "webhook:toss"]);
  });

  it("answers 503 when the payment cannot be re-read so the provider sends it again", async () => {
    failLookups = true;
    expect((await hook(toss, tossEvent("pk-1"))).status).toBe(503);
    expect((await hook(toss, "not json")).status).toBe(200);
    expect(events).toHaveLength(2);
  });
});

describe("stripe", () => {
  const signed = (body: string, t = Math.floor(Date.now() / 1000)) => ({
    "Stripe-Signature": `t=${t},v1=${createHmac("sha256", STRIPE_HOOK_KEY).update(`${t}.${body}`).digest("hex")}`,
  });
  const completed = JSON.stringify({ id: "evt_1", type: "checkout.session.completed", data: { object: { id: "cs_1" } } });

  it("does not confirm at the success URL", async () => {
    const res = await success(stripe, "orderId=order-1&session_id=cs_1");
    expect([res.status, res.headers.get("location")]).toEqual([303, "https://app.test/done"]);
    expect(calls).toEqual([]);
    expect(orders.get("order-1")?.status).toBe("pending");
  });

  it("marks paid from the re-read session, and an expired session leaves the ledger alone", async () => {
    remote.set("cs_1", { id: "cs_1", client_reference_id: "order-1", amount_total: 20_000, payment_status: "unpaid", status: "open" });
    await hook(stripe, completed, signed(completed));
    expect(orders.get("order-1")?.status).toBe("pending");
    remote.set("cs_1", { ...remote.get("cs_1"), payment_status: "paid", status: "complete" });
    await Promise.all([hook(stripe, completed, signed(completed)), hook(stripe, completed, signed(completed, 1_000))]);
    expect([paidTransitions, orders.get("order-1")?.providerPaymentId]).toEqual([1, "cs_1"]);
    expect(actors).toEqual(["webhook:stripe", "webhook:stripe"]);
    expect(calls.map((c) => c.headers.authorization)).toEqual(["Bearer sk_test", "Bearer sk_test", "Bearer sk_test"]);
    expect(events.map((e) => [e.signature, e.body]).sort()).toEqual([["invalid", ""], ["valid", completed], ["valid", completed]]);
    orders.set("order-1", { ...orders.get("order-1")!, status: "pending" });
    remote.set("cs_1", { ...remote.get("cs_1"), payment_status: "unpaid", status: "expired" });
    await hook(stripe, JSON.stringify({ type: "checkout.session.expired", data: { object: { id: "cs_1" } } }));
    expect(orders.get("order-1")?.status).toBe("pending");
  });

  it("creates the checkout session with expires_at at N minutes, never under the Stripe floor", async () => {
    const order = orders.get("order-1")!;
    const now = Math.floor(Date.now() / 1000);
    expect(await stripeAdapter.start(order, { productName: "예약금", customerName: "김손님", customerPhone: "01012345678", holdMinutes: 60, successUrl: "https://pay.test/pay/success?orderId=order-1", failUrl: "https://pay.test/pay/fail?orderId=order-1" })).toBe("https://checkout.test/cs_new");
    await stripeAdapter.start(order, { productName: "예약금", customerName: "김손님", customerPhone: "01012345678", holdMinutes: 10, successUrl: "https://pay.test/pay/success?orderId=order-1", failUrl: "https://pay.test/pay/fail?orderId=order-1" });
    const forms = calls.map((c) => new URLSearchParams(c.body));
    expect(Number(forms[0]?.get("expires_at")) - now).toBeGreaterThanOrEqual(60 * 60);
    expect(Number(forms[0]?.get("expires_at")) - now).toBeLessThan(60 * 60 + 5);
    expect(Number(forms[1]?.get("expires_at")) - now).toBeGreaterThanOrEqual(31 * 60);
    expect(Object.fromEntries(forms[0] ?? [])).toMatchObject({
      mode: "payment", client_reference_id: "order-1", "line_items[0][price_data][currency]": "krw", "line_items[0][price_data][unit_amount]": "20000",
      cancel_url: "https://pay.test/pay/fail?orderId=order-1", "metadata[customer_name]": "김손님", "metadata[customer_phone]": "01012345678",
    });
  });
});

describe("pay page", () => {
  const ID = "0b9f8c2e-4d1a-4c3b-9e7f-1a2b3c4d5e6f";
  const SECRET = "test_sk_never_in_page";
  let page: string;
  beforeAll(async () => {
    page = await gatewayWith(tossProvider({ apiBase: api, secretKey: SECRET, windowUrl: "https://pg.test/toss/window", clientKey: "test_ck_1" }));
  });
  beforeEach(() => {
    orders.set(ID, { ...orders.get("order-1")!, id: ID });
  });
  const submit = (base: string, form: Record<string, string>) => fetch(`${base}/pay/${ID}`, { method: "POST", redirect: "manual", body: new URLSearchParams(form) });

  it("shows the ledger product and amount without the secret key and sends the buyer to the toss window", async () => {
    const res = await fetch(`${page}/pay/${ID}`);
    const html = await res.text();
    expect([res.status, res.headers.get("content-type")]).toEqual([200, "text/html; charset=utf-8"]);
    expect(html).toContain("예약금");
    expect(html).toContain("20,000원");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(html + JSON.stringify([...res.headers])).not.toContain(SECRET);

    const sent = await submit(page, { name: " 김손님 ", phone: "010-1234-5678" });
    expect(sent.status).toBe(303);
    const to = new URL(sent.headers.get("location") ?? "");
    expect(`${to.origin}${to.pathname}`).toBe("https://pg.test/toss/window");
    expect(Object.fromEntries(to.searchParams)).toEqual({
      clientKey: "test_ck_1", orderId: ID, orderName: "예약금", amount: "20000", customerName: "김손님", customerMobilePhone: "01012345678",
      successUrl: `https://pay.test/pay/success?orderId=${ID}`, failUrl: `https://pay.test/pay/fail?orderId=${ID}`,
    });
    expect(JSON.stringify([...sent.headers])).not.toContain(SECRET);
  });

  it("asks again for a bad name or phone, and sends paid orders, failures and unconfigured windows back or away", async () => {
    for (const form of [{ name: "", phone: "01012345678" }, { name: "김손님", phone: "12" }, { name: "x".repeat(51), phone: "01012345678" }]) {
      const res = await submit(page, form);
      expect([res.status, (await res.text()).includes("role=\"alert\"")]).toEqual([400, true]);
    }
    expect((await submit(toss, { name: "김손님", phone: "01012345678" })).status).toBe(503);
    const failed = await fetch(`${page}/pay/fail?orderId=${ID}&code=PAY_PROCESS_CANCELED`, { redirect: "manual" });
    expect([failed.status, failed.headers.get("location")]).toEqual([303, "https://app.test/done"]);
    orders.set(ID, { ...orders.get(ID)!, status: "paid" });
    const paid = await fetch(`${page}/pay/${ID}`, { redirect: "manual" });
    expect([paid.status, paid.headers.get("location")]).toEqual([303, "https://app.test/done"]);
    expect((await fetch(`${page}/pay/1b9f8c2e-4d1a-4c3b-9e7f-1a2b3c4d5e6f`)).status).toBe(404);
    expect((await fetch(`${page}/pay/${ID}`, { method: "DELETE" })).status).toBe(405);
  });

  const html = async (res: Response) => [res.status, res.headers.get("content-type"), res.headers.get("content-security-policy"), await res.text()] as const;
  const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'";

  it("browser pay errors keep their status and answer a Korean page under the pay page CSP", async () => {
    const expired = "2b9f8c2e-4d1a-4c3b-9e7f-1a2b3c4d5e6f";
    orders.set(expired, { ...orders.get(ID)!, id: expired, createdAt: new Date(Date.now() - 11 * 60_000) });
    const unknown = "1b9f8c2e-4d1a-4c3b-9e7f-1a2b3c4d5e6f";
    const cases: [Promise<Response>, number, string, boolean][] = [
      [fetch(`${page}/pay/${unknown}`), 404, "주문을 찾을 수 없어요", false],
      [fetch(`${page}/pay/${unknown}`, { method: "POST", body: "name=a" }), 404, "주문을 찾을 수 없어요", false],
      [submit(toss, { name: "김손님", phone: "01012345678" }), 503, "지금은 결제할 수 없어요", false],
      [success(toss, "orderId=nope&paymentKey=pk-1&amount=20000"), 404, "주문을 찾을 수 없어요", false],
      [success(toss, `orderId=${ID}&paymentKey=pk-1&amount=1`), 400, "결제를 확인하지 못했어요", true],
      [success(toss, `orderId=${expired}&paymentKey=pk-1&amount=20000`), 409, "결제 시간이 지났어요", true],
      [fetch(`${page}/pay/fail?orderId=nope`), 404, "주문을 찾을 수 없어요", false],
    ];
    for (const [res, status, title, back] of cases) {
      const [got, type, csp, body] = await html(await res);
      expect([got, type, csp]).toEqual([status, "text/html; charset=utf-8", PAGE_CSP]);
      expect(body).toContain(`<html lang="ko">`);
      expect(body).toContain(`<h1>${title}</h1>`);
      expect(body).toContain("box-sizing:border-box");
      expect(body.includes('<a href="https://app.test/done">앱으로 돌아가기</a>')).toBe(back);
      expect(body).not.toMatch(/unknown order|not configured|does not match|expired/);
    }
    expect(confirms()).toEqual([]);
  });

  it("API pay errors stay JSON", async () => {
    failLookups = true;
    const cases: [Promise<Response>, number, string][] = [
      [fetch(`${page}/pay/checkout`, { method: "POST", body: "x" }), 400, "body must be a JSON object"],
      [fetch(`${page}/pay/status`), 400, "ref must be 1 to 64 letters, digits, '_' or '-'"],
      [fetch(`${page}/pay/rules`, { method: "PUT", body: "{}" }), 401, "owner session required"],
      [hook(toss, tossEvent("pk-1")), 503, "payment provider is unavailable"],
      [fetch(`${page}/pay/${ID}`, { method: "DELETE" }), 405, "method not allowed"],
      [fetch(`${page}/pay/nothing`), 404, "not found"],
    ];
    for (const [res, status, error] of cases) {
      const r = await res;
      expect([r.status, r.headers.get("content-type"), await r.json()]).toEqual([status, "application/json", { error }]);
    }
  });

  it("a 400 keeps the escaped name and phone and names the wrong field", async () => {
    const [status, , , body] = await html(await submit(page, { name: `김"<>`, phone: `12"<>` }));
    expect(status).toBe(400);
    expect(body).toContain(`<input name="name" autocomplete="name" maxlength="50" spellcheck="false" required value="김&#34;&#60;&#62;">`);
    expect(body).toContain(`<input name="phone" type="tel" autocomplete="tel" required value="12&#34;&#60;&#62;" aria-invalid="true" aria-describedby="phone-hint phone-error">`);
    expect(body).toContain(`<p role="alert">연락처를 숫자 9~11자리로 넣어 주세요.</p>`);
    expect((await html(await submit(page, { name: " ", phone: "010-1234-5678" })))[3]).toContain(`<p role="alert">이름을 확인해 주세요(1~50자).</p>`);
    expect((await html(await submit(page, { name: "", phone: "1" })))[3]).toContain(`<p role="alert">이름을 확인해 주세요(1~50자). 연락처를 숫자 9~11자리로 넣어 주세요.</p>`);
  });

  it("the form keeps its fixed parts and fits its width", async () => {
    const body = await (await fetch(`${page}/pay/${ID}`)).text();
    expect(body).toContain("input,button{box-sizing:border-box;");
    expect(body).toContain(`<title>결제</title>`);
    expect(body).toContain(`<h1>결제</h1>`);
    expect(body).toContain(`<label>이름<input name="name" autocomplete="name" maxlength="50" spellcheck="false" required></label>`);
    expect(body).toContain(`<label>연락처<input name="phone" type="tel" autocomplete="tel" required aria-describedby="phone-hint"></label>`);
    expect(body).not.toContain("role=\"alert\"");
  });

  it("the form shows product and amount in one box above the fields and ends with one button", async () => {
    const body = await (await fetch(`${page}/pay/${ID}`)).text();
    expect(body).toMatch(/<h1>결제<\/h1><div style="border:[^"]*"><p>상품 예약금<\/p><p>금액 <strong>20,000원<\/strong><\/p><\/div>\s*<form /);
    expect(body.match(/<button/g)).toHaveLength(1);
    expect(body).toMatch(/<button>20,000원 결제하기<\/button><\/form><\/body>/);
  });

  it("the button names the amount in the box, on the first form, after a 400, and for the largest amount", async () => {
    const parts = (body: string) => [/<strong>([^<]*)<\/strong>/.exec(body)?.[1], /<button>([^<]*)<\/button>/.exec(body)?.[1]];
    expect(parts(await (await fetch(`${page}/pay/${ID}`)).text())).toEqual(["20,000원", "20,000원 결제하기"]);
    expect(parts((await html(await submit(page, { name: " ", phone: "1" })))[3])).toEqual(["20,000원", "20,000원 결제하기"]);
    orders.set(ID, { ...orders.get(ID)!, amount: 2_147_483_647 });
    expect(parts(await (await fetch(`${page}/pay/${ID}`)).text())).toEqual(["2,147,483,647원", "2,147,483,647원 결제하기"]);
  });

  it("a 400 marks only the wrong field and points it at the sentence after its label", async () => {
    const field = (body: string, name: string) => /<input name="(\w+)"[^>]*>/g.exec(body.slice(body.indexOf(`<input name="${name}"`)))?.[0] ?? "";
    const phoneBad = (await html(await submit(page, { name: "김손님", phone: "12" })))[3];
    expect(field(phoneBad, "phone")).toContain(`aria-invalid="true" aria-describedby="phone-hint phone-error"`);
    expect(phoneBad).toContain(`</label><p id="phone-hint" style="margin:.25rem 0 0;font-size:.875rem">숫자만 또는 하이픈(-) 포함, 9~11자리</p><p id="phone-error" style="margin:.25rem 0 0;font-size:.875rem">연락처를 숫자 9~11자리로 넣어 주세요.</p><button>`);
    expect(field(phoneBad, "name")).not.toMatch(/aria-invalid|aria-describedby/);
    expect(phoneBad).not.toContain(`id="name-error"`);
    expect(phoneBad).toContain(`<p role="alert">연락처를 숫자 9~11자리로 넣어 주세요.</p>`);

    const nameBad = (await html(await submit(page, { name: " ", phone: "010-1234-5678" })))[3];
    expect(field(nameBad, "name")).toContain(`aria-invalid="true" aria-describedby="name-error"`);
    expect(nameBad).toContain(`</label><p id="name-error" style="margin:.25rem 0 0;font-size:.875rem">이름을 확인해 주세요(1~50자).</p>`);
    expect(field(nameBad, "phone")).not.toContain("aria-invalid");
    expect(field(nameBad, "phone")).toContain(`aria-describedby="phone-hint"`);
    expect(nameBad).not.toContain(`id="phone-error"`);
  });

  it("the phone hint shows from the start and the name field skips spellcheck", async () => {
    const body = await (await fetch(`${page}/pay/${ID}`)).text();
    expect(body).toContain(`aria-describedby="phone-hint"></label><p id="phone-hint" style="margin:.25rem 0 0;font-size:.875rem">숫자만 또는 하이픈(-) 포함, 9~11자리</p><button>20,000원 결제하기</button>`);
    expect(body).toContain(`<input name="name" autocomplete="name" maxlength="50" spellcheck="false" required>`);
    expect(body).not.toContain("aria-invalid");
  });

  it("stripe: creates the session with the buyer in metadata and sends the buyer to the hosted page", async () => {
    const res = await submit(stripe, { name: "김손님", phone: "01012345678" });
    expect([res.status, res.headers.get("location")]).toEqual([303, "https://checkout.test/cs_new"]);
    expect(Object.fromEntries(new URLSearchParams(calls.at(-1)?.body))).toMatchObject({ client_reference_id: ID, "metadata[customer_name]": "김손님" });
  });
});

describe("pay page theme", () => {
  const ID = "3b9f8c2e-4d1a-4c3b-9e7f-1a2b3c4d5e6f";
  const LIGHT = { background: "oklch(0.99 0.004 50)", foreground: "oklch(0.21 0.012 50)", primary: "oklch(0.55 0.13 50)", "primary-foreground": "oklch(0.985 0 0)", border: "oklch(0.9 0.01 50)", radius: "0.625rem" };
  const FONT = `ui-sans-serif, system-ui, sans-serif, "Apple Color Emoji"`;
  const DARK = { background: "oklch(0.18 0.01 50)", foreground: "oklch(0.97 0 0)", primary: "oklch(0.7 0.13 50)", "primary-foreground": "oklch(0.2 0 0)", border: "oklch(1 0 0 / 10%)" };
  const provider = () => tossProvider({ apiBase: api, secretKey: "test_sk_x", windowUrl: "https://pg.test/toss/window", clientKey: "test_ck_1" });
  const themed = (theme?: unknown) => listen(createGateway({
    appId: "app-1", dataApiUrl: "http://127.0.0.1:9", signingKey: privateKey, ownerPasswordHash: hashOwnerPassword("pw"), appOrigin: "https://app.test",
    pay: { products, store, provider: provider(), publicUrl: "https://pay.test", appOrigin: "https://app.test", ...(theme === undefined ? {} : { theme: theme as PayTheme }) },
  }));
  const form = async (base: string) => (await fetch(`${base}/pay/${ID}`)).text();
  const head = (html: string) => html.slice(0, html.indexOf("</head>"));
  beforeEach(() => {
    orders.set(ID, { ...orders.get("order-1")!, id: ID });
  });

  it("without a theme the form and the error pages are byte for byte the pages before the theme", async () => {
    const base = await themed();
    expect(await form(base)).toBe(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>결제</title>
<style>body{font-family:system-ui,sans-serif;max-width:22rem;margin:4rem auto;padding:0 1rem}input,button{box-sizing:border-box;font:inherit;width:100%;margin-top:.5rem;padding:.5rem}</style></head>
<body><h1>결제</h1><div style="border:1px solid #8888;border-radius:.5rem;padding:0 1rem;margin-bottom:1rem"><p>상품 예약금</p><p>금액 <strong>20,000원</strong></p></div>
<form method="post"><label>이름<input name="name" autocomplete="name" maxlength="50" spellcheck="false" required></label>
<label>연락처<input name="phone" type="tel" autocomplete="tel" required aria-describedby="phone-hint"></label><p id="phone-hint" style="margin:.25rem 0 0;font-size:.875rem">숫자만 또는 하이픈(-) 포함, 9~11자리</p><button>20,000원 결제하기</button></form></body></html>`);
    expect(await (await fetch(`${base}/pay/fail?orderId=nope`)).text()).toBe(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>주문을 찾을 수 없어요</title>
<style>body{font-family:system-ui,sans-serif;max-width:22rem;margin:4rem auto;padding:0 1rem}input,button{box-sizing:border-box;font:inherit;width:100%;margin-top:.5rem;padding:.5rem}</style></head>
<body><h1>주문을 찾을 수 없어요</h1><p>주소가 맞는지 확인하고, 앱에서 다시 주문해 주세요.</p></body></html>`);
  });

  it("a light theme draws background, text, font, field border, radius and the primary button from CSS variables", async () => {
    const base = await themed({ ...LIGHT, "font-sans": FONT, mode: "light" });
    const style = head(await form(base)).split("</style>")[1];
    expect(style).toBe(`<style>:root{color-scheme:light;--background:oklch(0.99 0.004 50);--foreground:oklch(0.21 0.012 50);--primary:oklch(0.55 0.13 50);--primary-foreground:oklch(0.985 0 0);--border:oklch(0.9 0.01 50);--radius:0.625rem;--font-sans:${FONT}}`
      + "body{background:var(--background);color:var(--foreground);font-family:var(--font-sans)}input{border:1px solid var(--border);border-radius:var(--radius)}"
      + "button{background:var(--primary);border:1px solid var(--primary);color:var(--primary-foreground);border-radius:var(--radius)}");
    expect(head(await (await fetch(`${base}/pay/fail?orderId=nope`)).text())).toContain("--primary:oklch(0.55 0.13 50)");
  });

  it("dark draws the dark values with a dark scheme, and system adds them under prefers-color-scheme: dark", async () => {
    const dark = head(await form(await themed({ ...LIGHT, dark: DARK, mode: "dark" })));
    expect(dark).toContain(":root{color-scheme:dark;--background:oklch(0.18 0.01 50);--foreground:oklch(0.97 0 0);--primary:oklch(0.7 0.13 50);--primary-foreground:oklch(0.2 0 0);--border:oklch(1 0 0 / 10%);--radius:0.625rem}");
    expect(dark).not.toContain("prefers-color-scheme");
    const system = head(await form(await themed({ ...LIGHT, dark: DARK, mode: "system" })));
    expect(system).toContain(":root{color-scheme:light dark;--background:oklch(0.99 0.004 50);");
    expect(system).toContain("@media (prefers-color-scheme: dark){:root{--background:oklch(0.18 0.01 50);--foreground:oklch(0.97 0 0);--primary:oklch(0.7 0.13 50);--primary-foreground:oklch(0.2 0 0);--border:oklch(1 0 0 / 10%)}}");
  });

  it("in system mode a value only the dark theme has gets no rule, so light keeps the default button instead of a transparent one", async () => {
    const noPrimary: Record<string, string> = { ...LIGHT };
    delete noPrimary.primary;
    const html = head(await form(await themed({ ...noPrimary, dark: DARK, mode: "system" })));
    expect(html).toContain("--primary:oklch(0.7 0.13 50)");
    expect(html).not.toMatch(/background:var\(--primary\)|border:1px solid var\(--primary\)/);
    expect(html).toContain("button{color:var(--primary-foreground);border-radius:var(--radius)}");
  });

  it("values outside the allowed forms never reach the page and only their own field falls back", async () => {
    const html = await form(await themed({
      ...LIGHT, primary: "red;}</style><script>alert(1)</script>", background: "oklch(0.5 0.1 10);}body{display:none", radius: "1rem;x:y", "font-sans": `a"};</style>`,
      dark: { foreground: "expression(alert(1))" }, mode: "system",
    }));
    expect(html).not.toMatch(/<script|alert|display:none|x:y|expression|<\/style><script/);
    expect(head(html)).toContain(":root{color-scheme:light dark;--foreground:oklch(0.21 0.012 50);--primary-foreground:oklch(0.985 0 0);--border:oklch(0.9 0.01 50)}body{color:var(--foreground)}input{border:1px solid var(--border)}button{color:var(--primary-foreground)}");
    expect(head(await form(await themed("not an object")))).not.toContain("color-scheme");
  });

  it("the themed form keeps its fixed parts, and the owner login page takes no theme", async () => {
    const base = await themed({ ...LIGHT, dark: DARK, mode: "dark" });
    const res = await fetch(`${base}/pay/${ID}`);
    const body = (await res.text()).slice(1).split("</head>")[1];
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
    expect(body).toBe((await form(await themed())).slice(1).split("</head>")[1]);
    const login = await (await fetch(`${base}/login`)).text();
    expect(login).toContain("<h1>앱 주인 로그인</h1>");
    expect(login).not.toMatch(/color-scheme|--primary/);
  });
});
