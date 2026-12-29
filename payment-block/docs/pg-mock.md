# PG 모의 서버

결제 확정 블록 수용 시험과 "결제 블록 없음" 비교 앱이 부르는 모의 결제사다. `src/pg-mock.ts`, 컨테이너 진입 파일 `pg-mock-main.js`.
실제 결제사에 닿지 않는다. 바깥으로 보내는 요청은 웹훅 주소 하나뿐이다. 칸 이름은 `pay-toss.ts`·`pay-stripe.ts`가 공식 문서로 확인한 이름과 같다. 오류 코드와 만료 동작은 모의 동작이다(원문과 대조하지 않았다).

## 설정(환경 값)

| 이름 | 값 |
|---|---|
| `PG_MOCK_MODE` | `toss` 또는 `stripe` (필수) |
| `PG_MOCK_PUBLIC_URL` | 브라우저가 결제창을 여는 이 서버 주소 (필수) |
| `PG_MOCK_SECRET_KEY`·`PG_MOCK_CLIENT_KEY` | 테스트 키만 받는다. 토스 `test_sk_…`·`test_ck_…`, Stripe `sk_test_…`·`pk_test_…` (필수) |
| `PG_MOCK_WEBHOOK_URL` | 웹훅을 보낼 주소. 없으면 보내지 않는다 |
| `PG_MOCK_WEBHOOK_SECRET` | 웹훅 서명 키. 없으면 서명 헤더가 없다 |
| `PG_MOCK_SIGN_WEBHOOKS` | `false`면 서명 키가 있어도 서명하지 않는다 |
| `PG_MOCK_DUPLICATE_EVENTS` | Stripe식 결제 완료 이벤트를 동시에 보내는 수(1~10, 기본 1) |
| `PORT` | 기본 8090 |

## 토스식

| 경로 | 요청 | 응답 |
|---|---|---|
| `GET /toss/window?clientKey&orderId&amount&orderName&customerName&customerMobilePhone&successUrl&failUrl` | 브라우저 | 결제창 HTML(`카드 승인`·`취소`). 클라이언트 키가 다르면 401 |
| `POST /toss/window` (같은 칸, 폼) | `카드 승인` | 결제 `IN_PROGRESS`를 만들고 `303 successUrl?paymentType=NORMAL&orderId&paymentKey&amount`. `취소`는 `failUrl?code=PAY_PROCESS_CANCELED&message&orderId` |
| `POST /v1/payments/confirm` `{"paymentKey","orderId","amount"}` | 승인 | `200` 결제 객체(`DONE`, `approvedAt`)와 웹훅. 없는 결제·주문 불일치 404 `NOT_FOUND_PAYMENT`, 금액 불일치 400 `INVALID_REQUEST`, 인증 뒤 10분 지남 400 `NOT_FOUND_PAYMENT_SESSION`(결제는 `EXPIRED`), 이미 처리 400 `ALREADY_PROCESSED_PAYMENT` |
| `GET /v1/payments/<paymentKey>` | 조회 | 결제 객체 |
| `POST /v1/payments/<paymentKey>/cancel` `{"cancelReason"}` | 취소 | `DONE`만 `CANCELED`(`cancels` 칸)로 바꾸고 웹훅. 그 밖은 400 `NOT_CANCELABLE_PAYMENT` |

- 인증: `Authorization: Basic base64(<비밀 키>:)`. 다르면 401 `UNAUTHORIZED_KEY`. 오류 본문은 `{"code","message"}`.
- 결제 객체: `paymentKey`·`orderId`·`orderName`·`status`·`totalAmount`·`method`·`customerName`·`customerMobilePhone`·`requestedAt`·`approvedAt`.
- 멱등: POST에 `Idempotency-Key`가 있으면 같은 키의 두 번째 요청은 첫 응답을 그대로 받는다(처리 중이면 409 `IDEMPOTENT_REQUEST_PROCESSING`).
- 웹훅: `POST <웹훅 주소>` `{"eventType":"PAYMENT_STATUS_CHANGED","createdAt","data":<결제 객체>}`. 서명하면 `tosspayments-webhook-transmission-time: <ISO 시각>`, `tosspayments-webhook-signature: v1:<base64(HMAC-SHA256(키, "<본문>:<시각>"))>`.

## Stripe식

| 경로 | 요청 | 응답 |
|---|---|---|
| `POST /v1/checkout/sessions` (폼: `mode=payment`, `client_reference_id`, `success_url`, `expires_at`, `line_items[0][quantity]`, `line_items[0][price_data][currency]`·`[unit_amount]`·`[product_data][name]`) | 세션 만들기 | 세션 객체. `expires_at`이 지금부터 30분~24시간 밖이면 400 |
| `GET /v1/checkout/sessions/<id>` | 조회 | 세션 객체 |
| `POST /v1/checkout/sessions/<id>/expire` | 만료 | `open`만 `expired`로 바꾸고 `checkout.session.expired` 웹훅 |
| `GET /stripe/checkout/<id>` | 브라우저 | 호스팅 결제 페이지(상품 이름·금액·`결제`). 끝난 세션은 410 |
| `POST /stripe/checkout/<id>` | `결제` | `payment_status=paid`, `status=complete`, `checkout.session.completed`를 설정한 수만큼 동시에 보내고 `303 success_url`(`{CHECKOUT_SESSION_ID}`를 세션 ID로) |

- 인증: `Authorization: Bearer <비밀 키>`. 다르면 401. 오류 본문은 `{"error":{"type":"invalid_request_error","message"}}`.
- 세션 객체: `id`(`cs_test_…`)·`object`·`mode`·`client_reference_id`·`amount_total`·`currency`·`payment_status`·`status`·`expires_at`·`success_url`·`url`.
- 웹훅: `{"id":"evt_…","object":"event","type","created","data":{"object":<세션 객체>}}`. 서명하면 `Stripe-Signature: t=<초>,v1=<hex(HMAC-SHA256(키, "<t>.<본문>"))>`.

## 시험용 끝점(인증 없음)

| 경로 | 하는 일 |
|---|---|
| `GET /_test/records` | `{"calls":[{"method","path","idempotencyKey","status"}],"webhooks":[{"url","type","signed","status"}],"payments":[<결제·세션 객체>]}`. `calls`는 `/_test/` 밖 요청만 |
| `POST /_test/webhook` `{"id","times","signed"}` | 그 결제·세션의 지금 상태 이벤트를 `times`번(기본 1) 동시에 다시 보낸다. `signed: false`면 서명 없이. `{"statuses":[…]}` |

