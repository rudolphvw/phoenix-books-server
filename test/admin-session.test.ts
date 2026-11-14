/**
 * Admin console factor 2 (emailed code -> __Host- cookie session), CSRF, per-route
 * authorisation, self-lockout guards and the loopback local/test opt-out.
 */
import { describe, expect, it } from 'vitest';
import { revokeMember, setRole } from '../src/admin/operator.ts';
import { ADMIN_CODE_MAX_ATTEMPTS, ADMIN_SESSION_TTL_MS } from '../src/admin/session.ts';
import { createDraftBook, uploadAsset } from '../src/admin/books.ts';
import { hmacHex, newId, sha256Hex } from '../src/crypto.ts';
import { body, bookInput, call, inviteAndSignIn, seedBook, syntheticAudio, unique, uniqueEmail, verify as memberVerify } from './helpers.ts';
import { ADMIN_HOST, ADMIN_ORIGIN, adminCall, adminTest, as, claimsFor, cookieFrom, createMember, onlyAdmins, signInAdmin, signJwt } from './admin-helpers.ts';

/** Every authenticated admin API route, with a minimal valid-shaped request. */
const ROUTES: [string, string, unknown?][] = [
  ['GET', '/v1/admin/overview'],
  ['GET', '/v1/admin/members'],
  ['POST', '/v1/admin/members/mem_x/revoke', {}],
  ['POST', '/v1/admin/members/mem_x/reinstate', {}],
  ['POST', '/v1/admin/members/mem_x/role', { role: 'listener' }],
  ['GET', '/v1/admin/invitations'],
  ['POST', '/v1/admin/invitations', { email: 'new@example.test' }],
  ['POST', '/v1/admin/invitations/inv_x/revoke', {}],
  ['GET', '/v1/admin/books'],
  ['GET', '/v1/admin/books/b1'],
  ['PATCH', '/v1/admin/books/b1', { title: 'x' }],
  ['POST', '/v1/admin/books/b1/publish', {}],
  ['POST', '/v1/admin/books/b1/unpublish', {}],
  ['GET', '/v1/admin/books/b1/cover'],
  ['GET', '/v1/admin/requests'],
  ['PATCH', '/v1/admin/requests/req_x', { status: 'planned' }],
  ['GET', '/v1/admin/announcements'],
  ['GET', '/v1/admin/announcements/preview?bookIds=b1'],
  ['POST', '/v1/admin/announcements', { bookIds: ['b1'] }],
  ['POST', '/v1/admin/announcements/ann_x/send', {}],
  ['POST', '/v1/admin/announcements/ann_x/unknown', { action: 'mark_done' }],
  ['GET', '/v1/admin/audit'],
];

describe('admin sign-in (emailed code)', () => {
  it('sends a code only to an active admin and answers the same 202 for everyone', async () => {
    const t = await adminTest();
    const admin = await createMember(t.deps.db, { role: 'admin' });
    const listener = await createMember(t.deps.db);
    const revokedAdmin = await createMember(t.deps.db, { role: 'admin', status: 'revoked' });
    const responses = [];
    for (const who of [admin.email, listener.email, revokedAdmin.email, 'stranger@example.test']) {
      const r = await adminCall(t, 'POST', '/v1/admin/auth/start', { email: who, body: {} });
      responses.push([r.status, await r.json()]);
    }
    expect(new Set(responses.map((r) => JSON.stringify(r))).size).toBe(1);
    expect(responses[0]![0]).toBe(202);
    expect(t.consoleSent.map((m) => m.to)).toEqual([admin.email]);
    const message = t.consoleSent[0]!;
    expect(message.kind).toBe('admin_code');
    expect(message.kind === 'admin_code' && /^\d{6}$/.test(message.code)).toBe(true);
    // Only an HMAC is stored, never the code.
    const row = await t.deps.db.prepare('SELECT code_hash FROM admin_auth_challenges WHERE email = ?').bind(admin.email).first<{ code_hash: string }>();
    expect(row!.code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(message.kind === 'admin_code' ? message.code : 'x');
  });

  it('signs in with the code and sets a __Host- HttpOnly Secure SameSite=Strict cookie with a 7-day lifetime', async () => {
    const t = await adminTest();
    const admin = await createMember(t.deps.db, { role: 'admin' });
    await adminCall(t, 'POST', '/v1/admin/auth/start', { email: admin.email, body: {} });
    const code = (t.consoleSent[0] as { code: string }).code;
    const response = await adminCall(t, 'POST', '/v1/admin/auth/verify', { email: admin.email, body: { code } });
    expect(response.status).toBe(200);
    const setCookie = response.headers.get('set-cookie')!;
    expect(setCookie).toMatch(/^__Host-pb_admin=pba_[A-Za-z0-9_-]{43}; Path=\/; Max-Age=604800; Secure; HttpOnly; SameSite=Strict$/);
    expect(ADMIN_SESSION_TTL_MS).toBe(7 * 24 * 3600 * 1000);
    const cookie = cookieFrom(response);
    const token = cookie.split('=')[1]!;
    const stored = await t.deps.db.prepare('SELECT token_hash, email FROM admin_sessions WHERE member_id = ?').bind(admin.id).first<{ token_hash: string; email: string }>();
    expect(stored!.token_hash).toBe(await sha256Hex(token));
    expect(JSON.stringify(await response.clone().json())).not.toContain(token);
    const session = await body<{ signedIn: boolean; csrfToken: string; admin: { id: string } }>(await adminCall(t, 'GET', '/v1/admin/session', { email: admin.email, cookie }));
    expect(session.signedIn).toBe(true);
    expect(session.admin.id).toBe(admin.id);
    expect(session.csrfToken).toMatch(/^pbc_[0-9a-f]{64}$/);
    // The code is single use.
    expect((await adminCall(t, 'POST', '/v1/admin/auth/verify', { email: admin.email, body: { code } })).status).toBe(401);
    const audit = await t.deps.db.prepare("SELECT actor FROM audit_log WHERE action = 'admin.session_created' AND actor = ?").bind(admin.id).first();
    expect(audit).not.toBeNull();
  });

  it('counts attempts atomically and locks the code after 5 wrong guesses', async () => {
    const t = await adminTest();
    const admin = await createMember(t.deps.db, { role: 'admin' });
    await adminCall(t, 'POST', '/v1/admin/auth/start', { email: admin.email, body: {} });
    const code = (t.consoleSent[0] as { code: string }).code;
    const wrong = code === '000000' ? '111111' : '000000';
    const attempts = await Promise.all(Array.from({ length: ADMIN_CODE_MAX_ATTEMPTS + 2 }, () => adminCall(t, 'POST', '/v1/admin/auth/verify', { email: admin.email, body: { code: wrong } })));
    expect(attempts.every((r) => r.status === 401)).toBe(true);
    expect((await adminCall(t, 'POST', '/v1/admin/auth/verify', { email: admin.email, body: { code } })).status).toBe(401);
    expect((await t.deps.db.prepare('SELECT attempts FROM admin_auth_challenges WHERE email = ?').bind(admin.email).first<{ attempts: number }>())!.attempts).toBe(ADMIN_CODE_MAX_ATTEMPTS);
  });

  it('expires codes, supersedes older codes and rate limits starts per email', async () => {
    const t = await adminTest();
    const admin = await createMember(t.deps.db, { role: 'admin' });
    await adminCall(t, 'POST', '/v1/admin/auth/start', { email: admin.email, body: {} });
    const first = (t.consoleSent[0] as { code: string }).code;
    t.deps.advance(31_000);
    await adminCall(t, 'POST', '/v1/admin/auth/start', { email: admin.email, body: {} });
    const second = (t.consoleSent[1] as { code: string }).code;
    if (first !== second) expect((await adminCall(t, 'POST', '/v1/admin/auth/verify', { email: admin.email, body: { code: first } })).status).toBe(401);
    t.deps.advance(11 * 60_000);
    expect((await adminCall(t, 'POST', '/v1/admin/auth/verify', { email: admin.email, body: { code: second } })).status).toBe(401);
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await adminCall(t, 'POST', '/v1/admin/auth/start', { email: admin.email, body: {} })).status);
    expect(statuses.slice(0, 3).every((s) => s === 202)).toBe(true);
    expect(statuses).toContain(429);
  });

  it('a member code is refused by the console while a live admin challenge exists, and vice versa', async () => {
    const t = await adminTest();
    const admin = await createMember(t.deps.db, { role: 'admin' });
    // Both challenges are live for the same email at the same time.
    await call(t.deps, 'POST', '/v1/auth/email/start', { body: { email: admin.email } });
    const memberCode = t.deps.sent[t.deps.sent.length - 1]!.code;
    await adminCall(t, 'POST', '/v1/admin/auth/start', { email: admin.email, body: {} });
    const adminCode = (t.consoleSent[0] as { code: string }).code;
    if (adminCode === memberCode) return; // one in a million: nothing to distinguish
    expect((await adminCall(t, 'POST', '/v1/admin/auth/verify', { email: admin.email, body: { code: memberCode } })).status).toBe(401);
    expect((await memberVerify(t.deps, admin.email, adminCode)).status).toBe(401);
    // Each code still works where it belongs (one wrong attempt used on each side).
    expect((await adminCall(t, 'POST', '/v1/admin/auth/verify', { email: admin.email, body: { code: adminCode } })).status).toBe(200);
    expect((await memberVerify(t.deps, admin.email, memberCode)).status).toBe(200);
  });

  it('the admin code hash is domain-separated: a member-format hash of the right code does not verify', async () => {
    const t = await adminTest();
    const admin = await createMember(t.deps.db, { role: 'admin' });
    const id = 'achl_crafted';
    const code = '424242';
    const now = t.deps.now();
    // Same id, email and code, but hashed the way MEMBER challenges are ('otp|...').
    const memberStyle = await hmacHex(t.deps.config.pepper, `otp|${id}|${admin.email}|${code}`);
    await t.deps.db
      .prepare('INSERT INTO admin_auth_challenges (id, member_id, email, code_hash, created_at, expires_at, max_attempts) VALUES (?, ?, ?, ?, ?, ?, 5)')
      .bind(id, admin.id, admin.email, memberStyle, now, now + 600_000)
      .run();
    expect((await adminCall(t, 'POST', '/v1/admin/auth/verify', { email: admin.email, body: { code } })).status).toBe(401);
    // The admin-format hash of the same code does verify, so only the domain differs.
    await t.deps.db.prepare('UPDATE admin_auth_challenges SET code_hash = ?, attempts = 0 WHERE id = ?').bind(await hmacHex(t.deps.config.pepper, `admin-otp|${id}|${admin.email}|${code}`), id).run();
    expect((await adminCall(t, 'POST', '/v1/admin/auth/verify', { email: admin.email, body: { code } })).status).toBe(200);
    expect(await t.deps.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE member_id = ?').bind(admin.id).first<{ n: number }>()).toEqual({ n: 0 });
  });

  it('binds sign-in to the Access identity', async () => {
    const t = await adminTest();
    const admin = await createMember(t.deps.db, { role: 'admin' });
    const other = await createMember(t.deps.db, { role: 'admin' });
    const r = await adminCall(t, 'POST', '/v1/admin/auth/start', { email: admin.email, body: { email: other.email } });
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: 'identity_mismatch' });
    expect(t.consoleSent).toHaveLength(0);
  });

  it('refuses sign-in when email is unconfigured (fail closed, before any work)', async () => {
    const t = await adminTest(undefined, { email: 'unconfigured' });
    const admin = await createMember(t.deps.db, { role: 'admin' });
    const r = await adminCall(t, 'POST', '/v1/admin/auth/start', { email: admin.email, body: {} });
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: 'email_unavailable' });
  });
});

describe('admin session checks on every request', () => {
  it('requires the session email to equal the Access email', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    const b = await createMember(t.deps.db, { role: 'admin' });
    expect((await adminCall(t, 'GET', '/v1/admin/overview', { email: a.email, cookie: a.cookie })).status).toBe(200);
    const swapped = await adminCall(t, 'GET', '/v1/admin/overview', { email: b.email, cookie: a.cookie });
    expect(swapped.status).toBe(401);
    expect(await swapped.json()).toEqual({ error: 'admin_session_required' });
    expect(await body(await adminCall(t, 'GET', '/v1/admin/session', { email: b.email, cookie: a.cookie }))).toMatchObject({ signedIn: false, accessIdentity: b.email });
  });

  it('ends the session when the member is demoted or revoked, and after 7 days', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    const b = await signInAdmin(t);
    const c = await signInAdmin(t);
    await setRole(t.deps.db, a.id, 'listener', t.deps.now());
    expect((await as(t, a, 'GET', '/v1/admin/overview')).status).toBe(401);
    await revokeMember(t.deps.db, b.id, t.deps.now());
    expect((await as(t, b, 'GET', '/v1/admin/overview')).status).toBe(401);
    expect((await as(t, c, 'GET', '/v1/admin/overview')).status).toBe(200);
    t.deps.advance(ADMIN_SESSION_TTL_MS - 1000);
    expect((await as(t, c, 'GET', '/v1/admin/overview', { jwt: await signJwt(t.key, claimsFor(c.email, t.deps.now())) })).status).toBe(200);
    t.deps.advance(2000);
    expect((await as(t, c, 'GET', '/v1/admin/overview', { jwt: await signJwt(t.key, claimsFor(c.email, t.deps.now())) })).status).toBe(401);
  });

  it('signs out (revokes server-side and clears the cookie)', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    const out = await as(t, a, 'POST', '/v1/admin/auth/sign-out');
    expect(out.status).toBe(200);
    expect(out.headers.get('set-cookie')).toMatch(/^__Host-pb_admin=; Path=\/; Max-Age=0; Secure; HttpOnly; SameSite=Strict$/);
    expect((await as(t, a, 'GET', '/v1/admin/overview')).status).toBe(401);
    expect(await t.deps.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'admin.signed_out' AND actor = ?").bind(a.id).first()).toEqual({ n: 1 });
  });

  it('ignores malformed or duplicated cookies', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    for (const cookie of ['__Host-pb_admin=pba_short', `${a.cookie}; ${a.cookie}`, a.cookie.replace('__Host-', ''), 'other=1']) {
      expect((await adminCall(t, 'GET', '/v1/admin/overview', { email: a.email, cookie })).status).toBe(401);
    }
  });
});

describe('CSRF protection on state-changing admin routes', () => {
  it('requires the exact Origin, a JSON content type and the session CSRF token', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    const b = await signInAdmin(t);
    const path = '/v1/admin/invitations';
    const payload = { email: 'csrf@example.test' };
    const cases: [Parameters<typeof as>[4], number, string][] = [
      [{ origin: null, body: payload }, 403, 'origin_mismatch'],
      [{ origin: 'https://evil.example.test', body: payload }, 403, 'origin_mismatch'],
      [{ origin: `${ADMIN_ORIGIN}:443`, body: payload }, 403, 'origin_mismatch'],
      [{ origin: 'http://admin.phoenixbooks.test', body: payload }, 403, 'origin_mismatch'],
      [{ contentType: 'text/plain', body: payload }, 415, 'json_required'],
      [{ contentType: 'application/x-www-form-urlencoded', rawBody: 'email=a%40b.test' }, 415, 'json_required'],
      [{ csrf: '', body: payload }, 403, 'csrf_failed'],
      [{ csrf: 'pbc_' + '0'.repeat(64), body: payload }, 403, 'csrf_failed'],
      [{ csrf: b.csrf, body: payload }, 403, 'csrf_failed'],
    ];
    for (const [opts, status, error] of cases) {
      const r = await as(t, a, 'POST', path, opts);
      expect([r.status, await r.json()], JSON.stringify(opts)).toEqual([status, { error }]);
    }
    expect(await t.deps.db.prepare('SELECT COUNT(*) AS n FROM invitations WHERE email = ?').bind(payload.email).first()).toEqual({ n: 0 });
    expect((await as(t, a, 'POST', path, { body: payload })).status).toBe(201);
  });

  it('also guards sign-in, verify and sign-out with the exact Origin', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    for (const path of ['/v1/admin/auth/start', '/v1/admin/auth/verify', '/v1/admin/auth/sign-out']) {
      expect((await adminCall(t, 'POST', path, { email: a.email, cookie: a.cookie, csrf: a.csrf, body: {}, origin: 'https://evil.example.test' })).status).toBe(403);
    }
    // Sign-out without the CSRF token is refused and the session stays valid.
    expect((await adminCall(t, 'POST', '/v1/admin/auth/sign-out', { email: a.email, cookie: a.cookie, body: {} })).status).toBe(403);
    expect((await as(t, a, 'GET', '/v1/admin/overview')).status).toBe(200);
  });
});

describe('per-route authorisation', () => {
  it('refuses every admin route without Access (403), and without a session (401)', async () => {
    const t = await adminTest();
    const listener = await inviteAndSignIn(t.deps);
    for (const [method, path, payload] of ROUTES) {
      const noAccess = await adminCall(t, method, path, { body: payload });
      expect(noAccess.status, `${method} ${path} without Access`).toBe(403);
      const noSession = await adminCall(t, method, path, { email: listener.email, body: payload });
      expect(noSession.status, `${method} ${path} without session`).toBe(401);
      // A member app bearer token is not an admin credential.
      const bearer = await adminCall(t, method, path, { email: listener.email, body: payload, headers: { authorization: `Bearer ${listener.token}` } });
      expect(bearer.status, `${method} ${path} with an app token`).toBe(401);
    }
  });

  it('a listener cannot obtain an admin session', async () => {
    const t = await adminTest();
    const listener = await inviteAndSignIn(t.deps);
    expect((await adminCall(t, 'POST', '/v1/admin/auth/start', { email: listener.email, body: {} })).status).toBe(202);
    expect(t.consoleSent).toHaveLength(0);
    expect((await adminCall(t, 'POST', '/v1/admin/auth/verify', { email: listener.email, body: { code: '123456' } })).status).toBe(401);
  });

  it('every authenticated route succeeds (2xx) for a signed-in admin with real data', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    const listener = await createMember(t.deps.db);
    const revoked = await createMember(t.deps.db, { status: 'revoked' });
    const promoted = await createMember(t.deps.db);
    const ready = (await seedBook(t.deps, { publish: false })).input;
    const published = (await seedBook(t.deps)).input;
    const announceable = (await seedBook(t.deps)).input;
    const coverId = `${unique('covered')}`;
    const cover = syntheticAudio(300, 9);
    const input = bookInput(coverId, { coverImage: { id: `${coverId}-cover`, contentType: 'image/png', bytes: 300 } });
    await createDraftBook(t.deps.db, input, t.deps.now());
    await uploadAsset(t.deps.db, t.deps.store, coverId, `${coverId}-cover`, cover, t.deps.now());
    const reqId = newId('req');
    await t.deps.db
      .prepare("INSERT INTO book_requests (id, member_id, title, author, note, dedupe_key, status, created_at, updated_at) VALUES (?, ?, 'T', 'A', '', ?, 'open', ?, ?)")
      .bind(reqId, listener.id, `t|a|${reqId}`, t.deps.now(), t.deps.now())
      .run();
    const invitation = await body<{ invitation: { id: string } }>(await as(t, a, 'POST', '/v1/admin/invitations', { body: { email: uniqueEmail() } }));
    const steps: [string, string, unknown?][] = [
      ['GET', '/v1/admin/overview'],
      ['GET', '/v1/admin/members'],
      ['POST', `/v1/admin/members/${listener.id}/revoke`, {}],
      ['POST', `/v1/admin/members/${revoked.id}/reinstate`, {}],
      ['POST', `/v1/admin/members/${promoted.id}/role`, { role: 'admin' }],
      ['GET', '/v1/admin/invitations'],
      ['POST', '/v1/admin/invitations', { email: uniqueEmail() }],
      ['POST', `/v1/admin/invitations/${invitation.invitation.id}/revoke`, {}],
      ['GET', '/v1/admin/books'],
      ['GET', `/v1/admin/books/${ready.id}`],
      ['PATCH', `/v1/admin/books/${ready.id}`, { title: 'Renamed' }],
      ['POST', `/v1/admin/books/${ready.id}/publish`, {}],
      ['POST', `/v1/admin/books/${published.id}/unpublish`, {}],
      ['GET', `/v1/admin/books/${coverId}/cover`],
      ['GET', '/v1/admin/requests'],
      ['PATCH', `/v1/admin/requests/${reqId}`, { status: 'planned', adminNote: 'Soon' }],
      ['GET', '/v1/admin/announcements'],
      ['GET', `/v1/admin/announcements/preview?bookIds=${announceable.id}`],
      ['POST', '/v1/admin/announcements', { bookIds: [announceable.id] }],
      ['GET', '/v1/admin/audit'],
    ];
    const covered = new Set<string>();
    let announcementId = '';
    for (const [method, path, payload] of steps) {
      const r = await as(t, a, method, path, { body: payload });
      expect(r.status, `${method} ${path} -> ${r.status} ${await r.clone().text()}`).toBeGreaterThanOrEqual(200);
      expect(r.status, `${method} ${path}`).toBeLessThan(300);
      if (path === '/v1/admin/announcements' && method === 'POST') announcementId = (await body<{ announcement: { id: string } }>(r)).announcement.id;
      covered.add(`${method} ${path.replace(/\?.*$/, '').replace(/\/(mem|inv|req|ann)_[A-Za-z0-9_-]+/g, '/$1_x').replace(/\/books\/[^/]+/, '/books/b1')}`);
    }
    expect((await as(t, a, 'POST', `/v1/admin/announcements/${announcementId}/send`, { body: {} })).status).toBe(200);
    covered.add('POST /v1/admin/announcements/ann_x/send');
    await t.deps.db
      .prepare("UPDATE announcement_recipients SET status = 'unknown', attempt_started_at = ? WHERE announcement_id = ? AND member_id = ?")
      .bind(t.deps.now(), announcementId, a.id)
      .run();
    expect((await as(t, a, 'POST', `/v1/admin/announcements/${announcementId}/unknown`, { body: { action: 'mark_done' } })).status).toBe(200);
    covered.add('POST /v1/admin/announcements/ann_x/unknown');
    // Every route in the authorisation table above was exercised successfully here.
    for (const [method, path] of ROUTES) expect(covered, `${method} ${path}`).toContain(`${method} ${path.replace(/\?.*$/, '')}`);
  });
});

describe('self-lockout guards', () => {
  it('refuses revoking or demoting yourself', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    for (const [path, payload] of [[`/v1/admin/members/${a.id}/revoke`, {}], [`/v1/admin/members/${a.id}/role`, { role: 'listener' }]] as const) {
      const r = await as(t, a, 'POST', path, { body: payload });
      expect([r.status, await r.json()]).toEqual([409, { error: 'cannot_change_self' }]);
    }
    expect(await t.deps.db.prepare('SELECT role, status FROM members WHERE id = ?').bind(a.id).first()).toEqual({ role: 'admin', status: 'active' });
  });

  it('never removes the last active admin, atomically, and writes no audit row or sign-out when refused', async () => {
    const t = await adminTest();
    const target = await createMember(t.deps.db, { role: 'admin' });
    const session = await inviteAndSignIn(t.deps);
    await onlyAdmins(t.deps.db, [target.id], async () => {
      const now = t.deps.now();
      expect(await revokeMember(t.deps.db, target.id, now, { actor: 'mem_test', keepAnotherActiveAdmin: true })).toBe(false);
      expect(await setRole(t.deps.db, target.id, 'listener', now, { actor: 'mem_test', keepAnotherActiveAdmin: true })).toBe(false);
      expect(await t.deps.db.prepare('SELECT role, status FROM members WHERE id = ?').bind(target.id).first()).toEqual({ role: 'admin', status: 'active' });
      expect(await t.deps.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE subject = ? AND actor = 'mem_test'").bind(target.id).first()).toEqual({ n: 0 });
      // Unguarded operator calls keep their old behaviour for other members.
      expect(await revokeMember(t.deps.db, session.memberId, now, { keepAnotherActiveAdmin: true })).toBe(true);
    });
  });

  it('two admins demoting each other at once cannot leave zero admins', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    const b = await signInAdmin(t);
    await onlyAdmins(t.deps.db, [a.id, b.id], async () => {
      const [ra, rb] = await Promise.all([
        as(t, a, 'POST', `/v1/admin/members/${b.id}/role`, { body: { role: 'listener' } }),
        as(t, b, 'POST', `/v1/admin/members/${a.id}/revoke`),
      ]);
      const statuses = [ra.status, rb.status].sort();
      expect(statuses[0]).toBe(200);
      expect([401, 409]).toContain(statuses[1]);
      const remaining = await t.deps.db.prepare("SELECT COUNT(*) AS n FROM members WHERE id IN (?, ?) AND role = 'admin' AND status = 'active'").bind(a.id, b.id).first<{ n: number }>();
      expect(remaining!.n).toBe(1);
    });
  });
});

describe('loopback local/test opt-out (ADMIN_ACCESS=none)', () => {
  it('runs without an Access token only on the loopback admin origin, with a typed email', async () => {
    const t = await adminTest({ ADMIN_ORIGIN: 'http://127.0.0.1:8787', ADMIN_ACCESS: 'none' });
    const admin = await createMember(t.deps.db, { role: 'admin' });
    const host = '127.0.0.1:8787';
    expect(await body(await adminCall(t, 'GET', '/v1/admin/session', { host }))).toMatchObject({ signedIn: false, accessIdentity: null, accessMode: 'none-local-only' });
    expect((await adminCall(t, 'POST', '/v1/admin/auth/start', { host, body: {} })).status).toBe(400);
    expect((await adminCall(t, 'POST', '/v1/admin/auth/start', { host, body: { email: admin.email } })).status).toBe(202);
    const code = (t.consoleSent[0] as { code: string }).code;
    const verified = await adminCall(t, 'POST', '/v1/admin/auth/verify', { host, body: { email: admin.email, code } });
    expect(verified.status).toBe(200);
    const cookie = cookieFrom(verified);
    expect((await adminCall(t, 'GET', '/v1/admin/overview', { host, cookie })).status).toBe(200);
    // localhost:8787 is a different origin: it is the member API there, and admin paths are 404.
    expect((await adminCall(t, 'GET', '/v1/admin/overview', { host: 'localhost:8787', cookie })).status).toBe(404);
    expect(t.jwks.calls).toHaveLength(0);
  });

  it('is not reachable on the configured Access host name', async () => {
    const t = await adminTest();
    expect(ADMIN_HOST).not.toMatch(/127\.0\.0\.1|localhost/);
    expect((await adminCall(t, 'GET', '/v1/admin/session')).status).toBe(403);
  });
});
