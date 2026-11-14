/**
 * Admin console factor 1 (Cloudflare Access JWT), configuration and host separation.
 * The JWKS endpoint is a fake; tokens are signed with RSA keys generated inside the test.
 */
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { AccessDenied, AccessKeyCache, certsUrl, FAILURE_BACKOFF_MS, verifyAccessJwt } from '../src/admin/access.ts';
import { loadConfig, type Env } from '../src/config.ts';
import worker from '../src/index.ts';
import { ADMIN_ENV, ADMIN_HOST, ADMIN_ORIGIN, AUD, adminCall, adminTest, claimsFor, fakeJwks, newSigningKey, signJwt, TEAM } from './admin-helpers.ts';

const baseEnv = env as unknown as Env;
const strongPepper = (() => {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
})();
const prod = { ...baseEnv, ENVIRONMENT: 'production', AUTH_PEPPER: strongPepper, EMAIL_TRANSPORT: 'unconfigured', PUBLIC_ORIGIN: 'https://phoenixbooks.example.test' } as Env;

function b64url(text: string): string {
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

describe('admin configuration (fail closed, opt-in)', () => {
  it('has no admin surface when every ADMIN_* variable is unset', () => {
    const loaded = loadConfig(baseEnv);
    expect(loaded.ok && loaded.config.admin).toBe(null);
  });

  it('accepts a complete Access configuration, in production too', () => {
    const local = loadConfig({ ...baseEnv, ...ADMIN_ENV });
    expect(local.ok && local.config.admin).toEqual({ origin: ADMIN_ORIGIN, access: { teamDomain: TEAM, aud: AUD } });
    const production = loadConfig({ ...prod, ADMIN_ORIGIN: 'https://phoenixbooks-admin.example.test', ADMIN_ACCESS_TEAM_DOMAIN: TEAM, ADMIN_ACCESS_AUD: AUD });
    expect(production.ok).toBe(true);
  });

  it('refuses partial or malformed admin configuration', () => {
    for (const bad of [
      { ADMIN_ORIGIN },
      { ADMIN_ACCESS_TEAM_DOMAIN: TEAM, ADMIN_ACCESS_AUD: AUD },
      { ADMIN_ORIGIN, ADMIN_ACCESS_TEAM_DOMAIN: TEAM },
      { ADMIN_ORIGIN, ADMIN_ACCESS_AUD: AUD },
      { ...ADMIN_ENV, ADMIN_ORIGIN: `${ADMIN_ORIGIN}/` },
      { ...ADMIN_ENV, ADMIN_ORIGIN: `${ADMIN_ORIGIN}/admin` },
      { ...ADMIN_ENV, ADMIN_ORIGIN: 'http://admin.phoenixbooks.test' },
      { ...ADMIN_ENV, ADMIN_ORIGIN: 'https://user@admin.phoenixbooks.test' },
      { ...ADMIN_ENV, ADMIN_ACCESS_TEAM_DOMAIN: `https://${TEAM}` },
      { ...ADMIN_ENV, ADMIN_ACCESS_TEAM_DOMAIN: 'evil.example.com' },
      { ...ADMIN_ENV, ADMIN_ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com.evil.test' },
      { ...ADMIN_ENV, ADMIN_ACCESS_AUD: 'short' },
      { ...ADMIN_ENV, ADMIN_ACCESS_AUD: AUD.toUpperCase() },
      { ...ADMIN_ENV, ADMIN_ACCESS: 'off' },
      { ...ADMIN_ENV, ADMIN_ACCESS: 'none' },
      { ADMIN_ORIGIN, ADMIN_ACCESS: 'none' },
    ] as Partial<Env>[]) {
      expect(loadConfig({ ...baseEnv, ...bad }).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it('allows the Access opt-out only for a loopback origin outside production', () => {
    expect(loadConfig({ ...baseEnv, ADMIN_ORIGIN: 'http://127.0.0.1:8787', ADMIN_ACCESS: 'none' }).ok).toBe(true);
    expect(loadConfig({ ...baseEnv, ADMIN_ORIGIN: 'http://localhost:8788', ADMIN_ACCESS: 'none' }).ok).toBe(true);
    expect(loadConfig({ ...prod, ADMIN_ORIGIN: 'http://127.0.0.1:8787', ADMIN_ACCESS: 'none' }).ok).toBe(false);
    expect(loadConfig({ ...prod, ADMIN_ORIGIN: 'https://localhost', ADMIN_ACCESS: 'none' }).ok).toBe(false);
    expect(loadConfig({ ...prod, ADMIN_ORIGIN: 'https://phoenixbooks-admin.example.test', ADMIN_ACCESS: 'none' }).ok).toBe(false);
  });

  it('refuses an admin origin on the member API hostname in production', () => {
    expect(loadConfig({ ...prod, ADMIN_ORIGIN: 'https://phoenixbooks.example.test', ADMIN_ACCESS_TEAM_DOMAIN: TEAM, ADMIN_ACCESS_AUD: AUD }).ok).toBe(false);
  });

  it('serves the existing fail-closed 503 on every host when admin configuration is broken', async () => {
    for (const host of ['localhost', ADMIN_HOST]) {
      for (const path of ['/v1/health', '/v1/admin/session', '/']) {
        const ctx = createExecutionContext();
        const response = await worker.fetch(new Request(`https://${host}${path}`), { ...baseEnv, ADMIN_ORIGIN } as Env, ctx);
        await waitOnExecutionContext(ctx);
        expect(response.status).toBe(503);
        expect(await response.text()).not.toMatch(/ADMIN|ACCESS/);
      }
    }
  });
});

describe('host separation', () => {
  it('404s every admin path on every host when the console is not configured', async () => {
    const t = await adminTest({});
    for (const host of ['localhost', ADMIN_HOST]) {
      for (const path of ['/v1/admin/session', '/v1/admin/overview', '/v1/admin']) {
        const response = await adminCall(t, 'GET', path, { host, email: 'x@example.test' });
        expect(response.status, `${host}${path}`).toBe(404);
      }
      expect((await adminCall(t, 'GET', '/', { host })).status).toBe(404);
    }
    expect(t.jwks.calls).toHaveLength(0);
  });

  it('404s admin paths on the member API host and member routes on the admin host', async () => {
    const t = await adminTest();
    const jwt = await signJwt(t.key, claimsFor('someone@example.test'));
    for (const path of ['/v1/admin/session', '/v1/admin/overview']) {
      expect((await adminCall(t, 'GET', path, { host: 'localhost', jwt })).status).toBe(404);
      expect((await adminCall(t, 'GET', path, { host: 'phoenixbooks.example.test', jwt })).status).toBe(404);
    }
    // The member API keeps working on its own host.
    expect((await adminCall(t, 'GET', '/v1/health', { host: 'localhost' })).status).toBe(200);
    // The admin host serves only the console and the admin API.
    for (const path of ['/v1/health', '/v1/books', '/v1/me', '/v1/auth/email/start', '/admin', '/index.html']) {
      expect((await adminCall(t, 'GET', path, { jwt })).status, path).toBe(404);
    }
    expect((await adminCall(t, 'POST', '/v1/auth/email/start', { jwt, body: { email: 'a@example.test' } })).status).toBe(404);
    // Same host name on another scheme or port is not the admin origin.
    const other = await adminTest();
    const response = await routeAdminVia(other, `http://${ADMIN_HOST}/v1/admin/session`, jwt);
    expect(response?.status).toBe(404);
  });

  it('serves the console only behind a verified Access token', async () => {
    const t = await adminTest();
    const denied = await adminCall(t, 'GET', '/');
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toMatch(/script/);
    const page = await adminCall(t, 'GET', '/', { email: 'owner@example.test' });
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
    for (const path of ['/assets/console.js', '/assets/console.css', '/assets/icon.svg']) {
      expect((await adminCall(t, 'GET', path)).status).toBe(403);
      expect((await adminCall(t, 'GET', path, { email: 'owner@example.test' })).status).toBe(200);
    }
    expect((await adminCall(t, 'GET', '/assets/other.js', { email: 'owner@example.test' })).status).toBe(404);
    expect((await adminCall(t, 'POST', '/', { email: 'owner@example.test', body: {} })).status).toBe(405);
  });
});

async function routeAdminVia(t: Awaited<ReturnType<typeof adminTest>>, url: string, jwt: string) {
  const { routeAdmin } = await import('../src/admin/router.ts');
  return routeAdmin(t.deps, new Request(url, { headers: { 'cf-access-jwt-assertion': jwt } }), t.runtime);
}

describe('Cloudflare Access JWT verification', () => {
  const settings = { teamDomain: TEAM, aud: AUD };

  async function setup() {
    const key = await newSigningKey('kid-1');
    const jwks = fakeJwks([key]);
    const cache = new AccessKeyCache();
    const now = Date.now();
    const verify = (token: string | null, nowMs = now) => verifyAccessJwt(token, settings, { fetch: jwks.fetch, cache, nowMs });
    return { key, jwks, cache, now, verify };
  }

  async function reason(promise: Promise<unknown>): Promise<string> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(AccessDenied);
      return (error as AccessDenied).reason;
    }
    throw new Error('expected AccessDenied');
  }

  it('accepts a valid application token and fetches keys from the fixed certs URL without redirects', async () => {
    const { key, jwks, verify, now } = await setup();
    const identity = await verify(await signJwt(key, claimsFor('Owner@Example.test', now)));
    expect(identity.email).toBe('owner@example.test');
    expect(jwks.calls).toHaveLength(1);
    expect(jwks.calls[0]!.url).toBe(`https://${TEAM}/cdn-cgi/access/certs`);
    expect(certsUrl(TEAM)).toBe(jwks.calls[0]!.url);
    expect(jwks.calls[0]!.init.redirect).toBe('manual');
    // Cached: a second token does not refetch.
    await verify(await signJwt(key, claimsFor('owner@example.test', now)));
    expect(jwks.calls).toHaveLength(1);
  });

  it('accepts aud as a string and a token without the optional nbf', async () => {
    const { key, verify, now } = await setup();
    const claims = claimsFor('owner@example.test', now, { aud: AUD });
    delete claims.nbf;
    expect((await verify(await signJwt(key, claims))).email).toBe('owner@example.test');
  });

  it('refuses missing, malformed, oversized and tampered tokens', async () => {
    const { key, verify, now } = await setup();
    expect(await reason(verify(null))).toBe('missing_token');
    expect(await reason(verify('abc'))).toBe('malformed');
    expect(await reason(verify('a.b.c'))).toBe('malformed');
    expect(await reason(verify('x'.repeat(9000)))).toBe('token_too_large');
    const good = await signJwt(key, claimsFor('owner@example.test', now));
    const [h, , s] = good.split('.');
    const forged = `${h}.${b64url(JSON.stringify(claimsFor('attacker@example.test', now)))}.${s}`;
    expect(await reason(verify(forged))).toBe('bad_signature');
  });

  it('refuses expired, not-yet-valid, wrong audience, wrong issuer and org tokens', async () => {
    const { key, verify, now } = await setup();
    const sec = Math.floor(now / 1000);
    expect(await reason(verify(await signJwt(key, claimsFor('o@example.test', now, { exp: sec - 1 }))))).toBe('expired');
    expect(await reason(verify(await signJwt(key, claimsFor('o@example.test', now, { exp: undefined }))))).toBe('expired');
    expect(await reason(verify(await signJwt(key, claimsFor('o@example.test', now, { nbf: sec + 120 }))))).toBe('not_yet_valid');
    expect(await reason(verify(await signJwt(key, claimsFor('o@example.test', now, { iat: sec + 120 }))))).toBe('not_yet_valid');
    expect(await reason(verify(await signJwt(key, claimsFor('o@example.test', now, { aud: ['b2'.repeat(32)] }))))).toBe('wrong_audience');
    expect(await reason(verify(await signJwt(key, claimsFor('o@example.test', now, { aud: [] }))))).toBe('wrong_audience');
    expect(await reason(verify(await signJwt(key, claimsFor('o@example.test', now, { iss: `https://other.cloudflareaccess.com` }))))).toBe('wrong_issuer');
    expect(await reason(verify(await signJwt(key, claimsFor('o@example.test', now, { iss: TEAM }))))).toBe('wrong_issuer');
    expect(await reason(verify(await signJwt(key, claimsFor('o@example.test', now, { iss: `https://${TEAM}/` }))))).toBe('wrong_issuer');
    expect(await reason(verify(await signJwt(key, claimsFor('o@example.test', now, { type: 'org' }))))).toBe('wrong_token_type');
    // Small clock skew is tolerated.
    expect((await verify(await signJwt(key, claimsFor('o@example.test', now, { nbf: sec + 10 })))).email).toBe('o@example.test');
  });

  it('refuses service-token JWTs and tokens without a usable email', async () => {
    const { key, verify, now } = await setup();
    const sec = Math.floor(now / 1000);
    const service = { type: 'app', aud: [AUD], exp: sec + 60, iat: sec, iss: `https://${TEAM}`, common_name: 'abc.access', sub: '' };
    expect(await reason(verify(await signJwt(key, service)))).toBe('no_email');
    expect(await reason(verify(await signJwt(key, claimsFor('not an email', now))))).toBe('no_email');
  });

  it('refuses alg none, HS256 signed with the public key (algorithm confusion) and other algorithms', async () => {
    const { key, verify, now } = await setup();
    const payload = b64url(JSON.stringify(claimsFor('o@example.test', now)));
    const none = `${b64url(JSON.stringify({ alg: 'none', kid: key.kid }))}.${payload}.`;
    expect(await reason(verify(none))).toBe('malformed');
    expect(await reason(verify(`${b64url(JSON.stringify({ alg: 'none', kid: key.kid }))}.${payload}.AAAA`))).toBe('alg_not_allowed');
    const hsHeader = b64url(JSON.stringify({ alg: 'HS256', kid: key.kid, typ: 'JWT' }));
    const hmacKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(JSON.stringify(key.jwk)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(`${hsHeader}.${payload}`)));
    const hs = `${hsHeader}.${payload}.${b64url(String.fromCharCode(...mac))}`;
    expect(await reason(verify(hs))).toBe('alg_not_allowed');
    for (const alg of ['RS384', 'PS256', 'ES256', 'rs256']) {
      expect(await reason(verify(await signJwt(key, claimsFor('o@example.test', now), { alg })))).toBe('alg_not_allowed');
    }
    expect(await reason(verify(await signJwt(key, claimsFor('o@example.test', now), { crit: ['exp'] })))).toBe('crit_not_supported');
  });

  it('refuses a token signed by a key that is not in the team JWKS, even with a known kid', async () => {
    const { verify, now, key } = await setup();
    const attacker = await newSigningKey(key.kid);
    expect(await reason(verify(await signJwt(attacker, claimsFor('o@example.test', now))))).toBe('bad_signature');
  });

  it('handles key rotation: an unknown kid refetches once, and not again within 30 s', async () => {
    const { verify, now, jwks, key } = await setup();
    await verify(await signJwt(key, claimsFor('o@example.test', now)));
    const rotated = await newSigningKey('kid-2');
    const stranger = await newSigningKey('kid-3');
    // Within 30 s of the last fetch an unknown kid is refused without hammering the endpoint.
    expect(await reason(verify(await signJwt(stranger, claimsFor('o@example.test', now)), now + 1000))).toBe('unknown_kid');
    expect(jwks.calls).toHaveLength(1);
    expect(await reason(verify(await signJwt(stranger, claimsFor('o@example.test', now)), now + 31_000))).toBe('unknown_kid');
    expect(jwks.calls).toHaveLength(2);
    expect(await reason(verify(await signJwt(stranger, claimsFor('o@example.test', now)), now + 32_000))).toBe('unknown_kid');
    expect(jwks.calls).toHaveLength(2);
    jwks.keys = [rotated, key];
    expect((await verify(await signJwt(rotated, claimsFor('o@example.test', now)), now + 70_000)).email).toBe('o@example.test');
    expect(jwks.calls).toHaveLength(3);
    // The previous key keeps working after rotation (Access keeps it valid for 7 days).
    expect((await verify(await signJwt(key, claimsFor('o@example.test', now)), now + 71_000)).email).toBe('o@example.test');
  });

  it('fails closed when the certs endpoint redirects, errors, is oversized or has no usable keys', async () => {
    const cases: [() => Response, string][] = [
      [() => new Response(null, { status: 302, headers: { location: 'https://evil.example.test/certs' } }), 'jwks_redirect_refused'],
      [() => new Response('nope', { status: 500 }), 'jwks_status'],
      [() => new Response('x'.repeat(70 * 1024), { status: 200 }), 'jwks_too_large'],
      [() => new Response('not json', { status: 200 }), 'jwks_invalid'],
      [() => new Response(JSON.stringify({ keys: [{ kid: 'k', kty: 'EC', crv: 'P-256' }] }), { status: 200 }), 'jwks_empty'],
    ];
    for (const [respond, expected] of cases) {
      const { key, jwks, verify, now } = await setup();
      jwks.respond = respond;
      expect(await reason(verify(await signJwt(key, claimsFor('o@example.test', now))))).toBe(expected);
    }
    const { key, jwks, verify, now } = await setup();
    jwks.respond = () => {
      throw new Error('offline');
    };
    expect(await reason(verify(await signJwt(key, claimsFor('o@example.test', now))))).toBe('jwks_unreachable');
  });

  it('returns 403 access_denied (no detail) through the router and never leaks the reason', async () => {
    const t = await adminTest();
    const expired = await signJwt(t.key, claimsFor('o@example.test', t.deps.now(), { exp: 1 }));
    for (const jwt of [null, 'garbage', expired]) {
      const response = await adminCall(t, 'GET', '/v1/admin/session', { jwt });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'access_denied' });
    }
    expect(t.deps.logs.some((l) => l.includes('admin_access_denied') && l.includes('expired'))).toBe(true);
  });
});

describe('review fixes: JWKS failure handling (findings 3 and 4)', () => {
  const settings = { teamDomain: TEAM, aud: AUD };
  const HOUR = 60 * 60_000;

  async function reasonOf(promise: Promise<unknown>): Promise<string> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(AccessDenied);
      return (error as AccessDenied).reason;
    }
    throw new Error('expected AccessDenied');
  }

  it('never accepts expired cached keys when the refresh fails, and backs off during the outage', async () => {
    const key = await newSigningKey('kid-1');
    const jwks = fakeJwks([key]);
    const cache = new AccessKeyCache();
    const t0 = Date.now();
    const verify = (nowMs: number) => signJwt(key, claimsFor('o@example.test', nowMs)).then((token) => verifyAccessJwt(token, settings, { fetch: jwks.fetch, cache, nowMs }));
    expect((await verify(t0)).email).toBe('o@example.test');
    jwks.respond = () => new Response('down', { status: 503 });
    // Past the one-hour TTL the old keys are not used, even though the token is otherwise valid.
    const expired = t0 + HOUR + 1000;
    expect(await reasonOf(verify(expired))).toBe('jwks_status');
    expect(jwks.calls).toHaveLength(2);
    // During the outage requests are refused without hammering the certs endpoint.
    for (let i = 1; i <= 5; i++) expect(await reasonOf(verify(expired + i * 100))).toBe('jwks_unavailable');
    expect(jwks.calls).toHaveLength(2);
    // After the backoff one new attempt is made; once the endpoint is back, access resumes.
    expect(await reasonOf(verify(expired + FAILURE_BACKOFF_MS + 1))).toBe('jwks_status');
    expect(jwks.calls).toHaveLength(3);
    jwks.respond = undefined;
    expect((await verify(expired + 2 * FAILURE_BACKOFF_MS + 2)).email).toBe('o@example.test');
    expect(jwks.calls).toHaveLength(4);
  });

  it('backs off on a failing initial fetch too (no stampede before the cache was ever filled)', async () => {
    const key = await newSigningKey('kid-1');
    const jwks = fakeJwks([key]);
    jwks.respond = () => new Response('down', { status: 500 });
    const cache = new AccessKeyCache();
    const now = Date.now();
    const token = await signJwt(key, claimsFor('o@example.test', now));
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => reasonOf(verifyAccessJwt(token, settings, { fetch: jwks.fetch, cache, nowMs: now + i }))));
    expect(jwks.calls.length).toBeLessThanOrEqual(1);
    expect(results.every((r) => r === 'jwks_status' || r === 'jwks_unavailable')).toBe(true);
  });

  it('one deadline covers headers, body and import: a stalled body times out and releases the shared refresh', async () => {
    const key = await newSigningKey('kid-1');
    const jwks = fakeJwks([key]);
    let cancelled = false;
    jwks.respond = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"keys": ['));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 200 },
      );
    const cache = new AccessKeyCache({ timeoutMs: 50 });
    const now = Date.now();
    const token = await signJwt(key, claimsFor('o@example.test', now));
    const started = Date.now();
    const [a, b] = await Promise.all([
      reasonOf(verifyAccessJwt(token, settings, { fetch: jwks.fetch, cache, nowMs: now })),
      reasonOf(verifyAccessJwt(token, settings, { fetch: jwks.fetch, cache, nowMs: now })),
    ]);
    expect([a, b]).toEqual(['jwks_timeout', 'jwks_timeout']);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(cancelled).toBe(true);
    expect(jwks.calls).toHaveLength(1);
    // The in-flight entry was cleared: after the backoff a healthy endpoint works again.
    jwks.respond = undefined;
    expect((await verifyAccessJwt(token, settings, { fetch: jwks.fetch, cache, nowMs: now + FAILURE_BACKOFF_MS + 1 })).email).toBe('o@example.test');
  });

  it('a fetch implementation that ignores the abort signal still cannot hang verification', async () => {
    const key = await newSigningKey('kid-1');
    const jwks = fakeJwks([key]);
    jwks.respond = () => new Promise<Response>(() => undefined);
    const cache = new AccessKeyCache({ timeoutMs: 50 });
    const now = Date.now();
    expect(await reasonOf(verifyAccessJwt(await signJwt(key, claimsFor('o@example.test', now)), settings, { fetch: jwks.fetch, cache, nowMs: now }))).toBe('jwks_timeout');
  });

  it('the router answers 503 access_unavailable (not 403, never 200) while keys cannot be checked', async () => {
    const t = await adminTest();
    t.jwks.respond = () => new Response('down', { status: 503 });
    const r = await adminCall(t, 'GET', '/v1/admin/session', { email: 'o@example.test' });
    expect([r.status, await r.json()]).toEqual([503, { error: 'access_unavailable' }]);
    const page = await adminCall(t, 'GET', '/', { email: 'o@example.test' });
    expect(page.status).toBe(503);
  });
});

describe('review fixes: admin host aliases (finding 6)', () => {
  it('admin host name spelt differently (trailing dot, port, scheme) never reaches the member API or the console', async () => {
    const t = await adminTest();
    const { routeAdmin } = await import('../src/admin/router.ts');
    const jwt = await signJwt(t.key, claimsFor('o@example.test'));
    for (const origin of [`https://${ADMIN_HOST}.`, `https://${ADMIN_HOST}:8443`, `http://${ADMIN_HOST}`, `https://ADMIN.${ADMIN_HOST.slice('admin.'.length)}.`]) {
      for (const path of ['/v1/health', '/v1/books', '/', '/v1/admin/session']) {
        const response = await routeAdmin(t.deps, new Request(`${origin}${path}`, { headers: { 'cf-access-jwt-assertion': jwt } }), t.runtime);
        expect(response, `${origin}${path}`).not.toBeNull();
        expect(response!.status, `${origin}${path}`).toBe(404);
        expect(response!.headers.get('content-security-policy')).toContain("default-src 'none'");
      }
    }
    // Upper case alone is the same origin once parsed, so it is the console itself.
    const upper = await routeAdmin(t.deps, new Request(`https://${ADMIN_HOST.toUpperCase()}/v1/admin/session`, { headers: { 'cf-access-jwt-assertion': jwt } }), t.runtime);
    expect(upper!.status).toBe(200);
  });

  it('member host aliases never reach admin routes', async () => {
    const t = await adminTest();
    const jwt = await signJwt(t.key, claimsFor('o@example.test'));
    for (const host of ['localhost', 'phoenixbooks.example.test.', 'phoenixbooks.example.test:8443', 'LOCALHOST']) {
      expect((await adminCall(t, 'GET', '/v1/admin/session', { host, jwt })).status, host).toBe(404);
    }
  });

  it('configuration compares host names canonically and refuses a trailing-dot admin origin', () => {
    const base = { ...prod, ADMIN_ACCESS_TEAM_DOMAIN: TEAM, ADMIN_ACCESS_AUD: AUD };
    expect(loadConfig({ ...base, ADMIN_ORIGIN: 'https://phoenixbooks.example.test.' }).ok).toBe(false);
    expect(loadConfig({ ...base, ADMIN_ORIGIN: 'https://admin.example.test.' }).ok).toBe(false);
    expect(loadConfig({ ...base, PUBLIC_ORIGIN: 'https://admin.example.test', ADMIN_ORIGIN: 'https://admin.example.test:8443' }).ok).toBe(false);
    expect(loadConfig({ ...base, ADMIN_ORIGIN: 'https://admin.example.test' }).ok).toBe(true);
  });
});
