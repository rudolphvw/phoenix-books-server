/**
 * Fixed plain-text templates for admin-console emails (admin sign-in code, invitation, new-title
 * digest). Only the listed fields vary and each is re-validated here, immediately before any
 * provider sees it, so no header or content injection can reach Resend or Cloudflare:
 *
 *  - the recipient must already be a normalised single address;
 *  - codes must be exactly 6 digits, invitation tokens exactly `pbi_` + 43 base64url characters;
 *  - digest titles/authors (catalogue data written by admins) lose control and line-separator
 *    characters, are whitespace-collapsed and length-capped, and at most 20 are listed;
 *  - the invitation's optional server host must be a plain lower-case DNS name (optional port);
 *  - subjects are constants. No HTML, no caller headers, no reply-to. The only link is the
 *    invitation's `https://<server>/connect` page, built from configuration (PUBLIC_ORIGIN), never
 *    from request data, and it carries nothing secret (no code, token or address).
 */
import { EmailDeliveryError, normalizeEmail, type ConsoleEmail } from './email.ts';

export const ADMIN_CODE_SUBJECT = 'Your Phoenix Books admin console code';
export const INVITATION_SUBJECT = 'Your Phoenix Books library invitation';
export const NEW_TITLES_SUBJECT = 'New in the Phoenix Books library';
export const MAX_DIGEST_TITLES = 20;

const CODE = /^\d{6}$/;
const INVITATION_TOKEN = /^pbi_[A-Za-z0-9_-]{43}$/;
/** Bare server host as `new URL(origin).host` gives it: lower-case DNS name, optional port. */
const SERVER_HOST = /^(?=.{1,253}(?::\d{1,5})?$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::\d{1,5})?$/;
export const CONSOLE_IDEMPOTENCY_KEY = /^pb-[a-z]+-[A-Za-z0-9_-]{1,200}$/;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function utcDate(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${hh}:${mm} UTC`;
}

/** One printable line: no control/format/separator characters, collapsed spaces, capped length. */
export function digestLine(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const clean = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

export function renderConsoleEmail(message: ConsoleEmail, now: number): { to: string; subject: string; text: string } {
  const to = normalizeEmail(message.to);
  if (!to || to !== message.to) throw new EmailDeliveryError('invalid_recipient');
  if (typeof message.idempotencyKey !== 'string' || !CONSOLE_IDEMPOTENCY_KEY.test(message.idempotencyKey)) throw new EmailDeliveryError('invalid_message');
  switch (message.kind) {
    case 'admin_code': {
      if (typeof message.code !== 'string' || !CODE.test(message.code)) throw new EmailDeliveryError('invalid_message');
      const minutes = Math.max(1, Math.round((message.expiresAt - now) / 60_000));
      return {
        to,
        subject: ADMIN_CODE_SUBJECT,
        text: [
          `Your Phoenix Books admin console sign-in code is ${message.code}`,
          '',
          `It expires in ${minutes} minutes and can be used once.`,
          'If you did not just try to sign in to the Phoenix Books admin console, do not use this code',
          'and check who can reach your Cloudflare Access session.',
        ].join('\n'),
      };
    }
    case 'invitation': {
      if (typeof message.token !== 'string' || !INVITATION_TOKEN.test(message.token)) throw new EmailDeliveryError('invalid_message');
      if (!Number.isFinite(message.expiresAt) || message.expiresAt <= now) throw new EmailDeliveryError('invalid_message');
      if (message.server !== undefined && (typeof message.server !== 'string' || !SERVER_HOST.test(message.server))) throw new EmailDeliveryError('invalid_message');
      const server = message.server
        ? [
            `Server address: ${message.server}`,
            '',
            `In the app, add the server ${message.server}, then sign in with this email address and the invitation code.`,
            `On your phone you can also open https://${message.server}/connect and tap "Open in Phoenix Books".`,
            '',
          ]
        : [];
      return {
        to,
        subject: INVITATION_SUBJECT,
        text: [
          'You have been invited to Phoenix Books, a private, invite-only audiobook library.',
          '',
          'Your invitation code:',
          '',
          message.token,
          '',
          `It works once, only for this email address, and expires on ${utcDate(message.expiresAt)}.`,
          '',
          ...server,
          'First sign-in:',
          '1. Open the Phoenix Books app.',
          message.server ? `2. On the Server tab, add the server ${message.server} if you have not already; the tab then shows this library's name.` : '2. Open the Server tab, which shows your library once its server is added.',
          '3. Enter this email address.',
          '4. Switch on "First sign-in with an invitation".',
          '5. Paste the invitation code above, then enter the 6-digit sign-in code we email you next.',
          '',
          'Keep this code to yourself. If you were not expecting this invitation, you can ignore this email.',
        ].join('\n'),
      };
    }
    case 'new_titles': {
      if (!Array.isArray(message.titles) || message.titles.length === 0 || message.titles.length > MAX_DIGEST_TITLES) throw new EmailDeliveryError('invalid_message');
      const lines = message.titles.map((t) => {
        const title = digestLine(t?.title, 200);
        const author = digestLine(t?.author, 120);
        if (!title) throw new EmailDeliveryError('invalid_message');
        return author ? `- ${title}, by ${author}` : `- ${title}`;
      });
      return {
        to,
        subject: NEW_TITLES_SUBJECT,
        text: [
          message.titles.length === 1 ? 'A new audiobook is in the Phoenix Books library:' : 'New audiobooks are in the Phoenix Books library:',
          '',
          ...lines,
          '',
          'Open the Phoenix Books app to download and listen.',
          '',
          'You receive this because new-title emails are switched on for your Phoenix Books membership.',
          'You can switch them off in the app’s account settings.',
        ].join('\n'),
      };
    }
    default:
      throw new EmailDeliveryError('invalid_message');
  }
}
