// 데이터 API(PostgREST 컨테이너) 설정. 설정 키는 PostgREST v16 공식 문서의 환경 변수 이름이다(references/configuration).
import { ANON_ROLE, APP_SCHEMA, AUTHENTICATOR_ROLE } from "./roles.js";

/** 공식 이미지 v16.5(2026-10-20 릴리스), 태그 + 다이제스트. engine/deploy/compose.yml에도 같은 값을 적는다. */
export const POSTGREST_IMAGE = "postgrest/postgrest:v16.5@sha256:1347d7552b88f17832912c06afbf7c43209af6eeeb60834b04aae12c9bd9d5cc";
/** 컨테이너가 듣는 포트(이미지 기본값). */
export const POSTGREST_PORT = 3000;

export interface PostgrestSettings {
  /** 네트워크 안에서 DB에 닿는 호스트·포트·DB 이름. */
  dbHost: string;
  dbPort?: number;
  dbName: string;
  authenticatorPassword: string;
  /** JWT 검증 키: JWK 또는 JWKS JSON 문자열(비대칭 공개 키). */
  jwks: string;
}

/** PostgREST 컨테이너 환경. JWT가 없으면 app_anon, 있으면 `role` claim의 역할로 바꿔 탄다. */
export function postgrestEnv(s: PostgrestSettings): Record<string, string> {
  return {
    PGRST_DB_URI: `postgres://${AUTHENTICATOR_ROLE}:${encodeURIComponent(s.authenticatorPassword)}@${s.dbHost}:${s.dbPort ?? 5432}/${s.dbName}`,
    PGRST_DB_SCHEMAS: APP_SCHEMA,
    PGRST_DB_ANON_ROLE: ANON_ROLE,
    PGRST_JWT_SECRET: s.jwks,
    // 스키마 캐시를 다시 읽을 때마다 "Schema cache loaded" 줄을 남긴다(실행기가 다시 읽기를 기다릴 때 센다).
    PGRST_LOG_LEVEL: "info",
    // PGRST_DB_MAX_ROWS는 아직 넣지 않는다. 초과분을 오류 없이 자르므로 값은 실행기 배선(다음 PR)에서 앱 데이터에 맞춰 정한다.
  };
}
