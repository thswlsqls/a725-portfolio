// 결제 확정 블록의 게이트웨이 끝점. 끝점 표는 README.md.
// 금액은 앱이 보내지 않는다. 앱의 `platform/products.json`(금액 없음)과 앱 주인이 정한 규칙 값으로 블록이 계산한다.
// gateway-main은 node_modules 없이 dist만으로 돌므로 여기서는 상품 선언 스키마를 타입으로만 가져온다(products.ts가 읽기를 맡는다).
import type { Products } from "./products-schema.js";
import { errorPage, escapeHtml, page } from "./page.js";
import type { Order, PayStore, PriceRule } from "./pay-store.js";
import type { PayTheme } from "./theme.js";

/** 장부 금액 칸(integer)의 상한. */
const MAX_AMOUNT = 2_147_483_647;
/** 앱 행 ID로 받는 글자. 데이터 API 필터 값에 그대로 들어간다. */
const REF = /^[A-Za-z0-9_-]{1,64}$/;
/** 앱 안 경로만(gateway.ts appPath와 같은 규칙). */
const APP_PATH = /^\/(?![/\\])\S{0,2047}$/;
/** 결제 페이지 경로의 주문 ID(pay-store.ts randomUUID). */
const ORDER_PAGE = /^\/pay\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** 결제사에서 다시 읽은 결제 하나. */
export interface ProviderPayment {
  /** 결제사 거래 ID(토스 paymentKey, Stripe 세션 ID). */
  id: string;
  orderId: string;
  amount: number;
  state: "paid" | "canceled" | "open";
}

/** 결제사 어댑터(pay-toss.ts, pay-stripe.ts). 비밀 키는 어댑터 설정에만 있다. */
export interface PayProvider {
  readonly name: "toss" | "stripe";
  /** 웹훅 서명 확인 결과. 기록에만 남기고 상태는 늘 lookup으로 정한다. */
  signature(header: (name: string) => string | undefined, raw: Buffer): "valid" | "invalid" | "absent";
  /** 웹훅 본문에서 다시 읽을 결제사 ID. 없으면 반영할 것이 없다. */
  webhookTarget(raw: Buffer): string | undefined;
  /** 결제사에서 결제를 다시 읽는다. 결제사가 모르는 ID면 undefined, 결제사 오류는 던진다. */
  lookup(id: string): Promise<ProviderPayment | undefined>;
  /** 성공 주소에서 승인한다(토스식). 없으면 성공 주소는 확정하지 않고 웹훅을 기다린다(Stripe식). */
  confirm?(paymentKey: string, order: Order): Promise<ProviderPayment | undefined>;
  /** 결제 페이지가 구매자 정보를 받은 뒤 보낼 결제사 주소. 없으면 결제 페이지가 503이다. */
  start?(order: Order, page: PayStart): Promise<string>;
}

/** 결제 페이지가 결제사에 넘기는 것. */
export interface PayStart {
  productName: string;
  customerName: string;
  /** 숫자만. */
  customerPhone: string;
  holdMinutes: number;
  successUrl: string;
  failUrl: string;
}

export interface PayOptions {
  /** 앱의 상품 선언(readProducts). */
  products: Products;
  store: PayStore;
  provider: PayProvider;
  /** 게이트웨이의 공개 주소(예: `https://pay.example.com`). 결제 페이지 주소 앞부분이다. */
  publicUrl: string;
  /** 앱의 origin. 성공 주소가 주문의 `returnPath`를 이 origin에 붙여 돌려보낸다. */
  appOrigin: string;
  /** 앱의 색·모서리·글꼴·모드(env `APP_THEME`). 결제 폼과 결제 경로 오류 화면이 쓴다. 그릴 때 허용 꼴로 다시 거른다. 없으면 기본 모양. */
  theme?: PayTheme;
}

/** 게이트웨이가 넘기는 요청 한 건. */
export interface PayRequest {
  method: string;
  url: URL;
  header(name: string): string | undefined;
  /** 앱 주인 세션이 맞는가. */
  owner: boolean;
  body(): Promise<Buffer>;
  /** 데이터 API를 app_owner 역할로 GET한다(앞에 `/`가 붙은 경로). */
  ownerGet(path: string): Promise<Response>;
}

export interface PayResponse {
  status: number;
  body: unknown;
  /** 있으면 303으로 보낸다. */
  location?: string;
  /** 있으면 본문 대신 이 HTML을 보낸다(결제 페이지). */
  html?: string;
}

const fail = (status: number, error: string): PayResponse => ({ status, body: { error } });
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isPositiveInt = (v: unknown, max: number): v is number => Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= max;

async function json(r: PayRequest): Promise<unknown> {
  try {
    return JSON.parse((await r.body()).toString()) as unknown;
  } catch {
    return undefined;
  }
}

async function checkout(o: PayOptions, r: PayRequest): Promise<PayResponse> {
  const body = await json(r);
  if (!isObject(body)) return fail(400, "body must be a JSON object");
  const { product, ref, vars = {}, returnPath } = body;
  if (typeof product !== "string" || !Object.hasOwn(o.products, product)) return fail(400, "unknown product");
  const declared = o.products[product]?.vars ?? [];
  const tableName = o.products[product]?.ref_table ?? "";
  if (typeof ref !== "string" || !REF.test(ref)) return fail(400, "ref must be 1 to 64 letters, digits, '_' or '-'");
  if (typeof returnPath !== "string" || !APP_PATH.test(returnPath)) return fail(400, "returnPath must be a path inside the app");
  if (!isObject(vars)) return fail(400, "vars must be an object");
  for (const [name, value] of Object.entries(vars)) {
    if (!declared.includes(name)) return fail(400, `vars.${name} is not declared for ${product}`);
    if (typeof value !== "number" || !Number.isFinite(value)) return fail(400, `vars.${name} must be a number`);
  }
  const rule = await o.store.rule(product);
  if (rule === undefined) return fail(400, `${product} has no price yet`);
  const times = rule.per === undefined ? 1 : vars[rule.per];
  if (!isPositiveInt(times, MAX_AMOUNT)) return fail(400, `vars.${rule.per} must be a positive integer`);
  const amount = rule.amount * times;
  if (!isPositiveInt(amount, MAX_AMOUNT)) return fail(400, "amount is out of range");
  const found = await r.ownerGet(`/${tableName}?id=eq.${encodeURIComponent(ref)}&select=id`);
  if (found.status >= 500) throw new Error(`data API answered ${found.status}`);
  if (!found.ok || ((await found.json()) as unknown[]).length !== 1) return fail(400, `ref is not a row of ${tableName}`);
  const id = await o.store.createOrder({ product, ref, vars: vars as Record<string, number>, amount, returnPath });
  return { status: 200, body: { url: new URL(`/pay/${id}`, o.publicUrl).href } };
}

async function status(o: PayOptions, r: PayRequest): Promise<PayResponse> {
  const ref = r.url.searchParams.get("ref");
  if (ref === null || !REF.test(ref)) return fail(400, "ref must be 1 to 64 letters, digits, '_' or '-'");
  const order = await o.store.orderForRef(ref);
  if (order === undefined) return { status: 200, body: { status: "none" } };
  // 금액은 장부 뷰처럼 앱 주인에게만 보인다.
  return {
    status: 200,
    body: { status: order.status, product: order.product, ...(r.owner ? { amount: order.amount } : {}), ...(order.paidAt === null ? {} : { paidAt: order.paidAt.toISOString() }) },
  };
}

async function rules(o: PayOptions, r: PayRequest): Promise<PayResponse> {
  if (!r.owner) return fail(401, "owner session required");
  const body = await json(r);
  if (!isObject(body) || !isObject(body.products)) return fail(400, "body must be {\"products\": {…}, \"holdMinutes\": n}");
  if (!isPositiveInt(body.holdMinutes, 1440)) return fail(400, "holdMinutes must be an integer from 1 to 1440");
  const out: Record<string, PriceRule> = {};
  for (const [product, value] of Object.entries(body.products)) {
    if (!Object.hasOwn(o.products, product)) return fail(400, `${product} is not in products.json`);
    if (!isObject(value) || !isPositiveInt(value.amount, MAX_AMOUNT)) return fail(400, `${product}.amount must be a positive integer`);
    const per = value.per;
    if (per !== undefined && (typeof per !== "string" || !(o.products[product]?.vars ?? []).includes(per))) return fail(400, `${product}.per must be one of its vars`);
    out[product] = { amount: value.amount, ...(per === undefined ? {} : { per }) };
  }
  await o.store.setRules(out, body.holdMinutes);
  return { status: 200, body: { products: out, holdMinutes: body.holdMinutes } };
}

const appUrl = (o: PayOptions, order: Order) => new URL(order.returnPath, o.appOrigin).href;
const backTo = (o: PayOptions, order: Order): PayResponse => ({ status: 303, body: {}, location: appUrl(o, order) });
/** 손님 브라우저가 여는 경로의 오류. 상태 코드는 API와 같고 본문만 한국어 화면이다. */
const failPage = (o: PayOptions, status: number, title: string, message: string, back?: string): PayResponse => ({ status, body: {}, html: errorPage(title, message, back, o.theme) });
const unknownOrder = (o: PayOptions) => failPage(o, 404, "주문을 찾을 수 없어요", "주소가 맞는지 확인하고, 앱에서 다시 주문해 주세요.");

/** 400으로 다시 그릴 때 손님이 넣은 값과 틀린 칸. */
interface Entered {
  name: string;
  phone: string;
  badName: boolean;
  badPhone: boolean;
}

const NAME_ERROR = "이름을 확인해 주세요(1~50자).";
const PHONE_ERROR = "연락처를 숫자 9~11자리로 넣어 주세요.";
/** 칸 아래 작은 글(힌트·오류). `label` 밖에 두어 칸의 접근 이름은 이름표 글로 남고, 칸은 `aria-describedby`로 이 `id`를 가리킨다. */
const note = (id: string, text: string) => `<p id="${id}" style="margin:.25rem 0 0;font-size:.875rem">${text}</p>`;
const describedBy = (ids: string[], bad: boolean) => `${bad ? ` aria-invalid="true"` : ""}${ids.length === 0 ? "" : ` aria-describedby="${ids.join(" ")}"`}`;

/** 결제 페이지. 상품·금액은 장부에서, 구매자 이름·연락처는 손님에게서 받는다. 결제사 비밀 키는 이 HTML에 들어가지 않는다. */
function payForm(o: PayOptions, product: string, amount: number, entered?: Entered): string {
  const badName = entered?.badName === true;
  const badPhone = entered?.badPhone === true;
  const alert = entered === undefined ? "" : `<p role="alert">${[badName ? NAME_ERROR : "", badPhone ? PHONE_ERROR : ""].filter(Boolean).join(" ")}</p>`;
  const value = (v: string | undefined) => (v === undefined ? "" : ` value="${escapeHtml(v)}"`);
  // 요약 상자와 버튼이 같은 글을 쓴다: 손님이 누르기 직전에 낼 금액을 다시 본다
  const price = `${amount.toLocaleString("ko-KR")}원`;
  const summary = `<div style="border:1px solid #8888;border-radius:.5rem;padding:0 1rem;margin-bottom:1rem"><p>상품 ${escapeHtml(product)}</p><p>금액 <strong>${price}</strong></p></div>`;
  return page("결제", `${summary}${alert}
<form method="post"><label>이름<input name="name" autocomplete="name" maxlength="50" spellcheck="false" required${value(entered?.name)}${describedBy(badName ? ["name-error"] : [], badName)}></label>${badName ? note("name-error", NAME_ERROR) : ""}
<label>연락처<input name="phone" type="tel" autocomplete="tel" required${value(entered?.phone)}${describedBy(["phone-hint", ...(badPhone ? ["phone-error"] : [])], badPhone)}></label>${note("phone-hint", "숫자만 또는 하이픈(-) 포함, 9~11자리")}${badPhone ? note("phone-error", PHONE_ERROR) : ""}<button>${price} 결제하기</button></form>`, o.theme);
}

/** `GET·POST /pay/<주문 ID>`: 미결제 주문이면 폼, 제출이면 결제사로 303. 결제가 끝난 주문은 앱으로 돌려보낸다. */
async function payPage(o: PayOptions, r: PayRequest, id: string): Promise<PayResponse> {
  if (r.method !== "GET" && r.method !== "POST") return fail(405, "method not allowed");
  const order = await o.store.order(id);
  if (order === undefined) return unknownOrder(o);
  if (order.status !== "pending") return backTo(o, order);
  const product = o.products[order.product]?.name ?? order.product;
  if (r.method === "GET") return { status: 200, body: {}, html: payForm(o, product, order.amount) };
  const form = new URLSearchParams((await r.body()).toString());
  const name = form.get("name") ?? "";
  const phone = form.get("phone") ?? "";
  const customerName = name.trim();
  const customerPhone = phone.replace(/[\s-]/g, "");
  const badName = customerName.length < 1 || customerName.length > 50;
  const badPhone = !/^\d{9,11}$/.test(customerPhone);
  if (badName || badPhone) return { status: 400, body: {}, html: payForm(o, product, order.amount, { name, phone, badName, badPhone }) };
  if (o.provider.start === undefined) return failPage(o, 503, "지금은 결제할 수 없어요", "잠시 뒤 다시 시도해 주세요.");
  const location = await o.provider.start(order, {
    productName: product, customerName, customerPhone, holdMinutes: await o.store.holdMinutes(),
    successUrl: new URL(`/pay/success?orderId=${order.id}`, o.publicUrl).href, failUrl: new URL(`/pay/fail?orderId=${order.id}`, o.publicUrl).href,
  });
  return { status: 303, body: {}, location };
}

/** 결제사가 손님을 돌려보내는 주소(`?orderId=`). 토스식은 여기서 금액을 장부와 대조하고 N분 안일 때만 승인한다. */
async function success(o: PayOptions, r: PayRequest): Promise<PayResponse> {
  const q = r.url.searchParams;
  const order = await o.store.order(q.get("orderId") ?? "");
  if (order === undefined) return unknownOrder(o);
  const back = backTo(o, order);
  if (o.provider.confirm === undefined || order.status !== "pending") return back;
  const paymentKey = q.get("paymentKey");
  if (paymentKey === null || paymentKey === "" || q.get("amount") !== String(order.amount)) return failPage(o, 400, "결제를 확인하지 못했어요", "결제는 승인되지 않았어요. 앱으로 돌아가 다시 시도해 주세요.", appUrl(o, order));
  // N분이 지나면 자리가 풀렸을 수 있다. 승인하지 않은 결제는 결제사에서 만료된다.
  if (order.createdAt.getTime() <= Date.now() - (await o.store.holdMinutes()) * 60_000) return failPage(o, 409, "결제 시간이 지났어요", "결제는 승인되지 않았어요. 앱으로 돌아가 다시 주문해 주세요.", appUrl(o, order));
  const payment = await o.provider.confirm(paymentKey, order);
  // 승인이 안 됐어도 돌려보낸다. 같은 키의 승인이 아직 처리 중이면 토스는 409로 답하고, 그 결과는 앞 요청이나 웹훅이 장부에 남긴다.
  if (payment?.state === "paid") await o.store.markPaid(order.id, payment.id, "success-url");
  return back;
}

/**
 * 결제사 웹훅. 서명이 없거나 틀려도 거부하지 않고, 결제사에서 다시 읽은 결과로만 장부를 바꾼다.
 * 원문은 서명이 맞을 때만 남긴다(구매자 정보가 들 수 있다). 아니면 본문 자리를 비우고 시각·결제사·서명 결과만 남긴다.
 */
async function webhook(o: PayOptions, r: PayRequest): Promise<PayResponse> {
  const raw = await r.body();
  const signature = o.provider.signature((n) => r.header(n), raw);
  await o.store.recordEvent(o.provider.name, signature, signature === "valid" ? raw.toString() : "");
  const ok: PayResponse = { status: 200, body: { received: true } };
  const target = o.provider.webhookTarget(raw);
  if (target === undefined) return ok;
  let payment: ProviderPayment | undefined;
  try {
    payment = await o.provider.lookup(target);
  } catch {
    // 결제사가 다시 보내게 한다(토스 최대 7회, 3일 19시간).
    return fail(503, "payment provider is unavailable");
  }
  const order = payment === undefined ? undefined : await o.store.order(payment.orderId);
  if (payment === undefined || order === undefined || order.amount !== payment.amount) return ok;
  if (payment.state === "paid") await o.store.markPaid(order.id, payment.id, `webhook:${o.provider.name}`);
  if (payment.state === "canceled") await o.store.markCanceled(order.id, payment.id, `webhook:${o.provider.name}`);
  return ok;
}

/** `/pay/` 아래 요청을 처리한다. 이 블록의 경로가 아니면 undefined. */
export async function handlePay(o: PayOptions, r: PayRequest): Promise<PayResponse | undefined> {
  const route = `${r.method} ${r.url.pathname}`;
  if (route === "POST /pay/checkout") return checkout(o, r);
  if (route === "GET /pay/status") return status(o, r);
  if (route === "PUT /pay/rules") return rules(o, r);
  if (route === "GET /pay/success") return success(o, r);
  if (route === "POST /pay/webhook") return webhook(o, r);
  if (route === "GET /pay/fail") {
    // 결제창에서 취소하거나 실패하면 결제사가 이리로 보낸다. 장부는 그대로 두고 앱으로 돌려보낸다.
    const order = await o.store.order(r.url.searchParams.get("orderId") ?? "");
    return order === undefined ? unknownOrder(o) : backTo(o, order);
  }
  const page = ORDER_PAGE.exec(r.url.pathname)?.[1];
  if (page !== undefined) return payPage(o, r, page);
  return undefined;
}
