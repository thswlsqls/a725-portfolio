// Stripe Checkout식 어댑터: 호스팅 세션을 만들고, 성공 주소에서는 확정하지 않으며, 웹훅이 오면 세션을 다시 읽어 반영한다.
// 칸 이름은 공식 문서(docs.stripe.com/api/checkout/sessions, /webhooks "Verify manually", /checkout/fulfillment).
import { createHmac, timingSafeEqual } from "node:crypto";
import type { PayProvider, PayStart } from "./pay.js";
import type { Order } from "./pay-store.js";

const TIMEOUT_MS = 5_000;
/** 서명 시각 허용 폭(Stripe 라이브러리 기본 5분). */
const SIGNATURE_TOLERANCE_S = 300;
/**
 * 세션 만료 하한. Stripe는 세션을 만든 시각에서 30분~24시간만 받는다. 요청 전에 계산한 시각이 그만큼 늦게 도착하므로 1분을 더한다.
 * 그래서 N이 이보다 짧으면 세션은 이 길이로 만들고, N 뒤의 `paid`는 늦은 결제로 남는다.
 */
export const STRIPE_MIN_EXPIRY_MINUTES = 31;
const MAX_EXPIRY_MINUTES = 24 * 60;

export interface StripeOptions {
  /** 결제사 API 주소. 실제는 `https://api.stripe.com`, 시험은 모의 서버. */
  apiBase: string;
  secretKey: string;
  /** 웹훅 엔드포인트 서명 비밀(`whsec_…`). */
  webhookSecret?: string;
}

export interface StripeProvider extends PayProvider {
  /** 주문의 Checkout 세션(`expires_at` = N분)을 만들고 호스팅 결제 페이지 주소를 돌려준다(플랫폼 결제 페이지가 부른다). */
  start(order: Order, page: PayStart): Promise<string>;
}

interface Session {
  id?: unknown;
  client_reference_id?: unknown;
  amount_total?: unknown;
  payment_status?: unknown;
  status?: unknown;
  url?: unknown;
}

export function stripeProvider(o: StripeOptions): StripeProvider {
  const authorization = `Bearer ${o.secretKey}`;
  return {
    name: "stripe",
    // `Stripe-Signature: t=<초>,v1=<hex>[,v1=…]`, 서명 대상 `{t}.{본문}`, HMAC-SHA256.
    signature(header, raw) {
      const value = header("stripe-signature");
      if (value === undefined) return "absent";
      if (o.webhookSecret === undefined) return "invalid";
      const parts = value.split(",").map((p) => p.trim().split("="));
      const t = parts.find(([k]) => k === "t")?.[1];
      if (t === undefined || !/^\d+$/.test(t) || Math.abs(Date.now() / 1000 - Number(t)) > SIGNATURE_TOLERANCE_S) return "invalid";
      const digest = createHmac("sha256", o.webhookSecret).update(Buffer.concat([Buffer.from(`${t}.`), raw])).digest();
      const match = parts.some(([k, v]) => {
        const sig = Buffer.from(v ?? "", "hex");
        return k === "v1" && sig.length === digest.length && timingSafeEqual(sig, digest);
      });
      return match ? "valid" : "invalid";
    },
    webhookTarget(raw) {
      try {
        const event = JSON.parse(raw.toString()) as { type?: unknown; data?: { object?: { id?: unknown } } };
        const id = event.data?.object?.id;
        return typeof event.type === "string" && event.type.startsWith("checkout.session.") && typeof id === "string" ? id : undefined;
      } catch {
        return undefined;
      }
    },
    async lookup(id) {
      const res = await fetch(new URL(`/v1/checkout/sessions/${encodeURIComponent(id)}`, o.apiBase), { headers: { Authorization: authorization }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.status === 404) return undefined;
      if (!res.ok) throw new Error(`stripe answered ${res.status}`);
      const s = (await res.json()) as Session;
      if (typeof s.id !== "string" || typeof s.client_reference_id !== "string" || typeof s.amount_total !== "number") return undefined;
      // 세션 만료는 결제 취소가 아니다. 한 주문에 세션이 둘이면 다른 세션으로 결제 중일 수 있어 장부를 바꾸지 않는다(자리는 N분 뒤 풀린다).
      return { id: s.id, orderId: s.client_reference_id, amount: s.amount_total, state: s.payment_status === "paid" ? "paid" : "open" };
    },
    async start(order, page) {
      const minutes = Math.min(Math.max(page.holdMinutes, STRIPE_MIN_EXPIRY_MINUTES), MAX_EXPIRY_MINUTES);
      const form = new URLSearchParams({
        mode: "payment",
        client_reference_id: order.id,
        success_url: page.successUrl,
        cancel_url: page.failUrl,
        "metadata[customer_name]": page.customerName,
        "metadata[customer_phone]": page.customerPhone,
        expires_at: String(Math.floor(Date.now() / 1000) + minutes * 60),
        "line_items[0][quantity]": "1",
        "line_items[0][price_data][currency]": "krw",
        "line_items[0][price_data][unit_amount]": String(order.amount),
        "line_items[0][price_data][product_data][name]": page.productName,
      });
      const res = await fetch(new URL("/v1/checkout/sessions", o.apiBase), {
        method: "POST", headers: { Authorization: authorization, "Content-Type": "application/x-www-form-urlencoded" }, body: form, signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const s = (await res.json()) as Session;
      if (!res.ok || typeof s.url !== "string") throw new Error(`stripe answered ${res.status}`);
      return s.url;
    },
  };
}
