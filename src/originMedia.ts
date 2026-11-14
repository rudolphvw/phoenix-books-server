/**
 * HTTP-origin media adapter: reads audio from a private, range-capable origin
 * (a small gateway you run in front of existing storage, such as a NAS)
 * instead of R2. Contract (owned by docs/configuration.md, implemented separately):
 *
 *   GET|HEAD <MEDIA_ORIGIN_URL>/v1/assets/<assetId>
 *   Authorization: Bearer <MEDIA_ORIGIN_KEY>      (Worker-to-origin only)
 *   CF-Access-Client-Id / CF-Access-Client-Secret (Cloudflare Access service
 *                                                  token, when configured)
 *   Range: bytes=a-b                              (GET, optional)
 *   -> 200 (Content-Length, ETag) | 206 (Content-Range bytes a-b/size) | 404
 *   No URL tokens, listings, uploads or admin API.
 *
 * Safety properties:
 * - Exactly one static origin from configuration; the path is built from an
 *   asset id read from the catalogue and validated against ID_PATTERN. No
 *   client-supplied URL, header or host ever reaches fetch (no SSRF).
 * - redirect: 'manual'; any 3xx is an error, so the origin credential can never
 *   be forwarded to another host.
 * - The origin key is sent only to that origin and never returned or logged;
 *   origin response bodies/headers are not copied to clients except validated
 *   length/range/ETag values.
 * - The optional Cloudflare Access service-token pair is a SEPARATE layer in
 *   front of the origin: it is sent as the two documented headers on every
 *   request to that same static origin, in addition to (never instead of) the
 *   origin's own Bearer key. No Access cookie or JWT is read, stored or sent;
 *   an Access denial (302 to a login page, 401/403, or an HTML page) is a
 *   MediaSourceError and never reaches clients.
 * - Bodies are streamed through (response.body), never buffered.
 * - Responses are validated (status, Content-Length, exact Content-Range) and
 *   a mismatch fails the request rather than serving the wrong bytes.
 */
import { ID_PATTERN } from './http.ts';
import { MediaSourceError, type AssetRef, type ByteRange, type MediaReader, type ObjectBody, type ObjectInfo } from './storage.ts';

/**
 * Cloudflare Access service token (Service Auth policy). Contract:
 * https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/
 * (checked 9 November 2026, page updated 2 November 2026).
 */
export type AccessServiceToken = { clientId: string; clientSecret: string };
/** `access: null` means no Access layer (local/test loopback only; config.ts enforces that). */
export type OriginConfig = { origin: string; key: string; access: AccessServiceToken | null };
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

const HEADERS_TIMEOUT_MS = 10_000;

/**
 * Client IDs are documented by example only (`<32 hex>.access`); accept a bounded,
 * header-safe `<token>.access`. Client Secrets: new `cfast_` + 40 alphanumerics + an
 * 8-character checksum, or the legacy 64-hex form. The checksum's alphabet is not
 * documented, so it is only bounded to header-safe characters and NOT verified here
 * (Cloudflare verifies it). These shapes exclude CR/LF, spaces and any separator.
 */
const ACCESS_CLIENT_ID = /^[A-Za-z0-9]{16,64}\.access$/;
const ACCESS_SECRET_CFAST = /^cfast_[A-Za-z0-9]{40}[A-Za-z0-9_-]{8}$/;
const ACCESS_SECRET_LEGACY = /^[0-9a-f]{64}$/;
const ACCESS_PLACEHOLDER = /^(.)\1+$|change.?me|example|placeholder|dummy|xxxx|0{16}/i;

export type AccessParse = { ok: true; token: AccessServiceToken } | { ok: false; problem: string };

/**
 * Validates an Access service-token pair. Both halves are required together; problems
 * name the field but never echo a value.
 */
export function parseAccessServiceToken(clientId: unknown, clientSecret: unknown): AccessParse {
  if (typeof clientId !== 'string' || typeof clientSecret !== 'string' || clientId === '' || clientSecret === '') {
    return { ok: false, problem: 'the Access client id and client secret must both be set' };
  }
  if (!ACCESS_CLIENT_ID.test(clientId)) return { ok: false, problem: 'the Access client id must look like <id>.access (no spaces or line breaks)' };
  const idPart = clientId.slice(0, -'.access'.length);
  if (!ACCESS_SECRET_CFAST.test(clientSecret) && !ACCESS_SECRET_LEGACY.test(clientSecret)) {
    return { ok: false, problem: 'the Access client secret must be cfast_ + 48 characters or 64 hex characters (no spaces or line breaks)' };
  }
  const secretBody = clientSecret.startsWith('cfast_') ? clientSecret.slice(6) : clientSecret;
  if (ACCESS_PLACEHOLDER.test(idPart) || ACCESS_PLACEHOLDER.test(secretBody) || new Set(secretBody).size < 10) {
    return { ok: false, problem: 'the Access service token looks like a placeholder or low-entropy value' };
  }
  return { ok: true, token: { clientId, clientSecret } };
}

function assetUrl(config: OriginConfig, ref: AssetRef): string {
  if (!ID_PATTERN.test(ref.assetId)) throw new MediaSourceError('invalid_asset_id');
  return `${config.origin}/v1/assets/${ref.assetId}`;
}

function requestHeaders(config: OriginConfig, range?: ByteRange): Record<string, string> {
  // Fixed header set: nothing from the caller, no cookies, no forwarded client headers.
  const headers: Record<string, string> = { authorization: `Bearer ${config.key}`, accept: '*/*' };
  if (config.access) {
    headers['cf-access-client-id'] = config.access.clientId;
    headers['cf-access-client-secret'] = config.access.clientSecret;
  }
  if (range) headers.range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
  return headers;
}

async function originFetch(fetchImpl: FetchLike, config: OriginConfig, ref: AssetRef, method: 'GET' | 'HEAD', range?: ByteRange): Promise<Response> {
  const url = assetUrl(config, ref);
  const headers = requestHeaders(config, range);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  // The timer bounds only the wait for response headers; the body then streams freely.
  // It does not rely on the fetch implementation honouring the abort signal: if the
  // deadline wins the race, a late response is discarded unread.
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new MediaSourceError('origin_timeout'));
    }, HEADERS_TIMEOUT_MS);
  });
  const pending = Promise.resolve().then(() => fetchImpl(url, { method, headers, redirect: 'manual', signal: controller.signal }));
  try {
    return await Promise.race([pending, deadline]);
  } catch {
    if (timedOut) {
      void pending.then(discard, () => undefined);
      throw new MediaSourceError('origin_timeout');
    }
    throw new MediaSourceError('origin_unreachable');
  } finally {
    clearTimeout(timer);
  }
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

function parseLength(response: Response): number | null {
  const raw = response.headers.get('content-length');
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

function etagOf(response: Response): string | null {
  const etag = response.headers.get('etag');
  return etag && etag.length <= 200 && /^(W\/)?"[\x21\x23-\x7e]*"$/.test(etag) ? etag : null;
}

/**
 * The origin never answers with HTML. An HTML page means something in front of it (for
 * example an Access login or block page) answered instead, so it is never treated as a
 * file or as a genuine 404.
 */
function isHtml(response: Response): boolean {
  return /^\s*(text\/html|application\/xhtml)/i.test(response.headers.get('content-type') ?? '');
}

async function classify(response: Response): Promise<null> {
  await discard(response);
  if (isHtml(response)) throw new MediaSourceError('origin_unexpected_html');
  if (response.status === 404) return null;
  if (response.status >= 300 && response.status < 400) throw new MediaSourceError('origin_redirect_refused');
  if (response.status === 401 || response.status === 403) throw new MediaSourceError('origin_auth_failed');
  throw new MediaSourceError(`origin_status_${response.status}`);
}

export function httpOriginMediaReader(config: OriginConfig, fetchImpl: FetchLike = (input, init) => fetch(input, init)): MediaReader {
  return {
    kind: 'origin',
    async head(ref): Promise<ObjectInfo | null> {
      const response = await originFetch(fetchImpl, config, ref, 'HEAD');
      if (response.status !== 200 || isHtml(response)) return classify(response);
      await discard(response);
      const size = parseLength(response);
      const etag = etagOf(response);
      if (size === null || etag === null) throw new MediaSourceError('origin_invalid_head');
      return { size, etag, uploaded: new Date(0) };
    },
    async get(ref, range): Promise<ObjectBody | null> {
      const response = await originFetch(fetchImpl, config, ref, 'GET', range);
      const expected = range ? 206 : 200;
      if (isHtml(response)) return classify(response);
      if (response.status !== expected) {
        if (response.status === 200 || response.status === 206 || response.status === 416) {
          await discard(response);
          throw new MediaSourceError('origin_range_mismatch');
        }
        return classify(response);
      }
      const etag = etagOf(response);
      const length = parseLength(response);
      let size: number | null = null;
      if (range) {
        const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
        if (m) {
          const start = Number(m[1]);
          const end = Number(m[2]);
          const total = Number(m[3]);
          if ([start, end, total].every(Number.isSafeInteger) && start === range.offset && end === range.offset + range.length - 1 && total > end) size = total;
        }
        if (size === null || length !== range.length) {
          await discard(response);
          throw new MediaSourceError('origin_range_mismatch');
        }
      } else {
        size = length;
      }
      if (size === null || etag === null || !response.body) {
        await discard(response);
        throw new MediaSourceError('origin_invalid_response');
      }
      return { size, etag, uploaded: new Date(0), body: response.body };
    },
  };
}
