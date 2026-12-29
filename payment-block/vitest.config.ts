// 기본 시험. Docker가 필요한 통합 시험(test/integration)은 test:integration으로만 돈다.
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: { exclude: [...configDefaults.exclude, "test/integration/**"] },
});
