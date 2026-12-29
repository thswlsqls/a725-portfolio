// 토스페이먼츠식 어댑터: 성공 주소에서 서버가 승인하고, 웹훅은 결제를 다시 읽어 반영한다.
// 칸 이름·헤더는 공식 문서(docs.tosspayments.com/reference, /reference/using-api/idempotency-key, /reference/using-api/webhook-events).
import { createHmac, timingSafeEqual } from "node:crypto";
import type { PayProvider, PayStart, ProviderPayment } from "./pay.js";
import type { Order } from "./pay-store.js";

/** 승인 호출 상한. 웹훅 안의 재조회는 응답 10초 안에 끝나야 해서 더 짧다. */
const CONFIRM_TIMEOUT_MS = 30_000;
const LOOKUP_TIMEOUT_MS = 5_000;

export interface TossOptions {
  /** 결제사 API 주소. 실제는 `https://api.tosspayments.com`, 시험은 모의 서버. */
  apiBase: string;
  secretKey: string;
  /** 웹훅 서명 보안 키. 없으면 서명은 늘 `absent`·`invalid`로 남는다. */
  webhookSecret?: string;
  /**
   * 결제창 주소와 클라이언트 키. 둘 다 있으면 결제 페이지가 결제창 주소에 주문·구매자 칸을 붙여 보낸다(PG 모의 서버 `/toss/window`).
   * 실제 토스 결제창은 브라우저 SDK로 여는 것이라 이 방식이 아니다.
   */
  windowUrl?: string;
  clientKey?: string;
}

interface TossPayment {
  paymentKey?: unknown;
  orderId?: unknown;
  totalAmount?: unknown;
  status?: unknown;
}

/** DONE만 결제 완료, CANCELED만 취소다. 부분 취소·만료·중단은 장부를 바꾸지 않는다. */
function toPayment(p: TossPayment): ProviderPayment | undefined {
  if (typeof p.paymentKey !== "string" || typeof p.orderId !== "string" || typeof p.totalAmount !== "number") return undefined;
  const state = p.status === "DONE" ? "paid" : p.status === "CANCELED" ? "canceled" : "open";
  return { id: p.paymentKey, orderId: p.orderId, amount: p.totalAmount, state };
}

function windowStart(windowUrl: string, clientKey: string) {
  return (order: Order, page: PayStart): Promise<string> => {
    const url = new URL(windowUrl);
    const fields = {
      clientKey, orderId: order.id, orderName: page.productName, amount: String(order.amount),
      customerName: page.customerName, customerMobilePhone: page.customerPhone, successUrl: page.successUrl, failUrl: page.failUrl,
    };
    for (const [k, v] of Object.entries(fields)) url.searchParams.set(k, v);
    return Promise.resolve(url.href);
  };
}

export function tossProvider(o: TossOptions): PayProvider {
  // Basic 인증: 비밀 키 뒤에 `:`를 붙여 base64.
  const authorization = `Basic ${Buffer.from(`${o.secretKey}:`).toString("base64")}`;
  return {
    name: "toss",
    // `tosspayments-webhook-signature: v1:<base64>,v1:<base64>`, 서명 대상 `{본문}:{tosspayments-webhook-transmission-time}`, HMAC-SHA256.
    signature(header, raw) {
      const value = header("tosspayments-webhook-signature");
      const time = header("tosspayments-webhook-transmission-time");
      if (value === undefined || time === undefined) return "absent";
      if (o.webhookSecret === undefined) return "invalid";
      const digest = createHmac("sha256", o.webhookSecret).update(Buffer.concat([raw, Buffer.from(`:${time}`)])).digest();
      const match = value.split(",").some((part) => {
        const sig = Buffer.from(part.trim().replace(/^v1:/, ""), "base64");
        return part.trim().startsWith("v1:") && sig.length === digest.length && timingSafeEqual(sig, digest);
      });
      return match ? "valid" : "invalid";
    },
    webhookTarget(raw) {
      try {
        const event = JSON.parse(raw.toString()) as { eventType?: unknown; data?: { paymentKey?: unknown } };
        return event.eventType === "PAYMENT_STATUS_CHANGED" && typeof event.data?.paymentKey === "string" ? event.data.paymentKey : undefined;
      } catch {
        return undefined;
      }
    },
    async lookup(id) {
      const res = await fetch(new URL(`/v1/payments/${encodeURIComponent(id)}`, o.apiBase), { headers: { Authorization: authorization }, signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
      if (res.status === 404) return undefined;
      if (!res.ok) throw new Error(`toss answered ${res.status}`);
      return toPayment((await res.json()) as TossPayment);
    },
    // 주문 ID를 멱등 키로 붙여, 성공 주소가 두 번 열려도 결제사는 승인을 한 번만 하고 첫 응답을 다시 준다.
    async confirm(paymentKey: string, order: Order) {
      const res = await fetch(new URL("/v1/payments/confirm", o.apiBase), {
        method: "POST",
        headers: { Authorization: authorization, "Content-Type": "application/json", "Idempotency-Key": order.id },
        body: JSON.stringify({ paymentKey, orderId: order.id, amount: order.amount }),
        signal: AbortSignal.timeout(CONFIRM_TIMEOUT_MS),
      });
      return res.ok ? toPayment((await res.json()) as TossPayment) : undefined;
    },
    ...(o.windowUrl === undefined || o.clientKey === undefined ? {} : { start: windowStart(o.windowUrl, o.clientKey) }),
  };
}
