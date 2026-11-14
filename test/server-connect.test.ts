/**
 * Server discovery for the generic app: GET /v1/server-info, the /connect page, SERVER_NAME
 * validation, and the server address in the invitation email. Neither route may touch storage.
 */
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { handle } from '../src/app.ts';
import { DEFAULT_SERVER_NAME, loadConfig, type Env } from '../src/config.ts';
import { connectCsp, connectDeepLink } from '../src/connect.ts';
import type { Deps } from '../src/deps.ts';
import { EmailDeliveryError, type ConsoleEmail } from '../src/email.ts';
import { renderConsoleEmail } from '../src/emailTemplates.ts';
import worker from '../src/index.ts';
import { ADMIN_HOST, adminTest, as, signInAdmin } from './admin-helpers.ts';
import { body, makeDeps, uniqueEmail } from './helpers.ts';

const baseEnv = env as unknown as Env;
const HOSTILE = `Ann's <script>alert("x")</script> & <img src=x onerror=alert(1)> library`;

/** Deps whose D1, R2 and media reader throw on any use: the routes must not need them. */
function storageFreeDeps(overrides: Partial<Env> = {}): Deps {
  const deps = makeDeps(overrides);
  const forbidden = (what: string) => new Proxy({}, { get: () => { throw new Error(`${what} touched`); } });
  return { ...deps, db: forbidden('D1') as D1Database, store: forbidden('R2') as Deps['store'], media: forbidden('media') as Deps['media'] };
}

async function get(deps: Deps, path: string, host = 'localhost', method = 'GET'): Promise<Response> {
  return handle(deps, new Request(`http://${host}${path}`, { method, headers: { 'cf-connecting-ip': '2001:db8::77' } }));
}

async function fetchWorker(overrides: Partial<Env>, path: string): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`http://localhost${path}`), { ...baseEnv, ...overrides } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

describe('SERVER_NAME', () => {
  it('defaults to a neutral name and is trimmed', () => {
    const unset = loadConfig({ ...baseEnv, SERVER_NAME: undefined });
    expect(unset.ok && unset.config.serverName).toBe(DEFAULT_SERVER_NAME);
    expect(DEFAULT_SERVER_NAME).toBe('Phoenix Books server');
    const set = loadConfig({ ...baseEnv, SERVER_NAME: '  The Reading Room  ' });
    expect(set.ok && set.config.serverName).toBe('The Reading Room');
    const longest = loadConfig({ ...baseEnv, SERVER_NAME: 'é'.repeat(80) });
    expect(longest.ok).toBe(true);
  });

  it('refuses empty, over-long and control-character names like any other configuration problem', () => {
    for (const bad of ['', '   ', 'x'.repeat(81), 'Line\nbreak', 'Tab\there', 'Nul\u0000', 'Bidi‮override', 'Sep arator', 'Del\u007f']) {
      const loaded = loadConfig({ ...baseEnv, SERVER_NAME: bad });
      expect(loaded.ok, JSON.stringify(bad)).toBe(false);
      if (!loaded.ok) expect(loaded.problems.some((p) => p.startsWith('SERVER_NAME must be 1-80 characters'))).toBe(true);
    }
  });

  it('a bad SERVER_NAME makes the Worker refuse to serve (503), with nothing leaked', async () => {
    const response = await fetchWorker({ SERVER_NAME: 'bad\nname' }, '/v1/server-info');
    expect(response.status).toBe(503);
    expect(await response.text()).not.toMatch(/SERVER_NAME|bad/);
  });
});

describe('GET /v1/server-info', () => {
  it('returns the exact identity contract with public caching and no storage access', async () => {
    const response = await get(storageFreeDeps(), '/v1/server-info');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await response.text()).toBe(JSON.stringify({ service: 'phoenix-books', apiVersion: 1, name: DEFAULT_SERVER_NAME }));
  });

  it('carries the configured name verbatim as JSON data, through the real Worker entry', async () => {
    const response = await fetchWorker({ SERVER_NAME: HOSTILE }, '/v1/server-info');
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({ service: 'phoenix-books', apiVersion: 1, name: HOSTILE });
  });

  it('needs no session, refuses other methods and does not exist on the admin host', async () => {
    const deps = storageFreeDeps();
    expect((await get(deps, '/v1/server-info', 'localhost', 'POST')).status).toBe(405);
    expect((await get(deps, '/v1/server-info/')).status).toBe(404);
    const t = await adminTest();
    const a = await signInAdmin(t);
    for (const path of ['/v1/server-info', '/connect']) expect((await as(t, a, 'GET', path)).status, path).toBe(404);
  });
});

describe('GET /connect', () => {
  it('escapes a hostile SERVER_NAME and links the deep link for this host', async () => {
    const response = await get(storageFreeDeps({ SERVER_NAME: HOSTILE }), '/connect', 'localhost:8787');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const html = await response.text();
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('Ann&#39;s &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &lt;img src=x onerror=alert(1)&gt; library');
    expect(connectDeepLink('localhost:8787')).toBe('phoenixbooks://connect?server=localhost%3A8787');
    expect(html).toContain('href="phoenixbooks://connect?server=localhost%3A8787"');
    expect(html).toContain('Open in Phoenix Books');
    expect(html).toContain('<code>localhost:8787</code>');
    expect(html).toContain('Install the Phoenix Books app');
  });

  it('uses the configured public origin in production, whatever Host the request carried', async () => {
    const pepper = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const deps = storageFreeDeps({ ENVIRONMENT: 'production', AUTH_PEPPER: pepper, EMAIL_TRANSPORT: 'unconfigured', PUBLIC_ORIGIN: 'https://books.example.test' });
    const response = await get(deps, '/connect', 'evil.example.test');
    const html = await response.text();
    expect(html).toContain('href="phoenixbooks://connect?server=books.example.test"');
    expect(html).toContain('<code>books.example.test</code>');
    expect(html).not.toContain('evil.example.test');
    expect(response.headers.get('strict-transport-security')).toBe('max-age=31536000');
  });

  it('sends a strict CSP (no scripts; only its own inline stylesheet, by hash) and the usual security headers', async () => {
    const response = await get(storageFreeDeps(), '/connect');
    const csp = response.headers.get('content-security-policy')!;
    expect(csp).toBe(await connectCsp());
    expect(csp).toMatch(/^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/]{43}='; base-uri 'none'; form-action 'none'; frame-ancestors 'none'$/);
    const html = await response.text();
    const style = /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(style)));
    expect(csp).toContain(`'sha256-${btoa(String.fromCharCode(...digest))}'`);
    expect(html).not.toMatch(/<script|<link|<img|src=|https?:\/\//);
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    expect(response.headers.get('strict-transport-security')).toBeNull(); // plain-http local origin
  });

  it('answers HEAD without a body and refuses other methods', async () => {
    const deps = storageFreeDeps();
    const head = await get(deps, '/connect', 'localhost', 'HEAD');
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect((await get(deps, '/connect', 'localhost', 'POST')).status).toBe(405);
    expect((await get(deps, '/connect/x')).status).toBe(404);
  });
});

describe('invitation email names the server', () => {
  const TOKEN = `pbi_${'A'.repeat(43)}`;
  const now = Date.UTC(2026, 10, 13, 9, 30);
  const invitation = (server?: string): ConsoleEmail => ({ kind: 'invitation', to: 'new.listener@example.test', token: TOKEN, expiresAt: now + 86_400_000, idempotencyKey: 'pb-invite-inv_abc', server });

  it('adds the bare host and its https /connect link, keeping the code and first sign-in steps', () => {
    const text = renderConsoleEmail(invitation('books.example.test'), now).text;
    expect(text).toContain('Server address: books.example.test');
    expect(text).toContain('In the app, add the server books.example.test, then sign in with this email address and the invitation code.');
    expect(text).toContain('open https://books.example.test/connect and tap "Open in Phoenix Books".');
    expect(text).toContain(TOKEN);
    for (const step of ['Open the Phoenix Books app', 'Enter this email address', 'Paste the invitation code']) expect(text).toContain(step);
    // The link carries nothing secret: no code, token or address in any URL.
    for (const url of text.match(/https?:\/\/\S+/g) ?? []) expect(url).toBe('https://books.example.test/connect');
  });

  it('refuses a server value that is not a plain host name', () => {
    for (const bad of ['Books.Example.test', 'books.example.test/path', 'books.example.test\nBcc: x', 'https://books.example.test', 'localhost', '', 'a b.test']) {
      expect(() => renderConsoleEmail(invitation(bad), now), JSON.stringify(bad)).toThrow(EmailDeliveryError);
    }
    expect(renderConsoleEmail(invitation('books.example.test:8443'), now).text).toContain('https://books.example.test:8443/connect');
  });

  it('the admin console sends the member API host (PUBLIC_ORIGIN), never the admin host', async () => {
    const t = await adminTest();
    (t.deps.config as { publicOrigin: string | null }).publicOrigin = 'https://books.example.test';
    const a = await signInAdmin(t);
    const r = await as(t, a, 'POST', '/v1/admin/invitations', { body: { email: uniqueEmail('connect'), sendEmail: true } });
    expect(r.status).toBe(201);
    const message = t.consoleSent.filter((m) => m.kind === 'invitation').at(-1)!;
    expect(message).toMatchObject({ kind: 'invitation', server: 'books.example.test' });
    const text = renderConsoleEmail(message, t.deps.now()).text;
    expect(text).toContain('add the server books.example.test');
    expect(text).toContain('https://books.example.test/connect');
    expect(text).not.toContain(ADMIN_HOST);
  });
});
