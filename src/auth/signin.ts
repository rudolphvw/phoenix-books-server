/**
 * Email-code sign-in and invitation redemption.
 *
 * Flow (no public registration):
 *   POST /v1/auth/email/start  { email, invitationToken? }
 *     A code is created and sent only if the email belongs to an ACTIVE member,
 *     or the supplied invitation token is valid for exactly that email. The
 *     response is identical either way (202), so callers cannot enumerate
 *     members or invitations.
 *   POST /v1/auth/email/verify { email, code }
 *     All failures return the same 401 invalid_code. A correct code is consumed
 *     exactly once; then either the existing active member gets a session, or
 *     the invitation bound to the challenge is redeemed atomically together with
 *     member creation.
 */
import { auditStatement } from '../audit.ts';
import { digestsEqual, hmacHex, newId, newOpaqueToken, numericCode, sha256Hex } from '../crypto.ts';
import type { Deps } from '../deps.ts';
import { EmailDeliveryError, EmailNotConfiguredError, normalizeEmail } from '../email.ts';
import { HttpError } from '../http.ts';
import { hit, LIMITS } from '../ratelimit.ts';
import { SESSION_TTL_MS, toMember, type Member, type MemberRow } from './sessions.ts';

export const CODE_DIGITS = 6;
export const CODE_TTL_MS = 10 * 60_000;
export const CODE_MAX_ATTEMPTS = 5;
export const RESEND_COOLDOWN_MS = 30_000;
export const INVITATION_TOKEN = /^pbi_[A-Za-z0-9_-]{43}$/;

type ChallengeRow = {
  id: string;
  email: string;
  code_hash: string;
  invitation_id: string | null;
  created_at: number;
  expires_at: number;
  attempts: number;
  max_attempts: number;
};

function codeDigest(deps: Deps, challengeId: string, email: string, code: string): Promise<string> {
  return hmacHex(deps.config.pepper, `otp|${challengeId}|${email}|${code}`);
}

export type StartResult = { status: 'code_sent_if_eligible'; expiresInSec: number };

export async function startSignIn(deps: Deps, input: { email: unknown; invitationToken: unknown; ip: string }): Promise<StartResult> {
  const email = normalizeEmail(input.email);
  if (!email) throw new HttpError(400, 'invalid_email');
  if (input.invitationToken !== undefined && input.invitationToken !== null && typeof input.invitationToken !== 'string') {
    throw new HttpError(400, 'invalid_field', { field: 'invitationToken' });
  }
  // Fail closed before any eligibility work, so the answer does not depend on the email.
  if (deps.email.kind === 'unconfigured') throw new HttpError(503, 'email_unavailable');

  const now = deps.now();
  if (!(await hit(deps.db, deps.config.pepper, LIMITS.startPerIp, input.ip, now))) throw new HttpError(429, 'rate_limited');
  if (!(await hit(deps.db, deps.config.pepper, LIMITS.startPerEmail, email, now))) throw new HttpError(429, 'rate_limited');

  const neutral: StartResult = { status: 'code_sent_if_eligible', expiresInSec: CODE_TTL_MS / 1000 };
  const eligibility = await resolveEligibility(deps, email, typeof input.invitationToken === 'string' ? input.invitationToken : null, now);
  if (!eligibility.eligible) {
    // Comparable crypto work on the ineligible path (residual timing differences are documented).
    await codeDigest(deps, 'none', email, '000000');
    return neutral;
  }

  const recent = await deps.db
    .prepare('SELECT created_at FROM auth_challenges WHERE email = ? AND consumed_at IS NULL AND superseded_at IS NULL ORDER BY created_at DESC LIMIT 1')
    .bind(email)
    .first<{ created_at: number }>();
  if (recent && now - recent.created_at < RESEND_COOLDOWN_MS) return neutral;

  const challengeId = newId('chl');
  // The app-review account (config REVIEW_SIGNIN_*) gets its fixed code and no email; everything
  // else about the challenge (expiry, attempts, supersession, rate limits) is unchanged.
  const review = await reviewCodeFor(deps, email);
  if (review === null && deps.email.kind === 'none') {
    // EMAIL_TRANSPORT=none (demo server): only the review account may sign in. No challenge is
    // stored for anyone else, so there is nothing to guess; the answer stays the neutral 202.
    await codeDigest(deps, challengeId, email, '000000');
    return neutral;
  }
  const code = review ?? numericCode(CODE_DIGITS);
  const expiresAt = now + CODE_TTL_MS;
  await deps.db.batch([
    // Only the newest code is valid; requesting a new one invalidates older ones.
    deps.db.prepare('UPDATE auth_challenges SET superseded_at = ? WHERE email = ? AND consumed_at IS NULL AND superseded_at IS NULL').bind(now, email),
    deps.db
      .prepare('INSERT INTO auth_challenges (id, email, code_hash, invitation_id, created_at, expires_at, max_attempts) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(challengeId, email, await codeDigest(deps, challengeId, email, code), eligibility.invitationId, now, expiresAt, CODE_MAX_ATTEMPTS),
  ]);

  if (review !== null) {
    deps.log('review_signin_challenge', {});
    return neutral;
  }

  // Delivery runs after the response, so the answer (and its status) is the same
  // whether the provider accepts, rejects, times out or is rate limited: a
  // provider failure is never an eligibility oracle. Operator logs carry only a
  // fixed transport name and an allowlisted failure code (no address, code or
  // provider body). "accepted" is the provider's acceptance, not inbox delivery.
  const transport = deps.email.kind;
  deps.defer(
    deps.email.sendSignInCode({ to: email, code, expiresAt, idempotencyKey: `pb-signin-${challengeId}` }).then(
      () => deps.log('email_provider_accepted', { transport }),
      (error: unknown) => {
        const reason = error instanceof EmailNotConfiguredError ? 'not_configured' : error instanceof EmailDeliveryError ? error.code : 'provider_error';
        deps.log('email_send_failed', { transport, reason, retryable: error instanceof EmailDeliveryError ? error.retryable : false });
      },
    ),
  );
  return neutral;
}

/**
 * The fixed review code, only for the configured address and only while it is (or is about to
 * become, by invitation) a listener. An admin address never gets a fixed code, so configuring the
 * owner's email by mistake cannot turn the admin account into a fixed-code account.
 */
async function reviewCodeFor(deps: Deps, email: string): Promise<string | null> {
  const review = deps.config.reviewSignIn;
  if (!review || review.email !== email) return null;
  const member = await deps.db.prepare('SELECT role FROM members WHERE email = ?').bind(email).first<{ role: string }>();
  if (member && member.role !== 'listener') return null;
  return review.code;
}

async function resolveEligibility(deps: Deps, email: string, invitationToken: string | null, now: number): Promise<{ eligible: true; invitationId: string | null } | { eligible: false }> {
  const member = await deps.db.prepare('SELECT status FROM members WHERE email = ?').bind(email).first<{ status: string }>();
  if (member) return member.status === 'active' ? { eligible: true, invitationId: null } : { eligible: false };
  if (!invitationToken || !INVITATION_TOKEN.test(invitationToken)) return { eligible: false };
  const invitation = await deps.db
    .prepare('SELECT id FROM invitations WHERE token_hash = ? AND email = ? AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?')
    .bind(await sha256Hex(invitationToken), email, now)
    .first<{ id: string }>();
  return invitation ? { eligible: true, invitationId: invitation.id } : { eligible: false };
}

export type VerifyResult = { sessionToken: string; expiresAt: number; member: Member; redeemedInvitation: boolean };

const INVALID = () => new HttpError(401, 'invalid_code');

export async function verifySignIn(deps: Deps, input: { email: unknown; code: unknown; ip: string }): Promise<VerifyResult> {
  const email = normalizeEmail(input.email);
  if (!email) throw new HttpError(400, 'invalid_email');
  if (typeof input.code !== 'string' || !new RegExp(`^\\d{${CODE_DIGITS}}$`).test(input.code)) throw new HttpError(400, 'invalid_code_format');
  const now = deps.now();
  if (!(await hit(deps.db, deps.config.pepper, LIMITS.verifyPerIp, input.ip, now))) throw new HttpError(429, 'rate_limited');
  if (!(await hit(deps.db, deps.config.pepper, LIMITS.verifyPerEmail, email, now))) throw new HttpError(429, 'rate_limited');

  // EMAIL_TRANSPORT=none: only the configured review address can ever complete a sign-in, even if
  // a challenge for another address exists (for example from before the switch to none).
  if (deps.email.kind === 'none' && deps.config.reviewSignIn?.email !== email) {
    await codeDigest(deps, 'none', email, input.code);
    throw INVALID();
  }

  const challenge = await deps.db
    .prepare('SELECT * FROM auth_challenges WHERE email = ? AND consumed_at IS NULL AND superseded_at IS NULL ORDER BY created_at DESC LIMIT 1')
    .bind(email)
    .first<ChallengeRow>();
  if (!challenge) {
    await codeDigest(deps, 'none', email, input.code);
    throw INVALID();
  }

  // Count the attempt atomically BEFORE comparing, so parallel guesses cannot exceed the limit.
  const counted = await deps.db
    .prepare(
      `UPDATE auth_challenges SET attempts = attempts + 1
       WHERE id = ? AND attempts < max_attempts AND consumed_at IS NULL AND superseded_at IS NULL AND expires_at > ?
       RETURNING attempts`,
    )
    .bind(challenge.id, now)
    .first<{ attempts: number }>();
  if (!counted) throw INVALID();

  const digest = await codeDigest(deps, challenge.id, email, input.code);
  if (!digestsEqual(digest, challenge.code_hash)) throw INVALID();

  // A challenge whose code is the fixed review code may only ever sign in a listener, even if the
  // member's role changed after the code was requested (checked again inside the transaction).
  const review = deps.config.reviewSignIn;
  const reviewChallenge = review !== null && review.email === email && digestsEqual(digest, await codeDigest(deps, challenge.id, email, review.code));
  return completeSignIn(deps, { challengeId: challenge.id, email, invitationId: challenge.invitation_id, listenerOnly: reviewChallenge }, now);
}

type Completion = { challengeId: string; email: string; invitationId: string | null; listenerOnly?: boolean };

/**
 * Completes a verified sign-in in ONE D1 batch (one SQL transaction):
 *
 *   1. consume the challenge, recording this request's unique verification id
 *      (only an unconsumed, unsuperseded, unexpired challenge for this email);
 *   2. invitation path only: redeem the invitation (unredeemed, unrevoked,
 *      unexpired, same email, no member with this email yet), create the
 *      member and preferences;
 *   3. insert the session (hashed token) for an ACTIVE member;
 *   4. write the audit record;
 *   5. insert the sign_in_completions guard row, whose CHECK requires that the
 *      session from step 3 exists.
 *
 * Every write after step 1 is conditioned on step 1 having been won by this
 * verification id. If any condition is unmet or any statement fails, step 5
 * (or the failing statement) aborts the batch and D1 rolls back ALL of it: no
 * consumed code, redeemed invitation, member or session is left behind, so an
 * operational failure can be retried with the same code (attempt limits still
 * apply). A lost response cannot be replayed into another session: the code
 * is consumed by the successful transaction, and recovery is a fresh code.
 */
export async function completeSignIn(deps: Deps, c: Completion, now: number, allowRetryAsMember = true): Promise<VerifyResult> {
  const db = deps.db;
  const existing = await db
    .prepare('SELECT id, email, display_name, role, status, created_at FROM members WHERE email = ?')
    .bind(c.email)
    .first<MemberRow>();
  if (existing && existing.status !== 'active') throw new HttpError(403, 'membership_inactive');
  if (!existing && !c.invitationId) throw new HttpError(403, 'invitation_required');
  if (c.listenerOnly && existing && existing.role !== 'listener') throw INVALID();

  const verificationId = newId('ver');
  const sessionId = newId('ses');
  const sessionToken = newOpaqueToken('pbs_');
  const sessionHash = await sha256Hex(sessionToken);
  const expiresAt = now + SESSION_TTL_MS;
  const won = '{{WON}}';
  // Replaces {{WON}} with "this verification consumed the challenge", using the
  // two parameters appended after the statement's own binds.
  const guarded = (sql: string, ...binds: unknown[]) => {
    const n = binds.length;
    const guard = `EXISTS (SELECT 1 FROM auth_challenges WHERE id = ?${n + 1} AND consumed_by = ?${n + 2})`;
    return db.prepare(sql.replaceAll(won, guard)).bind(...binds, c.challengeId, verificationId);
  };

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE auth_challenges SET consumed_at = ?1, consumed_by = ?2
         WHERE id = ?3 AND email = ?4 AND consumed_at IS NULL AND superseded_at IS NULL AND expires_at > ?1`,
      )
      .bind(now, verificationId, c.challengeId, c.email),
  ];

  let memberId: string;
  if (existing) {
    memberId = existing.id;
  } else {
    memberId = newId('mem');
    statements.push(
      guarded(
        `UPDATE invitations SET redeemed_at = ?1, redeemed_member_id = ?2
         WHERE id = ?3 AND email = ?4 AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?1
           AND NOT EXISTS (SELECT 1 FROM members WHERE email = ?4) AND ${won}`,
        now,
        memberId,
        c.invitationId,
        c.email,
      ),
      guarded(
        `INSERT INTO members (id, email, display_name, role, status, created_via, invitation_id, created_at, updated_at)
         SELECT ?1, ?2, NULL, i.role, 'active', 'invitation', i.id, ?3, ?3 FROM invitations i
         WHERE i.id = ?4 AND i.redeemed_member_id = ?1 AND ${won}`,
        memberId,
        c.email,
        now,
        c.invitationId,
      ),
      guarded(`INSERT INTO notification_preferences (member_id, new_titles, updated_at) SELECT id, 1, ?2 FROM members WHERE id = ?1 AND ${won}`, memberId, now),
    );
  }
  statements.push(
    guarded(
      `INSERT INTO sessions (id, token_hash, member_id, created_at, expires_at, last_seen_at)
       SELECT ?1, ?2, m.id, ?3, ?4, ?3 FROM members m
       WHERE m.id = ?5 AND m.email = ?6 AND m.status = 'active'${c.listenerOnly ? " AND m.role = 'listener'" : ''} AND ${won}`,
      sessionId,
      sessionHash,
      now,
      expiresAt,
      memberId,
      c.email,
    ),
    guarded(
      `INSERT INTO audit_log (id, at, actor, action, subject, detail)
       SELECT ?1, ?2, member_id, ?3, ?4, NULL FROM sessions WHERE id = ?5 AND ${won}`,
      newId('aud'),
      now,
      existing ? 'session.created' : 'invitation.redeemed',
      existing ? memberId : c.invitationId,
      sessionId,
    ),
    // Transaction guard: CHECK fails (whole batch rolls back) unless this verification's session exists.
    guarded(
      `INSERT INTO sign_in_completions (verification_id, challenge_id, member_id, session_id, redeemed_invitation_id, created_at)
       VALUES (?1, ?2,
         (SELECT member_id FROM sessions WHERE id = ?3 AND ${won}),
         (SELECT id FROM sessions WHERE id = ?3 AND ${won}),
         (SELECT id FROM invitations WHERE id = ?4 AND redeemed_member_id = ?5),
         ?6)`,
      verificationId,
      c.challengeId,
      sessionId,
      c.invitationId,
      memberId,
      now,
    ),
  );

  try {
    await db.batch(statements);
  } catch {
    return recoverFromFailedCompletion(deps, c, now, existing !== null, allowRetryAsMember);
  }

  const member: Member = existing ? toMember(existing) : { id: memberId, email: c.email, displayName: null, role: 'listener', status: 'active', createdAt: now };
  return { sessionToken, expiresAt, member, redeemedInvitation: !existing };
}

/** The batch rolled back. Work out why without leaking more than the caller already proved. */
async function recoverFromFailedCompletion(deps: Deps, c: Completion, now: number, wasMember: boolean, allowRetryAsMember: boolean): Promise<VerifyResult> {
  const challenge = await deps.db
    .prepare('SELECT consumed_at, superseded_at, expires_at FROM auth_challenges WHERE id = ?')
    .bind(c.challengeId)
    .first<{ consumed_at: number | null; superseded_at: number | null; expires_at: number }>();
  // Another verification won, or the code was superseded/expired meanwhile.
  if (!challenge || challenge.consumed_at !== null || challenge.superseded_at !== null || challenge.expires_at <= now) throw INVALID();
  const member = await deps.db.prepare('SELECT status, role FROM members WHERE email = ?').bind(c.email).first<{ status: string; role: string }>();
  if (member && member.status !== 'active') throw new HttpError(403, 'membership_inactive');
  if (c.listenerOnly && member && member.role !== 'listener') throw INVALID();
  if (!wasMember && member && allowRetryAsMember) {
    // A parallel redemption for this email created the member first; this verified email is that member.
    return completeSignIn(deps, c, now, false);
  }
  if (!wasMember && c.invitationId) {
    const invitation = await deps.db
      .prepare('SELECT 1 FROM invitations WHERE id = ? AND email = ? AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?')
      .bind(c.invitationId, c.email, now)
      .first();
    if (!invitation) throw new HttpError(409, 'invitation_unavailable');
  }
  // Operational failure: everything rolled back, so retrying with the same code is safe.
  deps.log('sign_in_completion_failed', { retryable: true });
  throw new HttpError(503, 'sign_in_unavailable_retry');
}
