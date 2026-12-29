// 결제 경로 화면이 앱의 색·모서리·글꼴·모드를 받는 값. 게이트웨이 env `APP_THEME`(JSON)과 옵션 `pay.theme`의 꼴이다.
// 값은 인라인 `<style>`에 들어가므로 허용 꼴만 받고, 그 밖의 값은 그 칸만 뺀다. 테마 표면(그림자·반투명)과 앱 이름은 싣지 않는다.

/** 라이트·다크에 같이 있는 색 칸. */
export const THEME_COLORS = ["background", "foreground", "primary", "primary-foreground", "border"] as const;
export type ThemeColors = Partial<Record<(typeof THEME_COLORS)[number], string>>;

export interface PayTheme extends ThemeColors {
  radius?: string;
  "font-sans"?: string;
  /** dark면 이 값으로, system이면 `prefers-color-scheme: dark`에서 이 값으로 그린다. */
  dark?: ThemeColors;
  mode: "light" | "dark" | "system";
}

const NUM = String.raw`(?:\d+(?:\.\d+)?|\.\d+)`;
const COLOR = new RegExp(`^oklch\\(${NUM} ${NUM} ${NUM}(?: / ${NUM}%)?\\)$`);
const RADIUS = new RegExp(`^${NUM}rem$`);
const FONT_NAME = `(?:[A-Za-z0-9-]+(?: [A-Za-z0-9-]+)*|"[A-Za-z0-9 -]+")`;
const FONT = new RegExp(`^${FONT_NAME}(?:, ?${FONT_NAME})*$`);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const ok = (v: unknown, re: RegExp): v is string => typeof v === "string" && v.length <= 300 && re.test(v);

function colors(raw: Record<string, unknown>): ThemeColors {
  return Object.fromEntries(THEME_COLORS.filter((k) => ok(raw[k], COLOR)).map((k) => [k, raw[k]]));
}

/** 받은 값을 허용 꼴로 거른다. 객체가 아니면 undefined. 모드가 셋 밖이면 light. */
export function payTheme(raw: unknown): PayTheme | undefined {
  if (!isObject(raw)) return undefined;
  const dark = isObject(raw.dark) ? colors(raw.dark) : {};
  const mode = raw.mode === "dark" || raw.mode === "system" ? raw.mode : "light";
  return {
    ...colors(raw),
    ...(ok(raw.radius, RADIUS) ? { radius: raw.radius } : {}),
    ...(ok(raw["font-sans"], FONT) ? { "font-sans": raw["font-sans"] } : {}),
    ...(Object.keys(dark).length === 0 ? {} : { dark }),
    mode,
  };
}

const vars = (values: Record<string, string | undefined>) => Object.entries(values).filter(([, v]) => v !== undefined).map(([k, v]) => `--${k}:${v}`).join(";");

/**
 * 테마를 그리는 `<style>` 한 덩이. 다시 거른 뒤 CSS 변수로 쓰고, 기본(`:root`) 값이 있는 칸만 규칙에 건다(없는 칸은 기본 모양).
 * 배경·글자·글꼴은 body, 테두리·모서리는 입력, 주색은 버튼이다.
 */
export function themeStyle(raw: unknown): string {
  const theme = payTheme(raw);
  if (theme === undefined) return "";
  const { dark = {}, mode, ...light } = theme;
  const root = mode === "dark" ? { ...light, ...dark } : light;
  // 규칙은 `:root`에 값이 있는 칸에만 건다. system에서 다크에만 있는 칸에 걸면 라이트에서 var()가 비어 버튼 배경 등이 투명해진다.
  const has = (k: keyof PayTheme) => (root as Record<string, unknown>)[k] !== undefined;
  const rule = (selector: string, decls: [keyof PayTheme, string][]) => {
    const on = decls.filter(([k]) => has(k)).map(([, d]) => d);
    return on.length === 0 ? "" : `${selector}{${on.join(";")}}`;
  };
  const scheme = mode === "dark" ? "dark" : mode === "system" ? "light dark" : "light";
  return `<style>:root{color-scheme:${scheme};${vars(root)}}${mode === "system" && Object.keys(dark).length > 0 ? `@media (prefers-color-scheme: dark){:root{${vars(dark)}}}` : ""}${
    rule("body", [["background", "background:var(--background)"], ["foreground", "color:var(--foreground)"], ["font-sans", "font-family:var(--font-sans)"]])}${
    rule("input", [["border", "border:1px solid var(--border)"], ["radius", "border-radius:var(--radius)"]])}${
    rule("button", [["primary", "background:var(--primary);border:1px solid var(--primary)"], ["primary-foreground", "color:var(--primary-foreground)"], ["radius", "border-radius:var(--radius)"]])}</style>`;
}
