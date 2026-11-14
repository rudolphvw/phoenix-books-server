/**
 * Expo Push Service adapter (FIRST CODE CANDIDATE, opt-in, not a production provider decision).
 *
 * Sources (read 2026-11-09): docs.expo.dev/push-notifications/sending-notifications and /faq.
 * - Send: POST https://exp.host/--/api/v2/push/send, JSON array of <= 100 messages. The response
 *   `data` holds one ticket per message, in order: `{status:'ok', id}` (Expo ACCEPTED the message;
 *   NOT delivered) or `{status:'error', message, details:{error}}`. A whole-request failure is a
 *   4xx/5xx with `errors`.
 * - Receipts: POST https://exp.host/--/api/v2/push/getReceipts `{ids}` (<= 1000). `data` maps ticket
 *   id -> `{status:'ok'}` (handed to APNs/FCM; still not proof the phone displayed it) or
 *   `{status:'error', details:{error}}`. Ids without a receipt yet are omitted. Check about 15
 *   minutes after sending; receipts are cleared after 24 hours.
 * - DeviceNotRegistered (ticket or receipt): stop sending to that token. MessageRateExceeded and
 *   429/5xx/network: retry with exponential backoff. Other 4xx: do not retry.
 * - Optional "enhanced push security": `Authorization: Bearer <access token>`.
 * - Delivery is at-least-once by design and Expo documents NO idempotency mechanism, so this adapter
 *   sends none; the outbox's own dedupe (one event per book, one delivery per event x device, fenced
 *   claims) is the only de-duplication.
 *
 * Network hygiene: one fixed host and fixed paths (no configurable URL), redirects refused (manual),
 * a hard wall-clock timeout that wins even if fetch ignores the abort signal, a byte cap on the
 * response body read as fatal UTF-8, and no token, access token or provider body in logs or results.
 */
import type { PushMessage, PushResult, PushTransport } from './dispatcher.ts';

export const EXPO_SEND_URL = 'https://exp.host/--/api/v2/push/send';
export const EXPO_RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
export const EXPO_RECEIPT_BATCH = 300;
const SEND_RESPONSE_LIMIT = 16 * 1024;
const RECEIPT_RESPONSE_LIMIT = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const TICKET_ID = /^[A-Za-z0-9_-]{1,128}$/;
const ERROR_CODE = /^[A-Za-z_]{1,48}$/;
/** Android channel created by the app before it asks for permission (the app's notifications module). */
export const NEW_TITLES_CHANNEL = 'new-titles';

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export type ExpoPushOptions = {
  fetch: FetchLike;
  /** Optional Expo access token (enhanced push security). Never logged. */
  accessToken: string | null;
  timeoutMs?: number;
};

export type ReceiptResult =
  | { kind: 'ok' }
  | { kind: 'device_not_registered' }
  | { kind: 'rate_limited' }
  | { kind: 'error'; code: string };

export type ReceiptBatch =
  | { outcome: 'ok'; receipts: Map<string, ReceiptResult> }
  | { outcome: 'retry'; code: string }
  | { outcome: 'failed'; code: string };

export interface ReceiptPort {
  readonly kind: string;
  getReceipts(ticketIds: string[]): Promise<ReceiptBatch>;
}

type Raw = { ok: true; status: number; json: unknown } | { ok: false; outcome: 'retry' | 'failed'; code: string };

class TooLarge extends Error {}

async function readCapped(response: Response, limit: number): Promise<string> {
  const declared = response.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new TooLarge();
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new TooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
}

/** One bounded POST to a fixed Expo URL. Never throws; never returns provider text. */
async function postJson(opts: ExpoPushOptions, url: string, payload: unknown, limit: number): Promise<Raw> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const headers: Record<string, string> = { accept: 'application/json', 'content-type': 'application/json' };
  if (opts.accessToken) headers.authorization = `Bearer ${opts.accessToken}`;
  const work = (async (): Promise<Raw> => {
    let response: Response;
    try {
      response = await opts.fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), redirect: 'manual', signal: controller.signal });
    } catch {
      return { ok: false, outcome: 'retry', code: 'provider_network' };
    }
    if (response.status === 0 || (response.status >= 300 && response.status < 400) || response.redirected) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, outcome: 'failed', code: 'provider_redirect' };
    }
    let text: string;
    try {
      text = await readCapped(response, limit);
    } catch (error) {
      if (error instanceof TooLarge) return { ok: false, outcome: 'failed', code: 'provider_oversize' };
      if (controller.signal.aborted) return { ok: false, outcome: 'retry', code: 'provider_timeout' };
      return { ok: false, outcome: 'retry', code: 'provider_body' };
    }
    if (response.status === 429) return { ok: false, outcome: 'retry', code: 'provider_429' };
    if (response.status >= 500) return { ok: false, outcome: 'retry', code: 'provider_5xx' };
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, outcome: response.status === 200 ? 'retry' : 'failed', code: 'provider_malformed' };
    }
    if (response.status !== 200) {
      const code = firstRequestError(json);
      if (code === 'TOO_MANY_REQUESTS') return { ok: false, outcome: 'retry', code: 'provider_429' };
      if (code === 'UNAUTHORIZED') return { ok: false, outcome: 'failed', code: 'provider_unauthorized' };
      return { ok: false, outcome: 'failed', code: `provider_${response.status}`.slice(0, 40) };
    }
    return { ok: true, status: response.status, json };
  })();
  const timeout = new Promise<Raw>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ ok: false, outcome: 'retry', code: 'provider_timeout' });
    }, timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function firstRequestError(json: unknown): string | null {
  const errors = (json as { errors?: unknown } | null)?.errors;
  if (!Array.isArray(errors) || errors.length === 0) return null;
  const code = (errors[0] as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z_]{1,64}$/.test(code) ? code : null;
}

function detailError(entry: Record<string, unknown>): string | null {
  const details = entry.details;
  if (!details || typeof details !== 'object') return null;
  const code = (details as Record<string, unknown>).error;
  return typeof code === 'string' && ERROR_CODE.test(code) ? code : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Expo push message for a new title. Display text is deliberately generic (lock screen). */
export function expoMessage(message: PushMessage) {
  return {
    to: message.token,
    title: message.title,
    body: message.body,
    data: message.data,
    sound: 'default',
    priority: 'default',
    channelId: NEW_TITLES_CHANNEL,
    // A new-title alert is useless after a week; Expo's default would keep it four weeks.
    ttl: 7 * 24 * 60 * 60,
  };
}

export function expoPushTransport(opts: ExpoPushOptions): PushTransport & ReceiptPort {
  return {
    kind: 'expo',
    async send(message: PushMessage): Promise<PushResult> {
      if (message.provider !== 'expo') return { outcome: 'failed', code: 'provider_mismatch' };
      const raw = await postJson(opts, EXPO_SEND_URL, [expoMessage(message)], SEND_RESPONSE_LIMIT);
      if (!raw.ok) return { outcome: raw.outcome, code: raw.code };
      const data = (raw.json as { data?: unknown } | null)?.data;
      if (!Array.isArray(data) || data.length !== 1 || !isRecord(data[0])) return { outcome: 'retry', code: 'provider_malformed' };
      const ticket = data[0];
      if (ticket.status === 'ok') {
        if (typeof ticket.id !== 'string' || !TICKET_ID.test(ticket.id)) return { outcome: 'retry', code: 'provider_malformed' };
        return { outcome: 'accepted', ticketId: ticket.id };
      }
      if (ticket.status !== 'error') return { outcome: 'retry', code: 'provider_malformed' };
      const code = detailError(ticket);
      if (code === 'DeviceNotRegistered') return { outcome: 'invalid_token' };
      if (code === 'MessageRateExceeded') return { outcome: 'retry', code: 'rate_exceeded' };
      return { outcome: 'failed', code: `ticket_${code ?? 'error'}`.slice(0, 40) };
    },
    async getReceipts(ticketIds: string[]): Promise<ReceiptBatch> {
      if (ticketIds.length === 0) return { outcome: 'ok', receipts: new Map() };
      if (ticketIds.length > EXPO_RECEIPT_BATCH || !ticketIds.every((id) => TICKET_ID.test(id))) return { outcome: 'failed', code: 'receipt_request_invalid' };
      const raw = await postJson(opts, EXPO_RECEIPTS_URL, { ids: ticketIds }, RECEIPT_RESPONSE_LIMIT);
      if (!raw.ok) return { outcome: raw.outcome, code: raw.code };
      const data = (raw.json as { data?: unknown } | null)?.data;
      if (!isRecord(data)) return { outcome: 'retry', code: 'provider_malformed' };
      const wanted = new Set(ticketIds);
      const receipts = new Map<string, ReceiptResult>();
      for (const [id, entry] of Object.entries(data)) {
        // Unknown ids are ignored: a receipt can only settle a ticket this batch asked about.
        if (!wanted.has(id) || !isRecord(entry)) continue;
        if (entry.status === 'ok') receipts.set(id, { kind: 'ok' });
        else if (entry.status === 'error') {
          const code = detailError(entry);
          if (code === 'DeviceNotRegistered') receipts.set(id, { kind: 'device_not_registered' });
          else if (code === 'MessageRateExceeded') receipts.set(id, { kind: 'rate_limited' });
          else receipts.set(id, { kind: 'error', code: `receipt_${code ?? 'error'}`.slice(0, 40) });
        }
      }
      return { outcome: 'ok', receipts };
    },
  };
}
