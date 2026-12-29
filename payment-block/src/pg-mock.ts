// PG 모의 서버. 결제사 두 방식(토스식·Stripe식)의 계약을 흉내 낼 뿐 실제 결제사에 닿지 않는다.
// 바깥으로 보내는 요청은 설정한 웹훅 주소 하나뿐이다. 칸 이름은 160 어댑터(pay-toss.ts·pay-stripe.ts)가 공식 문서로 확인한 이름과 같다.
// 경로·요청·응답·웹훅 모양은 docs/pg-mock.md. 컨테이너에서는 pg-mock-main.ts가 띄우므로 node 내장 모듈만 가져온다.
import { createHmac, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export const PG_MOCK_PORT = 8090;
export const PG_MOCK_ENTRY = "pg-mock-main.js";
export const PG_MOCK_READY = "pg-mock listening on";
/** 토스식: 결제 인증 뒤 이 시간 안에 승인하지 않으면 만료(`EXPIRED`)다. */
export const TOSS_CONFIRM_WINDOW_MS = 10 * 60_000;
/** Stripe식 세션 `expires_at` 허용 폭(만드는 시각부터 30분~24시간). */
const STRIPE_EXPIRY_S = { min: 30 * 60, max: 24 * 60 * 60 };
const BODY_LIMIT_BYTES = 1024 * 1024;
const WEBHOOK_TIMEOUT_MS = 10_000;
/** 테스트 키 모양. 운영 키(live_·sk_live_)는 받지 않는다. */
const TEST_KEYS = { toss: { secret: /^test_sk_/, client: /^test_ck_/ }, stripe: { secret: /^sk_test_/, client: /^pk_test_/ } } as const;

export interface PgMockOptions {
  mode: "toss" | "stripe";
  /** 브라우저가 결제창(토스식)·호스팅 결제 페이지(Stripe식)를 여는 이 서버의 주소. */
  publicUrl: string;
  /** 웹훅을 보낼 주소. 없으면 보내지 않는다. */
  webhookUrl?: string;
  /** 테스트 비밀 키(토스 `test_sk_…`, Stripe `sk_test_…`). API 요청의 인증 값과 같아야 한다. */
  secretKey: string;
  /** 테스트 클라이언트 키(토스 `test_ck_…`, Stripe `pk_test_…`). 토스식 결제창이 확인한다. */
  clientKey: string;
  /** 웹훅 서명 키. 없으면 서명 헤더를 붙이지 않는다. */
  webhookSecret?: string;
  /** false면 서명 키가 있어도 서명 헤더를 붙이지 않는다. 기본 true. */
  signWebhooks?: boolean;
  /** Stripe식: 결제 완료 이벤트를 이만큼 동시에 보낸다. 기본 1. */
  duplicateEvents?: number;
}

type Obj = Record<string, unknown>;
interface Reply {
  status: number;
  body: unknown;
  html?: string;
  location?: string;
}

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const id = (prefix: string) => `${prefix}${randomBytes(12).toString("hex")}`;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (title: string, body: string) =>
  `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>${esc(title)}</title></head><body><h1>${esc(title)}</h1>${body}</body></html>`;
const hidden = (fields: Record<string, string>) => Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("");
const tossError = (status: number, code: string, message: string): Reply => ({ status, body: { code, message } });
const stripeError = (status: number, message: string): Reply => ({ status, body: { error: { type: "invalid_request_error", message } } });

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > BODY_LIMIT_BYTES) throw new Error("request body is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

/** 모의 PG HTTP 서버(아직 listen하지 않음). 테스트 키가 아니면 던진다. */
export function createPgMock(o: PgMockOptions): Server {
  const keys = TEST_KEYS[o.mode];
  if (!keys.secret.test(o.secretKey) || !keys.client.test(o.clientKey)) throw new Error(`pg-mock: ${o.mode} needs test keys`);
  const auth = o.mode === "toss" ? `Basic ${Buffer.from(`${o.secretKey}:`).toString("base64")}` : `Bearer ${o.secretKey}`;
  /** 토스 paymentKey·Stripe 세션 ID → 결제사 쪽 객체. */
  const payments = new Map<string, Obj>();
  /** Stripe 세션 ID → 상품 이름(호스팅 페이지에만 보인다. 세션 객체 칸이 아니다). */
  const names = new Map<string, string>();
  /** 토스 멱등 키 → 첫 응답(처리 중이면 undefined). */
  const idempotent = new Map<string, Reply | undefined>();
  const calls: { method: string; path: string; idempotencyKey?: string; status: number }[] = [];
  const webhooks: { url: string; type: string; signed: boolean; status: number | "error" }[] = [];

  /** 웹훅 하나. 실패해도 던지지 않고 기록에 남긴다. */
  async function sendOne(type: string, object: Obj, sign: boolean): Promise<number | "error"> {
    if (o.webhookUrl === undefined) return "error";
    const body = JSON.stringify(o.mode === "toss"
      ? { eventType: type, createdAt: new Date().toISOString(), data: object }
      : { id: id("evt_"), object: "event", type, created: Math.floor(Date.now() / 1000), data: { object } });
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const secret = sign ? o.webhookSecret : undefined;
    if (secret !== undefined && o.mode === "toss") {
      const time = new Date().toISOString();
      headers["tosspayments-webhook-transmission-time"] = time;
      headers["tosspayments-webhook-signature"] = `v1:${createHmac("sha256", secret).update(`${body}:${time}`).digest("base64")}`;
    } else if (secret !== undefined) {
      const t = Math.floor(Date.now() / 1000);
      headers["Stripe-Signature"] = `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
    }
    let status: number | "error";
    try {
      status = (await fetch(o.webhookUrl, { method: "POST", headers, body, signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS) })).status;
    } catch {
      status = "error";
    }
    webhooks.push({ url: o.webhookUrl, type, signed: secret !== undefined, status });
    return status;
  }
  /** 같은 이벤트를 `times`번 동시에 보낸다. */
  const send = (type: string, object: Obj, times = 1, sign = o.signWebhooks !== false) =>
    Promise.all(Array.from({ length: times }, () => sendOne(type, { ...object }, sign)));
  const tossEvent = "PAYMENT_STATUS_CHANGED";
  const stripeEvent = (s: Obj) => (s.status === "expired" ? "checkout.session.expired" : "checkout.session.completed");

  /** 인증 뒤 10분이 지난 미승인 토스 결제를 만료로 바꾼다. */
  function current(key: string): Obj | undefined {
    const p = payments.get(key);
    if (p?.status === "IN_PROGRESS" && Date.parse(p.requestedAt as string) <= Date.now() - TOSS_CONFIRM_WINDOW_MS) p.status = "EXPIRED";
    return p;
  }

  function tossConfirm(body: Obj): Reply {
    const p = typeof body.paymentKey === "string" ? current(body.paymentKey) : undefined;
    if (p === undefined || p.orderId !== body.orderId) return tossError(404, "NOT_FOUND_PAYMENT", "존재하지 않는 결제 정보 입니다.");
    if (p.totalAmount !== body.amount) return tossError(400, "INVALID_REQUEST", "amount does not match the authorized amount");
    if (p.status === "EXPIRED") return tossError(400, "NOT_FOUND_PAYMENT_SESSION", "결제 시간이 만료되었습니다.");
    if (p.status !== "IN_PROGRESS") return tossError(400, "ALREADY_PROCESSED_PAYMENT", "이미 처리된 결제 입니다.");
    Object.assign(p, { status: "DONE", approvedAt: new Date().toISOString() });
    void send(tossEvent, p);
    return { status: 200, body: p };
  }

  function tossCancel(key: string, body: Obj): Reply {
    const p = current(key);
    if (p === undefined) return tossError(404, "NOT_FOUND_PAYMENT", "존재하지 않는 결제 정보 입니다.");
    if (p.status !== "DONE") return tossError(400, "NOT_CANCELABLE_PAYMENT", "취소 할 수 없는 결제 입니다.");
    const cancelReason = typeof body.cancelReason === "string" ? body.cancelReason : "";
    Object.assign(p, { status: "CANCELED", cancels: [{ cancelAmount: p.totalAmount, cancelReason, canceledAt: new Date().toISOString() }] });
    void send(tossEvent, p);
    return { status: 200, body: p };
  }

  function stripeCreate(form: URLSearchParams): Reply {
    const unit = Number(form.get("line_items[0][price_data][unit_amount]"));
    const quantity = Number(form.get("line_items[0][quantity]") ?? "1");
    const expiresAt = Number(form.get("expires_at") ?? Math.floor(Date.now() / 1000) + STRIPE_EXPIRY_S.max);
    const now = Math.floor(Date.now() / 1000);
    if (form.get("mode") !== "payment") return stripeError(400, "mode must be payment");
    if (!Number.isSafeInteger(unit) || unit < 1 || !Number.isSafeInteger(quantity) || quantity < 1) return stripeError(400, "line_items[0] needs a positive unit_amount and quantity");
    if (form.get("success_url") === null) return stripeError(400, "success_url is required");
    if (!Number.isInteger(expiresAt) || expiresAt < now + STRIPE_EXPIRY_S.min || expiresAt > now + STRIPE_EXPIRY_S.max) {
      return stripeError(400, "expires_at must be 30 minutes to 24 hours after creation");
    }
    const sid = id("cs_test_");
    const session: Obj = {
      id: sid, object: "checkout.session", mode: "payment", client_reference_id: form.get("client_reference_id"), amount_total: unit * quantity,
      currency: form.get("line_items[0][price_data][currency]"),
      payment_status: "unpaid", status: "open", expires_at: expiresAt, success_url: form.get("success_url"), url: new URL(`/stripe/checkout/${sid}`, o.publicUrl).href,
    };
    payments.set(sid, session);
    names.set(sid, form.get("line_items[0][price_data][product_data][name]") ?? "");
    return { status: 200, body: session };
  }

  function stripeExpire(sid: string): Reply {
    const s = payments.get(sid);
    if (s === undefined) return stripeError(404, `No such checkout.session: '${sid}'`);
    if (s.status !== "open") return stripeError(400, "Only Checkout Sessions with a status of open can be expired");
    s.status = "expired";
    void send(stripeEvent(s), s);
    return { status: 200, body: s };
  }

  /** 결제사 API(비밀 키 인증). */
  function api(req: IncomingMessage, path: string, raw: string): Reply {
    if (req.headers.authorization !== auth) return o.mode === "toss" ? tossError(401, "UNAUTHORIZED_KEY", "인증되지 않은 시크릿 키 혹은 클라이언트 키 입니다.") : stripeError(401, "Invalid API Key provided");
    const method = req.method ?? "GET";
    if (o.mode === "stripe") {
      if (method === "POST" && path === "/v1/checkout/sessions") return stripeCreate(new URLSearchParams(raw));
      const m = /^\/v1\/checkout\/sessions\/([^/]+)(\/expire)?$/.exec(path);
      if (m?.[1] !== undefined && method === "POST" && m[2] !== undefined) return stripeExpire(decodeURIComponent(m[1]));
      const s = m?.[1] === undefined || m[2] !== undefined ? undefined : payments.get(decodeURIComponent(m[1]));
      if (method === "GET" && m !== null) return s === undefined ? stripeError(404, "No such checkout.session") : { status: 200, body: s };
      return stripeError(404, "Unrecognized request URL");
    }
    const lookup = /^\/v1\/payments\/([^/]+)$/.exec(path)?.[1];
    if (method === "GET" && lookup !== undefined) {
      const p = current(decodeURIComponent(lookup));
      return p === undefined ? tossError(404, "NOT_FOUND_PAYMENT", "존재하지 않는 결제 정보 입니다.") : { status: 200, body: p };
    }
    if (method !== "POST") return tossError(404, "NOT_FOUND", "not found");
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return tossError(400, "INVALID_REQUEST", "body must be JSON");
    }
    if (!isObj(body)) return tossError(400, "INVALID_REQUEST", "body must be a JSON object");
    const cancel = /^\/v1\/payments\/([^/]+)\/cancel$/.exec(path)?.[1];
    const handle = () => path === "/v1/payments/confirm" ? tossConfirm(body) : cancel !== undefined ? tossCancel(decodeURIComponent(cancel), body) : tossError(404, "NOT_FOUND", "not found");
    // 멱등 키: 같은 키의 두 번째 요청은 처리 중이면 409, 끝났으면 첫 응답을 그대로 준다.
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string") return handle();
    if (idempotent.has(key)) return idempotent.get(key) ?? tossError(409, "IDEMPOTENT_REQUEST_PROCESSING", "이전 멱등 요청이 처리 중 입니다.");
    idempotent.set(key, undefined);
    const reply = handle();
    idempotent.set(key, reply);
    return reply;
  }

  /** 브라우저가 여는 결제창(토스식)·호스팅 결제 페이지(Stripe식). */
  function browser(method: string, path: string, q: URLSearchParams): Reply | undefined {
    if (o.mode === "toss" && path === "/toss/window") {
      if (q.get("clientKey") !== o.clientKey) return { status: 401, body: {}, html: page("결제창", "<p>클라이언트 키가 맞지 않습니다.</p>") };
      const amount = Number(q.get("amount"));
      const [orderId, successUrl, failUrl] = [q.get("orderId"), q.get("successUrl"), q.get("failUrl")];
      if (orderId === null || successUrl === null || failUrl === null || !Number.isSafeInteger(amount) || amount < 1) return { status: 400, body: {}, html: page("결제창", "<p>요청 값이 모자랍니다.</p>") };
      if (method === "GET") {
        const fields = hidden(Object.fromEntries(q));
        return { status: 200, body: {}, html: page("결제창", `<p>${esc(q.get("orderName") ?? "")} ${amount}원</p>
<form method="post" action="/toss/window">${fields}<button>카드 승인</button></form>
<form method="get" action="${esc(failUrl)}">${hidden({ code: "PAY_PROCESS_CANCELED", message: "사용자에 의해 결제가 취소되었습니다.", orderId })}<button>취소</button></form>`) };
      }
      const paymentKey = id("tgen_");
      payments.set(paymentKey, {
        paymentKey, orderId, orderName: q.get("orderName"), status: "IN_PROGRESS", totalAmount: amount, method: "카드",
        customerName: q.get("customerName"), customerMobilePhone: q.get("customerMobilePhone"), requestedAt: new Date().toISOString(), approvedAt: null,
      });
      const back = new URL(successUrl);
      for (const [k, v] of [["paymentType", "NORMAL"], ["orderId", orderId], ["paymentKey", paymentKey], ["amount", String(amount)]]) back.searchParams.set(k as string, v as string);
      return { status: 303, body: {}, location: back.href };
    }
    const sid = o.mode === "stripe" ? /^\/stripe\/checkout\/([^/]+)$/.exec(path)?.[1] : undefined;
    if (sid === undefined) return undefined;
    const s = payments.get(decodeURIComponent(sid));
    if (s === undefined) return { status: 404, body: {}, html: page("결제", "<p>세션이 없습니다.</p>") };
    if (s.status !== "open" || (s.expires_at as number) <= Date.now() / 1000) return { status: 410, body: {}, html: page("결제", "<p>세션이 끝났습니다.</p>") };
    if (method === "GET") return { status: 200, body: {}, html: page("결제", `<p>${esc(names.get(s.id as string) ?? "")} ${String(s.amount_total)}원</p><form method="post"><button>결제</button></form>`) };
    Object.assign(s, { payment_status: "paid", status: "complete" });
    void send(stripeEvent(s), s, o.duplicateEvents ?? 1);
    return { status: 303, body: {}, location: String(s.success_url).replace("{CHECKOUT_SESSION_ID}", s.id as string) };
  }

  /** 시험용 끝점: 기록 읽기와 웹훅 다시 보내기. */
  async function testing(method: string, path: string, raw: string): Promise<Reply | undefined> {
    if (method === "GET" && path === "/_test/records") return { status: 200, body: { calls, webhooks, payments: [...payments.values()] } };
    if (method !== "POST" || path !== "/_test/webhook") return undefined;
    const body = JSON.parse(raw) as { id?: unknown; times?: unknown; signed?: unknown };
    const target = typeof body.id === "string" ? (o.mode === "toss" ? current(body.id) : payments.get(body.id)) : undefined;
    if (target === undefined) return { status: 404, body: { error: "unknown payment" } };
    const times = typeof body.times === "number" ? body.times : 1;
    const statuses = await send(o.mode === "toss" ? tossEvent : stripeEvent(target), target, times, body.signed !== false);
    return { status: 200, body: { statuses } };
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://pg-mock");
    const method = req.method ?? "GET";
    const raw = await readBody(req);
    const form = method === "POST" && req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded") === true ? new URLSearchParams(raw) : undefined;
    const reply = (await testing(method, url.pathname, raw))
      ?? browser(method, url.pathname, o.mode === "toss" && form !== undefined ? form : url.searchParams)
      ?? (url.pathname.startsWith("/v1/") ? api(req, url.pathname, raw) : { status: 404, body: { error: "not found" } });
    if (!url.pathname.startsWith("/_test/")) {
      const key = req.headers["idempotency-key"];
      calls.push({ method, path: url.pathname, ...(typeof key === "string" ? { idempotencyKey: key } : {}), status: reply.status });
    }
    const headers: Record<string, string> = { "Cache-Control": "no-store", ...(reply.location === undefined ? {} : { Location: reply.location }) };
    if (reply.html !== undefined) res.writeHead(reply.status, { ...headers, "Content-Type": "text/html; charset=utf-8" }).end(reply.html);
    else res.writeHead(reply.status, { ...headers, "Content-Type": "application/json" }).end(JSON.stringify(reply.body));
  }

  return createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (res.headersSent) return void res.destroy();
      res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
    });
  });
}
