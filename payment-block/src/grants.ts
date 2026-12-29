// 권한 표 → RLS·정책·GRANT SQL 생성기. 정책 SQL은 이 파일만 만든다. 모델 입력에는 두지 않는다.
// 1단계 어휘: read ∈ {public, owner}, create ∈ {owner, public}, write ∈ {owner}. 앱 주인은 언제나 모든 행을 읽고 쓴다.
import { permissionsSchema, type Permissions } from "./permissions-schema.js";
import { ANON_ROLE, APP_SCHEMA, OWNER_ROLE } from "./roles.js";

export type Access = { read: "public" | "owner"; create: "owner" | "public"; write: "owner" };

/** 적용기가 넘기는 앱 스키마의 테이블·뷰 하나. */
export interface Relation {
  name: string;
  kind: "table" | "view";
  /** 지금 걸린 정책 이름(테이블만). 생성기가 모두 지우고 다시 만든다. */
  policies: readonly string[];
  /** 이 테이블의 칸이 쓰는 시퀀스(serial·identity). INSERT하는 역할에 USAGE를 준다. */
  sequences: readonly string[];
}

/** 권한 표가 어휘·칸을 벗어났다. 모델이 고칠 수 있는 오류다. */
export class PermissionsError extends Error {}

/** 권한 표 파일 내용(없으면 undefined)을 읽는다. 없으면 빈 표다. */
export function readPermissions(text: string | undefined): Permissions {
  if (text === undefined) return { tables: {} };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new PermissionsError(`permissions file is not JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const parsed = permissionsSchema.safeParse(json);
  if (!parsed.success) throw new PermissionsError(`permissions file does not match the schema: ${parsed.error.message}`);
  return parsed.data;
}

/** 표에 없는 테이블과 빠진 칸은 owner다. */
export function accessOf(permissions: Permissions, table: string): Access {
  const entry = Object.hasOwn(permissions.tables, table) ? permissions.tables[table] : undefined;
  return { read: entry?.read ?? "owner", create: entry?.create ?? "owner", write: entry?.write ?? "owner" };
}

function ident(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** 관계마다 지난 권한을 걷고 표대로 다시 거는 문장들. 한 트랜잭션 안에서 돌린다. */
export function grantStatements(relations: readonly Relation[], permissions: Permissions): string[] {
  const out: string[] = [];
  for (const r of relations) {
    const on = `${ident(APP_SCHEMA)}.${ident(r.name)}`;
    const access = accessOf(permissions, r.name);
    out.push(`REVOKE ALL ON ${on} FROM PUBLIC, ${ANON_ROLE}, ${OWNER_ROLE}`);
    if (r.kind === "view") {
      // 뷰는 부른 사람의 권한·RLS로 밑 테이블을 읽는다(밑 테이블의 표 값이 정한다). 쓰기는 열지 않는다.
      out.push(`ALTER VIEW ${on} SET (security_invoker = true)`);
      out.push(`GRANT SELECT ON ${on} TO ${OWNER_ROLE}, ${ANON_ROLE}`);
      continue;
    }
    out.push(`ALTER TABLE ${on} ENABLE ROW LEVEL SECURITY`);
    for (const p of r.policies) out.push(`DROP POLICY ${ident(p)} ON ${on}`);
    out.push(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${on} TO ${OWNER_ROLE}`);
    out.push(`CREATE POLICY app_owner_all ON ${on} TO ${OWNER_ROLE} USING (true) WITH CHECK (true)`);
    const inserters = [OWNER_ROLE];
    // read owner인 테이블도 SELECT는 준다. 방문자 정책이 없으므로 RLS가 거부 대신 빈 목록을 준다.
    // create public이고 read owner면 주지 않는다(방문자가 만든 행을 RETURNING으로도 다시 읽지 못하게).
    if (access.read === "public" || access.create === "owner") out.push(`GRANT SELECT ON ${on} TO ${ANON_ROLE}`);
    if (access.read === "public") out.push(`CREATE POLICY app_anon_read ON ${on} FOR SELECT TO ${ANON_ROLE} USING (true)`);
    if (access.create === "public") {
      // 익명 만들기만 연다. SELECT가 없으므로 PostgREST에는 return=minimal로만 들어온다.
      out.push(`GRANT INSERT ON ${on} TO ${ANON_ROLE}`);
      out.push(`CREATE POLICY app_anon_create ON ${on} FOR INSERT TO ${ANON_ROLE} WITH CHECK (true)`);
      inserters.push(ANON_ROLE);
    }
    for (const s of r.sequences) {
      const seq = `${ident(APP_SCHEMA)}.${ident(s)}`;
      out.push(`REVOKE ALL ON SEQUENCE ${seq} FROM PUBLIC, ${ANON_ROLE}, ${OWNER_ROLE}`);
      out.push(`GRANT USAGE ON SEQUENCE ${seq} TO ${inserters.join(", ")}`);
    }
  }
  return out;
}
