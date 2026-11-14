import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { revokeMember } from '../src/admin/operator.ts';
import { SESSION_TTL_MS } from '../src/auth/sessions.ts';
import { loadConfig, type Env } from '../src/config.ts';
import { runPushOnce } from '../src/index.ts';
import { CLAIM_LEASE_MS, checkReceipts, dispatchNotifications, MAX_RECEIPT_ATTEMPTS, RECEIPT_FIRST_CHECK_MS, RECEIPT_RETENTION_MS, type PushMessage } from '../src/notifications/dispatcher.ts';
import { EXPO_RECEIPTS_URL, EXPO_SEND_URL, expoPushTransport, type FetchLike, type ReceiptBatch, type ReceiptPort } from '../src/notifications/expoPush.ts';
import { keyringFor } from '../src/notifications/tokenCrypto.ts';
import { body, call, disableDevice, disableFenced, inviteAndSignIn, makeDeps, registerFenced, reserveDevice, seedBook, unique, type Installation, type Session, type TestDeps } from './helpers.ts';

const baseEnv = env as unknown as Env;
const ACCESS_TOKEN = 'expoAccessTokenForTests_0123456789abcdef';
const ISSUER = 'https://books.issuer.test';

function expoToken(): string {
  return `ExponentPushToken[${unique('tok').replace(/[^A-Za-z0-9_-]/g, '')}]`;
}

async function register(deps: TestDeps, session: Session, token = expoToken(), inst?: Installation) {
  const r = await registerFenced(deps, session, { token, inst, platform: 'android' });
  expect(r.response.status).toBe(200);
  const data = await body<{ registrationId: string }>(r.response);
  return { token, inst: r.inst, installationId: r.installationId, registrationId: data.registrationId };
}

async function clearOutbox(deps: TestDeps) {
  await deps.db.batch([
    deps.db.prepare("UPDATE notification_events SET status = 'fanned_out'"),
    deps.db.prepare("UPDATE notification_deliveries SET status = 'skipped' WHERE status = 'pending'"),
    deps.db.prepare("UPDATE notification_deliveries SET receipt_status = 'unknown' WHERE receipt_status = 'pending'"),
  ]);
}

async function deliveryFor(deps: TestDeps, memberId: string, bookId: string) {
  return deps.db
    .prepare(
      `SELECT d.status, d.last_result, d.attempts, d.receipt_status, d.provider_ticket, d.receipt_attempts
       FROM notification_deliveries d JOIN notification_events e ON e.id = d.event_id WHERE d.member_id = ? AND e.book_id = ?`,
    )
    .bind(memberId, bookId)
    .first<{ status: string; last_result: string; attempts: number; receipt_status: string | null; provider_ticket: string | null; receipt_attempts: number }>();
}

function jsonResponse(status: number, payload: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', ...headers } });
}

type Recorded = { url: string; init: RequestInit; body: unknown };

/** Fake Expo HTTP endpoint. Tickets/receipts are decided per push token. */
class FakeExpo {
  calls: Recorded[] = [];
  private n = 0;
  readonly ticketToken = new Map<string, string>();
  ticketFor: (token: string) => unknown = () => null;
  receiptFor: (token: string) => unknown = () => ({ status: 'ok' });
  fetch: FetchLike = async (url, init) => {
    const parsed = JSON.parse(String(init.body));
    this.calls.push({ url, init, body: parsed });
    if (url === EXPO_SEND_URL) {
      const data = (parsed as { to: string }[]).map((m) => {
        const custom = this.ticketFor(m.to);
        if (custom) return custom;
        const id = `tkt-${++this.n}-${Math.random().toString(36).slice(2, 8)}`;
        this.ticketToken.set(id, m.to);
        return { status: 'ok', id };
      });
      return jsonResponse(200, { data });
    }
    if (url === EXPO_RECEIPTS_URL) {
      const data: Record<string, unknown> = {};
      for (const id of (parsed as { ids: string[] }).ids) {
        const token = this.ticketToken.get(id);
        const receipt = token ? this.receiptFor(token) : undefined;
        if (receipt) data[id] = receipt;
      }
      return jsonResponse(200, { data });
    }
    return jsonResponse(404, {});
  };
  sendsTo(token: string): number {
    return this.calls.filter((c) => c.url === EXPO_SEND_URL && (c.body as { to: string }[]).some((m) => m.to === token)).length;
  }
}

function message(token = expoToken()): PushMessage {
  return { provider: 'expo', token, title: 't', body: 'b', data: { v: 1, type: 'new_title', bookId: 'book-1', iss: ISSUER }, idempotencyKey: 'dlv_x' };
}

const expoEnv = (extra: Partial<Env> = {}): Env => ({ ...baseEnv, PUSH_DELIVERY: 'expo', PUBLIC_ORIGIN: ISSUER, EXPO_ACCESS_TOKEN: ACCESS_TOKEN, ...extra });

describe('push configuration (opt-in, fail closed)', () => {
  it('is disabled by default and validates expo opt-in', () => {
    const disabled = loadConfig(baseEnv);
    expect(disabled.ok && disabled.config.pushDelivery).toBe('disabled');
    expect(disabled.ok && disabled.config.push).toBeNull();
    const ok = loadConfig(expoEnv());
    expect(ok.ok && ok.config.push).toEqual({ provider: 'expo', accessToken: ACCESS_TOKEN, issuer: ISSUER });
    // Access token optional outside production; issuer and token key are not.
    expect(loadConfig(expoEnv({ EXPO_ACCESS_TOKEN: undefined })).ok).toBe(true);
    expect(loadConfig(expoEnv({ PUBLIC_ORIGIN: undefined })).ok).toBe(false);
    expect(loadConfig(expoEnv({ PUBLIC_ORIGIN: 'http://lan.example.test' })).ok).toBe(false);
    expect(loadConfig(expoEnv({ PUBLIC_ORIGIN: 'https://books.issuer.test/path' })).ok).toBe(false);
    expect(loadConfig(expoEnv({ PUSH_TOKEN_KEY: undefined, PUSH_TOKEN_KEY_ID: undefined })).ok).toBe(false);
    expect(loadConfig(expoEnv({ EXPO_ACCESS_TOKEN: 'has spaces in it but is long enough' })).ok).toBe(false);
    expect(loadConfig(expoEnv({ EXPO_ACCESS_TOKEN: 'placeholder-placeholder-placeholder' })).ok).toBe(false);
    expect(loadConfig(expoEnv({ EXPO_ACCESS_TOKEN: baseEnv.PUSH_TOKEN_KEY })).ok).toBe(false);
    expect(loadConfig(expoEnv({ PUSH_DELIVERY: 'fcm' })).ok).toBe(false);
    // A provider secret without opting in is a configuration error, not a silent no-op.
    expect(loadConfig({ ...baseEnv, EXPO_ACCESS_TOKEN: ACCESS_TOKEN }).ok).toBe(false);
  });

  it('requires the access token in production', () => {
    const pepper = baseEnv.AUTH_PEPPER;
    const prod = { ...baseEnv, ENVIRONMENT: 'production', EMAIL_TRANSPORT: 'unconfigured', AUTH_PEPPER: pepper, PUBLIC_ORIGIN: 'https://phoenixbooks.example.test', PUSH_DELIVERY: 'expo' };
    expect(loadConfig(prod).ok).toBe(false);
    const withToken = loadConfig({ ...prod, EXPO_ACCESS_TOKEN: ACCESS_TOKEN });
    expect(withToken.ok && withToken.config.push?.issuer).toBe('https://phoenixbooks.example.test');
  });
});

describe('scheduled push run: no network unless explicitly enabled', () => {
  it('makes zero provider calls when disabled or misconfigured', async () => {
    const deps = makeDeps();
    const member = await inviteAndSignIn(deps);
    await register(deps, member);
    await seedBook(deps);
    let calls = 0;
    const spy: FetchLike = async () => {
      calls++;
      return jsonResponse(200, { data: [] });
    };
    const logs: string[] = [];
    expect(await runPushOnce(baseEnv, Date.now(), spy, (e, f) => logs.push(JSON.stringify({ e, ...f })))).toEqual({ ran: false, reason: 'push_disabled' });
    expect(await runPushOnce({ ...baseEnv, PUSH_DELIVERY: 'expo' }, Date.now(), spy, () => undefined)).toEqual({ ran: false, reason: 'config_invalid' });
    expect(await runPushOnce({ ...baseEnv, EXPO_ACCESS_TOKEN: ACCESS_TOKEN }, Date.now(), spy, () => undefined)).toEqual({ ran: false, reason: 'config_invalid' });
    expect(calls).toBe(0);
    // The outbox is untouched: the event is still pending for a later, explicitly enabled run.
    const pending = await deps.db.prepare("SELECT COUNT(*) AS n FROM notification_events WHERE status = 'pending'").first<{ n: number }>();
    expect(pending!.n).toBeGreaterThanOrEqual(1);
    expect(logs.join('\n')).toContain('push_disabled');
  });

  it('when enabled, sends to the fixed Expo host with the access token and keeps secrets out of logs and rows', async () => {
    const deps = makeDeps();
    await clearOutbox(deps);
    const member = await inviteAndSignIn(deps);
    const device = await register(deps, member);
    const { input } = await seedBook(deps);
    const fake = new FakeExpo();
    const logs: string[] = [];
    const result = await runPushOnce(expoEnv(), deps.now(), fake.fetch, (e, f) => logs.push(JSON.stringify({ e, ...f })));
    expect(result.ran).toBe(true);
    const mine = fake.calls.filter((c) => c.url === EXPO_SEND_URL && (c.body as { to: string }[])[0]!.to === device.token);
    expect(mine).toHaveLength(1);
    const sent = mine[0]!;
    expect(sent.init.redirect).toBe('manual');
    const headers = sent.init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(Object.keys(headers).some((h) => /idempot/i.test(h))).toBe(false);
    expect(sent.url).not.toContain(device.token);
    expect((sent.body as unknown[])[0]).toEqual({
      to: device.token,
      title: 'New in Phoenix Books',
      body: 'A new title was added to the shared library.',
      data: { v: 1, type: 'new_title', bookId: input.id, iss: ISSUER },
      sound: 'default',
      priority: 'default',
      channelId: 'new-titles',
      ttl: 604800,
    });
    expect(await deliveryFor(deps, member.memberId, input.id)).toMatchObject({ status: 'sent', last_result: 'accepted', receipt_status: 'pending' });
    expect(logs.join('\n')).not.toContain(device.token);
    expect(logs.join('\n')).not.toContain(ACCESS_TOKEN);
    const rows = await deps.db.prepare('SELECT * FROM notification_deliveries WHERE member_id = ?').bind(member.memberId).all();
    expect(JSON.stringify(rows.results)).not.toContain(device.token);
  });
});

describe('expo transport against hostile or broken provider responses', () => {
  const send = (fetchImpl: FetchLike, timeoutMs = 200) => expoPushTransport({ fetch: fetchImpl, accessToken: null, timeoutMs }).send(message());

  it('maps tickets: ok -> accepted (not delivered), DeviceNotRegistered -> invalid_token, rate -> retry, others -> failed', async () => {
    const ticket = (t: unknown): FetchLike => async () => jsonResponse(200, { data: [t] });
    expect(await send(ticket({ status: 'ok', id: 'abc-123' }))).toEqual({ outcome: 'accepted', ticketId: 'abc-123' });
    expect(await send(ticket({ status: 'error', message: 'x', details: { error: 'DeviceNotRegistered' } }))).toEqual({ outcome: 'invalid_token' });
    expect(await send(ticket({ status: 'error', details: { error: 'MessageRateExceeded' } }))).toEqual({ outcome: 'retry', code: 'rate_exceeded' });
    expect(await send(ticket({ status: 'error', details: { error: 'MessageTooBig' } }))).toEqual({ outcome: 'failed', code: 'ticket_MessageTooBig' });
    expect(await send(ticket({ status: 'error', details: { error: '<script>' } }))).toEqual({ outcome: 'failed', code: 'ticket_error' });
    expect(await send(ticket({ status: 'ok', id: 'bad id with spaces' }))).toEqual({ outcome: 'retry', code: 'provider_malformed' });
    expect(await send(ticket({ status: 'weird' }))).toEqual({ outcome: 'retry', code: 'provider_malformed' });
    expect(await send(async () => jsonResponse(200, { data: [] }))).toEqual({ outcome: 'retry', code: 'provider_malformed' });
    expect(await send(async () => jsonResponse(200, { data: { status: 'ok', id: 'x' } }))).toEqual({ outcome: 'retry', code: 'provider_malformed' });
    expect(await send(async () => new Response('not json', { status: 200 }))).toEqual({ outcome: 'retry', code: 'provider_malformed' });
    expect(await send(async () => new Response(new Uint8Array([0xff, 0xfe, 0xfd]), { status: 200 }))).toEqual({ outcome: 'retry', code: 'provider_body' });
  });

  it('maps request errors: 429/5xx/network retry, 4xx and UNAUTHORIZED do not', async () => {
    expect(await send(async () => jsonResponse(429, { errors: [{ code: 'TOO_MANY_REQUESTS' }] }))).toEqual({ outcome: 'retry', code: 'provider_429' });
    expect(await send(async () => jsonResponse(503, {}))).toEqual({ outcome: 'retry', code: 'provider_5xx' });
    expect(await send(async () => jsonResponse(400, { errors: [{ code: 'PUSH_TOO_MANY_EXPERIENCE_IDS' }] }))).toEqual({ outcome: 'failed', code: 'provider_400' });
    expect(await send(async () => jsonResponse(401, { errors: [{ code: 'UNAUTHORIZED' }] }))).toEqual({ outcome: 'failed', code: 'provider_unauthorized' });
    expect(await send(async () => Promise.reject(new TypeError('network down')))).toEqual({ outcome: 'retry', code: 'provider_network' });
  });

  it('refuses redirects without following them', async () => {
    let seen: RequestInit | undefined;
    const redirect: FetchLike = async (_url, init) => {
      seen = init;
      return new Response(null, { status: 302, headers: { location: 'https://evil.example.test/steal' } });
    };
    expect(await send(redirect)).toEqual({ outcome: 'failed', code: 'provider_redirect' });
    expect(seen?.redirect).toBe('manual');
  });

  it('caps response bytes (declared and streamed)', async () => {
    expect(await send(async () => new Response('{}', { status: 200, headers: { 'content-length': String(10 * 1024 * 1024) } }))).toEqual({ outcome: 'failed', code: 'provider_oversize' });
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(8 * 1024).fill(0x20));
      },
    });
    expect(await send(async () => new Response(endless, { status: 200 }))).toEqual({ outcome: 'failed', code: 'provider_oversize' });
    expect(pulled).toBeLessThan(10);
  });

  it('times out a fetch that ignores the abort signal, and a body that never ends', async () => {
    const started = Date.now();
    expect(await send(() => new Promise<Response>(() => undefined), 50)).toEqual({ outcome: 'retry', code: 'provider_timeout' });
    const stalled = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => undefined) });
    expect(await send(async () => new Response(stalled, { status: 200 }), 50)).toEqual({ outcome: 'retry', code: 'provider_timeout' });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('receipt batches: unknown ids ignored, malformed batch retried, oversize failed', async () => {
    const port = expoPushTransport({ fetch: async () => jsonResponse(200, { data: { a: { status: 'ok' }, b: { status: 'error', details: { error: 'DeviceNotRegistered' } }, c: { status: 'error', details: { error: 'MessageRateExceeded' } }, d: { status: 'error', details: { error: 'InvalidCredentials' } }, intruder: { status: 'ok' } } }), accessToken: null, timeoutMs: 200 });
    const batch = await port.getReceipts(['a', 'b', 'c', 'd', 'e']);
    expect(batch.outcome).toBe('ok');
    const receipts = (batch as Extract<ReceiptBatch, { outcome: 'ok' }>).receipts;
    expect(Object.fromEntries(receipts)).toEqual({ a: { kind: 'ok' }, b: { kind: 'device_not_registered' }, c: { kind: 'rate_limited' }, d: { kind: 'error', code: 'receipt_InvalidCredentials' } });
    expect(await expoPushTransport({ fetch: async () => jsonResponse(200, { data: [] }), accessToken: null }).getReceipts(['a'])).toEqual({ outcome: 'retry', code: 'provider_malformed' });
    expect(await port.getReceipts(Array.from({ length: 301 }, (_, i) => `t${i}`))).toEqual({ outcome: 'failed', code: 'receipt_request_invalid' });
  });
});

describe('session-bound registrations (real D1)', () => {
  it('sign-out, sign-out everywhere, member revocation and session expiry stop sends, including queued ones', async () => {
    const deps = makeDeps();
    await clearOutbox(deps);
    const signsOut = await inviteAndSignIn(deps);
    const signsOutAll = await inviteAndSignIn(deps);
    const queuedThenOut = await inviteAndSignIn(deps);
    const revoked = await inviteAndSignIn(deps);
    const stays = await inviteAndSignIn(deps);
    const devices = {
      signsOut: await register(deps, signsOut),
      signsOutAll: await register(deps, signsOutAll),
      queuedThenOut: await register(deps, queuedThenOut),
      revoked: await register(deps, revoked),
      stays: await register(deps, stays),
    };
    expect((await call(deps, 'POST', '/v1/auth/sign-out', { token: signsOut.token, body: {} })).status).toBe(200);
    expect((await call(deps, 'POST', '/v1/auth/sign-out-all', { token: signsOutAll.token, body: {} })).status).toBe(200);
    const { input } = await seedBook(deps);
    const keyring = await keyringFor(deps.config);
    const fake = new FakeExpo();
    const transport = expoPushTransport({ fetch: fake.fetch, accessToken: null });
    await dispatchNotifications(deps.db, transport, keyring, deps.now(), { issuer: ISSUER, maxDeliveries: 0 });
    // Signed-out sessions never got a delivery row at all.
    expect(await deliveryFor(deps, signsOut.memberId, input.id)).toBeNull();
    expect(await deliveryFor(deps, signsOutAll.memberId, input.id)).toBeNull();
    // Queued, then the session ends / member is revoked before the send.
    await call(deps, 'POST', '/v1/auth/sign-out', { token: queuedThenOut.token, body: {} });
    await revokeMember(deps.db, revoked.memberId, deps.now());
    await dispatchNotifications(deps.db, transport, keyring, deps.now(), { issuer: ISSUER });
    for (const d of [devices.signsOut, devices.signsOutAll, devices.queuedThenOut, devices.revoked]) expect(fake.sendsTo(d.token)).toBe(0);
    expect(fake.sendsTo(devices.stays.token)).toBe(1);
    expect((await deliveryFor(deps, queuedThenOut.memberId, input.id))?.status).toBe('skipped');
    expect((await deliveryFor(deps, revoked.memberId, input.id))?.status).toBe('skipped');

    // Expiry: a later title is not sent to a session that has expired.
    await clearOutbox(deps);
    const later = await seedBook(deps);
    deps.advance(SESSION_TTL_MS + 1);
    const fake2 = new FakeExpo();
    await dispatchNotifications(deps.db, expoPushTransport({ fetch: fake2.fetch, accessToken: null }), keyring, deps.now(), { issuer: ISSUER });
    expect(fake2.sendsTo(devices.stays.token)).toBe(0);
    expect(await deliveryFor(deps, stays.memberId, later.input.id)).toBeNull();
  });

  it('re-registering on the same installation replaces the registration; a stale disable cannot remove it', async () => {
    const deps = makeDeps();
    await clearOutbox(deps);
    const first = await inviteAndSignIn(deps);
    const device = await register(deps, first);
    const staleFence = await reserveDevice(deps, first, device.inst);
    // Same installation and token, newer registration (e.g. token refresh on next launch).
    const newer = await register(deps, first, device.token, device.inst);
    expect(newer.registrationId).not.toBe(device.registrationId);
    expect((await disableDevice(deps, first, device.inst, staleFence)).status).toBe(409);
    expect((await body<{ items: unknown[] }>(await call(deps, 'GET', '/v1/me/devices', { token: first.token }))).items).toHaveLength(1);
    const current = await disableFenced(deps, first, device.inst);
    expect(await body(current)).toMatchObject({ installationId: device.installationId, registered: false });
    expect((await body<{ items: unknown[] }>(await call(deps, 'GET', '/v1/me/devices', { token: first.token }))).items).toHaveLength(0);
  });

  it('a registration from a forgotten-but-valid session stays eligible until another member takes the token', async () => {
    const deps = makeDeps();
    await clearOutbox(deps);
    const previous = await inviteAndSignIn(deps);
    const next = await inviteAndSignIn(deps);
    const device = await register(deps, previous);
    // "Forget on this device" never contacts the server: previous's session is still valid.
    await register(deps, next, device.token, device.inst);
    const { input } = await seedBook(deps);
    const fake = new FakeExpo();
    await dispatchNotifications(deps.db, expoPushTransport({ fetch: fake.fetch, accessToken: null }), await keyringFor(deps.config), deps.now(), { issuer: ISSUER });
    expect(fake.sendsTo(device.token)).toBe(1);
    expect(await deliveryFor(deps, previous.memberId, input.id)).toBeNull();
    expect((await deliveryFor(deps, next.memberId, input.id))?.status).toBe('sent');
  });
});

describe('receipts (real D1)', () => {
  async function acceptedFor(deps: TestDeps, fake: FakeExpo) {
    const member = await inviteAndSignIn(deps);
    const device = await register(deps, member);
    return { member, device };
  }

  it('records acceptance first, then receipt ok / not ready / retention expiry / provider errors', async () => {
    const deps = makeDeps();
    await clearOutbox(deps);
    const fake = new FakeExpo();
    const okOne = await acceptedFor(deps, fake);
    const slow = await acceptedFor(deps, fake);
    const neverOne = await acceptedFor(deps, fake);
    const badCreds = await acceptedFor(deps, fake);
    const { input } = await seedBook(deps);
    const transport = expoPushTransport({ fetch: fake.fetch, accessToken: null });
    const t0 = deps.now();
    await dispatchNotifications(deps.db, transport, await keyringFor(deps.config), t0, { issuer: ISSUER });
    for (const who of [okOne, slow, neverOne, badCreds]) expect(await deliveryFor(deps, who.member.memberId, input.id)).toMatchObject({ status: 'sent', last_result: 'accepted', receipt_status: 'pending' });

    // Too early: nothing is asked.
    const before = fake.calls.length;
    expect((await checkReceipts(deps.db, transport, t0 + 60_000)).checked).toBe(0);
    expect(fake.calls.length).toBe(before);

    let slowReady = false;
    fake.receiptFor = (token) => {
      if (token === okOne.device.token) return { status: 'ok' };
      if (token === slow.device.token) return slowReady ? { status: 'ok' } : undefined;
      if (token === badCreds.device.token) return { status: 'error', message: 'secret provider text', details: { error: 'InvalidCredentials' } };
      if (token === neverOne.device.token) return undefined;
      return { status: 'ok' };
    };
    const first = await checkReceipts(deps.db, transport, t0 + RECEIPT_FIRST_CHECK_MS);
    expect(first.checked).toBeGreaterThanOrEqual(4);
    expect(await deliveryFor(deps, okOne.member.memberId, input.id)).toMatchObject({ status: 'sent', receipt_status: 'ok', last_result: 'receipt_ok' });
    expect(await deliveryFor(deps, badCreds.member.memberId, input.id)).toMatchObject({ receipt_status: 'error', last_result: 'receipt_InvalidCredentials' });
    expect(await deliveryFor(deps, slow.member.memberId, input.id)).toMatchObject({ receipt_status: 'pending', last_result: 'receipt_not_ready' });
    slowReady = true;
    await checkReceipts(deps.db, transport, t0 + 3 * RECEIPT_FIRST_CHECK_MS);
    expect(await deliveryFor(deps, slow.member.memberId, input.id)).toMatchObject({ receipt_status: 'ok' });
    // Never answered: after retention the outcome is recorded as unknown, not as delivered.
    await checkReceipts(deps.db, transport, t0 + RECEIPT_RETENTION_MS + 1);
    expect(await deliveryFor(deps, neverOne.member.memberId, input.id)).toMatchObject({ status: 'sent', receipt_status: 'unknown', last_result: 'receipt_unavailable' });
    const rows = await deps.db.prepare('SELECT last_result FROM notification_deliveries').all<{ last_result: string }>();
    expect(JSON.stringify(rows.results)).not.toContain('secret provider text');
  });

  it('DeviceNotRegistered receipt removes the device, unless it re-registered a new token meanwhile', async () => {
    const deps = makeDeps();
    await clearOutbox(deps);
    const fake = new FakeExpo();
    const gone = await acceptedFor(deps, fake);
    const renewed = await acceptedFor(deps, fake);
    const { input } = await seedBook(deps);
    const transport = expoPushTransport({ fetch: fake.fetch, accessToken: null });
    const t0 = deps.now();
    await dispatchNotifications(deps.db, transport, await keyringFor(deps.config), t0, { issuer: ISSUER });
    // renewed's app registered a fresh token before the receipt came back.
    await register(deps, renewed.member, expoToken(), renewed.device.inst);
    fake.receiptFor = (token) => (token === gone.device.token || token === renewed.device.token ? { status: 'error', details: { error: 'DeviceNotRegistered' } } : { status: 'ok' });
    await checkReceipts(deps.db, transport, t0 + RECEIPT_FIRST_CHECK_MS);
    expect(await deliveryFor(deps, gone.member.memberId, input.id)).toMatchObject({ receipt_status: 'error', last_result: 'receipt_device_not_registered' });
    expect((await body<{ items: unknown[] }>(await call(deps, 'GET', '/v1/me/devices', { token: gone.member.token }))).items).toHaveLength(0);
    expect((await body<{ items: unknown[] }>(await call(deps, 'GET', '/v1/me/devices', { token: renewed.member.token }))).items).toHaveLength(1);
  });

  it('a MessageRateExceeded receipt requeues the delivery, which is re-checked and sent again', async () => {
    const deps = makeDeps();
    await clearOutbox(deps);
    const fake = new FakeExpo();
    const who = await acceptedFor(deps, fake);
    const optsOut = await acceptedFor(deps, fake);
    const { input } = await seedBook(deps);
    const transport = expoPushTransport({ fetch: fake.fetch, accessToken: null });
    const keyring = await keyringFor(deps.config);
    const t0 = deps.now();
    await dispatchNotifications(deps.db, transport, keyring, t0, { issuer: ISSUER });
    fake.receiptFor = (token) => (token === who.device.token || token === optsOut.device.token ? { status: 'error', details: { error: 'MessageRateExceeded' } } : { status: 'ok' });
    const summary = await checkReceipts(deps.db, transport, t0 + RECEIPT_FIRST_CHECK_MS);
    expect(summary.requeued).toBeGreaterThanOrEqual(2);
    expect(await deliveryFor(deps, who.member.memberId, input.id)).toMatchObject({ status: 'pending', receipt_status: null, provider_ticket: null });
    // Preference changed while it was queued for the resend: the re-check suppresses it.
    await call(deps, 'PUT', '/v1/me/notification-preferences', { token: optsOut.member.token, body: { newTitles: false } });
    await dispatchNotifications(deps.db, transport, keyring, t0 + RECEIPT_FIRST_CHECK_MS + 10 * 60_000, { issuer: ISSUER });
    expect(fake.sendsTo(who.device.token)).toBe(2);
    expect(fake.sendsTo(optsOut.device.token)).toBe(1);
    expect((await deliveryFor(deps, optsOut.member.memberId, input.id))?.status).toBe('skipped');
  });

  it('a stalled receipt checker cannot overwrite the newer checker’s outcome; batch failures back off, then give up as unknown', async () => {
    const deps = makeDeps();
    await clearOutbox(deps);
    const fake = new FakeExpo();
    const who = await acceptedFor(deps, fake);
    const { input } = await seedBook(deps);
    const transport = expoPushTransport({ fetch: fake.fetch, accessToken: null });
    const t0 = deps.now();
    await dispatchNotifications(deps.db, transport, await keyringFor(deps.config), t0, { issuer: ISSUER });

    let release!: (b: ReceiptBatch) => void;
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const stalling: ReceiptPort = {
      kind: 'test-stall',
      getReceipts: (ids) => {
        started();
        return new Promise((resolve) => (release = () => resolve({ outcome: 'ok', receipts: new Map(ids.map((id) => [id, { kind: 'device_not_registered' } as const])) })));
      },
    };
    const runA = checkReceipts(deps.db, stalling, t0 + RECEIPT_FIRST_CHECK_MS);
    await startedP;
    fake.receiptFor = () => ({ status: 'ok' });
    await checkReceipts(deps.db, transport, t0 + RECEIPT_FIRST_CHECK_MS + CLAIM_LEASE_MS + 1);
    expect(await deliveryFor(deps, who.member.memberId, input.id)).toMatchObject({ receipt_status: 'ok' });
    release({ outcome: 'ok', receipts: new Map() });
    const a = await runA;
    expect(a.staleResults).toBeGreaterThanOrEqual(1);
    expect(await deliveryFor(deps, who.member.memberId, input.id)).toMatchObject({ receipt_status: 'ok' });
    expect((await body<{ items: unknown[] }>(await call(deps, 'GET', '/v1/me/devices', { token: who.member.token }))).items).toHaveLength(1);

    // A provider that keeps failing: retried with backoff, bounded, then recorded as unknown.
    await clearOutbox(deps);
    const flaky = await acceptedFor(deps, fake);
    const second = await seedBook(deps);
    const t1 = t0 + 2 * RECEIPT_FIRST_CHECK_MS + CLAIM_LEASE_MS;
    await dispatchNotifications(deps.db, transport, await keyringFor(deps.config), t1, { issuer: ISSUER });
    const failing: ReceiptPort = { kind: 'test-fail', getReceipts: async () => ({ outcome: 'retry', code: 'provider_5xx' }) };
    let t = t1 + RECEIPT_FIRST_CHECK_MS;
    for (let i = 0; i < MAX_RECEIPT_ATTEMPTS + 2; i++) {
      await checkReceipts(deps.db, failing, t);
      t += 2 * 60 * 60_000;
    }
    expect(await deliveryFor(deps, flaky.member.memberId, second.input.id)).toMatchObject({ status: 'sent', receipt_status: 'unknown', last_result: 'provider_5xx' });
  });
});
