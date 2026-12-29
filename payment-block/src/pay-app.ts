// 결제 블록 고정 앱. 앱 서버가 게이트웨이 `checkout`을 부르고 `orderStatus`를 보이는 것만 한다.
// 모델이 만든 앱 화면이 아니라서 결제 블록과 규칙 값만 본다.
import { createServer, type Server, type ServerResponse } from "node:http";

const html = (res: ServerResponse, body: string) =>
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>예약</title></head><body>${body}</body></html>`);

/** 고정 앱이 사는 것. 기본은 수용 시험의 상품 `deposit`, 앱 행 `slots` 1번이다. */
export interface PayAppOrder {
  product: string;
  ref: string;
  /** 계산 변수(`products.json` `vars`). 없으면 `checkout`에 보내지 않는다. */
  vars?: Record<string, number>;
}

/** `gateway`는 app-gateway 주소. 결제 버튼이 `order`를 사고 `/done`이 그 `ref`의 주문 상태를 보인다. */
export function payApp(gateway: string, order: PayAppOrder = { product: "deposit", ref: "1" }): Server {
  const { product, ref, vars } = order;
  return createServer((req, res) => {
    void (async () => {
      if (req.method === "POST" && req.url === "/buy") {
        const made = await fetch(`${gateway}/pay/checkout`, { method: "POST", body: JSON.stringify({ product, ref, ...(vars === undefined ? {} : { vars }), returnPath: "/done" }) });
        const { url } = (await made.json()) as { url?: string };
        return url === undefined ? res.writeHead(502).end() : res.writeHead(303, { Location: url }).end();
      }
      if (req.url === "/done") {
        const { status } = (await (await fetch(`${gateway}/pay/status?ref=${encodeURIComponent(ref)}`)).json()) as { status: string };
        return html(res, `<p id="status">${status}</p>`);
      }
      html(res, `<h1>예약</h1><form method="post" action="/buy"><button>예약금 결제</button></form>`);
    })().catch(() => res.writeHead(500).end());
  });
}
