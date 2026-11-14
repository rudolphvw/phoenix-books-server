/**
 * Trusted operator actions: bootstrap the first admin, invitations, member
 * revocation and roles. These are NOT exposed over HTTP. They run from the
 * local operator CLI (scripts/ops.ts) against local D1 state, and from tests.
 * A future admin web surface must require BOTH application admin auth and
 * verified Cloudflare Access before calling them.
 */
import { auditStatement } from '../audit.ts';
import { revokeAllSessions } from '../auth/sessions.ts';
import { newId, newOpaqueToken, sha256Hex } from '../crypto.ts';
import { normalizeEmail } from '../email.ts';

export class OperatorError extends Error {}

export const DEFAULT_INVITE_TTL_MS = 7 * 24 * 60 * 60_000;
export const MAX_INVITE_TTL_MS = 30 * 24 * 60 * 60_000;

/** Creates the first admin. Refuses if any admin already exists or the email is taken. */
export async function bootstrapAdmin(db: D1Database, rawEmail: string, now: number): Promise<{ memberId: string; email: string }> {
  const email = normalizeEmail(rawEmail);
  if (!email) throw new OperatorError('invalid email');
  const admin = await db.prepare("SELECT 1 FROM members WHERE role = 'admin'").first();
  if (admin) throw new OperatorError('an admin already exists; bootstrap is only for the first admin');
  const memberId = newId('mem');
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO members (id, email, display_name, role, status, created_via, created_at, updated_at)
         SELECT ?1, ?2, NULL, 'admin', 'active', 'operator_bootstrap', ?3, ?3
         WHERE NOT EXISTS (SELECT 1 FROM members WHERE role = 'admin') AND NOT EXISTS (SELECT 1 FROM members WHERE email = ?2)`,
      )
      .bind(memberId, email, now),
    db.prepare('INSERT INTO notification_preferences (member_id, new_titles, updated_at) SELECT id, 1, ?2 FROM members WHERE id = ?1').bind(memberId, now),
    db.prepare("INSERT INTO audit_log (id, at, actor, action, subject, detail) SELECT ?1, ?2, 'operator', 'member.bootstrap_admin', ?3, NULL FROM members WHERE id = ?3").bind(newId('aud'), now, memberId),
  ]);
  if ((results[0]!.meta.changes ?? 0) !== 1) throw new OperatorError('bootstrap refused: admin exists or email already registered');
  return { memberId, email };
}

/**
 * Creates an email-bound, single-use, expiring invitation. The raw token is
 * returned ONCE for the operator to deliver; only its SHA-256 is stored.
 */
export async function createInvitation(
  db: D1Database,
  input: { email: string; invitedBy: string | null; ttlMs?: number },
  now: number,
): Promise<{ invitationId: string; email: string; token: string; expiresAt: number }> {
  const email = normalizeEmail(input.email);
  if (!email) throw new OperatorError('invalid email');
  const ttl = input.ttlMs ?? DEFAULT_INVITE_TTL_MS;
  if (!Number.isFinite(ttl) || ttl < 60_000 || ttl > MAX_INVITE_TTL_MS) throw new OperatorError('invitation lifetime must be between 1 minute and 30 days');
  if (input.invitedBy) {
    const inviter = await db.prepare("SELECT 1 FROM members WHERE id = ? AND role = 'admin' AND status = 'active'").bind(input.invitedBy).first();
    if (!inviter) throw new OperatorError('inviter must be an active admin');
  }
  const member = await db.prepare('SELECT status FROM members WHERE email = ?').bind(email).first<{ status: string }>();
  if (member) throw new OperatorError(`a member with this email already exists (status ${member.status})`);

  const invitationId = newId('inv');
  const token = newOpaqueToken('pbi_');
  const expiresAt = now + ttl;
  await db.batch([
    db
      .prepare('INSERT INTO invitations (id, email, token_hash, role, invited_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(invitationId, email, await sha256Hex(token), 'listener', input.invitedBy, now, expiresAt),
    auditStatement(db, now, input.invitedBy ?? 'operator', 'invitation.created', invitationId, { expiresAt }),
  ]);
  return { invitationId, email, token, expiresAt };
}

/**
 * Options for console callers. `actor` is the audit actor (an admin member id; default
 * 'operator'). `keepAnotherActiveAdmin` adds the atomic guard that at least one OTHER active
 * admin remains (two admins removing each other at once cannot leave zero).
 *
 * Console path (any option given): ONE D1 batch, all or nothing. Its first statement inserts
 * the audit row only if the precondition holds (state change applies, guard satisfied); every
 * following write is conditioned on that exact audit row existing. So the change, its audit
 * record and the required session/grant revocations commit together or not at all: an audit
 * failure rolls back the change, and a refused or no-op action writes nothing. Console sessions
 * of a member end on any role or status change through the members trigger in migration 0007.
 *
 * Without options, the operator CLI behaviour is unchanged.
 */
export type ActorOptions = { actor?: string; keepAnotherActiveAdmin?: boolean };

const OTHER_ACTIVE_ADMIN = "EXISTS (SELECT 1 FROM members o WHERE o.role = 'admin' AND o.status = 'active' AND o.id <> ?)";

function consolePath(opts: ActorOptions): boolean {
  return opts.actor !== undefined || opts.keepAnotherActiveAdmin === true;
}

/**
 * The guard statement: inserts the audit row from `fromSql` (a FROM ... WHERE clause that holds
 * only when the change will apply). Returns the statement and the audit id later writes test.
 */
export function guardAudit(db: D1Database, now: number, actor: string, action: string, subjectSql: string, fromSql: string, binds: unknown[], detail?: Record<string, unknown>): { statement: D1PreparedStatement; auditId: string } {
  const auditId = newId('aud');
  return {
    auditId,
    statement: db
      .prepare(`INSERT INTO audit_log (id, at, actor, action, subject, detail) SELECT ?, ?, ?, ?, ${subjectSql}, ? ${fromSql}`)
      .bind(auditId, now, actor, action, detail ? JSON.stringify(detail) : null, ...binds),
  };
}

async function guardedBatch(db: D1Database, guard: { statement: D1PreparedStatement; auditId: string }, writes: (exists: string) => D1PreparedStatement[]): Promise<boolean> {
  const results = await db.batch([guard.statement, ...writes(guard.auditId)]);
  return (results[0]!.meta.changes ?? 0) === 1;
}

export const GUARD = 'EXISTS (SELECT 1 FROM audit_log WHERE id = ?)';

export async function revokeInvitation(db: D1Database, invitationId: string, now: number, opts: ActorOptions = {}): Promise<boolean> {
  if (consolePath(opts)) {
    const guard = guardAudit(db, now, opts.actor ?? 'operator', 'invitation.revoked', 'id', 'FROM invitations WHERE id = ? AND redeemed_at IS NULL AND revoked_at IS NULL', [invitationId]);
    return guardedBatch(db, guard, (g) => [db.prepare(`UPDATE invitations SET revoked_at = ? WHERE id = ? AND redeemed_at IS NULL AND revoked_at IS NULL AND ${GUARD}`).bind(now, invitationId, g)]);
  }
  const [result] = await db.batch([
    db.prepare('UPDATE invitations SET revoked_at = ? WHERE id = ? AND redeemed_at IS NULL AND revoked_at IS NULL').bind(now, invitationId),
    auditStatement(db, now, 'operator', 'invitation.revoked', invitationId),
  ]);
  return (result!.meta.changes ?? 0) === 1;
}

/** Revokes a member: status, all sessions and outstanding media grants, immediately. */
export async function revokeMember(db: D1Database, memberId: string, now: number, opts: ActorOptions = {}): Promise<boolean> {
  if (consolePath(opts)) {
    const adminGuard = opts.keepAnotherActiveAdmin ? ` AND (role <> 'admin' OR ${OTHER_ACTIVE_ADMIN})` : '';
    const guard = guardAudit(db, now, opts.actor ?? 'operator', 'member.revoked', 'id', `FROM members WHERE id = ? AND status = 'active'${adminGuard}`, [memberId, ...(adminGuard ? [memberId] : [])]);
    return guardedBatch(db, guard, (g) => [
      db.prepare(`UPDATE members SET status = 'revoked', revoked_at = ?, updated_at = ? WHERE id = ? AND status = 'active' AND ${GUARD}`).bind(now, now, memberId, g),
      db.prepare(`DELETE FROM media_grants WHERE member_id = ? AND ${GUARD}`).bind(memberId, g),
      db.prepare(`UPDATE sessions SET revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL AND ${GUARD}`).bind(now, memberId, g),
    ]);
  }
  const [result] = await db.batch([
    db.prepare("UPDATE members SET status = 'revoked', revoked_at = ?, updated_at = ? WHERE id = ? AND status = 'active'").bind(now, now, memberId),
    db.prepare('DELETE FROM media_grants WHERE member_id = ?').bind(memberId),
    auditStatement(db, now, 'operator', 'member.revoked', memberId),
  ]);
  await revokeAllSessions(db, memberId, now);
  return (result!.meta.changes ?? 0) === 1;
}

export async function reinstateMember(db: D1Database, memberId: string, now: number, opts: ActorOptions = {}): Promise<boolean> {
  if (consolePath(opts)) {
    const guard = guardAudit(db, now, opts.actor ?? 'operator', 'member.reinstated', 'id', "FROM members WHERE id = ? AND status = 'revoked'", [memberId]);
    return guardedBatch(db, guard, (g) => [
      db.prepare(`UPDATE members SET status = 'active', revoked_at = NULL, updated_at = ? WHERE id = ? AND status = 'revoked' AND ${GUARD}`).bind(now, memberId, g),
    ]);
  }
  const [result] = await db.batch([
    db.prepare("UPDATE members SET status = 'active', revoked_at = NULL, updated_at = ? WHERE id = ? AND status = 'revoked'").bind(now, memberId),
    auditStatement(db, now, 'operator', 'member.reinstated', memberId),
  ]);
  return (result!.meta.changes ?? 0) === 1;
}

export async function setRole(db: D1Database, memberId: string, role: 'admin' | 'listener', now: number, opts: ActorOptions = {}): Promise<boolean> {
  if (role !== 'admin' && role !== 'listener') throw new OperatorError('invalid role');
  if (consolePath(opts)) {
    const adminGuard = opts.keepAnotherActiveAdmin ? ` AND (? = 'admin' OR status <> 'active' OR ${OTHER_ACTIVE_ADMIN})` : '';
    const guard = guardAudit(db, now, opts.actor ?? 'operator', 'member.role_set', 'id', `FROM members WHERE id = ? AND role <> ?${adminGuard}`, [memberId, role, ...(adminGuard ? [role, memberId] : [])], { role });
    return guardedBatch(db, guard, (g) => [db.prepare(`UPDATE members SET role = ?, updated_at = ? WHERE id = ? AND ${GUARD}`).bind(role, now, memberId, g)]);
  }
  const [result] = await db.batch([
    db.prepare('UPDATE members SET role = ?, updated_at = ? WHERE id = ?').bind(role, now, memberId),
    auditStatement(db, now, 'operator', 'member.role_set', memberId, { role }),
  ]);
  return (result!.meta.changes ?? 0) === 1;
}
