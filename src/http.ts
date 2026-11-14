/** HTTP helpers shared by route handlers. */

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra: Record<string, unknown> | undefined;
  constructor(status: number, code: string, extra?: Record<string, unknown>) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const BASE_HEADERS: Record<string, string> = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

export function errorResponse(status: number, code: string, extra?: Record<string, unknown>): Response {
  return json({ error: code, ...(extra ?? {}) }, status);
}

export const MAX_JSON_BYTES = 16 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

/**
 * Reads at most `limit` bytes from a request body stream, counting UTF-8 bytes
 * as they arrive and cancelling the stream as soon as the limit is exceeded,
 * whatever Content-Length says (or whether it is present at all). Never
 * buffers more than `limit` bytes plus one chunk.
 */
export async function readBodyBytes(request: Request, limit: number): Promise<Uint8Array> {
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const n = Number(declared);
    if (!/^\d+$/.test(declared.trim()) || !Number.isSafeInteger(n)) {
      await request.body?.cancel().catch(() => undefined);
      throw new HttpError(400, 'invalid_content_length');
    }
    if (n > limit) {
      await request.body?.cancel().catch(() => undefined);
      throw new HttpError(413, 'body_too_large');
    }
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(413, 'body_too_large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Reads a small JSON object body (≤16 KiB of UTF-8). Rejects non-JSON, arrays, oversize and invalid UTF-8. */
export async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const type = request.headers.get('content-type') ?? '';
  if (!/^application\/json\b/i.test(type)) {
    await request.body?.cancel().catch(() => undefined);
    throw new HttpError(415, 'json_required');
  }
  const bytes = await readBodyBytes(request, MAX_JSON_BYTES);
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    throw new HttpError(400, 'invalid_json');
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid_json');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new HttpError(400, 'invalid_json');
  return value as Record<string, unknown>;
}

/** Rejects unknown fields so a member cannot smuggle e.g. `role` into an update. */
export function onlyFields(body: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) throw new HttpError(400, 'unknown_field', { field: key });
  }
}

export function requireString(body: Record<string, unknown>, key: string, opts: { max: number; pattern?: RegExp; optional?: false }): string;
export function requireString(body: Record<string, unknown>, key: string, opts: { max: number; pattern?: RegExp; optional: true }): string | undefined;
export function requireString(body: Record<string, unknown>, key: string, opts: { max: number; pattern?: RegExp; optional?: boolean }): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) {
    if (opts.optional) return undefined;
    throw new HttpError(400, 'invalid_field', { field: key });
  }
  if (typeof value !== 'string' || value.length === 0 || value.length > opts.max) throw new HttpError(400, 'invalid_field', { field: key });
  if (opts.pattern && !opts.pattern.test(value)) throw new HttpError(400, 'invalid_field', { field: key });
  return value;
}

export function clientIp(request: Request): string {
  // Cloudflare sets CF-Connecting-IP and overwrites any client-supplied value.
  return request.headers.get('cf-connecting-ip') ?? 'unknown';
}

export const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
