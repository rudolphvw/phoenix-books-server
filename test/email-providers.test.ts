/**
 * Provider email adapters and their configuration. Every provider here is a
 * controlled fake (no request ever reaches Cloudflare Email Service or Resend).
 */
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { bootstrapAdmin, createInvitation } from '../src/admin/operator.ts';
import { loadConfig, type Env } from '../src/config.ts';
import { EmailDeliveryError, type SignInCodeMessage } from '../src/email.ts';
import { cloudflareEmailSender, RESEND_ENDPOINT, resendEmailSender, SIGN_IN_SUBJECT, type FetchLike, type SendEmailBinding } from '../src/emailProviders.ts';
import worker, { emailSenderFor } from '../src/index.ts';
import { body, call, makeDeps, uniqueEmail, verify } from './helpers.ts';

const baseEnv = env as unknown as Env;
const strongPepper = (() => {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
})();
// Clearly synthetic: never a real provider key.
const FAKE_KEY = `re_testonly${'k'.repeat(4)}${crypto.randomUUID().replace(/-/g, '')}`;
const FROM = 'sign-in@mail.phoenixbooks.test';
const prod = { ...baseEnv, ENVIRONMENT: 'production', AUTH_PEPPER: strongPepper, PUBLIC_ORIGIN: 'https://phoenixbooks.example.test' } as Env;

type Captured = { url: string; init: RequestInit };
function fakeFetch(respond: (captured: Captured) => Response | Promise<Response>): { fetch: FetchLike; calls: Captured[] } {
  const calls: Captured[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      const captured = { url, init };
      calls.push(captured);
      return respond(captured);
    },
  };
}

const message = (overrides: Partial<SignInCodeMessage> = {}): SignInCodeMessage => ({
  to: 'listener@phoenixbooks.test',
  code: '048213',
  expiresAt: Date.now() + 10 * 60_000,
  idempotencyKey: 'pb-signin-chl_abc',
  ...overrides,
});

async function failure(promise: Promise<unknown>): Promise<EmailDeliveryError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(EmailDeliveryError);
    return error as EmailDeliveryError;
  }
  throw new Error('expected a delivery failure');
}

describe('email configuration (fail closed, opt-in providers)', () => {
  const binding: SendEmailBinding = { send: async () => ({ messageId: 'm' }) };

  it('accepts only fully configured providers and has no default sender or key', () => {
    expect(loadConfig({ ...prod, EMAIL_TRANSPORT: 'resend', EMAIL_FROM: FROM, RESEND_API_KEY: FAKE_KEY }).ok).toBe(true);
    expect(loadConfig({ ...prod, EMAIL_TRANSPORT: 'cloudflare-email', EMAIL_FROM: FROM, EMAIL: binding as unknown as SendEmail }).ok).toBe(true);
    for (const bad of [
      { EMAIL_TRANSPORT: 'resend', RESEND_API_KEY: FAKE_KEY },
      { EMAIL_TRANSPORT: 'resend', EMAIL_FROM: FROM },
      { EMAIL_TRANSPORT: 'resend', EMAIL_FROM: FROM, RESEND_API_KEY: 'not-a-key' },
      { EMAIL_TRANSPORT: 'resend', EMAIL_FROM: FROM, RESEND_API_KEY: 're_placeholder_value_here' },
      { EMAIL_TRANSPORT: 'resend', EMAIL_FROM: `Phoenix <${FROM}>`, RESEND_API_KEY: FAKE_KEY },
      { EMAIL_TRANSPORT: 'resend', EMAIL_FROM: `${FROM}\r\nBcc: x@evil.test`, RESEND_API_KEY: FAKE_KEY },
      { EMAIL_TRANSPORT: 'resend', EMAIL_FROM: FROM.toUpperCase(), RESEND_API_KEY: FAKE_KEY },
      { EMAIL_TRANSPORT: 'cloudflare-email', EMAIL_FROM: FROM },
      { EMAIL_TRANSPORT: 'cloudflare-email', EMAIL_FROM: FROM, EMAIL: binding as unknown as SendEmail, RESEND_API_KEY: FAKE_KEY },
      { EMAIL_TRANSPORT: 'unconfigured', RESEND_API_KEY: FAKE_KEY },
      { EMAIL_TRANSPORT: 'sendgrid', EMAIL_FROM: FROM },
      { EMAIL_TRANSPORT: 'local-sink' },
    ] as Partial<Env>[]) {
      expect(loadConfig({ ...prod, ...bad }).ok, JSON.stringify(Object.keys(bad))).toBe(false);
    }
  });

  it('never selects the local sink in production, and never falls back between transports', () => {
    const loaded = loadConfig({ ...prod, EMAIL_TRANSPORT: 'unconfigured' });
    if (!loaded.ok) throw new Error('expected ok');
    // Even a forged config that claims local-sink on a loopback host in production is refused.
    expect(emailSenderFor({ ...loaded.config, emailTransport: 'local-sink' }, prod, new URL('http://localhost/')).kind).toBe('unconfigured');
    const resend = loadConfig({ ...prod, EMAIL_TRANSPORT: 'resend', EMAIL_FROM: FROM, RESEND_API_KEY: FAKE_KEY });
    if (!resend.ok) throw new Error('expected ok');
    expect(emailSenderFor(resend.config, prod, new URL('https://phoenixbooks.example.test/')).kind).toBe('resend');
  });

  it('serves 503 everywhere with a generic body when a provider is half-configured', async () => {
    const ctx = createExecutionContext();
    const response = await worker.fetch(new Request('https://phoenixbooks.example.test/v1/health'), { ...prod, EMAIL_TRANSPORT: 'resend', EMAIL_FROM: FROM } as Env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toMatch(/RESEND|EMAIL|re_/);
  });
});

describe('Resend adapter (fake fetch)', () => {
  it('sends one fixed text message to the fixed host with an idempotency key and no redirects', async () => {
    const fake = fakeFetch(() => Response.json({ id: 'msg_1' }));
    await resendEmailSender({ apiKey: FAKE_KEY, from: FROM }, { fetch: fake.fetch }).sendSignInCode(message());
    expect(fake.calls).toHaveLength(1);
    const { url, init } = fake.calls[0]!;
    expect(url).toBe(RESEND_ENDPOINT);
    expect(url).not.toContain(FAKE_KEY);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(headers['idempotency-key']).toBe('pb-signin-chl_abc');
    expect(Object.keys(headers).sort()).toEqual(['accept', 'authorization', 'content-type', 'idempotency-key', 'user-agent']);
    const payload = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['from', 'subject', 'text', 'to']);
    expect(payload.from).toBe(`Phoenix Books <${FROM}>`);
    expect(payload.to).toEqual(['listener@phoenixbooks.test']);
    expect(payload.subject).toBe(SIGN_IN_SUBJECT);
    expect(payload.text).toContain('048213');
    expect(payload.text).toContain('10 minutes');
  });

  it('maps documented failures to safe codes without leaking bodies, keys, codes or addresses', async () => {
    const cases: [Response, string, boolean][] = [
      [Response.json({ name: 'rate_limit_exceeded', message: 'Too many requests for listener@phoenixbooks.test' }, { status: 429 }), 'resend_rate_limit_exceeded', true],
      [Response.json({ name: 'daily_quota_exceeded', message: 'quota' }, { status: 429 }), 'resend_daily_quota_exceeded', true],
      [Response.json({ name: 'validation_error', message: 'The phoenixbooks.test domain is not verified' }, { status: 403 }), 'resend_validation_error', false],
      [Response.json({ name: 'some_new_error', message: `echo ${FAKE_KEY} 048213` }, { status: 403 }), 'provider_auth_or_permission', false],
      [new Response('<html>bad gateway 048213</html>', { status: 502 }), 'provider_unavailable', true],
      [new Response('x'.repeat(100_000), { status: 500 }), 'provider_unavailable', true],
      [new Response(null, { status: 302, headers: { location: 'https://evil.example.test/' } }), 'provider_redirect_refused', false],
      [new Response('not json', { status: 200 }), 'provider_invalid_response', false],
      [Response.json({ id: 42 }), 'provider_invalid_response', false],
    ];
    for (const [response, code, retryable] of cases) {
      const fake = fakeFetch(() => response);
      const error = await failure(resendEmailSender({ apiKey: FAKE_KEY, from: FROM }, { fetch: fake.fetch }).sendSignInCode(message()));
      expect(error.code).toBe(code);
      expect(error.retryable).toBe(retryable);
      expect(`${error.message} ${error.code}`).not.toMatch(/048213|listener@|re_test|evil|bad gateway/);
      expect(fake.calls).toHaveLength(1);
    }
  });

  it('trusts a Resend error name only under the status the reference documents it with', async () => {
    const { definitelyNotAccepted } = await import('../src/emailProviders.ts');
    const send = async (status: number, name: string) => {
      const fake = fakeFetch(() => Response.json({ name, message: 'x' }, { status }));
      return failure(resendEmailSender({ apiKey: FAKE_KEY, from: FROM }, { fetch: fake.fetch }).sendSignInCode(message()));
    };
    // Documented refusals of the request itself: proof that no message was created.
    for (const [status, name] of [
      [400, 'validation_error'], [400, 'invalid_idempotency_key'], [401, 'missing_api_key'], [401, 'restricted_api_key'], [401, 'validation_error'],
      [403, 'validation_error'], [403, 'invalid_permission'], [403, 'suspended_api_key'], [403, 'restricted_api_key'],
      [422, 'missing_required_field'], [422, 'missing_required_parameter'], [422, 'invalid_parameter'],
    ] as const) {
      const error = await send(status, name);
      expect(error.code, `${status} ${name}`).toBe(`resend_${name}`);
      expect(definitelyNotAccepted(error.code), `${status} ${name}`).toBe(true);
    }
    // The same refusal names under a conflict, rate-limit or server status are not trusted:
    // the outcome is ambiguous, and a 429 still reads as a rate limit.
    for (const [status, generic] of [[409, 'provider_status_409'], [429, 'provider_rate_limited'], [500, 'provider_unavailable'], [503, 'provider_unavailable']] as const) {
      for (const name of ['validation_error', 'missing_api_key', 'invalid_parameter', 'invalid_idempotency_key']) {
        const error = await send(status, name);
        expect(error.code, `${status} ${name}`).toBe(generic);
        expect(definitelyNotAccepted(error.code), `${status} ${name}`).toBe(false);
      }
    }
    // Documented ambiguous answers keep their own codes and are never "definitely not accepted".
    for (const [status, name] of [[409, 'concurrent_idempotent_requests'], [409, 'invalid_idempotent_request'], [429, 'rate_limit_exceeded'], [429, 'daily_quota_exceeded'], [429, 'monthly_quota_exceeded'], [500, 'application_error'], [503, 'service_unavailable']] as const) {
      const error = await send(status, name);
      expect(error.code, `${status} ${name}`).toBe(`resend_${name}`);
      expect(definitelyNotAccepted(error.code), `${status} ${name}`).toBe(false);
    }
    // Names the reference does not list, and inherited property names, are never trusted.
    for (const [status, name, generic] of [[403, 'invalid_api_key', 'provider_auth_or_permission'], [400, 'toString', 'provider_status_400'], [400, 'constructor', 'provider_status_400'], [422, 'validation_error', 'provider_status_422']] as const) {
      const error = await send(status, name);
      expect(error.code, `${status} ${name}`).toBe(generic);
      expect(definitelyNotAccepted(error.code), `${status} ${name}`).toBe(false);
    }
    // A status that is not an own key of the table (for example "constructor" cannot occur, but 418 can).
    expect((await send(418, 'validation_error')).code).toBe('provider_status_418');
  });

  it('times out a hung provider and reports unreachable networks', async () => {
    const hung = fakeFetch(({ init }) => new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted')))));
    const timeout = await failure(resendEmailSender({ apiKey: FAKE_KEY, from: FROM }, { fetch: hung.fetch, timeoutMs: 20 }).sendSignInCode(message()));
    expect(timeout.code).toBe('provider_timeout');
    expect(timeout.retryable).toBe(true);
    // A provider that ignores abort is still bounded.
    const deaf = fakeFetch(() => new Promise<Response>(() => undefined));
    expect((await failure(resendEmailSender({ apiKey: FAKE_KEY, from: FROM }, { fetch: deaf.fetch, timeoutMs: 20 }).sendSignInCode(message()))).code).toBe('provider_timeout');
    const down = fakeFetch(() => Promise.reject(new TypeError(`connect failed to listener@phoenixbooks.test`)));
    const unreachable = await failure(resendEmailSender({ apiKey: FAKE_KEY, from: FROM }, { fetch: down.fetch }).sendSignInCode(message()));
    expect(unreachable.code).toBe('provider_unreachable');
    expect(unreachable.message).not.toContain('listener@');
  });

  it('refuses unnormalised recipients, header injection and malformed codes before any request', async () => {
    const fake = fakeFetch(() => Response.json({ id: 'x' }));
    const sender = resendEmailSender({ apiKey: FAKE_KEY, from: FROM }, { fetch: fake.fetch });
    for (const to of ['Listener@phoenixbooks.test', 'a@b.test\r\nBcc: x@evil.test', 'a@b.test, c@d.test', ' a@b.test']) {
      expect((await failure(sender.sendSignInCode(message({ to })))).code).toBe('invalid_recipient');
    }
    for (const code of ['12345', '1234567', '12345a', '123456\n']) {
      expect((await failure(sender.sendSignInCode(message({ code })))).code).toBe('invalid_message');
    }
    expect((await failure(sender.sendSignInCode(message({ idempotencyKey: 'bad key\n' })))).code).toBe('invalid_message');
    expect(fake.calls).toHaveLength(0);
  });
});

describe('Cloudflare Email Service adapter (fake binding; typed contract, not the native provider)', () => {
  it('sends the fixed message through the binding builder form', async () => {
    const sent: unknown[] = [];
    const sender = cloudflareEmailSender({ send: async (m) => (sent.push(m), { messageId: 'cf-1' }) }, FROM);
    await sender.sendSignInCode(message());
    expect(sent).toHaveLength(1);
    const m = sent[0] as Record<string, unknown>;
    expect(Object.keys(m).sort()).toEqual(['from', 'subject', 'text', 'to']);
    expect(m.from).toEqual({ name: 'Phoenix Books', email: FROM });
    expect(m.to).toBe('listener@phoenixbooks.test');
    expect(m.subject).toBe(SIGN_IN_SUBJECT);
    expect(m.text).toContain('048213');
  });

  it('maps documented error codes and hides everything else', async () => {
    const throwing = (error: unknown) => cloudflareEmailSender({ send: async () => { throw error; } }, FROM);
    const notVerified = await failure(throwing(Object.assign(new Error('sender x not verified for listener@phoenixbooks.test'), { code: 'E_SENDER_NOT_VERIFIED' })).sendSignInCode(message()));
    expect(notVerified.code).toBe('cloudflare_sender_not_verified');
    expect(notVerified.message).not.toContain('listener@');
    const limited = await failure(throwing(Object.assign(new Error('slow down'), { code: 'E_RATE_LIMIT_EXCEEDED' })).sendSignInCode(message()));
    expect([limited.code, limited.retryable]).toEqual(['cloudflare_rate_limit_exceeded', true]);
    const recipient = await failure(throwing(Object.assign(new Error('no'), { code: 'E_RECIPIENT_NOT_ALLOWED' })).sendSignInCode(message()));
    expect(recipient.code).toBe('cloudflare_recipient_not_allowed');
    const unknown = await failure(throwing(Object.assign(new Error('048213'), { code: 'E_SOMETHING_NEW' })).sendSignInCode(message()));
    expect(unknown.code).toBe('provider_error');
    const hung = cloudflareEmailSender({ send: () => new Promise(() => undefined) }, FROM, { timeoutMs: 20 });
    expect((await failure(hung.sendSignInCode(message()))).code).toBe('provider_timeout');
  });
});

describe('sign-in start stays uniform whatever the provider does', () => {
  const outcomes: [string, FetchLike][] = [
    ['accepted', async () => Response.json({ id: 'msg' })],
    ['rate limited', async () => Response.json({ name: 'rate_limit_exceeded' }, { status: 429 })],
    ['unverified sender', async () => Response.json({ name: 'validation_error' }, { status: 403 })],
    ['server error', async () => new Response('oops', { status: 500 })],
    ['redirect', async () => new Response(null, { status: 307, headers: { location: 'https://elsewhere.test/' } })],
    ['network down', async () => { throw new TypeError('network'); }],
  ];

  for (const [label, providerFetch] of outcomes) {
    it(`returns the same 202 for members and strangers when the provider is ${label}`, async () => {
      const deps = makeDeps();
      const calls: Captured[] = [];
      deps.email = resendEmailSender({ apiKey: FAKE_KEY, from: FROM }, { fetch: async (url, init) => (calls.push({ url, init }), providerFetch(url, init)) });
      const member = uniqueEmail('member');
      const invite = await createInvitation(deps.db, { email: member, invitedBy: null }, deps.now());
      const eligible = await call(deps, 'POST', '/v1/auth/email/start', { body: { email: member, invitationToken: invite.token } });
      const stranger = await call(deps, 'POST', '/v1/auth/email/start', { body: { email: uniqueEmail('stranger') } });
      expect(eligible.status).toBe(202);
      expect(stranger.status).toBe(202);
      expect(await eligible.json()).toEqual(await stranger.json());
      expect(calls).toHaveLength(1); // only the eligible address reached the provider
      const logs = deps.logs.join('\n');
      expect(logs).not.toContain(member);
      expect(logs).not.toContain(FAKE_KEY);
      const sentCode = /code is (\d{6})/.exec(JSON.parse(calls[0]!.init.body as string).text as string)![1]!;
      expect(logs).not.toContain(sentCode);
      expect(logs).toMatch(label === 'accepted' ? /email_provider_accepted/ : /email_send_failed/);
      if (label === 'accepted') {
        // The code the provider received completes sign-in exactly once.
        expect((await verify(deps, member, sentCode)).status).toBe(200);
        expect((await verify(deps, member, sentCode)).status).toBe(401);
      }
    });
  }

  it('reports the provider failure code to the operator log only', async () => {
    const deps = makeDeps();
    deps.email = resendEmailSender({ apiKey: FAKE_KEY, from: FROM }, { fetch: async () => Response.json({ name: 'daily_quota_exceeded' }, { status: 429 }) });
    const member = uniqueEmail('quota');
    const invite = await createInvitation(deps.db, { email: member, invitedBy: null }, deps.now());
    const response = await call(deps, 'POST', '/v1/auth/email/start', { body: { email: member, invitationToken: invite.token } });
    expect(await body(response)).toEqual({ status: 'code_sent_if_eligible', expiresInSec: 600 });
    expect(deps.logs.map((l) => JSON.parse(l) as Record<string, unknown>)).toContainEqual({ event: 'email_send_failed', transport: 'resend', reason: 'resend_daily_quota_exceeded', retryable: true });
  });

  it('works through the Worker entry with the native binding shape in production (fake binding)', async () => {
    const sent: { to: string; text: string }[] = [];
    const fakeBinding = { send: async (m: { to: string; text: string }) => (sent.push(m), { messageId: 'cf' }) };
    const prodEnv = { ...prod, EMAIL_TRANSPORT: 'cloudflare-email', EMAIL_FROM: FROM, EMAIL: fakeBinding } as unknown as Env;
    const deps = makeDeps();
    const admin = (await deps.db.prepare("SELECT email FROM members WHERE role = 'admin'").first<{ email: string }>())?.email ?? (await bootstrapAdmin(deps.db, uniqueEmail('admin'), Date.now())).email;
    const sinkCount = async () => (await deps.db.prepare('SELECT COUNT(*) AS n FROM dev_email_sink').first<{ n: number }>())!.n;
    const sinkBefore = await sinkCount();
    const start = async (email: string) => {
      const ctx = createExecutionContext();
      const response = await worker.fetch(
        new Request('https://phoenixbooks.example.test/v1/auth/email/start', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': `2001:db8::${Math.floor(Math.random() * 0xffff).toString(16)}` }, body: JSON.stringify({ email }) }),
        prodEnv,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      return response;
    };
    const a = await start(admin);
    const b = await start(uniqueEmail('nobody'));
    expect([a.status, b.status]).toEqual([202, 202]);
    expect(await a.json()).toEqual(await b.json());
    // The admin may be in a resend cooldown from another test; at most one message, only ever to the admin.
    expect(sent.length).toBeLessThanOrEqual(1);
    for (const m of sent) expect(m.to).toBe(admin);
    // The local sink table is never written in production.
    expect(await sinkCount()).toBe(sinkBefore);
  });
});
