import type { Deps } from './deps.ts';
import { HttpError, ID_PATTERN } from './http.ts';

/** Only published books are visible to members. Draft/ingesting/ready/failed/unpublished are not. */

export type BookRow = {
  id: string;
  title: string;
  author: string;
  narrator: string;
  description: string;
  cover_style: string | null;
  duration_sec: number;
  published_at: number | null;
  has_cover: number;
  cover_sha256: string | null;
  cover_content_type: string | null;
  cover_byte_length: number | null;
};

/** Cover images members may be served (the same allowlist the operator ingest accepts). */
export const COVER_CONTENT_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/webp'];
/** Larger covers are never served (GET /v1/books/:id/cover answers 404) and get `coverImage: null`. */
export const MAX_COVER_BYTES = 5 * 1024 * 1024;

export type CoverImage = { sha256: string; contentType: string; byteLength: number };

/**
 * The servable cover of a book, or null. A cover is servable only when its catalogue row carries an
 * allowlisted type, a positive size within the cap and a SHA-256 (which is also its ETag).
 */
export function servableCover(row: { sha256: string | null; content_type: string | null; byte_length: number | null }): CoverImage | null {
  const { sha256, content_type: contentType, byte_length: byteLength } = row;
  if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  if (!contentType || !COVER_CONTENT_TYPES.includes(contentType)) return null;
  if (typeof byteLength !== 'number' || !Number.isSafeInteger(byteLength) || byteLength <= 0 || byteLength > MAX_COVER_BYTES) return null;
  return { sha256, contentType, byteLength };
}

export function bookSummary(row: BookRow) {
  let cover: unknown = null;
  try {
    cover = row.cover_style ? JSON.parse(row.cover_style) : null;
  } catch {
    cover = null;
  }
  return {
    id: row.id,
    title: row.title,
    author: row.author,
    narrator: row.narrator,
    durationSec: row.duration_sec,
    publishedAt: row.published_at,
    coverStyle: cover,
    hasCoverImage: row.has_cover === 1,
    coverImage: servableCover({ sha256: row.cover_sha256, content_type: row.cover_content_type, byte_length: row.cover_byte_length }),
  };
}

const SORTS = {
  title: 'b.title COLLATE NOCASE ASC, b.id ASC',
  author: 'b.author COLLATE NOCASE ASC, b.title COLLATE NOCASE ASC, b.id ASC',
  recent: 'b.published_at DESC, b.id ASC',
} as const;

// The cover columns come from at most one uploaded cover asset (lowest position), so the join never
// multiplies book rows. `has_cover` keeps its original meaning for the shipped app.
export const SELECT_BOOK = `SELECT b.id, b.title, b.author, b.narrator, b.description, b.cover_style, b.duration_sec, b.published_at,
  EXISTS (SELECT 1 FROM book_assets a WHERE a.book_id = b.id AND a.kind = 'cover' AND a.status = 'uploaded') AS has_cover,
  c.sha256 AS cover_sha256, c.content_type AS cover_content_type, c.byte_length AS cover_byte_length
  FROM books b
  LEFT JOIN book_assets c ON c.id = (
    SELECT a.id FROM book_assets a WHERE a.book_id = b.id AND a.kind = 'cover' AND a.status = 'uploaded' ORDER BY a.position, a.id LIMIT 1
  )`;

/** Validates the optional `author` filter: 1-300 characters after trimming. Absent means no filter. */
function authorFilter(params: URLSearchParams): string | null {
  if (!params.has('author')) return null;
  const author = (params.get('author') ?? '').trim();
  if (author.length === 0 || author.length > 300) throw new HttpError(400, 'invalid_author');
  return author;
}

export async function listBooks(deps: Deps, params: URLSearchParams) {
  const q = (params.get('q') ?? '').trim();
  if (q.length > 100) throw new HttpError(400, 'invalid_query');
  const sortKey = params.get('sort') ?? 'title';
  if (!Object.hasOwn(SORTS, sortKey)) throw new HttpError(400, 'invalid_sort');
  const limit = Number(params.get('limit') ?? '50');
  const offset = Number(params.get('offset') ?? '0');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, 'invalid_limit');
  if (!Number.isInteger(offset) || offset < 0 || offset > 10_000) throw new HttpError(400, 'invalid_offset');
  const author = authorFilter(params);

  const where = ["b.status = 'published'"];
  const binds: unknown[] = [];
  if (q) {
    // D1 caps LIKE/GLOB patterns at 50 bytes; the accepted query can be longer (especially UTF-8).
    // Literal substring matching preserves the existing ASCII case folding and wildcard behavior.
    where.push('(instr(lower(b.title), lower(?)) > 0 OR instr(lower(b.author), lower(?)) > 0 OR instr(lower(b.narrator), lower(?)) > 0)');
    binds.push(q, q, q);
  }
  if (author !== null) {
    // Case-insensitive (ASCII, like the rest of the catalogue) exact match; no LIKE, so no pattern limit.
    where.push('b.author = ? COLLATE NOCASE');
    binds.push(author);
  }
  const sql = `${SELECT_BOOK} WHERE ${where.join(' AND ')} ORDER BY ${SORTS[sortKey as keyof typeof SORTS]} LIMIT ? OFFSET ?`;
  const rows = await deps.db.prepare(sql).bind(...binds, limit + 1, offset).all<BookRow>();
  const items = rows.results.slice(0, limit).map(bookSummary);
  return { items, nextOffset: rows.results.length > limit ? offset + limit : null };
}

export async function getPublishedBook(deps: Deps, bookId: string) {
  if (!ID_PATTERN.test(bookId)) throw new HttpError(404, 'not_found');
  const row = await deps.db.prepare(`${SELECT_BOOK} WHERE b.id = ? AND b.status = 'published'`).bind(bookId).first<BookRow>();
  if (!row) throw new HttpError(404, 'not_found');
  const [assets, chapters] = await deps.db.batch<Record<string, unknown>>([
    deps.db
      .prepare("SELECT id, format, duration_sec, byte_length, content_type, sha256 FROM book_assets WHERE book_id = ? AND kind = 'audio' AND status = 'uploaded' ORDER BY position")
      .bind(bookId),
    deps.db.prepare('SELECT id, asset_id, title, start_sec, duration_sec FROM chapters WHERE book_id = ? ORDER BY position').bind(bookId),
  ]);
  return {
    ...bookSummary(row),
    description: row.description,
    assets: (assets!.results as { id: string; format: string; duration_sec: number; byte_length: number; content_type: string; sha256: string | null }[]).map((a) => ({
      id: a.id,
      format: a.format,
      contentType: a.content_type,
      durationSec: a.duration_sec,
      byteLength: a.byte_length,
      sha256: a.sha256,
      chapters: (chapters!.results as { id: string; asset_id: string; title: string; start_sec: number; duration_sec: number }[])
        .filter((c) => c.asset_id === a.id)
        .map((c) => ({ id: c.id, title: c.title, startSec: c.start_sec, durationSec: c.duration_sec })),
    })),
  };
}
