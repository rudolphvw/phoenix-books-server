/**
 * Factor 2 of the admin console: an application admin session.
 *
 *   POST /v1/admin/auth/start   -> an emailed 6-digit code, only for an ACTIVE member with role
 *                                  admin whose email equals the verified Access identity. The
 *                                  answer is the same 202 either way.
 *   POST /v1/admin/auth/verify  -> consumes the code exactly once and sets the session cookie.
 *
 * Same strength and limits as member sign-in (auth/signin.ts): 6 digits from a CSPRNG, stored
 * as HMAC-SHA-256 under AUTH_PEPPER bound to the challenge id and email, 10-minute expiry, 5
 * attempts counted atomically before comparison, newest code only, 30 s resend cooldown, per-IP
 * and per-email rate limits, and atomic completion in one D1 batch with a CHECK guard row. The
 * challenges live in their own table and the HMAC is domain-separated ('admin-otp|'), so member
 * and admin codes can never be used for each other.
 *
 * The session is a random 256-bit token in a `__Host-` cookie (HttpOnly, Secure,
 * SameSite=Strict, Path=/), stored only as SHA-256, with a 7-day ABSOLUTE lifetime (never
 * extended). Every request re-checks: session unrevoked and unexpired, member still active with
 * role admin, member email unchanged, and (with Access) the Access email equal to the session's.
 * The CSRF token is HMAC(AUTH_PEPPER, session id | token hash): per session, unforgeable without
 * the pepper, never stored, and readable only by a same-origin script holding the cookie.
 */
import { digestsEqual, hmacHex, newId, newOpaqueToken, numericCode, sha256Hex } from '../crypto.ts';
import type { Deps } from '../deps.ts';
import { EmailDeliveryError, EmailNotConfiguredError, normalizeEmail } from '../email.ts';
import { HttpError } from '../http.ts';
import { hit, type Limit } from '../ratelimit.ts';
import type { Member, MemberRow } from '../auth/sessions.ts';
import { toMember } from '../auth/sessions.ts';

export const ADMIN_CODE_DIGITS = 6;
export const ADMIN_CODE_TTL_MS = 10 * 60_000;
export const ADMIN_CODE_MAX_ATTEMPTS = 5;
export const ADMIN_RESEND_COOLDOWN_MS = 30_000;
/** Proposal (docs/configuration.md#admin-console): one week, absolute, then sign in again. */
export const ADMIN_SESSION_TTL_MS = 7 * 24 * 60 * 60_000;
export const ADMIN_COOKIE = '__Host-pb_admin';
export const CSRF_HEADER = 'x-phoenix-csrf';
const ADMIN_TOKEN = /^pba_[A-Za-z0-9_-]{43}$/;
const LAST_SEEN_RESOLUTION_MS = 5 * 60_000;

export const ADMIN_LIMITS = {
  startPerIp: { name: 'admin_start_ip', max: 10, windowMs: 15 * 60_000 },
  startPerEmail: { name: 'admin_start_email', max: 5, windowMs: 60 * 60_000 },
  verifyPerIp: { name: 'admin_verify_ip', max: 30, windowMs: 15 * 60_000 },
  verifyPerEmail: { name: 'admin_verify_email', max: 20, windowMs: 60 * 60_000 },
} as const satisfies Record<string, Limit>;

export type AdminContext = { member: Member; sessionId: string; sessionEmail: string; tokenHash: string; expiresAt: number };

export function emailAvailable(deps: Deps): boolean {
  return deps.email.kind !== 'unconfigured' && typeof deps.email.sendConsoleEmail === 'function';
}

function codeDigest(deps: Deps, challengeId: string, email: string, code: string): Promise<string> {
  return hmacHex(deps.config.pepper, `admin-otp|${challengeId}|${email}|${code}`);
}

export async function csrfTokenFor(deps: Deps, ctx: Pick<AdminContext, 'sessionId' | 'tokenHash'>): Promise<string> {
  return `pbc_${await hmacHex(deps.config.pepper, `admin-csrf|${ctx.sessionId}|${ctx.tokenHash}`)}`;
}

export async function checkCsrf(deps: Deps, ctx: AdminContext, request: Request): Promise<void> {
  const presented = request.headers.get(CSRF_HEADER) ?? '';
  const expected = await csrfTokenFor(deps, ctx);
  if (!digestsEqual(presented, expected)) throw new HttpError(403, 'csrf_failed');
}

export type AdminStartResult = { status: 'code_sent_if_eligible'; expiresInSec: number };

export async function startAdminSignIn(deps: Deps, input: { email: string; ip: string }): Promise<AdminStartResult> {
  const email = normalizeEmail(input.email);
  if (!email) throw new HttpError(400, 'invalid_email');
  if (!emailAvailable(deps)) throw new HttpError(503, 'email_unavailable');
  const now = deps.now();
  if (!(await hit(deps.db, deps.config.pepper, ADMIN_LIMITS.startPerIp, input.ip, now))) throw new HttpError(429, 'rate_limited');
  if (!(await hit(deps.db, deps.config.pepper, ADMIN_LIMITS.startPerEmail, email, now))) throw new HttpError(429, 'rate_limited');

  const neutral: AdminStartResult = { status: 'code_sent_if_eligible', expiresInSec: ADMIN_CODE_TTL_MS / 1000 };
  const admin = await deps.db.prepare("SELECT id FROM members WHERE email = ? AND role = 'admin' AND status = 'active'").bind(email).first<{ id: string }>();
  if (!admin) {
    await codeDigest(deps, 'none', email, '000000');
    return neutral;
  }
  const recent = await deps.db
    .prepare('SELECT created_at FROM admin_auth_challenges WHERE email = ? AND consumed_at IS NULL AND superseded_at IS NULL ORDER BY created_at DESC LIMIT 1')
    .bind(email)
    .first<{ created_at: number }>();
  if (recent && now - recent.created_at < ADMIN_RESEND_COOLDOWN_MS) return neutral;

  const challengeId = newId('achl');
  const code = numericCode(ADMIN_CODE_DIGITS);
  const expiresAt = now + ADMIN_CODE_TTL_MS;
  await deps.db.batch([
    deps.db.prepare('UPDATE admin_auth_challenges SET superseded_at = ? WHERE email = ? AND consumed_at IS NULL AND superseded_at IS NULL').bind(now, email),
    deps.db
      .prepare('INSERT INTO admin_auth_challenges (id, member_id, email, code_hash, created_at, expires_at, max_attempts) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(challengeId, admin.id, email, await codeDigest(deps, challengeId, email, code), now, expiresAt, ADMIN_CODE_MAX_ATTEMPTS),
  ]);
  const transport = deps.email.kind;
  deps.defer(
    deps.email.sendConsoleEmail!({ kind: 'admin_code', to: email, code, expiresAt, idempotencyKey: `pb-admincode-${challengeId}` }).then(
      () => deps.log('admin_code_email_accepted', { transport }),
      (error: unknown) => {
        const reason = error instanceof EmailNotConfiguredError ? 'not_configured' : error instanceof EmailDeliveryError ? error.code : 'provider_error';
        deps.log('admin_code_email_failed', { transport, reason });
      },
    ),
  );
  return neutral;
}

type ChallengeRow = { id: string; member_id: string; email: string; code_hash: string };
const INVALID = () => new HttpError(401, 'invalid_code');

export async function verifyAdminSignIn(deps: Deps, input: { email: string; code: unknown; ip: string }): Promise<{ token: string; expiresAt: number }> {
  const email = normalizeEmail(input.email);
  if (!email) throw new HttpError(400, 'invalid_email');
  if (typeof input.code !== 'string' || !/^\d{6}$/.test(input.code)) throw new HttpError(400, 'invalid_code_format');
  const now = deps.now();
  if (!(await hit(deps.db, deps.config.pepper, ADMIN_LIMITS.verifyPerIp, input.ip, now))) throw new HttpError(429, 'rate_limited');
  if (!(await hit(deps.db, deps.config.pepper, ADMIN_LIMITS.verifyPerEmail, email, now))) throw new HttpError(429, 'rate_limited');

  const challenge = await deps.db
    .prepare('SELECT id, member_id, email, code_hash FROM admin_auth_challenges WHERE email = ? AND consumed_at IS NULL AND superseded_at IS NULL ORDER BY created_at DESC LIMIT 1')
    .bind(email)
    .first<ChallengeRow>();
  if (!challenge) {
    await codeDigest(deps, 'none', email, input.code);
    throw INVALID();
  }
  const counted = await deps.db
    .prepare(
      `UPDATE admin_auth_challenges SET attempts = attempts + 1
       WHERE id = ? AND attempts < max_attempts AND consumed_at IS NULL AND superseded_at IS NULL AND expires_at > ?
       RETURNING attempts`,
    )
    .bind(challenge.id, now)
    .first<{ attempts: number }>();
  if (!counted) throw INVALID();
  if (!digestsEqual(await codeDigest(deps, challenge.id, email, input.code), challenge.code_hash)) throw INVALID();

  // Atomic completion: consume -> session (active admin with this email only) -> audit -> guard.
  const db = deps.db;
  const verificationId = newId('aver');
  const sessionId = newId('ases');
  const token = newOpaqueToken('pba_');
  const expiresAt = now + ADMIN_SESSION_TTL_MS;
  const won = 'EXISTS (SELECT 1 FROM admin_auth_challenges WHERE id = ?1 AND consumed_by = ?2)';
  try {
    await db.batch([
      db
        .prepare(
          `UPDATE admin_auth_challenges SET consumed_at = ?3, consumed_by = ?2
           WHERE id = ?1 AND email = ?4 AND consumed_at IS NULL AND superseded_at IS NULL AND expires_at > ?3`,
        )
        .bind(challenge.id, verificationId, now, email),
      db
        .prepare(
          `INSERT INTO admin_sessions (id, token_hash, member_id, email, challenge_id, created_at, expires_at, last_seen_at)
           SELECT ?3, ?4, m.id, m.email, ?1, ?5, ?6, ?5 FROM members m
           WHERE m.id = ?7 AND m.email = ?8 AND m.role = 'admin' AND m.status = 'active' AND ${won}`,
        )
        .bind(challenge.id, verificationId, sessionId, await sha256Hex(token), now, expiresAt, challenge.member_id, email),
      db
        .prepare(`INSERT INTO audit_log (id, at, actor, action, subject, detail) SELECT ?3, ?4, member_id, 'admin.session_created', id, NULL FROM admin_sessions WHERE id = ?5 AND ${won}`)
        .bind(challenge.id, verificationId, newId('aud'), now, sessionId),
      db
        .prepare(`INSERT INTO admin_sign_in_completions (verification_id, challenge_id, session_id, created_at) VALUES (?2, ?1, (SELECT id FROM admin_sessions WHERE id = ?3 AND ${won}), ?4)`)
        .bind(challenge.id, verificationId, sessionId, now),
    ]);
  } catch {
    // Everything rolled back. Work out why without saying more than the caller already proved.
    const state = await db.prepare('SELECT consumed_at, superseded_at, expires_at FROM admin_auth_challenges WHERE id = ?').bind(challenge.id).first<{ consumed_at: number | null; superseded_at: number | null; expires_at: number }>();
    if (!state || state.consumed_at !== null || state.superseded_at !== null || state.expires_at <= now) throw INVALID();
    const member = await db.prepare("SELECT 1 FROM members WHERE id = ? AND email = ? AND role = 'admin' AND status = 'active'").bind(challenge.member_id, email).first();
    if (!member) throw new HttpError(403, 'not_an_active_admin');
    deps.log('admin_sign_in_completion_failed', { retryable: true });
    throw new HttpError(503, 'sign_in_unavailable_retry');
  }
  return { token, expiresAt };
}

export function readAdminCookie(request: Request): string | null {
  const header = request.headers.get('cookie');
  if (!header || header.length > 8192) return null;
  let found: string | null = null;
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name !== ADMIN_COOKIE) continue;
    if (found !== null) return null; // duplicate cookie: refuse rather than guess
    found = rest.join('=');
  }
  return found !== null && ADMIN_TOKEN.test(found) ? found : null;
}

export function sessionCookie(token: string, expiresAt: number, now: number): string {
  const maxAge = Math.max(0, Math.floor((expiresAt - now) / 1000));
  return `${ADMIN_COOKIE}=${token}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Strict`;
}

export function clearedCookie(): string {
  return `${ADMIN_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict`;
}

/**
 * Resolves the admin session from the cookie, or null when there is none or it is no longer
 * valid. `identityEmail` is the verified Access email (null only in the loopback opt-out).
 */
export async function resolveAdminSession(deps: Deps, request: Request, identityEmail: string | null): Promise<AdminContext | null> {
  const token = readAdminCookie(request);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await deps.db
    .prepare(
      `SELECT s.id AS session_id, s.email AS session_email, s.expires_at, s.revoked_at, s.last_seen_at,
              m.id, m.email, m.display_name, m.role, m.status, m.created_at
       FROM admin_sessions s JOIN members m ON m.id = s.member_id WHERE s.token_hash = ?`,
    )
    .bind(tokenHash)
    .first<MemberRow & { session_id: string; session_email: string; expires_at: number; revoked_at: number | null; last_seen_at: number }>();
  const now = deps.now();
  if (!row || row.revoked_at !== null || row.expires_at <= now) return null;
  if (row.status !== 'active' || row.role !== 'admin' || row.email !== row.session_email) return null;
  if (identityEmail !== null && identityEmail !== row.session_email) return null;
  if (now - row.last_seen_at > LAST_SEEN_RESOLUTION_MS) {
    await deps.db.prepare('UPDATE admin_sessions SET last_seen_at = ? WHERE id = ?').bind(now, row.session_id).run();
  }
  return { member: toMember(row), sessionId: row.session_id, sessionEmail: row.session_email, tokenHash, expiresAt: row.expires_at };
}

export async function revokeAdminSession(deps: Deps, ctx: AdminContext): Promise<void> {
  const now = deps.now();
  const auditId = newId('aud');
  await deps.db.batch([
    deps.db
      .prepare("INSERT INTO audit_log (id, at, actor, action, subject, detail) SELECT ?, ?, ?, 'admin.signed_out', id, NULL FROM admin_sessions WHERE id = ? AND revoked_at IS NULL")
      .bind(auditId, now, ctx.member.id, ctx.sessionId),
    deps.db.prepare('UPDATE admin_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM audit_log WHERE id = ?)').bind(now, ctx.sessionId, auditId),
  ]);
}
