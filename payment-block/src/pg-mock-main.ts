// PG 모의 서버 컨테이너 진입 파일(`node pg-mock-main.js`). 게이트웨이와 같은 node 이미지에 dist를 복사해 띄우므로 node 내장 모듈과 pg-mock.ts만 가져온다.
//   PG_MOCK_MODE            필수. toss | stripe
//   PG_MOCK_PUBLIC_URL      필수. 브라우저가 결제창을 여는 이 서버의 주소
//   PG_MOCK_SECRET_KEY      필수. 테스트 비밀 키
//   PG_MOCK_CLIENT_KEY      필수. 테스트 클라이언트 키
//   PG_MOCK_WEBHOOK_URL     선택. 웹훅을 보낼 주소
//   PG_MOCK_WEBHOOK_SECRET  선택. 웹훅 서명 키
//   PG_MOCK_SIGN_WEBHOOKS   선택. false면 서명 헤더를 붙이지 않는다
//   PG_MOCK_DUPLICATE_EVENTS 선택. Stripe식 결제 완료 이벤트를 동시에 보내는 수(기본 1)
//   PORT                    선택. 기본 PG_MOCK_PORT
import { pathToFileURL } from "node:url";
import { createPgMock, PG_MOCK_PORT, PG_MOCK_READY, type PgMockOptions } from "./pg-mock.js";

/** 환경 값을 모의 서버 옵션과 포트로 읽는다. 필수 값이 없거나 모양이 틀리면 던진다(키 값은 메시지에 싣지 않는다). */
export function pgMockFromEnv(env: Readonly<Record<string, string | undefined>>): { options: PgMockOptions; port: number } {
  const value = (name: string) => (env[name] === undefined || env[name] === "" ? undefined : env[name]);
  const need = (name: string) => value(name) ?? (() => { throw new Error(`pg-mock: ${name} is required`); })();
  const mode = need("PG_MOCK_MODE");
  if (mode !== "toss" && mode !== "stripe") throw new Error("pg-mock: PG_MOCK_MODE must be toss or stripe");
  const port = Number(value("PORT") ?? PG_MOCK_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("pg-mock: PORT must be 1-65535");
  const duplicates = Number(value("PG_MOCK_DUPLICATE_EVENTS") ?? 1);
  if (!Number.isInteger(duplicates) || duplicates < 1 || duplicates > 10) throw new Error("pg-mock: PG_MOCK_DUPLICATE_EVENTS must be 1-10");
  const webhookUrl = value("PG_MOCK_WEBHOOK_URL");
  const webhookSecret = value("PG_MOCK_WEBHOOK_SECRET");
  return {
    options: {
      mode, publicUrl: need("PG_MOCK_PUBLIC_URL"), secretKey: need("PG_MOCK_SECRET_KEY"), clientKey: need("PG_MOCK_CLIENT_KEY"),
      signWebhooks: value("PG_MOCK_SIGN_WEBHOOKS") !== "false", duplicateEvents: duplicates,
      ...(webhookUrl === undefined ? {} : { webhookUrl }), ...(webhookSecret === undefined ? {} : { webhookSecret }),
    },
    port,
  };
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { options, port } = pgMockFromEnv(process.env);
  createPgMock(options).listen(port, "0.0.0.0", () => console.log(`${PG_MOCK_READY} ${port}`));
}
