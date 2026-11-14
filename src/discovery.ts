/**
 * Member discovery for the app's server tab: the author index and the
 * one-call landing screen. Read-only; published books only, like the rest of
 * the member catalogue (catalogue.ts). Author strings are grouped
 * case-insensitively with SQLite's ASCII folding, the same folding the
 * `author` filter on GET /v1/books uses, so every listed author name finds its
 * books there.
 */
import { bookSummary, SELECT_BOOK, type BookRow } from './catalogue.ts';
import type { Deps } from './deps.ts';
import { HttpError } from './http.ts';

export const NEW_ARRIVALS = 12;
export const DISCOVER_AUTHORS = 50;

/**
 * One row per author group (lower(author)). The display name is the group's most common spelling;
 * ties go to the spelling published first, then to the binary-smallest spelling (deterministic).
 */
const AUTHOR_GROUPS = `WITH spellings AS (
    SELECT author, lower(author) AS k, COUNT(*) AS n, MIN(published_at) AS first_at, MAX(published_at) AS latest_at
    FROM books WHERE status = 'published' GROUP BY author
  ),
  ranked AS (
    SELECT author, n, first_at,
      ROW_NUMBER() OVER (PARTITION BY k ORDER BY n DESC, first_at ASC, author ASC) AS rn,
      SUM(n) OVER (PARTITION BY k) AS book_count,
      MAX(latest_at) OVER (PARTITION BY k) AS latest_published_at
    FROM spellings
  )`;

type AuthorRow = { name: string; book_count: number; latest_published_at: number | null };

function intParam(params: URLSearchParams, key: string, fallback: number, min: number, max: number, code: string): number {
  const raw = params.get(key);
  const value = raw === null ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new HttpError(400, code);
  return value;
}

/** GET /v1/authors?q=&limit=&offset= */
export async function listAuthors(deps: Deps, params: URLSearchParams) {
  const q = (params.get('q') ?? '').trim();
  if (q.length > 100) throw new HttpError(400, 'invalid_query');
  const limit = intParam(params, 'limit', 50, 1, 100, 'invalid_limit');
  const offset = intParam(params, 'offset', 0, 0, 10_000, 'invalid_offset');
  // instr(), not LIKE: D1 caps LIKE patterns at 50 bytes and wildcards must stay literal.
  const filter = q ? ' AND instr(lower(author), lower(?)) > 0' : '';
  const sql = `${AUTHOR_GROUPS}
    SELECT author AS name, book_count, latest_published_at FROM ranked WHERE rn = 1${filter}
    ORDER BY author COLLATE NOCASE ASC, author ASC LIMIT ? OFFSET ?`;
  const binds: unknown[] = q ? [q, limit + 1, offset] : [limit + 1, offset];
  const rows = await deps.db.prepare(sql).bind(...binds).all<AuthorRow>();
  return {
    items: rows.results.slice(0, limit).map((r) => ({ name: r.name, bookCount: r.book_count, latestPublishedAt: r.latest_published_at })),
    nextOffset: rows.results.length > limit ? offset + limit : null,
  };
}

/** GET /v1/discover: everything the tab's landing screen needs, in one Worker invocation and one D1 batch. */
export async function discover(deps: Deps) {
  const [total, arrivals, authors, authorCount] = await deps.db.batch<Record<string, unknown>>([
    deps.db.prepare("SELECT COUNT(*) AS n FROM books WHERE status = 'published'"),
    deps.db.prepare(`${SELECT_BOOK} WHERE b.status = 'published' ORDER BY b.published_at DESC, b.id ASC LIMIT ?`).bind(NEW_ARRIVALS),
    deps.db
      .prepare(`${AUTHOR_GROUPS} SELECT author AS name, book_count FROM ranked WHERE rn = 1 ORDER BY author COLLATE NOCASE ASC, author ASC LIMIT ?`)
      .bind(DISCOVER_AUTHORS),
    deps.db.prepare("SELECT COUNT(DISTINCT lower(author)) AS n FROM books WHERE status = 'published'"),
  ]);
  return {
    totalBooks: (total!.results[0] as { n: number }).n,
    newArrivals: (arrivals!.results as BookRow[]).map(bookSummary),
    authors: (authors!.results as { name: string; book_count: number }[]).map((r) => ({ name: r.name, bookCount: r.book_count })),
    authorCount: (authorCount!.results[0] as { n: number }).n,
  };
}
