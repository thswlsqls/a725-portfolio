// 통합 시험(Docker 필요). Postgres·PostgREST 이미지를 처음 받을 때 시간이 든다.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/integration/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 600_000,
  },
});
