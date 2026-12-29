// 앱의 `platform/products.json` 읽기. 게이트웨이 진입 파일이 가져오지 않는 파일에 둔다(zod 런타임 의존).
import { productsSchema, type Products } from "./products-schema.js";

/** 상품 선언이 스키마를 벗어났다. 모델이 고칠 수 있는 오류다. */
export class ProductsError extends Error {}

/** `platform/products.json` 내용(없으면 undefined)을 읽는다. 없으면 상품이 없다. */
export function readProducts(text: string | undefined): Products {
  if (text === undefined) return {};
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new ProductsError(`products file is not JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const parsed = productsSchema.safeParse(json);
  if (!parsed.success) throw new ProductsError(`products file does not match the schema: ${parsed.error.message}`);
  return parsed.data;
}
