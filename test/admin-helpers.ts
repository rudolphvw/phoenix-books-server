/**
 * Test helpers for the admin console: a real RSA Access signing key held only by the test, a
 * fake JWKS endpoint, a capturing console-email fake, and helpers that sign in as an admin
 * through the real routes. Nothing here reaches Cloudflare or any email provider.
 */
import { handle } from '../src/app.ts';
import { AccessKeyCache, type FetchLike } from '../src/admin/access.ts';
import { routeAdmin, type AdminRuntime } from '../src/admin/router.ts';
import { ADMIN_COOKIE, ADMIN_SESSION_TTL_MS, csrfTokenFor } from '../src/admin/session.ts';
import { newId, newOpaqueToken, sha256Hex } from '../src/crypto.ts';
import type { Env } from '../src/config.ts';
import type { ConsoleEmail } from '../src/email.ts';
import { makeDeps, uniqueEmail, type TestDeps } from './helpers.ts';

export const TEAM = 'phoenix-test.cloudflareaccess.com';
export const AUD = 'a1'.repeat(32);
export const ADMIN_ORIGIN = 'https://admin.phoenixbooks.test';
export const ADMIN_HOST = 'admin.phoenixbooks.test';
export const ADMIN_ENV: Partial<Env> = { ADMIN_ORIGIN, ADMIN_ACCESS_TEAM_DOMAIN: TEAM, ADMIN_ACCESS_AUD: AUD };

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const enc = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));

export type SigningKey = { kid: string; privateKey: CryptoKey; jwk: JsonWebKey & { kid: string } };

export async function newSigningKey(kid = newId('kid')): Promise<SigningKey> {
  const pair = (await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const pub = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  return { kid, privateKey: pair.privateKey, jwk: { kty: 'RSA', n: pub.n, e: pub.e, alg: 'RS256', use: 'sig', kid } };
}

export async function signJwt(key: SigningKey, claims: Record<string, unknown>, header: Record<string, unknown> = {}): Promise<string> {
  const h = enc({ alg: 'RS256', kid: key.kid, typ: 'JWT', ...header });
  const p = enc(claims);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, new TextEncoder().encode(`${h}.${p}`)));
  return `${h}.${p}.${b64url(sig)}`;
}

export function claimsFor(email: string, nowMs = Date.now(), extra: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(nowMs / 1000);
  return { aud: [AUD], email, exp: now + 3600, iat: now, nbf: now, iss: `https://${TEAM}`, type: 'app', identity_nonce: 'n', sub: 'user-1', country: 'ZA', ...extra };
}

export type FakeJwks = { fetch: FetchLike; calls: { url: string; init: RequestInit }[]; keys: SigningKey[]; respond?: (url: string) => Response | Promise<Response> };

export function fakeJwks(keys: SigningKey[]): FakeJwks {
  const state: FakeJwks = {
    calls: [],
    keys,
    fetch: async (url, init) => {
      state.calls.push({ url, init });
      if (state.respond) return state.respond(url);
      return new Response(JSON.stringify({ keys: state.keys.map((k) => k.jwk), public_cert: { kid: 'x', cert: 'ignored' }, public_certs: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
  return state;
}

export type AdminTest = {
  deps: TestDeps;
  runtime: AdminRuntime;
  jwks: FakeJwks;
  key: SigningKey;
  /** Messages the fake provider ACCEPTED and delivered (deduplicated by key inside the window). */
  consoleSent: ConsoleEmail[];
  /** Every provider call, accepted or not, in order. */
  providerCalls: ConsoleEmail[];
  failNext: (error: Error | null, times?: number) => void;
  /** Accept the next message(s) but throw `error` afterwards (a lost provider response). */
  acceptThenFail: (error: Error, times?: number) => void;
  /** Runs inside the next provider call (after acceptance), e.g. to simulate a concurrent re-claim. */
  duringNextSend: (work: () => Promise<void>) => void;
};

/**
 * A Resend-like fake: an Idempotency-Key seen within `dedupWindowMs` (deps clock) is accepted
 * again without delivering a second message. `dedupWindowMs: 0` models the Cloudflare binding.
 */
export async function adminTest(overrides: Partial<Env> = ADMIN_ENV, opts: { email?: 'available' | 'unconfigured'; dedupWindowMs?: number } = {}): Promise<AdminTest> {
  const deps = makeDeps(overrides);
  // Each test starts with a fresh console email budget (tests share one UTC day of local D1).
  await deps.db.prepare('DELETE FROM admin_email_quota').run();
  const key = await newSigningKey();
  const jwks = fakeJwks([key]);
  const consoleSent: ConsoleEmail[] = [];
  const providerCalls: ConsoleEmail[] = [];
  const seenKeys = new Map<string, number>();
  let failure: Error | null = null;
  let failures = 0;
  let lost: Error | null = null;
  let losses = 0;
  let during: (() => Promise<void>) | null = null;
  const window = opts.dedupWindowMs ?? 24 * 60 * 60_000;
  const signInSent = deps.sent;
  deps.email =
    opts.email === 'unconfigured'
      ? { kind: 'unconfigured', async sendSignInCode() { throw new Error('unconfigured'); } }
      : {
          kind: 'test-fake',
          async sendSignInCode(message) {
            signInSent.push(message);
          },
          async sendConsoleEmail(message) {
            providerCalls.push(message);
            if (failure && failures > 0) {
              failures -= 1;
              const e = failure;
              if (failures === 0) failure = null;
              throw e;
            }
            const seen = seenKeys.get(message.idempotencyKey);
            if (window > 0 && seen !== undefined && deps.now() - seen < window) {
              // Deduplicated by the provider: accepted, not delivered again.
            } else {
              seenKeys.set(message.idempotencyKey, deps.now());
              consoleSent.push(message);
            }
            if (during) {
              const work = during;
              during = null;
              await work();
            }
            if (lost && losses > 0) {
              losses -= 1;
              const e = lost;
              if (losses === 0) lost = null;
              throw e;
            }
          },
        };
  return {
    deps,
    runtime: { fetch: jwks.fetch, keys: new AccessKeyCache(), pacingMs: 0 },
    jwks,
    key,
    consoleSent,
    providerCalls,
    failNext: (error, times = 1) => {
      failure = error;
      failures = error ? times : 0;
    },
    acceptThenFail: (error, times = 1) => {
      lost = error;
      losses = times;
    },
    duringNextSend: (work) => {
      during = work;
    },
  };
}

export type Counter = { d1: number; fetches: number };

/**
 * A view of `t` whose D1 binding and outbound fetch count every call: each statement execution
 * (first/all/run/raw) and each batch() is one D1 query (as D1 counts them), and every Access
 * certs fetch or provider call is one subrequest.
 */
export function counting(t: AdminTest): { t: AdminTest; counter: Counter } {
  const counter: Counter = { d1: 0, fetches: 0 };
  const REAL = Symbol('real');
  const wrapStatement = (statement: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, prop) {
        if (prop === REAL) return target;
        if (prop === 'bind') return (...args: unknown[]) => wrapStatement(target.bind(...args));
        if (prop === 'first' || prop === 'all' || prop === 'run' || prop === 'raw') {
          return (...args: unknown[]) => {
            counter.d1 += 1;
            return (target[prop] as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  const db = new Proxy(t.deps.db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql: string) => wrapStatement(target.prepare(sql));
      if (prop === 'batch') {
        return (statements: D1PreparedStatement[]) => {
          counter.d1 += 1;
          return target.batch(statements.map((s) => ((s as unknown as Record<symbol, D1PreparedStatement>)[REAL] ?? s)));
        };
      }
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  const email = t.deps.email;
  const countedEmail = {
    kind: email.kind,
    sendSignInCode: (m: Parameters<typeof email.sendSignInCode>[0]) => email.sendSignInCode(m),
    sendConsoleEmail: (m: ConsoleEmail) => {
      counter.fetches += 1;
      return email.sendConsoleEmail!(m);
    },
  };
  return {
    counter,
    t: {
      ...t,
      deps: { ...t.deps, db, email: countedEmail },
      runtime: {
        ...t.runtime,
        fetch: (input, init) => {
          counter.fetches += 1;
          return t.runtime.fetch(input, init);
        },
      },
    },
  };
}

export type CallOpts = { body?: unknown; rawBody?: string; jwt?: string | null; email?: string; cookie?: string; csrf?: string; origin?: string | null; host?: string; contentType?: string | null; headers?: Record<string, string>; ip?: string };

let ipCounter = 0;

/** Calls the Worker router the way the entry does: admin dispatch first, then member routes. */
export async function adminCall(t: AdminTest, method: string, path: string, opts: CallOpts = {}): Promise<Response> {
  const host = opts.host ?? ADMIN_HOST;
  const scheme = host === ADMIN_HOST || !/^(localhost|127\.0\.0\.1)/.test(host) ? 'https' : 'http';
  const headers: Record<string, string> = { 'cf-connecting-ip': opts.ip ?? `2001:db8:a::${(++ipCounter).toString(16)}`, ...(opts.headers ?? {}) };
  let jwt = opts.jwt;
  if (jwt === undefined && opts.email) jwt = await signJwt(t.key, claimsFor(opts.email, t.deps.now()));
  if (jwt) headers['cf-access-jwt-assertion'] = jwt;
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.csrf) headers['x-phoenix-csrf'] = opts.csrf;
  const write = method !== 'GET' && method !== 'HEAD';
  if (write && opts.origin !== null) headers.origin = opts.origin ?? `${scheme}://${host}`;
  const hasBody = opts.body !== undefined || opts.rawBody !== undefined;
  if (hasBody && opts.contentType !== null) headers['content-type'] = opts.contentType ?? 'application/json';
  const request = new Request(`${scheme}://${host}${path}`, { method, headers, body: opts.rawBody ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)) });
  const response = (await routeAdmin(t.deps, request, t.runtime)) ?? (await handle(t.deps, request));
  await t.deps.flush();
  return response;
}

export async function createMember(db: D1Database, opts: { role?: 'admin' | 'listener'; email?: string; status?: 'active' | 'revoked'; emailPref?: boolean; id?: string } = {}): Promise<{ id: string; email: string }> {
  const id = opts.id ?? newId('mem');
  const email = opts.email ?? uniqueEmail(opts.role === 'admin' ? 'admin' : 'member');
  const now = Date.now();
  await db.batch([
    db
      .prepare("INSERT INTO members (id, email, display_name, role, status, created_via, created_at, updated_at, revoked_at) VALUES (?, ?, NULL, ?, ?, 'invitation', ?, ?, ?)")
      .bind(id, email, opts.role ?? 'listener', opts.status ?? 'active', now, now, opts.status === 'revoked' ? now : null),
    db.prepare('INSERT INTO notification_preferences (member_id, new_titles, new_titles_email, updated_at) VALUES (?, 1, ?, ?)').bind(id, opts.emailPref === false ? 0 : 1, now),
  ]);
  return { id, email };
}

export type AdminSession = { id: string; email: string; cookie: string; csrf: string };

export function cookieFrom(response: Response): string {
  const set = response.headers.get('set-cookie') ?? '';
  const match = new RegExp(`${ADMIN_COOKIE}=([^;]*)`).exec(set);
  if (!match) throw new Error(`no admin cookie in ${set}`);
  return `${ADMIN_COOKIE}=${match[1]}`;
}

/** Emailed-code sign-in through the real routes. Returns the cookie and CSRF token. */
export async function signInAdmin(t: AdminTest, member?: { id: string; email: string }): Promise<AdminSession> {
  const admin = member ?? (await createMember(t.deps.db, { role: 'admin' }));
  const before = t.consoleSent.length;
  const start = await adminCall(t, 'POST', '/v1/admin/auth/start', { email: admin.email, body: {} });
  if (start.status !== 202) throw new Error(`start ${start.status} ${await start.text()}`);
  const message = t.consoleSent.slice(before).find((m) => m.kind === 'admin_code' && m.to === admin.email);
  if (!message || message.kind !== 'admin_code') throw new Error('no admin code sent');
  const verify = await adminCall(t, 'POST', '/v1/admin/auth/verify', { email: admin.email, body: { code: message.code } });
  if (verify.status !== 200) throw new Error(`verify ${verify.status} ${await verify.text()}`);
  const cookie = cookieFrom(verify);
  const session = (await (await adminCall(t, 'GET', '/v1/admin/session', { email: admin.email, cookie })).json()) as { csrfToken: string };
  return { id: admin.id, email: admin.email, cookie, csrf: session.csrfToken };
}

/** An authenticated console call as `s` (valid Access JWT for the same email, cookie, CSRF). */
export function as(t: AdminTest, s: AdminSession, method: string, path: string, opts: CallOpts = {}): Promise<Response> {
  return adminCall(t, method, path, { email: s.email, cookie: s.cookie, csrf: s.csrf, ...(method !== 'GET' && method !== 'HEAD' && opts.body === undefined && opts.rawBody === undefined ? { body: {} } : {}), ...opts });
}

/** Temporarily leaves `keep` as the only active admins (restores the others afterwards). */
export async function onlyAdmins<T>(db: D1Database, keep: string[], work: () => Promise<T>): Promise<T> {
  const others = (await db.prepare("SELECT id FROM members WHERE role = 'admin' AND status = 'active'").all<{ id: string }>()).results.map((r) => r.id).filter((id) => !keep.includes(id));
  for (const id of others) await db.prepare("UPDATE members SET status = 'revoked' WHERE id = ?").bind(id).run();
  try {
    return await work();
  } finally {
    for (const id of others) await db.prepare("UPDATE members SET status = 'active' WHERE id = ?").bind(id).run();
  }
}

/**
 * A console session inserted directly (for deployments where the emailed-code path cannot run,
 * e.g. EMAIL_TRANSPORT=unconfigured). Same shape the real verify step writes.
 */
export async function directSession(t: AdminTest, member: { id: string; email: string }): Promise<AdminSession> {
  const token = newOpaqueToken('pba_');
  const tokenHash = await sha256Hex(token);
  const sessionId = newId('ases');
  const now = t.deps.now();
  await t.deps.db
    .prepare('INSERT INTO admin_sessions (id, token_hash, member_id, email, challenge_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(sessionId, tokenHash, member.id, member.email, newId('achl'), now, now + ADMIN_SESSION_TTL_MS, now)
    .run();
  return { id: member.id, email: member.email, cookie: `${ADMIN_COOKIE}=${token}`, csrf: await csrfTokenFor(t.deps, { sessionId, tokenHash }) };
}
