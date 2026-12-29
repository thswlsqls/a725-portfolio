// 앱 DB 하나에 플랫폼이 쥔 역할·스키마를 세운다. 초사용자 연결로 부른다. 여러 번 불러도 된다.
// 역할은 클러스터 전체 것이라 같은 클러스터의 다른 앱 DB와 함께 쓴다. 비밀번호는 부를 때마다 다시 건다.
import type { Sql } from "postgres";

/** 로그인하지 않은 방문자. JWT가 없거나 `role: app_anon`이면 PostgREST가 이 역할로 바꿔 탄다. */
export const ANON_ROLE = "app_anon";
/** 앱 주인. */
export const OWNER_ROLE = "app_owner";
/** PostgREST 접속 역할. NOINHERIT라 요청마다 위 둘 가운데 하나로 바꿔 타야 권한이 생긴다. */
export const AUTHENTICATOR_ROLE = "app_authenticator";
/** 모델 마이그레이션 전용 역할. 앱 스키마(`public`)에만 만들 수 있고 `platform` 스키마에는 USAGE가 없다. */
export const MIGRATOR_ROLE = "app_migrator";
/** 생성 앱의 테이블이 사는 스키마. 모델 SQL은 스키마 이름 없이 쓴다. */
export const APP_SCHEMA = "public";

/** 마이그레이션 세션에서 거절하는 명령. 테이블을 만든 역할은 그 테이블의 소유자라 Postgres가 정책·GRANT를 허락하므로 이벤트 트리거로 막는다.
 * 규칙(rule)은 테이블 소유자 권한으로 돌아 RLS를 건너뛰므로 함께 막는다. */
const MIGRATOR_REFUSED_TAGS = ["CREATE POLICY", "ALTER POLICY", "DROP POLICY", "GRANT", "REVOKE", "ALTER DEFAULT PRIVILEGES", "CREATE RULE"];

export interface RolePasswords {
  authenticator: string;
  migrator: string;
}

export function password(value: string, what: string): string {
  // 유틸리티 문장(ALTER ROLE)은 매개변수를 받지 않아 글자를 제한해 그대로 넣는다.
  if (!/^[A-Za-z0-9]{16,128}$/.test(value)) throw new Error(`${what} password must be 16 to 128 letters or digits`);
  return value;
}

/** 역할·`platform` 스키마·적용 기록 테이블·기본 권한·이벤트 트리거를 세운다. 한 트랜잭션이다. */
export async function prepareAppDb(admin: Sql, passwords: RolePasswords): Promise<void> {
  const authenticator = password(passwords.authenticator, AUTHENTICATOR_ROLE);
  const migrator = password(passwords.migrator, MIGRATOR_ROLE);
  const tags = MIGRATOR_REFUSED_TAGS.map((t) => `'${t}'`).join(", ");
  await admin.begin(async (tx) => {
    await tx.unsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${ANON_ROLE}') THEN CREATE ROLE ${ANON_ROLE}; END IF;
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${OWNER_ROLE}') THEN CREATE ROLE ${OWNER_ROLE}; END IF;
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${AUTHENTICATOR_ROLE}') THEN CREATE ROLE ${AUTHENTICATOR_ROLE}; END IF;
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${MIGRATOR_ROLE}') THEN CREATE ROLE ${MIGRATOR_ROLE}; END IF;
      END $$;
      ALTER ROLE ${ANON_ROLE} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
      ALTER ROLE ${OWNER_ROLE} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
      ALTER ROLE ${AUTHENTICATOR_ROLE} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${authenticator}';
      ALTER ROLE ${MIGRATOR_ROLE} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${migrator}';
      GRANT ${ANON_ROLE}, ${OWNER_ROLE} TO ${AUTHENTICATOR_ROLE};
      CREATE SCHEMA IF NOT EXISTS platform;
      REVOKE ALL ON SCHEMA platform FROM PUBLIC;
      CREATE TABLE IF NOT EXISTS platform.migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
      REVOKE CREATE ON SCHEMA ${APP_SCHEMA} FROM PUBLIC;
      GRANT USAGE, CREATE ON SCHEMA ${APP_SCHEMA} TO ${MIGRATOR_ROLE};
      GRANT USAGE ON SCHEMA ${APP_SCHEMA} TO ${ANON_ROLE}, ${OWNER_ROLE};
      -- 스키마 단위 기본 권한은 전역 기본값(PUBLIC EXECUTE)을 거두지 못해 역할 단위로 건다.
      ALTER DEFAULT PRIVILEGES FOR ROLE ${MIGRATOR_ROLE} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
      CREATE OR REPLACE FUNCTION platform.refuse_migrator_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF session_user = '${MIGRATOR_ROLE}' THEN
          RAISE EXCEPTION 'permission denied: % is not allowed in app migrations', tg_tag USING ERRCODE = 'insufficient_privilege';
        END IF;
      END $fn$;
      DROP EVENT TRIGGER IF EXISTS app_migrator_refuse;
      CREATE EVENT TRIGGER app_migrator_refuse ON ddl_command_start WHEN TAG IN (${tags}) EXECUTE FUNCTION platform.refuse_migrator_ddl();
      -- SECURITY DEFINER 함수는 소유자(app_migrator, 곧 테이블 소유자) 권한으로 돌아 RLS를 건너뛴다.
      -- 태그를 거르지 않고(CREATE/ALTER FUNCTION·PROCEDURE·ROUTINE 모두) 명령이 닿은 함수의 prosecdef를 본다.
      CREATE OR REPLACE FUNCTION platform.refuse_migrator_definer() RETURNS event_trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF session_user = '${MIGRATOR_ROLE}' AND EXISTS (
          SELECT FROM pg_event_trigger_ddl_commands() c JOIN pg_proc p ON p.oid = c.objid
          WHERE c.classid = 'pg_proc'::regclass AND p.prosecdef
        ) THEN
          RAISE EXCEPTION 'permission denied: SECURITY DEFINER is not allowed in app migrations' USING ERRCODE = 'insufficient_privilege';
        END IF;
      END $fn$;
      DROP EVENT TRIGGER IF EXISTS app_migrator_refuse_definer;
      CREATE EVENT TRIGGER app_migrator_refuse_definer ON ddl_command_end EXECUTE FUNCTION platform.refuse_migrator_definer();
    `).simple();
  });
}
