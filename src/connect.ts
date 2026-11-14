/**
 * Server discovery for the generic Phoenix Books app (docs/configuration.md, "Connecting the app to a
 * server"). Both routes are unauthenticated, read only validated configuration (SERVER_NAME,
 * PUBLIC_ORIGIN) and never touch D1, R2 or the media origin, so they cost no storage operations:
 *
 *  - `GET /v1/server-info`: a fixed JSON identity the app checks before it saves a typed address.
 *  - `GET /connect`: a small static HTML page with the server's name, its address and an
 *    "Open in Phoenix Books" deep link (`phoenixbooks://connect?server=<host>`).
 *
 * The address shown and linked is the configured public origin in production (the same origin
 * download URLs use), and the request's own origin only in local/test where none is configured.
 */
import type { Deps } from './deps.ts';
import { json } from './http.ts';

export const SERVER_INFO_API_VERSION = 1;
const PUBLIC_CACHE = 'public, max-age=300';

/** The member API's public origin: PUBLIC_ORIGIN in production, else the request origin. */
export function publicOrigin(deps: Deps, request: Request): string {
  return deps.config.publicOrigin ?? new URL(request.url).origin;
}

/** The bare address a listener types into the app: host name, plus the port only if it is not the default. */
export function serverHost(origin: string): string {
  return new URL(origin).host;
}

export function serverInfo(deps: Deps): Response {
  return json({ service: 'phoenix-books', apiVersion: SERVER_INFO_API_VERSION, name: deps.config.serverName }, 200, { 'cache-control': PUBLIC_CACHE });
}

export function connectDeepLink(host: string): string {
  return `phoenixbooks://connect?server=${encodeURIComponent(host)}`;
}

/** HTML text and attribute escaping for the only dynamic values (server name, host, link). */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const CONNECT_CSS = [
  ':root{color-scheme:light dark;--bg:#f7f5f2;--fg:#1d1b19;--muted:#5d5852;--card:#fff;--line:#e2ddd6;--accent:#b4441c;--on-accent:#fff}',
  '@media (prefers-color-scheme:dark){:root{--bg:#141210;--fg:#f2eee9;--muted:#b3aca4;--card:#1f1c19;--line:#35302b;--accent:#e2774e;--on-accent:#1a0d06}}',
  '*{box-sizing:border-box}',
  'body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}',
  'main{max-width:30rem;margin:0 auto;padding:3rem 1rem}',
  '.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:1.5rem}',
  'p.kicker{margin:0 0 .25rem;color:var(--muted);font-size:.875rem;letter-spacing:.04em;text-transform:uppercase}',
  'h1{margin:0 0 1rem;font-size:1.5rem;line-height:1.25;overflow-wrap:anywhere}',
  'p.address{margin:0 0 1.5rem;color:var(--muted)}',
  'code{color:var(--fg);font:600 1rem ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}',
  'a.button{display:block;padding:.875rem 1rem;border-radius:10px;background:var(--accent);color:var(--on-accent);font-weight:600;text-align:center;text-decoration:none}',
  'a.button:focus-visible{outline:3px solid var(--fg);outline-offset:2px}',
  'ol{margin:1.5rem 0 0;padding-left:1.25rem}',
  'li+li{margin-top:.5rem}',
].join('');

/** No scripts, no external resources, no forms: only the one inline stylesheet, pinned by hash. */
let cspPromise: Promise<string> | null = null;
export function connectCsp(): Promise<string> {
  cspPromise ??= crypto.subtle.digest('SHA-256', new TextEncoder().encode(CONNECT_CSS)).then((digest) => {
    const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
    return [
      "default-src 'none'",
      `style-src 'sha256-${hash}'`,
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; ');
  });
  return cspPromise;
}

export function connectHtml(serverName: string, host: string): string {
  const name = escapeHtml(serverName);
  const address = escapeHtml(host);
  const link = escapeHtml(connectDeepLink(host));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<title>${name} · Phoenix Books</title>
<style>${CONNECT_CSS}</style>
</head>
<body>
<main>
<div class="card">
<p class="kicker">Phoenix Books</p>
<h1>${name}</h1>
<p class="address">Server address: <code>${address}</code></p>
<a class="button" href="${link}">Open in Phoenix Books</a>
<ol>
<li>Install the Phoenix Books app on this phone, if you have not already.</li>
<li>Open this page again on the phone and tap <strong>Open in Phoenix Books</strong>, or open the app and type the server address <code>${address}</code>.</li>
<li>Sign in with your email address. A first sign-in also needs the invitation code from your invitation email.</li>
</ol>
</div>
</main>
</body>
</html>
`;
}

export async function connectPage(deps: Deps, request: Request): Promise<Response> {
  const origin = publicOrigin(deps, request);
  const headers: Record<string, string> = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': PUBLIC_CACHE,
    'content-security-policy': await connectCsp(),
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
  };
  if (origin.startsWith('https:')) headers['strict-transport-security'] = 'max-age=31536000';
  const body = request.method === 'HEAD' ? null : connectHtml(deps.config.serverName, serverHost(origin));
  return new Response(body, { status: 200, headers });
}
