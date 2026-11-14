/**
 * Member self-service account deletion: `DELETE /v1/me` (docs/self-hosting.md#account-deletion).
 *
 * Required for store release (Apple guideline 5.1.1(v), Google Play account deletion). The
 * signed-in member permanently deletes their own account on THIS server, in one D1 batch (one SQL
 * transaction):
 *
 *   1. a guard audit row is inserted only while the member is still active, the calling session is
 *      still live and, for an admin, another active admin remains;
 *   2. every row that belongs to the member, or holds their email address, is deleted, each
 *      statement conditioned on that audit row existing;
 *   3. the member row itself is deleted last (D1 enforces the foreign keys, so children go first).
 *
 * If the guard does not hold, nothing is written. The audit row and older audit rows keep only the
 * member's random id (no email, name or other personal data), which nothing on the server can map
 * back to a person once the member row is gone.
 */
import { newId } from './crypto.ts';
import type { AuthContext } from './auth/sessions.ts';
import type { Deps } from './deps.ts';
import { HttpError, onlyFields } from './http.ts';

/** The exact value the request body must carry, so a stray or replayed call cannot delete. */
export const DELETE_CONFIRMATION = 'DELETE';

const OTHER_ACTIVE_ADMIN = "EXISTS (SELECT 1 FROM members o WHERE o.role = 'admin' AND o.status = 'active' AND o.id <> ?2)";
const GUARD = 'EXISTS (SELECT 1 FROM audit_log WHERE id = ?1)';

export async function deleteOwnAccount(deps: Deps, auth: AuthContext, body: Record<string, unknown>): Promise<{ deleted: true }> {
  onlyFields(body, ['confirm']);
  if (body.confirm !== DELETE_CONFIRMATION) throw new HttpError(400, 'confirmation_required', { field: 'confirm', expected: DELETE_CONFIRMATION });

  const db = deps.db;
  const memberId = auth.member.id;
  const email = auth.member.email;
  const now = deps.now();

  // Fast, readable refusal for the last admin. The guard below re-checks it inside the
  // transaction, so two admins deleting at the same moment cannot leave the server with none.
  if (auth.member.role === 'admin' && !(await hasOtherActiveAdmin(db, memberId))) throw lastAdmin();

  const auditId = newId('aud');
  // Every statement binds ?1 = audit id and ?2 = member id; ?3 = email where used.
  const write = (sql: string, ...extra: unknown[]) => db.prepare(sql).bind(auditId, memberId, ...extra);

  const statements: D1PreparedStatement[] = [
    write(
      `INSERT INTO audit_log (id, at, actor, action, subject, detail)
       SELECT ?1, ?3, ?2, 'member.account_deleted', ?2, json_object('role', m.role)
       FROM members m
       WHERE m.id = ?2 AND m.status = 'active'
         AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = ?4 AND s.member_id = ?2 AND s.revoked_at IS NULL AND s.expires_at > ?3)
         AND (m.role <> 'admin' OR ${OTHER_ACTIVE_ADMIN})`,
      now,
      auth.sessionId,
    ),
    // Downloads and devices.
    write(`DELETE FROM media_grants WHERE member_id = ?2 AND ${GUARD}`),
    write(`UPDATE push_installations SET reserved_session_id = NULL WHERE reserved_session_id IN (SELECT id FROM sessions WHERE member_id = ?2) AND ${GUARD}`),
    write(`DELETE FROM notification_deliveries WHERE member_id = ?2 AND ${GUARD}`),
    write(`DELETE FROM push_devices WHERE member_id = ?2 AND ${GUARD}`),
    // Listening data and preferences.
    write(`DELETE FROM progress WHERE member_id = ?2 AND ${GUARD}`),
    write(`DELETE FROM progress_device_seq WHERE member_id = ?2 AND ${GUARD}`),
    write(`DELETE FROM notification_preferences WHERE member_id = ?2 AND ${GUARD}`),
    // Book requests and announcement emails.
    write(`DELETE FROM book_requests WHERE member_id = ?2 AND ${GUARD}`),
    write(`DELETE FROM announcement_recipients WHERE member_id = ?2 AND ${GUARD}`),
    write(`DELETE FROM member_book_announcements WHERE member_id = ?2 AND ${GUARD}`),
    // Admin console sign-in state (admins only have any).
    write(`DELETE FROM admin_sign_in_completions WHERE session_id IN (SELECT id FROM admin_sessions WHERE member_id = ?2) AND ${GUARD}`),
    write(`DELETE FROM admin_sessions WHERE member_id = ?2 AND ${GUARD}`),
    write(`DELETE FROM admin_auth_challenges WHERE (member_id = ?2 OR email = ?3) AND ${GUARD}`, email),
    // App sign-in state: every session ends here, so the caller's token is dead immediately.
    write(`DELETE FROM sign_in_completions WHERE member_id = ?2 AND ${GUARD}`),
    write(`DELETE FROM sessions WHERE member_id = ?2 AND ${GUARD}`),
    write(`DELETE FROM auth_challenges WHERE email = ?3 AND ${GUARD}`, email),
    // Invitations addressed to this email (including the redeemed one). Rejoining needs a new one.
    write(`DELETE FROM invitations WHERE (email = ?3 OR redeemed_member_id = ?2) AND ${GUARD}`, email),
    // Local/test email sinks (always empty in production).
    write(`DELETE FROM dev_email_sink WHERE to_email = ?3 AND ${GUARD}`, email),
    write(`DELETE FROM dev_email_outbox WHERE to_email = ?3 AND ${GUARD}`, email),
    // Finally the member: email, display name, role and status.
    write(`DELETE FROM members WHERE id = ?2 AND ${GUARD}`),
  ];

  const results = await db.batch(statements);
  if ((results[0]!.meta.changes ?? 0) !== 1) {
    // Nothing was written. Explain why without guessing: a racing admin change, a session that
    // ended meanwhile, or a membership revoked meanwhile.
    const member = await db.prepare('SELECT role, status FROM members WHERE id = ?').bind(memberId).first<{ role: string; status: string }>();
    if (member && member.status !== 'active') throw new HttpError(403, 'membership_inactive');
    if (member && member.role === 'admin' && !(await hasOtherActiveAdmin(db, memberId))) throw lastAdmin();
    throw new HttpError(401, 'unauthenticated');
  }
  deps.log('account_deleted', { role: auth.member.role });
  return { deleted: true };
}

async function hasOtherActiveAdmin(db: D1Database, memberId: string): Promise<boolean> {
  const row = await db.prepare("SELECT 1 AS ok FROM members WHERE role = 'admin' AND status = 'active' AND id <> ? LIMIT 1").bind(memberId).first();
  return row !== null;
}

function lastAdmin(): HttpError {
  return new HttpError(409, 'last_admin');
}
