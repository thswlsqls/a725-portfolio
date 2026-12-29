// 권한 표 읽기와 RLS·GRANT 생성기(src/grants.ts). Docker 없이 문장만 본다. DB가 그 문장대로 막는지는 test/integration이 본다.
import { describe, expect, it } from "vitest";
import { accessOf, grantStatements, PermissionsError, readPermissions, type Relation } from "../src/index.js";

const table = (name: string, extra: Partial<Relation> = {}): Relation => ({ name, kind: "table", policies: [], sequences: [], ...extra });

describe("readPermissions", () => {
  it("a missing file is an empty table list and every table is owner", () => {
    const permissions = readPermissions(undefined);
    expect(permissions).toEqual({ tables: {} });
    expect(accessOf(permissions, "notes")).toEqual({ read: "owner", create: "owner", write: "owner" });
  });

  it("missing fields are owner; listed values are kept", () => {
    const permissions = readPermissions(JSON.stringify({ tables: { slots: { read: "public" } } }));
    expect(accessOf(permissions, "slots")).toEqual({ read: "public", create: "owner", write: "owner" });
    expect(accessOf(permissions, "constructor")).toEqual({ read: "owner", create: "owner", write: "owner" });
  });

  it("values outside the vocabulary, unknown fields and broken JSON are PermissionsError", () => {
    for (const text of [
      JSON.stringify({ tables: { slots: { read: "everyone" } } }),
      JSON.stringify({ tables: { slots: { write: "public" } } }),
      JSON.stringify({ tables: { slots: { read: "public", sql: "true" } } }),
      JSON.stringify({ tables: {}, policies: [] }),
      "{",
    ]) {
      expect(() => readPermissions(text)).toThrow(PermissionsError);
    }
  });
});

describe("grantStatements", () => {
  it("an unlisted table gets RLS, owner grants and policy, and app_anon SELECT without a policy (empty list)", () => {
    const sql = grantStatements([table("notes")], readPermissions(undefined));
    expect(sql).toEqual([
      'REVOKE ALL ON "public"."notes" FROM PUBLIC, app_anon, app_owner',
      'ALTER TABLE "public"."notes" ENABLE ROW LEVEL SECURITY',
      'GRANT SELECT, INSERT, UPDATE, DELETE ON "public"."notes" TO app_owner',
      'CREATE POLICY app_owner_all ON "public"."notes" TO app_owner USING (true) WITH CHECK (true)',
      'GRANT SELECT ON "public"."notes" TO app_anon',
    ]);
  });

  it("read public gives app_anon SELECT and a USING (true) select policy, nothing else", () => {
    const sql = grantStatements([table("slots")], readPermissions(JSON.stringify({ tables: { slots: { read: "public" } } })));
    const anon = sql.filter((s) => s.includes("app_anon") && !s.startsWith("REVOKE"));
    expect(anon).toEqual([
      'GRANT SELECT ON "public"."slots" TO app_anon',
      'CREATE POLICY app_anon_read ON "public"."slots" FOR SELECT TO app_anon USING (true)',
    ]);
  });

  it("create public gives app_anon INSERT and an insert policy but no SELECT or UPDATE, and sequence usage", () => {
    const sql = grantStatements([table("signups", { sequences: ["signups_id_seq"] })], readPermissions(JSON.stringify({ tables: { signups: { create: "public" } } })));
    const anon = sql.filter((s) => s.includes("app_anon") && !s.startsWith("REVOKE"));
    expect(anon.some((s) => s.startsWith("GRANT SELECT"))).toBe(false);
    expect(anon).toEqual([
      'GRANT INSERT ON "public"."signups" TO app_anon',
      'CREATE POLICY app_anon_create ON "public"."signups" FOR INSERT TO app_anon WITH CHECK (true)',
      'GRANT USAGE ON SEQUENCE "public"."signups_id_seq" TO app_owner, app_anon',
    ]);
  });

  it("drops every existing policy before creating its own and quotes names", () => {
    const sql = grantStatements([table('we"ird', { policies: ["app_owner_all", "model_made"] })], readPermissions(undefined));
    expect(sql).toContain('DROP POLICY "app_owner_all" ON "public"."we""ird"');
    expect(sql).toContain('DROP POLICY "model_made" ON "public"."we""ird"');
    expect(sql.findIndex((s) => s.startsWith("DROP POLICY"))).toBeLessThan(sql.findIndex((s) => s.startsWith("CREATE POLICY")));
  });

  it("views get security_invoker and SELECT only; the tables under them decide what rows show", () => {
    const view: Relation = { name: "open_slots", kind: "view", policies: [], sequences: [] };
    expect(grantStatements([view], readPermissions(undefined))).toEqual([
      'REVOKE ALL ON "public"."open_slots" FROM PUBLIC, app_anon, app_owner',
      'ALTER VIEW "public"."open_slots" SET (security_invoker = true)',
      'GRANT SELECT ON "public"."open_slots" TO app_owner, app_anon',
    ]);
  });
});
