// 플랫폼 예시 실행기 통합 시험. Docker(Postgres·PostgREST)가 필요하다. 모델·브라우저는 쓰지 않는다.
// 게이트웨이·모의 PG는 이 프로세스에서 돈다(pay-acceptance.test.ts와 같은 배치). 예시는 고정 앱에서 HTTP로 결제 끝까지 간다.
import { execFile } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyAppSchema, AUTHENTICATOR_ROLE, createGateway, createPgMock, createPgPayStore, jwksOf, POSTGREST_IMAGE, POSTGREST_PORT, postgrestEnv, prepareAppDb, preparePayDb, readProducts,
  runBlockExamples, stripeProvider, tossProvider, type BlockExample, type PayStore,
} from "../../src/index.js";

const run = promisify(execFile);
/** 생성 앱의 DB와 같은 이미지. */
const PG_IMAGE = "postgres:18@sha256:3a4264520e121176619f54ff867d12774bc81e95e7b84db58d63bccdb6144b81";
const GROUP = ["--label", "com.docker.compose.project=a725-payment-block"];
const name = `block-examples-it-${randomUUID()}`;
const passwords = { authenticator: randomBytes(16).toString("hex"), migrator: randomBytes(16).toString("hex") };
const adminPassword = randomBytes(16).toString("hex");
const payPassword = randomBytes(16).toString("hex");
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const products = readProducts(JSON.stringify({
  party: { type: "deposit", name: "단체 예약금", ref_table: "bookings", vars: ["people"] },
  pass: { type: "item", name: "이용권", ref_table: "vault" },
}));
const KEYS = {
  toss: { secretKey: "test_sk_examples", clientKey: "test_ck_examples", webhookSecret: "toss-hook-key" },
  stripe: { secretKey: "sk_test_examples", clientKey: "pk_test_examples", webhookSecret: "whsec_examples" },
} as const;
const MIGRATION = `CREATE TABLE slots (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, label text NOT NULL);
INSERT INTO slots (label) VALUES ('10:00');
CREATE TABLE bookings (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, slot_id bigint NOT NULL REFERENCES slots (id), people integer NOT NULL CHECK (people > 0));
CREATE TABLE notes (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, body text NOT NULL);
INSERT INTO notes (body) VALUES ('secret');
CREATE TABLE memos (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, body text NOT NULL, at timestamptz NOT NULL);
CREATE TABLE requests (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, body text NOT NULL);
CREATE TABLE traps (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, body text NOT NULL, who text NOT NULL DEFAULT session_user CHECK (who <> 'app'));
CREATE TABLE hosts (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, addr inet NOT NULL, spot point NOT NULL);
CREATE TABLE vault (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, label text NOT NULL);
CREATE TABLE vault_log (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, vault_id bigint NOT NULL);
CREATE FUNCTION vault_logged() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO vault_log (vault_id) VALUES (NEW.id); RETURN NEW; END $$;
CREATE FUNCTION vault_kept() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'vault rows are kept'; END $$;
CREATE TRIGGER vault_logged AFTER INSERT ON vault FOR EACH ROW EXECUTE FUNCTION vault_logged();
CREATE TRIGGER vault_kept BEFORE DELETE ON vault FOR EACH ROW EXECUTE FUNCTION vault_kept();`;
const PERMISSIONS = { tables: { slots: { read: "public" }, bookings: {}, notes: {}, memos: {}, requests: { create: "public" }, traps: {}, hosts: {}, vault: {}, vault_log: {} } };

async function hostPort(container: string, port: number): Promise<number> {
  const { stdout } = await run("docker", ["port", container, String(port)]);
  const found = /127\.0\.0\.1:(\d+)/.exec(stdout);
  if (found?.[1] === undefined) throw new Error(`no 127.0.0.1 port for ${container}: ${stdout}`);
  return Number(found[1]);
}

async function until(what: string, ok: () => Promise<boolean>, limitMs = 60_000): Promise<void> {
  const end = Date.now() + limitMs;
  while (!(await ok().catch(() => false))) {
    if (Date.now() > end) throw new Error(`${what} did not happen in ${limitMs} ms`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

const servers: Server[] = [];

let admin: Sql;
let app: Sql;
let payDb: Sql;
let dataApi = "";
const stacks = {} as Record<"toss" | "stripe" | "miscalc", { gateway: string; pgMock: string }>;

/** 모의 PG와 그 앞 게이트웨이. `wrap`으로 장부 저장소를 바꾼 시험용 블록을 만든다. */
async function stack(mode: "toss" | "stripe", wrap: (store: PayStore) => PayStore = (s) => s) {
  const [gatewayPort, mockPort] = await Promise.all([freePort(), freePort()]);
  const [gateway, pgMock] = [`http://127.0.0.1:${gatewayPort}`, `http://127.0.0.1:${mockPort}`];
  const keys = KEYS[mode];
  const provider = mode === "toss"
    ? tossProvider({ apiBase: pgMock, secretKey: keys.secretKey, webhookSecret: keys.webhookSecret, windowUrl: `${pgMock}/toss/window`, clientKey: keys.clientKey })
    : stripeProvider({ apiBase: pgMock, secretKey: keys.secretKey, webhookSecret: keys.webhookSecret });
  const store = wrap(createPgPayStore(payDb, `examples-${mode}`));
  const appOrigin = "http://127.0.0.1:9";
  servers.push(createGateway({ appId: `examples-${mode}`, dataApiUrl: dataApi, signingKey: privateKey, appOrigin, pay: { products, provider, publicUrl: gateway, appOrigin, store } }));
  await new Promise<void>((r) => servers.at(-1)!.listen(gatewayPort, "127.0.0.1", r));
  servers.push(createPgMock({ mode, publicUrl: pgMock, webhookUrl: `${gateway}/pay/webhook`, ...keys }));
  await new Promise<void>((r) => servers.at(-1)!.listen(mockPort, "127.0.0.1", r));
  return { gateway, pgMock };
}

beforeAll(async () => {
  await run("docker", ["network", "create", ...GROUP, name]);
  await run("docker", ["run", "-d", ...GROUP, "--name", `${name}-db`, "--network", name, "--network-alias", "appdb", "-p", "127.0.0.1::5432",
    "-e", "POSTGRES_USER=app", "-e", "POSTGRES_DB=app", "-e", `POSTGRES_PASSWORD=${adminPassword}`, PG_IMAGE]);
  await until("postgres", async () => (await run("docker", ["exec", `${name}-db`, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "app", "-d", "app"]), true));
  const port = await hostPort(`${name}-db`, 5432);
  const connect = (user: string, password: string, max = 1) => postgres({ host: "127.0.0.1", port, database: "app", user, password, max, onnotice: () => undefined });
  admin = connect("app", adminPassword);
  await prepareAppDb(admin, passwords);
  await preparePayDb(admin, { appId: "examples-toss", password: payPassword, holdMinutes: 30 });
  payDb = connect("app_pay", payPassword, 4);
  app = connect(AUTHENTICATOR_ROLE, passwords.authenticator);
  const migrator = connect("app_migrator", passwords.migrator);
  await applyAppSchema({ admin, migrator, permissions: JSON.stringify(PERMISSIONS), migrations: [{ name: "0001_app.sql", sql: MIGRATION }] });
  await migrator.end();
  const env = postgrestEnv({ dbHost: "appdb", dbName: "app", authenticatorPassword: passwords.authenticator, jwks: jwksOf(privateKey, "app-gateway") });
  await run("docker", ["run", "-d", ...GROUP, "--name", `${name}-api`, "--network", name, "-p", `127.0.0.1::${POSTGREST_PORT}`,
    ...Object.keys(env).flatMap((k) => ["-e", k]), POSTGREST_IMAGE], { env: { ...process.env, ...env } });
  dataApi = `http://127.0.0.1:${await hostPort(`${name}-api`, POSTGREST_PORT)}`;
  await until("postgrest", async () => (await fetch(`${dataApi}/slots`)).status === 200);
  await createPgPayStore(payDb, "examples-toss").setRules({ party: { amount: 20_000, per: "people" }, pass: { amount: 5_000 } }, 30);
  stacks.toss = await stack("toss");
  stacks.stripe = await stack("stripe");
  // 계산 변수를 곱하지 않는 블록(금액을 틀리게 계산하는 시험용 설정).
  stacks.miscalc = await stack("toss", (s) => ({ ...s, rule: async (p) => { const r = await s.rule(p); return r === undefined ? undefined : { amount: r.amount }; } }));
});

afterAll(async () => {
  try {
    for (const s of servers) await new Promise((r) => s.close(r));
    await admin?.end();
    await payDb?.end();
    await app?.end();
  } finally {
    for (const args of [["rm", "-f", "-v", `${name}-api`, `${name}-db`], ["network", "rm", name]]) await run("docker", args).catch(() => undefined);
  }
});

const counts = async () => (await admin<{ t: string; n: number }[]>`
  SELECT 'bookings' AS t, count(*)::int AS n FROM public.bookings UNION ALL SELECT 'notes', count(*)::int FROM public.notes
  UNION ALL SELECT 'memos', count(*)::int FROM public.memos UNION ALL SELECT 'requests', count(*)::int FROM public.requests`).map((r) => `${r.t}=${r.n}`);
const BEFORE = ["bookings=0", "notes=1", "memos=0", "requests=0"];

const deposit: BlockExample = { id: "money-ex-01", kind: "money", product: "party", ref_table: "bookings", amount: 20_000, per: { var: "people", value: 3 }, expected_amount: 60_000 };

describe("money examples", () => {
  it("deposit × people pays 60,000 through the fixed app in both PG styles, leaving no app row behind", async () => {
    for (const mode of ["toss", "stripe"] as const) {
      const [result] = await runBlockExamples({ ...stacks[mode], admin, app }, [deposit]);
      expect(result).toEqual({ id: "money-ex-01", passed: true, actual: "order paid 60000, PG 60000, expected 60000" });
    }
    expect(await admin`SELECT vars, amount FROM pay.orders WHERE product = 'party' AND status = 'paid'`).toEqual([
      { vars: { people: 3 }, amount: 60_000 }, { vars: { people: 3 }, amount: 60_000 },
    ]);
    expect(await counts()).toEqual(BEFORE);
  });

  it("a block that does not multiply by the variable fails the example", async () => {
    const [result] = await runBlockExamples({ ...stacks.miscalc, admin, app }, [deposit]);
    expect(result).toEqual({ id: "money-ex-01", passed: false, actual: "order paid 20000, PG 20000, expected 60000" });
  });

  it("a price rule other than the example's fails before paying", async () => {
    const before = (await admin`SELECT count(*)::int AS n FROM pay.orders`)[0];
    const [result] = await runBlockExamples({ ...stacks.toss, admin, app }, [{ ...deposit, amount: 25_000, expected_amount: 75_000 }]);
    expect(result).toEqual({ id: "money-ex-01", passed: false, actual: "price rule is 20000 per people, the example needs 25000 per people" });
    expect((await admin`SELECT count(*)::int AS n FROM pay.orders`)[0]).toEqual(before);
  });

  it("a test row the model's triggers keep is reported after the payment result, which it does not change", async () => {
    // vault는 지우기를 막는 트리거와, 넣을 때 vault_log에 행을 남기는 트리거가 있다. 시험 행 id는 2다(미리 넣어 본 savepoint가 1을 썼다).
    const [result] = await runBlockExamples({ ...stacks.toss, admin, app }, [{ id: "money-ex-02", kind: "money", product: "pass", ref_table: "vault", amount: 5_000, expected_amount: 5_000 }]);
    expect(result).toEqual({
      id: "money-ex-02", passed: true,
      actual: "order paid 5000, PG 5000, expected 5000; could not delete the test row vault id=2: P0001 vault rows are kept; app rows left: vault +1, vault_log +1",
    });
    expect(await admin`SELECT (SELECT count(*)::int FROM public.vault) AS vault, (SELECT count(*)::int FROM public.vault_log) AS log`).toEqual([{ vault: 1, log: 1 }]);
    expect(await counts()).toEqual(BEFORE);
  });
});

describe("permission examples", () => {
  const read = (table: string, allowed: "public" | "owner"): BlockExample => ({ id: `read-${table}-${allowed}`, kind: "permission", table, action: "read", allowed });
  const create = (table: string, allowed: "public" | "owner"): BlockExample => ({ id: `create-${table}-${allowed}`, kind: "permission", table, action: "create", allowed });

  it("anonymous read of an owner table is empty, public create goes in, owner create is refused, and no app row is left", async () => {
    const results = await runBlockExamples({ ...stacks.toss, admin, app }, [read("notes", "owner"), read("memos", "owner"), read("slots", "public"), create("requests", "public"), create("notes", "owner")]);
    expect(results).toEqual([
      { id: "read-notes-owner", passed: true, actual: "GET /data/notes: []; app_anon sees 0 row(s) with one row present" },
      { id: "read-memos-owner", passed: true, actual: "GET /data/memos: []; app_anon sees 0 row(s) with one row present" },
      { id: "read-slots-public", passed: true, actual: "GET /data/slots: rows; app_anon sees 1 row(s) with one row present" },
      { id: "create-requests-public", passed: true, actual: "app_anon insert: inserted" },
      { id: "create-notes-owner", passed: true, actual: "app_anon insert: denied" },
    ]);
    expect(await counts()).toEqual(BEFORE);
  });

  it("the test row goes in on an authenticator session, so a column default the model wrote never runs under the superuser session", async () => {
    // traps.who 기본값은 세션 사용자다. 초사용자(app) 세션에서 넣으면 CHECK에 걸린다.
    expect(await runBlockExamples({ ...stacks.toss, admin, app }, [read("traps", "owner")])).toEqual([
      { id: "read-traps-owner", passed: true, actual: "GET /data/traps: []; app_anon sees 0 row(s) with one row present" },
    ]);
  });

  it("an example that contradicts the permissions table fails", async () => {
    const results = await runBlockExamples({ ...stacks.toss, admin, app }, [read("slots", "owner"), create("requests", "owner"), create("notes", "public")]);
    expect(results.map((r) => [r.id, r.passed])).toEqual([["read-slots-owner", false], ["create-requests-owner", false], ["create-notes-public", false]]);
  });

  it("a table whose columns take no test value fails as such, never as a permission result", async () => {
    // "x"는 inet·point 칸에 안 들어간다(22P02). 그 오류가 권한 거부보다 먼저 나도 public 만들기를 허용으로, owner 만들기를 다른 결과로 세지 않는다.
    const results = await runBlockExamples({ ...stacks.toss, admin, app }, [create("hosts", "public"), create("hosts", "owner"), read("hosts", "owner")]);
    const cause = 'error: cannot make a test row in hosts: invalid input syntax for type inet: "x"';
    expect(results).toEqual([
      { id: "create-hosts-public", passed: false, actual: cause },
      { id: "create-hosts-owner", passed: false, actual: cause },
      { id: "read-hosts-owner", passed: false, actual: cause },
    ]);
    expect(await admin`SELECT count(*)::int AS n FROM public.hosts`).toEqual([{ n: 0 }]);
  });
});
