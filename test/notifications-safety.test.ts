import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { loadConfig, type Env } from '../src/config.ts';
import { CLAIM_LEASE_MS, dispatchNotifications, type PushMessage, type PushResult, type PushTransport } from '../src/notifications/dispatcher.ts';
import { keyringFor, openToken, sealToken } from '../src/notifications/tokenCrypto.ts';
import { body, call, inviteAndSignIn, makeDeps, registerFenced, seedBook, unique, type Installation, type Session, type TestDeps } from './helpers.ts';

const testEnv = env as unknown as Env;

function freshKey(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function expoToken(): string {
  return `ExponentPushToken[${unique('tok').replace(/[^A-Za-z0-9_-]/g, '')}]`;
}

async function register(deps: TestDeps, session: Session, token = expoToken(), inst?: Installation) {
  const r = await registerFenced(deps, session, { token, inst });
  return { response: r.response, token, inst: r.inst, installationId: r.installationId };
}

async function clearOutbox(deps: TestDeps) {
  await deps.db.batch([deps.db.prepare("UPDATE notification_events SET status = 'fanned_out'"), deps.db.prepare("UPDATE notification_deliveries SET status = 'skipped' WHERE status = 'pending'")]);
}

async function deliveryFor(deps: TestDeps, memberId: string, bookId: string) {
  return deps.db
    .prepare('SELECT d.status, d.last_result, d.attempts FROM notification_deliveries d JOIN notification_events e ON e.id = d.event_id WHERE d.member_id = ? AND e.book_id = ?')
    .bind(memberId, bookId)
    .first<{ status: string; last_result: string; attempts: number }>();
}

/** Sends immediately, except to `stallToken`, whose result the test releases later. */
class StallingPush implements PushTransport {
  readonly kind = 'test-fake';
  calls: string[] = [];
  started: Promise<void>;
  private markStarted!: () => void;
  private release!: (r: PushResult) => void;
  private readonly stallToken: string;
  constructor(stallToken: string) {
    this.stallToken = stallToken;
    this.started = new Promise((resolve) => (this.markStarted = resolve));
  }
  send(message: PushMessage): Promise<PushResult> {
    this.calls.push(message.token);
    if (message.token !== this.stallToken) return Promise.resolve({ outcome: 'sent' });
    this.markStarted();
    return new Promise((resolve) => (this.release = resolve));
  }
  finish(result: PushResult) {
    this.release(result);
  }
}

class RecordingPush implements PushTransport {
  readonly kind = 'test-fake';
  calls: PushMessage[] = [];
  async send(message: PushMessage): Promise<PushResult> {
    this.calls.push(message);
    return { outcome: 'sent' };
  }
}

describe('fenced delivery claims (real D1)', () => {
  it('A stalls, B reclaims and sends, A’s late retry is discarded, C sends nothing', async () => {
    const deps = makeDeps();
    await clearOutbox(deps);
    const member = await inviteAndSignIn(deps);
    const device = await register(deps, member);
    const { input } = await seedBook(deps);
    const keyring = await keyringFor(deps.config);
    const t0 = deps.now();

    const a = new StallingPush(device.token);
    const runA = dispatchNotifications(deps.db, a, keyring, t0);
    await a.started; // A has claimed and is inside the provider call

    const b = new RecordingPush();
    const summaryB = await dispatchNotifications(deps.db, b, keyring, t0 + CLAIM_LEASE_MS + 1);
    expect(b.calls.filter((m) => m.token === device.token)).toHaveLength(1);
    expect(summaryB.sent).toBeGreaterThanOrEqual(1);
    expect((await deliveryFor(deps, member.memberId, input.id))?.status).toBe('sent');

    a.finish({ outcome: 'retry', code: 'provider_unavailable' });
    const summaryA = await runA;
    expect(summaryA.staleResults).toBe(1);
    expect(summaryA.retried).toBe(0);
    expect(await deliveryFor(deps, member.memberId, input.id)).toMatchObject({ status: 'sent', last_result: 'sent', attempts: 2 });

    const c = new RecordingPush();
    await dispatchNotifications(deps.db, c, keyring, t0 + 24 * 60 * 60_000);
    expect(c.calls.filter((m) => m.token === device.token)).toHaveLength(0);
    // Exactly two provider calls for this event/device: A (stalled) and B.
    expect(a.calls.filter((t) => t === device.token).length + b.calls.filter((m) => m.token === device.token).length + c.calls.length).toBe(2);
    // Both calls carried the same idempotency key for provider-side de-duplication.
    expect(b.calls.find((m) => m.token === device.token)!.idempotencyKey).toMatch(/^dlv_/);
  });

  it('a late invalid_token result cannot delete a token re-registered meanwhile', async () => {
    const deps = makeDeps();
    await clearOutbox(deps);
    const member = await inviteAndSignIn(deps);
    const old = await register(deps, member);
    const { input } = await seedBook(deps);
    const keyring = await keyringFor(deps.config);
    const a = new StallingPush(old.token);
    const runA = dispatchNotifications(deps.db, a, keyring, deps.now());
    await a.started;
    // Same installation re-registers with a new provider token while A is in flight.
    const renewed = await register(deps, member, expoToken(), old.inst);
    expect(renewed.response.status).toBe(200);
    a.finish({ outcome: 'invalid_token' });
    await runA;
    expect((await deliveryFor(deps, member.memberId, input.id))?.status).toBe('invalid_token');
    const devices = await body<{ items: { installationId: string }[] }>(await call(deps, 'GET', '/v1/me/devices', { token: member.token }));
    expect(devices.items.map((d) => d.installationId)).toEqual([old.installationId]);
    // The surviving registration holds the NEW token.
    const row = await deps.db.prepare('SELECT token_ciphertext FROM push_devices WHERE member_id = ?').bind(member.memberId).first<{ token_ciphertext: string }>();
    expect(await openToken(keyring, row!.token_ciphertext, member.memberId, old.installationId)).toBe(renewed.token);
  });

  it('bounds provider call duration and schedules a retry on timeout', async () => {
    const deps = makeDeps();
    await clearOutbox(deps);
    const member = await inviteAndSignIn(deps);
    const device = await register(deps, member);
    const { input } = await seedBook(deps);
    const hang: PushTransport = { kind: 'test-fake', send: (m) => (m.token === device.token ? new Promise(() => undefined) : Promise.resolve({ outcome: 'sent' })) };
    const summary = await dispatchNotifications(deps.db, hang, await keyringFor(deps.config), deps.now(), { transportTimeoutMs: 25 });
    expect(summary.retried).toBeGreaterThanOrEqual(1);
    expect(await deliveryFor(deps, member.memberId, input.id)).toMatchObject({ status: 'pending', last_result: 'transport_timeout', attempts: 1 });
    await expect(dispatchNotifications(deps.db, hang, await keyringFor(deps.config), deps.now(), { transportTimeoutMs: CLAIM_LEASE_MS })).rejects.toThrow(/lease/);
  });
});

describe('push tokens encrypted at rest', () => {
  it('atomically transfers a token to its new owner across current/previous-key rotation', async () => {
    const old = makeDeps();
    await clearOutbox(old);
    const a = await inviteAndSignIn(old);
    const device = await register(old, a);
    const rotated = makeDeps({ PUSH_TOKEN_KEY: freshKey(), PUSH_TOKEN_KEY_ID: 'test-rotated', PUSH_TOKEN_KEY_PREVIOUS: testEnv.PUSH_TOKEN_KEY!, PUSH_TOKEN_KEY_PREVIOUS_ID: 'test-1' });
    const b = await inviteAndSignIn(rotated);
    const moved = await register(rotated, b, device.token, device.inst);
    expect(moved.response.status).toBe(200);
    expect(await old.db.prepare('SELECT 1 FROM push_devices WHERE member_id = ?').bind(a.memberId).first()).toBeNull();
    const row = await rotated.db.prepare('SELECT token_ciphertext, key_id FROM push_devices WHERE member_id = ?').bind(b.memberId).first<{ token_ciphertext: string; key_id: string }>();
    expect(row?.key_id).toBe('test-rotated');
    const ring = await keyringFor(rotated.config);
    expect(await openToken(ring, row!.token_ciphertext, b.memberId, device.installationId)).toBe(device.token);
    const { input } = await seedBook(rotated);
    const push = new RecordingPush();
    await dispatchNotifications(rotated.db, push, ring, rotated.now());
    expect(push.calls.filter((m) => m.token === device.token && m.data.bookId === input.id)).toHaveLength(1);
    expect(await deliveryFor(rotated, a.memberId, input.id)).toBeNull();
    // A failed replacement must roll back removal of B's existing registration.
    await rotated.db.exec("CREATE TRIGGER fail_rotated_registration BEFORE INSERT ON push_devices BEGIN SELECT RAISE(ABORT, 'test registration failure'); END");
    try {
      expect((await register(rotated, a, device.token)).response.status).toBe(500);
      expect(await rotated.db.prepare('SELECT key_id FROM push_devices WHERE member_id = ?').bind(b.memberId).first()).toMatchObject({ key_id: 'test-rotated' });
    } finally {
      await rotated.db.exec('DROP TRIGGER fail_rotated_registration');
    }
  });

  it('stores only versioned AES-GCM ciphertext and a keyed fingerprint, never the token', async () => {
    const deps = makeDeps();
    const member = await inviteAndSignIn(deps);
    const device = await register(deps, member);
    expect(device.response.status).toBe(200);
    const first = await deps.db.prepare('SELECT * FROM push_devices WHERE member_id = ?').bind(member.memberId).first<Record<string, string>>();
    expect(first!.token_ciphertext).toMatch(/^v1\.test-1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
    expect(first!.key_id).toBe('test-1');
    const inner = device.token.slice('ExponentPushToken['.length, -1);
    expect(JSON.stringify(first)).not.toContain(inner);
    expect(Object.keys(first!)).not.toContain('token');
    // Re-registering the same token: fresh nonce/ciphertext, same fingerprint.
    await register(deps, member, device.token, device.inst);
    const second = await deps.db.prepare('SELECT * FROM push_devices WHERE member_id = ?').bind(member.memberId).first<Record<string, string>>();
    expect(second!.token_ciphertext).not.toBe(first!.token_ciphertext);
    expect(second!.token_fingerprint).toBe(first!.token_fingerprint);
    expect(await openToken(await keyringFor(deps.config), second!.token_ciphertext!, member.memberId, device.installationId)).toBe(device.token);
  });

  it('round-trips and rejects tampering, row swaps and unknown keys', async () => {
    const deps = makeDeps();
    const keyring = await keyringFor(deps.config);
    const sealed = await sealToken(keyring, 'ExponentPushToken[abcdefghijk]', 'mem_a', 'inst_a');
    expect(await openToken(keyring, sealed.ciphertext, 'mem_a', 'inst_a')).toBe('ExponentPushToken[abcdefghijk]');
    const parts = sealed.ciphertext.split('.');
    const body = parts[3]!;
    const flipped = `${parts.slice(0, 3).join('.')}.${(body[0] === 'A' ? 'B' : 'A') + body.slice(1)}`;
    await expect(openToken(keyring, flipped, 'mem_a', 'inst_a')).rejects.toMatchObject({ reason: 'authentication_failed' });
    await expect(openToken(keyring, sealed.ciphertext, 'mem_b', 'inst_a')).rejects.toMatchObject({ reason: 'authentication_failed' });
    await expect(openToken(keyring, sealed.ciphertext.replace('v1.test-1.', 'v1.gone-9.'), 'mem_a', 'inst_a')).rejects.toMatchObject({ reason: 'unknown_key' });
    await expect(openToken(keyring, 'plaintext-token', 'mem_a', 'inst_a')).rejects.toMatchObject({ reason: 'malformed' });
  });

  it('fails a tampered registration safely, removes it, and recovers after re-registration', async () => {
    const deps = makeDeps();
    await clearOutbox(deps);
    const member = await inviteAndSignIn(deps);
    const device = await register(deps, member);
    const row = await deps.db.prepare('SELECT token_ciphertext FROM push_devices WHERE member_id = ?').bind(member.memberId).first<{ token_ciphertext: string }>();
    const tampered = row!.token_ciphertext.slice(0, -2) + (row!.token_ciphertext.endsWith('AA') ? 'BB' : 'AA');
    await deps.db.prepare('UPDATE push_devices SET token_ciphertext = ? WHERE member_id = ?').bind(tampered, member.memberId).run();
    const book1 = await seedBook(deps);
    const push = new RecordingPush();
    await dispatchNotifications(deps.db, push, await keyringFor(deps.config), deps.now());
    expect(await deliveryFor(deps, member.memberId, book1.input.id)).toMatchObject({ status: 'failed', last_result: 'token_authentication_failed' });
    expect(await deps.db.prepare('SELECT 1 FROM push_devices WHERE member_id = ?').bind(member.memberId).first()).toBeNull();
    expect(deps.logs.join('\n')).not.toContain(device.token);
    // Recovery: the app re-registers on next launch; the next title reaches it.
    await register(deps, member, device.token, device.inst);
    const book2 = await seedBook(deps);
    const again = new RecordingPush();
    await dispatchNotifications(deps.db, again, await keyringFor(deps.config), deps.now());
    expect(again.calls.filter((m) => m.token === device.token && m.data.bookId === book2.input.id)).toHaveLength(1);
  });

  it('cannot decrypt with a wrong key, and decrypts during rotation with the previous key configured', async () => {
    const deps = makeDeps();
    await clearOutbox(deps);
    const member = await inviteAndSignIn(deps);
    const device = await register(deps, member);
    await seedBook(deps);
    const wrong = makeDeps({ PUSH_TOKEN_KEY: freshKey(), PUSH_TOKEN_KEY_ID: 'test-2' });
    const rotated = makeDeps({ PUSH_TOKEN_KEY: freshKey(), PUSH_TOKEN_KEY_ID: 'test-3', PUSH_TOKEN_KEY_PREVIOUS: testEnv.PUSH_TOKEN_KEY!, PUSH_TOKEN_KEY_PREVIOUS_ID: 'test-1' });
    const row = await deps.db.prepare('SELECT token_ciphertext FROM push_devices WHERE member_id = ?').bind(member.memberId).first<{ token_ciphertext: string }>();
    await expect(openToken(await keyringFor(wrong.config), row!.token_ciphertext, member.memberId, device.installationId)).rejects.toMatchObject({ reason: 'unknown_key' });
    expect(await openToken(await keyringFor(rotated.config), row!.token_ciphertext, member.memberId, device.installationId)).toBe(device.token);
    const push = new RecordingPush();
    await dispatchNotifications(deps.db, push, await keyringFor(rotated.config), deps.now());
    expect(push.calls.filter((m) => m.token === device.token)).toHaveLength(1);
  });

  it('fails closed without a key: no registration stored, no keyring for dispatch', async () => {
    const deps = makeDeps({ PUSH_TOKEN_KEY: undefined, PUSH_TOKEN_KEY_ID: undefined });
    expect(deps.config.pushTokenKeys).toBeNull();
    const member = await inviteAndSignIn(deps);
    const { response } = await register(deps, member);
    expect(response.status).toBe(503);
    expect(await body(response)).toEqual({ error: 'push_unavailable' });
    expect(await deps.db.prepare('SELECT 1 FROM push_devices WHERE member_id = ?').bind(member.memberId).first()).toBeNull();
    await expect(keyringFor(deps.config)).rejects.toMatchObject({ reason: 'not_configured' });
    // Everything else keeps working.
    expect((await call(deps, 'GET', '/v1/me', { token: member.token })).status).toBe(200);
  });

  it('rejects malformed, placeholder, pepper-reusing and id-less keys as configuration errors', () => {
    const base = { ...testEnv };
    expect(loadConfig({ ...base, PUSH_TOKEN_KEY: 'short' }).ok).toBe(false);
    expect(loadConfig({ ...base, PUSH_TOKEN_KEY: 'A'.repeat(43) }).ok).toBe(false);
    expect(loadConfig({ ...base, PUSH_TOKEN_KEY: base.AUTH_PEPPER }).ok).toBe(false);
    expect(loadConfig({ ...base, PUSH_TOKEN_KEY_ID: undefined }).ok).toBe(false);
    expect(loadConfig({ ...base, PUSH_TOKEN_KEY_ID: 'Bad Id!' }).ok).toBe(false);
    expect(loadConfig({ ...base, PUSH_TOKEN_KEY_PREVIOUS: base.PUSH_TOKEN_KEY, PUSH_TOKEN_KEY_PREVIOUS_ID: 'test-0' }).ok).toBe(false);
    expect(loadConfig({ ...base, PUSH_TOKEN_KEY: '<generated by npm run setup:local; separate from AUTH_PEPPER>' }).ok).toBe(false);
  });
});
