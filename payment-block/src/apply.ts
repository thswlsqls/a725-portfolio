// 플랫폼 적용기. advisory lock 아래에서
// ① 마이그레이션을 app_migrator 세션으로 이름순 적용 → ② 권한 표대로 모든 테이블에 RLS·정책·GRANT → ③ 모든 뷰에 security_invoker → ④ NOTIFY pgrst.
// 마이그레이션은 관리 연결에서 SET ROLE로 내려 돌리지 않는다(마이그레이션이 RESET ROLE로 돌아올 수 있다). app_migrator로 로그인한 연결을 따로 받는다.
import type { Sql } from "postgres";
import { grantStatements, readPermissions, type Relation } from "./grants.js";
import { PAY_ORDERS_VIEW } from "./pay-db.js";
import { APP_SCHEMA } from "./roles.js";

/** 앱의 마이그레이션 실행기(7_004_201)와 다른 열쇠. 같은 DB의 적용기 실행끼리만 줄을 선다. */
const LOCK_KEY = 7_004_202;
/** 잠금을 이보다 오래 기다리면 멈춰 선 실행 뒤에 매달리지 않고 실패한다. */
const LOCK_WAIT_MS = 30_000;
const LOCK_POLL_MS = 250;
/** 마이그레이션 파일 하나가 이보다 오래 돌면 쿼리를 취소한다. */
const MIGRATION_TIMEOUT_MS = 60_000;

export interface Migration {
  /** 파일 이름(예: `0002_slots.sql`). 이름순으로 적용하고 `platform.migrations`에 남긴다. */
  name: string;
  sql: string;
}

export interface ApplyInput {
  /** 초사용자(또는 앱 스키마 테이블을 고칠 수 있는) 연결. 잠금·기록·권한 생성에 쓴다. */
  admin: Sql;
  /** app_migrator로 로그인한 연결. 마이그레이션 본문만 여기서 돈다. */
  migrator: Sql;
  migrations: readonly Migration[];
  /** 권한 표 파일 내용. 없으면 모든 테이블이 owner다. */
  permissions?: string;
}

/** 마이그레이션 하나가 실패했다(문법·권한·제약). 모델이 고칠 수 있는 오류다. 그 파일은 기록되지 않는다. */
export class MigrationError extends Error {
  constructor(readonly migration: string, cause: unknown) {
    super(`migration ${migration} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

const RELATIONS = `
  SELECT c.relname AS name, CASE WHEN c.relkind = 'v' THEN 'view' ELSE 'table' END AS kind,
    ARRAY(SELECT p.polname::text FROM pg_policy p WHERE p.polrelid = c.oid ORDER BY 1) AS policies,
    ARRAY(SELECT s.relname::text FROM pg_depend d JOIN pg_class s ON s.oid = d.objid
          WHERE d.refobjid = c.oid AND d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
            AND s.relkind = 'S' AND d.deptype IN ('a', 'i') ORDER BY 1) AS sequences
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v')
    -- 결제 장부 뷰는 플랫폼이 칸 단위로 권한을 건다(pay-db.ts). 권한 표로 다시 걸지 않는다.
    AND c.relname <> '${PAY_ORDERS_VIEW}'
  ORDER BY 1`;

/** 아직 기록되지 않은 마이그레이션을 적용하고 권한을 다시 건다. 적용한 파일 이름을 돌려준다. 권한 표 오류면 마이그레이션 전에 던진다. */
export async function applyAppSchema(input: ApplyInput): Promise<string[]> {
  const permissions = readPermissions(input.permissions);
  const conn = await input.admin.reserve();
  try {
    const deadline = Date.now() + LOCK_WAIT_MS;
    while (!(await conn`SELECT pg_try_advisory_lock(${LOCK_KEY}) AS locked`)[0]?.locked) {
      if (Date.now() >= deadline) throw new Error(`apply: could not get the apply lock within ${LOCK_WAIT_MS} ms`);
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
    try {
      const done = new Set((await conn`SELECT name FROM platform.migrations`).map((r) => r.name as string));
      const pending = input.migrations.filter((m) => !done.has(m.name)).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const applied: string[] = [];
      let failure: MigrationError | undefined;
      let recordError: Error | undefined;
      for (const m of pending) {
        try {
          await input.migrator.begin((tx) => {
            const query = tx.unsafe(m.sql).simple();
            // 끝나지 않는 SQL이 잠금을 쥔 채 매달리지 않게 한 파일의 실행 시간을 묶는다. 취소되면 57014로 실패한다.
            // 취소 연결이 실패해도 거절이 처리되지 않은 채 남아 프로세스를 죽이지 않게 삼킨다. 쿼리는 서버 오류나 연결 종료로 끝난다.
            const timer = setTimeout(() => void Promise.resolve(query.cancel()).catch(() => undefined), MIGRATION_TIMEOUT_MS);
            return query.finally(() => clearTimeout(timer));
          });
        } catch (error) {
          failure = new MigrationError(m.name, error);
          break;
        }
        // 마이그레이션 커밋과 기록은 세션이 달라 한 트랜잭션이 아니다. 그 사이에 멈추면 다음 적용이 그 파일을 다시 돈다.
        // 기록 오류는 모델 탓이 아니라 MigrationError로 감싸지 않는다. 다만 권한 재적용은 건너뛰지 않는다.
        try {
          await conn`INSERT INTO platform.migrations (name) VALUES (${m.name})`;
        } catch (error) {
          recordError = error instanceof Error ? error : new Error(String(error));
          break;
        }
        applied.push(m.name);
      }
      // 실패해도 권한은 다시 건다. 이번 실행의 앞 파일이 이미 GRANT가 걸린 테이블의 RLS나 뷰의 security_invoker를 껐을 수 있다.
      const relations = (await conn.unsafe(RELATIONS, [APP_SCHEMA])) as unknown as Relation[];
      await conn.unsafe("BEGIN");
      try {
        for (const statement of grantStatements(relations, permissions)) await conn.unsafe(statement);
        // 커밋할 때 PostgREST에 닿는다.
        await conn.unsafe("NOTIFY pgrst, 'reload schema'");
        await conn.unsafe("COMMIT");
      } catch (error) {
        await conn.unsafe("ROLLBACK").catch(() => undefined);
        throw error;
      }
      if (recordError !== undefined) throw recordError;
      if (failure !== undefined) throw failure;
      return applied;
    } finally {
      // 해제 오류가 원래 오류를 가리지 않게 한다. 연결을 닫아도 풀린다.
      await conn`SELECT pg_advisory_unlock(${LOCK_KEY})`.catch(() => undefined);
    }
  } finally {
    conn.release();
  }
}
