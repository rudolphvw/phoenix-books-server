/**
 * Member book requests: a listener asks for a title to be added to the shared
 * library. A member sees and manages only their own requests; admins triage
 * them elsewhere (the admin console). Member ids, dedupe keys and other
 * members' requests are never returned. Audit rows carry ids only, no free text.
 *
 * Limits: at most MAX_ACTIVE_REQUESTS open/planned requests per member
 * (enforced inside the INSERT, so concurrent creations cannot overshoot), and
 * REQUEST_CREATE_LIMIT creation attempts per member per hour. An identical
 * active request (same normalised title + author) is returned as a duplicate
 * instead of creating a second row; the partial unique index
 * book_requests_one_active backs this when two creations race.
 */
import type { AuthContext } from './auth/sessions.ts';
import { newId } from './crypto.ts';
import type { Deps } from './deps.ts';
import { HttpError, ID_PATTERN, onlyFields } from './http.ts';
import { hit, type Limit } from './ratelimit.ts';

export const MAX_ACTIVE_REQUESTS = 20;
export const MAX_LISTED_REQUESTS = 100;
export const REQUEST_CREATE_LIMIT: Limit = { name: 'request_member', max: 10, windowMs: 60 * 60_000 };

export type RequestStatus = 'open' | 'planned' | 'added' | 'declined' | 'withdrawn';

type RequestRow = {
  id: string;
  title: string;
  author: string;
  note: string;
  status: RequestStatus;
  admin_note: string;
  visible_book_id: string | null;
  created_at: number;
  updated_at: number;
};

// C0/C1 controls, plus bidi embedding/override/isolate controls that could disguise text in the console.
const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/;
const FORBIDDEN_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/;

// `bookId` is exposed only while the linked book is published (members cannot see other books).
const SELECT_REQUEST = `SELECT r.id, r.title, r.author, r.note, r.status, r.admin_note, r.created_at, r.updated_at,
  CASE WHEN b.status = 'published' THEN r.book_id ELSE NULL END AS visible_book_id
  FROM book_requests r LEFT JOIN books b ON b.id = r.book_id`;

function toRequest(row: RequestRow) {
  return {
    id: row.id,
    title: row.title,
    author: row.author,
    note: row.note,
    status: row.status,
    adminNote: row.admin_note,
    bookId: row.visible_book_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function textField(body: Record<string, unknown>, key: string, max: number, required: boolean, multiline = false): string {
  const value = body[key];
  if (value === undefined || value === null) {
    if (required) throw new HttpError(400, 'invalid_field', { field: key });
    return '';
  }
  if (typeof value !== 'string') throw new HttpError(400, 'invalid_field', { field: key });
  const text = (multiline ? value.replace(/\r\n/g, '\n') : value).trim();
  if ((required && text.length === 0) || text.length > max || (multiline ? FORBIDDEN_EXCEPT_NEWLINE : FORBIDDEN).test(text)) {
    throw new HttpError(400, 'invalid_field', { field: key });
  }
  return text;
}

/**
 * Normalised (NFC, trimmed, lower-cased, inner whitespace collapsed) title and author, encoded as
 * a JSON pair so a "|" inside either field cannot make two different requests share a key.
 * Never shown.
 */
export function dedupeKey(title: string, author: string): string {
  const norm = (s: string) => s.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');
  return JSON.stringify([norm(title), norm(author)]);
}

async function findActiveDuplicate(deps: Deps, memberId: string, key: string) {
  return deps.db
    .prepare(`${SELECT_REQUEST} WHERE r.member_id = ? AND r.dedupe_key = ? AND r.status IN ('open', 'planned')`)
    .bind(memberId, key)
    .first<RequestRow>();
}

/** POST /v1/requests {title, author?, note?} */
export async function createRequest(deps: Deps, auth: AuthContext, body: Record<string, unknown>): Promise<{ status: 200 | 201; body: unknown }> {
  onlyFields(body, ['title', 'author', 'note']);
  const title = textField(body, 'title', 200, true);
  const author = textField(body, 'author', 200, false);
  const note = textField(body, 'note', 1000, false, true);
  const memberId = auth.member.id;
  const key = dedupeKey(title, author);
  const now = deps.now();

  if (!(await hit(deps.db, deps.config.pepper, REQUEST_CREATE_LIMIT, memberId, now))) throw new HttpError(429, 'rate_limited');

  const id = newId('req');
  // One transaction: the insert happens only while the member is under the active cap, and is
  // skipped (not an error) when an identical active request already exists. The audit row is
  // written only if the request row was.
  const [insert] = await deps.db.batch([
    deps.db
      .prepare(
        `INSERT INTO book_requests (id, member_id, title, author, note, dedupe_key, status, admin_note, book_id, created_at, updated_at, resolved_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, 'open', '', NULL, ?7, ?7, NULL
         WHERE (SELECT COUNT(*) FROM book_requests WHERE member_id = ?2 AND status IN ('open', 'planned')) < ?8
         ON CONFLICT DO NOTHING`,
      )
      .bind(id, memberId, title, author, note, key, now, MAX_ACTIVE_REQUESTS),
    deps.db
      .prepare(
        `INSERT INTO audit_log (id, at, actor, action, subject, detail)
         SELECT ?1, ?2, ?3, 'request.created', ?4, NULL WHERE EXISTS (SELECT 1 FROM book_requests WHERE id = ?4)`,
      )
      .bind(newId('aud'), now, memberId, id),
  ]);
  if ((insert!.meta.changes ?? 0) === 1) {
    const row = await deps.db.prepare(`${SELECT_REQUEST} WHERE r.id = ?`).bind(id).first<RequestRow>();
    return { status: 201, body: { request: toRequest(row!) } };
  }
  // Nothing inserted: an identical active request (including one created by a racing call) wins
  // over the cap, so retries stay idempotent.
  const duplicate = await findActiveDuplicate(deps, memberId, key);
  if (duplicate) return { status: 200, body: { request: toRequest(duplicate), duplicate: true } };
  throw new HttpError(409, 'too_many_open_requests', { limit: MAX_ACTIVE_REQUESTS });
}

/** GET /v1/requests: the caller's own requests, newest first. */
export async function listRequests(deps: Deps, auth: AuthContext) {
  const rows = await deps.db
    .prepare(`${SELECT_REQUEST} WHERE r.member_id = ? ORDER BY r.created_at DESC, r.id DESC LIMIT ?`)
    .bind(auth.member.id, MAX_LISTED_REQUESTS)
    .all<RequestRow>();
  return { items: rows.results.map(toRequest) };
}

/** DELETE /v1/requests/:id: withdraws the caller's own open request. */
export async function withdrawRequest(deps: Deps, auth: AuthContext, requestId: string) {
  if (!ID_PATTERN.test(requestId)) throw new HttpError(404, 'not_found');
  const memberId = auth.member.id;
  const now = deps.now();
  // One transaction. changes() is the row count of the UPDATE just before it in the batch, so the
  // audit row is written only by the call that performed the withdrawal.
  const [update] = await deps.db.batch([
    deps.db
      .prepare("UPDATE book_requests SET status = 'withdrawn', resolved_at = ?1, updated_at = ?1 WHERE id = ?2 AND member_id = ?3 AND status = 'open'")
      .bind(now, requestId, memberId),
    deps.db
      .prepare(
        `INSERT INTO audit_log (id, at, actor, action, subject, detail)
         SELECT ?1, ?2, ?3, 'request.withdrawn', ?4, NULL
         WHERE changes() = 1
           AND EXISTS (SELECT 1 FROM book_requests WHERE id = ?4 AND member_id = ?3 AND status = 'withdrawn' AND updated_at = ?2)`,
      )
      .bind(newId('aud'), now, memberId, requestId),
  ]);
  const row = await deps.db.prepare(`${SELECT_REQUEST} WHERE r.id = ? AND r.member_id = ?`).bind(requestId, memberId).first<RequestRow>();
  // Someone else's request and an unknown id get the same answer.
  if (!row) throw new HttpError(404, 'not_found');
  if ((update!.meta.changes ?? 0) !== 1) throw new HttpError(409, 'request_not_open', { status: row.status });
  return { request: toRequest(row) };
}
