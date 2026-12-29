// app-gateway: 앱 하나의 데이터 API 앞에 서는 얇은 HTTP 서버. 끝점과 흐름은 README.md.
// - `/data/*`는 PostgREST로 넘긴다. 들어온 Authorization은 넘기지 않고, 앱 주인 세션이 맞으면 app_owner, 아니면 app_anon JWT를 새로 서명해 붙인다.
// - 앱 ID는 시작 옵션이고 요청이 바꾸지 못한다. 세션의 대상(aud)이 이 앱 ID여야 주인이다.
import { randomBytes, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { jwksOf, signRoleJwt, signSession, verifySession } from "./jwt.js";
import { verifyOwnerPassword } from "./owner-password.js";
import { errorPage, escapeHtml, page } from "./page.js";
import { handlePay, type PayOptions } from "./pay.js";
import { ANON_ROLE, OWNER_ROLE } from "./roles.js";

/** 앱 주인 세션 수명. */
export const SESSION_TTL_SECONDS = 12 * 60 * 60;
/** PostgREST에 넘기는 DB 역할 JWT 수명. */
export const ROLE_JWT_TTL_SECONDS = 60;
/** 로그인 뒤 한 번 쓰는 코드 수명. */
export const CODE_TTL_MS = 60_000;
/** 앱의 잠긴 받기 경로. 로그인 뒤 `?code=`를 붙여 이리로 보낸다. */
export const RECEIVE_PATH = "/platform-session";
/** 컨테이너로 띄울 때의 진입 파일(dist 안 이름, gateway-main.ts)과 기본 포트, 다 떴을 때 stdout에 남기는 줄의 앞부분. */
export const GATEWAY_ENTRY = "gateway-main.js";
export const GATEWAY_PORT = 8080;
export const GATEWAY_READY = "app-gateway listening on";
/** JWKS·DB 역할 JWT의 기본 kid. */
export const GATEWAY_KID = "app-gateway";
const BODY_LIMIT_BYTES = 1024 * 1024;
/** 데이터 API 한 번 호출의 상한. 넘으면 502로 떨어진다. */
const UPSTREAM_TIMEOUT_MS = 30_000;
/** 같은 접속 주소에서 이 시간 안에 로그인 실패가 이만큼 쌓이면 그 주소는 429로 받지 않는다. */
const FAILURE_WINDOW_MS = 60_000;
const FAILURE_LIMIT = 5;
const PROXY_METHODS = new Set(["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE"]);
const REQUEST_HEADERS = ["accept", "content-type", "prefer", "range"];
const RESPONSE_HEADERS = ["content-type", "content-range", "location", "preference-applied"];

export interface GatewayOptions {
  /** 이 게이트웨이가 맡은 앱. 세션의 대상이다. */
  appId: string;
  /** PostgREST 주소(예: `http://data-api:3000`). */
  dataApiUrl: string;
  /** DB 역할 JWT를 서명할 ES256(P-256) 개인 키. 공개 키는 JWKS로 낸다. */
  signingKey: KeyObject;
  /** JWKS의 kid. 기본 GATEWAY_KID. */
  kid?: string;
  /** 셀프호스트 앱 주인 비밀번호 해시(owner-password.ts). 없으면 `/login`이 503이다. */
  ownerPasswordHash?: string;
  /** 앱의 origin(예: `https://app.example.com`). 로그인 뒤 그 origin의 받기 경로로 보낸다. 없으면 `/login`이 503이다. */
  appOrigin?: string;
  /** 세션 HMAC 키. 기본은 시작할 때 만든 난수라 게이트웨이를 다시 띄우면 세션이 모두 끝난다. */
  sessionKey?: Buffer;
  /** 결제 확정 블록(pay.ts). 없으면 `/pay/`가 404다. */
  pay?: PayOptions;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body: string, type = "application/json", headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", ...headers }).end(body);
}

const error = (res: ServerResponse, status: number, message: string) => send(res, status, JSON.stringify({ error: message }));

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > BODY_LIMIT_BYTES) throw new HttpError(413, "request body is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** 앱 안 경로만 받는다(`//host`·`/\host` 같은 다른 origin, 공백 금지). 아니면 `/`. */
function appPath(value: string | null): string {
  return value !== null && value.length <= 2048 && /^\/(?![/\\])\S*$/.test(value) ? value : "/";
}

function loginPage(returnPath: string, failed: boolean): string {
  return page("앱 주인 로그인", `${failed ? `<p id="password-error" role="alert">비밀번호가 맞지 않습니다.</p>` : ""}
<form method="post" action="/login"><input type="hidden" name="return" value="${escapeHtml(returnPath)}">
<label>비밀번호<input type="password" name="password" autocomplete="current-password" required autofocus${failed ? ` aria-invalid="true" aria-describedby="password-error"` : ""}></label><button>로그인</button></form>`);
}

/** 로그인 성공 303이 앱 origin으로 가므로, 브라우저가 폼 제출 뒤 리디렉션에 form-action을 적용해도 막히지 않게 앱 origin을 더한다. */
const pageHeaders = (appOrigin: string | undefined) => ({
  "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${appOrigin === undefined ? "" : ` ${new URL(appOrigin).origin}`}; frame-ancestors 'none'`,
});

/** 결제 페이지는 폼 제출 뒤 결제사 origin으로 303을 보내므로 form-action을 두지 않는다. */
const PAY_PAGE_HEADERS = { "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" };

/** 게이트웨이 HTTP 서버(아직 listen하지 않음). */
export function createGateway(options: GatewayOptions): Server {
  const PAGE_HEADERS = pageHeaders(options.appOrigin);
  const kid = options.kid ?? GATEWAY_KID;
  const jwks = jwksOf(options.signingKey, kid);
  const sessionKey = options.sessionKey ?? randomBytes(32);
  const codes = new Map<string, { returnPath: string; expires: number }>();
  const failures = new Map<string, number[]>();
  const dataApi = new URL(options.dataApiUrl);

  /** `Authorization: Bearer`가 이 앱의 맞는 주인 세션인지. */
  function isOwner(req: IncomingMessage): boolean {
    const auth = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
    return auth !== undefined && verifySession(sessionKey, options.appId, auth);
  }

  async function proxy(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? "GET";
    if (!PROXY_METHODS.has(method)) throw new HttpError(405, "method not allowed");
    const role = isOwner(req) ? OWNER_ROLE : ANON_ROLE;
    const headers: Record<string, string> = { Authorization: `Bearer ${signRoleJwt(options.signingKey, kid, role, ROLE_JWT_TTL_SECONDS)}` };
    for (const name of REQUEST_HEADERS) {
      const value = req.headers[name];
      if (typeof value === "string") headers[name] = value;
    }
    const body = method === "GET" || method === "HEAD" ? undefined : await readBody(req);
    const target = new URL(url.pathname.slice("/data".length) + url.search, dataApi);
    // `/data//host/x`는 상대 주소가 아니라 다른 호스트를 가리킨다. 데이터 API origin 밖으로는 보내지 않는다.
    if (target.origin !== dataApi.origin) throw new HttpError(400, "bad data API path");
    const upstream = await fetch(target, { method, headers, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS), ...(body === undefined ? {} : { body }) });
    const out: Record<string, string> = {};
    for (const name of RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) out[name] = value;
    }
    res.writeHead(upstream.status, out).end(Buffer.from(await upstream.arrayBuffer()));
  }

  async function login(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const { ownerPasswordHash: hash, appOrigin } = options;
    const html = (status: number, body: string) => send(res, status, body, "text/html; charset=utf-8", PAGE_HEADERS);
    // 설정 이름은 보이지 않는다. 운영자는 게이트웨이 설정에서 찾는다.
    if (hash === undefined || appOrigin === undefined) return html(503, errorPage("지금은 로그인할 수 없어요", "앱 설정을 확인해 주세요."));
    if (req.method === "GET") return html(200, loginPage(appPath(url.searchParams.get("return")), false));
    if (req.method !== "POST") throw new HttpError(405, "method not allowed");
    const form = new URLSearchParams((await readBody(req)).toString());
    const returnPath = appPath(form.get("return"));
    const at = Date.now();
    const client = req.socket.remoteAddress ?? "";
    for (const [key, times] of failures) if (times.every((t) => t <= at - FAILURE_WINDOW_MS)) failures.delete(key);
    const recent = (failures.get(client) ?? []).filter((t) => t > at - FAILURE_WINDOW_MS);
    if (recent.length >= FAILURE_LIMIT) return html(429, errorPage("로그인 시도가 너무 많아요", `${Math.ceil(FAILURE_WINDOW_MS / 60_000)}분 뒤 다시 시도해 주세요.`));
    if (!verifyOwnerPassword(hash, form.get("password") ?? "")) {
      failures.set(client, [...recent, at]);
      return html(401, loginPage(returnPath, true));
    }
    for (const [code, entry] of codes) if (entry.expires <= at) codes.delete(code);
    const code = randomBytes(32).toString("base64url");
    codes.set(code, { returnPath, expires: at + CODE_TTL_MS });
    const location = new URL(RECEIVE_PATH, appOrigin);
    location.searchParams.set("code", code);
    send(res, 303, "", "text/plain", { Location: location.href });
  }

  async function exchange(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") throw new HttpError(405, "method not allowed");
    const raw = await readBody(req);
    let code: unknown;
    try {
      code = (JSON.parse(raw.toString()) as { code?: unknown }).code;
    } catch {
      throw new HttpError(400, "body must be JSON {\"code\": \"…\"}");
    }
    const entry = typeof code === "string" ? codes.get(code) : undefined;
    // 한 번 쓰면 지운다. 만료된 코드도 같은 답이다.
    if (typeof code === "string") codes.delete(code);
    if (entry === undefined || entry.expires <= Date.now()) throw new HttpError(400, "invalid or used code");
    const session = signSession(sessionKey, options.appId, SESSION_TTL_SECONDS);
    send(res, 200, JSON.stringify({ session: session.token, expiresAt: new Date(session.exp * 1000).toISOString(), returnPath: entry.returnPath }));
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://gateway");
    if (url.pathname.startsWith("/data/")) return proxy(req, res, url);
    if (url.pathname === "/.well-known/jwks.json" && req.method === "GET") return send(res, 200, jwks);
    if (url.pathname === "/login") return login(req, res, url);
    if (url.pathname === "/session/exchange") return exchange(req, res);
    if (url.pathname.startsWith("/pay/") && options.pay !== undefined) {
      const out = await handlePay(options.pay, {
        method: req.method ?? "GET", url, owner: isOwner(req), body: () => readBody(req),
        header: (name) => { const v = req.headers[name.toLowerCase()]; return typeof v === "string" ? v : undefined; },
        ownerGet: (path) => fetch(new URL(path, dataApi), {
          headers: { Accept: "application/json", Authorization: `Bearer ${signRoleJwt(options.signingKey, kid, OWNER_ROLE, ROLE_JWT_TTL_SECONDS)}` },
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        }),
      });
      const location = out?.location === undefined ? {} : { Location: out.location };
      if (out?.html !== undefined) return send(res, out.status, out.html, "text/html; charset=utf-8", { ...PAY_PAGE_HEADERS, ...location });
      if (out !== undefined) return send(res, out.status, JSON.stringify(out.body), "application/json", location);
    }
    throw new HttpError(404, "not found");
  }

  return createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (res.headersSent) return void res.destroy();
      if (e instanceof HttpError) return error(res, e.status, e.message);
      console.error(`app-gateway: ${e instanceof Error ? e.message : String(e)}`);
      error(res, 502, "data API is unavailable");
    });
  });
}
