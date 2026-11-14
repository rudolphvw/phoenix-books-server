/**
 * Versioned listening progress, matching the app's progress model (domain/progress.ts in the app):
 *
 * - `deviceSeq` is a per-installation monotonic counter. An update whose
 *   sequence is <= the highest sequence already seen from that device for this
 *   book is a `duplicate` and changes nothing.
 * - `baseVersion` is the server version the device based the write on. The
 *   write applies only if it equals the current version (compare-and-set);
 *   otherwise the server answers `conflict` (409) with the newer record and
 *   remembers the sequence so a retry of the same stale write stays a no-op.
 * - Receipt time never decides the winner.
 *
 * Every statement that writes is guarded by the state read just before it and
 * runs in one D1 batch (a transaction), so a concurrent writer causes a re-read
 * instead of a lost update.
 */
import type { AuthContext } from './auth/sessions.ts';
import type { Deps } from './deps.ts';
import { HttpError, ID_PATTERN, onlyFields } from './http.ts';

export const MIN_RATE = 0.5;
export const MAX_RATE = 3;
const POSITION_TOLERANCE_SEC = 2;

type ProgressRow = {
  book_id: string;
  position_sec: number;
  chapter_id: string | null;
  rate: number;
  finished: number;
  version: number;
  updated_by_device: string;
  updated_by_seq: number;
  recorded_at: string;
};

export type ProgressView = {
  bookId: string;
  positionSec: number;
  chapterId: string | null;
  rate: number;
  finished: boolean;
  version: number;
  updatedBy: { deviceId: string; deviceSeq: number };
  recordedAt: string;
};

function view(row: ProgressRow): ProgressView {
  return {
    bookId: row.book_id,
    positionSec: row.position_sec,
    chapterId: row.chapter_id,
    rate: row.rate,
    finished: row.finished === 1,
    version: row.version,
    updatedBy: { deviceId: row.updated_by_device, deviceSeq: row.updated_by_seq },
    recordedAt: row.recorded_at,
  };
}

type Update = {
  positionSec: number;
  chapterId: string | null;
  rate: number;
  finished: boolean;
  deviceId: string;
  deviceSeq: number;
  recordedAt: string;
  baseVersion: number | null;
};

function parseUpdate(body: Record<string, unknown>, bookId: string): Update {
  onlyFields(body, ['bookId', 'positionSec', 'chapterId', 'rate', 'finished', 'deviceId', 'deviceSeq', 'recordedAt', 'baseVersion']);
  const bad = (field: string) => new HttpError(400, 'invalid_field', { field });
  if (body.bookId !== undefined && body.bookId !== bookId) throw bad('bookId');
  const { positionSec, chapterId, rate, finished, deviceId, deviceSeq, recordedAt, baseVersion } = body;
  if (typeof positionSec !== 'number' || !Number.isFinite(positionSec) || positionSec < 0) throw bad('positionSec');
  if (chapterId !== null && (typeof chapterId !== 'string' || !ID_PATTERN.test(chapterId))) throw bad('chapterId');
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < MIN_RATE || rate > MAX_RATE) throw bad('rate');
  if (typeof finished !== 'boolean') throw bad('finished');
  if (typeof deviceId !== 'string' || !ID_PATTERN.test(deviceId)) throw bad('deviceId');
  if (typeof deviceSeq !== 'number' || !Number.isSafeInteger(deviceSeq) || deviceSeq < 1) throw bad('deviceSeq');
  if (typeof recordedAt !== 'string' || recordedAt.length > 40 || Number.isNaN(Date.parse(recordedAt))) throw bad('recordedAt');
  if (baseVersion !== null && (typeof baseVersion !== 'number' || !Number.isSafeInteger(baseVersion) || baseVersion < 0)) throw bad('baseVersion');
  return { positionSec, chapterId: chapterId as string | null, rate, finished, deviceId, deviceSeq, recordedAt, baseVersion: baseVersion as number | null };
}

async function requirePublishedBook(deps: Deps, bookId: string): Promise<{ duration_sec: number }> {
  if (!ID_PATTERN.test(bookId)) throw new HttpError(404, 'not_found');
  const book = await deps.db.prepare("SELECT duration_sec FROM books WHERE id = ? AND status = 'published'").bind(bookId).first<{ duration_sec: number }>();
  if (!book) throw new HttpError(404, 'not_found');
  return book;
}

export async function listProgress(deps: Deps, auth: AuthContext) {
  const rows = await deps.db
    .prepare(
      `SELECT p.* FROM progress p JOIN books b ON b.id = p.book_id
       WHERE p.member_id = ? AND b.status = 'published' ORDER BY p.updated_at DESC LIMIT 500`,
    )
    .bind(auth.member.id)
    .all<ProgressRow>();
  return { items: rows.results.map(view) };
}

export async function getProgress(deps: Deps, auth: AuthContext, bookId: string) {
  await requirePublishedBook(deps, bookId);
  const row = await deps.db.prepare('SELECT * FROM progress WHERE member_id = ? AND book_id = ?').bind(auth.member.id, bookId).first<ProgressRow>();
  return { record: row ? view(row) : null };
}

export type PutResult =
  | { status: 'accepted'; record: ProgressView }
  | { status: 'duplicate'; record: ProgressView | null }
  | { status: 'conflict'; record: ProgressView };

export async function putProgress(deps: Deps, auth: AuthContext, bookId: string, body: Record<string, unknown>): Promise<PutResult> {
  const book = await requirePublishedBook(deps, bookId);
  const update = parseUpdate(body, bookId);
  if (update.positionSec > book.duration_sec + POSITION_TOLERANCE_SEC) throw new HttpError(400, 'invalid_field', { field: 'positionSec' });
  if (update.chapterId !== null) {
    const chapter = await deps.db.prepare('SELECT 1 FROM chapters WHERE book_id = ? AND id = ?').bind(bookId, update.chapterId).first();
    if (!chapter) throw new HttpError(400, 'invalid_field', { field: 'chapterId' });
  }
  const memberId = auth.member.id;
  const db = deps.db;

  for (let attempt = 0; attempt < 5; attempt++) {
    const [currentRes, seqRes] = await db.batch<Record<string, unknown>>([
      db.prepare('SELECT * FROM progress WHERE member_id = ? AND book_id = ?').bind(memberId, bookId),
      db.prepare('SELECT last_seq FROM progress_device_seq WHERE member_id = ? AND book_id = ? AND device_id = ?').bind(memberId, bookId, update.deviceId),
    ]);
    const current = (currentRes!.results[0] as ProgressRow | undefined) ?? null;
    const seen = (seqRes!.results[0] as { last_seq: number } | undefined)?.last_seq ?? 0;

    if (update.deviceSeq <= seen) return { status: 'duplicate', record: current ? view(current) : null };

    const currentVersion = current?.version ?? 0;
    const base = update.baseVersion ?? 0;
    const now = deps.now();
    const recordSeq = db
      .prepare(
        `INSERT INTO progress_device_seq (member_id, book_id, device_id, last_seq) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (member_id, book_id, device_id) DO UPDATE SET last_seq = excluded.last_seq
         WHERE excluded.last_seq > progress_device_seq.last_seq`,
      )
      .bind(memberId, bookId, update.deviceId, update.deviceSeq);

    if (base !== currentVersion) {
      if (!current) throw new HttpError(409, 'unknown_base_version');
      // Remember the sequence so a retry of this stale write stays a no-op (duplicate).
      await recordSeq.run();
      return { status: 'conflict', record: view(current) };
    }

    const seqGuard = `NOT EXISTS (SELECT 1 FROM progress_device_seq WHERE member_id = ?1 AND book_id = ?2 AND device_id = ?3 AND last_seq >= ?4)`;
    const write = current
      ? db
          .prepare(
            `UPDATE progress SET position_sec = ?5, chapter_id = ?6, rate = ?7, finished = ?8, version = version + 1,
               updated_by_device = ?3, updated_by_seq = ?4, recorded_at = ?9, updated_at = ?10
             WHERE member_id = ?1 AND book_id = ?2 AND version = ?11 AND ${seqGuard}`,
          )
          .bind(memberId, bookId, update.deviceId, update.deviceSeq, update.positionSec, update.chapterId, update.rate, update.finished ? 1 : 0, update.recordedAt, now, currentVersion)
      : db
          .prepare(
            `INSERT INTO progress (member_id, book_id, position_sec, chapter_id, rate, finished, version, updated_by_device, updated_by_seq, recorded_at, updated_at)
             SELECT ?1, ?2, ?5, ?6, ?7, ?8, 1, ?3, ?4, ?9, ?10
             WHERE NOT EXISTS (SELECT 1 FROM progress WHERE member_id = ?1 AND book_id = ?2) AND ${seqGuard}`,
          )
          .bind(memberId, bookId, update.deviceId, update.deviceSeq, update.positionSec, update.chapterId, update.rate, update.finished ? 1 : 0, update.recordedAt, now);

    // Record the sequence only if this exact write landed, so a lost race is re-classified correctly.
    const recordSeqIfApplied = db
      .prepare(
        `INSERT INTO progress_device_seq (member_id, book_id, device_id, last_seq)
         SELECT ?1, ?2, ?3, ?4
         WHERE EXISTS (SELECT 1 FROM progress WHERE member_id = ?1 AND book_id = ?2 AND updated_by_device = ?3 AND updated_by_seq = ?4)
         ON CONFLICT (member_id, book_id, device_id) DO UPDATE SET last_seq = excluded.last_seq
         WHERE excluded.last_seq > progress_device_seq.last_seq`,
      )
      .bind(memberId, bookId, update.deviceId, update.deviceSeq);
    const [writeRes] = await db.batch([write, recordSeqIfApplied]);
    if ((writeRes!.meta.changes ?? 0) === 1) {
      const saved = await db.prepare('SELECT * FROM progress WHERE member_id = ? AND book_id = ?').bind(memberId, bookId).first<ProgressRow>();
      return { status: 'accepted', record: view(saved!) };
    }
    // Lost a race: re-read and classify again (now a duplicate or a conflict).
  }
  throw new HttpError(503, 'progress_contention_retry');
}
