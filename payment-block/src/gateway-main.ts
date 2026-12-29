// app-gateway 컨테이너 진입 파일(`node gateway-main.js`). 설정은 환경 값으로만 받는다. node 내장 모듈과 이 패키지의 게이트웨이 파일만 가져온다
// (셀프호스트는 node 이미지 컨테이너에 dist를 복사해 띄우므로 node_modules가 없다).
//   APP_ID                필수. 이 게이트웨이가 맡은 앱
//   DATA_API_URL          필수. PostgREST 주소
//   GATEWAY_SIGNING_JWK   필수. DB 역할 JWT를 서명할 P-256 개인 키(JWK JSON)
//   OWNER_PASSWORD_HASH   선택. 셀프호스트 앱 주인 비밀번호 해시
//   APP_ORIGIN            선택. 로그인 뒤 돌아갈 앱 origin
//   PORT                  선택. 기본 GATEWAY_PORT
// 결제 블록(PAY_PROVIDER가 있을 때만 켠다. APP_ORIGIN 필수). 장부 연결에 쓰는 `postgres`는 이때만 동적으로 가져오므로 셀프호스트가 dist 옆 node_modules에 복사한다.
//   PAY_PROVIDER          toss | stripe
//   PAY_DATABASE_URL      app_pay로 로그인하는 앱 DB 주소
//   PAY_API_BASE          결제사 API 주소
//   PAY_SECRET_KEY        결제사 비밀 키
//   PAY_PUBLIC_URL        결제 페이지 주소의 앞부분(브라우저가 닿는 게이트웨이 주소)
//   PAY_PRODUCTS          상품 선언 JSON(셀프호스트가 readProducts로 확인한 값)
//   PAY_WEBHOOK_SECRET    선택. 웹훅 서명 비밀
//   PAY_WINDOW_URL·PAY_CLIENT_KEY  토스식 필수. 결제창 주소와 클라이언트 키
//   APP_THEME             선택. 결제 경로 화면의 앱 색·모서리·글꼴·모드 JSON(theme.ts PayTheme). 꼴이 틀리면 테마 없이 뜬다
import { createPrivateKey, type JsonWebKey, type KeyObject } from "node:crypto";
import { pathToFileURL } from "node:url";
import type { Products } from "./products-schema.js";
import type { Sql } from "postgres";
import { createGateway, GATEWAY_PORT, GATEWAY_READY, type GatewayOptions } from "./gateway.js";
import type { PayOptions } from "./pay.js";
import { createPgPayStore } from "./pay-store.js";
import { stripeProvider } from "./pay-stripe.js";
import { tossProvider } from "./pay-toss.js";
import { payTheme, type PayTheme } from "./theme.js";

/** `APP_THEME`을 읽는다. JSON 객체가 아니면 게이트웨이를 멈추지 않고 경고 한 줄만 남긴다(값은 싣지 않는다). */
function themeFromEnv(raw: string | undefined): PayTheme | undefined {
  if (raw === undefined) return undefined;
  let theme: PayTheme | undefined;
  try {
    theme = payTheme(JSON.parse(raw));
  } catch {
    theme = undefined;
  }
  if (theme === undefined) console.warn("app-gateway: APP_THEME is not a JSON object; the pay pages use no theme");
  return theme;
}

/**
 * 환경 값을 게이트웨이 옵션과 포트로 읽는다. 필수 값이 없거나 키가 P-256 개인 키가 아니면 던진다(값은 메시지에 싣지 않는다).
 * `connect`는 결제 블록이 켜졌을 때 장부 DB 연결을 만든다.
 */
export function gatewayFromEnv(env: Readonly<Record<string, string | undefined>>, connect?: (url: string) => Sql): { options: GatewayOptions; port: number } {
  const value = (name: string) => (env[name] === undefined || env[name] === "" ? undefined : env[name]);
  const need = (name: string) => {
    const v = value(name);
    if (v === undefined) throw new Error(`app-gateway: ${name} is required`);
    return v;
  };
  const jwk = need("GATEWAY_SIGNING_JWK");
  let signingKey: KeyObject;
  try {
    signingKey = createPrivateKey({ key: JSON.parse(jwk) as JsonWebKey, format: "jwk" });
  } catch {
    throw new Error("app-gateway: GATEWAY_SIGNING_JWK is not a private JWK");
  }
  if (signingKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("app-gateway: GATEWAY_SIGNING_JWK must be a P-256 key");
  const port = Number(value("PORT") ?? GATEWAY_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("app-gateway: PORT must be 1-65535");
  const ownerPasswordHash = value("OWNER_PASSWORD_HASH");
  const appOrigin = value("APP_ORIGIN");
  let pay: PayOptions | undefined;
  const provider = value("PAY_PROVIDER");
  if (provider !== undefined) {
    if (provider !== "toss" && provider !== "stripe") throw new Error("app-gateway: PAY_PROVIDER must be toss or stripe");
    if (connect === undefined) throw new Error("app-gateway: the pay block needs a database driver");
    let products: Products;
    try {
      products = JSON.parse(need("PAY_PRODUCTS")) as Products;
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error("app-gateway: PAY_PRODUCTS is not JSON");
      throw error;
    }
    const theme = themeFromEnv(value("APP_THEME"));
    const keys = { apiBase: need("PAY_API_BASE"), secretKey: need("PAY_SECRET_KEY"), ...(value("PAY_WEBHOOK_SECRET") === undefined ? {} : { webhookSecret: need("PAY_WEBHOOK_SECRET") }) };
    pay = {
      products, appOrigin: need("APP_ORIGIN"), publicUrl: need("PAY_PUBLIC_URL"),
      store: createPgPayStore(connect(need("PAY_DATABASE_URL")), need("APP_ID")),
      provider: provider === "toss" ? tossProvider({ ...keys, windowUrl: need("PAY_WINDOW_URL"), clientKey: need("PAY_CLIENT_KEY") }) : stripeProvider(keys),
      ...(theme === undefined ? {} : { theme }),
    };
  }
  return {
    options: {
      appId: need("APP_ID"),
      dataApiUrl: need("DATA_API_URL"),
      signingKey,
      ...(ownerPasswordHash === undefined ? {} : { ownerPasswordHash }),
      ...(appOrigin === undefined ? {} : { appOrigin }),
      ...(pay === undefined ? {} : { pay }),
    },
    port,
  };
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  let connect: ((url: string) => Sql) | undefined;
  if ((process.env.PAY_PROVIDER ?? "") !== "") {
    const { default: postgres } = await import("postgres");
    connect = (url) => postgres(url, { max: 4, onnotice: () => undefined });
  }
  const { options, port } = gatewayFromEnv(process.env, connect);
  createGateway(options).listen(port, "0.0.0.0", () => console.log(`${GATEWAY_READY} ${port}`));
}
