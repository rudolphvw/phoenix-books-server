/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';
import { createDraftBook, markReady, publishBook, unpublishBook } from '../src/admin/books.ts';
import { revokeMember } from '../src/admin/operator.ts';
import { decideRange, EXTENDED_GRANT_TTL_MS, GRANT_TTL_MS } from '../src/media.ts';
import { bookInput, body, call, inviteAndSignIn, makeDeps, seedBook, unique } from './helpers.ts';

type Grant = { assetId: string; kind: string; download: { uri: string; headers: { Authorization: string } }; byteLength: number; sha256: string };

async function grantsFor(deps: ReturnType<typeof makeDeps>, token: string, bookId: string, extra: Record<string, unknown> = {}) {
  const response = await call(deps, 'POST', `/v1/books/${bookId}/media-grants`, { token, body: extra });
  return { response, data: response.status === 200 ? await body<{ expiresAt: number; grants: Grant[] }>(response) : null };
}

function mediaPath(url: string): string {
  return new URL(url).pathname;
}

/** Requests a grant's stable URI with its Authorization header, as the app's EngineSource would. */
function media(deps: ReturnType<typeof makeDeps>, grant: Grant, method = 'GET', headers: Record<string, string> = {}) {
  return call(deps, method, mediaPath(grant.download.uri), { headers: { ...grant.download.headers, ...headers } });
}

async function bytesOf(response: Response): Promise<Uint8Array> {
  return new Uint8Array(await response.arrayBuffer());
}

describe('catalogue access', () => {
  it('requires authentication for catalogue, detail, grants and media', async () => {
    const deps = makeDeps();
    const { input } = await seedBook(deps);
    expect((await call(deps, 'GET', '/v1/books')).status).toBe(401);
    expect((await call(deps, 'GET', `/v1/books/${input.id}`)).status).toBe(401);
    expect((await call(deps, 'POST', `/v1/books/${input.id}/media-grants`, { body: {} })).status).toBe(401);
    expect((await call(deps, 'GET', `/v1/media/asset/${input.assets[0]!.id}`)).status).toBe(403);
    expect((await call(deps, 'GET', `/v1/media/asset/${input.assets[0]!.id}`, { headers: { authorization: `Bearer pbm_${'A'.repeat(43)}` } })).status).toBe(403);
  });

  it('lists only published books, with search and sort', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const tag = unique('zz');
    await seedBook(deps, { title: `${tag} Bravo`, author: 'Author B' });
    await seedBook(deps, { title: `${tag} Alpha`, author: 'Author C' });
    await seedBook(deps, { title: `${tag} Hidden ready`, publish: false });
    await createDraftBook(deps.db, bookInput(unique('draft'), { title: `${tag} Draft` }), deps.now());

    const list = await body<{ items: { title: string }[] }>(await call(deps, 'GET', `/v1/books?q=${encodeURIComponent(tag)}&sort=title`, { token: session.token }));
    expect(list.items.map((b) => b.title)).toEqual([`${tag} Alpha`, `${tag} Bravo`]);
    const byAuthor = await body<{ items: { title: string }[] }>(await call(deps, 'GET', `/v1/books?q=${encodeURIComponent(tag)}&sort=author`, { token: session.token }));
    expect(byAuthor.items.map((b) => b.title)).toEqual([`${tag} Bravo`, `${tag} Alpha`]);
    expect((await call(deps, 'GET', '/v1/books?sort=drop table', { token: session.token })).status).toBe(400);
    expect((await call(deps, 'GET', '/v1/books?limit=1000', { token: session.token })).status).toBe(400);
    // LIKE wildcards in the query are literal.
    const wildcard = await body<{ items: unknown[] }>(await call(deps, 'GET', `/v1/books?q=${encodeURIComponent('%_%')}`, { token: session.token }));
    expect(wildcard.items).toEqual([]);
  });

  it('hides unpublished, ready, draft and failed books from detail', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const ready = await seedBook(deps, { publish: false });
    const published = await seedBook(deps);
    expect((await call(deps, 'GET', `/v1/books/${ready.input.id}`, { token: session.token })).status).toBe(404);
    const detail = await call(deps, 'GET', `/v1/books/${published.input.id}`, { token: session.token });
    expect(detail.status).toBe(200);
    const book = (await body<{ book: { assets: { id: string; chapters: unknown[] }[] } }>(detail)).book;
    expect(book.assets.map((a) => a.id)).toEqual(published.input.assets.map((a) => a.id));
    expect(book.assets[0]!.chapters).toHaveLength(2);
    expect(JSON.stringify(book)).not.toContain('books/');
    await unpublishBook(deps.db, published.input.id, deps.now());
    expect((await call(deps, 'GET', `/v1/books/${published.input.id}`, { token: session.token })).status).toBe(404);
  });
});

describe('private media delivery from local R2', () => {
  it('issues member/asset-scoped grants without exposing storage keys', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input } = await seedBook(deps);
    const { data } = await grantsFor(deps, session.token, input.id);
    expect(data!.grants.map((g) => g.assetId)).toEqual(input.assets.map((a) => a.id));
    expect(data!.expiresAt - deps.now()).toBe(GRANT_TTL_MS);
    expect(JSON.stringify(data)).not.toContain('books/');
    for (const [i, grant] of data!.grants.entries()) {
      // Stable, credential-free URI; the credential is only in the Authorization header.
      expect(grant.download.uri).toBe(`http://localhost/v1/media/asset/${input.assets[i]!.id}`);
      expect(grant.download.uri).not.toContain('pbm_');
      expect(grant.download.headers.Authorization).toMatch(/^Bearer pbm_[A-Za-z0-9_-]{43}$/);
      expect(Object.keys(grant).sort()).toEqual(['assetId', 'byteLength', 'contentType', 'download', 'durationSec', 'format', 'kind', 'position', 'sha256']);
      expect(grant.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(JSON.stringify(data)).not.toMatch(/"url"|\/v1\/media\/pbm_/);
  });

  it('serves full GET, HEAD, ranges, suffix ranges and 416 with correct headers', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input, data: source } = await seedBook(deps, { sizes: [1000, 500] });
    const { data } = await grantsFor(deps, session.token, input.id);
    const grant = data!.grants[0]!;
    const original = source[0]!;

    const full = await media(deps, grant);
    expect(full.headers.get('vary')).toBe('Authorization');
    expect(full.status).toBe(200);
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(full.headers.get('content-length')).toBe('1000');
    expect(full.headers.get('content-type')).toBe('audio/mpeg');
    expect(full.headers.get('cache-control')).toBe('private, no-store');
    expect(await bytesOf(full)).toEqual(original);

    const head = await media(deps, grant, 'HEAD');
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe('1000');
    expect((await head.arrayBuffer()).byteLength).toBe(0);

    const partial = await media(deps, grant, 'GET', { range: 'bytes=100-199' });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe('bytes 100-199/1000');
    expect(partial.headers.get('content-length')).toBe('100');
    expect(await bytesOf(partial)).toEqual(original.slice(100, 200));

    const open = await media(deps, grant, 'GET', { range: 'bytes=990-' });
    expect(open.status).toBe(206);
    expect(open.headers.get('content-range')).toBe('bytes 990-999/1000');
    expect(await bytesOf(open)).toEqual(original.slice(990));

    const suffix = await media(deps, grant, 'GET', { range: 'bytes=-10' });
    expect(suffix.status).toBe(206);
    expect(await bytesOf(suffix)).toEqual(original.slice(990));

    const clamped = await media(deps, grant, 'GET', { range: 'bytes=900-5000' });
    expect(clamped.headers.get('content-range')).toBe('bytes 900-999/1000');

    const headRange = await media(deps, grant, 'HEAD', { range: 'bytes=0-9' });
    expect(headRange.status).toBe(206);
    expect(headRange.headers.get('content-range')).toBe('bytes 0-9/1000');

    const unsatisfiable = await media(deps, grant, 'GET', { range: 'bytes=1000-' });
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get('content-range')).toBe('bytes */1000');

    const multi = await media(deps, grant, 'GET', { range: 'bytes=0-1,5-6' });
    expect(multi.status).toBe(200);

    const etag = full.headers.get('etag')!;
    const ifRangeMatch = await media(deps, grant, 'GET', { range: 'bytes=0-9', 'if-range': etag });
    expect(ifRangeMatch.status).toBe(206);
    const ifRangeStale = await media(deps, grant, 'GET', { range: 'bytes=0-9', 'if-range': '"stale"' });
    expect(ifRangeStale.status).toBe(200);
  });

  it('binds each grant to its asset and accepts only the Authorization header', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input, data: source } = await seedBook(deps, { sizes: [1000, 500] });
    const { data } = await grantsFor(deps, session.token, input.id);
    const [first, second] = data!.grants;
    const ok = await media(deps, first!, 'GET', { range: 'bytes=0-9' });
    expect(ok.status).toBe(206);
    expect(await bytesOf(ok)).toEqual(source[0]!.slice(0, 10));
    const path = mediaPath(first!.download.uri);
    // A grant for asset 2 cannot be used to read asset 1.
    expect((await call(deps, 'GET', path, { headers: second!.download.headers })).status).toBe(403);
    // A session token is not a media grant; no header at all is refused.
    expect((await call(deps, 'GET', path, { token: session.token })).status).toBe(403);
    expect((await call(deps, 'HEAD', path)).status).toBe(403);
    // Path-token mode is gone: putting the grant in the URL never works.
    const token = first!.download.headers.Authorization.slice('Bearer '.length);
    expect((await call(deps, 'GET', `/v1/media/${token}`)).status).toBe(404);
    expect((await call(deps, 'GET', `${path}?token=${token}`)).status).toBe(403);
  });

  it('lets a device download every asset with resumable ranges and verify the whole book against the manifest', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input } = await seedBook(deps, { sizes: [1000, 500] });
    const response = await call(deps, 'POST', `/v1/books/${input.id}/download-grants`, { token: session.token, body: {} });
    expect(response.status).toBe(200);
    const data = await body<{ bookId: string; manifest: { totalBytes: number; assets: { assetId: string; byteLength: number; sha256: string }[] }; grants: Grant[] }>(response);
    expect(data.manifest.totalBytes).toBe(1500);
    expect(data.manifest.assets.map((a) => a.assetId)).toEqual(input.assets.map((a) => a.id));
    for (const entry of data.manifest.assets) {
      const grant = data.grants.find((g) => g.assetId === entry.assetId)!;
      // Interrupted download: first chunk, then resume from the byte offset.
      const firstPart = await media(deps, grant, 'GET', { range: `bytes=0-${Math.floor(entry.byteLength / 3)}` });
      expect(firstPart.headers.get('content-disposition')).toBe('attachment');
      const head = new Uint8Array(await firstPart.arrayBuffer());
      const rest = new Uint8Array(await (await media(deps, grant, 'GET', { range: `bytes=${head.length}-` })).arrayBuffer());
      const file = new Uint8Array([...head, ...rest]);
      expect(file.length).toBe(entry.byteLength);
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', file))].map((b) => b.toString(16).padStart(2, '0')).join('');
      expect(digest).toBe(entry.sha256);
    }
    // A partial request still returns the complete-book manifest.
    const partial = await body<{ manifest: { assets: unknown[] }; grants: Grant[] }>(
      await call(deps, 'POST', `/v1/books/${input.id}/download-grants`, { token: session.token, body: { assetIds: [input.assets[1]!.id] } }),
    );
    expect(partial.grants).toHaveLength(1);
    expect(partial.manifest.assets).toHaveLength(2);
  });

  it('refuses download grants for a book whose manifest lacks checksums', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input } = await seedBook(deps);
    await deps.db.prepare('UPDATE book_assets SET sha256 = NULL WHERE id = ?').bind(input.assets[0]!.id).run();
    const response = await call(deps, 'POST', `/v1/books/${input.id}/download-grants`, { token: session.token, body: {} });
    expect(response.status).toBe(409);
    expect(await body(response)).toEqual({ error: 'book_not_downloadable' });
  });

  it('allows retries and resumed transfers with the same grant until it expires', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input, data: source } = await seedBook(deps, { sizes: [1000, 500] });
    const { data } = await grantsFor(deps, session.token, input.id);
    const grant = data!.grants[1]!;
    const first = await bytesOf(await media(deps, grant, 'GET', { range: 'bytes=0-249' }));
    deps.advance(GRANT_TTL_MS - 1000);
    const resumed = await bytesOf(await media(deps, grant, 'GET', { range: 'bytes=250-' }));
    const retry = await bytesOf(await media(deps, grant, 'GET', { range: 'bytes=250-' }));
    expect(retry).toEqual(resumed);
    expect(new Uint8Array([...first, ...resumed])).toEqual(source[1]);
    deps.advance(2000);
    expect((await media(deps, grant, 'GET', { range: 'bytes=250-' })).status).toBe(403);
    // Refresh = re-authorise with the session and mint a new grant.
    const { data: refreshed } = await grantsFor(deps, session.token, input.id, { assetIds: [input.assets[1]!.id] });
    expect((await media(deps, refreshed!.grants[0]!, 'GET', { range: 'bytes=250-' })).status).toBe(206);
  });

  describe('optional extended lifetime for background transfers', () => {
    it('keeps 15 minutes by default and for "standard", and grants 30 minutes only when asked', async () => {
      const deps = makeDeps();
      const session = await inviteAndSignIn(deps);
      const { input } = await seedBook(deps);
      expect((await grantsFor(deps, session.token, input.id)).data!.expiresAt - deps.now()).toBe(GRANT_TTL_MS);
      expect((await grantsFor(deps, session.token, input.id, { lifetime: 'standard' })).data!.expiresAt - deps.now()).toBe(GRANT_TTL_MS);
      const extended = await grantsFor(deps, session.token, input.id, { lifetime: 'extended', includeCover: true });
      expect(EXTENDED_GRANT_TTL_MS).toBe(30 * 60_000);
      expect(extended.data!.expiresAt - deps.now()).toBe(EXTENDED_GRANT_TTL_MS);
      // Same response shape as a standard grant: nothing new for old clients to parse.
      expect(Object.keys(extended.data!).sort()).toEqual(['bookId', 'expiresAt', 'grants', 'manifest']);
      for (const grant of extended.data!.grants) {
        expect(Object.keys(grant).sort()).toEqual(['assetId', 'byteLength', 'contentType', 'download', 'durationSec', 'format', 'kind', 'position', 'sha256']);
        expect(grant.download.uri).not.toContain('pbm_');
      }
      const rows = await deps.db.prepare('SELECT expires_at FROM media_grants WHERE book_id = ? ORDER BY expires_at DESC').bind(input.id).all<{ expires_at: number }>();
      expect(rows.results[0]!.expires_at).toBe(extended.data!.expiresAt);
    });

    it('refuses an unknown lifetime value', async () => {
      const deps = makeDeps();
      const session = await inviteAndSignIn(deps);
      const { input } = await seedBook(deps);
      for (const lifetime of ['forever', 'EXTENDED', 3600, true, null, {}]) {
        const { response } = await grantsFor(deps, session.token, input.id, { lifetime });
        expect(response.status).toBe(400);
        expect(await body(response)).toEqual({ error: 'invalid_field', field: 'lifetime' });
      }
    });

    it('serves an extended grant for 30 minutes, then refuses it', async () => {
      const deps = makeDeps();
      const session = await inviteAndSignIn(deps);
      const { input, data: source } = await seedBook(deps, { sizes: [1000, 500] });
      const grant = (await grantsFor(deps, session.token, input.id, { lifetime: 'extended' })).data!.grants[1]!;
      const first = await bytesOf(await media(deps, grant, 'GET', { range: 'bytes=0-249' }));
      deps.advance(EXTENDED_GRANT_TTL_MS - 1000);
      const rest = await media(deps, grant, 'GET', { range: 'bytes=250-' });
      expect(rest.status).toBe(206);
      expect(new Uint8Array([...first, ...(await bytesOf(rest))])).toEqual(source[1]);
      deps.advance(2000);
      expect((await media(deps, grant, 'GET', { range: 'bytes=250-' })).status).toBe(403);
    });

    it('still re-checks membership and publication on every request, and revocation deletes extended grants', async () => {
      const deps = makeDeps();
      const session = await inviteAndSignIn(deps);
      const { input } = await seedBook(deps);
      const other = await seedBook(deps);
      const grant = (await grantsFor(deps, session.token, input.id, { lifetime: 'extended' })).data!.grants[0]!;
      expect((await media(deps, grant, 'HEAD')).status).toBe(200);
      // Unpublishing refuses the grant at once and deletes it: republishing does not revive it.
      await unpublishBook(deps.db, input.id, deps.now());
      expect((await media(deps, grant)).status).toBe(403);
      await publishBook(deps.db, input.id, deps.now());
      expect((await media(deps, grant, 'HEAD')).status).toBe(403);
      const sameMember = (await grantsFor(deps, session.token, other.input.id, { lifetime: 'extended' })).data!.grants[0]!;
      expect((await media(deps, sameMember, 'HEAD')).status).toBe(200);
      await revokeMember(deps.db, session.memberId, deps.now());
      expect((await media(deps, sameMember)).status).toBe(403);
      expect((await media(deps, grant)).status).toBe(403);
      const left = await deps.db.prepare('SELECT COUNT(*) AS n FROM media_grants WHERE member_id = ?').bind(session.memberId).first<{ n: number }>();
      expect(left!.n).toBe(0);
    });
  });

  describe('every media request re-checks member, book and asset status (grant rows kept)', () => {
    // Revocation and unpublication also DELETE grants, so the tests above would pass without the
    // per-request predicates. Here the grant row stays; only the status changes, then changes back.
    async function setup() {
      const deps = makeDeps();
      const session = await inviteAndSignIn(deps);
      const { input } = await seedBook(deps);
      const grant = (await grantsFor(deps, session.token, input.id, { lifetime: 'extended' })).data!.grants[0]!;
      expect((await media(deps, grant, 'HEAD')).status).toBe(200);
      const rows = async () => (await deps.db.prepare('SELECT COUNT(*) AS n FROM media_grants WHERE member_id = ?').bind(session.memberId).first<{ n: number }>())!.n;
      return { deps, session, input, grant, rows, before: await rows() };
    }

    it('refuses while the member is not active', async () => {
      const { deps, session, grant, rows, before } = await setup();
      await deps.db.prepare("UPDATE members SET status = 'revoked' WHERE id = ?").bind(session.memberId).run();
      expect((await media(deps, grant)).status).toBe(403);
      expect((await media(deps, grant, 'HEAD')).status).toBe(403);
      expect(await rows()).toBe(before);
      await deps.db.prepare("UPDATE members SET status = 'active' WHERE id = ?").bind(session.memberId).run();
      expect((await media(deps, grant, 'HEAD')).status).toBe(200);
    });

    it('refuses while the book is not published', async () => {
      const { deps, input, grant, rows, before } = await setup();
      for (const status of ['unpublished', 'ready', 'draft']) {
        await deps.db.prepare('UPDATE books SET status = ? WHERE id = ?').bind(status, input.id).run();
        expect((await media(deps, grant, 'GET', { range: 'bytes=0-9' })).status).toBe(403);
        expect(await rows()).toBe(before);
      }
      await deps.db.prepare("UPDATE books SET status = 'published' WHERE id = ?").bind(input.id).run();
      expect((await media(deps, grant, 'HEAD')).status).toBe(200);
    });

    it('refuses while the asset is not uploaded', async () => {
      const { deps, grant, rows, before } = await setup();
      for (const status of ['pending', 'failed']) {
        await deps.db.prepare('UPDATE book_assets SET status = ? WHERE id = ?').bind(status, grant.assetId).run();
        expect((await media(deps, grant)).status).toBe(403);
        expect(await rows()).toBe(before);
      }
      await deps.db.prepare("UPDATE book_assets SET status = 'uploaded' WHERE id = ?").bind(grant.assetId).run();
      expect((await media(deps, grant, 'HEAD')).status).toBe(200);
    });
  });

  describe('bounded exception for iOS background transfers (docs/configuration.md#downloads, "Decision needed: iOS redirects")', () => {
    it('the media route never answers with a redirect, whatever the request', async () => {
      const deps = makeDeps();
      const session = await inviteAndSignIn(deps);
      const { input } = await seedBook(deps);
      const grant = (await grantsFor(deps, session.token, input.id, { lifetime: 'extended' })).data!.grants[0]!;
      const path = mediaPath(grant.download.uri);
      const auth = grant.download.headers;
      const variants: [string, string, Record<string, string>][] = [
        ['GET', path, auth], ['HEAD', path, auth], ['GET', path, { ...auth, range: 'bytes=0-9' }], ['GET', path, { ...auth, range: 'bytes=5000-' }],
        ['GET', path, { ...auth, range: 'bytes=0-9', 'if-range': '"other"' }], ['GET', `${path}/`, auth], ['GET', path.toUpperCase(), auth],
        ['GET', `/${path}`, auth], ['GET', path.replace('/asset/', '/asset//'), auth], ['GET', `${path}?x=1`, auth], ['GET', `${path}%2F`, auth],
        ['GET', '/v1/media/asset/', auth], ['GET', '/v1/media', auth], ['GET', path, {}], ['GET', path, { authorization: 'Bearer pbm_wrong' }],
        ['POST', path, auth], ['OPTIONS', path, auth],
      ];
      for (const [method, p, headers] of variants) {
        const r = await call(deps, method, p, { headers });
        expect(r.status < 300 || r.status >= 400, `${method} ${p} → ${r.status}`).toBe(true);
        expect(r.headers.get('location'), `${method} ${p}`).toBeNull();
      }
      deps.advance(EXTENDED_GRANT_TTL_MS + 1000);
      const expired = await media(deps, grant);
      expect(expired.status).toBe(403);
      expect(expired.headers.get('location')).toBeNull();
    });

    it('no server source can produce a redirect', () => {
      // Inlined at transform time (workerd has no file system).
      const sources = import.meta.glob('../src/**/*.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
      expect(Object.keys(sources).length).toBeGreaterThan(5);
      for (const [f, text] of Object.entries(sources)) {
        // Producing a redirect: Response.redirect, a Location header, or a redirect status (304 is not one).
        expect(text, f).not.toMatch(/Response\.redirect\s*\(|['"]location['"]\s*[:,)]|status:\s*30[0-35-8]\b|\bjson\([^)]*,\s*30[0-35-8]\b/i);
      }
    });

    it('a media grant is valid only for its one asset path, and never as a session', async () => {
      const deps = makeDeps();
      const session = await inviteAndSignIn(deps);
      const { input } = await seedBook(deps, { sizes: [1000, 500] });
      const [first, second] = (await grantsFor(deps, session.token, input.id, { lifetime: 'extended' })).data!.grants;
      const auth = first!.download.headers;
      expect((await call(deps, 'GET', mediaPath(second!.download.uri), { headers: auth })).status).toBe(403);
      for (const [method, p] of [['GET', '/v1/me'], ['GET', '/v1/books'], ['GET', `/v1/books/${input.id}`], ['POST', `/v1/books/${input.id}/download-grants`], ['POST', '/v1/auth/sign-out']] as const) {
        const r = await call(deps, method, p, { headers: auth, ...(method === 'POST' ? { body: {} } : {}) });
        expect(r.status, `${method} ${p}`).toBe(401);
      }
      expect((await media(deps, first!, 'HEAD')).status).toBe(200);
    });
  });

  describe('sign-out and download grants', () => {
    it('sign-out-all revokes every outstanding download grant of the member', async () => {
      const deps = makeDeps();
      const session = await inviteAndSignIn(deps);
      const { input } = await seedBook(deps);
      const grant = (await grantsFor(deps, session.token, input.id, { lifetime: 'extended' })).data!.grants[0]!;
      expect((await media(deps, grant, 'HEAD')).status).toBe(200);
      expect((await call(deps, 'POST', '/v1/auth/sign-out-all', { token: session.token, body: {} })).status).toBe(200);
      expect((await media(deps, grant)).status).toBe(403);
      const left = await deps.db.prepare('SELECT COUNT(*) AS n FROM media_grants WHERE member_id = ?').bind(session.memberId).first<{ n: number }>();
      expect(left!.n).toBe(0);
    });

    it('a grant request already past authentication cannot mint grants after sign-out-all', async () => {
      const deps = makeDeps();
      const session = await inviteAndSignIn(deps);
      const other = await inviteAndSignIn(deps);
      const { input } = await seedBook(deps);
      const otherGrant = (await grantsFor(deps, other.token, input.id, { lifetime: 'extended' })).data!.grants[0]!;

      // Pause the grant request exactly before its insert batch (after it has authenticated).
      let reached!: () => void;
      const atBatch = new Promise<void>((r) => (reached = r));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const realDb = deps.db;
      const pausedDb = new Proxy(realDb, {
        get(target, prop) {
          if (prop === 'batch') {
            return async (statements: D1PreparedStatement[]) => {
              reached();
              await gate;
              return target.batch(statements);
            };
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const pending = grantsFor({ ...deps, db: pausedDb }, session.token, input.id, { lifetime: 'extended' });
      await atBatch;
      expect((await call(deps, 'POST', '/v1/auth/sign-out-all', { token: session.token, body: {} })).status).toBe(200);
      release();

      const { response } = await pending;
      expect(response.status).toBe(401);
      const left = await deps.db.prepare('SELECT COUNT(*) AS n FROM media_grants WHERE member_id = ?').bind(session.memberId).first<{ n: number }>();
      expect(left!.n).toBe(0);
      // Another member's grants are untouched and still work.
      expect((await media(deps, otherGrant, 'HEAD')).status).toBe(200);
    });

    it('a single-device sign-out leaves grants alone (they are not session-bound; recorded as an open risk)', async () => {
      const deps = makeDeps();
      const session = await inviteAndSignIn(deps);
      const { input } = await seedBook(deps);
      const grant = (await grantsFor(deps, session.token, input.id, { lifetime: 'extended' })).data!.grants[0]!;
      expect((await call(deps, 'POST', '/v1/auth/sign-out', { token: session.token, body: {} })).status).toBe(200);
      expect((await media(deps, grant, 'HEAD')).status).toBe(200);
    });
  });

  it('stops serving existing grants and refuses new ones once a member is revoked', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input } = await seedBook(deps);
    const { data } = await grantsFor(deps, session.token, input.id);
    await revokeMember(deps.db, session.memberId, deps.now());
    expect((await media(deps, data!.grants[0]!)).status).toBe(403);
    const { response } = await grantsFor(deps, session.token, input.id);
    expect([401, 403]).toContain(response.status);
  });

  it('re-checks publication on every media request', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input } = await seedBook(deps);
    const { data } = await grantsFor(deps, session.token, input.id);
    await unpublishBook(deps.db, input.id, deps.now());
    expect((await media(deps, data!.grants[0]!)).status).toBe(403);
    expect((await grantsFor(deps, session.token, input.id)).response.status).toBe(404);
    await publishBook(deps.db, input.id, deps.now());
    expect((await grantsFor(deps, session.token, input.id)).response.status).toBe(200);
  });

  it('refuses grants for unpublished books and for assets of another book', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const hidden = await seedBook(deps, { publish: false });
    const visible = await seedBook(deps);
    expect((await grantsFor(deps, session.token, hidden.input.id)).response.status).toBe(404);
    const cross = await grantsFor(deps, session.token, visible.input.id, { assetIds: [hidden.input.assets[0]!.id] });
    expect(cross.response.status).toBe(404);
    const unknownField = await grantsFor(deps, session.token, visible.input.id, { objectKey: `books/${hidden.input.id}/x.mp3` });
    expect(unknownField.response.status).toBe(400);
  });

  it('is not vulnerable to path traversal or arbitrary keys', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input } = await seedBook(deps);
    for (const path of [
      `/v1/media/..%2Fbooks%2F${input.id}%2F${input.assets[0]!.id}.mp3`,
      `/v1/media/books%2F${input.id}%2F${input.assets[0]!.id}.mp3`,
      `/v1/media/%2e%2e`,
      `/v1/media/pbm_${'A'.repeat(43)}`,
      `/v1/media/asset/..%2F${input.assets[0]!.id}`,
      `/v1/media/asset/${encodeURIComponent(`books/${input.id}/${input.assets[0]!.id}.mp3`)}`,
    ]) {
      const response = await call(deps, 'GET', path);
      expect([403, 404]).toContain(response.status);
      expect(await response.text()).not.toContain('books/');
    }
    expect((await call(deps, 'GET', `/v1/books/..%2F..%2Fetc`, { token: session.token })).status).toBe(404);
    expect((await call(deps, 'POST', `/v1/books/${encodeURIComponent('../x')}/media-grants`, { token: session.token, body: {} })).status).toBe(404);
  });

  it('returns a safe error without storage metadata when the object is missing', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input } = await seedBook(deps);
    const { data } = await grantsFor(deps, session.token, input.id);
    await deps.store.delete(`books/${input.id}/${input.assets[0]!.id}.mp3`);
    const response = await media(deps, data!.grants[0]!);
    expect(response.status).toBe(404);
    const text = await response.text();
    expect(text).toBe(JSON.stringify({ error: 'media_unavailable' }));
    expect(deps.logs.join('\n')).not.toContain('books/');
  });

  it('never logs grant tokens', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input } = await seedBook(deps);
    const { data } = await grantsFor(deps, session.token, input.id);
    await media(deps, data!.grants[0]!);
    const token = data!.grants[0]!.download.headers.Authorization.slice('Bearer '.length);
    expect(deps.logs.join('\n')).not.toContain(token);
    const stored = await deps.db.prepare('SELECT token_hash FROM media_grants WHERE member_id = ?').bind(session.memberId).all<{ token_hash: string }>();
    for (const row of stored.results) expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('range parsing', () => {
  it('follows RFC 9110 single-range semantics', () => {
    expect(decideRange(null, 10)).toEqual({ kind: 'full' });
    expect(decideRange('bytes=0-0', 10)).toEqual({ kind: 'partial', range: { offset: 0, length: 1 } });
    expect(decideRange('bytes=-0', 10)).toEqual({ kind: 'unsatisfiable' });
    expect(decideRange('bytes=-20', 10)).toEqual({ kind: 'partial', range: { offset: 0, length: 10 } });
    expect(decideRange('bytes=5-2', 10)).toEqual({ kind: 'full' });
    expect(decideRange('items=0-1', 10)).toEqual({ kind: 'full' });
    expect(decideRange('bytes=0-', 0)).toEqual({ kind: 'unsatisfiable' });
    expect(decideRange('bytes=99999999999999999999-', 10)).toEqual({ kind: 'full' });
  });
});
