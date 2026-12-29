// 게이트웨이가 브라우저에 그리는 화면(결제 폼·앱 주인 로그인·오류)의 공통 틀. 스크립트·바깥 글꼴·바깥 CSS 없이 인라인 스타일만 쓴다(CSP default-src 'none').
import { themeStyle } from "./theme.js";

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** 제목(= h1)과 본문으로 한 화면을 만든다. `body`는 이미 이스케이프된 HTML이다. `theme`(결제 경로, theme.ts)이 있으면 기본 스타일 뒤에 그 스타일을 둔다. */
export function page(title: string, body: string, theme?: unknown): string {
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:22rem;margin:4rem auto;padding:0 1rem}input,button{box-sizing:border-box;font:inherit;width:100%;margin-top:.5rem;padding:.5rem}</style>${theme === undefined ? "" : themeStyle(theme)}</head>
<body><h1>${escapeHtml(title)}</h1>${body}</body></html>`;
}

/** 오류 화면: 제목 한 줄, 무슨 일인지와 다음 할 일, 있으면 앱으로 돌아가는 링크. */
export function errorPage(title: string, message: string, back?: string, theme?: unknown): string {
  return page(title, `<p>${escapeHtml(message)}</p>${back === undefined ? "" : `<p><a href="${escapeHtml(back)}">앱으로 돌아가기</a></p>`}`, theme);
}
