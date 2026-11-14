/**
 * "Notify people": plain-text digest emails announcing published books.
 *
 * Creation. An admin picks published, not-yet-announced books. ONE D1 transaction claims those
 * books (announcement_books primary key: a book is announced by email at most once, ever),
 * snapshots the recipients (active members with newTitlesEmail on, at most MAX_RECIPIENTS) and
 * writes the audit row. Creation sends nothing and does not depend on today's email budget.
 *
 * Sending, in slices. Each POST .../send handles at most PROCESS_SLICE recipient rows (skipped
 * ones included) and at most SEND_SLICE provider calls, within today's atomic console budget
 * (ADMIN_DAILY_EMAIL_CAP per UTC day, shared with invitation emails). The console calls it
 * repeatedly with visible progress, so the admin presses Send once; a large announcement
 * resumes on later UTC days when the budget runs out.
 *
 * Per-invocation budget (Workers Free: 50 subrequests and 50 D1 queries per invocation; a
 * batch() counts as ONE query; https://developers.cloudflare.com/d1/platform/limits/ and
 * https://developers.cloudflare.com/workers/platform/limits/, checked 13 November 2026). We
 * stay under INVOCATION_BUDGET = 40, counting every D1 call and every outbound fetch as one:
 *   authentication: Access certs fetch (cold isolate) 1 + session read 1 + last-seen write 1 = 3
 *   slice: claim batch 1 + skip/release + first attempt start batch 1 + final batch 1        = 3
 *   per email: provider call 1 + one batch (record its outcome, start the next attempt)    = 2
 *   total with SEND_SLICE = 10: 3 + 3 + 2 × 10 = 26 (asserted by a counting test double).
 *
 * Delivery rule: a missed email is better than a duplicate. Nothing is ever replayed.
 *  - Immediately before each provider call, ONE batch records the attempt's start (fenced on
 *    the claim token), takes one unit of the CURRENT UTC day's budget and writes the member's
 *    ledger rows as 'attempted'. If the day's budget is gone, nothing starts.
 *  - Accepted: ledger rows become 'delivered', the recipient 'sent' (fenced).
 *  - Definitely NOT accepted (emailProviders.ts#definitelyNotAccepted: refused locally before any
 *    request, or a documented authentication/validation refusal): ledger rows removed, the
 *    recipient 'failed'; the admin may retry it later as a fresh attempt.
 *  - Anything else (timeouts, network errors, unexpected answers, 5xx, rate or quota answers,
 *    idempotency conflicts, or a Worker that stopped after starting the attempt) is 'unknown'
 *    and is never retried automatically. The admin marks it delivered or deliberately resends
 *    it (a possible duplicate); a resend is a brand-new attempt.
 *  - No message content is stored. Every attempt re-checks, at claim time and immediately before
 *    the call, that the member is active and opted in and which books are still published,
 *    and builds the message from current titles.
 *  - The per-request Idempotency-Key (pb-ann-<announcement>-<member>-<claim>) is unique per
 *    attempt and only guards against the HTTP client repeating one request; nothing depends on
 *    it.
 */
import { newId } from '../crypto.ts';
import type { Deps } from '../deps.ts';
import { EmailDeliveryError, EmailNotConfiguredError } from '../email.ts';
import { definitelyNotAccepted } from '../emailProviders.ts';
import { MAX_DIGEST_TITLES, renderConsoleEmail } from '../emailTemplates.ts';
import { HttpError, ID_PATTERN, onlyFields } from '../http.ts';
import { emailAvailable, type AdminContext } from './session.ts';

export const ADMIN_DAILY_EMAIL_CAP = 60;
export const SEND_SLICE = 10;
export const PROCESS_SLICE = 50;
export const INVOCATION_BUDGET = 40;
export const SEND_LEASE_MS = 5 * 60_000;
export const MAX_ATTEMPTS = 3;
export const MAX_RECIPIENTS = 1000;
export const DEFAULT_PACING_MS = 120;
/** Suggested wait when another invocation holds every remaining recipient. */
export const BUSY_RETRY_AFTER_SEC = 5;

const RECIPIENT_FILTER = `m.status = 'active' AND COALESCE((SELECT p.new_titles_email FROM notification_preferences p WHERE p.member_id = m.id), 1) = 1`;

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function quotaStatement(db: D1Database, now: number): D1PreparedStatement {
  return db.prepare('SELECT count FROM admin_email_quota WHERE day = ?').bind(utcDay(now));
}

function quotaFrom(row: { count: number } | undefined) {
  const sent = row?.count ?? 0;
  return { sentToday: sent, dailyCap: ADMIN_DAILY_EMAIL_CAP, remainingToday: Math.max(0, ADMIN_DAILY_EMAIL_CAP - sent) };
}

function daysFor(waiting: number, remainingToday: number): number {
  if (waiting === 0) return 0;
  return waiting <= remainingToday ? 1 : 1 + Math.ceil((waiting - remainingToday) / ADMIN_DAILY_EMAIL_CAP);
}

export async function emailQuota(db: D1Database, now: number): Promise<{ sentToday: number; dailyCap: number; remainingToday: number }> {
  return quotaFrom((await quotaStatement(db, now).first<{ count: number }>()) ?? undefined);
}

/** Atomically takes `units` of today's console email budget, all or nothing. */
export async function reserveEmailQuota(db: D1Database, now: number, units = 1): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO admin_email_quota (day, count) SELECT ?1, ?2 WHERE ?2 <= ?3
       ON CONFLICT (day) DO UPDATE SET count = count + ?2 WHERE count + ?2 <= ?3
       RETURNING count`,
    )
    .bind(utcDay(now), units, ADMIN_DAILY_EMAIL_CAP)
    .first<{ count: number }>();
  return row !== null && row.count <= ADMIN_DAILY_EMAIL_CAP;
}

export async function unannouncedCount(db: D1Database): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM books b WHERE b.status = 'published' AND NOT EXISTS (SELECT 1 FROM announcement_books ab WHERE ab.book_id = b.id)").first<{ n: number }>();
  return row?.n ?? 0;
}

type Counts = { pending: number; sending: number; sent: number; failed: number; skipped: number; unknown: number };
type AnnRow = { id: string; created_by: string; created_by_email: string | null; created_at: number; recipient_count: number; completed_at: number | null };
type BookRow = { announcement_id: string; id: string; title: string; author: string; status: string };

/** Three statements reading the state of the announcements whose ids `where` selects. */
function stateStatements(db: D1Database, where: string, binds: unknown[]): D1PreparedStatement[] {
  return [
    db.prepare(`SELECT a.id, a.created_by, m.email AS created_by_email, a.created_at, a.recipient_count, a.completed_at FROM announcements a LEFT JOIN members m ON m.id = a.created_by WHERE a.id IN (${where}) ORDER BY a.created_at DESC, a.id DESC`).bind(...binds),
    db.prepare(`SELECT announcement_id, status, COUNT(*) AS n FROM announcement_recipients WHERE announcement_id IN (${where}) GROUP BY announcement_id, status`).bind(...binds),
    db.prepare(`SELECT ab.announcement_id, b.id, b.title, b.author, b.status FROM announcement_books ab JOIN books b ON b.id = ab.book_id WHERE ab.announcement_id IN (${where}) ORDER BY ab.position`).bind(...binds),
  ];
}

function statesFrom(results: D1Result[], quota: ReturnType<typeof quotaFrom>) {
  const [anns, counts, books] = results as [D1Result<AnnRow>, D1Result<{ announcement_id: string; status: keyof Counts; n: number }>, D1Result<BookRow>];
  return anns.results.map((row) => {
    const c: Counts = { pending: 0, sending: 0, sent: 0, failed: 0, skipped: 0, unknown: 0 };
    for (const r of counts.results) if (r.announcement_id === row.id) c[r.status] = r.n;
    return {
      id: row.id,
      createdAt: row.created_at,
      createdBy: { id: row.created_by, email: row.created_by_email },
      recipientCount: row.recipient_count,
      completedAt: row.completed_at,
      counts: c,
      // Today's remaining budget first, then a full budget per later UTC day.
      expectedDays: daysFor(c.pending + c.sending, quota.remainingToday),
      books: books.results.filter((b) => b.announcement_id === row.id).map((b) => ({ id: b.id, title: b.title, author: b.author, status: b.status })),
    };
  });
}

/** One D1 query for the whole page (history included). */
export async function listAnnouncements(deps: Deps) {
  const db = deps.db;
  const recent = 'SELECT id FROM announcements ORDER BY created_at DESC, id DESC LIMIT 25';
  const results = await db.batch([
    db.prepare(
      `SELECT b.id, b.title, b.author, b.published_at,
              EXISTS (SELECT 1 FROM book_assets a WHERE a.book_id = b.id AND a.kind = 'cover' AND a.status = 'uploaded') AS has_cover
       FROM books b WHERE b.status = 'published' AND NOT EXISTS (SELECT 1 FROM announcement_books ab WHERE ab.book_id = b.id)
       ORDER BY b.published_at DESC, b.id ASC LIMIT 200`,
    ),
    db.prepare(`SELECT COUNT(*) AS n FROM members m WHERE ${RECIPIENT_FILTER}`),
    quotaStatement(db, deps.now()),
    ...stateStatements(db, recent, []),
  ]);
  const quota = quotaFrom(results[2]!.results[0] as { count: number } | undefined);
  const recipients = (results[1]!.results[0] as { n: number }).n;
  return {
    email: { available: emailAvailable(deps), transport: deps.email.kind, ...quota },
    recipients,
    expectedDays: daysFor(recipients, quota.remainingToday),
    maxBooksPerAnnouncement: MAX_DIGEST_TITLES,
    maxRecipients: MAX_RECIPIENTS,
    unannounced: (results[0]!.results as { id: string; title: string; author: string; published_at: number | null; has_cover: number }[]).map((b) => ({
      id: b.id,
      title: b.title,
      author: b.author,
      publishedAt: b.published_at,
      hasCover: b.has_cover === 1,
    })),
    history: statesFrom(results.slice(3), quota),
  };
}

function parseBookIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_DIGEST_TITLES) throw new HttpError(400, 'invalid_field', { field: 'bookIds' });
  const ids = new Set<string>();
  for (const id of value) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id) || ids.has(id)) throw new HttpError(400, 'invalid_field', { field: 'bookIds' });
    ids.add(id);
  }
  return [...ids];
}

/** Read-only: the exact digest text (rendered for the admin's own address) and who would get it. */
export async function previewAnnouncement(deps: Deps, admin: AdminContext, params: URLSearchParams) {
  const bookIds = parseBookIds((params.get('bookIds') ?? '').split(',').filter(Boolean));
  const marks = bookIds.map(() => '?').join(', ');
  const [rows, count, quota] = await deps.db.batch([
    deps.db.prepare(`SELECT id, title, author, status FROM books WHERE id IN (${marks})`).bind(...bookIds),
    deps.db.prepare(`SELECT COUNT(*) AS n FROM members m WHERE ${RECIPIENT_FILTER}`),
    quotaStatement(deps.db, deps.now()),
  ]);
  const found = rows!.results as { id: string; title: string; author: string; status: string }[];
  const books = bookIds.map((id) => found.find((r) => r.id === id));
  const missing = bookIds.filter((id, i) => books[i]?.status !== 'published');
  if (missing.length) throw new HttpError(409, 'book_not_published', { bookIds: missing });
  const rendered = renderConsoleEmail({ kind: 'new_titles', to: admin.member.email, titles: books.map((b) => ({ title: b!.title, author: b!.author })), idempotencyKey: 'pb-preview-x' }, deps.now());
  const recipients = (count!.results[0] as { n: number }).n;
  const q = quotaFrom(quota!.results[0] as { count: number } | undefined);
  return { subject: rendered.subject, text: rendered.text, recipients, ...q, expectedDays: daysFor(recipients, q.remainingToday) };
}

export type SendOptions = { pacingMs?: number };

async function stateOf(db: D1Database, id: string, now: number) {
  const results = await db.batch([quotaStatement(db, now), ...stateStatements(db, '?', [id])]);
  return statesFrom(results.slice(1), quotaFrom(results[0]!.results[0] as { count: number } | undefined))[0] ?? null;
}

export async function createAnnouncement(deps: Deps, admin: AdminContext, body: Record<string, unknown>) {
  onlyFields(body, ['bookIds']);
  const bookIds = parseBookIds(body.bookIds);
  if (!emailAvailable(deps)) throw new HttpError(503, 'email_unavailable');
  const db = deps.db;
  const marks = bookIds.map(() => '?').join(', ');
  const [books, claimed, population] = await db.batch([
    db.prepare(`SELECT id, status FROM books WHERE id IN (${marks})`).bind(...bookIds),
    db.prepare(`SELECT ab.book_id, ab.announcement_id, (SELECT COUNT(*) FROM announcement_books x WHERE x.announcement_id = ab.announcement_id) AS total FROM announcement_books ab WHERE ab.book_id IN (${marks})`).bind(...bookIds),
    db.prepare(`SELECT COUNT(*) AS n FROM members m WHERE ${RECIPIENT_FILTER}`),
  ]);
  const found = books!.results as { id: string; status: string }[];
  const notPublished = bookIds.filter((id) => found.find((b) => b.id === id)?.status !== 'published');
  if (notPublished.length) throw new HttpError(409, 'book_not_published', { bookIds: notPublished });
  const claims = claimed!.results as { book_id: string; announcement_id: string; total: number }[];
  if (claims.length > 0) {
    // Idempotent retry: the same set of books already claimed by one announcement returns it.
    const owners = new Set(claims.map((c) => c.announcement_id));
    if (owners.size === 1 && claims.length === bookIds.length && claims[0]!.total === bookIds.length) {
      return { announcement: await stateOf(db, claims[0]!.announcement_id, deps.now()), duplicate: true };
    }
    throw new HttpError(409, 'already_announced', { bookIds: claims.map((c) => c.book_id) });
  }
  const recipients = (population!.results[0] as { n: number }).n;
  if (recipients === 0) throw new HttpError(409, 'no_recipients');
  if (recipients > MAX_RECIPIENTS) throw new HttpError(409, 'too_many_recipients', { max: MAX_RECIPIENTS });

  const now = deps.now();
  const id = newId('ann');
  const exists = 'EXISTS (SELECT 1 FROM announcements WHERE id = ?)';
  try {
    // The announcement row is inserted only while every chosen book is still published; every
    // other write is conditioned on it, so the claim, snapshot and audit commit together.
    const [created] = await db.batch([
      db
        .prepare(
          `INSERT INTO announcements (id, created_by, created_at, book_ids, recipient_count)
           SELECT ?, ?, ?, ?, (SELECT COUNT(*) FROM members m WHERE ${RECIPIENT_FILTER})
           WHERE (SELECT COUNT(*) FROM books WHERE status = 'published' AND id IN (${marks})) = ?`,
        )
        .bind(id, admin.member.id, now, JSON.stringify(bookIds), ...bookIds, bookIds.length),
      ...bookIds.map((bookId, position) =>
        db.prepare(`INSERT INTO announcement_books (book_id, announcement_id, position, created_at) SELECT ?, ?, ?, ? WHERE ${exists}`).bind(bookId, id, position, now, id),
      ),
      db.prepare(`INSERT INTO announcement_recipients (announcement_id, member_id, status, updated_at) SELECT ?, m.id, 'pending', ? FROM members m WHERE ${RECIPIENT_FILTER} AND ${exists}`).bind(id, now, id),
      db
        .prepare(`INSERT INTO audit_log (id, at, actor, action, subject, detail) SELECT ?, ?, ?, 'announcement.created', id, ? FROM announcements WHERE id = ?`)
        .bind(newId('aud'), now, admin.member.id, JSON.stringify({ bookIds, recipients }), id),
    ]);
    if ((created!.meta.changes ?? 0) !== 1) throw new HttpError(409, 'book_not_published', { bookIds });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    // The book primary key aborted the batch: another announcement claimed a book meanwhile.
    const taken = await db.prepare(`SELECT book_id FROM announcement_books WHERE book_id IN (${marks})`).bind(...bookIds).all<{ book_id: string }>();
    if (taken.results.length) throw new HttpError(409, 'already_announced', { bookIds: taken.results.map((r) => r.book_id) });
    throw error;
  }
  return { announcement: await stateOf(db, id, now) };
}

export type StopReason = 'complete' | 'batch_limit' | 'daily_email_cap' | 'provider_rate_limited' | 'provider_quota' | 'email_unavailable' | 'busy';
type Claimed = { member_id: string; attempts: number; attempt_started_at: number | null };
type Work = { memberId: string; email: string; books: { id: string; title: string; author: string }[] };

function errorCode(error: unknown): string {
  return error instanceof EmailNotConfiguredError ? 'not_configured' : error instanceof EmailDeliveryError ? error.code : 'provider_error';
}

/**
 * Processes one bounded slice of an announcement. Safe to call repeatedly and concurrently:
 * rows are claimed with a fencing token in one statement, so concurrent calls never share rows.
 * Returns stoppedBecause 'busy' (with retryAfterSec) when another invocation holds every
 * remaining recipient, so callers back off instead of polling.
 */
export async function sendAnnouncement(deps: Deps, admin: AdminContext, rawId: string | undefined, body: Record<string, unknown>, opts: SendOptions = {}) {
  onlyFields(body, ['retryFailed']);
  if (!rawId || !ID_PATTERN.test(rawId)) throw new HttpError(404, 'not_found');
  if (body.retryFailed !== undefined && typeof body.retryFailed !== 'boolean') throw new HttpError(400, 'invalid_field', { field: 'retryFailed' });
  if (!emailAvailable(deps)) throw new HttpError(503, 'email_unavailable');
  const db = deps.db;
  const id = rawId;
  const now = deps.now();
  const claim = newId('clm');
  const due = `(status = 'pending' OR (status = 'sending' AND claimed_at < ?3))`;
  const fence = 'announcement_id = ? AND member_id = ? AND claim_token = ?';
  const fenced = `EXISTS (SELECT 1 FROM announcement_recipients WHERE ${fence} AND status = 'sending')`;

  // Query 1: optional retry of failed rows, the announcement and its books, the claim, and what
  // the claimed members need now (email, eligibility, books already in their ledger).
  const statements: D1PreparedStatement[] = [];
  if (body.retryFailed === true) {
    statements.push(
      db.prepare("UPDATE announcement_recipients SET status = 'pending', attempts = 0, attempt_started_at = NULL, updated_at = ? WHERE announcement_id = ? AND status = 'failed'").bind(now, id),
      db.prepare("UPDATE announcements SET completed_at = NULL WHERE id = ? AND EXISTS (SELECT 1 FROM announcement_recipients WHERE announcement_id = ? AND status = 'pending')").bind(id, id),
    );
  }
  const base = statements.length;
  statements.push(
    db.prepare('SELECT id FROM announcements WHERE id = ?').bind(id),
    db.prepare('SELECT b.id, b.title, b.author, b.status FROM announcement_books ab JOIN books b ON b.id = ab.book_id WHERE ab.announcement_id = ? ORDER BY ab.position').bind(id),
    db
      .prepare(
        `UPDATE announcement_recipients SET status = 'sending', claim_token = ?2, claimed_at = ?4, attempts = attempts + 1, updated_at = ?4
         WHERE announcement_id = ?1 AND ${due}
           AND member_id IN (SELECT member_id FROM announcement_recipients WHERE announcement_id = ?1 AND ${due} ORDER BY member_id LIMIT ?5)
         RETURNING member_id, attempts, attempt_started_at`,
      )
      .bind(id, claim, now - SEND_LEASE_MS, now, PROCESS_SLICE),
    db.prepare(`SELECT r.member_id, m.email, (${RECIPIENT_FILTER}) AS eligible FROM announcement_recipients r JOIN members m ON m.id = r.member_id WHERE r.announcement_id = ? AND r.claim_token = ?`).bind(id, claim),
    db
      .prepare(
        `SELECT x.member_id, x.book_id FROM member_book_announcements x
         JOIN announcement_recipients r ON r.member_id = x.member_id AND r.announcement_id = ? AND r.claim_token = ?
         WHERE x.book_id IN (SELECT book_id FROM announcement_books WHERE announcement_id = ?)`,
      )
      .bind(id, claim, id),
  );
  const first = await db.batch(statements);
  if (first[base]!.results.length === 0) throw new HttpError(404, 'not_found');
  const books = first[base + 1]!.results as { id: string; title: string; author: string; status: string }[];
  const claimed = (first[base + 2]!.results as Claimed[]).sort((a, b) => (a.member_id < b.member_id ? -1 : 1));
  const info = new Map((first[base + 3]!.results as { member_id: string; email: string; eligible: number }[]).map((r) => [r.member_id, r]));
  const ledger = new Set((first[base + 4]!.results as { member_id: string; book_id: string }[]).map((r) => `${r.member_id}|${r.book_id}`));

  const skipped: { memberId: string; reason: string }[] = [];
  const unknown: string[] = [];
  const work: Work[] = [];
  for (const row of claimed) {
    if (row.attempt_started_at !== null) {
      // A previous invocation started this attempt and never recorded an outcome.
      unknown.push(row.member_id);
      continue;
    }
    const member = info.get(row.member_id);
    if (!member || member.eligible !== 1) {
      skipped.push({ memberId: row.member_id, reason: 'no_longer_eligible' });
      continue;
    }
    const titles = books.filter((b) => b.status === 'published' && !ledger.has(`${row.member_id}|${b.id}`));
    if (titles.length === 0) {
      skipped.push({ memberId: row.member_id, reason: 'nothing_new' });
      continue;
    }
    work.push({ memberId: row.member_id, email: member.email, books: titles.map((t) => ({ id: t.id, title: t.title, author: t.author })) });
  }
  const sending = work.slice(0, SEND_SLICE);
  const released = work.slice(SEND_SLICE);

  const release = (memberId: string, t: number) =>
    db.prepare(`UPDATE announcement_recipients SET status = 'pending', attempts = attempts - 1, claim_token = NULL, updated_at = ? WHERE ${fence} AND attempt_started_at IS NULL`).bind(t, id, memberId, claim);
  /**
   * Starts one attempt, atomically and only if the CURRENT UTC day still has budget: records the
   * start (fenced), takes one budget unit and writes the ledger rows as 'attempted'. The member's
   * eligibility and each book's published state are re-checked inside the same statements.
   * Returns the statements; the first one's change count says whether the attempt started.
   */
  const start = (w: Work, t: number): D1PreparedStatement[] => {
    const day = utcDay(t);
    const started = `EXISTS (SELECT 1 FROM announcement_recipients WHERE ${fence} AND status = 'sending' AND attempt_started_at = ?)`;
    return [
      db
        .prepare(
          `UPDATE announcement_recipients SET attempt_started_at = ?, updated_at = ?
           WHERE ${fence} AND status = 'sending' AND attempt_started_at IS NULL
             AND COALESCE((SELECT count FROM admin_email_quota WHERE day = ?), 0) < ?
             AND EXISTS (SELECT 1 FROM members m WHERE m.id = ? AND ${RECIPIENT_FILTER})
             AND NOT EXISTS (SELECT 1 FROM books WHERE id IN (${w.books.map(() => '?').join(', ')}) AND status <> 'published')`,
        )
        .bind(t, t, id, w.memberId, claim, day, ADMIN_DAILY_EMAIL_CAP, w.memberId, ...w.books.map((b) => b.id)),
      db
        .prepare(`INSERT INTO admin_email_quota (day, count) SELECT ?, 1 WHERE ${started} ON CONFLICT (day) DO UPDATE SET count = count + 1`)
        .bind(day, id, w.memberId, claim, t),
      ...w.books.map((b) =>
        db
          .prepare(`INSERT INTO member_book_announcements (member_id, book_id, announcement_id, state, recorded_at) SELECT ?, ?, ?, 'attempted', ? WHERE ${started}`)
          .bind(w.memberId, b.id, id, t, id, w.memberId, claim, t),
      ),
    ];
  };
  /** Why an attempt did not start: the day's budget, the member, or a book changed (one query). */
  const notStarted = async (w: Work, t: number): Promise<'daily_email_cap' | 'member_ineligible' | 'books_changed'> => {
    const row = await db
      .prepare(`SELECT COALESCE((SELECT count FROM admin_email_quota WHERE day = ?), 0) AS used, EXISTS (SELECT 1 FROM members m WHERE m.id = ? AND ${RECIPIENT_FILTER}) AS eligible`)
      .bind(utcDay(t), w.memberId)
      .first<{ used: number; eligible: number }>();
    if ((row?.used ?? 0) >= ADMIN_DAILY_EMAIL_CAP) return 'daily_email_cap';
    return row?.eligible === 1 ? 'books_changed' : 'member_ineligible';
  };

  // Query 2: skips, crashed attempts -> unknown, releases, and the first attempt's start.
  const second: D1PreparedStatement[] = [
    ...skipped.map((x) => db.prepare(`UPDATE announcement_recipients SET status = 'skipped', last_result = ?, claim_token = NULL, updated_at = ? WHERE ${fence}`).bind(x.reason, now, id, x.memberId, claim)),
    ...unknown.map((m) => db.prepare(`UPDATE announcement_recipients SET status = 'unknown', last_result = 'outcome_unknown', claim_token = NULL, updated_at = ? WHERE ${fence}`).bind(now, id, m, claim)),
    ...released.map((w) => release(w.memberId, now)),
  ];
  let startIndex = -1;
  if (sending[0]) {
    startIndex = second.length;
    second.push(...start(sending[0], deps.now()));
  }
  let startedFirst = false;
  if (second.length) {
    const results = await db.batch(second);
    startedFirst = startIndex >= 0 && (results[startIndex]!.meta.changes ?? 0) === 1;
  }

  const pacing = opts.pacingMs ?? DEFAULT_PACING_MS;
  let stop: StopReason | null = null;
  let sent = 0;
  let next = 0; // index of the first claimed-but-unfinished recipient
  let startedCurrent = startedFirst;
  const extraSkips: string[] = [];
  const extraReleases: string[] = [];
  for (let i = 0; i < sending.length; i++) {
    const w = sending[i]!;
    if (!startedCurrent) {
      const why = await notStarted(w, deps.now());
      if (why === 'daily_email_cap') {
        stop = 'daily_email_cap';
        next = i;
        break;
      }
      // Opted out or revoked since the claim: skipped without a provider call. If instead a book
      // was unpublished, release the member so the next slice rebuilds the list from current books.
      if (why === 'member_ineligible') extraSkips.push(w.memberId);
      else extraReleases.push(w.memberId);
      next = i + 1;
      if (sending[i + 1]) {
        const res = await db.batch(start(sending[i + 1]!, deps.now()));
        startedCurrent = (res[0]!.meta.changes ?? 0) === 1;
      }
      continue;
    }
    if (i > 0 && pacing > 0) await new Promise((resolve) => setTimeout(resolve, pacing));
    let outcome: { ok: true } | { ok: false; code: string; refused: boolean };
    try {
      await deps.email.sendConsoleEmail!({ kind: 'new_titles', to: w.email, titles: w.books.map((b) => ({ title: b.title, author: b.author })), idempotencyKey: `pb-ann-${id}-${w.memberId}-${claim}` });
      outcome = { ok: true };
    } catch (error) {
      const code = errorCode(error);
      outcome = { ok: false, code, refused: definitelyNotAccepted(code) };
      deps.log('announcement_email_failed', { transport: deps.email.kind, reason: code, refused: outcome.refused });
    }
    const t = deps.now();
    const record: D1PreparedStatement[] = [];
    if (outcome.ok) {
      sent += 1;
      record.push(
        db.prepare(`UPDATE member_book_announcements SET state = 'delivered', recorded_at = ? WHERE member_id = ? AND announcement_id = ? AND state = 'attempted' AND ${fenced}`).bind(t, w.memberId, id, id, w.memberId, claim),
        db.prepare(`UPDATE announcement_recipients SET status = 'sent', last_result = 'accepted', claim_token = NULL, updated_at = ? WHERE ${fence} AND status = 'sending'`).bind(t, id, w.memberId, claim),
      );
    } else if (outcome.refused) {
      // Definitely not accepted: nothing went out. Remove the attempt; the admin may retry later.
      record.push(
        db.prepare(`DELETE FROM member_book_announcements WHERE member_id = ? AND announcement_id = ? AND state = 'attempted' AND ${fenced}`).bind(w.memberId, id, id, w.memberId, claim),
        db.prepare(`UPDATE announcement_recipients SET status = 'failed', last_result = ?, attempt_started_at = NULL, claim_token = NULL, updated_at = ? WHERE ${fence} AND status = 'sending'`).bind(outcome.code.slice(0, 64), t, id, w.memberId, claim),
      );
    } else {
      // Ambiguous: the provider may have accepted it. Never retried automatically.
      record.push(db.prepare(`UPDATE announcement_recipients SET status = 'unknown', last_result = ?, claim_token = NULL, updated_at = ? WHERE ${fence} AND status = 'sending'`).bind(outcome.code.slice(0, 64), t, id, w.memberId, claim));
    }
    next = i + 1;
    const halt = !outcome.ok && (outcome.code === 'not_configured' || /rate_limit/.test(outcome.code) || /quota/.test(outcome.code));
    let startAt = -1;
    if (!halt && sending[i + 1]) {
      startAt = record.length;
      record.push(...start(sending[i + 1]!, deps.now()));
    }
    const res = await db.batch(record);
    startedCurrent = startAt >= 0 && (res[startAt]!.meta.changes ?? 0) === 1;
    if (halt && !outcome.ok) {
      stop = outcome.code === 'not_configured' ? 'email_unavailable' : /rate_limit/.test(outcome.code) ? 'provider_rate_limited' : 'provider_quota';
      break;
    }
  }

  // Final query: skips found just before the call, release unattempted rows, completion + audit,
  // and the state (including rows held by other invocations, for 'busy').
  const done = deps.now();
  const final: D1PreparedStatement[] = [
    ...extraSkips.map((m) => db.prepare(`UPDATE announcement_recipients SET status = 'skipped', last_result = 'no_longer_eligible', claim_token = NULL, updated_at = ? WHERE ${fence} AND attempt_started_at IS NULL`).bind(done, id, m, claim)),
    ...extraReleases.map((m) => release(m, done)),
    ...sending.slice(next).map((w) => release(w.memberId, done)),
    db
      .prepare("UPDATE announcements SET completed_at = ? WHERE id = ? AND completed_at IS NULL AND NOT EXISTS (SELECT 1 FROM announcement_recipients WHERE announcement_id = ? AND status IN ('pending', 'sending'))")
      .bind(done, id, id),
    db
      .prepare("INSERT INTO audit_log (id, at, actor, action, subject, detail) SELECT ?, ?, ?, 'announcement.completed', id, NULL FROM announcements WHERE id = ? AND completed_at = ?")
      .bind(newId('aud'), done, admin.member.id, id, done),
    db
      .prepare("SELECT SUM(status = 'pending') AS pending, SUM(status = 'sending' AND claimed_at >= ?) AS held FROM announcement_recipients WHERE announcement_id = ?")
      .bind(done - SEND_LEASE_MS, id),
    quotaStatement(db, done),
    ...stateStatements(db, '?', [id]),
  ];
  const results = await db.batch(final);
  const tail = results.slice(results.length - 5);
  const counts = (tail[0]!.results[0] ?? {}) as { pending: number | null; held: number | null };
  const state = statesFrom(tail.slice(2), quotaFrom(tail[1]!.results[0] as { count: number } | undefined))[0]!;
  const pending = counts.pending ?? 0;
  const held = counts.held ?? 0;
  if (stop === null) stop = pending > 0 ? 'batch_limit' : held > 0 ? 'busy' : 'complete';
  return {
    announcement: state,
    processedThisCall: claimed.length,
    sentThisCall: sent,
    stoppedBecause: stop,
    ...(stop === 'busy' ? { retryAfterSec: BUSY_RETRY_AFTER_SEC } : {}),
  };
}

/**
 * The admin's decision for recipients whose outcome is unknown: 'mark_done' records them as
 * delivered (their ledger rows become 'delivered'); 'resend' removes this announcement's
 * 'attempted' ledger rows for them and makes them pending again, so the next slice makes a
 * brand-new attempt that re-checks eligibility and uses current titles (a possible duplicate,
 * by the admin's explicit choice). One guarded batch: the audit row first, every write
 * conditioned on it.
 */
export async function resolveUnknown(deps: Deps, admin: AdminContext, rawId: string | undefined, body: Record<string, unknown>) {
  onlyFields(body, ['action']);
  if (!rawId || !ID_PATTERN.test(rawId)) throw new HttpError(404, 'not_found');
  const action = body.action;
  if (action !== 'resend' && action !== 'mark_done') throw new HttpError(400, 'invalid_field', { field: 'action' });
  const db = deps.db;
  const id = rawId;
  const now = deps.now();
  const auditId = newId('aud');
  const guard = 'EXISTS (SELECT 1 FROM audit_log WHERE id = ?)';
  const unknownMembers = "SELECT member_id FROM announcement_recipients WHERE announcement_id = ? AND status = 'unknown'";
  const [audit] = await db.batch([
    db
      .prepare(
        `INSERT INTO audit_log (id, at, actor, action, subject, detail)
         SELECT ?, ?, ?, ?, a.id, json_object('recipients', (SELECT COUNT(*) FROM announcement_recipients WHERE announcement_id = a.id AND status = 'unknown'))
         FROM announcements a WHERE a.id = ? AND EXISTS (SELECT 1 FROM announcement_recipients WHERE announcement_id = a.id AND status = 'unknown')`,
      )
      .bind(auditId, now, admin.member.id, action === 'resend' ? 'announcement.unknown_resent' : 'announcement.unknown_marked_done', id),
    ...(action === 'mark_done'
      ? [
          db
            .prepare(`UPDATE member_book_announcements SET state = 'delivered', recorded_at = ? WHERE announcement_id = ? AND state = 'attempted' AND member_id IN (${unknownMembers}) AND ${guard}`)
            .bind(now, id, id, auditId),
          db.prepare(`UPDATE announcement_recipients SET status = 'sent', last_result = 'marked_done', updated_at = ? WHERE announcement_id = ? AND status = 'unknown' AND ${guard}`).bind(now, id, auditId),
        ]
      : [
          db.prepare(`DELETE FROM member_book_announcements WHERE announcement_id = ? AND state = 'attempted' AND member_id IN (${unknownMembers}) AND ${guard}`).bind(id, id, auditId),
          db
            .prepare(`UPDATE announcement_recipients SET status = 'pending', last_result = 'resend_requested', attempt_started_at = NULL, attempts = 0, updated_at = ? WHERE announcement_id = ? AND status = 'unknown' AND ${guard}`)
            .bind(now, id, auditId),
          db.prepare(`UPDATE announcements SET completed_at = NULL WHERE id = ? AND ${guard}`).bind(id, auditId),
        ]),
  ]);
  if ((audit!.meta.changes ?? 0) !== 1) {
    if (!(await db.prepare('SELECT 1 FROM announcements WHERE id = ?').bind(id).first())) throw new HttpError(404, 'not_found');
    throw new HttpError(409, 'nothing_unknown');
  }
  return { announcement: await stateOf(db, id, now) };
}
