/**
 * Review finding 1: every console mutation, its audit row and the session/grant revocations it
 * requires commit in ONE D1 batch. Faults are injected with real D1 triggers (RAISE(ABORT)), as
 * test/auth.test.ts does, and every mutation must then leave no trace at all.
 */
import { describe, expect, it } from 'vitest';
import { createDraftBook } from '../src/admin/books.ts';
import { reinstateMember, revokeMember, setRole } from '../src/admin/operator.ts';
import { newId } from '../src/crypto.ts';
import { bookInput, call, inviteAndSignIn, seedBook, uniqueEmail } from './helpers.ts';
import { adminTest, as, createMember, signInAdmin, type AdminSession, type AdminTest } from './admin-helpers.ts';

async function withFault<T>(t: AdminTest, table: string, event: 'INSERT' | 'UPDATE' | 'DELETE', run: () => Promise<T>): Promise<T> {
  const name = `inject_fault_${table}_${event.toLowerCase()}`;
  await t.deps.db.prepare(`CREATE TRIGGER ${name} BEFORE ${event} ON ${table} BEGIN SELECT RAISE(ABORT, 'injected fault'); END`).run();
  try {
    return await run();
  } finally {
    await t.deps.db.prepare(`DROP TRIGGER IF EXISTS ${name}`).run();
  }
}

/**
 * A dump of EVERY row of EVERY application table, all columns, in a stable order. Excluded:
 * D1/SQLite bookkeeping (d1_migrations, _cf_*, sqlite_*) and rate_limits, whose counters a
 * request deliberately commits before (and independently of) the mutation it limits.
 */
async function snapshot(t: AdminTest) {
  const tables = (await t.deps.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT IN ('d1_migrations', 'rate_limits') ORDER BY name").all<{ name: string }>()).results;
  const dump: Record<string, unknown[]> = {};
  for (const { name } of tables) dump[name] = (await t.deps.db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()).results;
  return JSON.stringify(dump);
}

async function insertRequest(t: AdminTest, memberId: string) {
  const id = newId('req');
  const now = t.deps.now();
  await t.deps.db
    .prepare("INSERT INTO book_requests (id, member_id, title, author, note, dedupe_key, status, created_at, updated_at) VALUES (?, ?, 'T', 'A', '', ?, 'open', ?, ?)")
    .bind(id, memberId, `t|a|${id}`, now, now)
    .run();
  return id;
}

type Case = { name: string; prepare: (t: AdminTest, a: AdminSession) => Promise<[string, string, unknown]> };

const CASES: Case[] = [
  {
    name: 'revoke a member (with app sessions and grants)',
    prepare: async (t) => {
      const listener = await inviteAndSignIn(t.deps);
      const { input } = await seedBook(t.deps);
      expect((await call(t.deps, 'POST', `/v1/books/${input.id}/media-grants`, { token: listener.token, body: {} })).status).toBe(200);
      return ['POST', `/v1/admin/members/${listener.memberId}/revoke`, {}];
    },
  },
  {
    name: 'demote another admin (with a console session)',
    prepare: async (t) => {
      const b = await signInAdmin(t);
      return ['POST', `/v1/admin/members/${b.id}/role`, { role: 'listener' }];
    },
  },
  { name: 'promote a listener', prepare: async (t) => ['POST', `/v1/admin/members/${(await createMember(t.deps.db)).id}/role`, { role: 'admin' }] },
  { name: 'reinstate a member', prepare: async (t) => ['POST', `/v1/admin/members/${(await createMember(t.deps.db, { status: 'revoked' })).id}/reinstate`, {}] },
  {
    name: 'revoke an invitation',
    prepare: async (t, a) => {
      const r = await as(t, a, 'POST', '/v1/admin/invitations', { body: { email: uniqueEmail() } });
      return ['POST', `/v1/admin/invitations/${((await r.json()) as { invitation: { id: string } }).invitation.id}/revoke`, {}];
    },
  },
  { name: 'create an invitation', prepare: async () => ['POST', '/v1/admin/invitations', { email: uniqueEmail() }] },
  { name: 'edit book metadata', prepare: async (t) => ['PATCH', `/v1/admin/books/${(await seedBook(t.deps, { publish: false })).input.id}`, { title: 'Changed', narrator: '' }] },
  { name: 'publish a book', prepare: async (t) => ['POST', `/v1/admin/books/${(await seedBook(t.deps, { publish: false })).input.id}/publish`, {}] },
  { name: 'unpublish a book', prepare: async (t) => ['POST', `/v1/admin/books/${(await seedBook(t.deps)).input.id}/unpublish`, {}] },
  { name: 'triage a request', prepare: async (t) => ['PATCH', `/v1/admin/requests/${await insertRequest(t, (await createMember(t.deps.db)).id)}`, { status: 'added', adminNote: 'Done' }] },
  { name: 'create an announcement', prepare: async (t) => ['POST', '/v1/admin/announcements', { bookIds: [(await seedBook(t.deps)).input.id] }] },
  { name: 'sign out', prepare: async () => ['POST', '/v1/admin/auth/sign-out', {}] },
];

describe('console mutations are all or nothing (audit insert fault)', () => {
  for (const c of CASES) {
    it(`${c.name}: rolls back completely, then succeeds once the fault is gone`, async () => {
      const t = await adminTest();
      const a = await signInAdmin(t);
      const [method, path, payload] = await c.prepare(t, a);
      const before = await snapshot(t);
      const sentBefore = t.consoleSent.length;
      const failed = await withFault(t, 'audit_log', 'INSERT', () => as(t, a, method, path, { body: payload }));
      expect(failed.status, `${c.name} -> ${failed.status}`).toBeGreaterThanOrEqual(500);
      expect(await snapshot(t)).toBe(before);
      expect(t.consoleSent.length).toBe(sentBefore);
      const ok = await as(t, a, method, path, { body: payload });
      expect(ok.status, `${c.name} retry -> ${ok.status}`).toBeLessThan(300);
      expect(await snapshot(t)).not.toBe(before);
    });
  }

  it('a member revocation whose session revocation fails changes nothing (not even the status)', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    const listener = await inviteAndSignIn(t.deps);
    const before = await snapshot(t);
    const failed = await withFault(t, 'sessions', 'UPDATE', () => as(t, a, 'POST', `/v1/admin/members/${listener.memberId}/revoke`));
    expect(failed.status).toBe(500);
    expect(await snapshot(t)).toBe(before);
    expect((await call(t.deps, 'GET', '/v1/me', { token: listener.token })).status).toBe(200);
  });

  it('a demotion whose console-session revocation fails does not demote', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    const b = await signInAdmin(t);
    const before = await snapshot(t);
    const failed = await withFault(t, 'admin_sessions', 'UPDATE', () => as(t, a, 'POST', `/v1/admin/members/${b.id}/role`, { body: { role: 'listener' } }));
    expect(failed.status).toBe(500);
    expect(await snapshot(t)).toBe(before);
    expect((await as(t, b, 'GET', '/v1/admin/overview')).status).toBe(200);
  });

  it('publication via the operator path keeps its audit row inside the transaction too', async () => {
    const t = await adminTest();
    const input = bookInput();
    await createDraftBook(t.deps.db, input, t.deps.now());
    const { input: ready } = await seedBook(t.deps, { publish: false });
    const before = await snapshot(t);
    const { publishBook } = await import('../src/admin/books.ts');
    await expect(withFault(t, 'audit_log', 'INSERT', () => publishBook(t.deps.db, ready.id, t.deps.now()))).rejects.toThrow();
    expect(await snapshot(t)).toBe(before);
    expect(await publishBook(t.deps.db, ready.id, t.deps.now())).toEqual({ transitioned: true, eventCreated: true });
  });
});

describe('re-promotion cannot revive old console sessions', () => {
  it('after a console demotion and re-promotion the old cookie stays invalid', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    const b = await signInAdmin(t);
    expect((await as(t, a, 'POST', `/v1/admin/members/${b.id}/role`, { body: { role: 'listener' } })).status).toBe(200);
    expect((await as(t, a, 'POST', `/v1/admin/members/${b.id}/role`, { body: { role: 'admin' } })).status).toBe(200);
    expect((await as(t, b, 'GET', '/v1/admin/overview')).status).toBe(401);
    // A fresh sign-in works.
    const again = await signInAdmin(t, { id: b.id, email: b.email });
    expect((await as(t, again, 'GET', '/v1/admin/overview')).status).toBe(200);
  });

  it('the same holds for operator CLI role and status changes (trigger, any path)', async () => {
    const t = await adminTest();
    const b = await signInAdmin(t);
    const c = await signInAdmin(t);
    await setRole(t.deps.db, b.id, 'listener', t.deps.now());
    await setRole(t.deps.db, b.id, 'admin', t.deps.now());
    expect((await as(t, b, 'GET', '/v1/admin/overview')).status).toBe(401);
    await revokeMember(t.deps.db, c.id, t.deps.now());
    await reinstateMember(t.deps.db, c.id, t.deps.now());
    expect((await as(t, c, 'GET', '/v1/admin/overview')).status).toBe(401);
  });

  it('a display-name change does not sign the admin out', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    await t.deps.db.prepare("UPDATE members SET display_name = 'Owner', updated_at = ? WHERE id = ?").bind(t.deps.now(), a.id).run();
    expect((await as(t, a, 'GET', '/v1/admin/overview')).status).toBe(200);
  });
});
