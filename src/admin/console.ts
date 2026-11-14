/**
 * Data layer of the admin console (/v1/admin/...). Every mutation goes through the reviewed
 * helpers in operator.ts / books.ts with the admin's member id as the audit actor, so their
 * atomic guards and audit rows stay. Listings never return token hashes, codes, session tokens,
 * push tokens or code/challenge rows.
 */
import { auditStatement } from '../audit.ts';
import { serverHost } from '../connect.ts';
import { newId } from '../crypto.ts';
import type { Deps } from '../deps.ts';
import { EmailDeliveryError, EmailNotConfiguredError } from '../email.ts';
import { HttpError, ID_PATTERN, onlyFields } from '../http.ts';
import { MediaSourceError } from '../storage.ts';
import { hit } from '../ratelimit.ts';
import { publishBook, unpublishBook, updateBookMetadata } from './books.ts';
import { createInvitation, guardAudit, OperatorError, reinstateMember, revokeInvitation, revokeMember, setRole } from './operator.ts';
import { emailQuota, reserveEmailQuota, unannouncedCount } from './announcements.ts';
import { emailAvailable, type AdminContext } from './session.ts';

const DAY_MS = 24 * 60 * 60_000;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;
const CONTROL_SINGLE_LINE = /[\u0000-\u001f\u007f]/;
const INVITES_PER_ADMIN = { name: 'admin_invites', max: 30, windowMs: 60 * 60_000 };
const COVER_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_COVER_BYTES = 5 * 1024 * 1024;

function requireId(value: string | undefined): string {
  if (!value || !ID_PATTERN.test(value)) throw new HttpError(404, 'not_found');
  return value;
}

function intParam(params: URLSearchParams, name: string, def: number, min: number, max: number): number {
  const raw = params.get(name);
  if (raw === null || raw === '') return def;
  if (!/^\d{1,15}$/.test(raw)) throw new HttpError(400, 'invalid_query', { field: name });
  const n = Number(raw);
  if (n < min || n > max) throw new HttpError(400, 'invalid_query', { field: name });
  return n;
}

// ---------------------------------------------------------------------------------------------
// Overview

export async function overview(deps: Deps) {
  const db = deps.db;
  const now = deps.now();
  const [members, invitations, books, requests, events, audit] = await db.batch([
    db.prepare("SELECT SUM(status = 'active') AS active, SUM(status = 'revoked') AS revoked, SUM(status = 'active' AND role = 'admin') AS admins FROM members"),
    db.prepare('SELECT COUNT(*) AS pending FROM invitations WHERE redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?').bind(now),
    db.prepare('SELECT status, COUNT(*) AS n FROM books GROUP BY status'),
    db.prepare("SELECT SUM(status = 'open') AS open, SUM(status = 'planned') AS planned FROM book_requests"),
    db.prepare("SELECT COUNT(*) AS pending FROM notification_events WHERE status = 'pending'"),
    db.prepare('SELECT a.id, a.at, a.actor, a.action, a.subject, m.email AS actor_email FROM audit_log a LEFT JOIN members m ON m.id = a.actor ORDER BY a.at DESC, a.id DESC LIMIT 8'),
  ]);
  const m = (members!.results[0] ?? {}) as { active: number | null; revoked: number | null; admins: number | null };
  const r = (requests!.results[0] ?? {}) as { open: number | null; planned: number | null };
  const byStatus: Record<string, number> = { draft: 0, ingesting: 0, ready: 0, failed: 0, published: 0, unpublished: 0 };
  for (const row of books!.results as { status: string; n: number }[]) byStatus[row.status] = row.n;
  return {
    members: { active: m.active ?? 0, revoked: m.revoked ?? 0, activeAdmins: m.admins ?? 0 },
    invitations: { pending: (invitations!.results[0] as { pending: number }).pending },
    books: byStatus,
    requests: { open: r.open ?? 0, planned: r.planned ?? 0 },
    unannouncedBooks: await unannouncedCount(db),
    push: { delivery: deps.config.pushDelivery, pendingEvents: (events!.results[0] as { pending: number }).pending },
    email: { available: emailAvailable(deps), transport: deps.email.kind, ...(await emailQuota(db, now)) },
    recentActivity: (audit!.results as AuditRow[]).map(auditItem),
  };
}

// ---------------------------------------------------------------------------------------------
// Members

type MemberListRow = { id: string; email: string; display_name: string | null; role: string; status: string; created_via: string; created_at: number; revoked_at: number | null; last_seen_at: number | null; new_titles_email: number };

export async function listMembers(deps: Deps) {
  const rows = await deps.db
    .prepare(
      `SELECT m.id, m.email, m.display_name, m.role, m.status, m.created_via, m.created_at, m.revoked_at,
              (SELECT MAX(s.last_seen_at) FROM sessions s WHERE s.member_id = m.id) AS last_seen_at,
              COALESCE(p.new_titles_email, 1) AS new_titles_email
       FROM members m LEFT JOIN notification_preferences p ON p.member_id = m.id
       ORDER BY m.created_at ASC LIMIT 500`,
    )
    .all<MemberListRow>();
  return {
    items: rows.results.map((r) => ({
      id: r.id,
      email: r.email,
      displayName: r.display_name,
      role: r.role,
      status: r.status,
      createdVia: r.created_via,
      createdAt: r.created_at,
      revokedAt: r.revoked_at,
      lastSeenAt: r.last_seen_at,
      newTitlesEmail: r.new_titles_email === 1,
    })),
  };
}

async function memberState(db: D1Database, id: string) {
  return db.prepare('SELECT id, role, status FROM members WHERE id = ?').bind(id).first<{ id: string; role: string; status: string }>();
}

export async function revokeMemberAction(deps: Deps, admin: AdminContext, rawId: string | undefined) {
  const id = requireId(rawId);
  if (id === admin.member.id) throw new HttpError(409, 'cannot_change_self');
  const now = deps.now();
  if (await revokeMember(deps.db, id, now, { actor: admin.member.id, keepAnotherActiveAdmin: true })) {
    return { member: await memberState(deps.db, id) };
  }
  const state = await memberState(deps.db, id);
  if (!state) throw new HttpError(404, 'not_found');
  if (state.status !== 'active') throw new HttpError(409, 'already_revoked');
  throw new HttpError(409, 'last_admin');
}

export async function reinstateMemberAction(deps: Deps, admin: AdminContext, rawId: string | undefined) {
  const id = requireId(rawId);
  if (await reinstateMember(deps.db, id, deps.now(), { actor: admin.member.id })) return { member: await memberState(deps.db, id) };
  if (!(await memberState(deps.db, id))) throw new HttpError(404, 'not_found');
  throw new HttpError(409, 'not_revoked');
}

export async function setRoleAction(deps: Deps, admin: AdminContext, rawId: string | undefined, body: Record<string, unknown>) {
  onlyFields(body, ['role']);
  const id = requireId(rawId);
  const role = body.role;
  if (role !== 'admin' && role !== 'listener') throw new HttpError(400, 'invalid_field', { field: 'role' });
  if (id === admin.member.id) throw new HttpError(409, 'cannot_change_self');
  const now = deps.now();
  if (await setRole(deps.db, id, role, now, { actor: admin.member.id, keepAnotherActiveAdmin: true })) {
    return { member: await memberState(deps.db, id) };
  }
  const state = await memberState(deps.db, id);
  if (!state) throw new HttpError(404, 'not_found');
  if (state.role === role) throw new HttpError(409, 'role_unchanged');
  throw new HttpError(409, 'last_admin');
}

// ---------------------------------------------------------------------------------------------
// Invitations

type InvitationRow = { id: string; email: string; created_at: number; expires_at: number; redeemed_at: number | null; revoked_at: number | null; invited_by: string | null; invited_by_email: string | null };

function invitationStatus(row: InvitationRow, now: number): 'pending' | 'redeemed' | 'revoked' | 'expired' {
  if (row.redeemed_at !== null) return 'redeemed';
  if (row.revoked_at !== null) return 'revoked';
  return row.expires_at <= now ? 'expired' : 'pending';
}

function invitationItem(row: InvitationRow, now: number) {
  return {
    id: row.id,
    email: row.email,
    status: invitationStatus(row, now),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    redeemedAt: row.redeemed_at,
    revokedAt: row.revoked_at,
    invitedBy: row.invited_by ? { id: row.invited_by, email: row.invited_by_email } : null,
  };
}

const INVITATION_SELECT = `SELECT i.id, i.email, i.created_at, i.expires_at, i.redeemed_at, i.revoked_at, i.invited_by, m.email AS invited_by_email
  FROM invitations i LEFT JOIN members m ON m.id = i.invited_by`;

export async function listInvitations(deps: Deps) {
  const rows = await deps.db.prepare(`${INVITATION_SELECT} ORDER BY i.created_at DESC LIMIT 200`).all<InvitationRow>();
  const now = deps.now();
  return { items: rows.results.map((r) => invitationItem(r, now)) };
}

export type EmailOutcome = { requested: boolean; status: 'not_requested' | 'sent' | 'failed' | 'not_sent'; reason?: string };

export async function createInvitationAction(deps: Deps, admin: AdminContext, body: Record<string, unknown>) {
  onlyFields(body, ['email', 'days', 'sendEmail']);
  if (typeof body.email !== 'string' || body.email.length > 254) throw new HttpError(400, 'invalid_email');
  const days = body.days ?? 7;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 30) throw new HttpError(400, 'invalid_field', { field: 'days' });
  const sendEmail = body.sendEmail ?? false;
  if (typeof sendEmail !== 'boolean') throw new HttpError(400, 'invalid_field', { field: 'sendEmail' });
  // Refuse up front rather than create an invitation the admin believes was emailed.
  if (sendEmail && !emailAvailable(deps)) throw new HttpError(503, 'email_unavailable');
  const now = deps.now();
  if (!(await hit(deps.db, deps.config.pepper, INVITES_PER_ADMIN, admin.member.id, now))) throw new HttpError(429, 'rate_limited');

  let created: Awaited<ReturnType<typeof createInvitation>>;
  try {
    created = await createInvitation(deps.db, { email: body.email, invitedBy: admin.member.id, ttlMs: days * DAY_MS }, now);
  } catch (error) {
    if (!(error instanceof OperatorError)) throw error;
    if (/invalid email/.test(error.message)) throw new HttpError(400, 'invalid_email');
    if (/already exists/.test(error.message)) throw new HttpError(409, 'member_exists');
    if (/inviter/.test(error.message)) throw new HttpError(403, 'not_an_active_admin');
    throw new HttpError(400, 'invalid_request');
  }

  let email: EmailOutcome = { requested: false, status: 'not_requested' };
  if (sendEmail) {
    // Charged to the UTC day of the send itself, immediately before the provider call.
    if (!(await reserveEmailQuota(deps.db, deps.now()))) {
      email = { requested: true, status: 'not_sent', reason: 'daily_email_cap' };
    } else {
      try {
        // The member API's host (never this admin host). Outside production there is no configured
        // public origin, so local/test invitations leave the server lines out.
        const server = deps.config.publicOrigin ? serverHost(deps.config.publicOrigin) : undefined;
        await deps.email.sendConsoleEmail!({ kind: 'invitation', to: created.email, token: created.token, expiresAt: created.expiresAt, idempotencyKey: `pb-invite-${created.invitationId}`, server });
        email = { requested: true, status: 'sent' };
      } catch (error) {
        const reason = error instanceof EmailNotConfiguredError ? 'not_configured' : error instanceof EmailDeliveryError ? error.code : 'provider_error';
        deps.log('invitation_email_failed', { transport: deps.email.kind, reason });
        email = { requested: true, status: 'failed', reason };
      }
    }
    // Recording the outcome must never cost the admin the one-time code: the invitation itself
    // (and its creation audit) already committed atomically, and the email has gone or not.
    try {
      await auditStatement(deps.db, now, admin.member.id, email.status === 'sent' ? 'invitation.emailed' : 'invitation.email_failed', created.invitationId, email.reason ? { reason: email.reason } : undefined).run();
    } catch {
      deps.log('invitation_email_audit_failed', { status: email.status });
    }
  }
  const row = await deps.db.prepare(`${INVITATION_SELECT} WHERE i.id = ?`).bind(created.invitationId).first<InvitationRow>();
  // The raw code is returned ONCE, here. Only its SHA-256 is stored; it can never be shown again.
  return { invitation: invitationItem(row!, now), code: created.token, email };
}

export async function revokeInvitationAction(deps: Deps, admin: AdminContext, rawId: string | undefined) {
  const id = requireId(rawId);
  const now = deps.now();
  const exists = await deps.db.prepare(`${INVITATION_SELECT} WHERE i.id = ?`).bind(id).first<InvitationRow>();
  if (!exists) throw new HttpError(404, 'not_found');
  if (!(await revokeInvitation(deps.db, id, now, { actor: admin.member.id }))) throw new HttpError(409, 'invitation_not_pending');
  const row = await deps.db.prepare(`${INVITATION_SELECT} WHERE i.id = ?`).bind(id).first<InvitationRow>();
  return { invitation: invitationItem(row!, now) };
}

// ---------------------------------------------------------------------------------------------
// Books

type BookListRow = {
  id: string;
  title: string;
  author: string;
  narrator: string;
  status: string;
  duration_sec: number;
  created_at: number;
  updated_at: number;
  published_at: number | null;
  audio_count: number;
  total_bytes: number;
  has_cover: number;
  announced_at: number | null;
  announcement_id: string | null;
};

const BOOK_SELECT = `SELECT b.id, b.title, b.author, b.narrator, b.status, b.duration_sec, b.created_at, b.updated_at, b.published_at,
    (SELECT COUNT(*) FROM book_assets a WHERE a.book_id = b.id AND a.kind = 'audio') AS audio_count,
    (SELECT COALESCE(SUM(a.byte_length), 0) FROM book_assets a WHERE a.book_id = b.id) AS total_bytes,
    EXISTS (SELECT 1 FROM book_assets a WHERE a.book_id = b.id AND a.kind = 'cover' AND a.status = 'uploaded') AS has_cover,
    ab.created_at AS announced_at, ab.announcement_id
  FROM books b LEFT JOIN announcement_books ab ON ab.book_id = b.id`;

function bookItem(r: BookListRow) {
  return {
    id: r.id,
    title: r.title,
    author: r.author,
    narrator: r.narrator,
    status: r.status,
    durationSec: r.duration_sec,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    publishedAt: r.published_at,
    audioAssets: r.audio_count,
    totalBytes: r.total_bytes,
    hasCover: r.has_cover === 1,
    announcedAt: r.announced_at,
    announcementId: r.announcement_id,
  };
}

export async function listBooks(deps: Deps) {
  const rows = await deps.db.prepare(`${BOOK_SELECT} ORDER BY b.updated_at DESC, b.id ASC LIMIT 500`).all<BookListRow>();
  return { items: rows.results.map(bookItem) };
}

export async function getBook(deps: Deps, rawId: string | undefined) {
  const id = requireId(rawId);
  const [book, extra, assets, chapters, requests] = await deps.db.batch([
    deps.db.prepare(`${BOOK_SELECT} WHERE b.id = ?`).bind(id),
    deps.db.prepare('SELECT description FROM books WHERE id = ?').bind(id),
    deps.db.prepare('SELECT id, kind, position, format, content_type, byte_length, duration_sec, status, sha256 IS NOT NULL AS has_sha256 FROM book_assets WHERE book_id = ? ORDER BY kind, position').bind(id),
    deps.db.prepare('SELECT COUNT(*) AS n FROM chapters WHERE book_id = ?').bind(id),
    deps.db.prepare("SELECT COUNT(*) AS n FROM book_requests WHERE book_id = ?").bind(id),
  ]);
  const row = book!.results[0] as BookListRow | undefined;
  if (!row) throw new HttpError(404, 'not_found');
  return {
    book: {
      ...bookItem(row),
      description: (extra!.results[0] as { description: string }).description,
      chapterCount: (chapters!.results[0] as { n: number }).n,
      linkedRequests: (requests!.results[0] as { n: number }).n,
      assets: (assets!.results as { id: string; kind: string; position: number; format: string | null; content_type: string; byte_length: number; duration_sec: number; status: string; has_sha256: number }[]).map((a) => ({
        id: a.id,
        kind: a.kind,
        position: a.position,
        format: a.format,
        contentType: a.content_type,
        byteLength: a.byte_length,
        durationSec: a.duration_sec,
        status: a.status,
        hasSha256: a.has_sha256 === 1,
      })),
    },
  };
}

function checkText(body: Record<string, unknown>, field: string, multiline: boolean): void {
  const value = body[field];
  if (value === undefined) return;
  if (typeof value !== 'string' || (multiline ? CONTROL : CONTROL_SINGLE_LINE).test(value)) throw new HttpError(400, 'invalid_field', { field });
}

export async function patchBook(deps: Deps, admin: AdminContext, rawId: string | undefined, body: Record<string, unknown>) {
  onlyFields(body, ['title', 'author', 'narrator', 'description']);
  const id = requireId(rawId);
  checkText(body, 'title', false);
  checkText(body, 'author', false);
  checkText(body, 'narrator', false);
  checkText(body, 'description', true);
  try {
    if (!(await updateBookMetadata(deps.db, id, body, deps.now(), admin.member.id))) throw new HttpError(404, 'not_found');
  } catch (error) {
    if (error instanceof OperatorError) {
      const field = /invalid (\w+)/.exec(error.message)?.[1];
      throw new HttpError(400, field ? 'invalid_field' : 'nothing_to_change', field ? { field } : undefined);
    }
    throw error;
  }
  return getBook(deps, id);
}

export async function publishAction(deps: Deps, admin: AdminContext, rawId: string | undefined) {
  const id = requireId(rawId);
  try {
    const result = await publishBook(deps.db, id, deps.now(), admin.member.id);
    return { ...(await getBook(deps, id)), transitioned: result.transitioned };
  } catch (error) {
    if (error instanceof OperatorError) {
      if (/unknown book/.test(error.message)) throw new HttpError(404, 'not_found');
      throw new HttpError(409, 'not_publishable');
    }
    throw error;
  }
}

export async function unpublishAction(deps: Deps, admin: AdminContext, rawId: string | undefined) {
  const id = requireId(rawId);
  const exists = await deps.db.prepare('SELECT status FROM books WHERE id = ?').bind(id).first<{ status: string }>();
  if (!exists) throw new HttpError(404, 'not_found');
  if (!(await unpublishBook(deps.db, id, deps.now(), admin.member.id))) throw new HttpError(409, 'not_published');
  return getBook(deps, id);
}

/** Cover bytes for the console thumbnail, any book status. Streams through the media reader. */
export async function bookCover(deps: Deps, rawId: string | undefined, request: Request): Promise<Response> {
  const id = requireId(rawId);
  const asset = await deps.db
    .prepare("SELECT id, object_key, content_type, byte_length, sha256 FROM book_assets WHERE book_id = ? AND kind = 'cover' AND status = 'uploaded' ORDER BY position LIMIT 1")
    .bind(id)
    .first<{ id: string; object_key: string; content_type: string; byte_length: number; sha256: string | null }>();
  if (!asset || !COVER_TYPES.has(asset.content_type) || asset.byte_length > MAX_COVER_BYTES) throw new HttpError(404, 'not_found');
  const etag = asset.sha256 ? `"${asset.sha256}"` : null;
  const headers: Record<string, string> = {
    'content-type': asset.content_type,
    'cache-control': 'private, max-age=3600',
    'content-disposition': 'inline',
    'x-content-type-options': 'nosniff',
    ...(etag ? { etag } : {}),
  };
  if (etag && request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers });
  let object;
  try {
    object = await deps.media.get({ assetId: asset.id, objectKey: asset.object_key });
  } catch (error) {
    if (error instanceof MediaSourceError) throw new HttpError(502, 'media_unavailable');
    throw error;
  }
  if (!object || object.size > MAX_COVER_BYTES) {
    await object?.body.cancel().catch(() => undefined);
    throw new HttpError(object ? 404 : 502, object ? 'not_found' : 'media_unavailable');
  }
  return new Response(request.method === 'HEAD' ? null : object.body, { status: 200, headers: { ...headers, 'content-length': String(object.size) } });
}

// ---------------------------------------------------------------------------------------------
// Book requests (table from migration 0006; members create them through B1's routes)

const REQUEST_FILTERS: Record<string, string[] | null> = {
  active: ['open', 'planned'],
  open: ['open'],
  planned: ['planned'],
  added: ['added'],
  declined: ['declined'],
  withdrawn: ['withdrawn'],
  all: null,
};

type RequestRow = {
  id: string;
  title: string;
  author: string;
  note: string;
  status: string;
  admin_note: string;
  book_id: string | null;
  book_title: string | null;
  created_at: number;
  updated_at: number;
  resolved_at: number | null;
  member_id: string;
  requester_email: string;
  requester_name: string | null;
};

const REQUEST_SELECT = `SELECT r.id, r.title, r.author, r.note, r.status, r.admin_note, r.book_id, b.title AS book_title,
    r.created_at, r.updated_at, r.resolved_at, r.member_id, m.email AS requester_email, m.display_name AS requester_name
  FROM book_requests r JOIN members m ON m.id = r.member_id LEFT JOIN books b ON b.id = r.book_id`;

function requestItem(r: RequestRow) {
  return {
    id: r.id,
    title: r.title,
    author: r.author,
    note: r.note,
    status: r.status,
    adminNote: r.admin_note,
    book: r.book_id ? { id: r.book_id, title: r.book_title } : null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    resolvedAt: r.resolved_at,
    requester: { id: r.member_id, email: r.requester_email, displayName: r.requester_name },
  };
}

export async function listRequests(deps: Deps, params: URLSearchParams) {
  const key = params.get('status') ?? 'active';
  if (!Object.hasOwn(REQUEST_FILTERS, key)) throw new HttpError(400, 'invalid_query', { field: 'status' });
  const statuses = REQUEST_FILTERS[key]!;
  const where = statuses ? `WHERE r.status IN (${statuses.map(() => '?').join(', ')})` : '';
  const rows = await deps.db.prepare(`${REQUEST_SELECT} ${where} ORDER BY r.created_at DESC, r.id ASC LIMIT 200`).bind(...(statuses ?? [])).all<RequestRow>();
  return { items: rows.results.map(requestItem) };
}

const ADMIN_STATUSES = new Set(['open', 'planned', 'added', 'declined']);

export async function patchRequest(deps: Deps, admin: AdminContext, rawId: string | undefined, body: Record<string, unknown>) {
  onlyFields(body, ['status', 'adminNote', 'bookId']);
  const id = requireId(rawId);
  const { status, adminNote, bookId } = body;
  if (status === undefined && adminNote === undefined && bookId === undefined) throw new HttpError(400, 'nothing_to_change');
  if (status !== undefined && (typeof status !== 'string' || !ADMIN_STATUSES.has(status))) throw new HttpError(400, 'invalid_field', { field: 'status' });
  if (adminNote !== undefined && (typeof adminNote !== 'string' || adminNote.length > 1000 || CONTROL.test(adminNote))) throw new HttpError(400, 'invalid_field', { field: 'adminNote' });
  if (bookId !== undefined && bookId !== null && (typeof bookId !== 'string' || !ID_PATTERN.test(bookId))) throw new HttpError(400, 'invalid_field', { field: 'bookId' });
  if (typeof bookId === 'string' && !(await deps.db.prepare('SELECT 1 FROM books WHERE id = ?').bind(bookId).first())) throw new HttpError(400, 'unknown_book');

  const current = await deps.db.prepare('SELECT status FROM book_requests WHERE id = ?').bind(id).first<{ status: string }>();
  if (!current) throw new HttpError(404, 'not_found');
  if (current.status === 'withdrawn') throw new HttpError(409, 'request_withdrawn');
  const now = deps.now();
  const next = (status as string | undefined) ?? current.status;
  const note = typeof adminNote === 'string' ? adminNote.trim() : null;
  const detail: Record<string, unknown> = { status: next };
  if (bookId !== undefined) detail.bookId = bookId;
  if (note !== null) detail.noteChanged = true;
  // The partial unique index allows one active (open/planned) copy per member and title.
  const conflict = () =>
    deps.db
      .prepare(
        `SELECT 1 FROM book_requests o JOIN book_requests r ON r.id = ? AND o.member_id = r.member_id AND o.dedupe_key = r.dedupe_key
         WHERE o.id <> r.id AND o.status IN ('open', 'planned') AND ? IN ('open', 'planned')`,
      )
      .bind(id, next)
      .first();
  if (await conflict()) throw new HttpError(409, 'duplicate_active_request');
  // One batch: the audit row is the guard, the update applies only together with it.
  const guard = guardAudit(deps.db, now, admin.member.id, 'request.updated', 'id', 'FROM book_requests WHERE id = ? AND status = ?', [id, current.status], detail);
  let changed: boolean;
  try {
    const [audit] = await deps.db.batch([
      guard.statement,
      deps.db
        .prepare(
          `UPDATE book_requests SET status = ?1, admin_note = COALESCE(?2, admin_note),
             book_id = CASE WHEN ?3 = 1 THEN ?4 ELSE book_id END, updated_at = ?5,
             resolved_at = CASE WHEN ?1 IN ('added', 'declined') THEN COALESCE(resolved_at, ?5) ELSE NULL END
           WHERE id = ?6 AND status = ?7 AND EXISTS (SELECT 1 FROM audit_log WHERE id = ?8)`,
        )
        .bind(next, note, bookId !== undefined ? 1 : 0, bookId ?? null, now, id, current.status, guard.auditId),
    ]);
    changed = (audit!.meta.changes ?? 0) === 1;
  } catch (error) {
    if (await conflict()) throw new HttpError(409, 'duplicate_active_request');
    throw error;
  }
  if (!changed) throw new HttpError(409, 'request_changed_retry');
  const row = await deps.db.prepare(`${REQUEST_SELECT} WHERE r.id = ?`).bind(id).first<RequestRow>();
  return { request: requestItem(row!) };
}

// ---------------------------------------------------------------------------------------------
// Audit

type AuditRow = { id: string; at: number; actor: string; action: string; subject: string | null; detail?: string | null; actor_email: string | null };

function auditItem(r: AuditRow) {
  let detail: unknown = null;
  if (r.detail) {
    try {
      detail = JSON.parse(r.detail);
    } catch {
      detail = null;
    }
  }
  return { id: r.id, at: r.at, actor: r.actor, actorEmail: r.actor_email, action: r.action, subject: r.subject, ...(r.detail !== undefined ? { detail } : {}) };
}

const AUDIT_CURSOR = /^(\d{1,15})(?::([A-Za-z0-9_-]{1,64}))?$/;

/** Newest first. `before` is the opaque `nextBefore` cursor of the previous page ("<at>:<id>"). */
export async function listAudit(deps: Deps, params: URLSearchParams) {
  const limit = intParam(params, 'limit', 50, 1, 200);
  const raw = params.get('before');
  let at = Number.MAX_SAFE_INTEGER;
  let id = '';
  if (raw !== null && raw !== '') {
    const match = AUDIT_CURSOR.exec(raw);
    if (!match) throw new HttpError(400, 'invalid_query', { field: 'before' });
    at = Number(match[1]);
    id = match[2] ?? '';
  }
  const rows = await deps.db
    .prepare(
      `SELECT a.id, a.at, a.actor, a.action, a.subject, a.detail, m.email AS actor_email
       FROM audit_log a LEFT JOIN members m ON m.id = a.actor
       WHERE a.at < ?1 OR (a.at = ?1 AND ?2 <> '' AND a.id < ?2)
       ORDER BY a.at DESC, a.id DESC LIMIT ?3`,
    )
    .bind(at, id, limit + 1)
    .all<AuditRow>();
  const items = rows.results.slice(0, limit).map(auditItem);
  const last = items[items.length - 1];
  return { items, nextBefore: rows.results.length > limit && last ? `${last.at}:${last.id}` : null };
}
