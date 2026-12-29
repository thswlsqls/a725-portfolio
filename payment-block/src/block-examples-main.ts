// 플랫폼 예시 실행기 진입 파일(`node block-examples-main.js`). 셀프호스트가 검증 스택의 게이트웨이 컨테이너 안에서 docker exec로 부른다 —
// 게이트웨이·모의 PG·앱 DB가 내부 네트워크에만 있어서다. 결과(BlockExampleResult 배열) JSON 한 줄을 표준 출력에 쓴다.
// 연결 주소(비밀번호 포함)는 인자가 아니라 환경 값으로만 받는다. `postgres`는 게이트웨이 결제 블록과 같이 dist 옆 node_modules에서 동적으로 가져온다.
//   BLOCK_EXAMPLES      필수. 돌 예시 JSON 배열(BlockExample)
//   EXAMPLES_GATEWAY    필수. 게이트웨이 주소
//   EXAMPLES_PG_MOCK    필수. 모의 PG 주소
//   EXAMPLES_ADMIN_URL  필수. 앱 DB 초사용자 주소(플랫폼 표만 읽는다)
//   EXAMPLES_APP_URL    필수. authenticator로 로그인하는 앱 DB 주소
//   EXAMPLES_ROWS_URL   선택. 앱 테이블 주인으로 로그인하는 주소(ExampleStack `rows`, 앱 서버 역할)
import { pathToFileURL } from "node:url";
import type { Sql } from "postgres";
import { runBlockExamples, type BlockExample } from "./block-examples.js";

export interface ExamplesInput {
  examples: BlockExample[];
  gateway: string;
  pgMock: string;
  urls: { admin: string; app: string; rows?: string };
}

/** 환경 값을 읽는다. 필수 값이 없거나 예시가 배열이 아니면 던진다(주소 값은 메시지에 싣지 않는다). */
export function examplesFromEnv(env: Readonly<Record<string, string | undefined>>): ExamplesInput {
  const value = (name: string) => (env[name] === undefined || env[name] === "" ? undefined : env[name]);
  const need = (name: string) => value(name) ?? (() => { throw new Error(`block-examples: ${name} is required`); })();
  const examples: unknown = JSON.parse(need("BLOCK_EXAMPLES"));
  if (!Array.isArray(examples)) throw new Error("block-examples: BLOCK_EXAMPLES must be a JSON array");
  const rows = value("EXAMPLES_ROWS_URL");
  return {
    examples: examples as BlockExample[],
    gateway: need("EXAMPLES_GATEWAY"),
    pgMock: need("EXAMPLES_PG_MOCK"),
    urls: { admin: need("EXAMPLES_ADMIN_URL"), app: need("EXAMPLES_APP_URL"), ...(rows === undefined ? {} : { rows }) },
  };
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { examples, gateway, pgMock, urls } = examplesFromEnv(process.env);
  const { default: postgres } = await import("postgres");
  const open = (url: string): Sql => postgres(url, { max: 2, onnotice: () => undefined });
  const admin = open(urls.admin);
  const app = open(urls.app);
  const rows = urls.rows === undefined ? undefined : open(urls.rows);
  try {
    const results = await runBlockExamples({ gateway, pgMock, admin, app, ...(rows === undefined ? {} : { rows }) }, examples);
    process.stdout.write(`${JSON.stringify(results)}\n`);
  } finally {
    await Promise.all([admin.end(), app.end(), rows?.end()]);
  }
}
