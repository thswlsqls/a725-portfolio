// 플랫폼 예시 실행기 진입 파일(src/block-examples-main.ts)이 환경 값을 읽는 규칙. 게이트웨이 컨테이너 안에서 도는 것은 원본 저장소의 통합 시험이 본다.
import { describe, expect, it } from "vitest";
import { examplesFromEnv } from "../src/block-examples-main.js";

const example = { id: "money:box", kind: "money", product: "box", ref_table: "orders", amount: 10_000, expected_amount: 10_000 };
const env = {
  BLOCK_EXAMPLES: JSON.stringify([example]),
  EXAMPLES_GATEWAY: "http://app-backend:8080",
  EXAMPLES_PG_MOCK: "http://pg-mock:8090",
  EXAMPLES_ADMIN_URL: "postgres://app:secret@appdb:5432/app",
  EXAMPLES_APP_URL: "postgres://app_authenticator:secret@appdb:5432/app",
};

describe("examplesFromEnv", () => {
  it("reads the examples, both addresses and the two connections, with no table-owner connection by default", () => {
    const input = examplesFromEnv(env);

    expect(input).toMatchObject({ examples: [example], gateway: "http://app-backend:8080", pgMock: "http://pg-mock:8090" });
    expect(input.urls).toEqual({ admin: env.EXAMPLES_ADMIN_URL, app: env.EXAMPLES_APP_URL });
  });

  it("passes the table-owner connection when it is set", () => {
    expect(examplesFromEnv({ ...env, EXAMPLES_ROWS_URL: "postgres://app_server:secret@appdb:5432/app" }).urls.rows).toBe("postgres://app_server:secret@appdb:5432/app");
  });

  it("refuses a missing value or examples that are not an array without echoing a connection address", () => {
    for (const name of Object.keys(env)) {
      expect(() => examplesFromEnv({ ...env, [name]: "" })).toThrow(`block-examples: ${name} is required`);
    }
    expect(() => examplesFromEnv({ ...env, BLOCK_EXAMPLES: "{}" })).toThrow("BLOCK_EXAMPLES must be a JSON array");
  });
});
