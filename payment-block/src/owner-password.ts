// 셀프호스트 앱 주인 비밀번호 해시(scrypt, node:crypto). 형식: `scrypt:<salt 32 hex>:<key 128 hex>`, N=16384 r=8 p=1.
// 플랫폼이 직접 두는 비밀번호는 이것 하나뿐이다(관리형은 플랫폼 계정으로 로그인한다).
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export const OWNER_PASSWORD_HASH = /^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/;
const KEY_LENGTH = 64;

export function hashOwnerPassword(password: string): string {
  const salt = randomBytes(16);
  return `scrypt:${salt.toString("hex")}:${scryptSync(password, salt, KEY_LENGTH).toString("hex")}`;
}

/** 해시 형식이 틀리면 false. */
export function verifyOwnerPassword(hash: string, password: string): boolean {
  if (!OWNER_PASSWORD_HASH.test(hash)) return false;
  const [, salt, key] = hash.split(":") as [string, string, string];
  return timingSafeEqual(scryptSync(password, Buffer.from(salt, "hex"), KEY_LENGTH), Buffer.from(key, "hex"));
}
