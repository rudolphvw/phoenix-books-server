import { describe, expect, it } from 'vitest';
import { createInvitation, setRole } from '../src/admin/operator.ts';
import { CODE_TTL_MS } from '../src/auth/signin.ts';
import { body, call, inviteAndSignIn, makeDeps, registerFenced, requestCode, seedBook, uniqueEmail, verify, type Session, type TestDeps } from './helpers.ts';

const CONFIRM = { confirm: 'DELETE' };

function deleteAccount(deps: TestDeps, session: Session | null, payload: unknown = CONFIRM) {
  return call(deps, 'DELETE', '/v1/me', { ...(session ? { token: session.token } : {}), body: payload });
}

/** Every table that can hold a row for this member, by member id or email. */
async function rowsFor(deps: TestDeps, session: Session): Promise<Record<string, number>> {
  const byMember = [
    'members:id',
    'sessions:member_id',
    'media_grants:member_id',
    'progress:member_id',
    'progress_device_seq:member_id',
    'notification_preferences:member_id',
    'push_devices:member_id',
    'notification_deliveries:member_id',
    'book_requests:member_id',
    'sign_in_completions:member_id',
    'announcement_recipients:member_id',
    'member_book_announcements:member_id',
    'admin_sessions:member_id',
    'admin_auth_challenges:member_id',
    'invitations:redeemed_member_id',
  ];
  const byEmail = ['members:email', 'invitations:email', 'auth_challenges:email', 'admin_auth_challenges:email', 'dev_email_sink:to_email', 'dev_email_outbox:to_email'];
  const counts: Record<string, number> = {};
  for (const [list, value] of [[byMember, session.memberId], [byEmail, session.email]] as const) {
    for (const entry of list) {
      const [table, column] = entry.split(':');
      const row = await deps.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).bind(value).first<{ n: number }>();
      counts[entry] = row!.n;
    }
  }
  return counts;
}

/** A listener with a display name, progress, a book request, a registered device and download grants. */
async function busyListener(deps: TestDeps): Promise<Session & { bookId: string }> {
  const session = await inviteAndSignIn(deps);
  const { input } = await seedBook(deps);
  expect((await call(deps, 'PATCH', '/v1/me', { token: session.token, body: { displayName: 'Reader Name' } })).status).toBe(200);
  const progress = await call(deps, 'PUT', `/v1/progress/${input.id}`, {
    token: session.token,
    body: { bookId: input.id, positionSec: 10, chapterId: null, rate: 1, finished: false, deviceId: 'phone-a', deviceSeq: 1, recordedAt: '2026-11-08T10:00:00.000Z', baseVersion: null },
  });
  expect(progress.status).toBe(200);
  expect((await call(deps, 'POST', '/v1/requests', { token: session.token, body: { title: 'Wanted', author: 'Someone' } })).status).toBe(201);
  expect((await call(deps, 'PUT', '/v1/me/notification-preferences', { token: session.token, body: { newTitles: false } })).status).toBe(200);
  expect((await registerFenced(deps, session)).response.status).toBe(200);
  expect((await call(deps, 'POST', `/v1/books/${input.id}/download-grants`, { token: session.token, body: {} })).status).toBe(200);
  return { ...session, bookId: input.id };
}

describe('DELETE /v1/me', () => {
  it('deletes every row of a listener and ends the session at once', async () => {
    const deps = makeDeps();
    const listener = await busyListener(deps);
    const bystander = await busyListener(deps);
    // A second session on another phone ends too.
    const { code } = await requestCode(deps, listener.email);
    const otherPhone = await body<{ sessionToken: string }>(await verify(deps, listener.email, code!));

    const before = await rowsFor(deps, listener);
    const bystanderBefore = await rowsFor(deps, bystander);
    for (const key of ['members:id', 'sessions:member_id', 'media_grants:member_id', 'progress:member_id', 'notification_preferences:member_id', 'push_devices:member_id', 'book_requests:member_id', 'invitations:email']) {
      expect(before[key], key).toBeGreaterThan(0);
    }

    const response = await deleteAccount(deps, listener);
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({ deleted: true });

    const after = await rowsFor(deps, listener);
    for (const [key, n] of Object.entries(after)) expect(n, key).toBe(0);

    // Both sessions are dead.
    expect((await call(deps, 'GET', '/v1/me', { token: listener.token })).status).toBe(401);
    expect((await call(deps, 'GET', '/v1/books', { token: otherPhone.sessionToken })).status).toBe(401);
    expect((await call(deps, 'POST', `/v1/books/${listener.bookId}/download-grants`, { token: listener.token, body: {} })).status).toBe(401);
    expect((await deleteAccount(deps, listener)).status).toBe(401);

    // The audit trail records the deletion with no personal data.
    const audit = await deps.db.prepare("SELECT actor, subject, detail FROM audit_log WHERE action = 'member.account_deleted' AND subject = ?").bind(listener.memberId).first<{ actor: string; detail: string }>();
    expect(audit).toMatchObject({ actor: listener.memberId, detail: JSON.stringify({ role: 'listener' }) });
    const leaked = await deps.db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE instr(detail, ?) > 0 OR instr(detail, ?) > 0').bind(listener.email, 'Reader Name').first<{ n: number }>();
    expect(leaked!.n).toBe(0);
    expect(deps.logs.some((line) => line.includes('account_deleted') && !line.includes(listener.email))).toBe(true);

    // Another member is untouched.
    const other = await rowsFor(deps, bystander);
    expect(other).toEqual(bystanderBefore);
    expect(other['members:id']).toBe(1);
    expect(other['progress:member_id']).toBe(1);
    expect((await call(deps, 'GET', '/v1/me', { token: bystander.token })).status).toBe(200);
  });

  it('cannot sign back in without a new invitation', async () => {
    const deps = makeDeps();
    const email = uniqueEmail();
    const invite = await createInvitation(deps.db, { email, invitedBy: null }, deps.now());
    const { code } = await requestCode(deps, email, invite.token);
    const session = await body<{ sessionToken: string; member: { id: string } }>(await verify(deps, email, code!));
    expect((await deleteAccount(deps, { token: session.sessionToken, memberId: session.member.id, email })).status).toBe(200);

    deps.advance(CODE_TTL_MS);
    // Neither a plain start nor the old (now deleted) invitation produces a code.
    expect((await requestCode(deps, email)).code).toBeNull();
    expect((await requestCode(deps, email, invite.token)).code).toBeNull();

    // A new invitation works, and creates a fresh account with nothing carried over.
    deps.advance(CODE_TTL_MS);
    const again = await inviteAndSignIn(deps, email);
    expect(again.memberId).not.toBe(session.member.id);
  });

  it('a deleted app-review account cannot use its fixed code until invited again', async () => {
    const email = uniqueEmail('review');
    const deps = makeDeps({ REVIEW_SIGNIN_EMAIL: email, REVIEW_SIGNIN_CODE: '480317' });
    const invite = await createInvitation(deps.db, { email, invitedBy: null }, deps.now());
    await requestCode(deps, email, invite.token);
    const first = await body<{ sessionToken: string; member: { id: string } }>(await verify(deps, email, '480317'));
    expect((await deleteAccount(deps, { token: first.sessionToken, memberId: first.member.id, email })).status).toBe(200);

    deps.advance(CODE_TTL_MS);
    expect((await requestCode(deps, email)).response.status).toBe(202);
    expect((await verify(deps, email, '480317')).status).toBe(401);
    expect((await requestCode(deps, email, invite.token)).response.status).toBe(202);
    expect((await verify(deps, email, '480317')).status).toBe(401);

    deps.advance(CODE_TTL_MS);
    const fresh = await createInvitation(deps.db, { email, invitedBy: null }, deps.now());
    await requestCode(deps, email, fresh.token);
    expect((await verify(deps, email, '480317')).status).toBe(200);
    expect(deps.sent).toHaveLength(0);
  });

  it('refuses the last active admin and deletes nothing', async () => {
    const deps = makeDeps();
    const admin = await inviteAndSignIn(deps);
    // Make this the only active admin in the database.
    await deps.db.prepare("UPDATE members SET role = 'listener' WHERE role = 'admin' AND id <> ?").bind(admin.memberId).run();
    expect(await setRole(deps.db, admin.memberId, 'admin', deps.now())).toBe(true);

    const response = await deleteAccount(deps, admin);
    expect(response.status).toBe(409);
    expect(await body(response)).toEqual({ error: 'last_admin' });
    expect((await call(deps, 'GET', '/v1/me', { token: admin.token })).status).toBe(200);
    expect((await rowsFor(deps, admin))['members:id']).toBe(1);

    // With a second active admin, the first may delete their account.
    const second = await inviteAndSignIn(deps);
    expect(await setRole(deps.db, second.memberId, 'admin', deps.now())).toBe(true);
    const ok = await deleteAccount(deps, admin);
    expect(ok.status).toBe(200);
    const audit = await deps.db.prepare("SELECT detail FROM audit_log WHERE action = 'member.account_deleted' AND subject = ?").bind(admin.memberId).first<{ detail: string }>();
    expect(audit!.detail).toBe(JSON.stringify({ role: 'admin' }));
    // ...and the remaining admin is now the last one.
    expect((await deleteAccount(deps, second)).status).toBe(409);
  });

  it('a revoked admin does not count as the other admin', async () => {
    const deps = makeDeps();
    const admin = await inviteAndSignIn(deps);
    const revoked = await inviteAndSignIn(deps);
    await deps.db.prepare("UPDATE members SET role = 'listener' WHERE role = 'admin' AND id NOT IN (?, ?)").bind(admin.memberId, revoked.memberId).run();
    await setRole(deps.db, admin.memberId, 'admin', deps.now());
    await setRole(deps.db, revoked.memberId, 'admin', deps.now());
    await deps.db.prepare("UPDATE members SET status = 'revoked' WHERE id = ?").bind(revoked.memberId).run();
    expect((await deleteAccount(deps, admin)).status).toBe(409);
  });

  it('requires a session', async () => {
    const deps = makeDeps();
    const anonymous = await deleteAccount(deps, null);
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('www-authenticate')).toBe('Bearer');
    const bogus = await call(deps, 'DELETE', '/v1/me', { token: `pbs_${'a'.repeat(43)}`, body: CONFIRM });
    expect(bogus.status).toBe(401);
  });

  it('requires the exact confirmation and deletes nothing without it', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    for (const payload of [{}, { confirm: 'delete' }, { confirm: true }, { confirm: 'DELETE ' }]) {
      const response = await deleteAccount(deps, session, payload);
      expect(response.status).toBe(400);
      expect(await body(response)).toMatchObject({ error: 'confirmation_required', field: 'confirm' });
    }
    const extra = await deleteAccount(deps, session, { confirm: 'DELETE', role: 'admin' });
    expect(extra.status).toBe(400);
    expect(await body(extra)).toMatchObject({ error: 'unknown_field', field: 'role' });
    const noBody = await call(deps, 'DELETE', '/v1/me', { token: session.token });
    expect(noBody.status).toBe(415);
    expect((await call(deps, 'GET', '/v1/me', { token: session.token })).status).toBe(200);
  });

  it('a revoked member gets 403 and keeps their row for the admin to handle', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    await deps.db.prepare("UPDATE members SET status = 'revoked' WHERE id = ?").bind(session.memberId).run();
    expect((await deleteAccount(deps, session)).status).toBe(403);
    expect((await rowsFor(deps, session))['members:id']).toBe(1);
  });
});
