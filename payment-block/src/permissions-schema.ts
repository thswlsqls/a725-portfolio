// 앱의 `platform/permissions.json` 형식. 원본 저장소의 JSON Schema에서 생성한 파일이다.
import { z } from "zod"

export const permissionsSchema = z.object({ "tables": z.record(z.string(), z.object({ "read": z.enum(["public","owner"]).describe("읽기. public이면 로그인하지 않은 방문자도 읽는다").optional(), "create": z.enum(["owner","public"]).describe("만들기. public이면 방문자가 만들기만 한다(다시 읽지 못한다)").optional(), "write": z.literal("owner").describe("고치기·지우기. 1단계는 owner뿐").optional() }).strict()) }).strict().describe("생성 앱의 권한 표(앱의 platform/permissions.json, 모델이 쓴다). 테이블별 읽기·만들기·고치기 값이다. 표에 없는 테이블과 빠진 칸은 owner로 닫는다. 정책·GRANT는 플랫폼 적용기만 만든다.")
export type Permissions = z.infer<typeof permissionsSchema>
