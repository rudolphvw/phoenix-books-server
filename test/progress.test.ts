import { describe, expect, it } from 'vitest';
import { body, call, inviteAndSignIn, makeDeps, seedBook, type Session } from './helpers.ts';

type Rec = { positionSec: number; version: number; updatedBy: { deviceId: string; deviceSeq: number } };
type Put = { status: string; record: Rec | null };

function update(bookId: string, chapterId: string | null, fields: Partial<Record<string, unknown>> = {}) {
  return {
    bookId,
    positionSec: 10,
    chapterId,
    rate: 1,
    finished: false,
    deviceId: 'phone-a',
    deviceSeq: 1,
    recordedAt: '2026-11-08T10:00:00.000Z',
    baseVersion: null,
    ...fields,
  };
}

async function put(deps: ReturnType<typeof makeDeps>, session: Session, bookId: string, payload: unknown) {
  const response = await call(deps, 'PUT', `/v1/progress/${bookId}`, { token: session.token, body: payload });
  return { status: response.status, data: await body<Put & { error?: string; field?: string }>(response) };
}

describe('versioned progress', () => {
  it('accepts a first write and increments versions with compare-and-set', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input } = await seedBook(deps);
    const ch = input.assets[0]!.chapters[0]!.id;
    const first = await put(deps, session, input.id, update(input.id, ch));
    expect(first).toMatchObject({ status: 200, data: { status: 'accepted', record: { version: 1, positionSec: 10 } } });
    const second = await put(deps, session, input.id, update(input.id, ch, { positionSec: 20, deviceSeq: 2, baseVersion: 1 }));
    expect(second.data).toMatchObject({ status: 'accepted', record: { version: 2, positionSec: 20 } });
    const read = await body<{ record: Rec }>(await call(deps, 'GET', `/v1/progress/${input.id}`, { token: session.token }));
    expect(read.record).toMatchObject({ version: 2, positionSec: 20, updatedBy: { deviceId: 'phone-a', deviceSeq: 2 } });
  });

  it('returns 409 conflict for a stale baseVersion and keeps the newer record', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input } = await seedBook(deps);
    await put(deps, session, input.id, update(input.id, null, { deviceId: 'phone', deviceSeq: 1 }));
    await put(deps, session, input.id, update(input.id, null, { deviceId: 'tablet', deviceSeq: 1, baseVersion: 1, positionSec: 80 }));
    // The phone was offline and still thinks version 1 is current.
    const stale = await put(deps, session, input.id, update(input.id, null, { deviceId: 'phone', deviceSeq: 2, baseVersion: 1, positionSec: 5 }));
    expect(stale.status).toBe(409);
    expect(stale.data).toMatchObject({ status: 'conflict', record: { version: 2, positionSec: 80 } });
    // Retrying the same stale write is now a no-op duplicate, not another conflict or overwrite.
    const retry = await put(deps, session, input.id, update(input.id, null, { deviceId: 'phone', deviceSeq: 2, baseVersion: 1, positionSec: 5 }));
    expect(retry.data).toMatchObject({ status: 'duplicate', record: { version: 2, positionSec: 80 } });
    // Reconciled resubmission on top of the server version is accepted.
    const resubmit = await put(deps, session, input.id, update(input.id, null, { deviceId: 'phone', deviceSeq: 3, baseVersion: 2, positionSec: 81 }));
    expect(resubmit.data).toMatchObject({ status: 'accepted', record: { version: 3, positionSec: 81 } });
  });

  it('ignores delayed older writes from the same device', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input } = await seedBook(deps);
    await put(deps, session, input.id, update(input.id, null, { deviceSeq: 5, positionSec: 50 }));
    const delayed = await put(deps, session, input.id, update(input.id, null, { deviceSeq: 4, baseVersion: 1, positionSec: 40 }));
    expect(delayed.data).toMatchObject({ status: 'duplicate', record: { positionSec: 50, version: 1 } });
    const replay = await put(deps, session, input.id, update(input.id, null, { deviceSeq: 5, baseVersion: 0, positionSec: 50 }));
    expect(replay.data.status).toBe('duplicate');
  });

  it('lets only one of two concurrent writes on the same base version win', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input } = await seedBook(deps);
    await put(deps, session, input.id, update(input.id, null, { deviceId: 'seed', deviceSeq: 1 }));
    const results = await Promise.all(
      ['a', 'b', 'c', 'd'].map((d, i) => put(deps, session, input.id, update(input.id, null, { deviceId: `dev-${d}`, deviceSeq: 1, baseVersion: 1, positionSec: 30 + i }))),
    );
    expect(results.filter((r) => r.data.status === 'accepted')).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
    const final = await body<{ record: Rec }>(await call(deps, 'GET', `/v1/progress/${input.id}`, { token: session.token }));
    expect(final.record.version).toBe(2);
  });

  it('rejects an unknown base version when no record exists', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input } = await seedBook(deps);
    const response = await put(deps, session, input.id, update(input.id, null, { baseVersion: 7 }));
    expect(response.status).toBe(409);
    expect(response.data.error).toBe('unknown_base_version');
  });

  it('scopes records to the member', async () => {
    const deps = makeDeps();
    const alice = await inviteAndSignIn(deps);
    const bob = await inviteAndSignIn(deps);
    const { input } = await seedBook(deps);
    await put(deps, alice, input.id, update(input.id, null, { positionSec: 70 }));
    const bobView = await body<{ record: Rec | null }>(await call(deps, 'GET', `/v1/progress/${input.id}`, { token: bob.token }));
    expect(bobView.record).toBeNull();
    // Bob's first write starts his own record at version 1 rather than conflicting with Alice's.
    const bobWrite = await put(deps, bob, input.id, update(input.id, null, { positionSec: 3 }));
    expect(bobWrite.data).toMatchObject({ status: 'accepted', record: { version: 1, positionSec: 3 } });
    const aliceList = await body<{ items: Rec[] }>(await call(deps, 'GET', '/v1/progress', { token: alice.token }));
    expect(aliceList.items).toHaveLength(1);
    expect(aliceList.items[0]!.positionSec).toBe(70);
    // A member cannot target another member's record by smuggling a memberId.
    expect((await put(deps, bob, input.id, { ...update(input.id, null, { deviceSeq: 9, baseVersion: 1 }), memberId: alice.memberId })).status).toBe(400);
  });

  it('validates positions, rates, chapters and fields', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { input } = await seedBook(deps);
    const other = await seedBook(deps);
    const bad: [Record<string, unknown>, string][] = [
      [{ positionSec: -1 }, 'positionSec'],
      [{ positionSec: 151 + 10 }, 'positionSec'],
      [{ positionSec: '10' }, 'positionSec'],
      [{ rate: 0 }, 'rate'],
      [{ rate: 10 }, 'rate'],
      [{ chapterId: 'nope' }, 'chapterId'],
      [{ chapterId: other.input.assets[0]!.chapters[0]!.id }, 'chapterId'],
      [{ deviceSeq: 0 }, 'deviceSeq'],
      [{ deviceSeq: 1.5 }, 'deviceSeq'],
      [{ deviceId: '../x' }, 'deviceId'],
      [{ recordedAt: 'yesterday' }, 'recordedAt'],
      [{ bookId: other.input.id }, 'bookId'],
      [{ finished: 'yes' }, 'finished'],
    ];
    for (const [fields, field] of bad) {
      const response = await put(deps, session, input.id, update(input.id, null, fields));
      expect(response.status, JSON.stringify(fields)).toBe(400);
      expect(response.data.field).toBe(field);
    }
    // Non-finite numbers cannot be represented in JSON; a raw body with them is rejected as invalid JSON.
    const raw = await call(deps, 'PUT', `/v1/progress/${input.id}`, { token: session.token, headers: { 'content-type': 'application/json' } });
    expect(raw.status).toBe(400);
  });

  it('requires a published book and authentication', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const hidden = await seedBook(deps, { publish: false });
    expect((await put(deps, session, hidden.input.id, update(hidden.input.id, null))).status).toBe(404);
    expect((await call(deps, 'GET', `/v1/progress/${hidden.input.id}`, { token: session.token })).status).toBe(404);
    expect((await call(deps, 'GET', '/v1/progress')).status).toBe(401);
    expect((await call(deps, 'PUT', `/v1/progress/${hidden.input.id}`, { body: update(hidden.input.id, null) })).status).toBe(401);
  });
});
