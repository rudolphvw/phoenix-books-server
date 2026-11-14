/**
 * Factor 1 of the admin console: the Cloudflare Access application token.
 *
 * Every request to the admin hostname must carry `Cf-Access-Jwt-Assertion`, which Access adds
 * after its own policy check. The Worker does NOT trust the header's presence: it verifies the
 * token itself (Cloudflare: "Validation of the header alone is not sufficient"), following
 * https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
 * (checked 13 November 2026):
 *
 *  - RS256 only (the `alg` in the header must be exactly RS256; `none`, HS256 and every other
 *    algorithm are refused before any key is touched, so there is no algorithm confusion);
 *  - the signing key is selected by `kid` from the team's JWKS at the FIXED URL
 *    https://<team>.cloudflareaccess.com/cdn-cgi/access/certs (host from validated config only;
 *    redirects refused; bounded time and size). The `keys` array is used, never `public_cert`;
 *  - `iss` must equal https://<team>.cloudflareaccess.com, `aud` (string or array) must contain
 *    the configured AUD tag, `exp` must be in the future and `nbf`/`iat` not in the future
 *    (30 s leeway for clock skew), `type` must be `app` when present (a global `org` token is
 *    refused), and a verified `email` claim must be present (service tokens carry none and are
 *    therefore refused: the console is for a person).
 *
 * Keys are cached per isolate for at most an hour and NEVER used after that: when the cache has
 * expired (or was never filled) and the certs endpoint cannot be reached, every request is
 * refused (`jwks_unavailable`, a 503 at the router), because a key Access has withdrawn must
 * not keep verifying tokens during an outage. Failed fetches back off for FAILURE_BACKOFF_MS
 * (initial, expired and unknown-kid fetches alike), so an outage is not a stampede on the
 * certs endpoint and access returns within seconds of it ending. Access rotates keys every
 * 6 weeks and keeps the previous key valid for 7 days, so an unknown `kid` on a fresh cache
 * triggers one refetch at most every 30 s. One deadline (JWKS_TIMEOUT_MS) covers the whole
 * fetch: headers, body and key import; on expiry the body reader is cancelled and the shared
 * in-flight refresh is released. Web Crypto only; no dependency.
 */
import { base64urlDecode } from '../crypto.ts';
import { normalizeEmail } from '../email.ts';

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export const ACCESS_HEADER = 'cf-access-jwt-assertion';
const MAX_TOKEN_CHARS = 8192;
const MAX_JWKS_BYTES = 64 * 1024;
const JWKS_TIMEOUT_MS = 5_000;
const JWKS_TTL_MS = 60 * 60_000;
const JWKS_REFETCH_MIN_MS = 30_000;
export const FAILURE_BACKOFF_MS = 5_000;
const LEEWAY_SEC = 30;
const KID = /^[A-Za-z0-9_.:-]{1,128}$/;

export type AccessSettings = { teamDomain: string; aud: string };
export type AccessIdentity = { email: string; sub: string | null };

export class AccessDenied extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`access_denied:${reason}`);
    this.reason = reason;
  }
}

type CacheEntry = { keys: Map<string, CryptoKey>; fetchedAt: number };
type TeamState = { entry: CacheEntry | null; lastAttempt: number; lastFailure: number };

/** Per-isolate JWKS cache. One instance per runtime (tests create their own). */
export class AccessKeyCache {
  private readonly teams = new Map<string, TeamState>();
  private readonly inflight = new Map<string, Promise<CacheEntry>>();
  private readonly timeoutMs: number;

  constructor(opts: { timeoutMs?: number } = {}) {
    this.timeoutMs = opts.timeoutMs ?? JWKS_TIMEOUT_MS;
  }

  async key(teamDomain: string, kid: string, fetchImpl: FetchLike, now: number): Promise<CryptoKey | null> {
    let state = this.teams.get(teamDomain);
    if (!state) {
      state = { entry: null, lastAttempt: -Infinity, lastFailure: -Infinity };
      this.teams.set(teamDomain, state);
    }
    const fresh = state.entry !== null && now - state.entry.fetchedAt <= JWKS_TTL_MS;
    if (fresh && state.entry!.keys.has(kid)) return state.entry!.keys.get(kid)!;
    const backingOff = now - state.lastFailure < FAILURE_BACKOFF_MS;
    if (fresh) {
      // Unknown kid on a fresh cache: possibly a rotation. Refetch at most every 30 s.
      if (backingOff || now - state.lastAttempt < JWKS_REFETCH_MIN_MS) return null;
    } else if (backingOff) {
      // Expired or empty cache during an outage: refuse without hammering the endpoint.
      throw new AccessDenied('jwks_unavailable');
    }
    state.lastAttempt = now;
    try {
      state.entry = await this.refresh(teamDomain, fetchImpl, now);
    } catch (error) {
      state.lastFailure = now;
      if (fresh) return null;
      // Never fall back to expired keys.
      state.entry = null;
      throw error instanceof AccessDenied ? error : new AccessDenied('jwks_unavailable');
    }
    return state.entry.keys.get(kid) ?? null;
  }

  private refresh(teamDomain: string, fetchImpl: FetchLike, now: number): Promise<CacheEntry> {
    const pending = this.inflight.get(teamDomain);
    if (pending) return pending;
    const work = fetchJwks(teamDomain, fetchImpl, this.timeoutMs)
      .then((keys) => ({ keys, fetchedAt: now }))
      .finally(() => this.inflight.delete(teamDomain));
    this.inflight.set(teamDomain, work);
    return work;
  }
}

async function boundedJson(response: Response, max: number, hold: { reader: ReadableStreamDefaultReader<Uint8Array> | null }): Promise<unknown> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > max) {
    await response.body?.cancel().catch(() => undefined);
    throw new AccessDenied('jwks_too_large');
  }
  if (!response.body) throw new AccessDenied('jwks_invalid');
  const reader = response.body.getReader();
  hold.reader = reader;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new AccessDenied('jwks_too_large');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    throw new AccessDenied('jwks_invalid');
  }
}

export function certsUrl(teamDomain: string): string {
  return `https://${teamDomain}/cdn-cgi/access/certs`;
}

/**
 * Fetches and imports the team's keys under ONE deadline covering headers, body and import.
 * The race does not depend on the fetch implementation honouring the abort signal.
 */
async function fetchJwks(teamDomain: string, fetchImpl: FetchLike, timeoutMs: number): Promise<Map<string, CryptoKey>> {
  const controller = new AbortController();
  const hold: { reader: ReadableStreamDefaultReader<Uint8Array> | null } = { reader: null };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      hold.reader?.cancel().catch(() => undefined);
      reject(new AccessDenied('jwks_timeout'));
    }, timeoutMs);
  });
  const work = loadJwks(teamDomain, fetchImpl, controller.signal, hold);
  work.catch(() => undefined);
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function loadJwks(teamDomain: string, fetchImpl: FetchLike, signal: AbortSignal, hold: { reader: ReadableStreamDefaultReader<Uint8Array> | null }): Promise<Map<string, CryptoKey>> {
  let response: Response;
  try {
    response = await fetchImpl(certsUrl(teamDomain), { method: 'GET', headers: { accept: 'application/json' }, redirect: 'manual', signal });
  } catch {
    throw new AccessDenied('jwks_unreachable');
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw new AccessDenied(response.status >= 300 && response.status < 400 ? 'jwks_redirect_refused' : 'jwks_status');
  }
  const doc = (await boundedJson(response, MAX_JWKS_BYTES, hold)) as { keys?: unknown };
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.keys)) throw new AccessDenied('jwks_invalid');
  const keys = new Map<string, CryptoKey>();
  for (const raw of doc.keys.slice(0, 20)) {
    const jwk = raw as { kid?: unknown; kty?: unknown; alg?: unknown; use?: unknown; n?: unknown; e?: unknown };
    if (typeof jwk?.kid !== 'string' || !KID.test(jwk.kid) || jwk.kty !== 'RSA') continue;
    if (jwk.alg !== undefined && jwk.alg !== 'RS256') continue;
    if (jwk.use !== undefined && jwk.use !== 'sig') continue;
    if (typeof jwk.n !== 'string' || typeof jwk.e !== 'string') continue;
    try {
      const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
      keys.set(jwk.kid, key);
    } catch {
      // Skip malformed keys; a token signed by them simply will not verify.
    }
  }
  if (keys.size === 0) throw new AccessDenied('jwks_empty');
  return keys;
}

function decodeJson(part: string): Record<string, unknown> | null {
  const bytes = base64urlDecode(part);
  if (!bytes) return null;
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Verifies the Access application token from the request. Throws AccessDenied (with a fixed,
 * non-secret reason for operator logs) on any failure; returns the verified identity otherwise.
 */
export async function verifyAccessJwt(token: string | null, settings: AccessSettings, opts: { fetch: FetchLike; cache: AccessKeyCache; nowMs: number }): Promise<AccessIdentity> {
  if (!token) throw new AccessDenied('missing_token');
  if (token.length > MAX_TOKEN_CHARS) throw new AccessDenied('token_too_large');
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) throw new AccessDenied('malformed');
  const [h, p, s] = parts as [string, string, string];
  const header = decodeJson(h);
  if (!header) throw new AccessDenied('malformed');
  if (header.alg !== 'RS256') throw new AccessDenied('alg_not_allowed');
  if (header.crit !== undefined) throw new AccessDenied('crit_not_supported');
  if (typeof header.kid !== 'string' || !KID.test(header.kid)) throw new AccessDenied('kid_invalid');
  const signature = base64urlDecode(s);
  if (!signature || signature.length < 128 || signature.length > 1024) throw new AccessDenied('malformed');

  const key = await opts.cache.key(settings.teamDomain, header.kid, opts.fetch, opts.nowMs);
  if (!key) throw new AccessDenied('unknown_kid');
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, new TextEncoder().encode(`${h}.${p}`));
  if (!valid) throw new AccessDenied('bad_signature');

  const claims = decodeJson(p);
  if (!claims) throw new AccessDenied('malformed');
  const now = Math.floor(opts.nowMs / 1000);
  if (claims.iss !== `https://${settings.teamDomain}`) throw new AccessDenied('wrong_issuer');
  const aud = claims.aud;
  const audiences = typeof aud === 'string' ? [aud] : Array.isArray(aud) ? aud : [];
  if (!audiences.includes(settings.aud)) throw new AccessDenied('wrong_audience');
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp <= now) throw new AccessDenied('expired');
  if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf > now + LEEWAY_SEC)) throw new AccessDenied('not_yet_valid');
  if (claims.iat !== undefined && (typeof claims.iat !== 'number' || claims.iat > now + LEEWAY_SEC)) throw new AccessDenied('not_yet_valid');
  if (claims.type !== undefined && claims.type !== 'app') throw new AccessDenied('wrong_token_type');
  const email = normalizeEmail(claims.email);
  if (!email) throw new AccessDenied('no_email');
  return { email, sub: typeof claims.sub === 'string' && claims.sub.length <= 256 ? claims.sub : null };
}
