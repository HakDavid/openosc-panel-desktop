import { extname } from 'node:path';
import type { Panel } from './bundle.ts';
import { translate, type Language } from './i18n.ts';
import { DESKTOP_TITLE } from './panel-branding.ts';

export const SCHEME = 'openosc';
export const PANEL_ORIGIN = `${SCHEME}://panel`;
export const PANEL_URL = `${PANEL_ORIGIN}/`;
export const DESKTOP_URL = `${SCHEME}://desktop/`;

const MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'], ['.png', 'image/png'], ['.svg', 'image/svg+xml'],
  ['.jpg', 'image/jpeg'], ['.webp', 'image/webp'], ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'], ['.woff2', 'font/woff2'], ['.json', 'application/json'],
  ['.webmanifest', 'application/manifest+json'], ['.txt', 'text/plain; charset=utf-8'],
]);

const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "connect-src 'self'; img-src 'self' data: blob:; font-src 'self'; base-uri 'none'; " +
  "frame-ancestors 'none'; form-action 'none'";

export function isPanelUrl(value: string): boolean {
  const url = URL.parse(value);
  return url?.protocol === `${SCHEME}:` && url.host === 'panel' && !url.username && !url.password;
}

export function servePanel(request: Request, panel: Panel | null): Response {
  if (request.method !== 'GET' || !isPanelUrl(request.url)) return new Response(null, { status: 404 });
  const path = new URL(request.url).pathname;
  const file = path === '/' ? 'index.html' : path.slice(1);
  const body = panel?.files.get(file);
  if (!body) return new Response(null, { status: 404 });
  return new Response(new Uint8Array(body), {
    headers: {
      'Content-Type': MIME_TYPES.get(extname(file)) ?? 'application/octet-stream',
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
}

export function statusPage(language: Language): Response {
  return new Response(`<!doctype html><html lang="${language}"><meta charset="utf-8">
<title>${DESKTOP_TITLE}</title>
<style>body{background:#0d1117;color:#e6edf3;font:16px system-ui;margin:3rem}h1{font-size:1.75rem}</style>
<h1>${DESKTOP_TITLE}</h1><p>${translate(language, 'loading')}</p></html>`,
  { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" } });
}
