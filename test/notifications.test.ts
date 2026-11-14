import { describe, expect, it } from 'vitest';
import { createDraftBook, markFailed, markReady, publishBook, unpublishBook, uploadAsset } from '../src/admin/books.ts';
import { revokeMember } from '../src/admin/operator.ts';
import { dispatchNotifications, MAX_ATTEMPTS, type PushMessage, type PushResult, type PushTransport } from '../src/notifications/dispatcher.ts';
import { keyringFor } from '../src/notifications/tokenCrypto.ts';
import { bookInput, body, call, disableFenced, inviteAndSignIn, makeDeps, newInstallation, registerFenced, reserveDevice, requestCode, verify, seedBook, syntheticAudio, unique, type Installation, type Session } from './helpers.ts';

class FakePush implements PushTransport {
  readonly kind = 'test-fake';
  sent: PushMessage[] = [];
  private readonly decide: (m: PushMessage) => PushResult;
  constructor(decide: (m: PushMessage) => PushResult = () => ({ outcome: 'sent' })) {
    this.decide = decide;
  }
  async send(message: PushMessage): Promise<PushResult> {
    const result = this.decide(message);
    if (result.outcome === 'sent') this.sent.push(message);
    return result;
  }
}

function ring(deps: ReturnType<typeof makeDeps>) {
  return keyringFor(deps.config);
}

function expoToken(): string {
  return `ExponentPushToken[${unique('tok').replace(/[^A-Za-z0-9_-]/g, '')}]`;
}

async function register(deps: ReturnType<typeof makeDeps>, session: Session, token = expoToken(), inst?: Installation) {
  const r = await registerFenced(deps, session, { token, inst });
  expect(r.response.status).toBe(200);
  return { token, inst: r.inst, installationId: r.installationId, registrationId: (await body<{ registrationId: string }>(r.response)).registrationId };
}

async function eventsFor(deps: ReturnType<typeof makeDeps>, bookId: string) {
  return (await deps.db.prepare('SELECT * FROM notification_events WHERE book_id = ?').bind(bookId).all()).results;
}

async function clearOutbox(deps: ReturnType<typeof makeDeps>) {
  // Isolate dispatcher assertions from events created by other tests in this file.
  await deps.db.batch([deps.db.prepare("UPDATE notification_events SET status = 'fanned_out'"), deps.db.prepare("UPDATE notification_deliveries SET status = 'skipped' WHERE status = 'pending'")]);
}

describe('notification preferences and devices', () => {
  it('re-registration on another session of the same installation replaces the registration id', async () => {
    const deps = makeDeps();
    const first = await inviteAndSignIn(deps);
    const device = await register(deps, first);
    const { code } = await requestCode(deps, first.email);
    const signedIn = await body<{ sessionToken: string }>(await verify(deps, first.email, code!));
    const second = { ...first, token: signedIn.sessionToken };
    const replacement = await register(deps, second, device.token, device.inst);
    expect(replacement.registrationId).not.toBe(device.registrationId);
    const row = await deps.db.prepare('SELECT registration_id FROM push_devices WHERE installation_id = ?').bind(device.installationId).all<{ registration_id: string }>();
    expect(row.results.map((r) => r.registration_id)).toEqual([replacement.registrationId]);
  });

  it('requires authentication and validates input', async () => {
    const deps = makeDeps();
    expect((await call(deps, 'GET', '/v1/me/notification-preferences')).status).toBe(401);
    const inst = await newInstallation();
    expect((await call(deps, 'POST', `/v1/me/devices/${inst.installationId}/reservation`, { body: { proof: inst.proof } })).status).toBe(401);
    expect((await call(deps, 'PUT', `/v1/me/devices/${inst.installationId}`, { body: { proof: inst.proof, fence: 1, platform: 'ios', provider: 'expo', token: expoToken() } })).status).toBe(401);
    const session = await inviteAndSignIn(deps);
    expect(await body(await call(deps, 'GET', '/v1/me/notification-preferences', { token: session.token }))).toEqual({ newTitles: true, newTitlesEmail: true });
    expect((await call(deps, 'PUT', '/v1/me/notification-preferences', { token: session.token, body: { newTitles: 'no' } })).status).toBe(400);
    expect(await body(await call(deps, 'PUT', '/v1/me/notification-preferences', { token: session.token, body: { newTitles: false } }))).toEqual({ newTitles: false, newTitlesEmail: true });
    const fence = await reserveDevice(deps, session, inst);
    const badDevices = [
      { platform: 'ios', provider: 'expo', token: 'short' },
      { platform: 'ios', provider: 'expo', token: 'not an expo token at all' },
      { platform: 'android', provider: 'apns', token: 'a'.repeat(64) },
      { platform: 'web', provider: 'expo', token: expoToken() },
      { platform: 'ios', provider: 'expo', token: expoToken(), memberId: 'someone' },
    ];
    for (const device of badDevices) {
      expect((await call(deps, 'PUT', `/v1/me/devices/${inst.installationId}`, { token: session.token, body: { proof: inst.proof, fence, ...device } })).status).toBe(400);
    }
    expect((await call(deps, 'PUT', '/v1/me/devices/not-an-installation', { token: session.token, body: { proof: inst.proof, fence, platform: 'ios', provider: 'expo', token: expoToken() } })).status).toBe(404);
  });

  it('never returns push tokens and moves a token to the member who registers it last', async () => {
    const deps = makeDeps();
    const alice = await inviteAndSignIn(deps);
    const bob = await inviteAndSignIn(deps);
    const { token } = await register(deps, alice);
    const list = await call(deps, 'GET', '/v1/me/devices', { token: alice.token });
    expect(await list.text()).not.toContain(token);
    await register(deps, bob, token);
    expect((await body<{ items: unknown[] }>(await call(deps, 'GET', '/v1/me/devices', { token: alice.token }))).items).toHaveLength(0);
    expect((await body<{ items: unknown[] }>(await call(deps, 'GET', '/v1/me/devices', { token: bob.token }))).items).toHaveLength(1);
  });

  it('unregisters a device', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const { inst } = await register(deps, session);
    expect((await disableFenced(deps, session, inst)).status).toBe(200);
    expect((await body<{ items: unknown[] }>(await call(deps, 'GET', '/v1/me/devices', { token: session.token }))).items).toHaveLength(0);
  });
});

describe('publication outbox', () => {
  it('creates exactly one event when a ready book is published, idempotently', async () => {
    const deps = makeDeps();
    const { input } = await seedBook(deps, { publish: false });
    expect(await eventsFor(deps, input.id)).toHaveLength(0);
    expect(await publishBook(deps.db, input.id, deps.now())).toEqual({ transitioned: true, eventCreated: true });
    deps.advance(1000);
    expect(await publishBook(deps.db, input.id, deps.now())).toEqual({ transitioned: false, eventCreated: false });
    await unpublishBook(deps.db, input.id, deps.now());
    deps.advance(1000);
    expect(await publishBook(deps.db, input.id, deps.now())).toEqual({ transitioned: true, eventCreated: false });
    expect(await eventsFor(deps, input.id)).toHaveLength(1);
  });

  it('creates no event for drafts, uploads, ready books or failed ingests', async () => {
    const deps = makeDeps();
    const input = bookInput(unique('ingest'));
    await createDraftBook(deps.db, input, deps.now());
    await expect(publishBook(deps.db, input.id, deps.now())).rejects.toThrow(/draft/);
    await uploadAsset(deps.db, deps.store, input.id, input.assets[0]!.id, syntheticAudio(100), deps.now());
    await expect(publishBook(deps.db, input.id, deps.now())).rejects.toThrow(/ingesting/);
    // Second asset never uploaded: marking ready fails and the book becomes failed.
    await expect(markReady(deps.db, deps.media, input.id, deps.now())).rejects.toThrow(/missing/);
    await expect(publishBook(deps.db, input.id, deps.now())).rejects.toThrow(/failed/);
    expect(await eventsFor(deps, input.id)).toHaveLength(0);

    const integrity = bookInput(unique('integrity'));
    integrity.assets[0]!.bytes = 999;
    await createDraftBook(deps.db, integrity, deps.now());
    await expect(uploadAsset(deps.db, deps.store, integrity.id, integrity.assets[0]!.id, syntheticAudio(100), deps.now())).rejects.toThrow(/does not match/);
    const status = await deps.db.prepare('SELECT status FROM books WHERE id = ?').bind(integrity.id).first<{ status: string }>();
    expect(status?.status).toBe('failed');

    const ready = await seedBook(deps, { publish: false });
    await markFailed(deps.db, ready.input.id, 'operator_cancelled', deps.now());
    await expect(publishBook(deps.db, ready.input.id, deps.now())).rejects.toThrow(/failed/);
    expect(await eventsFor(deps, ready.input.id)).toHaveLength(0);
    expect(await eventsFor(deps, integrity.id)).toHaveLength(0);
  });

  it('creates exactly one event under concurrent publish calls', async () => {
    const deps = makeDeps();
    const { input } = await seedBook(deps, { publish: false });
    const results = await Promise.all(Array.from({ length: 5 }, () => publishBook(deps.db, input.id, deps.now())));
    expect(results.filter((r) => r.transitioned)).toHaveLength(1);
    expect(await eventsFor(deps, input.id)).toHaveLength(1);
  });
});

describe('dispatcher', () => {
  it('refuses to run with the disabled production transport', async () => {
    const deps = makeDeps();
    await expect(dispatchNotifications(deps.db, { kind: 'disabled', send: async () => ({ outcome: 'sent' }) }, await ring(deps), deps.now())).rejects.toThrow(/disabled/);
  });

  it('notifies opted-in active members once per device with a deep-link payload', async () => {
    const deps = makeDeps();
    await clearOutbox(deps);
    const optedIn = await inviteAndSignIn(deps);
    const optedOut = await inviteAndSignIn(deps);
    const deviceA = await register(deps, optedIn);
    await register(deps, optedOut);
    await call(deps, 'PUT', '/v1/me/notification-preferences', { token: optedOut.token, body: { newTitles: false } });
    const { input } = await seedBook(deps, { publish: true, title: 'Fresh Title', author: 'New Author' });
    const push = new FakePush();
    const summary = await dispatchNotifications(deps.db, push, await ring(deps), deps.now());
    const mine = push.sent.filter((m) => m.token === deviceA.token);
    expect(mine).toHaveLength(1);
    // Generic lock-screen text: no title, author or member detail leaves the server in the alert.
    expect(mine[0]).toMatchObject({ title: 'New in Phoenix Books', body: 'A new title was added to the shared library.', data: { v: 1, type: 'new_title', bookId: input.id, iss: 'http://localhost' } });
    expect(JSON.stringify(mine[0])).not.toMatch(/Fresh Title|New Author/);
    expect(push.sent.some((m) => m.token !== deviceA.token && m.data.bookId === input.id && m.token.includes(optedOut.memberId))).toBe(false);
    expect(summary.fannedOut).toBeGreaterThanOrEqual(1);
    // Running again sends nothing new.
    const again = new FakePush();
    await dispatchNotifications(deps.db, again, await ring(deps), deps.now());
    expect(again.sent.filter((m) => m.data.bookId === input.id)).toHaveLength(0);
  });

  it('re-checks preference, membership, publication and device between queueing and sending', async () => {
    const deps = makeDeps();
    await clearOutbox(deps);
    const optOutLater = await inviteAndSignIn(deps);
    const revokedLater = await inviteAndSignIn(deps);
    const unregisteredLater = await inviteAndSignIn(deps);
    const stays = await inviteAndSignIn(deps);
    await register(deps, optOutLater);
    await register(deps, revokedLater);
    const gone = await register(deps, unregisteredLater);
    const kept = await register(deps, stays);
    const { input } = await seedBook(deps);
    // Fan out without sending anything yet (maxDeliveries 0).
    const fan = await dispatchNotifications(deps.db, new FakePush(), await ring(deps), deps.now(), { maxDeliveries: 0 });
    expect(fan.deliveriesCreated).toBeGreaterThanOrEqual(4);
    await call(deps, 'PUT', '/v1/me/notification-preferences', { token: optOutLater.token, body: { newTitles: false } });
    await revokeMember(deps.db, revokedLater.memberId, deps.now());
    expect((await disableFenced(deps, unregisteredLater, gone.inst)).status).toBe(200);
    const push = new FakePush();
    await dispatchNotifications(deps.db, push, await ring(deps), deps.now());
    // Devices registered by other tests' members are legitimately notified too; check ours.
    const sentTokens = push.sent.filter((m) => m.data.bookId === input.id).map((m) => m.token);
    expect(sentTokens.filter((t) => t === kept.token)).toHaveLength(1);
    expect(sentTokens).not.toContain(gone.token);
    const statuses = await deps.db
      .prepare('SELECT d.member_id, d.status, d.last_result FROM notification_deliveries d JOIN notification_events e ON e.id = d.event_id WHERE e.book_id = ?')
      .bind(input.id)
      .all<{ member_id: string; status: string; last_result: string }>();
    const byMember = Object.fromEntries(statuses.results.map((r) => [r.member_id, r.status]));
    expect(byMember[optOutLater.memberId]).toBe('skipped');
    expect(byMember[revokedLater.memberId]).toBe('skipped');
    expect(byMember[unregisteredLater.memberId]).toBe('skipped');
    expect(byMember[stays.memberId]).toBe('sent');
  });

  it('skips everything if the book is unpublished before sending', async () => {
    const deps = makeDeps();
    await clearOutbox(deps);
    const member = await inviteAndSignIn(deps);
    await register(deps, member);
    const { input } = await seedBook(deps);
    await dispatchNotifications(deps.db, new FakePush(), await ring(deps), deps.now(), { maxDeliveries: 0 });
    await unpublishBook(deps.db, input.id, deps.now());
    const push = new FakePush();
    await dispatchNotifications(deps.db, push, await ring(deps), deps.now());
    expect(push.sent.filter((m) => m.data.bookId === input.id)).toHaveLength(0);
  });

  it('removes invalid tokens and retries transient failures with backoff up to a limit', async () => {
    const deps = makeDeps();
    await clearOutbox(deps);
    const invalid = await inviteAndSignIn(deps);
    const flaky = await inviteAndSignIn(deps);
    const dead = await inviteAndSignIn(deps);
    const invalidDevice = await register(deps, invalid);
    const flakyDevice = await register(deps, flaky);
    const deadDevice = await register(deps, dead);
    await seedBook(deps);
    let flakyCalls = 0;
    const push = new FakePush((m) => {
      if (m.token === invalidDevice.token) return { outcome: 'invalid_token' };
      if (m.token === flakyDevice.token) return ++flakyCalls < 3 ? { outcome: 'retry', code: 'rate_limited' } : { outcome: 'sent' };
      if (m.token === deadDevice.token) return { outcome: 'retry', code: 'unavailable' };
      return { outcome: 'sent' };
    });
    await dispatchNotifications(deps.db, push, await ring(deps), deps.now());
    expect((await body<{ items: unknown[] }>(await call(deps, 'GET', '/v1/me/devices', { token: invalid.token }))).items).toHaveLength(0);
    // Not due yet: nothing retried immediately.
    await dispatchNotifications(deps.db, push, await ring(deps), deps.now());
    expect(flakyCalls).toBe(1);
    for (let i = 0; i < MAX_ATTEMPTS + 2; i++) {
      deps.advance(60 * 60_000);
      await dispatchNotifications(deps.db, push, await ring(deps), deps.now());
    }
    expect(push.sent.filter((m) => m.token === flakyDevice.token)).toHaveLength(1);
    const deadRow = await deps.db.prepare('SELECT status, attempts FROM notification_deliveries WHERE member_id = ?').bind(dead.memberId).first<{ status: string; attempts: number }>();
    expect(deadRow).toEqual({ status: 'failed', attempts: MAX_ATTEMPTS });
    const invalidRow = await deps.db.prepare('SELECT status FROM notification_deliveries WHERE member_id = ?').bind(invalid.memberId).first<{ status: string }>();
    expect(invalidRow?.status).toBe('invalid_token');
  });

  it('does not double-send when two dispatchers run concurrently', async () => {
    const deps = makeDeps();
    await clearOutbox(deps);
    const members = await Promise.all([inviteAndSignIn(deps), inviteAndSignIn(deps), inviteAndSignIn(deps)]);
    const devices = [];
    for (const m of members) devices.push(await register(deps, m));
    const { input } = await seedBook(deps);
    const push = new FakePush();
    await Promise.all([dispatchNotifications(deps.db, push, await ring(deps), deps.now()), dispatchNotifications(deps.db, push, await ring(deps), deps.now()), dispatchNotifications(deps.db, push, await ring(deps), deps.now())]);
    const forBook = push.sent.filter((m) => m.data.bookId === input.id).map((m) => m.token);
    // Every device (ours and those from earlier tests) received exactly one message.
    expect(new Set(forBook).size).toBe(forBook.length);
    for (const d of devices) expect(forBook.filter((t) => t === d.token)).toHaveLength(1);
  });

  it('keeps push tokens out of logs and delivery records', async () => {
    const deps = makeDeps();
    await clearOutbox(deps);
    const member = await inviteAndSignIn(deps);
    const device = await register(deps, member);
    await seedBook(deps);
    await dispatchNotifications(deps.db, new FakePush(() => ({ outcome: 'failed', code: 'bad_request' })), await ring(deps), deps.now());
    expect(deps.logs.join('\n')).not.toContain(device.token);
    const rows = await deps.db.prepare('SELECT * FROM notification_deliveries WHERE member_id = ?').bind(member.memberId).all();
    expect(JSON.stringify(rows.results)).not.toContain(device.token);
  });
});
