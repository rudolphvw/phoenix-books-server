/**
 * Console email templates and the provider adapters' console path. Every provider is a fake:
 * nothing reaches Resend or Cloudflare Email Service.
 */
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { EmailDeliveryError, localSinkEmailSender, unconfiguredEmailSender, EmailNotConfiguredError, type ConsoleEmail } from '../src/email.ts';
import { cloudflareEmailSender, RESEND_ENDPOINT, resendEmailSender, type FetchLike, type SendEmailBinding } from '../src/emailProviders.ts';
import { ADMIN_CODE_SUBJECT, digestLine, INVITATION_SUBJECT, NEW_TITLES_SUBJECT, renderConsoleEmail } from '../src/emailTemplates.ts';
import { uniqueEmail } from './helpers.ts';

const TOKEN = `pbi_${'A'.repeat(43)}`;
const FAKE_KEY = `re_testonly${crypto.randomUUID().replace(/-/g, '')}`;
const now = Date.UTC(2026, 10, 13, 9, 30);

const invitation = (o: Partial<Extract<ConsoleEmail, { kind: 'invitation' }>> = {}): ConsoleEmail => ({ kind: 'invitation', to: 'new.listener@example.test', token: TOKEN, expiresAt: now + 7 * 86_400_000, idempotencyKey: 'pb-invite-inv_abc', ...o });

async function fails(work: () => unknown): Promise<string> {
  try {
    await work();
  } catch (error) {
    expect(error).toBeInstanceOf(EmailDeliveryError);
    return (error as EmailDeliveryError).code;
  }
  throw new Error('expected failure');
}

describe('console email templates', () => {
  it('renders the fixed invitation email with the code and the first sign-in steps', () => {
    const r = renderConsoleEmail(invitation(), now);
    expect(r.subject).toBe(INVITATION_SUBJECT);
    expect(r.subject).toBe('Your Phoenix Books library invitation');
    expect(r.text).toContain(TOKEN);
    expect(r.text).toContain('20 November 2026, 09:30 UTC');
    for (const step of ['Open the Phoenix Books app', 'Server tab', 'Enter this email address', 'First sign-in with an invitation', 'Paste the invitation code']) expect(r.text).toContain(step);
    expect(r.text).not.toMatch(/<|https?:/);
  });

  it('renders the admin code and digest templates', () => {
    const code = renderConsoleEmail({ kind: 'admin_code', to: 'owner@example.test', code: '012345', expiresAt: now + 600_000, idempotencyKey: 'pb-admincode-achl_x' }, now);
    expect(code.subject).toBe(ADMIN_CODE_SUBJECT);
    expect(code.text).toContain('012345');
    expect(code.text).toContain('10 minutes');
    const digest = renderConsoleEmail({ kind: 'new_titles', to: 'm@example.test', titles: [{ title: 'One', author: 'A' }, { title: 'Two', author: '' }], idempotencyKey: 'pb-ann-ann_1-mem_1' }, now);
    expect(digest.subject).toBe(NEW_TITLES_SUBJECT);
    expect(digest.text).toContain('- One, by A\n- Two\n');
    expect(digest.text).toContain('switch them off');
  });

  it('re-validates every varying field so nothing can be injected', async () => {
    expect(await fails(() => renderConsoleEmail(invitation({ to: 'a@example.test\r\nBcc: x@evil.test' }), now))).toBe('invalid_recipient');
    expect(await fails(() => renderConsoleEmail(invitation({ to: 'A@Example.test' }), now))).toBe('invalid_recipient');
    expect(await fails(() => renderConsoleEmail(invitation({ token: 'pbi_short' }), now))).toBe('invalid_message');
    expect(await fails(() => renderConsoleEmail(invitation({ token: `${TOKEN}\nmore` }), now))).toBe('invalid_message');
    expect(await fails(() => renderConsoleEmail(invitation({ expiresAt: now - 1 }), now))).toBe('invalid_message');
    expect(await fails(() => renderConsoleEmail(invitation({ idempotencyKey: 'has spaces' }), now))).toBe('invalid_message');
    expect(await fails(() => renderConsoleEmail({ kind: 'admin_code', to: 'a@example.test', code: '12345', expiresAt: now, idempotencyKey: 'pb-admincode-x' }, now))).toBe('invalid_message');
    expect(await fails(() => renderConsoleEmail({ kind: 'new_titles', to: 'a@example.test', titles: [], idempotencyKey: 'pb-ann-x' }, now))).toBe('invalid_message');
    expect(await fails(() => renderConsoleEmail({ kind: 'new_titles', to: 'a@example.test', titles: Array.from({ length: 21 }, () => ({ title: 't', author: 'a' })), idempotencyKey: 'pb-ann-x' }, now))).toBe('invalid_message');
    expect(await fails(() => renderConsoleEmail({ kind: 'new_titles', to: 'a@example.test', titles: [{ title: '\u0000 ', author: 'a' }], idempotencyKey: 'pb-ann-x' }, now))).toBe('invalid_message');
    expect(await fails(() => renderConsoleEmail({ kind: 'other' } as unknown as ConsoleEmail, now))).toBe('invalid_recipient');
    expect(digestLine('A\r\nSubject: spoof‮⁦ title  ', 100)).toBe('A Subject: spoof title');
    expect(digestLine('x'.repeat(300), 200)).toHaveLength(200);
  });
});

describe('provider adapters (console path)', () => {
  it('Resend: one fixed POST with the template, the idempotency key and no redirects', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ id: 'email_1' }), { status: 200 });
    };
    const sender = resendEmailSender({ apiKey: FAKE_KEY, from: 'signin@mail.phoenixbooks.test' }, { fetch: fetchImpl, now: () => now });
    await sender.sendConsoleEmail!(invitation());
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(RESEND_ENDPOINT);
    expect(calls[0]!.init.redirect).toBe('manual');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers['idempotency-key']).toBe('pb-invite-inv_abc');
    const payload = JSON.parse(calls[0]!.init.body as string) as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['from', 'subject', 'text', 'to']);
    expect(payload).toMatchObject({ from: 'Phoenix Books <signin@mail.phoenixbooks.test>', to: ['new.listener@example.test'], subject: INVITATION_SUBJECT });
  });

  it('Resend: maps failures to allowlisted codes and never echoes the token', async () => {
    for (const [status, bodyText, code, retryable] of [
      [429, '{"name":"daily_quota_exceeded"}', 'resend_daily_quota_exceeded', true],
      [400, `{"name":"validation_error","message":"${TOKEN}"}`, 'resend_validation_error', false],
      // A refusal name under a status the reference does not pair it with is not trusted.
      [422, `{"name":"validation_error","message":"${TOKEN}"}`, 'provider_status_422', false],
      [500, 'oops', 'provider_unavailable', true],
      [302, '', 'provider_redirect_refused', false],
    ] as const) {
      const sender = resendEmailSender({ apiKey: FAKE_KEY, from: 'signin@mail.phoenixbooks.test' }, { fetch: async () => new Response(bodyText || null, { status }), now: () => now });
      try {
        await sender.sendConsoleEmail!(invitation());
        throw new Error('expected failure');
      } catch (error) {
        expect(error).toBeInstanceOf(EmailDeliveryError);
        expect((error as EmailDeliveryError).code).toBe(code);
        expect((error as EmailDeliveryError).retryable).toBe(retryable);
        expect(String((error as Error).message)).not.toContain(TOKEN);
      }
    }
  });

  it('Cloudflare Email Service binding: same template, structured sender, mapped errors', async () => {
    const sent: unknown[] = [];
    const binding: SendEmailBinding = { send: async (m) => (sent.push(m), { messageId: 'm' }) };
    await cloudflareEmailSender(binding, 'signin@mail.phoenixbooks.test', { now: () => now }).sendConsoleEmail!(invitation());
    expect(sent[0]).toMatchObject({ from: { name: 'Phoenix Books', email: 'signin@mail.phoenixbooks.test' }, to: 'new.listener@example.test', subject: INVITATION_SUBJECT });
    const failing: SendEmailBinding = { send: async () => Promise.reject(Object.assign(new Error('x'), { code: 'E_DAILY_LIMIT_EXCEEDED' })) };
    expect(await fails(() => cloudflareEmailSender(failing, 'signin@mail.phoenixbooks.test', { now: () => now }).sendConsoleEmail!(invitation()))).toBe('cloudflare_daily_limit_exceeded');
  });

  it('the unconfigured sender refuses and the local sink records the rendered message', async () => {
    await expect(unconfiguredEmailSender.sendConsoleEmail!(invitation())).rejects.toBeInstanceOf(EmailNotConfiguredError);
    const to = uniqueEmail('sink');
    await localSinkEmailSender(env.DB).sendConsoleEmail!(invitation({ to, expiresAt: Date.now() + 7 * 86_400_000 }));
    const row = await env.DB.prepare('SELECT kind, subject, body FROM dev_email_outbox WHERE to_email = ?').bind(to).first<{ kind: string; subject: string; body: string }>();
    expect(row).toMatchObject({ kind: 'invitation', subject: INVITATION_SUBJECT });
    expect(row!.body).toContain(TOKEN);
  });
});
