import { sha256Hex } from '../crypto.ts';
import type { Deps } from '../deps.ts';
import { HttpError } from '../http.ts';

export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
const LAST_SEEN_RESOLUTION_MS = 5 * 60_000;
const SESSION_TOKEN = /^pbs_[A-Za-z0-9_-]{43}$/;

export type Member = {
  id: string;
  email: string;
  displayName: string | null;
  role: 'admin' | 'listener';
  status: 'active' | 'revoked';
  createdAt: number;
};

export type AuthContext = { member: Member; sessionId: string };

export type MemberRow = {
  id: string;
  email: string;
  display_name: string | null;
  role: 'admin' | 'listener';
  status: 'active' | 'revoked';
  created_at: number;
};

export function toMember(row: MemberRow): Member {
  return { id: row.id, email: row.email, displayName: row.display_name, role: row.role, status: row.status, createdAt: row.created_at };
}

/**
 * Authenticates a bearer session and re-checks membership on every call.
 * Throws 401 for missing/unknown/expired/revoked sessions and 403 when the
 * member is no longer active.
 */
export async function authenticate(deps: Deps, request: Request): Promise<AuthContext> {
  const header = request.headers.get('authorization') ?? '';
  const match = /^Bearer (\S+)$/.exec(header);
  if (!match || !SESSION_TOKEN.test(match[1]!)) throw new HttpError(401, 'unauthenticated');
  const now = deps.now();
  const row = await deps.db
    .prepare(
      `SELECT s.id AS session_id, s.expires_at, s.revoked_at, s.last_seen_at,
              m.id, m.email, m.display_name, m.role, m.status, m.created_at
       FROM sessions s JOIN members m ON m.id = s.member_id
       WHERE s.token_hash = ?`,
    )
    .bind(await sha256Hex(match[1]!))
    .first<MemberRow & { session_id: string; expires_at: number; revoked_at: number | null; last_seen_at: number }>();
  if (!row || row.revoked_at !== null || row.expires_at <= now) throw new HttpError(401, 'unauthenticated');
  if (row.status !== 'active') throw new HttpError(403, 'membership_inactive');
  if (now - row.last_seen_at > LAST_SEEN_RESOLUTION_MS) {
    await deps.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').bind(now, row.session_id).run();
  }
  return { member: toMember(row), sessionId: row.session_id };
}

export async function revokeSession(deps: Deps, sessionId: string): Promise<void> {
  await deps.db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').bind(deps.now(), sessionId).run();
}

export async function revokeAllSessions(db: D1Database, memberId: string, now: number): Promise<number> {
  const result = await db.prepare('UPDATE sessions SET revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL').bind(now, memberId).run();
  return result.meta.changes ?? 0;
}
