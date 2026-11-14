/**
 * Durable server-side ordering of push-device mutations (real local D1).
 *
 * Every device mutation is two-phase: a reservation (which atomically takes the next value of a
 * global sequence as this installation's fence and so cancels every earlier reservation), then a
 * register or disable that commits only while that exact reservation is still the installation's
 * newest, unconsumed and unexpired, from the same session. A held/late request from an older
 * operation therefore cannot commit after a newer one, across retries, restarts and member changes.
 * The installation id is public; it is only usable with the device-held proof it commits to.
 */
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/config.ts';
import { revokeSession } from '../src/auth/sessions.ts';
import { keyringFor, writerKeyMarkers } from '../src/notifications/tokenCrypto.ts';
import { dispatchNotifications, pruneFenceMetadata, type PushMessage, type PushResult, type PushTransport } from '../src/notifications/dispatcher.ts';
import {
  body, call, disableDevice, disableFenced, expoPushToken, holdFirstBatch, inviteAndSignIn, makeDeps, newInstallation, putDevice, registerFenced,
  requestCode, reserveDevice, seedBook, verify, type Installation, type Session, type TestDeps,
} from './helpers.ts';

class FakePush implements PushTransport {
  readonly kind = 'test-fake';
  sent: PushMessage[] = [];
  async send(message: PushMessage): Promise<PushResult> {
    this.sent.push(message);
    return { outcome: 'sent' };
  }
}

async function rows(deps: TestDeps, inst: Installation) {
  return (await deps.db.prepare('SELECT member_id, session_id, registration_id, token_fingerprint, fence FROM push_devices WHERE installation_id = ? ORDER BY member_id')
    .bind(inst.installationId).all<{ member_id: string; session_id: string; registration_id: string; token_fingerprint: string; fence: number | null }>()).results;
}

async function list(deps: TestDeps, s: Session) {
  return (await body<{ items: { installationId: string }[] }>(await call(deps, 'GET', '/v1/me/devices', { token: s.token }))).items;
}

async function secondSession(deps: TestDeps, s: Session): Promise<Session> {
  const { code } = await requestCode(deps, s.email);
  const r = await verify(deps, s.email, code!);
  return { ...s, token: (await body<{ sessionToken: string }>(r)).sessionToken };
}

async function clearOutbox(deps: TestDeps) {
  await deps.db.batch([deps.db.prepare("UPDATE notification_events SET status = 'fanned_out'"), deps.db.prepare("UPDATE notification_deliveries SET status = 'skipped' WHERE status = 'pending'")]);
}

function rotateFrom(old: TestDeps, id: string): TestDeps {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return makeDeps({ PUSH_TOKEN_KEY: btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
    PUSH_TOKEN_KEY_ID: id, PUSH_TOKEN_KEY_PREVIOUS: btoa(String.fromCharCode(...old.config.pushTokenKeys!.current.raw)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
    PUSH_TOKEN_KEY_PREVIOUS_ID: old.config.pushTokenKeys!.current.id });
}

describe('fenced push-device mutations: delayed operations (real D1)', () => {
  it('a superseded new-key mutation cannot retire the active writer', async () => {
    const old = makeDeps();
    const a = await inviteAndSignIn(old);
    const inst = await newInstallation();
    expect((await registerFenced(old, a, { inst })).response.status).toBe(200);
    const next = rotateFrom(old, 'superseded-upgrade');
    const stale = await reserveDevice(next, a, inst);
    const live = await reserveDevice(old, a, inst);
    expect((await putDevice(next, a, inst, stale, expoPushToken())).status).toBe(409);
    expect((await putDevice(old, a, inst, live, expoPushToken())).status).toBe(200);
  });

  it('a retired writer cannot return by presenting the newer key as previous, even after another rotation', async () => {
    const old = makeDeps();
    const a = await inviteAndSignIn(old);
    const inst = await newInstallation();
    expect((await registerFenced(old, a, { inst })).response.status).toBe(200);
    const next = rotateFrom(old, 'second');
    expect((await registerFenced(next, a, { inst })).response.status).toBe(200);
    const rollback = makeDeps({ PUSH_TOKEN_KEY_PREVIOUS: btoa(String.fromCharCode(...next.config.pushTokenKeys!.current.raw)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''), PUSH_TOKEN_KEY_PREVIOUS_ID: 'second' });
    expect((await registerFenced(rollback, a, { inst })).response.status).toBe(409);
    const third = rotateFrom(next, 'third');
    expect((await registerFenced(third, a, { inst })).response.status).toBe(200);
    expect((await registerFenced(next, a, { inst })).response.status).toBe(409);
    const current = (await writerKeyMarkers(await keyringFor(third.config)))[0];
    expect(await old.db.prepare('SELECT active_key FROM push_token_writer WHERE id = 1').first()).toEqual({ active_key: current });
  });

  it('an unrelated key, including one reusing the same key id, cannot take over the writer', async () => {
    const deps = makeDeps();
    const a = await inviteAndSignIn(deps);
    const inst = await newInstallation();
    expect((await registerFenced(deps, a, { inst })).response.status).toBe(200);
    const different = rotateFrom(deps, 'unused');
    const unrelated = makeDeps({ PUSH_TOKEN_KEY: btoa(String.fromCharCode(...different.config.pushTokenKeys!.current.raw)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''), PUSH_TOKEN_KEY_ID: 'test-1' });
    expect((await registerFenced(unrelated, a, { inst })).response.status).toBe(409);
    expect((await registerFenced(deps, a, { inst })).response.status).toBe(200);
  });

  it('an old-key Disable held before upgrade cannot acknowledge Off or delete the newer registration', async () => {
    const old = makeDeps();
    const a = await inviteAndSignIn(old);
    const inst = await newInstallation();
    expect((await registerFenced(old, a, { inst })).response.status).toBe(200);
    const fence = await reserveDevice(old, a, inst);
    const held = holdFirstBatch(old);
    const off = disableDevice(held.deps, a, inst, fence);
    await held.reached;
    const next = rotateFrom(old, 'new-disable');
    expect((await registerFenced(next, a, { inst })).response.status).toBe(200);
    const before = await rows(old, inst);
    held.release();
    expect((await off).status).toBe(409);
    expect(await rows(old, inst)).toEqual(before);
  });

  it('a failed registration transaction rolls back writer activation and key retirement together', async () => {
    const old = makeDeps();
    const a = await inviteAndSignIn(old);
    const inst = await newInstallation();
    expect((await registerFenced(old, a, { inst })).response.status).toBe(200);
    const next = rotateFrom(old, 'failed-advance');
    const held = holdFirstBatch(next);
    const pending = registerFenced(held.deps, a, { inst });
    await held.reached;
    await old.db.exec("CREATE TRIGGER fail_key_upgrade BEFORE INSERT ON push_devices BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
    held.release();
    try { expect((await pending).response.status).toBe(500); }
    finally { await old.db.exec('DROP TRIGGER fail_key_upgrade'); }
    expect((await registerFenced(old, a, { inst })).response.status).toBe(200);
    expect((await old.db.prepare('SELECT COUNT(*) AS n FROM push_retired_token_keys').first<{ n: number }>())!.n).toBe(0);
  });

  it('a newer reservation on an old-key Worker cannot write after the rotated-key Worker starts writing', async () => {
    const old = makeDeps();
    const a = await inviteAndSignIn(old);
    const b = await inviteAndSignIn(old);
    const before = await newInstallation();
    const after = await newInstallation();
    const token = expoPushToken();
    const rotated = makeDeps({ PUSH_TOKEN_KEY: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
      PUSH_TOKEN_KEY_ID: 'overlap', PUSH_TOKEN_KEY_PREVIOUS: (env as unknown as Env).PUSH_TOKEN_KEY!, PUSH_TOKEN_KEY_PREVIOUS_ID: 'test-1' });
    const bFence = await reserveDevice(rotated, b, after);
    const aFence = await reserveDevice(old, a, before);
    expect(aFence).toBeGreaterThan(bFence);
    expect((await putDevice(rotated, b, after, bFence, token)).status).toBe(200);
    expect((await putDevice(old, a, before, aFence, token)).status).toBe(409);
    expect(await rows(old, before)).toEqual([]);
    expect(await rows(old, after)).toHaveLength(1);
    expect((await disableFenced(rotated, b, after)).status).toBe(200);
    await clearOutbox(rotated);
    const { input } = await seedBook(rotated);
    const push = new FakePush();
    await dispatchNotifications(rotated.db, push, await keyringFor(rotated.config), rotated.now());
    expect(push.sent.filter((m) => m.data.bookId === input.id && m.token === token)).toEqual([]);
  });

  for (const reserveAfterNewRegistration of [false, true]) {
    it(`key rotation fences an in-flight old-key registration across installations (reserve after replacement: ${reserveAfterNewRegistration})`, async () => {
      const old = makeDeps();
      const a = await inviteAndSignIn(old);
      const b = await inviteAndSignIn(old);
      const before = await newInstallation();
      const after = await newInstallation();
      const token = expoPushToken();
      const rotated = makeDeps({ PUSH_TOKEN_KEY: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
        PUSH_TOKEN_KEY_ID: 'rotated', PUSH_TOKEN_KEY_PREVIOUS: (env as unknown as Env).PUSH_TOKEN_KEY!, PUSH_TOKEN_KEY_PREVIOUS_ID: 'test-1' });
      if (reserveAfterNewRegistration) expect((await registerFenced(rotated, b, { inst: after, token })).response.status).toBe(200);
      const fence = await reserveDevice(old, a, before);
      const slow = holdFirstBatch(old);
      const late = putDevice(slow.deps, a, before, fence, token);
      await slow.reached;
      if (!reserveAfterNewRegistration) expect((await registerFenced(rotated, b, { inst: after, token })).response.status).toBe(200);
      expect((await disableFenced(rotated, b, after)).status).toBe(200);
      slow.release();
      expect((await late).status).toBe(409);
      expect(await rows(old, before)).toEqual([]);
      expect(await rows(old, after)).toEqual([]);
    });
  }

  for (const kind of ['register', 'disable'] as const) {
    it(`checks ${kind} expiry when its batch executes, even if the request clock was captured earlier`, async () => {
      const deps = makeDeps();
      const a = await inviteAndSignIn(deps);
      const inst = await newInstallation();
      expect((await registerFenced(deps, a, { inst })).response.status).toBe(200);
      const before = await rows(deps, inst);
      const fence = await reserveDevice(deps, a, inst);
      // Model an hour-old request timestamp without waiting an hour in the test process.
      const slow = holdFirstBatch({ ...deps, now: () => deps.now() - 3_600_000 });
      const late = kind === 'register' ? putDevice(slow.deps, a, inst, fence, expoPushToken()) : disableDevice(slow.deps, a, inst, fence);
      await slow.reached;
      await deps.db.prepare('UPDATE push_installations SET reserved_at = ? WHERE installation_id = ?').bind(Date.now() - 600_001, inst.installationId).run();
      slow.release();
      expect((await late).status).toBe(409);
      expect(await rows(deps, inst)).toEqual(before);
    });
  }

  it('pruning old token fences cannot resurrect a delayed reservation retained by an existing device', async () => {
    const deps = makeDeps();
    const a = await inviteAndSignIn(deps);
    const b = await inviteAndSignIn(deps);
    const before = await newInstallation();
    const after = await newInstallation();
    const token = expoPushToken();
    expect((await registerFenced(deps, a, { inst: before })).response.status).toBe(200);
    const fence = await reserveDevice(deps, a, before);
    const slow = holdFirstBatch({ ...deps, now: () => deps.now() - 3 * 86_400_000 });
    const late = putDevice(slow.deps, a, before, fence, token);
    await slow.reached;
    expect((await registerFenced(deps, b, { inst: after, token })).response.status).toBe(200);
    expect((await disableFenced(deps, b, after)).status).toBe(200);
    await deps.db.prepare('UPDATE push_installations SET reserved_at = ? WHERE installation_id = ?').bind(Date.now() - 2 * 86_400_000, before.installationId).run();
    await deps.db.prepare('UPDATE push_token_fences SET updated_at = ?').bind(Date.now() - 2 * 86_400_000).run();
    await pruneFenceMetadata(deps.db);
    expect((await deps.db.prepare('SELECT COUNT(*) AS n FROM push_token_fences').first<{ n: number }>())!.n).toBe(0);
    expect((await rows(deps, before))).toHaveLength(1);
    slow.release();
    expect((await late).status).toBe(409);
  });

  it('timestamps reservations at database execution rather than the request’s earlier clock', async () => {
    const deps = makeDeps();
    const a = await inviteAndSignIn(deps);
    const inst = await newInstallation();
    const early = { ...deps, now: () => deps.now() - 3_600_000 };
    const slow = holdFirstBatch(early);
    const pending = reserveDevice(slow.deps, a, inst);
    await slow.reached;
    const before = Date.now();
    slow.release();
    const fence = await pending;
    const row = await deps.db.prepare('SELECT reserved_at FROM push_installations WHERE installation_id = ?').bind(inst.installationId).first<{ reserved_at: number }>();
    expect(row!.reserved_at).toBeGreaterThanOrEqual(before - 2);
    expect((await putDevice(deps, a, inst, fence, expoPushToken())).status).toBe(200);
  });

  it('a register held before commit cannot activate after a later disable was acknowledged as Off', async () => {
    const deps = makeDeps();
    const a = await inviteAndSignIn(deps);
    const inst = await newInstallation();
    const token = expoPushToken();
    const fence = await reserveDevice(deps, a, inst);
    const slow = holdFirstBatch(deps);
    const late = putDevice(slow.deps, a, inst, fence, token);
    await slow.reached; // validated, keys derived, about to commit: the phone's HTTP call times out here

    const off = await disableFenced(deps, a, inst);
    expect(off.status).toBe(200);
    expect(await body(off)).toMatchObject({ installationId: inst.installationId, registered: false });

    slow.release();
    const r = await late;
    expect(r.status).toBe(409);
    expect(await body(r)).toEqual({ error: 'registration_superseded' });
    expect(await rows(deps, inst)).toEqual([]);
    expect(await list(deps, a)).toEqual([]);
  });

  it('a reservation held before commit and released after Off cannot activate anything', async () => {
    const deps = makeDeps();
    const a = await inviteAndSignIn(deps);
    const inst = await newInstallation();
    const slow = holdFirstBatch(deps);
    const lateReserve = call(slow.deps, 'POST', `/v1/me/devices/${inst.installationId}/reservation`, { token: a.token, body: { proof: inst.proof } });
    await slow.reached;
    expect((await disableFenced(deps, a, inst)).status).toBe(200);
    slow.release();
    const reserved = await lateReserve;
    expect(reserved.status).toBe(200); // it only fences; nothing registers without a following PUT
    expect(await rows(deps, inst)).toEqual([]);
  });

  it('a disable held before commit cannot remove a newer registration', async () => {
    const deps = makeDeps();
    const a = await inviteAndSignIn(deps);
    const inst = await newInstallation();
    const oldFence = await reserveDevice(deps, a, inst);
    const slow = holdFirstBatch(deps);
    const lateOff = disableDevice(slow.deps, a, inst, oldFence);
    await slow.reached;
    const on = await registerFenced(deps, a, { inst });
    expect(on.response.status).toBe(200);
    slow.release();
    expect((await lateOff).status).toBe(409);
    expect(await rows(deps, inst)).toHaveLength(1);
  });

  it('member A’s delayed registration after Forget cannot displace member B on the same installation', async () => {
    const deps = makeDeps();
    const a = await inviteAndSignIn(deps);
    const b = await inviteAndSignIn(deps);
    const inst = await newInstallation();
    const token = expoPushToken();
    const aFence = await reserveDevice(deps, a, inst);
    const slow = holdFirstBatch(deps);
    const lateA = putDevice(slow.deps, a, inst, aFence, token);
    await slow.reached;
    // A is forgotten on the phone (no server call; A's session stays valid). B signs in and enables.
    const bOn = await registerFenced(deps, b, { inst, token });
    expect(bOn.response.status).toBe(200);
    slow.release();
    expect((await lateA).status).toBe(409);
    const now = await rows(deps, inst);
    expect(now.map((r) => r.member_id)).toEqual([b.memberId]);
    expect(await list(deps, a)).toEqual([]);

    // Eligibility: only B's still-valid session can receive the alert.
    await clearOutbox(deps);
    const { input } = await seedBook(deps);
    const push = new FakePush();
    await dispatchNotifications(deps.db, push, await keyringFor(deps.config), deps.now());
    expect(push.sent.filter((m) => m.data.bookId === input.id && m.token === token)).toHaveLength(1);
    const delivery = await deps.db.prepare('SELECT d.member_id FROM notification_deliveries d JOIN notification_events e ON e.id = d.event_id WHERE e.book_id = ? AND d.member_id IN (?, ?)')
      .bind(input.id, a.memberId, b.memberId).all<{ member_id: string }>();
    expect(delivery.results.map((r) => r.member_id)).toEqual([b.memberId]);
  });

  it('member B’s sign-in disable fences A’s delayed registration even if B never enables', async () => {
    const deps = makeDeps();
    const a = await inviteAndSignIn(deps);
    const b = await inviteAndSignIn(deps);
    const inst = await newInstallation();
    const existing = await registerFenced(deps, a, { inst }); // A had alerts on; then A is forgotten
    expect(existing.response.status).toBe(200);
    const aFence = await reserveDevice(deps, a, inst);
    const slow = holdFirstBatch(deps);
    const lateA = putDevice(slow.deps, a, inst, aFence, expoPushToken());
    await slow.reached;
    const cleaned = await disableFenced(deps, b, inst);
    expect(cleaned.status).toBe(200);
    expect(await rows(deps, inst)).toEqual([]); // A's registration on this phone is gone too
    slow.release();
    expect((await lateA).status).toBe(409);
    expect(await rows(deps, inst)).toEqual([]);
  });

  it('retries after lost responses: only the newest reservation can commit; replays and duplicate ACKs are inert', async () => {
    const deps = makeDeps();
    const a = await inviteAndSignIn(deps);
    const inst = await newInstallation();
    const token = expoPushToken();
    const f1 = await reserveDevice(deps, a, inst); // response "lost": the phone reserves again
    const f2 = await reserveDevice(deps, a, inst);
    expect(f2).toBeGreaterThan(f1);
    const slow = holdFirstBatch(deps);
    const late1 = putDevice(slow.deps, a, inst, f1, token);
    await slow.reached;
    const ok = await putDevice(deps, a, inst, f2, token);
    expect(ok.status).toBe(200);
    const registered = await body<{ registrationId: string; fence: number }>(ok);
    expect(registered.fence).toBe(f2);
    slow.release();
    expect((await late1).status).toBe(409);
    // The same request replayed (response lost after commit) does not commit twice.
    expect((await putDevice(deps, a, inst, f2, token)).status).toBe(409);
    expect((await rows(deps, inst)).map((r) => r.registration_id)).toEqual([registered.registrationId]);

    // A disable whose ACK is lost is simply repeated with a new reservation; both report Off.
    const off1 = await disableFenced(deps, a, inst);
    const off2 = await disableFenced(deps, a, inst);
    expect([off1.status, off2.status]).toEqual([200, 200]);
    expect(await body(off2)).toMatchObject({ registered: false });
    // Replaying the first disable's request after a newer operation is refused, not re-applied.
    const again = await registerFenced(deps, a, { inst, token });
    expect(again.response.status).toBe(200);
    expect((await disableDevice(deps, a, inst, again.fence - 1)).status).toBe(409);
    expect(await rows(deps, inst)).toHaveLength(1);
  });

  it('token rotation: a delayed register of the old token cannot replace the rotated one', async () => {
    const deps = makeDeps();
    const a = await inviteAndSignIn(deps);
    const inst = await newInstallation();
    const old = expoPushToken();
    const fresh = expoPushToken();
    const oldFence = await reserveDevice(deps, a, inst);
    const slow = holdFirstBatch(deps);
    const late = putDevice(slow.deps, a, inst, oldFence, old);
    await slow.reached;
    expect((await registerFenced(deps, a, { inst, token: fresh })).response.status).toBe(200);
    const fp = (await rows(deps, inst))[0]!.token_fingerprint;
    slow.release();
    expect((await late).status).toBe(409);
    expect((await rows(deps, inst))[0]!.token_fingerprint).toBe(fp);
  });

  it('token continuity across a reinstall: an old installation’s delayed register cannot take the token back', async () => {
    const deps = makeDeps();
    const a = await inviteAndSignIn(deps);
    const b = await inviteAndSignIn(deps);
    const before = await newInstallation();
    const after = await newInstallation(); // app data cleared: a new proof and id, same OS token
    const token = expoPushToken();
    const oldFence = await reserveDevice(deps, a, before);
    const slow = holdFirstBatch(deps);
    const late = putDevice(slow.deps, a, before, oldFence, token);
    await slow.reached;
    expect((await registerFenced(deps, b, { inst: after, token })).response.status).toBe(200);
    // ...and then B turns alerts off: the token tombstone keeps fencing the old operation.
    expect((await disableFenced(deps, b, after)).status).toBe(200);
    slow.release();
    expect((await late).status).toBe(409);
    expect(await rows(deps, before)).toEqual([]);
    expect(await rows(deps, after)).toEqual([]);
  });

  it('a reservation expires on the server clock and is bound to the session that made it', async () => {
    const deps = makeDeps();
    const a = await inviteAndSignIn(deps);
    const inst = await newInstallation();
    const f = await reserveDevice(deps, a, inst);
    await deps.db.prepare('UPDATE push_installations SET reserved_at = ? WHERE installation_id = ?').bind(Date.now() - 600_001, inst.installationId).run();
    expect((await putDevice(deps, a, inst, f, expoPushToken())).status).toBe(409);

    const other = await secondSession(deps, a); // a second session of the same member
    const g = await reserveDevice(deps, a, inst);
    expect((await putDevice(deps, other, inst, g, expoPushToken())).status).toBe(409);
    expect((await disableDevice(deps, other, inst, g)).status).toBe(409);
    expect((await putDevice(deps, a, inst, g, expoPushToken())).status).toBe(200);

    // A revoked session's held operation fails authentication outright.
    const h = await reserveDevice(deps, a, inst);
    await revokeSession(deps, (await rows(deps, inst))[0]!.session_id);
    expect((await putDevice(deps, a, inst, h, expoPushToken())).status).toBe(401);
  });

  it('a failing batch rolls back completely: no row, no tombstone, reservation still usable', async () => {
    const deps = makeDeps();
    const a = await inviteAndSignIn(deps);
    const inst = await newInstallation();
    const token = expoPushToken();
    const f = await reserveDevice(deps, a, inst);
    const failing = new Proxy(deps.db, {
      get(target, prop) {
        if (prop === 'batch') {
          // Append a statement that violates the singleton sequence's primary key.
          return (s: D1PreparedStatement[]) => target.batch([...s, target.prepare('INSERT INTO push_sequence (id, value) VALUES (1, 0)')]);
        }
        const v = Reflect.get(target, prop) as unknown;
        return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(target) : v;
      },
    });
    const failed = await putDevice({ ...deps, db: failing }, a, inst, f, token);
    expect(failed.status).toBe(500);
    expect(await rows(deps, inst)).toEqual([]);
    expect((await deps.db.prepare('SELECT COUNT(*) AS n FROM push_token_fences WHERE fence = ?').bind(f).first<{ n: number }>())!.n).toBe(0);
    expect((await putDevice(deps, a, inst, f, token)).status).toBe(200);
  });
});

describe('fenced push-device mutations: hostile callers (real D1)', () => {
  it('a public installation id without its proof cannot reserve, register, disable or fence another device', async () => {
    const deps = makeDeps();
    const victim = await inviteAndSignIn(deps);
    const mallory = await inviteAndSignIn(deps);
    const inst = await newInstallation();
    const on = await registerFenced(deps, victim, { inst });
    expect(on.response.status).toBe(200);
    const vf = await reserveDevice(deps, victim, inst); // the victim's pending operation

    const forged = { installationId: inst.installationId, proof: (await newInstallation()).proof };
    const base = `/v1/me/devices/${inst.installationId}`;
    for (const [method, path, payload] of [
      ['POST', `${base}/reservation`, { proof: forged.proof }],
      ['PUT', base, { proof: forged.proof, fence: vf + 1_000_000, platform: 'ios', provider: 'expo', token: expoPushToken() }],
      ['POST', `${base}/disable`, { proof: forged.proof, fence: vf + 1_000_000 }],
    ] as const) {
      const r = await call(deps, method, path, { token: mallory.token, body: payload });
      expect(r.status).toBe(403);
      expect(await body(r)).toEqual({ error: 'installation_proof_invalid' });
    }
    // Using the real proof but a session that did not reserve: refused.
    expect((await putDevice(deps, mallory, inst, vf, expoPushToken())).status).toBe(409);
    // Nothing moved: the victim's registration remains and its pending operation still commits.
    expect((await rows(deps, inst)).map((r) => r.member_id)).toEqual([victim.memberId]);
    expect((await putDevice(deps, victim, inst, vf, on.token)).status).toBe(200);

    // A forged higher fence on Mallory's own installation is refused too.
    const own = await newInstallation();
    const of = await reserveDevice(deps, mallory, own);
    expect((await putDevice(deps, mallory, own, of + 50, expoPushToken())).status).toBe(409);
    expect((await disableDevice(deps, mallory, own, of + 50)).status).toBe(409);
  });

  it('validates the fenced contract strictly and has no unfenced write routes', async () => {
    const deps = makeDeps();
    const s = await inviteAndSignIn(deps);
    const inst = await newInstallation();
    const base = `/v1/me/devices/${inst.installationId}`;
    expect((await call(deps, 'POST', `${base}/reservation`, { body: { proof: inst.proof } })).status).toBe(401);
    for (const payload of [{}, { proof: 'short' }, { proof: inst.proof, extra: 1 }, { proof: `${inst.proof}=` }]) {
      expect((await call(deps, 'POST', `${base}/reservation`, { token: s.token, body: payload })).status).toBe(400);
    }
    const f = await reserveDevice(deps, s, inst);
    for (const fence of [-1, 1.5, '1', null, 2 ** 53]) {
      expect((await call(deps, 'PUT', base, { token: s.token, body: { proof: inst.proof, fence, platform: 'ios', provider: 'expo', token: expoPushToken() } })).status).toBe(400);
    }
    expect((await call(deps, 'PUT', base, { token: s.token, body: { proof: inst.proof, fence: f, platform: 'ios', provider: 'expo', token: 'nope' } })).status).toBe(400);
    // The pre-fencing routes are gone: an unfenced write or an id-only delete cannot be issued.
    expect((await call(deps, 'PUT', '/v1/me/devices', { token: s.token, body: { installationId: inst.installationId, platform: 'ios', provider: 'expo', token: expoPushToken() } })).status).toBe(405);
    expect((await call(deps, 'DELETE', `${base}?registration=reg_x`, { token: s.token })).status).toBe(405);
    expect((await call(deps, 'GET', base, { token: s.token })).status).toBe(405);
  });

  it('keeps proofs and push tokens out of rows and logs; pre-fencing rows are not eligible', async () => {
    const deps = makeDeps();
    const s = await inviteAndSignIn(deps);
    const on = await registerFenced(deps, s);
    expect(on.response.status).toBe(200);
    const dump = JSON.stringify([
      (await deps.db.prepare('SELECT * FROM push_devices').all()).results,
      (await deps.db.prepare('SELECT * FROM push_installations').all()).results,
      (await deps.db.prepare('SELECT * FROM push_token_fences').all()).results,
      deps.logs,
    ]);
    expect(dump).not.toContain(on.inst.proof);
    expect(dump).not.toContain(on.token);

    // A row written by the old unfenced protocol (fence NULL) is never fanned out to.
    await deps.db.prepare('UPDATE push_devices SET fence = NULL WHERE installation_id = ?').bind(on.installationId).run();
    await clearOutbox(deps);
    const { input } = await seedBook(deps);
    const push = new FakePush();
    await dispatchNotifications(deps.db, push, await keyringFor(deps.config), deps.now());
    expect(push.sent.filter((m) => m.data.bookId === input.id && m.token === on.token)).toEqual([]);
  });
});
