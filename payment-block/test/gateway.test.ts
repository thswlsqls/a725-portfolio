// app-gateway(src/gateway.ts)를 가짜 데이터 API 앞에 띄워 본다. 넘긴 JWT의 role과 로그인·교환 흐름만 본다(Docker 없음).
// 진짜 PostgREST가 그 JWT대로 읽기·쓰기를 가르는지는 test/integration/gateway.test.ts가 본다.
import { createHmac, createPublicKey, generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createGateway, hashOwnerPassword, RECEIVE_PATH, signRoleJwt, signSession, verifyOwnerPassword, verifySession } from "../src/index.js";

const APP = "app-1";
const PASSWORD = "correct horse battery staple";
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const sessionKey = randomBytes(32);
const seen: { method: string; url: string; auth: string; body: string; prefer?: string }[] = [];

let upstream: Server;
let gateway: Server;
let base: string;

const listen = async (server: Server) => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const close = (server: Server | undefined) => new Promise((r) => (server === undefined ? r(undefined) : server.close(r)));

beforeAll(async () => {
  upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization ?? "", body: Buffer.concat(chunks).toString(),
        ...(typeof req.headers.prefer === "string" ? { prefer: req.headers.prefer } : {}) });
      res.writeHead(200, { "Content-Type": "application/json", "Content-Range": "0-0/*", "X-Internal": "1" }).end("[]");
    });
  });
  const dataApiUrl = await listen(upstream);
  gateway = createGateway({ appId: APP, dataApiUrl, signingKey: privateKey, ownerPasswordHash: hashOwnerPassword(PASSWORD), appOrigin: "https://app.test", sessionKey });
  base = await listen(gateway);
});

afterAll(async () => {
  await close(gateway);
  await close(upstream);
});

/** 데이터 API로 넘어간 JWT의 claim. 서명이 게이트웨이 공개 키로 맞는지도 본다. */
function forwarded(): { role: string; exp: number; iat: number } {
  const auth = seen.at(-1)?.auth ?? "";
  const [h, p, s] = auth.replace(/^Bearer /, "").split(".") as [string, string, string];
  expect(verify("sha256", Buffer.from(`${h}.${p}`), { key: createPublicKey(privateKey), dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url"))).toBe(true);
  return JSON.parse(Buffer.from(p, "base64url").toString()) as { role: string; exp: number; iat: number };
}

const data = (path: string, init: RequestInit = {}) => fetch(`${base}/data${path}`, init);
const bearer = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });

async function login(password: string, returnPath = "/admin") {
  return fetch(`${base}/login`, { method: "POST", redirect: "manual", body: new URLSearchParams({ password, return: returnPath }) });
}

const exchange = (code: unknown) => fetch(`${base}/session/exchange`, { method: "POST", body: JSON.stringify({ code }) });

describe("data API proxy", () => {
  it("no session is app_anon with a 60 s JWT; path, query, body and Prefer reach the data API", async () => {
    const res = await data("/slots?select=label", { method: "POST", body: '{"label":"x"}', headers: { Prefer: "return=minimal", "Content-Type": "application/json" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-range")).toBe("0-0/*");
    expect(res.headers.get("x-internal")).toBeNull();
    expect(seen.at(-1)).toMatchObject({ method: "POST", url: "/slots?select=label", body: '{"label":"x"}', prefer: "return=minimal" });
    const claims = forwarded();
    expect(claims.role).toBe("app_anon");
    expect(claims.exp - claims.iat).toBe(60);
  });

  it("a valid owner session for this app becomes app_owner", async () => {
    await data("/notes", bearer(signSession(sessionKey, APP, 600).token));
    expect(forwarded().role).toBe("app_owner");
  });

  it("another app's, expired, wrongly signed sessions and a direct app_owner JWT are anonymous", async () => {
    const tokens = [
      signSession(sessionKey, "app-2", 600).token,
      signSession(sessionKey, APP, -1).token,
      signSession(randomBytes(32), APP, 600).token,
      signRoleJwt(privateKey, "app-gateway", "app_owner", 60),
      "not-a-token",
    ];
    for (const token of tokens) {
      await data("/notes", { method: "DELETE", ...bearer(token) });
      expect(seen.at(-1)?.auth).not.toBe(`Bearer ${token}`);
      expect(forwarded().role).toBe("app_anon");
    }
  });

  it("verifySession rejects validly signed tokens of the wrong kind", () => {
    const part = (o: unknown) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");
    const exp = Math.floor(Date.now() / 1000) + 600;
    const forge = (header: unknown, payload: unknown) => {
      const head = `${part(header)}.${part(payload)}`;
      return `${head}.${createHmac("sha256", sessionKey).update(head).digest("base64url")}`;
    };
    const good = { alg: "HS256", typ: "JWT" };
    const claims = { aud: APP, sub: "owner", exp };
    expect(verifySession(sessionKey, APP, forge(good, claims))).toBe(true);
    for (const token of [
      forge({ alg: "none" }, claims),
      forge({ alg: "HS384" }, claims),
      forge(good, { ...claims, sub: "visitor" }),
      forge(good, { aud: APP, sub: "owner" }),
      forge(good, { ...claims, exp: String(exp) }),
      forge(good, "not json"),
    ]) expect(verifySession(sessionKey, APP, token)).toBe(false);
  });

  it("refuses other methods and paths outside /data/", async () => {
    expect((await data("/slots", { method: "OPTIONS" })).status).toBe(405);
    expect((await fetch(`${base}/slots`)).status).toBe(404);
    const before = seen.length;
    expect((await data("//127.0.0.1:1/x")).status).toBe(400);
    expect(seen.length).toBe(before);
  });

  it("serves the public key as JWKS without the private part", async () => {
    const jwks = (await (await fetch(`${base}/.well-known/jwks.json`)).json()) as { keys: Record<string, string>[] };
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).toMatchObject({ kty: "EC", crv: "P-256", alg: "ES256", kid: "app-gateway", use: "sig" });
    expect(jwks.keys[0]).not.toHaveProperty("d");
  });
});

describe("owner login and session exchange", () => {
  it("/login → one-time code → /session/exchange gives an owner session once", async () => {
    const page = await fetch(`${base}/login?return=/admin`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('name="return" value="/admin"');
    const res = await login(PASSWORD);
    expect(res.status).toBe(303);
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe(`https://app.test${RECEIVE_PATH}`);
    const code = location.searchParams.get("code");
    const first = await exchange(code);
    expect(first.status).toBe(200);
    const body = (await first.json()) as { session: string; expiresAt: string; returnPath: string };
    expect(body.returnPath).toBe("/admin");
    expect(verifySession(sessionKey, APP, body.session)).toBe(true);
    expect(Date.parse(body.expiresAt) - Date.now()).toBeGreaterThan(11 * 60 * 60 * 1000);
    expect((await exchange(code)).status).toBe(400);
    await data("/notes", bearer(body.session));
    expect(forwarded().role).toBe("app_owner");
  });

  it("a wrong password gives no code; unknown codes are refused", async () => {
    const res = await login("wrong");
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
    expect((await exchange("nope")).status).toBe(400);
    expect((await exchange(42)).status).toBe(400);
  });

  it("keeps the return path inside the app", async () => {
    for (const evil of ["//evil.test/x", "/\\evil.test", "https://evil.test", "/a b"]) {
      const code = new URL((await login(PASSWORD, evil)).headers.get("location") ?? "").searchParams.get("code");
      expect(((await (await exchange(code)).json()) as { returnPath: string }).returnPath).toBe("/");
    }
  });

  it("stops taking logins from an address after five failures in a minute", async () => {
    const throttled = createGateway({ appId: APP, dataApiUrl: "http://127.0.0.1:1", signingKey: privateKey, ownerPasswordHash: hashOwnerPassword(PASSWORD), appOrigin: "https://app.test" });
    const url = await listen(throttled);
    try {
      const post = (password: string) => fetch(`${url}/login`, { method: "POST", redirect: "manual", body: new URLSearchParams({ password }) });
      for (let i = 0; i < 5; i++) expect((await post("wrong")).status).toBe(401);
      const res = await post(PASSWORD);
      expect([res.status, res.headers.get("content-type"), res.headers.get("content-security-policy")]).toEqual([429, "text/html; charset=utf-8", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://app.test; frame-ancestors 'none'"]);
      const body = await res.text();
      expect(body).toContain("<h1>로그인 시도가 너무 많아요</h1>");
      expect(body).toContain("1분 뒤 다시 시도해 주세요.");
    } finally {
      await close(throttled);
    }
  });

  it("expires a login code after 60 s", async () => {
    const code = new URL((await login(PASSWORD)).headers.get("location") ?? "").searchParams.get("code");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 61_000);
      expect((await exchange(code)).status).toBe(400);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets an address log in again once the 60 s failure window has passed", async () => {
    const throttled = createGateway({ appId: APP, dataApiUrl: "http://127.0.0.1:1", signingKey: privateKey, ownerPasswordHash: hashOwnerPassword(PASSWORD), appOrigin: "https://app.test" });
    const url = await listen(throttled);
    try {
      const post = (password: string) => fetch(`${url}/login`, { method: "POST", redirect: "manual", body: new URLSearchParams({ password }) });
      for (let i = 0; i < 5; i++) expect((await post("wrong")).status).toBe(401);
      expect((await post(PASSWORD)).status).toBe(429);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 61_000);
      expect((await post(PASSWORD)).status).toBe(303);
    } finally {
      vi.useRealTimers();
      await close(throttled);
    }
  });

  it("answers an oversized exchange body with 413", async () => {
    expect((await fetch(`${base}/session/exchange`, { method: "POST", body: "x".repeat(1024 * 1024 + 1) })).status).toBe(413);
  });

  it("the login form keeps its fixed parts, fits its width and never refills the password", async () => {
    const body = await (await login("wrong")).text();
    expect(body).toContain("input,button{box-sizing:border-box;");
    expect(body).toContain("<title>앱 주인 로그인</title>");
    expect(body).toContain("<h1>앱 주인 로그인</h1><p id=\"password-error\" role=\"alert\">비밀번호가 맞지 않습니다.</p>");
    expect(body).toContain(`<label>비밀번호<input type="password" name="password" autocomplete="current-password" required autofocus aria-invalid="true" aria-describedby="password-error"></label><button>로그인</button>`);
  });

  it("a 401 points the password field at the error, and a fresh form marks nothing", async () => {
    const failed = await login("wrong");
    const body = await failed.text();
    expect(failed.status).toBe(401);
    expect(body).toMatch(/<p id="password-error" role="alert">[^<]+<\/p>/);
    expect(body).toMatch(/<input type="password"[^>]* aria-invalid="true" aria-describedby="password-error">/);
    expect(body).not.toMatch(/<input type="password"[^>]* value=/);
    const fresh = await (await fetch(`${base}/login`)).text();
    expect(fresh).not.toMatch(/aria-invalid|aria-describedby|password-error/);
  });

  it("lets the login form's CSP post on to the app origin", async () => {
    const csp = (await fetch(`${base}/login`)).headers.get("content-security-policy") ?? "";
    expect(csp).toContain("form-action 'self' https://app.test;");
  });

  it("is 503 when no owner password or app origin is configured", async () => {
    const bare = createGateway({ appId: APP, dataApiUrl: "http://127.0.0.1:1", signingKey: privateKey });
    const url = await listen(bare);
    try {
      const res = await fetch(`${url}/login`);
      expect([res.status, res.headers.get("content-type"), res.headers.get("content-security-policy")]).toEqual([503, "text/html; charset=utf-8", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'"]);
      const body = await res.text();
      expect(body).toContain("<h1>지금은 로그인할 수 없어요</h1>");
      expect(body).toContain("box-sizing:border-box");
      expect(body).not.toMatch(/configured|password|origin/i);
      // 브라우저가 열지 않는 경로는 JSON 그대로다.
      const api = await fetch(`${url}/session/exchange`, { method: "POST", body: "x" });
      expect([api.status, api.headers.get("content-type")]).toEqual([400, "application/json"]);
      expect((await fetch(`${url}/nothing`)).headers.get("content-type")).toBe("application/json");
    } finally {
      await close(bare);
    }
  });
});

describe("owner password hash", () => {
  it("verifies the right password only and rejects malformed hashes", () => {
    const hash = hashOwnerPassword(PASSWORD);
    expect(hash).toMatch(/^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(verifyOwnerPassword(hash, PASSWORD)).toBe(true);
    expect(verifyOwnerPassword(hash, "wrong")).toBe(false);
    expect(verifyOwnerPassword("plain", PASSWORD)).toBe(false);
  });
});
