// 생성 앱의 플랫폼 백엔드. 데이터 API 적용기(역할·마이그레이션·권한 표 → RLS·GRANT)와 app-gateway(앱 주인 세션 → DB 역할 JWT).
export { applyAppSchema, MigrationError, type ApplyInput, type Migration } from "./apply.js";
export { accessOf, grantStatements, PermissionsError, readPermissions, type Access, type Relation } from "./grants.js";
export { ANON_ROLE, APP_SCHEMA, AUTHENTICATOR_ROLE, MIGRATOR_ROLE, OWNER_ROLE, prepareAppDb, type RolePasswords } from "./roles.js";
export { POSTGREST_IMAGE, POSTGREST_PORT, postgrestEnv, type PostgrestSettings } from "./postgrest.js";
export { createGateway, CODE_TTL_MS, GATEWAY_ENTRY, GATEWAY_KID, GATEWAY_PORT, GATEWAY_READY, RECEIVE_PATH, ROLE_JWT_TTL_SECONDS, SESSION_TTL_SECONDS, type GatewayOptions } from "./gateway.js";
export { jwksOf, signRoleJwt, signSession, verifySession } from "./jwt.js";
export { hashOwnerPassword, OWNER_PASSWORD_HASH, verifyOwnerPassword } from "./owner-password.js";
export { AUDIT_OWNER_ROLE, DEFAULT_HOLD_MINUTES, PAY_CONNECTION_LIMIT, PAY_ORDERS_PUBLIC_COLUMNS, PAY_LEDGER_TABLES, PAY_ORDERS_VIEW, PAY_ROLE, preparePayDb, type PayDbOptions } from "./pay-db.js";
export { createPgPayStore, type NewOrder, type Order, type OrderStatus, type PayActor, type PayStore, type PriceRule } from "./pay-store.js";
export { handlePay, type PayOptions, type PayProvider, type PayRequest, type PayResponse, type PayStart, type ProviderPayment } from "./pay.js";
export { tossProvider, type TossOptions } from "./pay-toss.js";
export { STRIPE_MIN_EXPIRY_MINUTES, stripeProvider, type StripeOptions, type StripeProvider } from "./pay-stripe.js";
export { ProductsError, readProducts } from "./products.js";
export { BLOCK_EXAMPLES_ENTRY, runBlockExamples, type BlockExample, type BlockExampleResult, type ExampleStack } from "./block-examples.js";
export { payApp, type PayAppOrder } from "./pay-app.js";
export { payTheme, THEME_COLORS, themeStyle, type PayTheme, type ThemeColors } from "./theme.js";
export { createPgMock, PG_MOCK_ENTRY, PG_MOCK_PORT, PG_MOCK_READY, TOSS_CONFIRM_WINDOW_MS, type PgMockOptions } from "./pg-mock.js";
