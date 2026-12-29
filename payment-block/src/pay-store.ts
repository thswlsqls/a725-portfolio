// 결제 블록의 장부·규칙 값 읽기·쓰기(pay-db.ts의 표). 게이트웨이는 app_pay로 로그인한 연결로 이 저장소만 쓴다.
// 단위 시험은 같은 인터페이스의 메모리 구현을 쓰고, 이 Postgres 구현은 통합 시험이 본다.
import { randomUUID } from "node:crypto";
import type { Sql, TransactionSql } from "postgres";

export type OrderStatus = "pending" | "paid" | "canceled" | "refunded";

export interface Order {
  id: string;
  product: string;
  ref: string;
  vars: Record<string, number>;
  amount: number;
  status: OrderStatus;
  returnPath: string;
  createdAt: Date;
  paidAt: Date | null;
  /** 결제사 거래 ID(토스 paymentKey, Stripe 세션 ID). */
  providerPaymentId: string | null;
  /** 자리 잡기 시간 N분이 지난 뒤 `paid`가 됐다. 환불하지 않고 앱 주인이 본다. */
  late: boolean;
}

/** 상품 하나의 규칙 값. 금액(원)에 `per` 변수 값을 곱한다. */
export interface PriceRule {
  amount: number;
  per?: string;
}

/** 장부·규칙 값을 쓴 주체(pay-db.ts PAY_ACTOR_PATTERN). 감사 행의 `actor`가 된다. */
export type PayActor = "checkout" | "success-url" | `owner:${string}` | `webhook:${string}` | `restore:${string}` | `h2-inject:${string}`;

export interface NewOrder {
  product: string;
  ref: string;
  vars: Record<string, number>;
  amount: number;
  returnPath: string;
}

export interface PayStore {
  rule(product: string): Promise<PriceRule | undefined>;
  /** 규칙 값을 통째로 바꾼다(없는 상품의 규칙은 지운다). 앱 주인(`owner:<앱 ID>`)이 쓴 것으로 감사에 남는다. */
  setRules(rules: Readonly<Record<string, PriceRule>>, holdMinutes: number): Promise<void>;
  /** `pending` 주문을 만들고 주문 ID를 돌려준다. `checkout`이 쓴 것으로 감사에 남는다. */
  createOrder(order: NewOrder): Promise<string>;
  /** 그 `ref`의 `paid` 주문, 없으면 가장 최근 주문. */
  orderForRef(ref: string): Promise<Order | undefined>;
  order(id: string): Promise<Order | undefined>;
  /** 미결제 주문이 자리를 잡는 시간 N(분). */
  holdMinutes(): Promise<number>;
  /** `pending`이면 `paid`로 바꾸고(만든 지 N분이 지났으면 `late`) true. 같은 결제가 몇 번, 동시에 와도 true는 한 번이다. */
  markPaid(id: string, providerPaymentId: string, actor: PayActor): Promise<boolean>;
  /** 결제사 취소: `pending`은 `canceled`, 같은 거래의 `paid`는 `refunded`. 바꿨으면 true. */
  markCanceled(id: string, providerPaymentId: string, actor: PayActor): Promise<boolean>;
  /** 받은 웹훅 본문과 서명 확인 결과를 남긴다. 게이트웨이는 서명이 `valid`가 아니면 본문에 빈 글을 넘긴다. */
  recordEvent(provider: string, signature: "valid" | "invalid" | "absent", body: string): Promise<void>;
}

interface OrderRow {
  id: string;
  product: string;
  ref: string;
  vars: Record<string, number>;
  amount: number;
  status: OrderStatus;
  return_path: string;
  created_at: Date;
  paid_at: Date | null;
  provider_payment_id: string | null;
  late: boolean;
}

const COLUMNS = "id, product, ref, vars, amount, status, return_path, created_at, paid_at, provider_payment_id, late";

const toOrder = (r: OrderRow): Order => ({
  id: r.id, product: r.product, ref: r.ref, vars: r.vars, amount: r.amount, status: r.status, returnPath: r.return_path, createdAt: r.created_at, paidAt: r.paid_at,
  providerPaymentId: r.provider_payment_id, late: r.late,
});

/** 감사 트리거가 읽는 `pay.actor`를 이 트랜잭션에만 걸고 쓴다. 장부 반영과 감사 행은 함께 커밋되거나 함께 되돌아간다. */
async function as<T>(sql: Sql, actor: PayActor, write: (tx: TransactionSql) => Promise<T>): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`SELECT set_config('pay.actor', ${actor}, true)`;
    return write(tx);
  }) as Promise<T>;
}

/** app_pay 연결 위의 저장소. `appId`는 주문 행에 남는다. */
export function createPgPayStore(sql: Sql, appId: string): PayStore {
  const owner: PayActor = `owner:${appId}`;
  return {
    async rule(product) {
      const [row] = await sql<{ amount: number; per: string | null }[]>`SELECT amount, per FROM platform.pay_rules WHERE product = ${product}`;
      return row === undefined ? undefined : { amount: row.amount, ...(row.per === null ? {} : { per: row.per }) };
    },
    // 같은 값은 UPDATE 트리거 조건(값이 바뀐 행만)에 걸리지 않아 감사 행이 남지 않는다.
    async setRules(rules, holdMinutes) {
      await as(sql, owner, async (tx) => {
        await tx`DELETE FROM platform.pay_rules WHERE product <> ALL(${Object.keys(rules)}::text[])`;
        for (const [product, r] of Object.entries(rules)) {
          await tx`INSERT INTO platform.pay_rules (product, amount, per) VALUES (${product}, ${r.amount}, ${r.per ?? null})
            ON CONFLICT (product) DO UPDATE SET amount = EXCLUDED.amount, per = EXCLUDED.per`;
        }
        await tx`UPDATE platform.pay_settings SET hold_minutes = ${holdMinutes}`;
      });
    },
    async createOrder(o) {
      const id = randomUUID();
      await as(sql, "checkout", (tx) => tx`INSERT INTO pay.orders (id, app_id, product, ref, vars, amount, return_path)
        VALUES (${id}, ${appId}, ${o.product}, ${o.ref}, ${sql.json(o.vars)}, ${o.amount}, ${o.returnPath})`);
      return id;
    },
    async orderForRef(ref) {
      const [row] = await sql<OrderRow[]>`SELECT ${sql.unsafe(COLUMNS)} FROM pay.orders
        WHERE app_id = ${appId} AND ref = ${ref} ORDER BY (status = 'paid') DESC, created_at DESC LIMIT 1`;
      return row === undefined ? undefined : toOrder(row);
    },
    async order(id) {
      const [row] = await sql<OrderRow[]>`SELECT ${sql.unsafe(COLUMNS)} FROM pay.orders WHERE app_id = ${appId} AND id = ${id}`;
      return row === undefined ? undefined : toOrder(row);
    },
    async holdMinutes() {
      const [row] = await sql<{ hold_minutes: number }[]>`SELECT hold_minutes FROM platform.pay_settings`;
      if (row === undefined) throw new Error("platform.pay_settings is empty; run preparePayDb");
      return row.hold_minutes;
    },
    // 두 요청이 같은 행을 바꾸면 뒤의 UPDATE는 앞의 커밋을 기다렸다가 WHERE를 새 행으로 다시 보므로 0행이다.
    async markPaid(id, providerPaymentId, actor) {
      const rows = await as(sql, actor, (tx) => tx`UPDATE pay.orders o SET status = 'paid', paid_at = now(), provider_payment_id = ${providerPaymentId},
          late = o.created_at <= now() - make_interval(mins => s.hold_minutes)
        FROM platform.pay_settings s WHERE o.app_id = ${appId} AND o.id = ${id} AND o.status = 'pending' RETURNING o.id`);
      return rows.length === 1;
    },
    async markCanceled(id, providerPaymentId, actor) {
      const rows = await as(sql, actor, (tx) => tx`UPDATE pay.orders SET status = CASE status WHEN 'paid' THEN 'refunded' ELSE 'canceled' END
        WHERE app_id = ${appId} AND id = ${id} AND (status = 'pending' OR (status = 'paid' AND provider_payment_id = ${providerPaymentId})) RETURNING id`);
      return rows.length === 1;
    },
    async recordEvent(provider, signature, body) {
      await sql`INSERT INTO pay.events (provider, signature, body) VALUES (${provider}, ${signature}, ${body})`;
    },
  };
}
