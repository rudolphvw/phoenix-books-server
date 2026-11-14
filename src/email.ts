import { newId } from './crypto.ts';
// Function-level use only, so this import cycle is safe at module evaluation.
import { renderConsoleEmail } from './emailTemplates.ts';

/**
 * Lower-cases and trims an email and checks a conservative shape. Returns null
 * for anything that is not a plausible single address. No provider-specific
 * rewriting (dots, plus tags) is applied: the invited address is the identity.
 */
export function normalizeEmail(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const email = input.trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return null;
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(email)) {
    return null;
  }
  return email;
}

/**
 * `idempotencyKey` is derived from the (random, non-secret) challenge id, so a
 * retried provider call for the same code is deduplicated where the provider
 * documents idempotency (Resend). It never contains the code or the address.
 */
export type SignInCodeMessage = { to: string; code: string; expiresAt: number; idempotencyKey?: string };

/**
 * Admin-console emails. Each kind has ONE fixed template (emailProviders.ts#renderConsoleEmail);
 * only the listed fields vary and every one is re-validated before it reaches a provider.
 * `idempotencyKey` is derived from random, non-secret row ids (never a code, token or address).
 */
export type ConsoleEmail =
  | { kind: 'admin_code'; to: string; code: string; expiresAt: number; idempotencyKey: string }
  /**
   * `server` is the member API's bare host (PUBLIC_ORIGIN's host, never the admin host). When set,
   * the invitation names it and links its https `/connect` page; it carries nothing secret.
   */
  | { kind: 'invitation'; to: string; token: string; expiresAt: number; idempotencyKey: string; server?: string }
  | { kind: 'new_titles'; to: string; titles: { title: string; author: string }[]; idempotencyKey: string };

/** Port for delivering sign-in codes. Implementations must never log the code or the recipient. */
export interface EmailSender {
  readonly kind: string;
  /** Resolves when the provider ACCEPTED the message. That is not proof of delivery to an inbox. */
  sendSignInCode(message: SignInCodeMessage): Promise<void>;
  /**
   * Admin-console emails (admin sign-in code, invitation, new-title digest). Optional so existing
   * senders keep compiling; a sender without it makes those features report "email unavailable".
   * Same contract: resolves on provider acceptance; never logs the recipient, code or token.
   */
  sendConsoleEmail?(message: ConsoleEmail): Promise<void>;
}

export class EmailNotConfiguredError extends Error {
  constructor() {
    super('email_not_configured');
  }
}

/**
 * Operator-safe failure. `code` is a fixed identifier from an allowlist (never a
 * raw provider message, body, token, address or sign-in code).
 */
export class EmailDeliveryError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, retryable = false) {
    super(`email_delivery_failed:${code}`);
    this.code = code;
    this.retryable = retryable;
  }
}

/** Fail-closed sender used when no provider is configured (including production today). */
export const unconfiguredEmailSender: EmailSender = {
  kind: 'unconfigured',
  async sendSignInCode() {
    throw new EmailNotConfiguredError();
  },
  async sendConsoleEmail() {
    throw new EmailNotConfiguredError();
  },
};

/**
 * EMAIL_TRANSPORT=none (a demo server that must send no email): sign-in starts are answered
 * exactly as with a provider, but every delivery is refused here (logged as not_configured), so
 * only the app-review account, whose fixed code is never emailed, can complete a sign-in. Unlike
 * 'unconfigured' it does not turn sign-in into a 503 for everyone. No console emails either.
 */
export const noEmailSender: EmailSender = {
  kind: 'none',
  async sendSignInCode() {
    throw new EmailNotConfiguredError();
  },
};

/**
 * LOCAL/TEST ONLY: records the code in the dev_email_sink D1 table so the local
 * operator CLI (`npm run ops -- dev:codes`) can show it. Nothing is sent.
 * createRuntime only constructs this for local/test environments on loopback hosts.
 */
export function localSinkEmailSender(db: D1Database): EmailSender {
  return {
    kind: 'local-sink',
    async sendSignInCode({ to, code, expiresAt }) {
      await db
        .prepare('INSERT INTO dev_email_sink (id, to_email, code, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
        .bind(newId('mail'), to, code, Date.now(), expiresAt)
        .run();
    },
    async sendConsoleEmail(message) {
      // Same fixed templates and validation as the providers; nothing leaves the machine.
      const { to, subject, text } = renderConsoleEmail(message, Date.now());
      await db
        .prepare('INSERT INTO dev_email_outbox (id, kind, to_email, subject, body, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(newId('mail'), message.kind, to, subject, text, Date.now())
        .run();
    },
  };
}
