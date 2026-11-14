/**
 * Private DOWNLOAD delivery (download only: the app downloads complete files,
 * verifies size + SHA-256 against the manifest, commits them locally and plays
 * only local files; no remote playback source is ever handed to the player).
 * Range/HEAD/If-Range are kept because resumable, bounded-memory downloads
 * need them; responses stream from storage rather than buffering whole files.
 *
 * POST /v1/books/:bookId/media-grants (session auth) issues short-lived,
 * member- and asset-scoped grants. Each grant is a stable, credential-free
 * asset URI (/v1/media/asset/<assetId>) plus a SENSITIVE Authorization header
 * (`Bearer pbm_…`) — shaped as the app's EngineSource `{ uri, headers }`.
 * No credential ever appears in a URL (path-token mode was removed: URLs end
 * up in edge, proxy, player and crash logs). A grant is a random 256-bit token
 * stored hashed. It can be used for any number of GET/HEAD/Range requests
 * until it expires (so seeking, retries and resumed downloads work),
 * but EVERY request re-checks that the member is still active, the book is
 * still published and the asset still belongs to it. Expired or revoked access
 * cannot mint new grants; the app must call the grant endpoint again (with its
 * session) to refresh.
 */
import type { AuthContext } from './auth/sessions.ts';
import { newOpaqueToken, sha256Hex } from './crypto.ts';
import type { Deps } from './deps.ts';
import { HttpError, ID_PATTERN, onlyFields } from './http.ts';
import { hit, LIMITS } from './ratelimit.ts';
import { MediaSourceError, type AssetRef, type ByteRange } from './storage.ts';

export const GRANT_TTL_MS = 15 * 60_000;
/**
 * Optional longer lifetime for grants handed to the phone's background transfer service
 * (`lifetime: "extended"`, docs/configuration.md#downloads). 30 minutes, a deliberate choice
 * (13 November 2026): enough for a typical book file on an ordinary connection (1 GB at about
 * 4.5 Mbit/s), while a leaked grant stays usable for at most twice today's 15 minutes. A transfer
 * that outlasts it fails as `grant-rejected` and is refreshed and resumed from the bytes on disk.
 * The server re-checks membership, publication and the asset on EVERY media request whatever the
 * lifetime, and revocation deletes these grants like any other.
 */
export const EXTENDED_GRANT_TTL_MS = 30 * 60_000;
export const GRANT_LIFETIMES = ['standard', 'extended'] as const;
const GRANT_TOKEN = /^pbm_[A-Za-z0-9_-]{43}$/;
const MAX_ASSETS_PER_REQUEST = 200;

type AssetRow = { id: string; kind: 'audio' | 'cover'; position: number; format: string | null; content_type: string; byte_length: number; duration_sec: number; sha256: string | null };

export type DownloadGrant = {
  assetId: string;
  kind: 'audio' | 'cover';
  position: number;
  format: string | null;
  contentType: string;
  /** Exact size and SHA-256 the device must verify before committing the file. */
  byteLength: number;
  sha256: string;
  durationSec: number;
  /** Stable, credential-free URI plus the SENSITIVE Authorization header. Download only. */
  download: { uri: string; headers: { Authorization: string } };
};

export async function issueGrants(deps: Deps, auth: AuthContext, bookId: string, body: Record<string, unknown>, origin: string) {
  onlyFields(body, ['assetIds', 'includeCover', 'lifetime']);
  if (!ID_PATTERN.test(bookId)) throw new HttpError(404, 'not_found');
  const assetIds = body.assetIds;
  if (assetIds !== undefined && (!Array.isArray(assetIds) || assetIds.length === 0 || assetIds.length > MAX_ASSETS_PER_REQUEST || !assetIds.every((id) => typeof id === 'string' && ID_PATTERN.test(id)))) {
    throw new HttpError(400, 'invalid_field', { field: 'assetIds' });
  }
  if (body.includeCover !== undefined && typeof body.includeCover !== 'boolean') throw new HttpError(400, 'invalid_field', { field: 'includeCover' });
  // Optional and additive: absent (every existing app) or "standard" keeps the 15-minute default.
  if (body.lifetime !== undefined && !(GRANT_LIFETIMES as readonly unknown[]).includes(body.lifetime)) throw new HttpError(400, 'invalid_field', { field: 'lifetime' });
  const ttl = body.lifetime === 'extended' ? EXTENDED_GRANT_TTL_MS : GRANT_TTL_MS;

  const now = deps.now();
  if (!(await hit(deps.db, deps.config.pepper, LIMITS.grantsPerMember, auth.member.id, now))) throw new HttpError(429, 'rate_limited');

  const book = await deps.db.prepare("SELECT id FROM books WHERE id = ? AND status = 'published'").bind(bookId).first();
  if (!book) throw new HttpError(404, 'not_found');
  const all = await deps.db
    .prepare("SELECT id, kind, position, format, content_type, byte_length, duration_sec, sha256 FROM book_assets WHERE book_id = ? AND status = 'uploaded' ORDER BY kind, position")
    .bind(bookId)
    .all<AssetRow>();
  let selected = all.results.filter((a) => a.kind === 'audio');
  if (assetIds) {
    const wanted = new Set(assetIds as string[]);
    selected = all.results.filter((a) => a.kind === 'audio' && wanted.has(a.id));
    if (selected.length !== wanted.size) throw new HttpError(404, 'not_found');
  }
  if (body.includeCover === true) selected = selected.concat(all.results.filter((a) => a.kind === 'cover'));
  // A book is only downloadable if every asset has a verifiable size and checksum.
  if (all.results.some((a) => !a.sha256 || !/^[0-9a-f]{64}$/.test(a.sha256) || a.byte_length <= 0)) {
    deps.log('download_manifest_incomplete', { route: 'download-grants' });
    throw new HttpError(409, 'book_not_downloadable');
  }
  const audio = all.results.filter((a) => a.kind === 'audio');

  const expiresAt = now + ttl;
  const grants: DownloadGrant[] = [];
  const inserts: D1PreparedStatement[] = [];
  const hashes: string[] = [];
  for (const asset of selected) {
    const token = newOpaqueToken('pbm_');
    const hash = await sha256Hex(token);
    hashes.push(hash);
    // Minted only while the issuing session is still live, checked inside the insert itself:
    // `authenticate` ran earlier, and sign-out-all (which revokes the sessions, then deletes the
    // member's grants) may have run in between. A separate re-check would race the same way.
    inserts.push(
      deps.db
        .prepare(
          `INSERT INTO media_grants (token_hash, member_id, book_id, asset_id, created_at, expires_at)
           SELECT ?, ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ? AND member_id = ? AND revoked_at IS NULL AND expires_at > ?)`,
        )
        .bind(hash, auth.member.id, bookId, asset.id, now, expiresAt, auth.sessionId, auth.member.id, now),
    );
    grants.push({
      assetId: asset.id,
      kind: asset.kind,
      position: asset.position,
      format: asset.format,
      contentType: asset.content_type,
      byteLength: asset.byte_length,
      sha256: asset.sha256!,
      durationSec: asset.duration_sec,
      // `uri` is stable and carries no credential; `headers.Authorization` is the secret.
      download: { uri: `${origin}/v1/media/asset/${asset.id}`, headers: { Authorization: `Bearer ${token}` } },
    });
  }
  if (inserts.length > 0) {
    const results = await deps.db.batch(inserts);
    if (results.some((r) => (r.meta.changes ?? 0) !== 1)) {
      // The session ended while this request ran. The batch is one transaction, so normally none
      // was inserted; remove any that were, and answer as for a revoked session.
      await deps.db.batch(hashes.map((h) => deps.db.prepare('DELETE FROM media_grants WHERE token_hash = ?').bind(h)));
      throw new HttpError(401, 'unauthenticated');
    }
  }
  deps.defer(deps.db.prepare('DELETE FROM media_grants WHERE expires_at < ?').bind(now - 24 * 60 * 60_000).run());
  return {
    bookId,
    expiresAt,
    // The complete-book manifest (all audio assets, even when only some grants were requested),
    // so the device can verify that every file is present and intact before playback.
    manifest: {
      totalBytes: audio.reduce((n, a) => n + a.byte_length, 0),
      assets: audio.map((a) => ({ assetId: a.id, position: a.position, byteLength: a.byte_length, sha256: a.sha256! })),
    },
    grants,
  };
}

type RangeDecision = { kind: 'full' } | { kind: 'partial'; range: ByteRange } | { kind: 'unsatisfiable' };

/**
 * Single byte-range parsing per RFC 9110 §14. Multi-range and syntactically
 * invalid headers are ignored (full 200 response), which the RFC permits.
 */
export function decideRange(header: string | null, size: number): RangeDecision {
  if (!header) return { kind: 'full' };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return { kind: 'full' };
  const [, startText, endText] = match;
  if (startText === '' && endText === '') return { kind: 'full' };
  if (startText === '') {
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix)) return { kind: 'full' };
    if (suffix === 0 || size === 0) return { kind: 'unsatisfiable' };
    const length = Math.min(suffix, size);
    return { kind: 'partial', range: { offset: size - length, length } };
  }
  const start = Number(startText);
  if (!Number.isSafeInteger(start)) return { kind: 'full' };
  let end = endText === '' ? Number.MAX_SAFE_INTEGER : Number(endText);
  if (!Number.isSafeInteger(end)) return { kind: 'full' };
  if (end < start) return { kind: 'full' }; // syntactically invalid range: ignore it
  if (start >= size) return { kind: 'unsatisfiable' };
  end = Math.min(end, size - 1);
  return { kind: 'partial', range: { offset: start, length: end - start + 1 } };
}

const MEDIA_HEADERS = {
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'accept-ranges': 'bytes',
  // The URI is shared by every member; the response depends on the credential.
  vary: 'Authorization',
  'content-disposition': 'attachment',
};

function mediaError(status: number, code: string): Response {
  return new Response(JSON.stringify({ error: code }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', vary: 'Authorization' },
  });
}

/** GET/HEAD /v1/media/asset/:assetId with `Authorization: Bearer pbm_...` (the only media route). */
export async function serveMedia(deps: Deps, request: Request, assetId: string): Promise<Response> {
  const match = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '');
  const token = match?.[1];
  if (!token || !GRANT_TOKEN.test(token) || !ID_PATTERN.test(assetId)) return mediaError(403, 'grant_invalid');
  const now = deps.now();
  const row = await deps.db
    .prepare(
      `SELECT a.id AS asset_id, a.object_key, a.content_type
       FROM media_grants g
       JOIN members m ON m.id = g.member_id
       JOIN books b ON b.id = g.book_id
       JOIN book_assets a ON a.id = g.asset_id AND a.book_id = g.book_id
       WHERE g.token_hash = ?1 AND g.expires_at > ?2 AND m.status = 'active' AND b.status = 'published' AND a.status = 'uploaded'
         AND g.asset_id = ?3`,
    )
    .bind(await sha256Hex(token), now, assetId)
    .first<{ asset_id: string; object_key: string; content_type: string }>();
  // One answer for unknown, expired, revoked-member and unpublished: the app refreshes via the grant endpoint.
  if (!row) return mediaError(403, 'grant_invalid');

  // The asset reference comes from the trusted catalogue row, never from the request.
  const ref: AssetRef = { assetId: row.asset_id, objectKey: row.object_key };
  try {
    return await streamAsset(deps, request, ref, row.content_type);
  } catch (error) {
    // Unreachable/misbehaving source: generic answer, no URL, key, status body or storage detail.
    deps.log('media_source_error', { source: deps.media.kind, code: error instanceof MediaSourceError ? error.code : 'unexpected' });
    return mediaError(502, 'media_unavailable');
  }
}

async function streamAsset(deps: Deps, request: Request, ref: AssetRef, contentType: string): Promise<Response> {
  const info = await deps.media.head(ref);
  if (!info) {
    deps.log('media_object_missing', { route: 'media' });
    return mediaError(404, 'media_unavailable');
  }

  const ifRange = request.headers.get('if-range');
  const rangeHeader = ifRange !== null && ifRange !== info.etag ? null : request.headers.get('range');
  const decision = decideRange(rangeHeader, info.size);
  const headers: Record<string, string> = { ...MEDIA_HEADERS, 'content-type': contentType, etag: info.etag };

  if (decision.kind === 'unsatisfiable') {
    return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${info.size}`, 'content-length': '0' } });
  }
  const range = decision.kind === 'partial' ? decision.range : null;
  const length = range ? range.length : info.size;
  headers['content-length'] = String(length);
  if (range) headers['content-range'] = `bytes ${range.offset}-${range.offset + range.length - 1}/${info.size}`;
  const status = range ? 206 : 200;

  if (request.method === 'HEAD') return new Response(null, { status, headers });

  const object = await deps.media.get(ref, range ?? undefined);
  if (!object) return mediaError(404, 'media_unavailable');
  if (object.etag !== info.etag || object.size !== info.size) {
    // Object replaced between HEAD and GET; let the client retry rather than mix versions.
    await object.body.cancel();
    return mediaError(503, 'media_changed_retry');
  }
  return new Response(object.body, { status, headers });
}
