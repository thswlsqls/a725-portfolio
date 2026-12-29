// 플랫폼 예시 실행기. 결제 블록 규칙 값과 기본 권한 어휘로 집행되는 예시를 모델 없이 상황·행동·단언까지 플랫폼이 돈다.
// 돈 예시는 161 고정 앱(pay-app.ts)에서 결제 끝까지 HTTP로 몰고, 장부(pay.orders)와 모의 PG 기록(`/_test/records`)을 읽는다.
// 권한 예시는 게이트웨이 `/data/`(익명)와, 되돌리는 트랜잭션 안의 app_anon 역할(데이터 API가 익명 요청에 쓰는 역할)로 읽고 쓴다.
// 규칙 값은 쓰지 않는다(쓰면 감사에 앱 주인이 쓴 것으로 남는다). 권한 예시는 되돌려 앱 테이블 행이 그대로다.
// 돈 예시는 ref_table이 비었으면 시험 행을 넣고 끝에 지운다. 모델 트리거가 삭제를 막거나 다른 표에 행을 만들어 앱 표 행 수가 넣기 전과 다르면
// 남은 것을 actual 끝에 적는다. 판정은 결제 결과대로 두고, 남은 행은 지우지 않는다(트리거를 끄면 모델 코드 대신 플랫폼이 앱 데이터를 고친다).
// 앱 테이블·타입·기본값·트리거는 모델이 쓴 것이라 초사용자 세션에서 건드리지 않는다. authenticator로 로그인한 연결(데이터 API와 같은 세션 사용자)에서
// app_owner·app_anon으로 바꿔 돈다. 모델 코드가 `SET ROLE`을 불러도 authenticator가 속한 역할 밖으로 나가지 못한다.
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Sql, TransactionSql } from "postgres";
import { payApp } from "./pay-app.js";
import { ANON_ROLE, APP_SCHEMA, OWNER_ROLE } from "./roles.js";

/**
 * 플랫폼이 도는 예시 하나. 돈: 규칙 값 `amount`(와 `per` 변수 곱)로 `product`를 사면 `expected_amount`가 결제된다.
 * 권한: 로그인하지 않은 방문자가 `table`을 읽거나(`read`) 만들 수(`create`) 있는지가 `allowed`다(`owner`면 못 한다).
 */
export type BlockExample =
  | { id: string; kind: "money"; product: string; ref_table: string; amount: number; per?: { var: string; value: number }; expected_amount: number }
  | { id: string; kind: "permission"; table: string; action: "read" | "create"; allowed: "public" | "owner" };

export interface BlockExampleResult {
  id: string;
  passed: boolean;
  /** 본 것(실패 까닭 포함). */
  actual: string;
}

/** 예시를 돌릴 앱 백엔드. 결제 블록이 켜진 게이트웨이여야 돈 예시가 돈다. */
export interface ExampleStack {
  gateway: string;
  pgMock: string;
  /** 앱 DB 초사용자 연결. 플랫폼 표(장부 `pay.orders`, 규칙 값 `platform.pay_rules`)만 읽는다. */
  admin: Sql;
  /** authenticator로 로그인한 앱 DB 연결. 앱 테이블에 닿는 문장(시험 행 넣기·지우기, 익명 읽기·만들기)은 모두 여기서 돈다. */
  app: Sql;
  /**
   * 앱 테이블 주인으로 로그인한 연결(앱 서버가 DB에 직접 붙는 구성의 역할: 미리보기가 테이블을 만들고 app_owner는 읽기만 받는다). 있으면 돈 예시의 시험 행 찾기·넣기·지우기와
   * 행 수 세기를 `app`의 app_owner 대신 이 연결에서 한다(앱이 행을 쓰는 것과 같은 역할이다).
   */
  rows?: Sql;
}

/** 플랫폼 예시 실행기 진입 파일(block-examples-main.ts). 게이트웨이와 같은 dist에 있다. */
export const BLOCK_EXAMPLES_ENTRY = "block-examples-main.js";

const BUYER = { name: "김손님", phone: "01012345678" };
const PAID_WAIT_MS = 10_000;
/** 넣을 값이 없는 NOT NULL 칸에 타입 범주(pg_type.typcategory)별로 넣는 글자 값. 범주에 없으면 "x"를 넣어 보고, 칸에 안 맞으면 시험 행을 만들지 못한 것이다. */
const FILLER: Record<string, string> = { N: "1", B: "true", D: "now", T: "1 day", A: "{}", S: "x" };

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
const tableOf = (name: string) => `${ident(APP_SCHEMA)}.${ident(name)}`;
const codeOf = (error: unknown) => (error as { code?: unknown }).code;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** 되돌리기 위해 트랜잭션 안에서 던진다. */
class Rollback extends Error {}

/** 예시를 차례로 돈다. 한 예시의 오류는 그 예시의 실패로 남기고 다음으로 간다. */
export async function runBlockExamples(stack: ExampleStack, examples: readonly BlockExample[]): Promise<BlockExampleResult[]> {
  const results: BlockExampleResult[] = [];
  for (const e of examples) {
    try {
      const [passed, actual] = e.kind === "money" ? await money(stack, e) : await permission(stack, e);
      results.push({ id: e.id, passed, actual });
    } catch (error) {
      results.push({ id: e.id, passed: false, actual: `error: ${messageOf(error)}` });
    }
  }
  return results;
}

async function money(stack: ExampleStack, e: Extract<BlockExample, { kind: "money" }>): Promise<[boolean, string]> {
  const [rule] = await stack.admin<{ amount: number; per: string | null }[]>`SELECT amount, per FROM platform.pay_rules WHERE product = ${e.product}`;
  const want = `${e.amount}${e.per === undefined ? "" : ` per ${e.per.var}`}`;
  const have = rule === undefined ? "none" : `${rule.amount}${rule.per === null ? "" : ` per ${rule.per}`}`;
  if (have !== want) return [false, `price rule is ${have}, the example needs ${want}`];
  const ref = await refRow(stack, e.ref_table);
  let result: [boolean, string];
  try {
    result = await pay(stack, e, ref.id);
  } catch (error) {
    result = [false, `error: ${messageOf(error)}`];
  }
  if (ref.before === undefined) return result;
  const left = await cleanUp(stack, e.ref_table, ref.id, ref.before);
  return left === "" ? result : [result[0], `${result[1]}; ${left}`];
}

/** 고정 앱에서 `ref` 행으로 결제 끝까지 간다. */
async function pay(stack: ExampleStack, e: Extract<BlockExample, { kind: "money" }>, ref: string): Promise<[boolean, string]> {
  const app = payApp(stack.gateway, { product: e.product, ref, ...(e.per === undefined ? {} : { vars: { [e.per.var]: e.per.value } }) });
  try {
    await new Promise<void>((resolve, reject) => {
      app.once("error", reject);
      app.listen(0, "127.0.0.1", resolve);
    });
    const bought = await fetch(`http://127.0.0.1:${(app.address() as AddressInfo).port}/buy`, { method: "POST", redirect: "manual" });
    const page = bought.headers.get("location");
    if (page === null) return [false, `the app's checkout answered ${bought.status}`];
    const orderId = new URL(page).pathname.split("/").pop() ?? "";
    const sent = await fetch(page, { method: "POST", redirect: "manual", body: new URLSearchParams(BUYER) });
    const provider = new URL(sent.headers.get("location") ?? page);
    // 토스식: 결제창 승인 → 성공 주소에서 게이트웨이가 승인한다. Stripe식: 호스팅 페이지 결제 → 웹훅이 장부를 바꾼다.
    const toss = provider.pathname === "/toss/window";
    const approved = await fetch(toss ? new URL(provider.pathname, provider) : provider, { method: "POST", redirect: "manual", ...(toss ? { body: provider.searchParams } : {}) });
    const back = approved.headers.get("location");
    if (toss && back !== null) await fetch(back, { redirect: "manual" });
    const order = await paidOrder(stack.admin, orderId);
    const records = (await (await fetch(`${stack.pgMock}/_test/records`)).json()) as { payments: Record<string, unknown>[] };
    const payment = records.payments.find((p) => p.orderId === orderId || p.client_reference_id === orderId);
    const charged = [payment?.totalAmount, payment?.amount_total].find((v): v is number => typeof v === "number");
    const passed = order?.status === "paid" && order.amount === e.expected_amount && charged === e.expected_amount;
    return [passed, `order ${order?.status ?? "missing"} ${order?.amount ?? "-"}, PG ${charged ?? "-"}, expected ${e.expected_amount}`];
  } finally {
    if (app.listening) await new Promise((r) => app.close(r));
  }
}

/**
 * refRow가 넣은 시험 행을 지운다. 던지지 않는다. 삭제 오류와, 넣기 전(`before`)과 행 수가 달라진 앱 표를 글로 돌려준다(없으면 빈 글).
 * 트리거가 삭제를 막거나 건너뛴 행, 트리거가 다른 표에 만든 행이 여기 잡힌다. 남은 행은 지우지 않는다.
 */
async function cleanUp(stack: ExampleStack, table: string, id: string, before: ReadonlyMap<string, number>): Promise<string> {
  const notes: string[] = [];
  try {
    await rowTx(stack, (tx) => tx.unsafe(`DELETE FROM ${tableOf(table)} WHERE id::text = $1`, [id]));
  } catch (error) {
    notes.push(`could not delete the test row ${table} id=${id}: ${String(codeOf(error))} ${messageOf(error)}`);
  }
  try {
    const after = await rowTx(stack, rowCounts);
    const left = [...after].flatMap(([t, n]) => {
      const d = n - (before.get(t) ?? 0);
      return d === 0 ? [] : [`${t} ${d > 0 ? "+" : ""}${d}`];
    });
    if (left.length > 0) notes.push(`app rows left: ${left.join(", ")}`);
  } catch (error) {
    notes.push(`could not count app rows: ${messageOf(error)}`);
  }
  return notes.join("; ");
}

/** 앱 스키마 표마다 행 수. app_owner(권한 적용기가 모든 표에 app_owner 읽기를 건다)나 `rows`의 테이블 주인으로 센다. */
async function rowCounts(tx: TransactionSql): Promise<Map<string, number>> {
  const tables = await tx<{ name: string }[]>`SELECT relname AS name FROM pg_class WHERE relnamespace = ${APP_SCHEMA}::regnamespace AND relkind IN ('r', 'p') ORDER BY 1`;
  const counts = new Map<string, number>();
  for (const { name } of tables) counts.set(name, (await tx.unsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${tableOf(name)}`))[0]?.n ?? 0);
  return counts;
}

/** 웹훅으로 바뀌는 경우(Stripe식)까지 기다린 주문 행. */
async function paidOrder(admin: Sql, id: string): Promise<{ status: string; amount: number } | undefined> {
  const end = Date.now() + PAID_WAIT_MS;
  for (;;) {
    const [row] = await admin<{ status: string; amount: number }[]>`SELECT status, amount FROM pay.orders WHERE id::text = ${id}`;
    if (row?.status !== "pending" || Date.now() > end) return row;
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** checkout이 묶을 앱 행. 없으면 app_owner(`rows`가 있으면 테이블 주인)로 하나 넣어 커밋하고, 넣기 전 앱 표 행 수(`before`)를 함께 돌려준다 — 부르는 쪽이 cleanUp으로 지운다. */
async function refRow(stack: ExampleStack, table: string): Promise<{ id: string; before?: Map<string, number> }> {
  return rowTx(stack, async (tx) => {
    const [found] = await tx.unsafe<{ id: string }[]>(`SELECT id::text AS id FROM ${tableOf(table)} ORDER BY id LIMIT 1`);
    if (found !== undefined) return { id: found.id };
    const before = await rowCounts(tx);
    return { id: (await (await testRow(tx, table, true))()) ?? "", before };
  });
}

/** authenticator 연결에서 트랜잭션 하나를 열고 app_owner로 바꿔 `use`를 돈다. */
async function appTx<T>(app: Sql, use: (tx: TransactionSql) => Promise<T>): Promise<T> {
  return app.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL ROLE ${OWNER_ROLE}`);
    return use(tx);
  }) as Promise<T>;
}

/** 돈 예시의 시험 행 트랜잭션. `rows`가 있으면 그 연결의 로그인 역할, 없으면 app_owner. */
async function rowTx<T>(stack: ExampleStack, use: (tx: TransactionSql) => Promise<T>): Promise<T> {
  return stack.rows === undefined ? appTx(stack.app, use) : (stack.rows.begin(use) as Promise<T>);
}

async function permission(stack: ExampleStack, e: Extract<BlockExample, { kind: "permission" }>): Promise<[boolean, string]> {
  if (e.action === "create") {
    const made = await asVisitor(stack.app, e.table, "create");
    return [made === (e.allowed === "public" ? "inserted" : "denied"), `app_anon insert: ${made}`];
  }
  const res = await fetch(`${stack.gateway}/data/${encodeURIComponent(e.table)}`);
  const body = await res.text();
  const shown = res.status === 200 && body.trim() !== "[]" ? "rows" : res.status === 200 ? "[]" : denied(res.status, body) ? "denied" : `${res.status}`;
  const seen = await asVisitor(stack.app, e.table, "read");
  const hidden = (shown === "[]" || shown === "denied") && (seen === "0" || seen === "denied");
  const passed = e.allowed === "owner" ? hidden : res.status === 200 && Number(seen) > 0;
  return [passed, `GET /data/${e.table}: ${shown}; app_anon sees ${seen} row(s) with one row present`];
}

const denied = (status: number, body: string) => (status === 401 || status === 403) && body.includes('"42501"');

/**
 * 되돌리는 트랜잭션 하나에서 app_anon으로 표를 읽거나(행 수) 시험 행을 넣는다. 읽기는 그 전에 표가 비었으면 app_owner로 시험 행 하나를 넣는다.
 * 결과: 행 수 또는 `inserted`, 권한 거부(42501)면 `denied`, 그 밖의 DB 오류면 `error <코드>: <메시지>`. 시험 행을 만들지 못하면 던진다.
 */
async function asVisitor(app: Sql, table: string, action: "read" | "create"): Promise<string> {
  let out = "";
  await appTx(app, async (tx) => {
    let insert: (() => Promise<unknown>) | undefined;
    if (action === "create") insert = await testRow(tx, table, false);
    else if ((await tx.unsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${tableOf(table)}`))[0]?.n === 0) await (await testRow(tx, table, false))();
    await tx.unsafe(`SET LOCAL ROLE ${ANON_ROLE}`);
    try {
      out = insert !== undefined ? (await insert(), "inserted") : String((await tx.unsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${tableOf(table)}`))[0]?.n);
    } catch (error) {
      out = codeOf(error) === "42501" ? "denied" : `error ${String(codeOf(error))}: ${messageOf(error)}`;
    }
    throw new Rollback();
  }).catch((error: unknown) => {
    if (!(error instanceof Rollback)) throw error;
  });
  return out;
}

/**
 * 표에 시험 행 하나를 넣는 함수를 만든다(값은 지금 역할로 고르고, 넣기는 부를 때의 역할로 한다). NOT NULL인데 기본값이 없는 칸만 채운다:
 * 외래 키 칸은 참조하는 표의 있는 행, 나머지는 타입 범주별 값. `returning`이면 새 행의 id 글자를 돌려준다.
 * 지금 역할로 한 번 넣어 보고 되돌린다. 참조할 행이 없거나 값이 칸에 안 맞으면(22P02 변환 오류·CHECK 등) 던진다 —
 * 그 오류가 app_anon의 권한 거부보다 먼저 나서 권한 결과로 읽히지 않게 한다.
 */
async function testRow(tx: TransactionSql, table: string, returning: boolean): Promise<() => Promise<string | undefined>> {
  const columns = await tx<{ name: string; type: string; category: string; label: string | null; ref_table: string | null; ref_column: string | null }[]>`
    SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, t.typcategory AS category,
      (SELECT e.enumlabel FROM pg_enum e WHERE e.enumtypid = t.oid ORDER BY e.enumsortorder LIMIT 1) AS label,
      f.confrelid::regclass::text AS ref_table, fa.attname AS ref_column
    FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
      LEFT JOIN LATERAL (SELECT c.confrelid, c.confkey[1] AS key FROM pg_constraint c
        WHERE c.conrelid = a.attrelid AND c.contype = 'f' AND c.conkey = ARRAY[a.attnum] LIMIT 1) f ON true
      LEFT JOIN pg_attribute fa ON fa.attrelid = f.confrelid AND fa.attnum = f.key
    WHERE a.attrelid = to_regclass(${tableOf(table)}) AND a.attnum > 0 AND NOT a.attisdropped AND a.attnotnull
      AND NOT a.atthasdef AND a.attidentity = '' AND a.attgenerated = ''
    ORDER BY a.attnum`;
  const values: string[] = [];
  for (const c of columns) {
    if (c.ref_table !== null && c.ref_column !== null) {
      const [row] = await tx.unsafe<{ v: string }[]>(`SELECT ${ident(c.ref_column)}::text AS v FROM ${c.ref_table} LIMIT 1`);
      if (row === undefined) throw new Error(`cannot make a test row in ${table}: no row in ${c.ref_table} for ${c.name} to point at`);
      values.push(row.v);
    } else {
      values.push(c.label ?? (c.type === "uuid" ? randomUUID() : c.type === "json" || c.type === "jsonb" ? "{}" : (FILLER[c.category] ?? "x")));
    }
  }
  const into = columns.length === 0
    ? `${tableOf(table)} DEFAULT VALUES`
    : `${tableOf(table)} (${columns.map((c) => ident(c.name)).join(", ")}) VALUES (${columns.map((c, i) => `$${i + 1}::text::${c.type}`).join(", ")})`;
  const insert = `INSERT INTO ${into}${returning ? " RETURNING id::text AS id" : ""}`;
  await tx.savepoint(async (sp) => {
    await sp.unsafe(insert, values);
    throw new Rollback();
  }).catch((error: unknown) => {
    if (!(error instanceof Rollback)) throw new Error(`cannot make a test row in ${table}: ${messageOf(error)}`);
  });
  return async () => (await tx.unsafe<{ id: string }[]>(insert, values))[0]?.id;
}
