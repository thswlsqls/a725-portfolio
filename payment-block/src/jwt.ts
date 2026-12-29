// app-gateway가 쓰는 두 가지 토큰(node:crypto만 쓴다).
// - DB 역할 JWT: ES256. 개인 키는 게이트웨이만 쥐고, 공개 키(JWKS)로 PostgREST가 검증한다.
// - 앱 주인 세션: HS256. 게이트웨이만 서명·검증하므로 비대칭이 필요 없고, DB JWT 키와 달라 DB JWT를 세션으로 내밀어도 통과하지 못한다.
import { createHmac, createPublicKey, sign, timingSafeEqual, type KeyObject } from "node:crypto";

const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);

/** 개인 키의 공개 JWKS(JSON 문자열). PostgREST `PGRST_JWT_SECRET`와 `/.well-known/jwks.json`이 같은 값을 쓴다. */
export function jwksOf(privateKey: KeyObject, kid: string): string {
  const jwk = createPublicKey(privateKey).export({ format: "jwk" });
  return JSON.stringify({ keys: [{ ...jwk, alg: "ES256", kid, use: "sig" }] });
}

/** `role` claim만 담은 짧은 ES256 JWT. */
export function signRoleJwt(privateKey: KeyObject, kid: string, role: string, ttlSeconds: number): string {
  const iat = now();
  const head = `${part({ alg: "ES256", typ: "JWT", kid })}.${part({ role, iat, exp: iat + ttlSeconds })}`;
  // JOSE 서명은 r‖s 64바이트다(node 기본값은 DER).
  return `${head}.${sign("sha256", Buffer.from(head), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

export interface OwnerSession {
  aud: string;
  sub: "owner";
  exp: number;
}

const hmac = (key: Buffer, data: string) => createHmac("sha256", key).update(data).digest();

/** 앱 `appId`의 주인 세션. */
export function signSession(key: Buffer, appId: string, ttlSeconds: number): { token: string; exp: number } {
  const exp = now() + ttlSeconds;
  const head = `${part({ alg: "HS256", typ: "JWT" })}.${part({ aud: appId, sub: "owner", exp } satisfies OwnerSession)}`;
  return { token: `${head}.${hmac(key, head).toString("base64url")}`, exp };
}

/** 서명·헤더·대상·만료가 모두 맞으면 true. 어느 하나라도 틀리거나 모양이 깨졌으면 false(던지지 않는다). */
export function verifySession(key: Buffer, appId: string, token: string): boolean {
  const pieces = token.split(".");
  if (pieces.length !== 3) return false;
  const [header, payload, signature] = pieces as [string, string, string];
  const expected = hmac(key, `${header}.${payload}`);
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
  try {
    const h = JSON.parse(Buffer.from(header, "base64url").toString()) as { alg?: unknown };
    const p = JSON.parse(Buffer.from(payload, "base64url").toString()) as Partial<Record<keyof OwnerSession, unknown>>;
    return h.alg === "HS256" && p.aud === appId && p.sub === "owner" && typeof p.exp === "number" && p.exp > now();
  } catch {
    return false;
  }
}
