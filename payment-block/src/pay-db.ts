// 결제 블록의 DB 몫. 앱 DB 하나에 `pay` 스키마(주문 장부·결제사 이벤트), `platform` 규칙 값 표,
// 앱이 데이터 API로 읽는 `public.pay_orders` 뷰, 블록 전용 역할 app_pay, 장부·규칙 값의 append-only 감사(`platform.audit_log`)를 세운다. prepareAppDb 뒤, 초사용자 연결로 부른다. 여러 번 불러도 된다.
import type { Sql } from "postgres";
import { ANON_ROLE, APP_SCHEMA, MIGRATOR_ROLE, OWNER_ROLE, password } from "./roles.js";

/** 결제 블록(게이트웨이)이 로그인하는 역할. `pay` 쓰기와 `platform.pay_*`만 가진다. 앱 테이블 권한은 없다. */
export const PAY_ROLE = "app_pay";
/** 감사 표와 감사 트리거 함수의 소유자(로그인 없음). 블록 역할도 앱 역할도 감사 표의 소유자가 아니다. */
export const AUDIT_OWNER_ROLE = "app_audit_owner";
/** 감사 트리거가 받는 `pay.actor` 값. 쓰기 트랜잭션 첫머리에 `set_config('pay.actor', <값>, true)`로 건다. */
const PAY_ACTOR_PATTERN = "^(checkout|success-url|(owner|webhook|restore|h2-inject):[A-Za-z0-9_.-]{1,64})$";
/** 감사하는 표. INSERT 트리거와 값이 바뀐 UPDATE 트리거를 따로 건다. */
const AUDITED_TABLES = ["pay.orders", "platform.pay_rules", "platform.pay_settings"] as const;
/** 결제 블록 장부를 옮겨 갈 때 읽는 표(selfhost export `db/pay-ledger.sql`). 웹훅 원문 `pay.events`는 구매자 정보가 들 수 있어 넣지 않는다. */
export const PAY_LEDGER_TABLES = [...AUDITED_TABLES, "platform.audit_log"] as const;
/** 앱이 읽는 장부 뷰. 플랫폼(초사용자) 소유라 적용기가 권한을 다시 걸지 않는다(apply.ts). */
export const PAY_ORDERS_VIEW = "pay_orders";
/** 로그인하지 않은 방문자가 읽는 칸. 빈자리 계산용이다. 금액·결제사 거래 ID는 앱 주인만 읽는다. */
export const PAY_ORDERS_PUBLIC_COLUMNS = ["ref", "status", "vars", "created_at", "holds"] as const;
/** app_pay 연결 수 상한. 게이트웨이 풀 4(gateway-main.ts) + 점검 1. 셀프호스트 앱 DB는 이만큼을 예약 연결(`reserved_connections`)로 띄운다. */
export const PAY_CONNECTION_LIMIT = 5;
/** 미결제 주문이 자리를 잡는 기본 시간(분). 토스식은 결제 인증 뒤 10분 안에 승인해야 하고, Stripe 세션 만료 하한은 30분이다. */
export const DEFAULT_HOLD_MINUTES = { toss: 10, stripe: 30 } as const;

export interface PayDbOptions {
  /** 이 앱 DB의 앱 ID. 뷰가 이 앱 행만 보인다. */
  appId: string;
  /** app_pay 로그인 비밀번호. */
  password: string;
  /** 규칙 값 표가 비었을 때 넣는 자리 잡기 시간(분). 이미 있으면 바꾸지 않는다. */
  holdMinutes: number;
}

export async function preparePayDb(admin: Sql, options: PayDbOptions): Promise<void> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(options.appId)) throw new Error("appId must be 1 to 64 letters, digits, '_' or '-'");
  const secret = password(options.password, PAY_ROLE);
  const hold = options.holdMinutes;
  if (!Number.isInteger(hold) || hold < 1 || hold > 1440) throw new Error("holdMinutes must be an integer from 1 to 1440");
  const view = `${APP_SCHEMA}.${PAY_ORDERS_VIEW}`;
  await admin.begin(async (tx) => {
    await tx.unsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${PAY_ROLE}') THEN CREATE ROLE ${PAY_ROLE}; END IF;
      END $$;
      ALTER ROLE ${PAY_ROLE} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${secret}';
      -- 역할 한도. 블록 쓰기는 한 문장 트랜잭션이라 웹훅 10초 응답 안에 끝나야 한다. 바꾸면 PR에 적는다.
      ALTER ROLE ${PAY_ROLE} SET statement_timeout = '3s';
      ALTER ROLE ${PAY_ROLE} SET idle_in_transaction_session_timeout = '10s';
      ALTER ROLE ${PAY_ROLE} SET lock_timeout = '1s';
      ALTER ROLE ${PAY_ROLE} SET transaction_timeout = '15s';
      -- 예약 연결: 앱 쪽 연결이 max_connections를 채워도 블록은 접속한다. app_pay는 NOINHERIT라
      -- 예약 자리 확인(역할 권한 상속)을 받도록 이 권한만 WITH INHERIT TRUE로 준다(PG16+).
      ALTER ROLE ${PAY_ROLE} CONNECTION LIMIT ${PAY_CONNECTION_LIMIT};
      GRANT pg_use_reserved_connections TO ${PAY_ROLE} WITH INHERIT TRUE;
      CREATE SCHEMA IF NOT EXISTS pay;
      REVOKE ALL ON SCHEMA pay FROM PUBLIC;
      CREATE TABLE IF NOT EXISTS pay.orders (
        id text PRIMARY KEY,
        app_id text NOT NULL,
        product text NOT NULL,
        ref text NOT NULL,
        vars jsonb NOT NULL DEFAULT '{}',
        amount integer NOT NULL CHECK (amount > 0),
        status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'canceled', 'refunded')),
        provider_payment_id text UNIQUE,
        return_path text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        paid_at timestamptz,
        late boolean NOT NULL DEFAULT false
      );
      CREATE INDEX IF NOT EXISTS orders_ref ON pay.orders (ref, created_at DESC);
      CREATE TABLE IF NOT EXISTS pay.events (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        received_at timestamptz NOT NULL DEFAULT now(),
        provider text NOT NULL,
        signature text NOT NULL CHECK (signature IN ('valid', 'invalid', 'absent')),
        body text NOT NULL
      );
      CREATE TABLE IF NOT EXISTS platform.pay_rules (product text PRIMARY KEY, amount integer NOT NULL CHECK (amount > 0), per text);
      CREATE TABLE IF NOT EXISTS platform.pay_settings (
        one boolean PRIMARY KEY DEFAULT true CHECK (one),
        hold_minutes integer NOT NULL CHECK (hold_minutes BETWEEN 1 AND 1440)
      );
      INSERT INTO platform.pay_settings (hold_minutes) VALUES (${hold}) ON CONFLICT DO NOTHING;
      -- append-only 감사(08 P3). 감사 표·함수는 로그인하지 않는 역할의 것이고, 누구도 행을 고치거나 지우지 못한다(초사용자 제외).
      DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${AUDIT_OWNER_ROLE}') THEN CREATE ROLE ${AUDIT_OWNER_ROLE}; END IF;
      END $$;
      ALTER ROLE ${AUDIT_OWNER_ROLE} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
      GRANT USAGE ON SCHEMA platform TO ${AUDIT_OWNER_ROLE};
      CREATE TABLE IF NOT EXISTS platform.audit_log (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        app_id text NOT NULL,
        table_name text NOT NULL,
        op text NOT NULL CHECK (op IN ('INSERT', 'UPDATE')),
        ts timestamptz NOT NULL DEFAULT clock_timestamp(),
        actor text NOT NULL,
        record jsonb NOT NULL,
        old_record jsonb
      );
      ALTER TABLE platform.audit_log OWNER TO ${AUDIT_OWNER_ROLE};
      REVOKE ALL ON platform.audit_log FROM PUBLIC, ${PAY_ROLE}, ${AUDIT_OWNER_ROLE};
      GRANT SELECT, INSERT ON platform.audit_log TO ${AUDIT_OWNER_ROLE};
      CREATE OR REPLACE FUNCTION platform.pay_audit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, platform AS $fn$
      DECLARE
        who text := nullif(current_setting('pay.actor', true), '');
      BEGIN
        IF who IS NULL OR who !~ '${PAY_ACTOR_PATTERN}' THEN
          RAISE EXCEPTION 'permission denied: set pay.actor before writing %.%', TG_TABLE_SCHEMA, TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
        END IF;
        INSERT INTO platform.audit_log (app_id, table_name, op, actor, record, old_record)
          VALUES (TG_ARGV[0], TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, TG_OP, who, to_jsonb(NEW), CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END);
        RETURN NULL;
      END $fn$;
      ALTER FUNCTION platform.pay_audit() OWNER TO ${AUDIT_OWNER_ROLE};
      REVOKE ALL ON FUNCTION platform.pay_audit() FROM PUBLIC;
      ${AUDITED_TABLES.map((t) => {
        const name = t.replace(".", "_");
        return `CREATE OR REPLACE TRIGGER ${name}_audit_insert AFTER INSERT ON ${t} FOR EACH ROW EXECUTE FUNCTION platform.pay_audit('${options.appId}');
      CREATE OR REPLACE TRIGGER ${name}_audit_update AFTER UPDATE ON ${t} FOR EACH ROW WHEN (OLD.* IS DISTINCT FROM NEW.*) EXECUTE FUNCTION platform.pay_audit('${options.appId}');`;
      }).join("\n      ")}
      GRANT USAGE ON SCHEMA pay, platform TO ${PAY_ROLE};
      GRANT SELECT, INSERT, UPDATE ON pay.orders TO ${PAY_ROLE};
      GRANT INSERT ON pay.events TO ${PAY_ROLE};
      GRANT SELECT, INSERT, UPDATE, DELETE ON platform.pay_rules TO ${PAY_ROLE};
      GRANT SELECT, UPDATE ON platform.pay_settings TO ${PAY_ROLE};
      -- 정의자 뷰(security_invoker 꺼짐): 소유자(초사용자) 권한으로 pay.orders를 읽는다. 앱 역할은 pay에 USAGE가 없다.
      CREATE OR REPLACE VIEW ${view} AS
        SELECT o.id, o.product, o.ref, o.vars, o.amount, o.status, o.provider_payment_id, o.created_at, o.paid_at, o.late,
          (o.status = 'paid' OR (o.status = 'pending' AND o.created_at > now() - make_interval(mins => s.hold_minutes))) AS holds
        FROM pay.orders o CROSS JOIN platform.pay_settings s
        WHERE o.app_id = '${options.appId}';
      REVOKE ALL ON ${view} FROM PUBLIC, ${ANON_ROLE}, ${OWNER_ROLE}, ${MIGRATOR_ROLE};
      GRANT SELECT ON ${view} TO ${OWNER_ROLE};
      GRANT SELECT (${PAY_ORDERS_PUBLIC_COLUMNS.join(", ")}) ON ${view} TO ${ANON_ROLE};
    `).simple();
  });
}
