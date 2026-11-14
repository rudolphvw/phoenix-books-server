/**
 * Object-storage port. The Worker uses the R2 adapter over the private MEDIA
 * bucket binding; unit tests may inject an in-memory implementation. Object
 * keys always come from the database (book_assets.object_key), never from
 * request input.
 */
export type ObjectInfo = { size: number; etag: string; uploaded: Date };
export type ByteRange = { offset: number; length: number };
export type ObjectBody = ObjectInfo & { body: ReadableStream<Uint8Array> };

export interface ObjectStore {
  head(key: string): Promise<ObjectInfo | null>;
  get(key: string, range?: ByteRange): Promise<ObjectBody | null>;
  put(key: string, data: ArrayBuffer | Uint8Array<ArrayBuffer> | ReadableStream, contentType: string): Promise<ObjectInfo>;
  delete(key: string): Promise<void>;
}

const CANONICAL_KEY = /^books\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}\.[a-z0-9]{1,8}$/;

export function assertCanonicalKey(key: string): void {
  if (!CANONICAL_KEY.test(key)) throw new Error('non-canonical object key');
}

export function r2ObjectStore(bucket: R2Bucket): ObjectStore {
  return {
    async head(key) {
      assertCanonicalKey(key);
      const obj = await bucket.head(key);
      return obj ? { size: obj.size, etag: obj.httpEtag, uploaded: obj.uploaded } : null;
    },
    async get(key, range) {
      assertCanonicalKey(key);
      const obj = await bucket.get(key, range ? { range: { offset: range.offset, length: range.length } } : undefined);
      if (!obj) return null;
      return { size: obj.size, etag: obj.httpEtag, uploaded: obj.uploaded, body: obj.body };
    },
    async put(key, data, contentType) {
      assertCanonicalKey(key);
      const obj = await bucket.put(key, data, { httpMetadata: { contentType } });
      return { size: obj.size, etag: obj.httpEtag, uploaded: obj.uploaded };
    },
    async delete(key) {
      assertCanonicalKey(key);
      await bucket.delete(key);
    },
  };
}

/**
 * Read-only media port used by member streaming. `ref` always comes from the
 * trusted catalogue row (book_assets), never from request input.
 */
export type AssetRef = { assetId: string; objectKey: string };

export interface MediaReader {
  readonly kind: 'r2' | 'origin';
  head(ref: AssetRef): Promise<ObjectInfo | null>;
  get(ref: AssetRef, range?: ByteRange): Promise<ObjectBody | null>;
}

/** Thrown when the media source misbehaves or is unreachable. Never carries URLs, keys or bodies. */
export class MediaSourceError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`media source: ${code}`);
    this.code = code;
  }
}

export function r2MediaReader(bucket: R2Bucket): MediaReader {
  const store = r2ObjectStore(bucket);
  return {
    kind: 'r2',
    head: (ref) => store.head(ref.objectKey),
    get: (ref, range) => store.get(ref.objectKey, range),
  };
}
