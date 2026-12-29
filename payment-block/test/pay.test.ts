// 결제 블록 끝점(src/pay.ts)을 게이트웨이 앞에 띄워 본다. 장부는 메모리 구현, 데이터 API는 가짜다(Docker 없음).
// Postgres 장부와 pay_orders 권한은 test/integration/gateway.test.ts가 본다.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createGateway, ProductsError, readProducts, signSession, tossProvider, type NewOrder, type PayStore, type PriceRule } from "../src/index.js";

const APP = "app-1";
const sessionKey = randomBytes(32);
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const products = readProducts(JSON.stringify({
  deposit: { type: "deposit", name: "예약금", ref_table: "slots", vars: ["people", "note_len"] },
  pass10: { type: "item", name: "10회 이용권", ref_table: "passes" },
}));

const orders: (NewOrder & { id: string })[] = [];
let rules: Record<string, PriceRule> = {};
let hold = 10;
const store: PayStore = {
  rule: (product) => Promise.resolve(rules[product]),
  setRules: (r, h) => { rules = { ...r }; hold = h; return Promise.resolve(); },
  createOrder: (o) => { const id = `order-${orders.length + 1}`; orders.push({ ...o, id }); return Promise.resolve(id); },
  orderForRef: () => Promise.resolve(undefined),
  // 확정·웹훅 경로는 pay-confirm.test.ts가 본다.
  order: () => Promise.reject(new Error("not used here")),
  holdMinutes: () => Promise.reject(new Error("not used here")),
  markPaid: () => Promise.reject(new Error("not used here")),
  markCanceled: () => Promise.reject(new Error("not used here")),
  recordEvent: () => Promise.reject(new Error("not used here")),
};
const upstreamCalls: { url: string; role: string }[] = [];

let upstream: Server;
let gateway: Server;
let base: string;

const listen = async (server: Server) => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const close = (server: Server | undefined) => new Promise((r) => (server === undefined ? r(undefined) : server.close(r)));

beforeAll(async () => {
  // slots 행 1만 있다.
  upstream = createServer((req, res) => {
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "").split(".")[1] ?? "";
    upstreamCalls.push({ url: req.url ?? "", role: (JSON.parse(Buffer.from(token, "base64url").toString()) as { role: string }).role });
    res.writeHead(200, { "Content-Type": "application/json" }).end(req.url === "/slots?id=eq.1&select=id" ? "[{\"id\":1}]" : "[]");
  });
  gateway = createGateway({
    appId: APP, dataApiUrl: await listen(upstream), signingKey: privateKey, sessionKey,
    pay: { products, store, provider: tossProvider({ apiBase: "http://127.0.0.1:9", secretKey: "test_sk" }), publicUrl: "https://pay.test", appOrigin: "https://app.test" },
  });
  base = await listen(gateway);
});

afterAll(async () => {
  await close(gateway);
  await close(upstream);
});

beforeEach(() => {
  orders.length = 0;
  upstreamCalls.length = 0;
  rules = { deposit: { amount: 10_000, per: "people" }, pass10: { amount: 90_000 } };
});

async function call(method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(`${base}${path}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...(token === undefined ? {} : { headers: { Authorization: `Bearer ${token}` } }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const checkout = (body: Record<string, unknown>) => call("POST", "/pay/checkout", { product: "deposit", ref: "1", returnPath: "/done", ...body });

describe("products.json", () => {
  it("an amount field is a schema error", () => {
    expect(() => readProducts(JSON.stringify({ deposit: { type: "deposit", name: "예약금", ref_table: "slots", amount: 10_000 } }))).toThrow(ProductsError);
    expect(() => readProducts("{")).toThrow(ProductsError);
    expect(readProducts(undefined)).toEqual({});
  });
});

describe("checkout", () => {
  it("computes the amount from the price rule, writes a pending order and returns the pay page", async () => {
    const res = await checkout({ vars: { people: 3 } });
    expect(res).toEqual({ status: 200, body: { url: "https://pay.test/pay/order-1" } });
    expect(orders).toEqual([{ id: "order-1", product: "deposit", ref: "1", vars: { people: 3 }, amount: 30_000, returnPath: "/done" }]);
    // ref 확인은 앱 주인 역할로 한다(owner 테이블도 보인다).
    expect(upstreamCalls).toEqual([{ url: "/slots?id=eq.1&select=id", role: "app_owner" }]);
  });

  it("refuses undeclared vars, non-number values, a product without a price and a ref outside ref_table", async () => {
    const refused = [
      await checkout({ vars: { people: 2, kids: 1 } }),
      await checkout({ vars: { people: "2" } }),
      await checkout({ vars: { people: 2, note_len: Number.NaN } }),
      await checkout({ vars: { people: 0 } }),
      await checkout({ vars: {} }),
      await checkout({ vars: { people: 2 }, ref: "2" }),
      await checkout({ vars: { people: 2 }, ref: "1&id=gt.0" }),
      await checkout({ vars: { people: 2 }, product: "gift" }),
      await checkout({ vars: { people: 2 }, returnPath: "//evil.test" }),
      await checkout({ vars: { people: 2 }, amount: 1 }),
    ];
    // 마지막 줄: 앱이 보낸 amount는 무시하고 규칙 값으로 계산한다.
    expect(refused.slice(0, -1).map((r) => r.status)).toEqual([400, 400, 400, 400, 400, 400, 400, 400, 400]);
    expect(orders.map((o) => o.amount)).toEqual([20_000]);
    rules = {};
    expect((await call("POST", "/pay/checkout", { product: "pass10", ref: "1", returnPath: "/" })).body).toEqual({ error: "pass10 has no price yet" });
  });
});

describe("price rules", () => {
  it("only the owner session changes them, and per must be one of the product's vars", async () => {
    const owner = signSession(sessionKey, APP, 600).token;
    const next = { products: { deposit: { amount: 5_000, per: "people" } }, holdMinutes: 15 };
    expect((await call("PUT", "/pay/rules", next)).status).toBe(401);
    expect((await call("PUT", "/pay/rules", next, signSession(sessionKey, "other-app", 600).token)).status).toBe(401);
    expect((await call("PUT", "/pay/rules", { ...next, products: { pass10: { amount: 1, per: "people" } } }, owner)).status).toBe(400);
    expect((await call("PUT", "/pay/rules", { ...next, products: { gift: { amount: 1 } } }, owner)).status).toBe(400);
    expect((await call("PUT", "/pay/rules", { ...next, holdMinutes: 0 }, owner)).status).toBe(400);
    expect((await call("PUT", "/pay/rules", next, owner)).status).toBe(200);
    expect([rules, hold]).toEqual([{ deposit: { amount: 5_000, per: "people" } }, 15]);
  });
});
