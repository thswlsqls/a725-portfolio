// 적용기(src/apply.ts·roles.ts·grants.ts)를 진짜 Postgres와 PostgREST로 본다. Docker가 필요하다 — test:integration으로만 돈다.
// 호스트에서 닿도록 보통 브리지 네트워크에 띄우고 127.0.0.1에만 포트를 게시한다(실행기의 내부 전용 네트워크 배선은 이 시험에서 보지 않는다).
import { execFile } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { promisify } from "node:util";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyAppSchema, MigrationError, POSTGREST_IMAGE, POSTGREST_PORT, postgrestEnv, prepareAppDb, type Migration } from "../../src/index.js";

const run = promisify(execFile);
/** 생성 앱의 DB와 같은 이미지. */
const PG_IMAGE = "postgres:18@sha256:3a4264520e121176619f54ff867d12774bc81e95e7b84db58d63bccdb6144b81";
const GROUP = ["--label", "com.docker.compose.project=a725-payment-block"];
const name = `app-backend-it-${randomUUID()}`;
const dbName = `${name}-db`;
const apiName = `${name}-api`;
const adminPassword = randomBytes(16).toString("hex");
const passwords = { authenticator: randomBytes(16).toString("hex"), migrator: randomBytes(16).toString("hex") };

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwks = JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), alg: "ES256", kid: "test", use: "sig" }] });

/** 시험용 키 쌍으로 서명한 ES256 JWT(156이 낼 모양의 자리). */
function jwt(role: string): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = `${part({ alg: "ES256", typ: "JWT", kid: "test" })}.${part({ role, exp: Math.floor(Date.now() / 1000) + 600 })}`;
  return `${head}.${sign("sha256", Buffer.from(head), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

async function hostPort(container: string, port: number): Promise<number> {
  const { stdout } = await run("docker", ["port", container, String(port)]);
  const found = /127\.0\.0\.1:(\d+)/.exec(stdout);
  if (found?.[1] === undefined) throw new Error(`no 127.0.0.1 port for ${container}: ${stdout}`);
  return Number(found[1]);
}

async function until(what: string, ok: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + 60_000;
  while (!(await ok().catch(() => false))) {
    if (Date.now() > end) throw new Error(`${what} was not ready in 60 s`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

const BASE: Migration[] = [
  { name: "0001_slots.sql", sql: "CREATE TABLE slots (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, label text NOT NULL);\nINSERT INTO slots (label) VALUES ('10:00');" },
  { name: "0002_notes.sql", sql: "CREATE TABLE notes (id serial PRIMARY KEY, body text NOT NULL);\nINSERT INTO notes (body) VALUES ('secret');" },
  { name: "0003_signups.sql", sql: "CREATE TABLE signups (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email text NOT NULL);" },
];
const PERMISSIONS = JSON.stringify({ tables: { slots: { read: "public" }, signups: { create: "public" } } });

let admin: Sql;
let migrator: Sql;
let api: string;

beforeAll(async () => {
  await run("docker", ["network", "create", ...GROUP, name]);
  await run("docker", ["run", "-d", ...GROUP, "--name", dbName, "--network", name, "--network-alias", "appdb", "-p", "127.0.0.1::5432",
    "-e", "POSTGRES_USER=app", "-e", "POSTGRES_DB=app", "-e", `POSTGRES_PASSWORD=${adminPassword}`, PG_IMAGE]);
  await until("postgres", async () => (await run("docker", ["exec", dbName, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "app", "-d", "app"]), true));
  const port = await hostPort(dbName, 5432);
  const connect = (user: string, password: string) => postgres({ host: "127.0.0.1", port, database: "app", user, password, max: 1, onnotice: () => undefined });
  admin = connect("app", adminPassword);
  migrator = connect("app_migrator", passwords.migrator);
  await prepareAppDb(admin, passwords);
  // 160이 만들 결제 스키마 자리. 마이그레이션이 닿지 못하는지만 본다.
  await admin.unsafe("CREATE SCHEMA IF NOT EXISTS pay");
  expect(await applyAppSchema({ admin, migrator, migrations: BASE, permissions: PERMISSIONS })).toEqual(BASE.map((m) => m.name));
  const env = postgrestEnv({ dbHost: "appdb", dbName: "app", authenticatorPassword: passwords.authenticator, jwks });
  await run("docker", ["run", "-d", ...GROUP, "--name", apiName, "--network", name, "-p", `127.0.0.1::${POSTGREST_PORT}`,
    ...Object.keys(env).flatMap((k) => ["-e", k]), POSTGREST_IMAGE], { env: { ...process.env, ...env } });
  api = `http://127.0.0.1:${await hostPort(apiName, POSTGREST_PORT)}`;
  await until("postgrest", async () => (await fetch(`${api}/slots`)).status === 200);
});

afterAll(async () => {
  try {
    await admin?.end();
    await migrator?.end();
  } finally {
    for (const args of [["rm", "-f", "-v", apiName, dbName], ["network", "rm", name]]) await run("docker", args).catch(() => undefined);
  }
});

async function call(path: string, init: { role?: string; method?: string; body?: object; prefer?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (init.role !== undefined) headers.Authorization = `Bearer ${jwt(init.role)}`;
  if (init.prefer !== undefined) headers.Prefer = init.prefer;
  const res = await fetch(`${api}${path}`, { method: init.method ?? "GET", headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
  const text = await res.text();
  return { status: res.status, body: text === "" ? undefined : (JSON.parse(text) as unknown) };
}

const denied = (r: { status: number; body: unknown }) => [401, 403].includes(r.status) && (r.body as { code?: string }).code === "42501";

describe("data API over the applied schema", () => {
  it("app_anon reads a read-public table, gets an empty list from an unlisted table and cannot write", async () => {
    for (const role of [undefined, "app_anon"]) {
      expect(await call("/slots?select=label", { ...(role === undefined ? {} : { role }) })).toEqual({ status: 200, body: [{ label: "10:00" }] });
      expect(await call("/notes", { ...(role === undefined ? {} : { role }) })).toEqual({ status: 200, body: [] });
      expect(denied(await call("/slots", { ...(role === undefined ? {} : { role }), method: "POST", body: { label: "11:00" } }))).toBe(true);
    }
    expect(denied(await call("/slots?id=eq.1", { role: "app_anon", method: "PATCH", body: { label: "x" } }))).toBe(true);
  });

  it("app_owner reads and writes both tables", async () => {
    expect((await call("/notes?select=body", { role: "app_owner" })).body).toEqual([{ body: "secret" }]);
    expect((await call("/notes", { role: "app_owner", method: "POST", body: { body: "two" }, prefer: "return=representation" })).status).toBe(201);
    expect((await call("/slots", { role: "app_owner", method: "POST", body: { label: "11:00" }, prefer: "return=representation" })).status).toBe(201);
    expect((await call("/slots?label=eq.11:00", { role: "app_owner", method: "PATCH", body: { label: "12:00" } })).status).toBe(204);
    expect((await call("/notes?body=eq.two", { role: "app_owner", method: "DELETE" })).status).toBe(204);
    expect((await call("/slots?select=label&order=id", { role: "app_owner" })).body).toEqual([{ label: "10:00" }, { label: "12:00" }]);
  });

  it("app_anon inserts into a create-public table with return=minimal but cannot select or update it", async () => {
    expect((await call("/signups", { method: "POST", body: { email: "a@example.com" }, prefer: "return=minimal" })).status).toBe(201);
    expect(denied(await call("/signups", { role: "app_anon" }))).toBe(true);
    expect(denied(await call("/signups?id=eq.1", { role: "app_anon", method: "PATCH", body: { email: "b@example.com" } }))).toBe(true);
    expect((await call("/signups?select=email", { role: "app_owner" })).body).toEqual([{ email: "a@example.com" }]);
  });
});

describe("migrations run as app_migrator", () => {
  const refused: [string, string][] = [
    ["create policy", "CREATE POLICY open ON notes USING (true);"],
    ["grant", "GRANT SELECT ON notes TO app_anon;"],
    ["alter role", "ALTER ROLE app_anon BYPASSRLS;"],
    ["set role", "SET ROLE app_owner;"],
    ["platform schema", "SELECT * FROM platform.migrations;"],
    ["pay schema", "CREATE TABLE pay.orders (id int);"],
    ["alter policy", "ALTER POLICY app_anon_read ON slots USING (true);"],
    ["drop policy", "DROP POLICY app_anon_read ON slots;"],
    ["revoke", "REVOKE SELECT ON slots FROM app_anon;"],
    ["alter default privileges", "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO app_anon;"],
    ["create rule","CREATE RULE leak AS ON INSERT TO signups DO ALSO INSERT INTO notes (body) VALUES ('x');"],
    ["security definer", "CREATE FUNCTION peek() RETURNS bigint LANGUAGE sql SECURITY DEFINER AS 'SELECT count(*) FROM notes';"],
    ["alter routine", "CREATE FUNCTION peek2() RETURNS bigint LANGUAGE sql AS 'SELECT count(*) FROM notes';\nALTER ROUTINE peek2() SECURITY DEFINER;"],
  ];
  it.each(refused)("%s fails with a permission error and is not recorded", async (label, sql) => {
    const slug = label.replaceAll(" ", "_");
    const migration = { name: `0100_${slug}.sql`, sql: `CREATE TABLE before_${slug} (id int);\n${sql}` };
    const failure = await applyAppSchema({ admin, migrator, migrations: [...BASE, migration], permissions: PERMISSIONS }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(MigrationError);
    expect(((failure as MigrationError).cause as { code?: string }).code).toBe("42501");
    expect(await admin`SELECT name FROM platform.migrations WHERE name = ${migration.name}`).toHaveLength(0);
    // 실패한 파일의 앞 문장도 함께 되돌린다.
    expect(await admin`SELECT to_regclass(${`public.before_${slug}`}) AS t`).toEqual([{ t: null }]);
  });

  it("a function a migration creates is not executable by visitors", async () => {
    const fn = { name: "0150_plain_fn.sql", sql: "CREATE FUNCTION plain_fn() RETURNS int LANGUAGE sql AS 'SELECT 1';" };
    expect(await applyAppSchema({ admin, migrator, migrations: [...BASE, fn], permissions: PERMISSIONS })).toEqual([fn.name]);
    expect(await admin`SELECT has_function_privilege('app_anon', 'public.plain_fn()', 'EXECUTE') AS anon`).toEqual([{ anon: false }]);
  });

  it("a failed file still re-applies RLS: an earlier file in the same run cannot leave a granted table open", async () => {
    const off = { name: "0200_rls_off.sql", sql: "ALTER TABLE notes DISABLE ROW LEVEL SECURITY;" };
    const broken = { name: "0201_broken.sql", sql: "SELECT no_such_column FROM notes;" };
    const failure = await applyAppSchema({ admin, migrator, migrations: [...BASE, off, broken], permissions: PERMISSIONS }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(MigrationError);
    expect((failure as MigrationError).migration).toBe(broken.name);
    expect(await admin`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.notes'::regclass`).toEqual([{ relrowsecurity: true }]);
    expect((await call("/notes")).body).toEqual([]);
  });

  it("applying the same files again applies nothing and keeps the grants", async () => {
    expect(await applyAppSchema({ admin, migrator, migrations: BASE, permissions: PERMISSIONS })).toEqual([]);
    expect((await call("/notes")).body).toEqual([]);
    expect((await call("/slots?select=label&order=id")).status).toBe(200);
  });
});
