// app-gateway 컨테이너 진입 파일(src/gateway-main.ts)이 환경 값을 읽는 규칙. 컨테이너로 띄우는 것은 원본 저장소의 통합 시험이 본다.
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Sql } from "postgres";
import { describe, expect, it, vi } from "vitest";
import { gatewayFromEnv } from "../src/gateway-main.js";
import { GATEWAY_PORT } from "../src/index.js";

const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = (key: { export(o: { format: "jwk" }): object }) => JSON.stringify(key.export({ format: "jwk" }));
const env = { APP_ID: "app-1", DATA_API_URL: "http://data-api:3000", GATEWAY_SIGNING_JWK: jwk(ec.privateKey) };

describe("gatewayFromEnv", () => {
  it("reads the app ID, data API URL and P-256 private key, with the default port and no owner login", () => {
    const { options, port } = gatewayFromEnv(env);

    expect(port).toBe(GATEWAY_PORT);
    expect(options).toMatchObject({ appId: "app-1", dataApiUrl: "http://data-api:3000" });
    expect(options.signingKey.type).toBe("private");
    expect(options).not.toHaveProperty("ownerPasswordHash");
    expect(options).not.toHaveProperty("appOrigin");
  });

  it("passes the owner password hash, app origin and port when they are set", () => {
    const { options, port } = gatewayFromEnv({ ...env, OWNER_PASSWORD_HASH: "scrypt:x", APP_ORIGIN: "http://localhost:3000", PORT: "9090" });

    expect(port).toBe(9090);
    expect(options).toMatchObject({ ownerPasswordHash: "scrypt:x", appOrigin: "http://localhost:3000" });
  });

  it("refuses a missing value, a public or non-P-256 key and a bad port without echoing the key", () => {
    for (const name of ["APP_ID", "DATA_API_URL", "GATEWAY_SIGNING_JWK"]) {
      expect(() => gatewayFromEnv({ ...env, [name]: "" })).toThrow(`app-gateway: ${name} is required`);
    }
    expect(() => gatewayFromEnv({ ...env, GATEWAY_SIGNING_JWK: jwk(ec.publicKey) })).toThrow("is not a private JWK");
    expect(() => gatewayFromEnv({ ...env, GATEWAY_SIGNING_JWK: "not json" })).toThrow("is not a private JWK");
    const p384 = generateKeyPairSync("ec", { namedCurve: "P-384" }).privateKey;
    expect(() => gatewayFromEnv({ ...env, GATEWAY_SIGNING_JWK: jwk(p384) })).toThrow("must be a P-256 key");
    for (const port of ["0", "65536", "abc", "80.5"]) {
      expect(() => gatewayFromEnv({ ...env, PORT: port })).toThrow("PORT must be 1-65535");
    }
  });
});

describe("gatewayFromEnv pay block", () => {
  const pay = {
    ...env, APP_ORIGIN: "http://app.test", PAY_PROVIDER: "toss", PAY_DATABASE_URL: "postgres://app_pay:x@appdb:5432/app", PAY_API_BASE: "http://pg-mock:8090",
    PAY_SECRET_KEY: "test_sk_1", PAY_PUBLIC_URL: "http://app-backend:8080", PAY_PRODUCTS: JSON.stringify({ deposit: { type: "deposit", name: "예약금", ref_table: "slots" } }),
    PAY_WINDOW_URL: "http://pg-mock:8090/toss/window", PAY_CLIENT_KEY: "test_ck_1",
  };
  const urls: string[] = [];
  const connect = (url: string) => (urls.push(url), {} as Sql);

  it("turns the pay block on only with PAY_PROVIDER and connects the ledger with PAY_DATABASE_URL", () => {
    expect(gatewayFromEnv(env).options).not.toHaveProperty("pay");
    const toss = gatewayFromEnv(pay, connect).options.pay;
    expect([toss?.provider.name, typeof toss?.provider.start, toss?.publicUrl, toss?.appOrigin]).toEqual(["toss", "function", "http://app-backend:8080", "http://app.test"]);
    expect(toss?.products).toHaveProperty("deposit");
    expect(urls).toEqual(["postgres://app_pay:x@appdb:5432/app"]);
    expect(gatewayFromEnv({ ...pay, PAY_PROVIDER: "stripe", PAY_WINDOW_URL: "", PAY_CLIENT_KEY: "" }, connect).options.pay?.provider.name).toBe("stripe");
  });

  it("refuses a missing value, a bad provider or products and a missing driver without echoing the key", () => {
    for (const name of ["APP_ORIGIN", "PAY_DATABASE_URL", "PAY_API_BASE", "PAY_SECRET_KEY", "PAY_PUBLIC_URL", "PAY_PRODUCTS", "PAY_WINDOW_URL", "PAY_CLIENT_KEY"]) {
      expect(() => gatewayFromEnv({ ...pay, [name]: "" }, connect)).toThrow(`app-gateway: ${name} is required`);
    }
    expect(() => gatewayFromEnv({ ...pay, PAY_PROVIDER: "paypal" }, connect)).toThrow("PAY_PROVIDER must be toss or stripe");
    expect(() => gatewayFromEnv({ ...pay, PAY_PRODUCTS: "{" }, connect)).toThrow("PAY_PRODUCTS is not JSON");
    expect(() => gatewayFromEnv(pay)).toThrow("needs a database driver");
  });
});

describe("gatewayFromEnv APP_THEME", () => {
  const pay = {
    ...env, APP_ORIGIN: "http://app.test", PAY_PROVIDER: "toss", PAY_DATABASE_URL: "postgres://app_pay:x@appdb:5432/app", PAY_API_BASE: "http://pg-mock:8090",
    PAY_SECRET_KEY: "test_sk_1", PAY_PUBLIC_URL: "http://app-backend:8080", PAY_PRODUCTS: "{}", PAY_WINDOW_URL: "http://pg-mock:8090/toss/window", PAY_CLIENT_KEY: "test_ck_1",
  };
  const connect = () => ({}) as Sql;

  it("puts the filtered theme on the pay block", () => {
    const theme = { primary: "oklch(0.55 0.13 50)", radius: "0.5rem", border: "1px solid red", dark: { primary: "oklch(0.7 0.13 50)" }, mode: "system" };
    expect(gatewayFromEnv({ ...pay, APP_THEME: JSON.stringify(theme) }, connect).options.pay?.theme).toEqual({ primary: "oklch(0.55 0.13 50)", radius: "0.5rem", dark: { primary: "oklch(0.7 0.13 50)" }, mode: "system" });
    expect(gatewayFromEnv(pay, connect).options.pay).not.toHaveProperty("theme");
  });

  it("starts without a theme and warns one line without the value when APP_THEME is not a JSON object", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      for (const bad of ["{oklch", "[1]", "\"x\""]) expect(gatewayFromEnv({ ...pay, APP_THEME: bad }, connect).options.pay).not.toHaveProperty("theme");
      expect(warn.mock.calls).toEqual(Array(3).fill(["app-gateway: APP_THEME is not a JSON object; the pay pages use no theme"]));
    } finally {
      warn.mockRestore();
    }
  });
});

describe("gateway-main import closure", () => {
  it("reaches only node built-ins and this package's files at runtime (selfhost copies dist without node_modules)", () => {
    const src = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
    const seen = new Set<string>();
    const outside: string[] = [];
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      // `import type`는 컴파일 때 지워진다.
      for (const [, spec = ""] of readFileSync(join(src, file), "utf8").matchAll(/^import (?!type )[^;]*?from "([^"]+)";/gms)) {
        if (spec.startsWith("./")) walk(spec.slice(2).replace(/\.js$/, ".ts"));
        else if (!spec.startsWith("node:")) outside.push(`${file}: ${spec}`);
      }
    };
    walk("gateway-main.ts");
    expect(seen.has("pay.ts")).toBe(true);
    expect(outside).toEqual([]);
  });
});
