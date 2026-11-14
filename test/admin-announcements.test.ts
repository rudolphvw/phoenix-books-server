/**
 * "Notify people": digest announcements with a Resend-like fake provider and real local D1.
 * Covers recipients, idempotent creation, per (member, book) at most once, sliced sending under
 * the per-invocation budget (counted by a test double), multi-day sending, ambiguous provider
 * outcomes (retry with the frozen payload inside the dedup window, otherwise "unknown"),
 * fencing of the completion record, partial failure and resume.
 */
import { describe, expect, it } from 'vitest';
import { ADMIN_DAILY_EMAIL_CAP, INVOCATION_BUDGET, PROCESS_SLICE, SEND_LEASE_MS, SEND_SLICE } from '../src/admin/announcements.ts';
import { AccessKeyCache } from '../src/admin/access.ts';
import { EmailDeliveryError, type ConsoleEmail } from '../src/email.ts';
import { renderConsoleEmail, NEW_TITLES_SUBJECT } from '../src/emailTemplates.ts';
import { body, seedBook } from './helpers.ts';
import { adminTest, as, counting, createMember, directSession, signInAdmin, type AdminSession, type AdminTest } from './admin-helpers.ts';

type State = { id: string; counts: Record<string, number>; completedAt: number | null; recipientCount: number; expectedDays: number };
type Result = { announcement: State; sentThisCall: number; processedThisCall: number; stoppedBecause: string; duplicate?: boolean };

/** Keeps only `keep` as active members for the duration of a test (restores the rest). */
async function onlyMembers<T>(t: AdminTest, keep: string[], work: () => Promise<T>): Promise<T> {
  const others = (await t.deps.db.prepare("SELECT id FROM members WHERE status = 'active'").all<{ id: string }>()).results.map((r) => r.id).filter((id) => !keep.includes(id));
  for (const id of others) await t.deps.db.prepare("UPDATE members SET status = 'revoked' WHERE id = ?").bind(id).run();
  try {
    return await work();
  } finally {
    for (const id of others) await t.deps.db.prepare("UPDATE members SET status = 'active' WHERE id = ?").bind(id).run();
  }
}

const digests = (t: AdminTest) => t.consoleSent.filter((m): m is Extract<ConsoleEmail, { kind: 'new_titles' }> => m.kind === 'new_titles');

async function setup(opts: Parameters<typeof adminTest>[1] = {}) {
  const t = await adminTest(undefined, opts);
  const a = await signInAdmin(t);
  return { t, a };
}

async function create(t: AdminTest, a: AdminSession, bookIds: string[]) {
  return as(t, a, 'POST', '/v1/admin/announcements', { body: { bookIds } });
}

async function send(t: AdminTest, a: AdminSession, id: string, payload: Record<string, unknown> = {}): Promise<Result> {
  const r = await as(t, a, 'POST', `/v1/admin/announcements/${id}/send`, { body: payload });
  expect(r.status, await r.clone().text()).toBe(200);
  return body<Result>(r);
}

/** What the console does: create once, then call "send next slice" while there is more. */
async function announce(t: AdminTest, a: AdminSession, bookIds: string[]): Promise<{ id: string; slices: Result[] }> {
  const r = await create(t, a, bookIds);
  expect(r.status, await r.clone().text()).toBe(201);
  const id = (await body<{ announcement: State }>(r)).announcement.id;
  const slices: Result[] = [];
  for (let i = 0; i < 20; i++) {
    const s = await send(t, a, id);
    slices.push(s);
    if (s.stoppedBecause !== 'batch_limit') break;
  }
  return { id, slices };
}

describe('announcements', () => {
  it('emails one digest to each opted-in active member, records every (member, book) and completes', async () => {
    const { t, a } = await setup();
    const on1 = await createMember(t.deps.db);
    const on2 = await createMember(t.deps.db);
    const off = await createMember(t.deps.db, { emailPref: false });
    const revoked = await createMember(t.deps.db, { status: 'revoked' });
    const b1 = (await seedBook(t.deps, { title: 'First ‮Title\nInjected: header', author: 'Ann Author' })).input;
    const b2 = (await seedBook(t.deps, { title: 'Second Title', author: 'Bo Writer' })).input;
    const draft = (await seedBook(t.deps, { publish: false })).input;
    await onlyMembers(t, [a.id, on1.id, on2.id, off.id, revoked.id], async () => {
      const list = await body<{ unannounced: { id: string }[]; recipients: number; expectedDays: number }>(await as(t, a, 'GET', '/v1/admin/announcements'));
      expect(list.unannounced.map((b) => b.id)).toEqual(expect.arrayContaining([b1.id, b2.id]));
      expect(list.unannounced.map((b) => b.id)).not.toContain(draft.id);
      expect(list).toMatchObject({ recipients: 3, expectedDays: 1 });

      const preview = await body<{ subject: string; text: string }>(await as(t, a, 'GET', `/v1/admin/announcements/preview?bookIds=${b1.id},${b2.id}`));
      expect(preview.subject).toBe(NEW_TITLES_SUBJECT);
      expect(preview.text).toContain('- Second Title, by Bo Writer');
      expect(preview.text).not.toMatch(/‮|\nInjected/);

      const created = await create(t, a, [b1.id, b2.id]);
      expect(created.status).toBe(201);
      expect(digests(t)).toHaveLength(0); // creation sends nothing
      const id = (await body<{ announcement: State }>(created)).announcement.id;
      const result = await send(t, a, id);
      expect(result.stoppedBecause).toBe('complete');
      expect(result.announcement).toMatchObject({ recipientCount: 3, counts: { sent: 3, failed: 0, pending: 0, unknown: 0 } });
      expect(result.announcement.completedAt).not.toBeNull();
      const sent = digests(t);
      expect(sent.map((m) => m.to).sort()).toEqual([a.email, on1.email, on2.email].sort());
      for (const m of sent) {
        expect(m.titles.map((x) => x.title)).toEqual([b1.title, b2.title]);
        expect(m.idempotencyKey).toMatch(/^pb-ann-ann_[A-Za-z0-9_-]+-mem_[A-Za-z0-9_-]+-clm_[A-Za-z0-9_-]+$/);
        expect(renderConsoleEmail(m, t.deps.now()).text.split('\n').some((line) => line.startsWith('Injected'))).toBe(false);
      }
      expect(await t.deps.db.prepare("SELECT COUNT(*) AS n FROM member_book_announcements WHERE book_id IN (?, ?) AND state = 'delivered'").bind(b1.id, b2.id).first()).toEqual({ n: 6 });
      const audit = await t.deps.db.prepare('SELECT action, actor FROM audit_log WHERE subject = ? ORDER BY at, rowid').bind(id).all<{ action: string; actor: string }>();
      expect(audit.results).toEqual([{ action: 'announcement.created', actor: a.id }, { action: 'announcement.completed', actor: a.id }]);
    });
  });

  it('is idempotent: retrying creation returns the same announcement, and a book is never announced twice', async () => {
    const { t, a } = await setup();
    const m = await createMember(t.deps.db);
    const b1 = (await seedBook(t.deps)).input;
    const b2 = (await seedBook(t.deps)).input;
    await onlyMembers(t, [a.id, m.id], async () => {
      const first = await announce(t, a, [b1.id]);
      const retry = await body<{ announcement: State; duplicate: boolean }>(await create(t, a, [b1.id]));
      expect(retry).toMatchObject({ duplicate: true, announcement: { id: first.id } });
      expect((await send(t, a, first.id)).sentThisCall).toBe(0);
      expect(digests(t)).toHaveLength(2);
      const mixed = await create(t, a, [b1.id, b2.id]);
      expect([mixed.status, await mixed.json()]).toEqual([409, { error: 'already_announced', bookIds: [b1.id] }]);
      const [x, y] = await Promise.all([create(t, a, [b2.id]), create(t, a, [b2.id])]);
      expect([x.status, y.status].every((s) => s === 201 || s === 409)).toBe(true);
      expect(await t.deps.db.prepare('SELECT COUNT(DISTINCT announcement_id) AS n FROM announcement_books WHERE book_id = ?').bind(b2.id).first()).toEqual({ n: 1 });
    });
  });

  it('refuses unpublished books, bad input, no recipients and an unconfigured email transport', async () => {
    const { t, a } = await setup();
    const draft = (await seedBook(t.deps, { publish: false })).input;
    const book = (await seedBook(t.deps)).input;
    expect(await body(await create(t, a, [draft.id]))).toEqual({ error: 'book_not_published', bookIds: [draft.id] });
    for (const bad of [[], [book.id, book.id], ['../x'], Array.from({ length: 21 }, (_, i) => `b${i}`), 'b1']) {
      expect((await as(t, a, 'POST', '/v1/admin/announcements', { body: { bookIds: bad } })).status, JSON.stringify(bad)).toBe(400);
    }
    await onlyMembers(t, [a.id], async () => {
      await t.deps.db.prepare('UPDATE notification_preferences SET new_titles_email = 0 WHERE member_id = ?').bind(a.id).run();
      expect(await body(await create(t, a, [book.id]))).toEqual({ error: 'no_recipients' });
    });
    expect((await as(t, a, 'POST', '/v1/admin/announcements/ann_missing/send')).status).toBe(404);
    const off = await adminTest(undefined, { email: 'unconfigured' });
    const s = await directSession(off, await createMember(off.deps.db, { role: 'admin' }));
    expect(await body(await as(off, s, 'POST', '/v1/admin/announcements', { body: { bookIds: [book.id] } }))).toEqual({ error: 'email_unavailable' });
  });

  it('a definite refusal fails the recipient (no ledger rows); "retry failed" is a fresh attempt with current data', async () => {
    const { t, a } = await setup();
    const members = [await createMember(t.deps.db), await createMember(t.deps.db)];
    const book = (await seedBook(t.deps)).input;
    await onlyMembers(t, [a.id, ...members.map((m) => m.id)], async () => {
      const id = (await body<{ announcement: State }>(await create(t, a, [book.id]))).announcement.id;
      t.failNext(new EmailDeliveryError('resend_validation_error', false));
      const first = await send(t, a, id);
      expect(first.announcement.counts).toMatchObject({ sent: 2, failed: 1, unknown: 0, pending: 0 });
      const failed = await t.deps.db.prepare("SELECT member_id FROM announcement_recipients WHERE announcement_id = ? AND status = 'failed'").bind(id).first<{ member_id: string }>();
      expect(await t.deps.db.prepare('SELECT COUNT(*) AS n FROM member_book_announcements WHERE member_id = ?').bind(failed!.member_id).first()).toEqual({ n: 0 });
      // Not retried automatically:
      expect((await send(t, a, id)).sentThisCall).toBe(0);
      await t.deps.db.prepare("UPDATE books SET title = 'Retitled' WHERE id = ?").bind(book.id).run();
      const retried = await send(t, a, id, { retryFailed: true });
      expect(retried.announcement.counts).toMatchObject({ sent: 3, failed: 0 });
      const calls = t.providerCalls.filter((m) => m.kind === 'new_titles') as Extract<ConsoleEmail, { kind: 'new_titles' }>[];
      expect(calls).toHaveLength(4);
      expect(calls[3]!.titles[0]!.title).toBe('Retitled'); // current data, not a replay
      expect(calls[3]!.idempotencyKey).not.toBe(calls.find((c) => c.to === calls[3]!.to)!.idempotencyKey);
    });
  });

  it('a provider rate limit marks that recipient unknown, stops the run, and is never retried automatically', async () => {
    const { t, a } = await setup();
    const members = [await createMember(t.deps.db), await createMember(t.deps.db)];
    const book = (await seedBook(t.deps)).input;
    await onlyMembers(t, [a.id, ...members.map((m) => m.id)], async () => {
      const id = (await body<{ announcement: State }>(await create(t, a, [book.id]))).announcement.id;
      t.failNext(new EmailDeliveryError('resend_rate_limit_exceeded', true));
      const first = await send(t, a, id);
      expect(first.stoppedBecause).toBe('provider_rate_limited');
      expect(first.announcement.counts).toMatchObject({ unknown: 1, sent: 0, pending: 2 });
      const rest = await send(t, a, id);
      expect(rest.announcement.counts).toMatchObject({ sent: 2, unknown: 1, pending: 0 });
      for (let i = 0; i < 3; i++) await send(t, a, id);
      expect(t.providerCalls.filter((c) => c.kind === 'new_titles')).toHaveLength(3);
    });
  });

  it('never emails the same (member, book) twice, even when a later announcement includes it again', async () => {
    const { t, a } = await setup();
    const m = await createMember(t.deps.db);
    const book = (await seedBook(t.deps)).input;
    const other = (await seedBook(t.deps)).input;
    await onlyMembers(t, [a.id, m.id], async () => {
      await announce(t, a, [book.id]);
      await t.deps.db.prepare('DELETE FROM announcement_books WHERE book_id = ?').bind(book.id).run();
      const second = await announce(t, a, [book.id, other.id]);
      expect(second.slices.at(-1)!.announcement.counts.sent).toBe(2);
      expect(digests(t).filter((d) => d.to === m.email).map((d) => d.titles.map((x) => x.title))).toEqual([[book.title], [other.title]]);
      await t.deps.db.prepare('DELETE FROM announcement_books WHERE book_id = ?').bind(other.id).run();
      const third = await announce(t, a, [other.id]);
      expect(third.slices.at(-1)!.announcement.counts).toMatchObject({ sent: 0, skipped: 2 });
    });
  });
});

describe('per-invocation budget (Workers Free: 50 subrequests, 50 D1 queries)', () => {
  it(`the largest slice stays within ${INVOCATION_BUDGET} counted calls, cold Access cache and session write included`, async () => {
    const { t, a } = await setup();
    const members: { id: string; email: string }[] = [];
    // More eligible members than a slice sends, plus members the slice must skip.
    // Claims go in member-id order: these ids put every eligible member ahead of the quitters, so
    // the first slice is always a full one (10 emails) and the measurement below is exact.
    const run = Date.now().toString(36);
    for (let i = 0; i < SEND_SLICE + 5; i++) members.push(await createMember(t.deps.db, { id: `mem_0${run}_e${String(i).padStart(2, '0')}` }));
    const quitters: { id: string; email: string }[] = [];
    for (let i = 0; i < PROCESS_SLICE; i++) quitters.push(await createMember(t.deps.db, { id: `mem_z${run}_q${String(i).padStart(2, '0')}` }));
    const book = (await seedBook(t.deps)).input;
    await onlyMembers(t, [a.id, ...members.map((m) => m.id), ...quitters.map((m) => m.id)], async () => {
      const created = counting(t);
      const createResponse = await as(created.t, a, 'POST', '/v1/admin/announcements', { body: { bookIds: [book.id] } });
      expect(createResponse.status).toBe(201);
      expect(created.counter.d1 + created.counter.fetches).toBeLessThanOrEqual(INVOCATION_BUDGET);
      const id = (await body<{ announcement: State }>(createResponse)).announcement.id;
      // Quitters opt out after the snapshot: the slices have to process (skip) them too.
      for (const q of quitters) await t.deps.db.prepare('UPDATE notification_preferences SET new_titles_email = 0 WHERE member_id = ?').bind(q.id).run();
      let slices = 0;
      let maxCalls = 0;
      for (;;) {
        // Worst case every time: a fresh isolate (certs fetch) and a session last-seen write.
        t.deps.advance(6 * 60_000);
        const c = counting({ ...t, runtime: { ...t.runtime, keys: new AccessKeyCache() } });
        const r = await as(c.t, a, 'POST', `/v1/admin/announcements/${id}/send`, { body: {} });
        expect(r.status).toBe(200);
        const result = await body<Result>(r);
        slices += 1;
        maxCalls = Math.max(maxCalls, c.counter.d1 + c.counter.fetches);
        expect(result.processedThisCall).toBeLessThanOrEqual(PROCESS_SLICE);
        expect(result.sentThisCall).toBeLessThanOrEqual(SEND_SLICE);
        expect(c.counter.d1 + c.counter.fetches, `slice ${slices}: ${c.counter.d1} D1 + ${c.counter.fetches} fetches`).toBeLessThanOrEqual(INVOCATION_BUDGET);
        if (result.stoppedBecause !== 'batch_limit') {
          expect(result.stoppedBecause).toBe('complete');
          expect(result.announcement.counts).toMatchObject({ sent: SEND_SLICE + 6, skipped: PROCESS_SLICE, pending: 0 });
          break;
        }
        expect(slices).toBeLessThan(10);
      }
      expect(slices).toBeGreaterThanOrEqual(2);
      // A full slice (10 emails) was measured: 3 auth + 3 slice + 2 per email = 26.
      expect(maxCalls).toBe(26);
    });
  });

  it('the announcements page is one D1 query however long the history is', async () => {
    const { t, a } = await setup();
    const m = await createMember(t.deps.db);
    await onlyMembers(t, [a.id, m.id], async () => {
      for (let i = 0; i < 4; i++) await announce(t, a, [(await seedBook(t.deps)).input.id]);
      t.deps.advance(6 * 60_000);
      const c = counting(t);
      const r = await body<{ history: unknown[] }>(await as(c.t, a, 'GET', '/v1/admin/announcements'));
      expect(r.history.length).toBeGreaterThanOrEqual(4);
      // session read + last-seen write + the page itself
      expect(c.counter.d1).toBe(3);
    });
  });
});

describe('daily budget and large populations', () => {
  it(`more than ${ADMIN_DAILY_EMAIL_CAP} recipients: creation works, sending spreads over days, the console sees how many`, async () => {
    const { t, a } = await setup();
    const members: { id: string; email: string }[] = [];
    for (let i = 0; i < ADMIN_DAILY_EMAIL_CAP + 4; i++) members.push(await createMember(t.deps.db));
    const book = (await seedBook(t.deps)).input;
    await onlyMembers(t, [a.id, ...members.map((m) => m.id)], async () => {
      const preview = await body<{ expectedDays: number }>(await as(t, a, 'GET', `/v1/admin/announcements/preview?bookIds=${book.id}`));
      expect(preview.expectedDays).toBe(2);
      const { id, slices } = await announce(t, a, [book.id]);
      const last = slices.at(-1)!;
      expect(last.stoppedBecause).toBe('daily_email_cap');
      expect(last.announcement.counts.sent).toBe(ADMIN_DAILY_EMAIL_CAP);
      expect(last.announcement).toMatchObject({ expectedDays: 2, completedAt: null });
      t.deps.advance(24 * 3600_000);
      const next = await send(t, a, id);
      expect(next.stoppedBecause).toBe('complete');
      expect(next.announcement.counts.sent).toBe(ADMIN_DAILY_EMAIL_CAP + 5);
      expect(new Set(digests(t).map((d) => d.to)).size).toBe(ADMIN_DAILY_EMAIL_CAP + 5);
    });
  });

  it('invitations respect the same budget: the code is created, the email is not sent', async () => {
    const { t, a } = await setup();
    const day = new Date(t.deps.now()).toISOString().slice(0, 10);
    await t.deps.db.prepare('INSERT INTO admin_email_quota (day, count) VALUES (?, ?)').bind(day, ADMIN_DAILY_EMAIL_CAP).run();
    const inv = await body<{ email: unknown; code: string }>(await as(t, a, 'POST', '/v1/admin/invitations', { body: { email: `cap-${Date.now()}@example.test`, sendEmail: true } }));
    expect(inv.email).toEqual({ requested: true, status: 'not_sent', reason: 'daily_email_cap' });
  });
});

const RESEND_NAMES = [
  'invalid_idempotency_key', 'validation_error', 'missing_api_key', 'restricted_api_key', 'invalid_api_key', 'suspended_api_key', 'invalid_permission',
  'missing_required_field', 'missing_required_parameter', 'invalid_parameter', 'email_above_quota', 'not_found', 'method_not_allowed',
  'concurrent_idempotent_requests', 'invalid_idempotent_request', 'resource_locked', 'forge_not_enabled', 'forge_unavailable', 'invalid_attachment',
  'return_path_unavailable', 'daily_quota_exceeded', 'monthly_quota_exceeded', 'rate_limit_exceeded', 'application_error', 'dns_lookup_failed', 'service_unavailable',
];
// `invalid_api_key` is not in Resend's reference, so it is not proof of a refusal.
const RESEND_REFUSED = new Set(['invalid_idempotency_key', 'validation_error', 'missing_api_key', 'restricted_api_key', 'suspended_api_key', 'invalid_permission', 'missing_required_field', 'missing_required_parameter', 'invalid_parameter']);
const CLOUDFLARE_CODES = ['VALIDATION_ERROR', 'FIELD_MISSING', 'TOO_MANY_RECIPIENTS', 'TOO_MANY_ATTACHMENTS', 'SENDER_NOT_VERIFIED', 'RECIPIENT_NOT_ALLOWED', 'RECIPIENT_SUPPRESSED', 'ACCOUNT_SUSPENDED', 'SENDER_DOMAIN_NOT_AVAILABLE', 'CONTENT_TOO_LARGE', 'DELIVERY_FAILED', 'RATE_LIMIT_EXCEEDED', 'DAILY_LIMIT_EXCEEDED', 'INTERNAL_SERVER_ERROR', 'HEADER_NOT_ALLOWED', 'HEADER_USE_API_FIELD', 'HEADER_VALUE_INVALID', 'HEADER_VALUE_TOO_LONG', 'HEADER_NAME_INVALID', 'HEADERS_TOO_LARGE', 'HEADERS_TOO_MANY'];
const CLOUDFLARE_AMBIGUOUS = new Set(['DELIVERY_FAILED', 'RATE_LIMIT_EXCEEDED', 'DAILY_LIMIT_EXCEEDED', 'INTERNAL_SERVER_ERROR']);

describe('outcome classification: only documented refusals are "definitely not accepted"', () => {
  async function oneRecipient(opts: Parameters<typeof adminTest>[1] = {}) {
    const { t, a } = await setup(opts);
    const m = await createMember(t.deps.db);
    await t.deps.db.prepare('UPDATE notification_preferences SET new_titles_email = 0 WHERE member_id = ?').bind(a.id).run();
    return { t, a, m };
  }

  it('every documented Resend error name and Cloudflare code lands in the right bucket, and nothing sends a second message without the admin', async () => {
    const { t, a, m } = await oneRecipient();
    const cases: [string, boolean][] = [
      ...RESEND_NAMES.map((n) => [`resend_${n}`, RESEND_REFUSED.has(n)] as [string, boolean]),
      ...CLOUDFLARE_CODES.map((c) => [`cloudflare_${c.toLowerCase()}`, !CLOUDFLARE_AMBIGUOUS.has(c)] as [string, boolean]),
      ['provider_timeout', false], ['provider_unreachable', false], ['provider_invalid_response', false], ['provider_redirect_refused', false],
      ['provider_unavailable', false], ['provider_rate_limited', false], ['provider_auth_or_permission', false], ['provider_status_418', false], ['provider_error', false],
      ['invalid_recipient', true], ['invalid_message', true],
    ];
    await onlyMembers(t, [a.id, m.id], async () => {
      for (const [code, refused] of cases) {
        const book = (await seedBook(t.deps)).input;
        const id = (await body<{ announcement: State }>(await create(t, a, [book.id]))).announcement.id;
        const before = t.providerCalls.length;
        t.failNext(new EmailDeliveryError(code, true));
        const first = await send(t, a, id);
        expect(first.announcement.counts, code).toMatchObject(refused ? { failed: 1, unknown: 0 } : { unknown: 1, failed: 0 });
        // Further slices never call the provider again for this recipient.
        await send(t, a, id);
        t.deps.advance(SEND_LEASE_MS + 1000);
        await send(t, a, id);
        expect(t.providerCalls.length - before, code).toBe(1);
        const ledger = await t.deps.db.prepare('SELECT state FROM member_book_announcements WHERE member_id = ? AND book_id = ?').bind(m.id, book.id).first<{ state: string }>();
        expect(ledger, code).toEqual(refused ? null : { state: 'attempted' });
      }
    });
  });

  it('review item 1: a lost response, then a Resend idempotency conflict or a changed sender, can never produce a second message', async () => {
    for (const conflict of ['resend_concurrent_idempotent_requests', 'resend_invalid_idempotent_request']) {
      const { t, a, m } = await oneRecipient();
      const book = (await seedBook(t.deps)).input;
      await onlyMembers(t, [a.id, m.id], async () => {
        const id = (await body<{ announcement: State }>(await create(t, a, [book.id]))).announcement.id;
        t.acceptThenFail(new EmailDeliveryError('provider_timeout', true));
        const first = await send(t, a, id);
        expect(first.announcement.counts.unknown).toBe(1);
        expect(digests(t)).toHaveLength(1);
        for (let i = 0; i < 3; i++) {
          t.deps.advance(SEND_LEASE_MS + 1000);
          t.failNext(new EmailDeliveryError(conflict, true));
          await send(t, a, id);
        }
        expect(t.providerCalls.filter((c) => c.kind === 'new_titles'), conflict).toHaveLength(1);
        // A conflict answer on a first attempt is also "unknown", not a refusal.
        const other = (await seedBook(t.deps)).input;
        const id2 = (await body<{ announcement: State }>(await create(t, a, [other.id]))).announcement.id;
        t.failNext(new EmailDeliveryError(conflict, true));
        expect((await send(t, a, id2)).announcement.counts).toMatchObject({ unknown: 1, failed: 0 });
      });
    }
  });

  it('a Worker that stops after starting the attempt leaves "unknown", with no second provider call', async () => {
    const { t, a, m } = await oneRecipient();
    const book = (await seedBook(t.deps)).input;
    await onlyMembers(t, [a.id, m.id], async () => {
      const id = (await body<{ announcement: State }>(await create(t, a, [book.id]))).announcement.id;
      // The outcome record fails after the provider accepted (as if the invocation died).
      await t.deps.db.prepare("CREATE TRIGGER inject_record_fault BEFORE UPDATE OF state ON member_book_announcements BEGIN SELECT RAISE(ABORT, 'injected'); END").run();
      try {
        expect((await as(t, a, 'POST', `/v1/admin/announcements/${id}/send`, { body: {} })).status).toBe(500);
      } finally {
        await t.deps.db.prepare('DROP TRIGGER inject_record_fault').run();
      }
      expect(digests(t)).toHaveLength(1);
      expect(await t.deps.db.prepare('SELECT status, attempt_started_at IS NOT NULL AS started FROM announcement_recipients WHERE announcement_id = ?').bind(id).first()).toEqual({ status: 'sending', started: 1 });
      // Still leased: another call is 'busy', not a resend.
      const during = await send(t, a, id);
      expect([during.stoppedBecause, during.processedThisCall, during.sentThisCall]).toEqual(['busy', 0, 0]);
      t.deps.advance(SEND_LEASE_MS + 1000);
      const later = await send(t, a, id);
      expect(later.announcement.counts).toMatchObject({ unknown: 1, sent: 0 });
      expect(t.providerCalls.filter((c) => c.kind === 'new_titles')).toHaveLength(1);
    });
  });

  it('the admin resolves "unknown": mark delivered, or resend as a brand-new attempt that re-checks eligibility', async () => {
    const { t, a, m } = await oneRecipient({ dedupWindowMs: 0 });
    const m2 = await createMember(t.deps.db);
    const book = (await seedBook(t.deps, { title: 'Original Title' })).input;
    await onlyMembers(t, [a.id, m.id, m2.id], async () => {
      const id = (await body<{ announcement: State }>(await create(t, a, [book.id]))).announcement.id;
      t.acceptThenFail(new EmailDeliveryError('provider_timeout', true), 2);
      await send(t, a, id);
      expect((await send(t, a, id)).announcement.counts).toMatchObject({ unknown: 2, sent: 0 });
      // m2 opts out before the resend: the new attempt must not email them.
      await t.deps.db.prepare('UPDATE notification_preferences SET new_titles_email = 0 WHERE member_id = ?').bind(m2.id).run();
      await t.deps.db.prepare("UPDATE books SET title = 'Edited Title' WHERE id = ?").bind(book.id).run();
      const resolved = await body<{ announcement: State }>(await as(t, a, 'POST', `/v1/admin/announcements/${id}/unknown`, { body: { action: 'resend' } }));
      expect(resolved.announcement.counts).toMatchObject({ unknown: 0, pending: 2 });
      const resent = await send(t, a, id);
      expect(resent.announcement.counts).toMatchObject({ sent: 1, skipped: 1, unknown: 0 });
      const calls = t.providerCalls.filter((c) => c.kind === 'new_titles') as Extract<ConsoleEmail, { kind: 'new_titles' }>[];
      expect(calls.map((c) => c.to).filter((to) => to === m2.email)).toHaveLength(1); // only the first, unknown attempt
      expect(calls.at(-1)!.titles[0]!.title).toBe('Edited Title');
      expect(new Set(calls.map((c) => c.idempotencyKey)).size).toBe(calls.length);
      // Mark delivered on another unknown.
      const other = (await seedBook(t.deps)).input;
      const id2 = (await body<{ announcement: State }>(await create(t, a, [other.id]))).announcement.id;
      t.acceptThenFail(new EmailDeliveryError('provider_unreachable', true));
      await send(t, a, id2);
      const done = await body<{ announcement: State }>(await as(t, a, 'POST', `/v1/admin/announcements/${id2}/unknown`, { body: { action: 'mark_done' } }));
      expect(done.announcement.counts).toMatchObject({ unknown: 0, sent: 1 });
      expect(await t.deps.db.prepare('SELECT state FROM member_book_announcements WHERE member_id = ? AND book_id = ?').bind(m.id, other.id).first()).toEqual({ state: 'delivered' });
      expect((await as(t, a, 'POST', `/v1/admin/announcements/${id2}/unknown`, { body: { action: 'mark_done' } })).status).toBe(409);
    });
  });

  it('the outcome record is fenced: a worker whose claim was taken over records nothing', async () => {
    const { t, a, m } = await oneRecipient();
    const book = (await seedBook(t.deps)).input;
    await onlyMembers(t, [a.id, m.id], async () => {
      const id = (await body<{ announcement: State }>(await create(t, a, [book.id]))).announcement.id;
      t.duringNextSend(async () => {
        await t.deps.db.prepare("UPDATE announcement_recipients SET claim_token = 'clm_other' WHERE announcement_id = ?").bind(id).run();
      });
      await send(t, a, id);
      expect(await t.deps.db.prepare('SELECT status, claim_token FROM announcement_recipients WHERE announcement_id = ?').bind(id).first()).toEqual({ status: 'sending', claim_token: 'clm_other' });
      expect(await t.deps.db.prepare('SELECT state FROM member_book_announcements WHERE member_id = ?').bind(m.id).first()).toEqual({ state: 'attempted' });
    });
  });
});

describe('every send path re-checks eligibility immediately before the provider call (review item 5)', () => {
  async function three() {
    const { t, a } = await setup();
    await t.deps.db.prepare('UPDATE notification_preferences SET new_titles_email = 0 WHERE member_id = ?').bind(a.id).run();
    const ms = [await createMember(t.deps.db), await createMember(t.deps.db), await createMember(t.deps.db)].sort((x, y) => (x.id < y.id ? -1 : 1));
    return { t, a, ms };
  }

  for (const change of ['opt-out', 'revoked'] as const) {
    it(`first attempt: a member who ${change === 'opt-out' ? 'opted out' : 'was revoked'} after the claim is skipped without a provider call`, async () => {
      const { t, a, ms } = await three();
      const book = (await seedBook(t.deps)).input;
      await onlyMembers(t, [a.id, ...ms.map((m) => m.id)], async () => {
        const id = (await body<{ announcement: State }>(await create(t, a, [book.id]))).announcement.id;
        // While the first member's email is in flight, the second becomes ineligible.
        t.duringNextSend(async () => {
          if (change === 'opt-out') await t.deps.db.prepare('UPDATE notification_preferences SET new_titles_email = 0 WHERE member_id = ?').bind(ms[1]!.id).run();
          else await t.deps.db.prepare("UPDATE members SET status = 'revoked' WHERE id = ?").bind(ms[1]!.id).run();
        });
        const r = await send(t, a, id);
        expect(r.announcement.counts).toMatchObject({ sent: 2, skipped: 1 });
        expect(t.providerCalls.filter((c) => c.kind === 'new_titles').map((c) => c.to)).not.toContain(ms[1]!.email);
      });
    });
  }

  it('first attempt: a book unpublished after the claim is never sent; the member gets the remaining books', async () => {
    const { t, a, ms } = await three();
    const keep = (await seedBook(t.deps, { title: 'Kept' })).input;
    const pulled = (await seedBook(t.deps, { title: 'Pulled' })).input;
    await onlyMembers(t, [a.id, ...ms.map((m) => m.id)], async () => {
      const id = (await body<{ announcement: State }>(await create(t, a, [keep.id, pulled.id]))).announcement.id;
      t.duringNextSend(async () => {
        await t.deps.db.prepare("UPDATE books SET status = 'unpublished' WHERE id = ?").bind(pulled.id).run();
      });
      await send(t, a, id);
      const rest = await send(t, a, id);
      expect(rest.announcement.counts).toMatchObject({ sent: 3 });
      const calls = t.providerCalls.filter((c) => c.kind === 'new_titles') as Extract<ConsoleEmail, { kind: 'new_titles' }>[];
      expect(calls.slice(1).every((c) => c.titles.map((x) => x.title).join() === 'Kept')).toBe(true);
    });
  });

  it('retry after a definite refusal and an admin resend both re-check eligibility', async () => {
    const { t, a, ms } = await three();
    const book = (await seedBook(t.deps)).input;
    await onlyMembers(t, [a.id, ...ms.map((m) => m.id)], async () => {
      const id = (await body<{ announcement: State }>(await create(t, a, [book.id]))).announcement.id;
      t.failNext(new EmailDeliveryError('resend_validation_error', false));
      await send(t, a, id); // ms[0] failed
      t.failNext(null);
      await t.deps.db.prepare("UPDATE members SET status = 'revoked' WHERE id = ?").bind(ms[0]!.id).run();
      const retried = await send(t, a, id, { retryFailed: true });
      expect(retried.announcement.counts).toMatchObject({ skipped: 1, failed: 0 });
      // Unknown, then opt-out, then the admin resends: still skipped.
      const book2 = (await seedBook(t.deps)).input;
      const id2 = (await body<{ announcement: State }>(await create(t, a, [book2.id]))).announcement.id;
      t.acceptThenFail(new EmailDeliveryError('provider_timeout', true));
      await send(t, a, id2);
      const unknownMember = (await t.deps.db.prepare("SELECT member_id FROM announcement_recipients WHERE announcement_id = ? AND status = 'unknown'").bind(id2).first<{ member_id: string }>())!.member_id;
      await t.deps.db.prepare('UPDATE notification_preferences SET new_titles_email = 0 WHERE member_id = ?').bind(unknownMember).run();
      const callsBefore = t.providerCalls.length;
      await as(t, a, 'POST', `/v1/admin/announcements/${id2}/unknown`, { body: { action: 'resend' } });
      const after = await send(t, a, id2);
      expect(after.announcement.counts).toMatchObject({ unknown: 0, skipped: 1 });
      expect(t.providerCalls.length).toBe(callsBefore);
    });
  });
});

describe('budget day, busy and stored content (review items 3, 4 and 6)', () => {
  it('each attempt is charged to the UTC day in which it starts, and the cap holds across midnight', async () => {
    const { t, a } = await setup();
    await t.deps.db.prepare('UPDATE notification_preferences SET new_titles_email = 0 WHERE member_id = ?').bind(a.id).run();
    const ms = [await createMember(t.deps.db), await createMember(t.deps.db), await createMember(t.deps.db)];
    const book = (await seedBook(t.deps)).input;
    const midnight = Math.ceil(t.deps.now() / 86_400_000) * 86_400_000;
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    await onlyMembers(t, [a.id, ...ms.map((m) => m.id)], async () => {
      const id = (await body<{ announcement: State }>(await create(t, a, [book.id]))).announcement.id;
      t.deps.clock.now = midnight - 1000;
      // The next day already used its whole budget (e.g. invitations right after midnight).
      await t.deps.db.prepare('INSERT INTO admin_email_quota (day, count) VALUES (?, ?)').bind(day(midnight), ADMIN_DAILY_EMAIL_CAP).run();
      t.duringNextSend(async () => {
        t.deps.clock.now = midnight + 1000; // the first email's call crosses midnight
      });
      const r = await send(t, a, id);
      expect(r.sentThisCall).toBe(1);
      expect(r.stoppedBecause).toBe('daily_email_cap');
      expect(r.announcement.counts).toMatchObject({ sent: 1, pending: 2 });
      const rows = (await t.deps.db.prepare('SELECT day, count FROM admin_email_quota WHERE day IN (?, ?) ORDER BY day').bind(day(midnight - 1000), day(midnight)).all()).results;
      expect(rows).toEqual([{ day: day(midnight - 1000), count: 1 }, { day: day(midnight), count: ADMIN_DAILY_EMAIL_CAP }]);
    });
  });

  it('when another invocation holds every remaining recipient the answer is "busy" with a retry hint, not "batch_limit"', async () => {
    const { t, a } = await setup();
    const m = await createMember(t.deps.db);
    const book = (await seedBook(t.deps)).input;
    await onlyMembers(t, [a.id, m.id], async () => {
      const id = (await body<{ announcement: State }>(await create(t, a, [book.id]))).announcement.id;
      await t.deps.db.prepare("UPDATE announcement_recipients SET status = 'sending', claim_token = 'clm_other', claimed_at = ? WHERE announcement_id = ?").bind(t.deps.now(), id).run();
      const r = await body<Result & { retryAfterSec?: number }>(await as(t, a, 'POST', `/v1/admin/announcements/${id}/send`, { body: {} }));
      expect(r).toMatchObject({ stoppedBecause: 'busy', retryAfterSec: 5, processedThisCall: 0, sentThisCall: 0 });
      expect(t.providerCalls.filter((c) => c.kind === 'new_titles')).toHaveLength(0);
    });
  });

  it('no message content is stored: recipients hold only status, times and short result codes', async () => {
    const { t, a } = await setup();
    const ms = [await createMember(t.deps.db), await createMember(t.deps.db), await createMember(t.deps.db)];
    const book = (await seedBook(t.deps, { title: 'Distinctive Title Xyzzy' })).input;
    await onlyMembers(t, [a.id, ...ms.map((m) => m.id)], async () => {
      const columns = (await t.deps.db.prepare("SELECT name FROM pragma_table_info('announcement_recipients')").all<{ name: string }>()).results.map((r) => r.name).sort();
      expect(columns).toEqual(['announcement_id', 'attempt_started_at', 'attempts', 'claim_token', 'claimed_at', 'last_result', 'member_id', 'status', 'updated_at']);
      const id = (await body<{ announcement: State }>(await create(t, a, [book.id]))).announcement.id;
      t.failNext(new EmailDeliveryError('resend_validation_error', false));
      await send(t, a, id);
      t.acceptThenFail(new EmailDeliveryError('provider_timeout', true));
      await send(t, a, id, { retryFailed: true });
      const rows = JSON.stringify((await t.deps.db.prepare('SELECT * FROM announcement_recipients WHERE announcement_id = ?').bind(id).all()).results);
      expect(rows).not.toMatch(/Xyzzy|@/);
      const ledger = JSON.stringify((await t.deps.db.prepare('SELECT * FROM member_book_announcements WHERE announcement_id = ?').bind(id).all()).results);
      expect(ledger).not.toMatch(/Xyzzy|@/);
    });
  });
});
