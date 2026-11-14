import { describe, expect, it } from 'vitest';
import { unpublishBook } from '../src/admin/books.ts';
import { ifNoneMatchHits } from '../src/covers.ts';
import { decideRange } from '../src/media.ts';
import { httpOriginMediaReader, type FetchLike } from '../src/originMedia.ts';
import { body, call, inviteAndSignIn, makeDeps, seedBook, type TestDeps } from './helpers.ts';
import { get, seedBookWithCover, sha256Hex, syntheticCover } from './discovery-helpers.ts';

const ORIGIN = 'https://origin.phoenixbooks.example.test';
const ORIGIN_KEY = 'test-origin-key-not-a-secret-0123456789abcdef';

const REVALIDATE = 'private, no-cache';
const IMMUTABLE = 'private, max-age=604800, immutable';

function expectCoverHeaders(response: Response, etag: string, contentType: string, length: number, cacheControl = REVALIDATE) {
  expect(response.headers.get('content-type')).toBe(contentType);
  expect(response.headers.get('etag')).toBe(etag);
  expect(response.headers.get('cache-control')).toBe(cacheControl);
  expect(response.headers.get('vary')).toBe('Authorization');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('content-disposition')).toBe('inline');
  expect(response.headers.get('content-length')).toBe(String(length));
  expect(response.headers.get('accept-ranges')).toBeNull();
}

/** A stand-in for the private origin's GET/HEAD /v1/assets/:id contract that records every request. */
function fakeOrigin(files: Map<string, Uint8Array>, behaviour: { status?: number; throws?: boolean } = {}) {
  const seen: { url: string; method: string; headers: Record<string, string> }[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    seen.push({ url: input, method: init.method ?? 'GET', headers });
    if (behaviour.throws) throw new Error(`connect ECONNREFUSED ${ORIGIN} secret-path`);
    if (behaviour.status) return new Response(`origin detail ${ORIGIN_KEY}`, { status: behaviour.status, headers: { 'content-type': 'text/plain' } });
    if (headers.authorization !== `Bearer ${ORIGIN_KEY}`) return new Response(null, { status: 401 });
    const m = /^\/v1\/assets\/([A-Za-z0-9_-]+)$/.exec(new URL(input).pathname);
    const data = m ? files.get(m[1]!) : undefined;
    if (!data) return new Response(null, { status: 404 });
    const base = { etag: `"o-${data.length}"`, 'content-type': 'application/octet-stream', 'content-length': String(data.length) };
    if (init.method === 'HEAD') return new Response(null, { status: 200, headers: base });
    expect(decideRange(headers.range ?? null, data.length)).toEqual({ kind: 'full' });
    return new Response(data.slice(), { status: 200, headers: base });
  };
  return { fetchImpl, seen };
}

function withOrigin(deps: TestDeps, fetchImpl: FetchLike): TestDeps {
  return Object.assign(deps, { media: httpOriginMediaReader({ origin: ORIGIN, key: ORIGIN_KEY, access: null }, fetchImpl) });
}

describe('GET|HEAD /v1/books/:id/cover from private R2', () => {
  it('streams the uploaded cover with its SHA-256 ETag; only the exact versioned URL is immutable', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const bytes = syntheticCover(1234, 3);
    const { input } = await seedBookWithCover(deps, { cover: { bytes, contentType: 'image/png' } });
    const etag = `"${await sha256Hex(bytes)}"`;

    const response = await get(deps, `/v1/books/${input.id}/cover`, session);
    expect(response.status).toBe(200);
    expectCoverHeaders(response, etag, 'image/png', bytes.length);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);

    const head = await call(deps, 'HEAD', `/v1/books/${input.id}/cover`, { token: session.token });
    expect(head.status).toBe(200);
    expectCoverHeaders(head, etag, 'image/png', bytes.length);
    expect(await head.text()).toBe('');

    // `?v=<current sha256>` is the only immutable form; a stale or malformed version is never
    // answered with the current bytes.
    const versioned = await get(deps, `/v1/books/${input.id}/cover?v=${etag.slice(1, -1)}`, session);
    expect(versioned.status).toBe(200);
    expectCoverHeaders(versioned, etag, 'image/png', bytes.length, IMMUTABLE);
    expect(new Uint8Array(await versioned.arrayBuffer())).toEqual(bytes);
    const versionedHead = await call(deps, 'HEAD', `/v1/books/${input.id}/cover?v=${etag.slice(1, -1)}`, { token: session.token });
    expectCoverHeaders(versionedHead, etag, 'image/png', bytes.length, IMMUTABLE);
    for (const stale of ['0'.repeat(64), '', 'not-a-hash', etag.slice(1, -1).toUpperCase()]) {
      const refused = await get(deps, `/v1/books/${input.id}/cover?v=${stale}`, session);
      expect(refused.status, stale).toBe(404);
      expect(refused.headers.get('cache-control')).toBe('no-store');
    }
    // Range is not supported: the whole image is returned.
    const ranged = await get(deps, `/v1/books/${input.id}/cover`, session, { range: 'bytes=0-9' });
    expect(ranged.status).toBe(200);
    expect((await ranged.arrayBuffer()).byteLength).toBe(bytes.length);
  });

  it('answers If-None-Match with 304 and no body', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input, coverBytes } = await seedBookWithCover(deps);
    const etag = `"${await sha256Hex(coverBytes!)}"`;
    for (const header of [etag, `W/${etag}`, `"other", ${etag}`, '*']) {
      const response = await get(deps, `/v1/books/${input.id}/cover`, session, { 'if-none-match': header });
      expect(response.status, header).toBe(304);
      expect(response.headers.get('etag')).toBe(etag);
      expect(response.headers.get('cache-control')).toBe(REVALIDATE);
      expect(await response.text()).toBe('');
    }
    expect((await get(deps, `/v1/books/${input.id}/cover`, session, { 'if-none-match': '"stale"' })).status).toBe(200);
    expect(ifNoneMatchHits(null, etag)).toBe(false);
  });

  it('answers 404 for unknown, unpublished and cover-less books and for unservable covers', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const ready = await seedBookWithCover(deps, { publish: false });
    const unpublished = await seedBookWithCover(deps);
    await unpublishBook(deps.db, unpublished.input.id, deps.now());
    const plain = await seedBook(deps);
    const big = await seedBookWithCover(deps);
    await deps.db.prepare('UPDATE book_assets SET byte_length = ? WHERE id = ?').bind(5 * 1024 * 1024 + 1, big.coverAssetId).run();
    const svg = await seedBookWithCover(deps);
    await deps.db.prepare("UPDATE book_assets SET content_type = 'image/svg+xml' WHERE id = ?").bind(svg.coverAssetId).run();
    for (const id of ['no-such-book', ready.input.id, unpublished.input.id, plain.input.id, big.input.id, svg.input.id, '..', 'a%2Fb']) {
      const response = await get(deps, `/v1/books/${id}/cover`, session);
      expect(response.status, id).toBe(404);
      expect(await body(response)).toEqual({ error: 'not_found' });
    }
    // The cap is inclusive: a catalogue size of exactly 5 MiB is servable (here the stored object
    // is smaller, so the size check then fails closed with 502 rather than 404).
    const edge = await seedBookWithCover(deps);
    await deps.db.prepare('UPDATE book_assets SET byte_length = ? WHERE id = ?').bind(5 * 1024 * 1024, edge.coverAssetId).run();
    const { book } = await body<{ book: { coverImage: { byteLength: number } | null } }>(await get(deps, `/v1/books/${edge.input.id}`, session));
    expect(book.coverImage?.byteLength).toBe(5 * 1024 * 1024);
    expect((await get(deps, `/v1/books/${edge.input.id}/cover`, session)).status).toBe(502);
  });

  it('fails closed when storage is missing or disagrees with the catalogue', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const missing = await seedBookWithCover(deps);
    await deps.store.delete(`books/${missing.input.id}/${missing.coverAssetId}.jpg`);
    const missingResponse = await get(deps, `/v1/books/${missing.input.id}/cover`, session);
    expect(missingResponse.status).toBe(404);
    expect(await body(missingResponse)).toEqual({ error: 'not_found' });

    const swapped = await seedBookWithCover(deps);
    await deps.store.put(`books/${swapped.input.id}/${swapped.coverAssetId}.jpg`, syntheticCover(999, 4), 'image/jpeg');
    for (const method of ['GET', 'HEAD']) {
      const response = await call(deps, method, `/v1/books/${swapped.input.id}/cover`, { token: session.token });
      expect(response.status, method).toBe(502);
      expect(response.headers.get('cache-control')).toBe('no-store');
      if (method === 'GET') expect(await body(response)).toEqual({ error: 'media_unavailable' });
    }
  });

  it('refuses other methods on the cover route', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input } = await seedBookWithCover(deps);
    expect((await call(deps, 'POST', `/v1/books/${input.id}/cover`, { token: session.token, body: {} })).status).toBe(405);
    expect((await call(deps, 'DELETE', `/v1/books/${input.id}/cover`, { token: session.token })).status).toBe(405);
  });
});

describe('GET|HEAD /v1/books/:id/cover from the private origin', () => {
  it('streams through the origin reader and never forwards client headers', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input, coverBytes, coverAssetId } = await seedBookWithCover(deps);
    const origin = fakeOrigin(new Map([[coverAssetId!, coverBytes!]]));
    withOrigin(deps, origin.fetchImpl);

    const response = await get(deps, `/v1/books/${input.id}/cover`, session, { cookie: 'session=abc', range: 'bytes=0-1', 'x-forwarded-for': '203.0.113.9', referer: 'https://evil.example' });
    expect(response.status).toBe(200);
    expectCoverHeaders(response, `"${await sha256Hex(coverBytes!)}"`, 'image/jpeg', coverBytes!.length);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(coverBytes);
    const head = await call(deps, 'HEAD', `/v1/books/${input.id}/cover`, { token: session.token });
    expect(head.status).toBe(200);

    expect(origin.seen.map((s) => [s.method, s.url])).toEqual([
      ['GET', `${ORIGIN}/v1/assets/${coverAssetId}`],
      ['HEAD', `${ORIGIN}/v1/assets/${coverAssetId}`],
    ]);
    for (const seen of origin.seen) {
      expect(Object.keys(seen.headers).sort()).toEqual(['accept', 'authorization']);
      expect(seen.headers.authorization).toBe(`Bearer ${ORIGIN_KEY}`);
      expect(JSON.stringify(seen.headers)).not.toContain(session.token);
    }

    // A conditional request is answered from the catalogue without touching the origin.
    const before = origin.seen.length;
    expect((await get(deps, `/v1/books/${input.id}/cover`, session, { 'if-none-match': response.headers.get('etag')! })).status).toBe(304);
    expect(origin.seen.length).toBe(before);
  });

  it('answers 502 media_unavailable without origin detail when the origin fails', async () => {
    for (const behaviour of [{ status: 500 }, { status: 403 }, { throws: true }]) {
      const deps = makeDeps();
      const session = await inviteAndSignIn(deps);
      const { input } = await seedBookWithCover(deps);
      withOrigin(deps, fakeOrigin(new Map(), behaviour).fetchImpl);
      const response = await get(deps, `/v1/books/${input.id}/cover`, session);
      expect(response.status, JSON.stringify(behaviour)).toBe(502);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({ error: 'media_unavailable' });
      expect(text).not.toContain(ORIGIN);
      expect(text).not.toContain('secret');
      expect(deps.logs.join('\n')).not.toContain(ORIGIN_KEY);
      expect(deps.logs.join('\n')).not.toContain(ORIGIN);
    }
  });

  it('answers 404 when the origin does not have the cover', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input } = await seedBookWithCover(deps);
    withOrigin(deps, fakeOrigin(new Map()).fetchImpl);
    expect((await get(deps, `/v1/books/${input.id}/cover`, session)).status).toBe(404);
  });
});
