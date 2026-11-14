import { base64urlDecode } from './crypto.ts';
import { normalizeEmail } from './email.ts';
import { parseAccessServiceToken, type AccessServiceToken } from './originMedia.ts';

/** Bindings and variables the Worker reads. Validated by loadConfig before use. */
export interface Env {
  DB: D1Database;
  MEDIA: R2Bucket;
  ENVIRONMENT?: string;
  AUTH_PEPPER?: string;
  EMAIL_TRANSPORT?: string;
  PUSH_DELIVERY?: string;
  PUBLIC_ORIGIN?: string;
  /** Separate AES/HMAC root key for push tokens at rest. Never AUTH_PEPPER. */
  PUSH_TOKEN_KEY?: string;
  PUSH_TOKEN_KEY_ID?: string;
  /** Optional previous key, decrypt-only, during rotation. */
  PUSH_TOKEN_KEY_PREVIOUS?: string;
  PUSH_TOKEN_KEY_PREVIOUS_ID?: string;
  /** 'r2' (default) or 'origin' (private HTTP origin in front of existing storage). */
  MEDIA_BACKEND?: string;
  MEDIA_ORIGIN_URL?: string;
  /** Worker-to-origin bearer key. Backend-only; never sent to clients. */
  MEDIA_ORIGIN_KEY?: string;
  /**
   * Edge gate in front of the origin: 'service-token' (DEFAULT when unset; required in
   * production) sends a Cloudflare Access service token in addition to the Bearer key;
   * 'none' is an explicit opt-out for a loopback origin in local/test only.
   */
  MEDIA_ORIGIN_ACCESS?: string;
  /** Cloudflare Access service token Client ID (`<id>.access`). Secret; backend-only. */
  MEDIA_ORIGIN_ACCESS_CLIENT_ID?: string;
  /** Cloudflare Access service token Client Secret. Secret; backend-only. */
  MEDIA_ORIGIN_ACCESS_CLIENT_SECRET?: string;
  /** Verified sender address for provider email (no default). */
  EMAIL_FROM?: string;
  /** Cloudflare Email Service `send_email` binding (EMAIL_TRANSPORT=cloudflare-email). */
  EMAIL?: SendEmail;
  /** Resend API key secret (EMAIL_TRANSPORT=resend). Backend-only. */
  RESEND_API_KEY?: string;
  /**
   * Optional Expo access token for "enhanced push security" (PUSH_DELIVERY=expo). Secret;
   * backend-only; required in production when expo delivery is enabled.
   */
  EXPO_ACCESS_TOKEN?: string;
  /**
   * Admin console (docs/configuration.md#admin-console). All unset = the admin surface does not exist.
   * ADMIN_ORIGIN is the console's own bare https origin (a separate hostname from the member API).
   */
  ADMIN_ORIGIN?: string;
  /** 'cloudflare-access' (DEFAULT; required in production) or 'none' (loopback local/test only). */
  ADMIN_ACCESS?: string;
  /** Cloudflare Access team domain, `<team>.cloudflareaccess.com` (host only). */
  ADMIN_ACCESS_TEAM_DOMAIN?: string;
  /** Application Audience (AUD) tag of the console's Access application (64 hex). */
  ADMIN_ACCESS_AUD?: string;
  /**
   * App-review sign-in (docs/configuration.md#fixed-code-sign-in). Both unset = off. Both set: this one
   * listener address signs in with this fixed six-digit code instead of an emailed one, so an
   * App Store / TestFlight reviewer without access to the mailbox can get in. Secrets; never in Git.
   */
  REVIEW_SIGNIN_EMAIL?: string;
  REVIEW_SIGNIN_CODE?: string;
  /**
   * Display name of this server, shown by GET /v1/server-info and the /connect page
   * (docs/configuration.md). Optional; not a secret. Unset = DEFAULT_SERVER_NAME.
   */
  SERVER_NAME?: string;
}

export type PushTokenKeyConfig = { id: string; raw: Uint8Array<ArrayBuffer> };

export type Environment = 'local' | 'test' | 'production';

export type Config = {
  environment: Environment;
  pepper: Uint8Array<ArrayBuffer>;
  /**
   * 'local-sink' only outside production; 'unconfigured' fails closed (sign-in 503); 'none' sends
   * nothing and answers sign-in starts neutrally, so only the app-review account can sign in.
   */
  emailTransport: 'local-sink' | 'unconfigured' | 'none' | 'cloudflare-email' | 'resend';
  /** Provider settings; null for local-sink/unconfigured. */
  email: { transport: 'cloudflare-email'; from: string } | { transport: 'resend'; from: string; apiKey: string } | null;
  /** 'disabled' (default) or the opt-in Expo Push Service candidate. */
  pushDelivery: 'disabled' | 'expo';
  /**
   * Validated push provider settings, or null when disabled. `issuer` is the API origin carried in
   * every notification payload; the app only acts on payloads whose issuer equals its pinned origin.
   */
  push: { provider: 'expo'; accessToken: string | null; issuer: string } | null;
  /** Absolute https origin used to build media URLs in production; null locally (request origin). */
  publicOrigin: string | null;
  /**
   * Push-token encryption keys. null = not configured: device registration and
   * dispatch fail closed (503 / refusal); the rest of the service still runs.
   */
  pushTokenKeys: { current: PushTokenKeyConfig; previous: PushTokenKeyConfig | null } | null;
  /** Where member audio is read from. */
  media: { backend: 'r2' } | { backend: 'origin'; origin: string; key: string; access: AccessServiceToken | null };
  /**
   * The admin console, or null when it is not configured (then every admin path is 404 on every
   * host). `access` is null only for the explicit loopback local/test opt-out (ADMIN_ACCESS=none).
   */
  admin: AdminConfig | null;
  /** The app-review account's address and fixed code, or null when off (the default). */
  reviewSignIn: { email: string; code: string } | null;
  /** Display name of this server (SERVER_NAME, trimmed), or DEFAULT_SERVER_NAME when unset. */
  serverName: string;
};

export type AdminConfig = {
  /** Bare origin of the console, e.g. https://phoenixbooks-admin.example (no trailing slash). */
  origin: string;
  access: { teamDomain: string; aud: string } | null;
};

export type ConfigResult = { ok: true; config: Config } | { ok: false; problems: string[] };

const KNOWN_PLACEHOLDERS = [/generated by/i, /change.?me/i, /example/i, /placeholder/i, /^x+$/i, /secret/i, /password/i];
const MIN_PEPPER_BYTES = 32;

/**
 * Validates configuration and refuses unsafe combinations. Problems are
 * descriptive for the operator but are never returned to clients.
 */
export function loadConfig(env: Env): ConfigResult {
  const problems: string[] = [];
  const environment = env.ENVIRONMENT;
  if (environment !== 'local' && environment !== 'test' && environment !== 'production') {
    return { ok: false, problems: ['ENVIRONMENT must be one of local, test, production'] };
  }

  const rawPepper = env.AUTH_PEPPER ?? '';
  const pepper = base64urlDecode(rawPepper.trim());
  if (!rawPepper || !pepper || pepper.length < MIN_PEPPER_BYTES) {
    problems.push(`AUTH_PEPPER must be a base64url secret of at least ${MIN_PEPPER_BYTES} random bytes`);
  } else if (KNOWN_PLACEHOLDERS.some((re) => re.test(rawPepper)) || new Set(pepper).size < 8) {
    problems.push('AUTH_PEPPER looks like a placeholder or low-entropy value');
  }

  const emailTransport = env.EMAIL_TRANSPORT ?? 'unconfigured';
  const email = parseEmail(env, emailTransport, pepper, problems);
  if (environment === 'production' && emailTransport === 'local-sink') {
    problems.push('EMAIL_TRANSPORT=local-sink is forbidden in production');
  }


  let publicOrigin: string | null = null;
  if (environment === 'production') {
    const origin = env.PUBLIC_ORIGIN ?? '';
    try {
      const url = new URL(origin);
      if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username) {
        problems.push('PUBLIC_ORIGIN must be a bare https origin');
      } else {
        publicOrigin = url.origin;
      }
    } catch {
      problems.push('PUBLIC_ORIGIN must be set to the reviewed https origin in production');
    }
  }

  const pushTokenKeys = parsePushTokenKeys(env, pepper, problems);
  const push = parsePush(env, environment, publicOrigin, pushTokenKeys !== null, problems);
  const media = parseMedia(env, environment, pepper, pushTokenKeys?.current.raw ?? null, problems);
  if (email?.transport === 'resend' && media?.backend === 'origin' && email.apiKey === media.key) {
    problems.push('RESEND_API_KEY must be separate from MEDIA_ORIGIN_KEY');
  }

  const admin = parseAdmin(env, environment, publicOrigin, problems);
  const reviewSignIn = parseReviewSignIn(env, problems);
  const serverName = parseServerName(env, problems);

  if (!env.DB) problems.push('D1 binding DB is missing');
  if (!env.MEDIA && media?.backend !== 'origin') problems.push('R2 binding MEDIA is missing');

  if (problems.length > 0 || !pepper || !media) return { ok: false, problems };
  return {
    ok: true,
    config: {
      environment,
      pepper,
      emailTransport: emailTransport as Config['emailTransport'],
      email,
      pushDelivery: push ? 'expo' : 'disabled',
      push,
      publicOrigin,
      pushTokenKeys,
      media,
      admin,
      reviewSignIn,
      serverName,
    },
  };
}

export const DEFAULT_SERVER_NAME = 'Phoenix Books server';
const SERVER_NAME_MAX = 80;
/** Control, format and line/paragraph-separator characters (as digestLine in emailTemplates.ts). */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;

/**
 * The server's display name is per deployment (a family library, a demo library), so it is
 * configuration, never code. Unset = the neutral default. Set: trimmed, 1-80 characters, no
 * control or invisible formatting characters. It is plain text; every consumer escapes it.
 */
function parseServerName(env: Env, problems: string[]): string {
  if (env.SERVER_NAME === undefined) return DEFAULT_SERVER_NAME;
  const name = typeof env.SERVER_NAME === 'string' ? env.SERVER_NAME.trim() : '';
  const length = [...name].length;
  if (length < 1 || length > SERVER_NAME_MAX || UNPRINTABLE.test(name)) {
    problems.push(`SERVER_NAME must be 1-${SERVER_NAME_MAX} characters without control characters (or unset for "${DEFAULT_SERVER_NAME}")`);
    return DEFAULT_SERVER_NAME;
  }
  return name;
}

const REVIEW_CODE = /^\d{6}$/;

/** A fixed code is only as good as it is unguessable: refuse the obvious ones. */
function weakReviewCode(code: string): boolean {
  if (new Set(code).size <= 2) return true; // 000000, 111111, 121212, 112211 ...
  const steps = [...code].slice(1).map((d, i) => (Number(d) - Number(code[i]) + 10) % 10);
  return steps.every((step) => step === steps[0]); // 123456, 654321, 135791, 890123 ...
}

/**
 * App-review sign-in is opt-in and fails closed: both variables or neither. The email must be a
 * single normalised address; the code six digits and not trivially guessable. Attempt and rate
 * limits are those of every other sign-in (signin.ts). Whether the address may use it is decided
 * at sign-in: only an active listener (or a pending invitation for that address), never an admin.
 */
function parseReviewSignIn(env: Env, problems: string[]): Config['reviewSignIn'] {
  const rawEmail = env.REVIEW_SIGNIN_EMAIL;
  const rawCode = env.REVIEW_SIGNIN_CODE;
  if ((rawEmail === undefined || rawEmail === '') && (rawCode === undefined || rawCode === '')) return null;
  const email = normalizeEmail(rawEmail);
  const code = (rawCode ?? '').trim();
  let ok = true;
  if (!email || email !== rawEmail) {
    problems.push('REVIEW_SIGNIN_EMAIL must be one lower-case email address when REVIEW_SIGNIN_CODE is set');
    ok = false;
  }
  if (!REVIEW_CODE.test(code) || code !== rawCode) {
    problems.push('REVIEW_SIGNIN_CODE must be exactly six digits when REVIEW_SIGNIN_EMAIL is set');
    ok = false;
  } else if (weakReviewCode(code)) {
    problems.push('REVIEW_SIGNIN_CODE is too easy to guess; use six random digits');
    ok = false;
  }
  return ok && email ? { email, code } : null;
}

/** Host name as DNS sees it: lower case, without the optional trailing root dot. */
export function canonicalHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, '');
}

const ACCESS_TEAM_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
const ACCESS_AUD = /^[0-9a-f]{64}$/;

/**
 * The admin console is opt-in and fails closed. All four variables unset: no admin surface.
 * Anything set: ADMIN_ORIGIN must be a bare https origin on its own hostname (never the member
 * API's), and the Cloudflare Access team domain and AUD must both be valid. ADMIN_ACCESS=none
 * (no Access JWT check) is accepted only for a loopback http(s) origin in local/test, with no
 * team/AUD set, mirroring MEDIA_ORIGIN_ACCESS=none.
 */
function parseAdmin(env: Env, environment: Environment, publicOrigin: string | null, problems: string[]): AdminConfig | null {
  const set = [env.ADMIN_ORIGIN, env.ADMIN_ACCESS, env.ADMIN_ACCESS_TEAM_DOMAIN, env.ADMIN_ACCESS_AUD].some((v) => v !== undefined && v !== '');
  if (!set) return null;
  let origin: string | null = null;
  let loopback = false;
  try {
    const url = new URL(env.ADMIN_ORIGIN ?? '');
    const bare = url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password && env.ADMIN_ORIGIN === url.origin;
    loopback = LOOPBACK.has(url.hostname) && environment !== 'production';
    if (!bare || !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) {
      problems.push('ADMIN_ORIGIN must be a bare https origin without a trailing slash (http only for loopback in local/test)');
    } else if (url.hostname.endsWith('.')) {
      problems.push('ADMIN_ORIGIN must not end its host name with a dot');
    } else if (publicOrigin && canonicalHostname(new URL(publicOrigin).hostname) === canonicalHostname(url.hostname)) {
      problems.push('ADMIN_ORIGIN must be a separate hostname from PUBLIC_ORIGIN');
    } else {
      origin = url.origin;
    }
  } catch {
    problems.push('ADMIN_ORIGIN must be set when any ADMIN_* variable is set');
  }
  const mode = env.ADMIN_ACCESS ?? 'cloudflare-access';
  const team = env.ADMIN_ACCESS_TEAM_DOMAIN;
  const aud = env.ADMIN_ACCESS_AUD;
  if (mode === 'none') {
    if (environment === 'production') problems.push('ADMIN_ACCESS=none is forbidden in production; the console must sit behind a verified Cloudflare Access application');
    else if (!loopback) problems.push('ADMIN_ACCESS=none is allowed only for a loopback ADMIN_ORIGIN in local/test');
    else if (team !== undefined || aud !== undefined) problems.push('ADMIN_ACCESS_TEAM_DOMAIN/AUD are set but ADMIN_ACCESS=none');
    else if (origin) return { origin, access: null };
    return null;
  }
  if (mode !== 'cloudflare-access') {
    problems.push('ADMIN_ACCESS must be cloudflare-access (default) or none (loopback local/test only)');
    return null;
  }
  let ok = origin !== null;
  if (!team || !ACCESS_TEAM_DOMAIN.test(team)) {
    problems.push('ADMIN_ACCESS_TEAM_DOMAIN must be <team>.cloudflareaccess.com (host name only, lower case)');
    ok = false;
  }
  if (!aud || !ACCESS_AUD.test(aud)) {
    problems.push('ADMIN_ACCESS_AUD must be the Access application AUD tag (64 lower-case hex characters)');
    ok = false;
  }
  return ok ? { origin: origin!, access: { teamDomain: team!, aud: aud! } } : null;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * MEDIA_BACKEND=origin requires one static origin and a separate key, or the
 * service refuses to start (fail closed). https is required except for a
 * loopback origin in local/test (a gateway running on this machine).
 *
 * The Access layer defaults to 'service-token', so an absent pair is a
 * configuration error, never a silent bypass. 'none' must be set explicitly and
 * is accepted only for a loopback origin outside production.
 */
function parseMedia(env: Env, environment: Environment, pepper: Uint8Array | null, pushKey: Uint8Array | null, problems: string[]): Config['media'] | null {
  const backend = env.MEDIA_BACKEND ?? 'r2';
  const accessSet = env.MEDIA_ORIGIN_ACCESS !== undefined || env.MEDIA_ORIGIN_ACCESS_CLIENT_ID !== undefined || env.MEDIA_ORIGIN_ACCESS_CLIENT_SECRET !== undefined;
  if (backend === 'r2') {
    if (accessSet) {
      problems.push('MEDIA_ORIGIN_ACCESS* is set but MEDIA_BACKEND is not origin');
      return null;
    }
    return { backend: 'r2' };
  }
  if (backend !== 'origin') {
    problems.push('MEDIA_BACKEND must be r2 or origin');
    return null;
  }
  let origin: string | null = null;
  let loopback = false;
  try {
    const url = new URL(env.MEDIA_ORIGIN_URL ?? '');
    const bare = url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password;
    loopback = LOOPBACK.has(url.hostname) && environment !== 'production';
    const loopbackDev = url.protocol === 'http:' && loopback;
    if (!bare || !(url.protocol === 'https:' || loopbackDev)) problems.push('MEDIA_ORIGIN_URL must be a bare https origin (http only for loopback in local/test)');
    else origin = url.origin;
  } catch {
    problems.push('MEDIA_ORIGIN_URL must be set when MEDIA_BACKEND=origin');
  }
  const raw = (env.MEDIA_ORIGIN_KEY ?? '').trim();
  const bytes = base64urlDecode(raw);
  if (!raw || !bytes || bytes.length < 32) problems.push('MEDIA_ORIGIN_KEY must be at least 32 random bytes, base64url');
  else if (KNOWN_PLACEHOLDERS.some((re) => re.test(raw)) || new Set(bytes).size < 8) problems.push('MEDIA_ORIGIN_KEY looks like a placeholder or low-entropy value');
  else if (sameBytes(bytes, pepper) || sameBytes(bytes, pushKey)) problems.push('MEDIA_ORIGIN_KEY must be separate from AUTH_PEPPER and PUSH_TOKEN_KEY');
  const access = parseMediaAccess(env, environment, loopback, raw, problems);
  if (!origin || access === undefined || problems.some((p) => p.startsWith('MEDIA_ORIGIN'))) return null;
  return { backend: 'origin', origin, key: raw, access };
}

/** Returns the Access pair, null for the explicit local opt-out, or undefined after a problem. */
function parseMediaAccess(env: Env, environment: Environment, loopback: boolean, originKey: string, problems: string[]): AccessServiceToken | null | undefined {
  const mode = env.MEDIA_ORIGIN_ACCESS ?? 'service-token';
  const pairSet = env.MEDIA_ORIGIN_ACCESS_CLIENT_ID !== undefined || env.MEDIA_ORIGIN_ACCESS_CLIENT_SECRET !== undefined;
  if (mode === 'none') {
    if (environment === 'production') problems.push('MEDIA_ORIGIN_ACCESS=none is forbidden in production; the origin must sit behind the reviewed Cloudflare Access service-token policy');
    else if (!loopback) problems.push('MEDIA_ORIGIN_ACCESS=none is allowed only for a loopback MEDIA_ORIGIN_URL in local/test');
    else if (pairSet) problems.push('MEDIA_ORIGIN_ACCESS_CLIENT_ID/SECRET are set but MEDIA_ORIGIN_ACCESS=none');
    else return null;
    return undefined;
  }
  if (mode !== 'service-token') {
    problems.push('MEDIA_ORIGIN_ACCESS must be service-token (default) or none (loopback local/test only)');
    return undefined;
  }
  const parsed = parseAccessServiceToken(env.MEDIA_ORIGIN_ACCESS_CLIENT_ID, env.MEDIA_ORIGIN_ACCESS_CLIENT_SECRET);
  if (!parsed.ok) {
    problems.push(`MEDIA_ORIGIN_ACCESS_CLIENT_ID/SECRET: ${parsed.problem} (MEDIA_ORIGIN_ACCESS=service-token)`);
    return undefined;
  }
  const reused = [originKey, env.AUTH_PEPPER, env.PUSH_TOKEN_KEY, env.PUSH_TOKEN_KEY_PREVIOUS, env.RESEND_API_KEY].some((other) => !!other && other.trim() === parsed.token.clientSecret);
  if (reused) {
    problems.push('MEDIA_ORIGIN_ACCESS_CLIENT_SECRET must be separate from every other key');
    return undefined;
  }
  return parsed.token;
}

const KEY_ID = /^[a-z0-9-]{1,32}$/;

function sameBytes(a: Uint8Array, b: Uint8Array | null): boolean {
  if (!b || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

function parseKey(raw: string | undefined, id: string | undefined, label: string, pepper: Uint8Array | null, problems: string[]): PushTokenKeyConfig | null {
  const bytes = base64urlDecode((raw ?? '').trim());
  if (!raw || !bytes || bytes.length !== 32) {
    problems.push(`${label} must be exactly 32 random bytes, base64url`);
    return null;
  }
  if (KNOWN_PLACEHOLDERS.some((re) => re.test(raw)) || new Set(bytes).size < 8) {
    problems.push(`${label} looks like a placeholder or low-entropy value`);
    return null;
  }
  if (sameBytes(bytes, pepper)) {
    problems.push(`${label} must be a separate key, not AUTH_PEPPER`);
    return null;
  }
  if (!id || !KEY_ID.test(id)) {
    problems.push(`${label}_ID must match ${KEY_ID.source}`);
    return null;
  }
  return { id, raw: bytes };
}

/**
 * Missing key: push registration/dispatch are disabled (fail closed) but the
 * service runs. A key that is present but malformed is a configuration error.
 */
function parsePushTokenKeys(env: Env, pepper: Uint8Array | null, problems: string[]): Config['pushTokenKeys'] {
  if (!env.PUSH_TOKEN_KEY && !env.PUSH_TOKEN_KEY_ID && !env.PUSH_TOKEN_KEY_PREVIOUS) return null;
  const current = parseKey(env.PUSH_TOKEN_KEY, env.PUSH_TOKEN_KEY_ID, 'PUSH_TOKEN_KEY', pepper, problems);
  let previous: PushTokenKeyConfig | null = null;
  if (env.PUSH_TOKEN_KEY_PREVIOUS || env.PUSH_TOKEN_KEY_PREVIOUS_ID) {
    previous = parseKey(env.PUSH_TOKEN_KEY_PREVIOUS, env.PUSH_TOKEN_KEY_PREVIOUS_ID, 'PUSH_TOKEN_KEY_PREVIOUS', pepper, problems);
    if (current && previous && (previous.id === current.id || sameBytes(previous.raw, current.raw))) {
      problems.push('PUSH_TOKEN_KEY_PREVIOUS must differ from PUSH_TOKEN_KEY (id and bytes)');
    }
  }
  return current ? { current, previous } : null;
}

/** Printable, no whitespace; Expo does not document a token format, so only shape is checked. */
const EXPO_ACCESS_TOKEN = /^[A-Za-z0-9_.-]{20,512}$/;

/**
 * Push delivery is opt-in and fails closed. PUSH_DELIVERY=expo needs PUSH_TOKEN_KEY (tokens are
 * stored encrypted), an issuer origin (PUBLIC_ORIGIN; in local/test an explicit bare origin, http
 * only for loopback) and, in production, EXPO_ACCESS_TOKEN (enhanced push security). The provider
 * host is fixed in code (expoPush.ts), never configured. Enabling this does not schedule anything:
 * no cron trigger is provisioned.
 */
function parsePush(env: Env, environment: Environment, publicOrigin: string | null, hasTokenKey: boolean, problems: string[]): Config['push'] {
  const delivery = env.PUSH_DELIVERY ?? 'disabled';
  const rawToken = env.EXPO_ACCESS_TOKEN;
  if (delivery === 'disabled') {
    if (rawToken !== undefined) problems.push('EXPO_ACCESS_TOKEN is set but PUSH_DELIVERY is not expo');
    return null;
  }
  if (delivery !== 'expo') {
    problems.push('PUSH_DELIVERY must be disabled (default) or expo');
    return null;
  }
  if (!hasTokenKey) problems.push('PUSH_DELIVERY=expo needs PUSH_TOKEN_KEY/PUSH_TOKEN_KEY_ID');
  let issuer = publicOrigin;
  if (environment !== 'production') {
    try {
      const url = new URL(env.PUBLIC_ORIGIN ?? '');
      const loopback = LOOPBACK.has(url.hostname);
      const bare = url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password;
      if (bare && (url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) issuer = url.origin;
    } catch {
      issuer = null;
    }
  }
  if (!issuer) problems.push('PUSH_DELIVERY=expo needs PUBLIC_ORIGIN (bare https origin; http only for loopback in local/test)');
  let accessToken: string | null = null;
  if (rawToken !== undefined) {
    const token = rawToken.trim();
    if (!EXPO_ACCESS_TOKEN.test(token) || KNOWN_PLACEHOLDERS.some((re) => re.test(token))) problems.push('EXPO_ACCESS_TOKEN must be an Expo access token (no spaces, no placeholder)');
    else if ([env.AUTH_PEPPER, env.PUSH_TOKEN_KEY, env.PUSH_TOKEN_KEY_PREVIOUS, env.MEDIA_ORIGIN_KEY, env.RESEND_API_KEY, env.MEDIA_ORIGIN_ACCESS_CLIENT_SECRET].some((other) => !!other && other.trim() === token)) {
      problems.push('EXPO_ACCESS_TOKEN must be separate from every other key');
    } else accessToken = token;
  } else if (environment === 'production') {
    problems.push('PUSH_DELIVERY=expo in production needs EXPO_ACCESS_TOKEN (enhanced push security)');
  }
  if (!issuer || !hasTokenKey || (rawToken !== undefined && accessToken === null) || (environment === 'production' && accessToken === null)) return null;
  return { provider: 'expo', accessToken, issuer };
}

const EMAIL_TRANSPORTS = new Set(['local-sink', 'unconfigured', 'none', 'cloudflare-email', 'resend']);
/** Resend keys are `re_` plus an opaque token. Bounded to keep junk out of headers. */
const RESEND_KEY = /^re_[A-Za-z0-9_-]{16,200}$/;

/**
 * Provider email is opt-in and fails closed: an unknown transport, a missing or
 * invalid sender, a missing binding or a malformed key is a configuration error
 * (every route 503), never a silent fallback to another transport.
 */
function parseEmail(env: Env, transport: string, pepper: Uint8Array | null, problems: string[]): Config['email'] {
  if (!EMAIL_TRANSPORTS.has(transport)) {
    problems.push('EMAIL_TRANSPORT must be one of unconfigured, none, cloudflare-email, resend, or local-sink (local/test only)');
    return null;
  }
  // 'none' (a demo server for app review): no provider at all. Sign-in starts get the ordinary
  // neutral answer and nothing is sent, so only the fixed-code app-review account can sign in.
  if (transport === 'local-sink' || transport === 'unconfigured' || transport === 'none') {
    if (env.RESEND_API_KEY) problems.push('RESEND_API_KEY is set but EMAIL_TRANSPORT is not resend');
    return null;
  }
  const rawFrom = env.EMAIL_FROM ?? '';
  const from = normalizeEmail(rawFrom);
  if (!from || from !== rawFrom) {
    problems.push('EMAIL_FROM must be a single verified sender address (lower-case, no display name)');
    return null;
  }
  if (transport === 'cloudflare-email') {
    if (env.RESEND_API_KEY) problems.push('RESEND_API_KEY is set but EMAIL_TRANSPORT is cloudflare-email');
    if (!env.EMAIL || typeof (env.EMAIL as { send?: unknown }).send !== 'function') {
      problems.push('EMAIL_TRANSPORT=cloudflare-email needs the send_email binding EMAIL');
      return null;
    }
    return { transport: 'cloudflare-email', from };
  }
  const apiKey = (env.RESEND_API_KEY ?? '').trim();
  if (!RESEND_KEY.test(apiKey) || KNOWN_PLACEHOLDERS.some((re) => re.test(apiKey))) {
    problems.push('RESEND_API_KEY must be set to a Resend API key (re_...) when EMAIL_TRANSPORT=resend');
    return null;
  }
  if (pepper && sameBytes(new TextEncoder().encode(apiKey), pepper)) problems.push('RESEND_API_KEY must be separate from AUTH_PEPPER');
  return { transport: 'resend', from, apiKey };
}
