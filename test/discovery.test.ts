import { describe, expect, it } from 'vitest';
import { createDraftBook, unpublishBook } from '../src/admin/books.ts';
import { bookInput, body, inviteAndSignIn, makeDeps, seedBook, unique } from './helpers.ts';
import { deactivate, get, seedBookWithCover } from './discovery-helpers.ts';

type Summary = Record<string, unknown> & { id: string; title: string; author: string; hasCoverImage: boolean; coverImage: unknown };
type Author = { name: string; bookCount: number; latestPublishedAt: number | null };

const OLD_SUMMARY_FIELDS = ['id', 'title', 'author', 'narrator', 'durationSec', 'publishedAt', 'coverStyle', 'hasCoverImage'];
const DAY = 24 * 60 * 60_000;

describe('book summaries keep their old fields and gain coverImage', () => {
  it('list and detail carry every existing field unchanged plus coverImage', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const tag = unique('cvr');
    const withCover = await seedBookWithCover(deps, { title: `${tag} With cover` });
    const without = await seedBookWithCover(deps, { title: `${tag} Without cover`, cover: false });

    const list = await body<{ items: Summary[]; nextOffset: number | null }>(await get(deps, `/v1/books?q=${encodeURIComponent(tag)}`, session));
    expect(list.nextOffset).toBeNull();
    expect(list.items.map((b) => b.title)).toEqual([`${tag} With cover`, `${tag} Without cover`]);
    for (const item of list.items) expect(Object.keys(item)).toEqual([...OLD_SUMMARY_FIELDS, 'coverImage']);
    const [a, b] = list.items;
    expect(a).toMatchObject({
      id: withCover.input.id,
      author: 'Fixture Author',
      narrator: 'Fixture Narrator',
      durationSec: 150,
      publishedAt: deps.now(),
      coverStyle: { background: '#123456', accent: '#abcdef', motif: 'waves' },
      hasCoverImage: true,
    });
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', withCover.coverBytes!))].map((x) => x.toString(16).padStart(2, '0')).join('');
    expect(a!.coverImage).toEqual({ sha256: digest, contentType: 'image/jpeg', byteLength: withCover.coverBytes!.length });
    expect(b).toMatchObject({ id: without.input.id, hasCoverImage: false, coverImage: null });
    // Never a storage key or asset id for the cover.
    expect(JSON.stringify(list)).not.toContain('books/');
    expect(JSON.stringify(list)).not.toContain(withCover.coverAssetId!);

    const detail = await body<{ book: Summary & { description: string; assets: unknown[] } }>(await get(deps, `/v1/books/${withCover.input.id}`, session));
    expect(Object.keys(detail.book)).toEqual([...OLD_SUMMARY_FIELDS, 'coverImage', 'description', 'assets']);
    expect(detail.book.coverImage).toEqual(a!.coverImage);
    expect(detail.book.assets).toHaveLength(2);
  });

  it('reports coverImage null when the cover cannot be served (type, size or checksum)', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const big = await seedBookWithCover(deps);
    await deps.db.prepare('UPDATE book_assets SET byte_length = ? WHERE id = ?').bind(5 * 1024 * 1024 + 1, big.coverAssetId).run();
    const odd = await seedBookWithCover(deps);
    await deps.db.prepare("UPDATE book_assets SET content_type = 'image/svg+xml' WHERE id = ?").bind(odd.coverAssetId).run();
    const unhashed = await seedBookWithCover(deps);
    await deps.db.prepare('UPDATE book_assets SET sha256 = NULL WHERE id = ?').bind(unhashed.coverAssetId).run();
    for (const seeded of [big, odd, unhashed]) {
      const { book } = await body<{ book: Summary }>(await get(deps, `/v1/books/${seeded.input.id}`, session));
      expect(book.hasCoverImage).toBe(true);
      expect(book.coverImage).toBeNull();
    }
  });
});

describe('GET /v1/books?author=', () => {
  it('matches the author exactly, case-insensitively, combined with q, sort, limit and offset', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const author = `${unique('Ada')} Writer`;
    await seedBook(deps, { title: 'Gamma tale', author });
    await seedBook(deps, { title: 'Alpha tale', author: author.toUpperCase() });
    await seedBook(deps, { title: 'Beta story', author: author.toLowerCase() });
    await seedBook(deps, { title: 'Alpha tale too', author: `${author} Jr` }); // not exact
    await seedBook(deps, { title: 'Hidden', author, publish: false });

    const all = await body<{ items: Summary[]; nextOffset: number | null }>(await get(deps, `/v1/books?author=${encodeURIComponent(`  ${author.toLowerCase()} `)}`, session));
    expect(all.items.map((b) => b.title)).toEqual(['Alpha tale', 'Beta story', 'Gamma tale']);
    expect(all.nextOffset).toBeNull();
    const withQ = await body<{ items: Summary[] }>(await get(deps, `/v1/books?author=${encodeURIComponent(author)}&q=tale&sort=title`, session));
    expect(withQ.items.map((b) => b.title)).toEqual(['Alpha tale', 'Gamma tale']);
    const page = await body<{ items: Summary[]; nextOffset: number | null }>(await get(deps, `/v1/books?author=${encodeURIComponent(author)}&sort=title&limit=2&offset=1`, session));
    expect(page.items.map((b) => b.title)).toEqual(['Beta story', 'Gamma tale']);
    expect(page.nextOffset).toBeNull();
    const first = await body<{ items: Summary[]; nextOffset: number | null }>(await get(deps, `/v1/books?author=${encodeURIComponent(author)}&limit=1`, session));
    expect(first.nextOffset).toBe(1);

    // Not a substring search, and LIKE wildcards are literal.
    expect((await body<{ items: unknown[] }>(await get(deps, `/v1/books?author=${encodeURIComponent(author.slice(0, 5))}`, session))).items).toEqual([]);
    expect((await body<{ items: unknown[] }>(await get(deps, `/v1/books?author=${encodeURIComponent('%')}`, session))).items).toEqual([]);
  });

  it('accepts authors up to 300 characters and rejects empty or longer values', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const long = `${unique('Éloïse')}${'ñ'.repeat(300)}`.slice(0, 300); // far beyond D1's 50-byte LIKE limit
    await seedBook(deps, { title: 'Long-named author', author: long });
    const found = await body<{ items: Summary[] }>(await get(deps, `/v1/books?author=${encodeURIComponent(long)}`, session));
    expect(found.items.map((b) => b.title)).toEqual(['Long-named author']);
    for (const bad of ['', '   ', 'x'.repeat(301)]) {
      const response = await get(deps, `/v1/books?author=${encodeURIComponent(bad)}`, session);
      expect(response.status).toBe(400);
      expect(await body(response)).toEqual({ error: 'invalid_author' });
    }
  });
});

describe('GET /v1/authors', () => {
  it('groups spellings case-insensitively, counts published books only and picks the most common spelling', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const tag = unique('qauth');
    const lee = `${tag} Ann Lee`;
    await seedBook(deps, { author: lee });
    deps.advance(DAY);
    await seedBook(deps, { author: lee.toUpperCase() });
    deps.advance(DAY);
    await seedBook(deps, { author: lee });
    const latest = deps.now();
    await seedBook(deps, { author: lee, publish: false });
    const unpublished = await seedBook(deps, { author: lee });
    await unpublishBook(deps.db, unpublished.input.id, deps.now());
    await createDraftBook(deps.db, bookInput(unique('draft'), { author: `${tag} Draft Only` }), deps.now());
    // A tie: one book each. The spelling published first wins.
    const tie = `${tag} Bo Tie`;
    deps.advance(DAY);
    await seedBook(deps, { author: tie.toLowerCase() });
    deps.advance(DAY);
    await seedBook(deps, { author: tie });

    const list = await body<{ items: Author[]; nextOffset: number | null }>(await get(deps, `/v1/authors?q=${encodeURIComponent(tag.toUpperCase())}`, session));
    expect(list).toEqual({
      items: [
        { name: lee, bookCount: 3, latestPublishedAt: latest },
        { name: tie.toLowerCase(), bookCount: 2, latestPublishedAt: deps.now() },
      ],
      nextOffset: null,
    });
    // Every listed name finds exactly its books through the author filter.
    const books = await body<{ items: Summary[] }>(await get(deps, `/v1/books?author=${encodeURIComponent(list.items[0]!.name)}`, session));
    expect(books.items).toHaveLength(3);
  });

  it('sorts by name, paginates and validates its parameters', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const tag = unique('pg');
    for (const name of ['charlie', 'Alpha', 'bravo']) await seedBook(deps, { author: `${tag} ${name}` });
    const page1 = await body<{ items: Author[]; nextOffset: number | null }>(await get(deps, `/v1/authors?q=${tag}&limit=2`, session));
    expect(page1.items.map((a) => a.name)).toEqual([`${tag} Alpha`, `${tag} bravo`]);
    expect(page1.nextOffset).toBe(2);
    const page2 = await body<{ items: Author[]; nextOffset: number | null }>(await get(deps, `/v1/authors?q=${tag}&limit=2&offset=2`, session));
    expect(page2.items.map((a) => a.name)).toEqual([`${tag} charlie`]);
    expect(page2.nextOffset).toBeNull();

    const unfiltered = await body<{ items: Author[] }>(await get(deps, '/v1/authors?limit=100', session));
    const names = unfiltered.items.map((a) => a.name);
    expect(names).toEqual([...names].sort((x, y) => {
      const a = x.toLowerCase();
      const b = y.toLowerCase();
      return a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0;
    }));
    expect((await body<{ items: unknown[] }>(await get(deps, `/v1/authors?q=${encodeURIComponent('%_%')}`, session))).items).toEqual([]);

    for (const [query, code] of [
      ['limit=0', 'invalid_limit'],
      ['limit=101', 'invalid_limit'],
      ['limit=1.5', 'invalid_limit'],
      ['offset=-1', 'invalid_offset'],
      ['offset=10001', 'invalid_offset'],
      [`q=${'x'.repeat(101)}`, 'invalid_query'],
    ] as const) {
      const response = await get(deps, `/v1/authors?${query}`, session);
      expect(response.status).toBe(400);
      expect(await body(response)).toEqual({ error: code });
    }
  });
});

describe('GET /v1/discover', () => {
  it('returns totals, the newest published books and the first authors in one response', async () => {
    const deps = makeDeps();
    deps.advance(365 * DAY); // newer than anything other tests published
    const session = await inviteAndSignIn(deps);
    const seeded = [];
    for (let i = 0; i < 13; i++) {
      deps.advance(60_000);
      seeded.push(await seedBookWithCover(deps, { cover: i % 2 === 0 ? undefined : false }));
    }
    deps.advance(60_000);
    await seedBook(deps, { publish: false }); // newer, but not published

    const response = await get(deps, '/v1/discover', session);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const data = await body<{ totalBooks: number; newArrivals: Summary[]; authors: { name: string; bookCount: number }[]; authorCount: number }>(response);
    expect(Object.keys(data)).toEqual(['totalBooks', 'newArrivals', 'authors', 'authorCount']);
    expect(data.newArrivals.map((b) => b.id)).toEqual(seeded.slice(1).reverse().map((s) => s.input.id));
    for (const book of data.newArrivals) expect(Object.keys(book)).toEqual([...OLD_SUMMARY_FIELDS, 'coverImage']);
    expect(data.newArrivals[0]!.coverImage).not.toBeNull();
    expect(data.newArrivals[1]!.coverImage).toBeNull();

    const counts = await deps.db
      .prepare("SELECT COUNT(*) AS books, COUNT(DISTINCT lower(author)) AS authors FROM books WHERE status = 'published'")
      .first<{ books: number; authors: number }>();
    expect(data.totalBooks).toBe(counts!.books);
    expect(data.authorCount).toBe(counts!.authors);
    expect(data.authors.length).toBe(Math.min(50, counts!.authors));
    const authorPage = await body<{ items: Author[] }>(await get(deps, '/v1/authors?limit=50', session));
    expect(data.authors).toEqual(authorPage.items.map(({ name, bookCount }) => ({ name, bookCount })));
  });
});

describe('discovery access control', () => {
  it('requires a session and an active membership on every new read route', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input } = await seedBookWithCover(deps);
    const paths = ['/v1/authors', '/v1/discover', `/v1/books?author=Fixture%20Author`, `/v1/books/${input.id}/cover`, '/v1/requests'];
    for (const path of paths) {
      const anonymous = await get(deps, path);
      expect(anonymous.status, path).toBe(401);
      expect(anonymous.headers.get('www-authenticate')).toBe('Bearer');
      expect((await get(deps, path, undefined, { authorization: `Bearer pbm_${'A'.repeat(43)}` })).status, path).toBe(401);
      expect((await get(deps, path, session)).status, path).toBe(200);
    }
    await deactivate(deps, session);
    for (const path of paths) {
      const response = await get(deps, path, session);
      expect(response.status, path).toBe(403);
      expect(await body(response)).toEqual({ error: 'membership_inactive' });
    }
  });
});
