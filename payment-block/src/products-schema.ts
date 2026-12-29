// 앱의 `platform/products.json` 형식. 원본 저장소의 JSON Schema에서 생성한 파일이다.
import { z } from "zod"

export const productsSchema = z.record(z.string(), z.object({ "type": z.enum(["deposit","item"]).describe("deposit은 예약금, item은 일반 상품(이용권 등)"), "name": z.string().min(1).max(100).describe("결제 페이지에 보이는 이름"), "ref_table": z.string().regex(new RegExp("^[a-z_][a-z0-9_]{0,62}$")).describe("결제를 묶는 앱 주인 행의 테이블. checkout의 ref가 이 테이블의 id여야 한다"), "vars": z.array(z.string().regex(new RegExp("^[a-z_][a-z0-9_]{0,62}$"))).refine((arr) => arr.every((item, i) => arr.indexOf(item) == i), "All items must be unique!").describe("손님이 넣는 계산 변수 이름(인원 등). 값은 숫자만 받는다").optional() }).strict()).describe("생성 앱의 상품 선언(앱의 platform/products.json, 모델이 쓴다). 상품 ID → 유형·이름·묶는 앱 테이블·계산 변수 이름. 금액은 두지 않는다(앱 주인이 정하는 플랫폼 규칙 값).")
export type Products = z.infer<typeof productsSchema>
