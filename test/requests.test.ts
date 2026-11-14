import { describe, expect, it } from 'vitest';
import { unpublishBook } from '../src/admin/books.ts';
import { MAX_ACTIVE_REQUESTS } from '../src/requests.ts';
import { body, call, holdFirstBatch, inviteAndSignIn, makeDeps, seedBook, type Session, type TestDeps } from './helpers.ts';
import { deactivate } from './discovery-helpers.ts';

type BookRequest = { id: string; title: string; author: string; note: string; status: string; adminNote: string; bookId: string | null; createdAt: number; updatedAt: number };
const REQUEST_FIELDS = ['id', 'title', 'author', 'note', 'status', 'adminNote', 'bookId', 'createdAt', 'updatedAt'];
const HOUR = 60 * 60_000;

function create(deps: TestDeps, session: Session, payload: unknown) {
  return call(deps, 'POST', '/v1/requests', { token: session.token, body: payload });
}

async function list(deps: TestDeps, session: Session): Promise<BookRequest[]> {
  const response = await call(deps, 'GET', '/v1/requests', { token: session.token });
  expect(response.status).toBe(200);
  return (await body<{ items: BookRequest[] }>(response)).items;
}

async function auditRows(deps: TestDeps, subject: string) {
  return (await deps.db.prepare('SELECT actor, action, subject, detail FROM audit_log WHERE subject = ? ORDER BY at, action').bind(subject).all()).results;
}

describe('POST /v1/requests', () => {
  it('creates an open request owned by the caller and audits it without free text', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const response = await create(deps, session, { title: '  The   Long Road ', author: ' Jane Doe ', note: 'Unabridged please.\r\nThanks!' });
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const { request } = await body<{ request: BookRequest }>(response);
    expect(Object.keys(request)).toEqual(REQUEST_FIELDS);
    expect(request).toEqual({
      id: expect.stringMatching(/^req_[A-Za-z0-9_-]{22}$/),
      title: 'The   Long Road',
      author: 'Jane Doe',
      note: 'Unabridged please.\nThanks!',
      status: 'open',
      adminNote: '',
      bookId: null,
      createdAt: deps.now(),
      updatedAt: deps.now(),
    });
    const row = await deps.db.prepare('SELECT member_id, dedupe_key, resolved_at FROM book_requests WHERE id = ?').bind(request.id).first();
    expect(row).toEqual({ member_id: session.memberId, dedupe_key: '["the long road","jane doe"]', resolved_at: null });
    expect(await auditRows(deps, request.id)).toEqual([{ actor: session.memberId, action: 'request.created', subject: request.id, detail: null }]);

    const minimal = await create(deps, session, { title: 'Only a title', author: null });
    expect(minimal.status).toBe(201);
    expect((await body<{ request: BookRequest }>(minimal)).request).toMatchObject({ title: 'Only a title', author: '', note: '' });
  });

  it('validates fields strictly', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const cases: [unknown, Record<string, unknown>][] = [
      [{}, { error: 'invalid_field', field: 'title' }],
      [{ title: '   ' }, { error: 'invalid_field', field: 'title' }],
      [{ title: 'x'.repeat(201) }, { error: 'invalid_field', field: 'title' }],
      [{ title: 42 }, { error: 'invalid_field', field: 'title' }],
      [{ title: 'Line\nbreak' }, { error: 'invalid_field', field: 'title' }],
      [{ title: 'Bell\u0007' }, { error: 'invalid_field', field: 'title' }],
      [{ title: 'C1\u0085' }, { error: 'invalid_field', field: 'title' }],
      [{ title: 'Spoof‮gnp.exe' }, { error: 'invalid_field', field: 'title' }],
      [{ title: 'Fine', author: 'y'.repeat(201) }, { error: 'invalid_field', field: 'author' }],
      [{ title: 'Fine', author: 'Tab\there' }, { error: 'invalid_field', field: 'author' }],
      [{ title: 'Fine', author: ['x'] }, { error: 'invalid_field', field: 'author' }],
      [{ title: 'Fine', note: 'z'.repeat(1001) }, { error: 'invalid_field', field: 'note' }],
      [{ title: 'Fine', note: 'nul\u0000' }, { error: 'invalid_field', field: 'note' }],
      [{ title: 'Fine', memberId: 'someone-else' }, { error: 'unknown_field', field: 'memberId' }],
      [{ title: 'Fine', status: 'added' }, { error: 'unknown_field', field: 'status' }],
    ];
    for (const [payload, expected] of cases) {
      const response = await create(deps, session, payload);
      expect(response.status, JSON.stringify(payload)).toBe(400);
      expect(await body(response)).toEqual(expected);
    }
    expect((await create(deps, session, { title: 't'.repeat(200), author: 'a'.repeat(200), note: 'n'.repeat(1000) })).status).toBe(201);
    const notJson = await call(deps, 'POST', '/v1/requests', { token: session.token, headers: { 'content-type': 'text/plain' } });
    expect(notJson.status).toBe(415);
    expect(await list(deps, session)).toHaveLength(1);
  });

  it('returns an identical active request as a duplicate instead of a second row', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const first = await body<{ request: BookRequest }>(await create(deps, session, { title: 'Dune', author: 'Frank Herbert' }));
    const again = await create(deps, session, { title: '  dune ', author: 'FRANK   herbert', note: 'different note' });
    expect(again.status).toBe(200);
    expect(await body(again)).toEqual({ request: first.request, duplicate: true });
    // A different author is a different request.
    expect((await create(deps, session, { title: 'Dune' })).status).toBe(201);
    // Another member asking for the same book gets their own request.
    const other = await inviteAndSignIn(deps);
    expect((await create(deps, other, { title: 'Dune', author: 'Frank Herbert' })).status).toBe(201);
    expect(await list(deps, session)).toHaveLength(2);
    expect(await auditRows(deps, first.request.id)).toHaveLength(1);
  });

  it('does not treat different title/author splits as the same request', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    // With a plain "title|author" key both of these collapsed to "a|b|c".
    const one = await create(deps, session, { title: 'A|B', author: 'C' });
    const two = await create(deps, session, { title: 'A', author: 'B|C' });
    expect(one.status).toBe(201);
    expect(two.status).toBe(201);
    const ids = [(await body<{ request: BookRequest }>(one)).request.id, (await body<{ request: BookRequest }>(two)).request.id];
    expect(new Set(ids).size).toBe(2);
    expect(await list(deps, session)).toHaveLength(2);
  });

  it('handles the duplicate race: a creation that loses to an identical concurrent one returns the winner', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const held = holdFirstBatch(deps);
    // The first call has validated, counted and passed the rate limit, but its insert has not committed.
    const slow = call(held.deps, 'POST', '/v1/requests', { token: session.token, body: { title: 'Race', author: 'Twin' } });
    await held.reached;
    const fast = await create(deps, session, { title: 'race', author: 'twin' });
    expect(fast.status).toBe(201);
    const winner = (await body<{ request: BookRequest }>(fast)).request;
    held.release();
    const late = await slow;
    expect(late.status).toBe(200);
    expect(await body(late)).toEqual({ request: winner, duplicate: true });
    const rows = await deps.db.prepare('SELECT COUNT(*) AS n FROM book_requests WHERE member_id = ?').bind(session.memberId).first<{ n: number }>();
    expect(rows!.n).toBe(1);
    const audits = await deps.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE actor = ? AND action = 'request.created'").bind(session.memberId).first<{ n: number }>();
    expect(audits!.n).toBe(1);
  });

  it(`caps active requests at ${MAX_ACTIVE_REQUESTS} per member, also under a race`, async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    for (let i = 0; i < MAX_ACTIVE_REQUESTS - 1; i++) {
      if (i > 0 && i % 10 === 0) deps.advance(HOUR); // stay inside the creation rate limit
      expect((await create(deps, session, { title: `Book ${i}` })).status).toBe(201);
    }
    deps.advance(HOUR);
    // Two different creations race for the last slot: exactly one wins.
    const held = holdFirstBatch(deps);
    const slow = call(held.deps, 'POST', '/v1/requests', { token: session.token, body: { title: 'Slot A' } });
    await held.reached;
    expect((await create(deps, session, { title: 'Slot B' })).status).toBe(201);
    held.release();
    const lost = await slow;
    expect(lost.status).toBe(409);
    expect(await body(lost)).toEqual({ error: 'too_many_open_requests', limit: MAX_ACTIVE_REQUESTS });
    expect((await create(deps, session, { title: 'One more' })).status).toBe(409);
    // A retry of an existing active request is still answered as a duplicate at the cap.
    expect((await create(deps, session, { title: 'Book 3' })).status).toBe(200);
    // Planned requests count as active; resolved ones do not.
    const items = await list(deps, session);
    expect(items.filter((r) => r.status === 'open')).toHaveLength(MAX_ACTIVE_REQUESTS);
    await deps.db.prepare("UPDATE book_requests SET status = 'planned' WHERE id = ?").bind(items[0]!.id).run();
    expect((await create(deps, session, { title: 'Still capped' })).status).toBe(409);
    await deps.db.prepare("UPDATE book_requests SET status = 'declined', resolved_at = ? WHERE id = ?").bind(deps.now(), items[1]!.id).run();
    expect((await create(deps, session, { title: 'Room again' })).status).toBe(201);
  });

  it('rate-limits creations to 10 per member per hour', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    deps.clock.now = Math.floor(deps.now() / HOUR) * HOUR + 1000; // start of a window
    for (let i = 0; i < 10; i++) expect((await create(deps, session, { title: `Rate ${i}` })).status).toBe(201);
    const limited = await create(deps, session, { title: 'Rate 10' });
    expect(limited.status).toBe(429);
    expect(await body(limited)).toEqual({ error: 'rate_limited' });
    // Another member has their own budget.
    const other = await inviteAndSignIn(deps);
    expect((await create(deps, other, { title: 'Mine' })).status).toBe(201);
    deps.advance(HOUR);
    expect((await create(deps, session, { title: 'Rate 10' })).status).toBe(201);
  });
});

describe('GET /v1/requests', () => {
  it("lists only the caller's own requests, newest first, at most 100", async () => {
    const deps = makeDeps();
    const alice = await inviteAndSignIn(deps);
    const bob = await inviteAndSignIn(deps);
    await create(deps, alice, { title: 'Older' });
    deps.advance(1000);
    await create(deps, alice, { title: 'Newer' });
    await create(deps, bob, { title: 'Bob only' });
    const items = await list(deps, alice);
    expect(items.map((r) => r.title)).toEqual(['Newer', 'Older']);
    for (const item of items) expect(Object.keys(item)).toEqual(REQUEST_FIELDS);
    const raw = JSON.stringify(items);
    expect(raw).not.toContain(alice.memberId);
    expect(raw).not.toContain('dedupe');
    expect((await list(deps, bob)).map((r) => r.title)).toEqual(['Bob only']);

    // Seed past the cap directly (the API limits would stop it) to check the list bound.
    const statements = [];
    for (let i = 0; i < 105; i++) {
      statements.push(
        deps.db
          .prepare("INSERT INTO book_requests (id, member_id, title, dedupe_key, status, created_at, updated_at, resolved_at) VALUES (?, ?, ?, ?, 'declined', ?, ?, ?)")
          .bind(`req_bulk_${i}`, alice.memberId, `Bulk ${i}`, `bulk ${i}|`, i, i, i),
      );
    }
    await deps.db.batch(statements);
    const capped = await list(deps, alice);
    expect(capped).toHaveLength(100);
    expect(capped[0]!.title).toBe('Newer');
  });

  it('exposes bookId only while the linked book is published, and the admin reply', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { request } = await body<{ request: BookRequest }>(await create(deps, session, { title: 'Fulfilled' }));
    const book = await seedBook(deps);
    await deps.db
      .prepare("UPDATE book_requests SET status = 'added', admin_note = 'Added, enjoy!', book_id = ?, resolved_at = ?, updated_at = ? WHERE id = ?")
      .bind(book.input.id, deps.now(), deps.now() + 1, request.id)
      .run();
    expect((await list(deps, session))[0]).toMatchObject({ status: 'added', adminNote: 'Added, enjoy!', bookId: book.input.id, updatedAt: deps.now() + 1 });
    await unpublishBook(deps.db, book.input.id, deps.now());
    expect((await list(deps, session))[0]).toMatchObject({ status: 'added', bookId: null });
  });
});

describe('DELETE /v1/requests/:id', () => {
  it('withdraws the caller’s own open request once, with one audit row', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { request } = await body<{ request: BookRequest }>(await create(deps, session, { title: 'Changed my mind', author: 'Someone' }));
    deps.advance(5000);
    const response = await call(deps, 'DELETE', `/v1/requests/${request.id}`, { token: session.token });
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({ request: { ...request, status: 'withdrawn', updatedAt: deps.now() } });
    const row = await deps.db.prepare('SELECT resolved_at FROM book_requests WHERE id = ?').bind(request.id).first<{ resolved_at: number }>();
    expect(row!.resolved_at).toBe(deps.now());

    const again = await call(deps, 'DELETE', `/v1/requests/${request.id}`, { token: session.token });
    expect(again.status).toBe(409);
    expect(await body(again)).toEqual({ error: 'request_not_open', status: 'withdrawn' });
    expect(await auditRows(deps, request.id)).toEqual([
      { actor: session.memberId, action: 'request.created', subject: request.id, detail: null },
      { actor: session.memberId, action: 'request.withdrawn', subject: request.id, detail: null },
    ]);
    // Withdrawn requests no longer block asking again.
    expect((await create(deps, session, { title: 'changed my mind', author: 'someone' })).status).toBe(201);
  });

  it("refuses someone else's, unknown and non-open requests", async () => {
    const deps = makeDeps();
    const owner = await inviteAndSignIn(deps);
    const stranger = await inviteAndSignIn(deps);
    const { request } = await body<{ request: BookRequest }>(await create(deps, owner, { title: 'Private wish' }));
    for (const id of [request.id, 'req_unknown', 'not%20valid']) {
      const response = await call(deps, 'DELETE', `/v1/requests/${id}`, { token: stranger.token });
      expect(response.status, id).toBe(404);
      expect(await body(response)).toEqual({ error: 'not_found' });
    }
    expect((await list(deps, owner))[0]!.status).toBe('open');
    await deps.db.prepare("UPDATE book_requests SET status = 'planned' WHERE id = ?").bind(request.id).run();
    const planned = await call(deps, 'DELETE', `/v1/requests/${request.id}`, { token: owner.token });
    expect(planned.status).toBe(409);
    expect(await body(planned)).toEqual({ error: 'request_not_open', status: 'planned' });
    expect((await auditRows(deps, request.id)).filter((r) => (r as { action: string }).action === 'request.withdrawn')).toEqual([]);
  });

  it('requires a session and an active membership for every request route', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { request } = await body<{ request: BookRequest }>(await create(deps, session, { title: 'Before revocation' }));
    expect((await call(deps, 'POST', '/v1/requests', { body: { title: 'x' } })).status).toBe(401);
    expect((await call(deps, 'DELETE', `/v1/requests/${request.id}`)).status).toBe(401);
    await deactivate(deps, session);
    for (const [method, path, payload] of [
      ['POST', '/v1/requests', { title: 'After' }],
      ['GET', '/v1/requests', undefined],
      ['DELETE', `/v1/requests/${request.id}`, undefined],
    ] as const) {
      const response = await call(deps, method, path, { token: session.token, body: payload });
      expect(response.status, `${method} ${path}`).toBe(403);
    }
    expect((await call(deps, 'PUT', '/v1/requests', { token: session.token, body: {} })).status).toBe(405);
    const row = await deps.db.prepare('SELECT status FROM book_requests WHERE id = ?').bind(request.id).first<{ status: string }>();
    expect(row!.status).toBe('open');
  });
});
