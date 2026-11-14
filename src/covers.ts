/**
 * GET|HEAD /v1/books/:bookId/cover: the book's uploaded cover image for signed-in
 * members, so the app can show real artwork while browsing without minting
 * download grants.
 *
 * - Session-authenticated (Bearer pbs_…), membership re-checked; published books only.
 * - The asset reference, content type, size and SHA-256 come from the trusted
 *   catalogue row (book_assets), never from the request. Nothing from the client
 *   request (headers, query) is forwarded to the media source.
 * - Streams through the configured MediaReader (private R2 or the private origin);
 *   no Range support (covers are small and capped at MAX_COVER_BYTES).
 * - The ETag is the catalogue SHA-256 in quotes. The bytes are not re-hashed here
 *   (that would mean buffering); the source must return exactly the recorded size
 *   or the request fails.
 * - Caching: the bare URL can change content when a cover is replaced, so it must be
 *   revalidated (`private, no-cache` + ETag). `?v=<sha256>` names one exact cover: it is
 *   served `immutable` only while that hash is the book's current cover, and is `404`
 *   otherwise, so a stale versioned URL can never be answered with newer bytes.
 */
import { authenticate } from './auth/sessions.ts';
import { servableCover } from './catalogue.ts';
import type { Deps } from './deps.ts';
import { HttpError, ID_PATTERN } from './http.ts';
import { MediaSourceError, type AssetRef } from './storage.ts';

type CoverRow = { id: string; object_key: string; content_type: string; byte_length: number; sha256: string | null };

function coverError(status: number, code: string): Response {
  return new Response(JSON.stringify({ error: code }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', vary: 'Authorization' },
  });
}

/** RFC 9110 §13.1.2: weak comparison, `*` matches any current representation. */
export function ifNoneMatchHits(header: string | null, etag: string): boolean {
  if (header === null) return false;
  if (header.trim() === '*') return true;
  return header.split(',').some((candidate) => candidate.trim().replace(/^W\//, '') === etag);
}

export async function serveCover(deps: Deps, request: Request, bookId: string): Promise<Response> {
  await authenticate(deps, request);
  if (!ID_PATTERN.test(bookId)) throw new HttpError(404, 'not_found');
  const row = await deps.db
    .prepare(
      `SELECT a.id, a.object_key, a.content_type, a.byte_length, a.sha256
       FROM books b JOIN book_assets a ON a.book_id = b.id AND a.kind = 'cover' AND a.status = 'uploaded'
       WHERE b.id = ? AND b.status = 'published'
       ORDER BY a.position, a.id LIMIT 1`,
    )
    .bind(bookId)
    .first<CoverRow>();
  // Unknown, unpublished, no cover, disallowed type, missing checksum or over the size cap: one answer.
  const cover = row ? servableCover(row) : null;
  if (!row || !cover) throw new HttpError(404, 'not_found');

  // `?v=` is compared with the catalogue hash only; it never reaches the media source.
  const version = new URL(request.url).searchParams.get('v');
  if (version !== null && version !== cover.sha256) throw new HttpError(404, 'not_found');

  const etag = `"${cover.sha256}"`;
  const headers: Record<string, string> = {
    'content-type': cover.contentType,
    etag,
    'cache-control': version === null ? 'private, no-cache' : 'private, max-age=604800, immutable',
    // The URL is shared by every member; the response depends on the session.
    vary: 'Authorization',
    'x-content-type-options': 'nosniff',
    'content-disposition': 'inline',
    'referrer-policy': 'no-referrer',
    // An image opened directly as a document gets no script, plugin or subresource capability.
    'content-security-policy': "default-src 'none'; sandbox",
  };
  if (ifNoneMatchHits(request.headers.get('if-none-match'), etag)) return new Response(null, { status: 304, headers });

  const ref: AssetRef = { assetId: row.id, objectKey: row.object_key };
  try {
    if (request.method === 'HEAD') {
      const info = await deps.media.head(ref);
      if (!info) return missing(deps);
      if (info.size !== cover.byteLength) return mismatch(deps);
      return new Response(null, { status: 200, headers: { ...headers, 'content-length': String(cover.byteLength) } });
    }
    const object = await deps.media.get(ref);
    if (!object) return missing(deps);
    if (object.size !== cover.byteLength) {
      await object.body.cancel().catch(() => undefined);
      return mismatch(deps);
    }
    return new Response(object.body, { status: 200, headers: { ...headers, 'content-length': String(cover.byteLength) } });
  } catch (error) {
    // Unreachable/misbehaving source: generic answer, no URL, key, status body or storage detail.
    deps.log('media_source_error', { source: deps.media.kind, route: 'cover', code: error instanceof MediaSourceError ? error.code : 'unexpected' });
    return coverError(502, 'media_unavailable');
  }
}

function missing(deps: Deps): Response {
  deps.log('media_object_missing', { route: 'cover' });
  return coverError(404, 'not_found');
}

function mismatch(deps: Deps): Response {
  // The stored object does not match the catalogue size: never serve it under the recorded ETag.
  deps.log('media_source_error', { source: deps.media.kind, route: 'cover', code: 'cover_size_mismatch' });
  return coverError(502, 'media_unavailable');
}
