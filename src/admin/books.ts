/**
 * Book ingest and publication (operator-only; no HTTP surface).
 *
 * Lifecycle: draft -> (uploads) -> ready -> published; failures -> failed;
 * published <-> unpublished. Only the transition INTO published writes a
 * notification outbox event, deduplicated per book forever, in the same D1
 * transaction as the status change. Drafts, uploads, edits and failed ingests
 * never create notifications.
 */
import { auditStatement } from '../audit.ts';
import { newId } from '../crypto.ts';
import { ID_PATTERN } from '../http.ts';
import { assertCanonicalKey, type MediaReader, type ObjectStore } from '../storage.ts';
import { GUARD, guardAudit, OperatorError } from './operator.ts';

const CONTENT_TYPES = { mp3: 'audio/mpeg', m4b: 'audio/mp4' } as const;
const COVER_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' } as const;

export type ChapterInput = { id: string; title: string; startSec: number; durationSec: number };
export type AssetInput = { id: string; format: keyof typeof CONTENT_TYPES; durationSec: number; bytes?: number; sha256?: string; chapters: ChapterInput[] };
export type BookInput = {
  id: string;
  title: string;
  author: string;
  narrator?: string;
  description?: string;
  cover?: { background: string; accent: string; motif: string } | null;
  coverImage?: { id: string; contentType: keyof typeof COVER_TYPES; bytes?: number; sha256?: string } | null;
  assets: AssetInput[];
};

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) throw new OperatorError(`invalid ${field}`);
  return value.trim();
}

function finitePositive(value: unknown, field: string, allowZero = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (!allowZero && value === 0) || value > 1e6) throw new OperatorError(`invalid ${field}`);
  return value;
}

export function objectKeyFor(bookId: string, assetId: string, ext: string): string {
  const key = `books/${bookId}/${assetId}.${ext}`;
  assertCanonicalKey(key);
  return key;
}

/** Creates a draft book with its asset and chapter metadata. Assets start as pending uploads. */
export async function createDraftBook(db: D1Database, input: BookInput, now: number): Promise<{ bookId: string }> {
  if (!ID_PATTERN.test(input.id)) throw new OperatorError('invalid book id');
  const title = text(input.title, 'title', 300);
  const author = text(input.author, 'author', 300);
  const narrator = input.narrator ? text(input.narrator, 'narrator', 300) : '';
  const description = input.description ? text(input.description, 'description', 5000) : '';
  if (!Array.isArray(input.assets) || input.assets.length === 0 || input.assets.length > 500) throw new OperatorError('a book needs 1-500 audio assets');

  const statements: D1PreparedStatement[] = [];
  let total = 0;
  const assetIds = new Set<string>();
  const chapterIds = new Set<string>();
  let chapterPosition = 0;
  input.assets.forEach((asset, index) => {
    if (!ID_PATTERN.test(asset.id) || assetIds.has(asset.id)) throw new OperatorError(`invalid or duplicate asset id ${asset.id}`);
    assetIds.add(asset.id);
    // Own keys only: a manifest value such as "toString" must not resolve to an inherited property.
    const contentType = Object.hasOwn(CONTENT_TYPES, asset.format) ? CONTENT_TYPES[asset.format] : undefined;
    if (!contentType) throw new OperatorError(`unsupported format for ${asset.id}`);
    const duration = finitePositive(asset.durationSec, `duration of ${asset.id}`);
    if (asset.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(asset.sha256)) throw new OperatorError(`invalid sha256 for ${asset.id}`);
    if (asset.bytes !== undefined && (!Number.isSafeInteger(asset.bytes) || asset.bytes <= 0)) throw new OperatorError(`invalid byte size for ${asset.id}`);
    total += duration;
    statements.push(
      db
        .prepare(
          `INSERT INTO book_assets (id, book_id, kind, position, object_key, content_type, format, byte_length, duration_sec, sha256, status, created_at)
           VALUES (?, ?, 'audio', ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .bind(asset.id, input.id, index, objectKeyFor(input.id, asset.id, asset.format), contentType, asset.format, asset.bytes ?? 0, duration, asset.sha256 ?? null, now),
    );
    if (!Array.isArray(asset.chapters) || asset.chapters.length === 0) throw new OperatorError(`asset ${asset.id} needs chapters`);
    for (const chapter of asset.chapters) {
      if (!ID_PATTERN.test(chapter.id) || chapterIds.has(chapter.id)) throw new OperatorError(`invalid or duplicate chapter id ${chapter.id}`);
      chapterIds.add(chapter.id);
      const start = finitePositive(chapter.startSec, `start of ${chapter.id}`, true);
      const length = finitePositive(chapter.durationSec, `duration of ${chapter.id}`);
      if (start + length > duration + 1) throw new OperatorError(`chapter ${chapter.id} extends past its asset`);
      statements.push(
        db
          .prepare('INSERT INTO chapters (book_id, id, asset_id, position, title, start_sec, duration_sec) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .bind(input.id, chapter.id, asset.id, chapterPosition++, text(chapter.title, 'chapter title', 300), start, length),
      );
    }
  });
  if (input.coverImage) {
    const ext = Object.hasOwn(COVER_TYPES, input.coverImage.contentType) ? COVER_TYPES[input.coverImage.contentType] : undefined;
    if (!ext || !ID_PATTERN.test(input.coverImage.id) || assetIds.has(input.coverImage.id)) throw new OperatorError('invalid cover image');
    if (input.coverImage.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(input.coverImage.sha256)) throw new OperatorError('invalid sha256 for cover image');
    if (input.coverImage.bytes !== undefined && (!Number.isSafeInteger(input.coverImage.bytes) || input.coverImage.bytes <= 0)) throw new OperatorError('invalid byte size for cover image');
    statements.push(
      db
        .prepare(
          `INSERT INTO book_assets (id, book_id, kind, position, object_key, content_type, format, byte_length, duration_sec, sha256, status, created_at)
           VALUES (?, ?, 'cover', 0, ?, ?, NULL, ?, 0, ?, 'pending', ?)`,
        )
        .bind(input.coverImage.id, input.id, objectKeyFor(input.id, input.coverImage.id, ext), input.coverImage.contentType, input.coverImage.bytes ?? 0, input.coverImage.sha256 ?? null, now),
    );
  }
  const cover = input.cover ? JSON.stringify({ background: String(input.cover.background), accent: String(input.cover.accent), motif: String(input.cover.motif) }) : null;
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO books (id, title, author, narrator, description, cover_style, duration_sec, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
        )
        .bind(input.id, title, author, narrator, description, cover, total, now, now),
      ...statements,
      auditStatement(db, now, 'operator', 'book.created', input.id),
    ]);
  } catch (error) {
    throw new OperatorError(`could not create book: ${(error as Error).message}`);
  }
  return { bookId: input.id };
}

/** Uploads bytes for a pending asset to private storage, verifying size/sha256 when declared. */
export async function uploadAsset(db: D1Database, store: ObjectStore, bookId: string, assetId: string, bytes: Uint8Array<ArrayBuffer>, now: number): Promise<void> {
  const asset = await db
    .prepare("SELECT a.object_key, a.content_type, a.byte_length, a.sha256, b.status FROM book_assets a JOIN books b ON b.id = a.book_id WHERE a.id = ? AND a.book_id = ?")
    .bind(assetId, bookId)
    .first<{ object_key: string; content_type: string; byte_length: number; sha256: string | null; status: string }>();
  if (!asset) throw new OperatorError('unknown asset for this book');
  if (asset.status !== 'draft' && asset.status !== 'ingesting') throw new OperatorError(`cannot upload to a book in status ${asset.status}`);
  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
  if ((asset.byte_length && asset.byte_length !== bytes.byteLength) || (asset.sha256 && asset.sha256 !== digest)) {
    await markFailed(db, bookId, 'asset_integrity_mismatch', now);
    throw new OperatorError(`asset ${assetId} does not match its declared size/sha256; book marked failed`);
  }
  await db.prepare("UPDATE books SET status = 'ingesting', updated_at = ? WHERE id = ? AND status = 'draft'").bind(now, bookId).run();
  const info = await store.put(asset.object_key, bytes, asset.content_type);
  await db
    .prepare("UPDATE book_assets SET status = 'uploaded', byte_length = ?, sha256 = ? WHERE id = ? AND book_id = ?")
    .bind(info.size, digest, assetId, bookId)
    .run();
}

export async function markFailed(db: D1Database, bookId: string, reason: string, now: number): Promise<void> {
  await db.batch([
    db.prepare("UPDATE books SET status = 'failed', updated_at = ? WHERE id = ? AND status IN ('draft', 'ingesting', 'ready')").bind(now, bookId),
    auditStatement(db, now, 'operator', 'book.ingest_failed', bookId, { reason }),
  ]);
}

/**
 * Origin-backed ingest: the audio already lives on the private origin (your
 * storage behind a small gateway), so nothing is uploaded. Each pending asset
 * is checked with an authenticated HEAD through the configured origin; its
 * size must match the declared byte length. All assets must declare sha256
 * and size in the trusted manifest: the Worker does not re-download to hash,
 * but every device verifies the downloaded file against them before use.
 */
export async function attachOriginAssets(db: D1Database, reader: MediaReader, bookId: string, now: number): Promise<void> {
  if (reader.kind !== 'origin') throw new OperatorError('attachOriginAssets needs the origin media reader');
  const book = await db.prepare('SELECT status FROM books WHERE id = ?').bind(bookId).first<{ status: string }>();
  if (!book) throw new OperatorError('unknown book');
  if (book.status !== 'draft' && book.status !== 'ingesting') throw new OperatorError(`cannot attach assets to a book in status ${book.status}`);
  const assets = await db
    .prepare("SELECT id, kind, object_key, byte_length, sha256 FROM book_assets WHERE book_id = ? AND status = 'pending'")
    .bind(bookId)
    .all<{ id: string; kind: string; object_key: string; byte_length: number; sha256: string | null }>();
  for (const asset of assets.results) {
    // Devices verify downloads against these values, so they must come from the trusted manifest.
    if (!asset.sha256 || !/^[0-9a-f]{64}$/.test(asset.sha256) || !Number.isSafeInteger(asset.byte_length) || asset.byte_length <= 0) {
      await markFailed(db, bookId, 'origin_asset_manifest_incomplete', now);
      throw new OperatorError(`origin asset ${asset.id} needs a declared sha256 and byte size; book marked failed`);
    }
    const info = await reader.head({ assetId: asset.id, objectKey: asset.object_key });
    if (!info || info.size === 0 || (asset.byte_length && asset.byte_length !== info.size)) {
      await markFailed(db, bookId, 'origin_asset_missing_or_mismatched', now);
      throw new OperatorError(`origin asset ${asset.id} is missing or does not match its declared size; book marked failed`);
    }
    await db.batch([
      db.prepare("UPDATE books SET status = 'ingesting', updated_at = ? WHERE id = ? AND status = 'draft'").bind(now, bookId),
      db.prepare("UPDATE book_assets SET status = 'uploaded', byte_length = ? WHERE id = ? AND book_id = ? AND status = 'pending'").bind(info.size, asset.id, bookId),
    ]);
  }
}

/** Verifies every asset is present at the media source with the recorded size, then marks the book ready. */
export async function markReady(db: D1Database, reader: MediaReader, bookId: string, now: number): Promise<void> {
  const book = await db.prepare('SELECT status FROM books WHERE id = ?').bind(bookId).first<{ status: string }>();
  if (!book) throw new OperatorError('unknown book');
  if (book.status !== 'ingesting' && book.status !== 'draft') throw new OperatorError(`cannot mark ready from ${book.status}`);
  const assets = await db
    .prepare('SELECT id, kind, object_key, byte_length, sha256, status FROM book_assets WHERE book_id = ?')
    .bind(bookId)
    .all<{ id: string; kind: string; object_key: string; byte_length: number; sha256: string | null; status: string }>();
  for (const asset of assets.results) {
    const info = asset.status === 'uploaded' ? await reader.head({ assetId: asset.id, objectKey: asset.object_key }) : null;
    if (!info || info.size !== asset.byte_length || info.size === 0 || !asset.sha256 || !/^[0-9a-f]{64}$/.test(asset.sha256)) {
      await markFailed(db, bookId, 'asset_missing_or_mismatched', now);
      throw new OperatorError(`asset ${asset.id} is missing or mismatched; book marked failed`);
    }
  }
  await db.batch([
    db.prepare("UPDATE books SET status = 'ready', updated_at = ? WHERE id = ? AND status IN ('draft', 'ingesting')").bind(now, bookId),
    auditStatement(db, now, 'operator', 'book.ready', bookId),
  ]);
}

/**
 * Publishes a ready (or previously unpublished) book. Idempotent: publishing an
 * already-published book changes nothing and never creates a second event.
 * Returns whether this call performed the transition and whether it created
 * the (first and only) notification event for the book.
 */
export async function publishBook(db: D1Database, bookId: string, now: number, actor = 'operator'): Promise<{ transitioned: boolean; eventCreated: boolean }> {
  // One transaction: the audit row is inserted only when the transition applies, and the
  // status change and the (first and only) outbox event are conditioned on that exact row.
  const guard = guardAudit(db, now, actor, 'book.published', 'id', "FROM books WHERE id = ? AND status IN ('ready', 'unpublished')", [bookId]);
  const [audit, , event] = await db.batch([
    guard.statement,
    db
      .prepare(`UPDATE books SET status = 'published', published_at = COALESCE(published_at, ?1), updated_at = ?1 WHERE id = ?2 AND status IN ('ready', 'unpublished') AND ${GUARD}`)
      .bind(now, bookId, guard.auditId),
    db
      .prepare(
        `INSERT INTO notification_events (id, kind, book_id, dedupe_key, status, created_at)
         SELECT ?1, 'book_published', b.id, 'book_published:' || b.id, 'pending', ?2 FROM books b
         WHERE b.id = ?3 AND b.status = 'published' AND ${GUARD.replace('?', '?4')}
         ON CONFLICT (dedupe_key) DO NOTHING`,
      )
      .bind(newId('evt'), now, bookId, guard.auditId),
  ]);
  const transitioned = (audit!.meta.changes ?? 0) === 1;
  if (!transitioned) {
    const book = await db.prepare('SELECT status FROM books WHERE id = ?').bind(bookId).first<{ status: string }>();
    if (!book) throw new OperatorError('unknown book');
    if (book.status !== 'published') throw new OperatorError(`cannot publish a book in status ${book.status}`);
    return { transitioned: false, eventCreated: false };
  }
  return { transitioned, eventCreated: (event!.meta.changes ?? 0) === 1 };
}

/** With an `actor` (console), the change, grant removal and audit are one guarded batch. */
export async function unpublishBook(db: D1Database, bookId: string, now: number, actor?: string): Promise<boolean> {
  if (actor !== undefined) {
    const guard = guardAudit(db, now, actor, 'book.unpublished', 'id', "FROM books WHERE id = ? AND status = 'published'", [bookId]);
    const [audit] = await db.batch([
      guard.statement,
      db.prepare(`UPDATE books SET status = 'unpublished', updated_at = ? WHERE id = ? AND status = 'published' AND ${GUARD}`).bind(now, bookId, guard.auditId),
      db.prepare(`DELETE FROM media_grants WHERE book_id = ? AND ${GUARD}`).bind(bookId, guard.auditId),
    ]);
    return (audit!.meta.changes ?? 0) === 1;
  }
  const [result] = await db.batch([
    db.prepare("UPDATE books SET status = 'unpublished', updated_at = ? WHERE id = ? AND status = 'published'").bind(now, bookId),
    db.prepare('DELETE FROM media_grants WHERE book_id = ?').bind(bookId),
    auditStatement(db, now, 'operator', 'book.unpublished', bookId),
  ]);
  return (result!.meta.changes ?? 0) === 1;
}

export type BookMetadataPatch = { title?: unknown; author?: unknown; narrator?: unknown; description?: unknown };

/**
 * Edits catalogue metadata with the SAME rules as createDraftBook (trimmed; title and author
 * required, 1-300 characters; narrator up to 300 and description up to 5000, either may be
 * cleared with an empty string). Audit detail lists only the changed field names.
 * Returns false when the book does not exist.
 */
export async function updateBookMetadata(db: D1Database, bookId: string, patch: BookMetadataPatch, now: number, actor = 'operator'): Promise<boolean> {
  const sets: string[] = [];
  const binds: unknown[] = [];
  const fields: string[] = [];
  const optional = (value: unknown, field: string, max: number) => (value === '' ? '' : text(value, field, max));
  if (patch.title !== undefined) (sets.push('title = ?'), binds.push(text(patch.title, 'title', 300)), fields.push('title'));
  if (patch.author !== undefined) (sets.push('author = ?'), binds.push(text(patch.author, 'author', 300)), fields.push('author'));
  if (patch.narrator !== undefined) (sets.push('narrator = ?'), binds.push(optional(patch.narrator, 'narrator', 300)), fields.push('narrator'));
  if (patch.description !== undefined) (sets.push('description = ?'), binds.push(optional(patch.description, 'description', 5000)), fields.push('description'));
  if (sets.length === 0) throw new OperatorError('nothing to change');
  const guard = guardAudit(db, now, actor, 'book.metadata_updated', 'id', 'FROM books WHERE id = ?', [bookId], { fields });
  const [audit] = await db.batch([guard.statement, db.prepare(`UPDATE books SET ${sets.join(', ')}, updated_at = ? WHERE id = ? AND ${GUARD}`).bind(...binds, now, bookId, guard.auditId)]);
  return (audit!.meta.changes ?? 0) === 1;
}

