/**
 * Transactional sign-in-code email adapters (opt-in; no default provider).
 *
 *  - `cloudflareEmailSender`: Cloudflare Email Service through a native
 *    `send_email` Workers binding (no provider token inside the Worker).
 *    Arbitrary recipients require Workers Paid; this code does not assume the
 *    account has it. Contract: https://developers.cloudflare.com/email-service/api/send-emails/workers-api/
 *  - `resendEmailSender`: Resend's REST API (POST https://api.resend.com/emails)
 *    with a backend-only API key secret and an Idempotency-Key.
 *    Contract: https://resend.com/docs/api-reference/emails/send-email
 *
 * Both adapters:
 *  - send FIXED content (subject and text built here; only the 6-digit code
 *    and the lifetime vary). No HTML, no caller-supplied headers, no reply-to;
 *  - re-validate the normalised recipient and the code shape, so no header or
 *    content injection can reach the provider;
 *  - bound the call with a timeout and report failures only as allowlisted,
 *    operator-safe codes (EmailDeliveryError). Raw provider messages, bodies,
 *    the API key, the recipient and the code are never logged or rethrown.
 *
 * Success means "the provider accepted the message", not "it was delivered".
 *
 * `sendConsoleEmail` (admin console: admin code, invitation, new-title digest) goes through the
 * same hardened call, with fixed templates from emailTemplates.ts and a required idempotency key.
 * Announcements send one single-recipient message per member (bounded and sequential) rather
 * than Resend's batch endpoint: each message then has its own Idempotency-Key, so a retry after a
 * partial failure is deduplicated per recipient (a batch shares one key for the whole request).
 */
import { EmailDeliveryError, normalizeEmail, type EmailSender, type SignInCodeMessage } from './email.ts';
import { renderConsoleEmail } from './emailTemplates.ts';

export const SENDER_DISPLAY_NAME = 'Phoenix Books';
export const SIGN_IN_SUBJECT = 'Your Phoenix Books sign-in code';
export const PROVIDER_TIMEOUT_MS = 8_000;
export const RESEND_ENDPOINT = 'https://api.resend.com/emails';
const MAX_PROVIDER_RESPONSE_BYTES = 4096;
const CODE = /^\d{6}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{1,200}$/;

/** The only text a sign-in email ever contains. */
export function signInCodeText(code: string, expiresAt: number, now: number): string {
  const minutes = Math.max(1, Math.round((expiresAt - now) / 60_000));
  return [
    `Your Phoenix Books sign-in code is ${code}`,
    '',
    `It expires in ${minutes} minutes and can be used once.`,
    'If you did not try to sign in to Phoenix Books, you can ignore this email.',
    'Phoenix Books staff will never ask you for this code.',
  ].join('\n');
}

function checkedMessage(message: SignInCodeMessage): { to: string; code: string } {
  const to = normalizeEmail(message.to);
  if (!to || to !== message.to) throw new EmailDeliveryError('invalid_recipient');
  if (typeof message.code !== 'string' || !CODE.test(message.code)) throw new EmailDeliveryError('invalid_message');
  return { to, code: message.code };
}

function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new EmailDeliveryError('provider_timeout', true));
    }, timeoutMs);
  });
  return Promise.race([work(controller.signal), timeout]).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------------------
// Cloudflare Email Service (native binding)

/** Minimal structural port of the `send_email` binding's builder form (see worker-configuration.d.ts SendEmail). */
export type SendEmailBinding = {
  send(message: { from: { name: string; email: string }; to: string; subject: string; text: string }): Promise<{ messageId?: unknown } | undefined | void>;
};

/** Documented `error.code` values (Email Service Workers API). Anything else becomes provider_error. */
const CLOUDFLARE_CODES = new Map<string, boolean>([
  ['E_VALIDATION_ERROR', false],
  ['E_FIELD_MISSING', false],
  ['E_TOO_MANY_RECIPIENTS', false],
  ['E_TOO_MANY_ATTACHMENTS', false],
  ['E_CONTENT_TOO_LARGE', false],
  ['E_SENDER_NOT_VERIFIED', false],
  ['E_SENDER_DOMAIN_NOT_AVAILABLE', false],
  ['E_RECIPIENT_NOT_ALLOWED', false],
  ['E_RECIPIENT_SUPPRESSED', false],
  ['E_ACCOUNT_SUSPENDED', false],
  ['E_RATE_LIMIT_EXCEEDED', true],
  ['E_DAILY_LIMIT_EXCEEDED', false],
  ['E_DELIVERY_FAILED', true],
  ['E_INTERNAL_SERVER_ERROR', true],
  ['E_HEADER_NOT_ALLOWED', false],
  ['E_HEADER_USE_API_FIELD', false],
  ['E_HEADER_VALUE_INVALID', false],
  ['E_HEADER_VALUE_TOO_LONG', false],
  ['E_HEADER_NAME_INVALID', false],
  ['E_HEADERS_TOO_LARGE', false],
  ['E_HEADERS_TOO_MANY', false],
]);

export function cloudflareEmailSender(binding: SendEmailBinding, from: string, opts: { timeoutMs?: number; now?: () => number } = {}): EmailSender {
  const now = opts.now ?? (() => Date.now());
  return {
    kind: 'cloudflare-email',
    async sendSignInCode(message) {
      const { to, code } = checkedMessage(message);
      try {
        await withTimeout(
          () => binding.send({ from: { name: SENDER_DISPLAY_NAME, email: from }, to, subject: SIGN_IN_SUBJECT, text: signInCodeText(code, message.expiresAt, now()) }),
          opts.timeoutMs ?? PROVIDER_TIMEOUT_MS,
        );
      } catch (error) {
        throw cloudflareFailure(error);
      }
    },
    async sendConsoleEmail(message) {
      const { to, subject, text } = renderConsoleEmail(message, now());
      try {
        await withTimeout(() => binding.send({ from: { name: SENDER_DISPLAY_NAME, email: from }, to, subject, text }), opts.timeoutMs ?? PROVIDER_TIMEOUT_MS);
      } catch (error) {
        throw cloudflareFailure(error);
      }
    },
  };
}

function cloudflareFailure(error: unknown): EmailDeliveryError {
  if (error instanceof EmailDeliveryError) return error;
  const raw = (error as { code?: unknown } | null)?.code;
  if (typeof raw === 'string' && CLOUDFLARE_CODES.has(raw)) return new EmailDeliveryError(`cloudflare_${raw.slice(2).toLowerCase()}`, CLOUDFLARE_CODES.get(raw));
  return new EmailDeliveryError('provider_error');
}

// ---------------------------------------------------------------------------
// Resend (REST)

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/**
 * Documented Resend status/name pairs that can answer a send
 * (https://resend.com/docs/api-reference/errors, checked 13 November 2026). The reference
 * documents each `name` under specific HTTP statuses, not on its own, so a name is trusted only
 * together with its status. Anything else (an unknown name, or a known name under a status the
 * reference does not pair it with, such as `validation_error` on a 429 or 5xx) gets a generic
 * status-based code, which is never treated as proof that the message was refused.
 */
const RESEND_DOCUMENTED: Readonly<Record<number, ReadonlySet<string>>> = {
  400: new Set(['invalid_idempotency_key', 'validation_error']),
  401: new Set(['missing_api_key', 'restricted_api_key', 'validation_error']),
  403: new Set(['email_above_quota', 'invalid_permission', 'restricted_api_key', 'suspended_api_key', 'validation_error']),
  409: new Set(['concurrent_idempotent_requests', 'invalid_idempotent_request']),
  422: new Set(['invalid_parameter', 'missing_required_field', 'missing_required_parameter']),
  429: new Set(['daily_quota_exceeded', 'monthly_quota_exceeded', 'rate_limit_exceeded']),
  500: new Set(['application_error']),
  503: new Set(['service_unavailable']),
};

/** Reads at most `max` bytes of a body and cancels the rest. */
async function boundedText(response: Response, max: number): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
}

function resendFailure(status: number, name: unknown): EmailDeliveryError {
  const retryable = status === 429 || status >= 500 || name === 'concurrent_idempotent_requests';
  if (typeof name === 'string' && Object.hasOwn(RESEND_DOCUMENTED, status) && RESEND_DOCUMENTED[status]!.has(name)) return new EmailDeliveryError(`resend_${name}`, retryable);
  if (status === 401 || status === 403) return new EmailDeliveryError('provider_auth_or_permission', false);
  if (status === 429) return new EmailDeliveryError('provider_rate_limited', true);
  if (status >= 500) return new EmailDeliveryError('provider_unavailable', true);
  return new EmailDeliveryError(`provider_status_${status >= 100 && status < 600 ? status : 'invalid'}`, false);
}

export function resendEmailSender(
  config: { apiKey: string; from: string },
  opts: { fetch?: FetchLike; timeoutMs?: number; now?: () => number } = {},
): EmailSender {
  const fetchImpl: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init));
  const now = opts.now ?? (() => Date.now());
  async function post(payload: { to: string; subject: string; text: string }, idempotencyKey: string | undefined): Promise<void> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${config.apiKey}`,
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': 'phoenix-books-api',
    };
    if (idempotencyKey !== undefined) {
      if (!IDEMPOTENCY_KEY.test(idempotencyKey)) throw new EmailDeliveryError('invalid_message');
      headers['idempotency-key'] = idempotencyKey;
    }
    const body = JSON.stringify({ from: `${SENDER_DISPLAY_NAME} <${config.from}>`, to: [payload.to], subject: payload.subject, text: payload.text });
    await withTimeout(async (signal) => {
      let response: Response;
      try {
        response = await fetchImpl(RESEND_ENDPOINT, { method: 'POST', headers, body, redirect: 'manual', signal });
      } catch {
        throw new EmailDeliveryError(signal.aborted ? 'provider_timeout' : 'provider_unreachable', true);
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw new EmailDeliveryError('provider_redirect_refused');
      }
      const text = await boundedText(response, MAX_PROVIDER_RESPONSE_BYTES);
      let parsed: { id?: unknown; name?: unknown } | null = null;
      try {
        parsed = text ? (JSON.parse(text) as { id?: unknown; name?: unknown }) : null;
      } catch {
        parsed = null;
      }
      if (response.status !== 200) throw resendFailure(response.status, parsed?.name);
      if (!parsed || typeof parsed.id !== 'string' || parsed.id.length === 0 || parsed.id.length > 128) {
        // Accepted status but an unexpected body: do not claim success, do not retry blindly.
        throw new EmailDeliveryError('provider_invalid_response');
      }
    }, opts.timeoutMs ?? PROVIDER_TIMEOUT_MS);
  }
  return {
    kind: 'resend',
    async sendSignInCode(message) {
      const { to, code } = checkedMessage(message);
      await post({ to, subject: SIGN_IN_SUBJECT, text: signInCodeText(code, message.expiresAt, now()) }, message.idempotencyKey);
    },
    async sendConsoleEmail(message) {
      const rendered = renderConsoleEmail(message, now());
      await post(rendered, message.idempotencyKey);
    },
  };
}

// ---------------------------------------------------------------------------
// "Definitely not accepted" (admin console announcements, docs/configuration.md#admin-console)

/**
 * Outcomes that PROVE the provider did not accept the message. Everything else is ambiguous
 * (the caller records "unknown" and never retries automatically). Neither provider's error
 * reference says "not sent" in so many words, so the list is deliberately narrow: refusals
 * made before any request left the Worker, and documented refusals of the request itself
 * (authentication/authorisation and request validation), which cannot have created a message.
 * Quota, rate-limit, 5xx, idempotency conflicts (409 concurrent_idempotent_requests,
 * invalid_idempotent_request), delivery failures and anything unlisted are ambiguous.
 *
 * Sources (checked 13 November 2026):
 *  - Resend: https://resend.com/docs/api-reference/errors
 *  - Cloudflare Email Service Workers binding: https://developers.cloudflare.com/email-service/api/send-emails/workers-api/
 */
export const DEFINITELY_NOT_ACCEPTED: ReadonlySet<string> = new Set([
  // Refused locally: no request was made (template/recipient validation, transport unset).
  'invalid_recipient',
  'invalid_message',
  'not_configured',
  // Resend 400/401/403/422: the API key or the request was refused. These codes are produced
  // only for the status/name pairs the reference documents (RESEND_DOCUMENTED), so a refusal
  // name arriving with a 409, 429 or 5xx status is not on this list.
  'resend_validation_error',
  'resend_missing_api_key',
  'resend_restricted_api_key',
  'resend_suspended_api_key',
  'resend_invalid_permission',
  'resend_invalid_idempotency_key',
  'resend_missing_required_field',
  'resend_missing_required_parameter',
  'resend_invalid_parameter',
  // Cloudflare binding: payload, sender, recipient or account validation.
  'cloudflare_validation_error',
  'cloudflare_field_missing',
  'cloudflare_too_many_recipients',
  'cloudflare_too_many_attachments',
  'cloudflare_content_too_large',
  'cloudflare_sender_not_verified',
  'cloudflare_sender_domain_not_available',
  'cloudflare_recipient_not_allowed',
  'cloudflare_recipient_suppressed',
  'cloudflare_account_suspended',
  'cloudflare_header_not_allowed',
  'cloudflare_header_use_api_field',
  'cloudflare_header_value_invalid',
  'cloudflare_header_value_too_long',
  'cloudflare_header_name_invalid',
  'cloudflare_headers_too_large',
  'cloudflare_headers_too_many',
]);

export function definitelyNotAccepted(code: string): boolean {
  return DEFINITELY_NOT_ACCEPTED.has(code);
}
