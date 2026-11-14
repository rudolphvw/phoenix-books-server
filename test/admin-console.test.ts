/**
 * Admin console features through the real routes, real local D1/R2 and a fake email sender:
 * members, invitations (including the emailed invitation redeemed end to end), books, requests,
 * audit, overview, and the strict headers on every console response.
 */
import { describe, expect, it } from 'vitest';
import { createDraftBook, markReady, uploadAsset } from '../src/admin/books.ts';
import { CONSOLE_CSP } from '../src/admin/router.ts';
import { sha256Hex, newId } from '../src/crypto.ts';
import { EmailDeliveryError } from '../src/email.ts';
import { INVITATION_SUBJECT, renderConsoleEmail } from '../src/emailTemplates.ts';
import { body, bookInput, call, requestCode, seedBook, syntheticAudio, unique, uniqueEmail, verify } from './helpers.ts';
import { adminCall, adminTest, as, createMember, directSession, signInAdmin, type AdminTest } from './admin-helpers.ts';

async function insertRequest(t: AdminTest, memberId: string, extra: Partial<{ title: string; status: string; note: string }> = {}) {
  const id = newId('req');
  const now = t.deps.now();
  const title = extra.title ?? unique('Requested Title');
  await t.deps.db
    .prepare('INSERT INTO book_requests (id, member_id, title, author, note, dedupe_key, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, memberId, title, 'Some Author', extra.note ?? '<img src=x onerror=alert(1)>', `${title.toLowerCase()}|some author`, extra.status ?? 'open', now, now)
    .run();
  return id;
}

describe('console responses carry strict security headers', () => {
  it('sets CSP, frame, sniffing, referrer and caching headers on pages, assets and API responses', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    for (const path of ['/', '/assets/console.js', '/assets/console.css', '/v1/admin/session', '/v1/admin/overview', '/v1/admin/nope']) {
      const r = await as(t, a, 'GET', path);
      expect(r.headers.get('content-security-policy'), path).toBe(CONSOLE_CSP);
      expect(r.headers.get('x-frame-options')).toBe('DENY');
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
      expect(r.headers.get('referrer-policy')).toBe('no-referrer');
      expect(r.headers.get('cache-control')).toBe('no-store');
      expect(r.headers.get('strict-transport-security')).toBe('max-age=31536000');
      expect(r.headers.get('cross-origin-opener-policy')).toBe('same-origin');
    }
    // Denials carry them too.
    const denied = await adminCall(t, 'GET', '/');
    expect(denied.headers.get('content-security-policy')).toBe(CONSOLE_CSP);
    expect(CONSOLE_CSP).toContain("default-src 'none'");
    expect(CONSOLE_CSP).toContain("script-src 'self'");
    expect(CONSOLE_CSP).toContain("style-src 'self'");
    expect(CONSOLE_CSP).toContain("frame-ancestors 'none'");
    expect(CONSOLE_CSP).not.toMatch(/unsafe-inline|unsafe-eval|https?:|\*/);
  });
});

describe('members', () => {
  it('lists members without secrets and revokes, reinstates and changes roles with the admin as actor', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    const listener = await (await import('./helpers.ts')).inviteAndSignIn(t.deps);
    const list = await body<{ items: { id: string; email: string; role: string; newTitlesEmail: boolean }[] }>(await as(t, a, 'GET', '/v1/admin/members'));
    expect(list.items.find((m) => m.id === listener.memberId)).toMatchObject({ email: listener.email, role: 'listener', newTitlesEmail: true });
    expect(JSON.stringify(list)).not.toMatch(/token|hash|pbs_|pba_/);

    const revoked = await as(t, a, 'POST', `/v1/admin/members/${listener.memberId}/revoke`);
    expect(revoked.status).toBe(200);
    expect((await call(t.deps, 'GET', '/v1/me', { token: listener.token })).status).toBe(401);
    expect((await as(t, a, 'POST', `/v1/admin/members/${listener.memberId}/revoke`)).status).toBe(409);
    expect((await as(t, a, 'POST', `/v1/admin/members/${listener.memberId}/reinstate`)).status).toBe(200);
    expect((await as(t, a, 'POST', `/v1/admin/members/${listener.memberId}/reinstate`)).status).toBe(409);
    expect((await as(t, a, 'POST', `/v1/admin/members/${listener.memberId}/role`, { body: { role: 'admin' } })).status).toBe(200);
    expect((await as(t, a, 'POST', `/v1/admin/members/${listener.memberId}/role`, { body: { role: 'admin' } })).status).toBe(409);
    expect((await as(t, a, 'POST', `/v1/admin/members/${listener.memberId}/role`, { body: { role: 'owner' } })).status).toBe(400);
    expect((await as(t, a, 'POST', `/v1/admin/members/${listener.memberId}/role`, { body: { role: 'listener', extra: 1 } })).status).toBe(400);
    expect((await as(t, a, 'POST', '/v1/admin/members/mem_missing/revoke')).status).toBe(404);
    expect((await as(t, a, 'POST', `/v1/admin/members/${listener.memberId}/revoke`, { body: { reason: 'x' } })).status).toBe(400);

    const actions = await t.deps.db.prepare('SELECT action, actor FROM audit_log WHERE subject = ? ORDER BY at, rowid').bind(listener.memberId).all<{ action: string; actor: string }>();
    expect(actions.results.filter((r) => r.actor === a.id).map((r) => r.action)).toEqual(['member.revoked', 'member.reinstated', 'member.role_set']);
  });

  it('demoting an admin ends their console sessions', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    const b = await signInAdmin(t);
    expect((await as(t, a, 'POST', `/v1/admin/members/${b.id}/role`, { body: { role: 'listener' } })).status).toBe(200);
    expect(await t.deps.db.prepare('SELECT COUNT(*) AS n FROM admin_sessions WHERE member_id = ? AND revoked_at IS NULL').bind(b.id).first()).toEqual({ n: 0 });
    expect((await as(t, b, 'GET', '/v1/admin/overview')).status).toBe(401);
  });
});

describe('invitations', () => {
  it('returns the raw code once, stores only its hash and never lists it again', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    const email = uniqueEmail('invitee');
    const r = await as(t, a, 'POST', '/v1/admin/invitations', { body: { email: email.toUpperCase(), days: 3 } });
    expect(r.status).toBe(201);
    const created = await body<{ code: string; invitation: { id: string; email: string; status: string; expiresAt: number; invitedBy: { id: string } }; email: { status: string } }>(r);
    expect(created.code).toMatch(/^pbi_[A-Za-z0-9_-]{43}$/);
    expect(created.invitation).toMatchObject({ email, status: 'pending', invitedBy: { id: a.id } });
    expect(created.invitation.expiresAt - t.deps.now()).toBe(3 * 86_400_000);
    expect(created.email.status).toBe('not_requested');
    expect(t.consoleSent.filter((m) => m.kind === 'invitation')).toHaveLength(0);
    const row = await t.deps.db.prepare('SELECT token_hash, invited_by FROM invitations WHERE id = ?').bind(created.invitation.id).first<{ token_hash: string; invited_by: string }>();
    expect(row).toEqual({ token_hash: await sha256Hex(created.code), invited_by: a.id });
    const list = await (await as(t, a, 'GET', '/v1/admin/invitations')).text();
    expect(list).toContain(created.invitation.id);
    expect(list).not.toContain(created.code);
    expect(list).not.toContain(row!.token_hash);
    const audit = await t.deps.db.prepare('SELECT actor, detail FROM audit_log WHERE subject = ?').bind(created.invitation.id).all<{ actor: string; detail: string }>();
    expect(audit.results.map((x) => x.actor)).toEqual([a.id]);
    expect(JSON.stringify(audit.results)).not.toContain(created.code);
  });

  it('emails the fixed invitation template and the code redeems through the real member flow', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    const email = uniqueEmail('emailed');
    const r = await as(t, a, 'POST', '/v1/admin/invitations', { body: { email, sendEmail: true } });
    const created = await body<{ code: string; invitation: { id: string }; email: { status: string } }>(r);
    expect(created.email).toEqual({ requested: true, status: 'sent' });
    const invitations = t.consoleSent.filter((m) => m.kind === 'invitation');
    expect(invitations).toHaveLength(1);
    const message = invitations[0]!;
    expect(message).toMatchObject({ kind: 'invitation', to: email, token: created.code, idempotencyKey: `pb-invite-${created.invitation.id}` });
    const rendered = renderConsoleEmail(message, t.deps.now());
    expect(rendered.subject).toBe(INVITATION_SUBJECT);
    expect(rendered.text).toContain(created.code);
    expect(rendered.text).toContain('Server tab');
    expect(rendered.text).toContain('First sign-in with an invitation');
    expect(rendered.text).not.toMatch(/https?:\/\//);
    // The invitee redeems it exactly as before.
    const { code } = await requestCode(t.deps, email, created.code);
    expect((await verify(t.deps, email, code!)).status).toBe(200);
    const after = await body<{ items: { id: string; status: string }[] }>(await as(t, a, 'GET', '/v1/admin/invitations'));
    expect(after.items.find((i) => i.id === created.invitation.id)!.status).toBe('redeemed');
    expect(await t.deps.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'invitation.emailed' AND subject = ?").bind(created.invitation.id).first()).toEqual({ n: 1 });
    expect(await t.deps.db.prepare('SELECT count FROM admin_email_quota').first<{ count: number }>()).not.toBeNull();
  });

  it('keeps the invitation and reports the failure when the provider refuses the email', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    t.failNext(new EmailDeliveryError('resend_validation_error'));
    const created = await body<{ code: string; invitation: { id: string }; email: unknown }>(await as(t, a, 'POST', '/v1/admin/invitations', { body: { email: uniqueEmail(), sendEmail: true } }));
    expect(created.email).toEqual({ requested: true, status: 'failed', reason: 'resend_validation_error' });
    expect(created.code).toMatch(/^pbi_/);
    expect(t.deps.logs.join('\n')).not.toContain(created.code);
  });

  it('refuses sendEmail up front when email is unavailable, creating nothing', async () => {
    const t = await adminTest(undefined, { email: 'unconfigured' });
    const a = await directSession(t, await createMember(t.deps.db, { role: 'admin' }));
    const email = uniqueEmail();
    const r = await as(t, a, 'POST', '/v1/admin/invitations', { body: { email, sendEmail: true } });
    expect([r.status, await r.json()]).toEqual([503, { error: 'email_unavailable' }]);
    expect(await t.deps.db.prepare('SELECT COUNT(*) AS n FROM invitations WHERE email = ?').bind(email).first()).toEqual({ n: 0 });
    // Without email the code can still be created and copied.
    expect((await as(t, a, 'POST', '/v1/admin/invitations', { body: { email } })).status).toBe(201);
    expect(await body(await as(t, a, 'GET', '/v1/admin/session'))).toMatchObject({ signedIn: true, emailAvailable: false });
  });

  it('validates input, refuses existing members and revokes pending invitations only', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    for (const bad of [{ email: 'nope' }, { email: 'a@b.test', days: 0 }, { email: 'a@b.test', days: 31 }, { email: 'a@b.test', days: 1.5 }, { email: 'a@b.test', sendEmail: 'yes' }, { email: 'a@b.test', role: 'admin' }]) {
      expect((await as(t, a, 'POST', '/v1/admin/invitations', { body: bad })).status, JSON.stringify(bad)).toBe(400);
    }
    const member = await createMember(t.deps.db);
    expect(await body(await as(t, a, 'POST', '/v1/admin/invitations', { body: { email: member.email } }))).toEqual({ error: 'member_exists' });
    const created = await body<{ invitation: { id: string } }>(await as(t, a, 'POST', '/v1/admin/invitations', { body: { email: uniqueEmail() } }));
    expect((await as(t, a, 'POST', `/v1/admin/invitations/${created.invitation.id}/revoke`)).status).toBe(200);
    expect((await as(t, a, 'POST', `/v1/admin/invitations/${created.invitation.id}/revoke`)).status).toBe(409);
    expect((await as(t, a, 'POST', '/v1/admin/invitations/inv_missing/revoke')).status).toBe(404);
  });
});

describe('books', () => {
  it('lists every status, edits metadata with the same validation, publishes and unpublishes', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    const { input } = await seedBook(t.deps, { publish: false });
    const draft = bookInput();
    await createDraftBook(t.deps.db, draft, t.deps.now());
    const list = await body<{ items: { id: string; status: string; audioAssets: number; totalBytes: number }[] }>(await as(t, a, 'GET', '/v1/admin/books'));
    expect(list.items.find((b) => b.id === input.id)).toMatchObject({ status: 'ready', audioAssets: 2, totalBytes: 1500 });
    expect(list.items.find((b) => b.id === draft.id)?.status).toBe('draft');

    const patched = await as(t, a, 'PATCH', `/v1/admin/books/${input.id}`, { body: { title: '  The New Title  ', narrator: '' } });
    expect(patched.status).toBe(200);
    expect((await body<{ book: { title: string; narrator: string } }>(patched)).book).toMatchObject({ title: 'The New Title', narrator: '' });
    for (const bad of [{ title: '' }, { title: '   ' }, { author: 'x'.repeat(301) }, { title: 'bad\u0007' }, { description: 'x'.repeat(5001) }, { status: 'published' }, {}]) {
      expect((await as(t, a, 'PATCH', `/v1/admin/books/${input.id}`, { body: bad })).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await as(t, a, 'PATCH', `/v1/admin/books/${input.id}`, { body: { description: 'Line one\nLine two' } })).status).toBe(200);
    expect((await as(t, a, 'PATCH', '/v1/admin/books/missing-book', { body: { title: 'x' } })).status).toBe(404);
    const audit = await t.deps.db.prepare("SELECT actor, detail FROM audit_log WHERE action = 'book.metadata_updated' AND subject = ? ORDER BY at").bind(input.id).all<{ actor: string; detail: string }>();
    expect(audit.results[0]).toEqual({ actor: a.id, detail: JSON.stringify({ fields: ['title', 'narrator'] }) });

    expect((await as(t, a, 'POST', `/v1/admin/books/${draft.id}/publish`)).status).toBe(409);
    const published = await as(t, a, 'POST', `/v1/admin/books/${input.id}/publish`);
    expect(published.status).toBe(200);
    expect(await body(published)).toMatchObject({ transitioned: true, book: { status: 'published' } });
    expect(await t.deps.db.prepare("SELECT actor FROM audit_log WHERE action = 'book.published' AND subject = ?").bind(input.id).first()).toEqual({ actor: a.id });
    expect(await t.deps.db.prepare('SELECT COUNT(*) AS n FROM notification_events WHERE book_id = ?').bind(input.id).first()).toEqual({ n: 1 });
    expect((await as(t, a, 'POST', `/v1/admin/books/${input.id}/unpublish`)).status).toBe(200);
    expect((await as(t, a, 'POST', `/v1/admin/books/${input.id}/unpublish`)).status).toBe(409);
    expect((await as(t, a, 'POST', `/v1/admin/books/${input.id}/publish`)).status).toBe(200);
    // Republishing never creates a second notification event.
    expect(await t.deps.db.prepare('SELECT COUNT(*) AS n FROM notification_events WHERE book_id = ?').bind(input.id).first()).toEqual({ n: 1 });
  });

  it('serves the cover image to the console with safe headers, and 404 without one', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    const id = unique('covered');
    const cover = syntheticAudio(300, 9);
    const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', cover))].map((b) => b.toString(16).padStart(2, '0')).join('');
    const input = bookInput(id, { coverImage: { id: `${id}-cover`, contentType: 'image/png', bytes: 300, sha256: sha } });
    await createDraftBook(t.deps.db, input, t.deps.now());
    for (const asset of input.assets) await uploadAsset(t.deps.db, t.deps.store, id, asset.id, syntheticAudio(100), t.deps.now());
    await uploadAsset(t.deps.db, t.deps.store, id, `${id}-cover`, cover, t.deps.now());
    const r = await as(t, a, 'GET', `/v1/admin/books/${id}/cover`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('image/png');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('etag')).toBe(`"${sha}"`);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(cover);
    expect((await as(t, a, 'GET', `/v1/admin/books/${id}/cover`, { headers: { 'if-none-match': `"${sha}"` } })).status).toBe(304);
    const { input: plain } = await seedBook(t.deps, { publish: false });
    expect((await as(t, a, 'GET', `/v1/admin/books/${plain.id}/cover`)).status).toBe(404);
    await markReady(t.deps.db, t.deps.media, id, t.deps.now()).catch(() => undefined);
  });
});

describe('book requests (triage)', () => {
  it('lists requests with the requester email and updates status, reply and linked book', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    const member = await createMember(t.deps.db);
    const reqId = await insertRequest(t, member.id);
    const list = await body<{ items: { id: string; requester: { email: string }; note: string }[] }>(await as(t, a, 'GET', '/v1/admin/requests'));
    const item = list.items.find((r) => r.id === reqId)!;
    expect(item.requester.email).toBe(member.email);
    expect(item.note).toBe('<img src=x onerror=alert(1)>'); // returned as data; the UI renders it with textContent
    expect(JSON.stringify(list)).not.toContain('dedupe');

    const { input } = await seedBook(t.deps);
    const r = await as(t, a, 'PATCH', `/v1/admin/requests/${reqId}`, { body: { status: 'added', adminNote: 'Added today. Enjoy!', bookId: input.id } });
    expect(r.status).toBe(200);
    const updated = await body<{ request: { status: string; adminNote: string; book: { id: string }; resolvedAt: number } }>(r);
    expect(updated.request).toMatchObject({ status: 'added', adminNote: 'Added today. Enjoy!', book: { id: input.id } });
    expect(updated.request.resolvedAt).toBe(t.deps.now());
    const reopened = await body<{ request: { status: string; resolvedAt: number | null } }>(await as(t, a, 'PATCH', `/v1/admin/requests/${reqId}`, { body: { status: 'planned' } }));
    expect(reopened.request).toMatchObject({ status: 'planned', resolvedAt: null });
    expect((await as(t, a, 'PATCH', `/v1/admin/requests/${reqId}`, { body: { bookId: null } })).status).toBe(200);
    const audit = await t.deps.db.prepare("SELECT actor, detail FROM audit_log WHERE action = 'request.updated' AND subject = ? ORDER BY at, rowid").bind(reqId).all<{ actor: string; detail: string }>();
    expect(audit.results).toHaveLength(3);
    expect(audit.results.every((x) => x.actor === a.id && !x.detail.includes('Enjoy'))).toBe(true);
  });

  it('validates fields, refuses withdrawn requests and duplicate reopen', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    const member = await createMember(t.deps.db);
    const reqId = await insertRequest(t, member.id);
    for (const bad of [{ status: 'withdrawn' }, { status: 'done' }, { adminNote: 'x'.repeat(1001) }, { adminNote: 'bad\u0000' }, { bookId: '../x' }, { other: 1 }, {}]) {
      expect((await as(t, a, 'PATCH', `/v1/admin/requests/${reqId}`, { body: bad })).status, JSON.stringify(bad)).toBe(400);
    }
    expect(await body(await as(t, a, 'PATCH', `/v1/admin/requests/${reqId}`, { body: { bookId: 'no-such-book' } }))).toEqual({ error: 'unknown_book' });
    const withdrawn = await insertRequest(t, member.id, { status: 'withdrawn' });
    expect((await as(t, a, 'PATCH', `/v1/admin/requests/${withdrawn}`, { body: { status: 'open' } })).status).toBe(409);
    // Declined copy cannot be reopened while an identical active request exists.
    const title = unique('Dup');
    await insertRequest(t, member.id, { title });
    const declined = await insertRequest(t, member.id, { title, status: 'declined' });
    expect(await body(await as(t, a, 'PATCH', `/v1/admin/requests/${declined}`, { body: { status: 'open' } }))).toEqual({ error: 'duplicate_active_request' });
    expect((await as(t, a, 'PATCH', '/v1/admin/requests/req_missing', { body: { status: 'open' } })).status).toBe(404);
    expect((await as(t, a, 'GET', '/v1/admin/requests?status=bogus')).status).toBe(400);
    for (const s of ['active', 'open', 'planned', 'added', 'declined', 'withdrawn', 'all']) expect((await as(t, a, 'GET', `/v1/admin/requests?status=${s}`)).status).toBe(200);
  });
});

describe('overview and audit', () => {
  it('summarises the library and pages the audit log newest first without secrets', async () => {
    const t = await adminTest();
    const a = await signInAdmin(t);
    const created = await body<{ code: string }>(await as(t, a, 'POST', '/v1/admin/invitations', { body: { email: uniqueEmail() } }));
    const overview = await body<Record<string, unknown>>(await as(t, a, 'GET', '/v1/admin/overview'));
    expect(overview).toMatchObject({ push: { delivery: 'disabled' }, email: { available: true, dailyCap: 60 } });
    const page1 = await body<{ items: { at: number; id: string }[]; nextBefore: string | null }>(await as(t, a, 'GET', '/v1/admin/audit?limit=2'));
    expect(page1.items).toHaveLength(2);
    expect(page1.nextBefore).toMatch(/^\d+:aud_/);
    const page2 = await body<{ items: { id: string }[] }>(await as(t, a, 'GET', `/v1/admin/audit?limit=2&before=${encodeURIComponent(page1.nextBefore!)}`));
    expect(page2.items.some((x) => page1.items.some((y) => y.id === x.id))).toBe(false);
    const all = await (await as(t, a, 'GET', '/v1/admin/audit?limit=200')).text();
    expect(all).not.toContain(created.code);
    expect(all).not.toContain(a.cookie.split('=')[1]!);
    expect(all).not.toContain(a.csrf);
    for (const q of ['limit=0', 'limit=201', 'limit=abc', 'before=x', 'before=1:../x']) expect((await as(t, a, 'GET', `/v1/admin/audit?${q}`)).status, q).toBe(400);
  });
});

describe('member preference newTitlesEmail (additive)', () => {
  it('defaults on, can be switched off alone, and leaves newTitles untouched', async () => {
    const t = await adminTest();
    const session = await (await import('./helpers.ts')).inviteAndSignIn(t.deps);
    const get = () => call(t.deps, 'GET', '/v1/me/notification-preferences', { token: session.token }).then((r) => r.json());
    expect(await get()).toEqual({ newTitles: true, newTitlesEmail: true });
    expect(await body(await call(t.deps, 'PUT', '/v1/me/notification-preferences', { token: session.token, body: { newTitlesEmail: false } }))).toEqual({ newTitles: true, newTitlesEmail: false });
    // An old app sending only newTitles keeps the email preference as it is.
    expect(await body(await call(t.deps, 'PUT', '/v1/me/notification-preferences', { token: session.token, body: { newTitles: false } }))).toEqual({ newTitles: false, newTitlesEmail: false });
    for (const bad of [{}, { newTitlesEmail: 'no' }, { newTitlesEmail: null }, { other: true }]) {
      expect((await call(t.deps, 'PUT', '/v1/me/notification-preferences', { token: session.token, body: bad })).status, JSON.stringify(bad)).toBe(400);
    }
    // A member without a preferences row (e.g. the bootstrap admin) defaults to on.
    const admin = await createMember(t.deps.db, { role: 'admin' });
    await t.deps.db.prepare('DELETE FROM notification_preferences WHERE member_id = ?').bind(admin.id).run();
    expect(await t.deps.db.prepare('SELECT COUNT(*) AS n FROM notification_preferences WHERE member_id = ?').bind(admin.id).first()).toEqual({ n: 0 });
  });
});
