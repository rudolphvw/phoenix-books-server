import { base64url, randomBytes } from '../crypto.ts';
import type { ReceiptPort } from './expoPush.ts';
import { FENCE_DB_NOW_MS, FENCE_RETENTION_MS } from './member.ts';
import { openToken, PushTokenCryptoError, type PushTokenKeyring } from './tokenCrypto.ts';

/**
 * New-title push notification outbox dispatcher.
 *
 * Publication (admin/books.ts) writes one durable `notification_events` row per
 * book, deduplicated by `book_published:<bookId>`, in the same transaction as
 * the ready -> published transition. This dispatcher:
 *   1. fans each pending event out to one delivery per registered device of an
 *      active, opted-in member whose registering session is still valid
 *      (UNIQUE(event_id, device_id) makes it idempotent);
 *   2. claims each due delivery atomically (lease) so two dispatchers cannot
 *      send the same delivery;
 *   3. RE-CHECKS eligibility immediately before sending: member still active,
 *      preference still on, book still published, device still registered AND
 *      the session that registered it still unrevoked and unexpired;
 *   4. records sent / skipped / invalid_token (device removed) / retry with
 *      backoff / failed after MAX_ATTEMPTS. 'sent' means the provider ACCEPTED
 *      the message, never that a phone displayed it. For providers with
 *      receipts (Expo) the ticket is kept and `checkReceipts` records the later
 *      receipt (migrations/0003).
 * Every claim gets a random fencing token; completion, retry scheduling and
 * device cleanup only apply while that claim is current, so a stalled
 * dispatcher whose lease expired cannot overwrite a newer outcome or delete a
 * re-registered token. Tokens are decrypted only in memory for the send and
 * are never logged or returned. Delivery is disabled unless PUSH_DELIVERY=expo
 * is explicitly configured and validated (config.ts); no cron trigger is
 * provisioned (docs/configuration.md#push-notifications).
 */

export type NewTitleData = { v: 1; type: 'new_title'; bookId: string; iss: string };

export type PushMessage = {
  provider: 'expo' | 'fcm' | 'apns';
  token: string;
  title: string;
  body: string;
  /**
   * Versioned, minimal tap payload: the app validates `v`, `type`, an id-shaped
   * `bookId` and that `iss` equals its own pinned API origin. No URL, path or
   * display data is ever carried here.
   */
  data: NewTitleData;
  /**
   * Stable per (event, device) across retries and reclaims. Forwarded only to
   * providers that document de-duplication; Expo documents none, so the Expo
   * adapter does not send it (Expo delivery is at-least-once).
   */
  idempotencyKey: string;
};

/** Lock-screen text: deliberately generic. Title/author appear only in the app after an access check. */
export const NEW_TITLE_TITLE = 'New in Phoenix Books';
export const NEW_TITLE_BODY = 'A new title was added to the shared library.';

export type PushResult =
  /** Final for this transport (no receipts), e.g. test fakes. */
  | { outcome: 'sent' }
  /** The provider accepted the message and issued a ticket; a receipt is checked later. NOT delivery. */
  | { outcome: 'accepted'; ticketId: string }
  | { outcome: 'invalid_token' }
  | { outcome: 'retry'; code: string }
  | { outcome: 'failed'; code: string };

export interface PushTransport {
  readonly kind: string;
  send(message: PushMessage): Promise<PushResult>;
}

export const MAX_ATTEMPTS = 5;
export const CLAIM_LEASE_MS = 5 * 60_000;
/** Upper bound on one provider call; well inside the claim lease. */
export const DEFAULT_TRANSPORT_TIMEOUT_MS = 15_000;
const BASE_BACKOFF_MS = 60_000;
/** Expo: check receipts ~15 minutes after acceptance; receipts are cleared after 24 hours. */
export const RECEIPT_FIRST_CHECK_MS = 15 * 60_000;
export const RECEIPT_RETENTION_MS = 24 * 60 * 60_000;
export const MAX_RECEIPT_ATTEMPTS = 6;

export type DispatchSummary = {
  fannedOut: number;
  deliveriesCreated: number;
  sent: number;
  skipped: number;
  invalidTokens: number;
  retried: number;
  failed: number;
  /** Results that arrived after this dispatcher lost its claim; discarded. */
  staleResults: number;
};

/** Binds ?9 to the current time (session validity). */
const ELIGIBLE_RECIPIENTS = `
  FROM push_devices d
  JOIN members m ON m.id = d.member_id AND m.status = 'active'
  JOIN sessions s ON s.id = d.session_id AND s.member_id = d.member_id AND s.revoked_at IS NULL AND s.expires_at > ?9
  LEFT JOIN notification_preferences p ON p.member_id = m.id
  WHERE COALESCE(p.new_titles, 1) = 1 AND d.fence IS NOT NULL`;

async function sendBounded(transport: PushTransport, message: PushMessage, timeoutMs: number): Promise<PushResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      transport.send(message),
      new Promise<PushResult>((resolve) => {
        timer = setTimeout(() => resolve({ outcome: 'retry', code: 'transport_timeout' }), timeoutMs);
      }),
    ]);
  } catch {
    return { outcome: 'retry', code: 'transport_error' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Exactly-once delivery to a phone cannot be guaranteed: a provider call that
 * times out (or whose dispatcher dies) may still have been delivered, and the
 * delivery is retried after the lease. The fencing token guarantees that a
 * late result can never overwrite a newer one or delete a newer registration.
 */
export async function dispatchNotifications(
  db: D1Database,
  transport: PushTransport,
  keyring: PushTokenKeyring,
  now: number,
  opts: { maxDeliveries?: number; transportTimeoutMs?: number; issuer?: string } = {},
): Promise<DispatchSummary> {
  if (transport.kind === 'disabled') throw new Error('push delivery is disabled');
  if (transport.kind === 'expo' && !opts.issuer) throw new Error('the expo transport needs the configured issuer origin');
  const issuer = opts.issuer ?? 'http://localhost';
  const timeoutMs = opts.transportTimeoutMs ?? DEFAULT_TRANSPORT_TIMEOUT_MS;
  if (!(timeoutMs > 0 && timeoutMs <= CLAIM_LEASE_MS / 4)) throw new Error('transport timeout must be positive and well inside the claim lease');
  const summary: DispatchSummary = { fannedOut: 0, deliveriesCreated: 0, sent: 0, skipped: 0, invalidTokens: 0, retried: 0, failed: 0, staleResults: 0 };

  const events = await db.prepare("SELECT id, book_id FROM notification_events WHERE status = 'pending' ORDER BY created_at LIMIT 20").all<{ id: string; book_id: string }>();
  for (const event of events.results) {
    const [insert] = await db.batch([
      db
        .prepare(
          `INSERT INTO notification_deliveries (id, event_id, member_id, device_id, status, attempts, next_attempt_at, created_at, updated_at)
           SELECT 'dlv_' || lower(hex(randomblob(16))), ?1, d.member_id, d.id, 'pending', 0, ?2, ?2, ?2
           ${ELIGIBLE_RECIPIENTS}
             AND EXISTS (SELECT 1 FROM books b WHERE b.id = ?3 AND b.status = 'published')
           ON CONFLICT (event_id, device_id) DO NOTHING`,
        )
        .bind(event.id, now, event.book_id, null, null, null, null, null, now),
      db.prepare("UPDATE notification_events SET status = 'fanned_out', fanned_out_at = ?2 WHERE id = ?1 AND status = 'pending'").bind(event.id, now),
    ]);
    summary.fannedOut++;
    summary.deliveriesCreated += insert!.meta.changes ?? 0;
  }

  const due = await db
    .prepare("SELECT id FROM notification_deliveries WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?")
    .bind(now, opts.maxDeliveries ?? 100)
    .all<{ id: string }>();

  for (const { id } of due.results) {
    // Fencing token: unique per claim. Every later write for this attempt requires it.
    const claimToken = base64url(randomBytes(16));
    const claimed = await db
      .prepare(
        `UPDATE notification_deliveries SET attempts = attempts + 1, claim_token = ?4, next_attempt_at = ?2, updated_at = ?3
         WHERE id = ?1 AND status = 'pending' AND next_attempt_at <= ?3 RETURNING attempts`,
      )
      .bind(id, now + CLAIM_LEASE_MS, now, claimToken)
      .first<{ attempts: number }>();
    if (!claimed) continue;

    const finish = (status: string, result: string, nextAttemptAt = now) =>
      db
        .prepare(
          `UPDATE notification_deliveries SET status = ?2, last_result = ?3, next_attempt_at = ?4, updated_at = ?5
           WHERE id = ?1 AND claim_token = ?6 AND status = 'pending'`,
        )
        .bind(id, status, result, nextAttemptAt, now, claimToken);
    /** Deletes a device only if THIS claim recorded the given final status and the row still holds the token we used. */
    const removeDevice = (deviceId: string, column: 'token_fingerprint' | 'token_ciphertext', value: string, status: string) =>
      db
        .prepare(
          `DELETE FROM push_devices WHERE id = ?1 AND ${column} = ?2
             AND EXISTS (SELECT 1 FROM notification_deliveries WHERE id = ?3 AND claim_token = ?4 AND status = ?5)`,
        )
        .bind(deviceId, value, id, claimToken, status);
    const applied = (result: D1Result | undefined) => (result?.meta.changes ?? 0) === 1;

    const target = await db
      .prepare(
        `SELECT pd.id AS device_id, pd.member_id, pd.installation_id, pd.provider, pd.token_ciphertext, pd.token_fingerprint,
                b.id AS book_id
         FROM notification_deliveries nd
         JOIN notification_events e ON e.id = nd.event_id
         JOIN push_devices pd ON pd.id = nd.device_id AND pd.member_id = nd.member_id
         JOIN members m ON m.id = nd.member_id AND m.status = 'active'
         JOIN sessions s ON s.id = pd.session_id AND s.member_id = pd.member_id AND s.revoked_at IS NULL AND s.expires_at > ?2
         LEFT JOIN notification_preferences p ON p.member_id = m.id
         JOIN books b ON b.id = e.book_id AND b.status = 'published'
         WHERE nd.id = ?1 AND COALESCE(p.new_titles, 1) = 1 AND pd.fence IS NOT NULL`,
      )
      .bind(id, now)
      .first<{
        device_id: string;
        member_id: string;
        installation_id: string;
        provider: PushMessage['provider'];
        token_ciphertext: string;
        token_fingerprint: string;
        book_id: string;
      }>();

    if (!target) {
      if (applied(await finish('skipped', 'ineligible').run())) summary.skipped++;
      else summary.staleResults++;
      continue;
    }

    let token: string;
    try {
      token = await openToken(keyring, target.token_ciphertext, target.member_id, target.installation_id);
    } catch (error) {
      // Tampered, wrong/unknown key or malformed: the registration is unusable. Fail this
      // delivery and drop that exact ciphertext; the app re-registers on its next start.
      const reason = error instanceof PushTokenCryptoError ? error.reason : 'unknown';
      const [done] = await db.batch([finish('failed', `token_${reason}`.slice(0, 40)), removeDevice(target.device_id, 'token_ciphertext', target.token_ciphertext, 'failed')]);
      if (applied(done)) summary.failed++;
      else summary.staleResults++;
      continue;
    }

    const result = await sendBounded(
      transport,
      {
        provider: target.provider,
        token,
        title: NEW_TITLE_TITLE,
        body: NEW_TITLE_BODY,
        data: { v: 1, type: 'new_title', bookId: target.book_id, iss: issuer },
        idempotencyKey: id,
      },
      timeoutMs,
    );

    if (result.outcome === 'sent') {
      if (applied(await finish('sent', 'sent').run())) summary.sent++;
      else summary.staleResults++;
    } else if (result.outcome === 'accepted') {
      // Accepted by the provider, not delivered: keep the ticket for a later receipt check.
      const accepted = await db
        .prepare(
          `UPDATE notification_deliveries SET status = 'sent', last_result = 'accepted', provider_ticket = ?2, ticket_fingerprint = ?3,
             accepted_at = ?4, receipt_status = 'pending', receipt_check_at = ?5, receipt_attempts = 0, next_attempt_at = ?4, updated_at = ?4
           WHERE id = ?1 AND claim_token = ?6 AND status = 'pending'`,
        )
        .bind(id, result.ticketId, target.token_fingerprint, now, now + RECEIPT_FIRST_CHECK_MS, claimToken)
        .run();
      if (applied(accepted)) summary.sent++;
      else summary.staleResults++;
    } else if (result.outcome === 'invalid_token') {
      const [done] = await db.batch([finish('invalid_token', 'invalid_token'), removeDevice(target.device_id, 'token_fingerprint', target.token_fingerprint, 'invalid_token')]);
      if (applied(done)) summary.invalidTokens++;
      else summary.staleResults++;
    } else if (result.outcome === 'retry' && claimed.attempts < MAX_ATTEMPTS) {
      if (applied(await finish('pending', result.code.slice(0, 40), now + BASE_BACKOFF_MS * 2 ** (claimed.attempts - 1)).run())) summary.retried++;
      else summary.staleResults++;
    } else {
      if (applied(await finish('failed', result.code.slice(0, 40)).run())) summary.failed++;
      else summary.staleResults++;
    }
  }
  return summary;
}

export type ReceiptSummary = { checked: number; ok: number; errors: number; deviceRemoved: number; requeued: number; unknown: number; notReady: number; batchRetried: number; staleResults: number };

/**
 * Records provider receipts for accepted tickets. A receipt `ok` means the provider handed the
 * message to APNs/FCM; it is still not proof that a phone displayed it. Claims are fenced with
 * claim_token (as for sends), so a stalled checker cannot overwrite a newer outcome, and a
 * DeviceNotRegistered receipt deletes the device only while it still holds the token the ticket
 * was issued for (a re-registered device is never removed by an old receipt).
 */
export async function checkReceipts(db: D1Database, port: ReceiptPort, now: number, opts: { maxTickets?: number } = {}): Promise<ReceiptSummary> {
  const summary: ReceiptSummary = { checked: 0, ok: 0, errors: 0, deviceRemoved: 0, requeued: 0, unknown: 0, notReady: 0, batchRetried: 0, staleResults: 0 };
  const limit = Math.min(opts.maxTickets ?? 300, 300);
  const due = await db
    .prepare(
      `SELECT id FROM notification_deliveries WHERE status = 'sent' AND receipt_status = 'pending' AND receipt_check_at <= ?1
       ORDER BY receipt_check_at LIMIT ?2`,
    )
    .bind(now, limit)
    .all<{ id: string }>();
  const claimToken = base64url(randomBytes(16));
  const claimed: { id: string; ticket: string; device_id: string; fingerprint: string; accepted_at: number; attempts: number; receipt_attempts: number }[] = [];
  for (const { id } of due.results) {
    const row = await db
      .prepare(
        `UPDATE notification_deliveries SET claim_token = ?2, receipt_check_at = ?3, receipt_attempts = receipt_attempts + 1, updated_at = ?4
         WHERE id = ?1 AND status = 'sent' AND receipt_status = 'pending' AND receipt_check_at <= ?4
         RETURNING provider_ticket AS ticket, device_id, ticket_fingerprint AS fingerprint, accepted_at, attempts, receipt_attempts`,
      )
      .bind(id, claimToken, now + CLAIM_LEASE_MS, now)
      .first<{ ticket: string | null; device_id: string; fingerprint: string | null; accepted_at: number | null; attempts: number; receipt_attempts: number }>();
    if (!row) continue;
    if (!row.ticket || !row.fingerprint || row.accepted_at === null) {
      // Not a receipt-tracked delivery (should not happen): close it as unknown.
      await settle(db, id, claimToken, now, 'unknown', 'receipt_missing_ticket');
      summary.unknown++;
      continue;
    }
    claimed.push({ id, ticket: row.ticket, device_id: row.device_id, fingerprint: row.fingerprint, accepted_at: row.accepted_at, attempts: row.attempts, receipt_attempts: row.receipt_attempts });
  }
  if (claimed.length === 0) return summary;
  summary.checked = claimed.length;

  const batch = await port.getReceipts(claimed.map((c) => c.ticket));
  if (batch.outcome !== 'ok') {
    for (const c of claimed) {
      const expired = now - c.accepted_at >= RECEIPT_RETENTION_MS || c.receipt_attempts >= MAX_RECEIPT_ATTEMPTS || batch.outcome === 'failed';
      const result = expired
        ? await settle(db, c.id, claimToken, now, 'unknown', batch.code)
        : await reschedule(db, c.id, claimToken, now, now + RECEIPT_FIRST_CHECK_MS * 2 ** (c.receipt_attempts - 1), batch.code);
      if (!result) summary.staleResults++;
      else if (expired) summary.unknown++;
      else summary.batchRetried++;
    }
    return summary;
  }

  for (const c of claimed) {
    const receipt = batch.receipts.get(c.ticket);
    let ok: boolean;
    if (!receipt) {
      const expired = now - c.accepted_at >= RECEIPT_RETENTION_MS || c.receipt_attempts >= MAX_RECEIPT_ATTEMPTS;
      ok = expired
        ? await settle(db, c.id, claimToken, now, 'unknown', 'receipt_unavailable')
        : await reschedule(db, c.id, claimToken, now, now + RECEIPT_FIRST_CHECK_MS * 2 ** (c.receipt_attempts - 1), 'receipt_not_ready');
      if (ok) {
        if (expired) summary.unknown++;
        else summary.notReady++;
      }
    } else if (receipt.kind === 'ok') {
      ok = await settle(db, c.id, claimToken, now, 'ok', 'receipt_ok');
      if (ok) summary.ok++;
    } else if (receipt.kind === 'device_not_registered') {
      const [done, removed] = await db.batch([
        settleStatement(db, c.id, claimToken, now, 'error', 'receipt_device_not_registered'),
        db
          .prepare(
            `DELETE FROM push_devices WHERE id = ?1 AND token_fingerprint = ?2
               AND EXISTS (SELECT 1 FROM notification_deliveries WHERE id = ?3 AND claim_token = ?4 AND receipt_status = 'error')`,
          )
          .bind(c.device_id, c.fingerprint, c.id, claimToken),
      ]);
      ok = (done?.meta.changes ?? 0) === 1;
      if (ok) {
        summary.errors++;
        summary.deviceRemoved += removed?.meta.changes ?? 0;
      }
    } else if (receipt.kind === 'rate_limited' && c.attempts < MAX_ATTEMPTS) {
      // The provider dropped it for rate: send again later through the normal (re-checked) path.
      const requeue = await db
        .prepare(
          `UPDATE notification_deliveries SET status = 'pending', last_result = 'receipt_rate_exceeded', next_attempt_at = ?3,
             provider_ticket = NULL, ticket_fingerprint = NULL, accepted_at = NULL, receipt_status = NULL, receipt_check_at = NULL, updated_at = ?4
           WHERE id = ?1 AND claim_token = ?2 AND status = 'sent' AND receipt_status = 'pending'`,
        )
        .bind(c.id, claimToken, now + BASE_BACKOFF_MS * 2 ** (c.attempts - 1), now)
        .run();
      ok = (requeue.meta.changes ?? 0) === 1;
      if (ok) summary.requeued++;
    } else {
      ok = await settle(db, c.id, claimToken, now, 'error', receipt.kind === 'error' ? receipt.code : 'receipt_rate_exceeded');
      if (ok) summary.errors++;
    }
    if (!ok) summary.staleResults++;
  }
  return summary;
}

function settleStatement(db: D1Database, id: string, claimToken: string, now: number, status: 'ok' | 'error' | 'unknown', result: string) {
  return db
    .prepare(
      `UPDATE notification_deliveries SET receipt_status = ?3, last_result = ?4, receipt_check_at = NULL, updated_at = ?5
       WHERE id = ?1 AND claim_token = ?2 AND status = 'sent' AND receipt_status = 'pending'`,
    )
    .bind(id, claimToken, status, result.slice(0, 40), now);
}

async function settle(db: D1Database, id: string, claimToken: string, now: number, status: 'ok' | 'error' | 'unknown', result: string): Promise<boolean> {
  return ((await settleStatement(db, id, claimToken, now, status, result).run()).meta.changes ?? 0) === 1;
}

async function reschedule(db: D1Database, id: string, claimToken: string, now: number, at: number, result: string): Promise<boolean> {
  const r = await db
    .prepare(
      `UPDATE notification_deliveries SET receipt_check_at = ?3, last_result = ?4, updated_at = ?5
       WHERE id = ?1 AND claim_token = ?2 AND status = 'sent' AND receipt_status = 'pending'`,
    )
    .bind(id, claimToken, at, result.slice(0, 40), now)
    .run();
  return (r.meta.changes ?? 0) === 1;
}

/**
 * Removes registrations whose session is revoked or expired (they are already ineligible; this
 * only bounds stale ciphertext at rest). Bounded per run.
 */
export async function pruneStaleRegistrations(db: D1Database, now: number, limit = 200): Promise<number> {
  const r = await db
    .prepare(
      `DELETE FROM push_devices WHERE id IN (
         SELECT d.id FROM push_devices d LEFT JOIN sessions s ON s.id = d.session_id
         WHERE s.id IS NULL OR s.revoked_at IS NOT NULL OR s.expires_at <= ?1 LIMIT ?2)`,
    )
    .bind(now, limit)
    .run();
  return r.meta.changes ?? 0;
}

/**
 * Bounds push-device ordering metadata. A reservation can commit only within RESERVATION_TTL_MS of
 * being taken (server clock), so tombstones and installation fences far older than that can no
 * longer order anything. Removing an installation row can only make an old reservation unusable.
 */
export async function pruneFenceMetadata(db: D1Database, limit = 200): Promise<number> {
  const cutoff = `${FENCE_DB_NOW_MS} - ${FENCE_RETENTION_MS}`;
  const [tokens, installations] = await db.batch([
    db.prepare(`DELETE FROM push_token_fences WHERE fingerprint IN (SELECT fingerprint FROM push_token_fences WHERE updated_at < ${cutoff} LIMIT ?1)`).bind(limit),
    db.prepare(
      `DELETE FROM push_installations WHERE installation_id IN (
         SELECT pi.installation_id FROM push_installations pi WHERE pi.updated_at < ${cutoff}
           AND NOT EXISTS (SELECT 1 FROM push_devices d WHERE d.installation_id = pi.installation_id) LIMIT ?1)`,
    ).bind(limit),
  ]);
  return (tokens?.meta.changes ?? 0) + (installations?.meta.changes ?? 0);
}

/** Read-only preview for the operator CLI: who WOULD be notified. Sends nothing. */
export async function previewOutbox(db: D1Database, now: number = Date.now()) {
  const events = await db
    .prepare(
      `SELECT e.id, e.book_id, b.title, b.status AS book_status, e.status, e.created_at,
         (SELECT COUNT(*) FROM notification_deliveries nd WHERE nd.event_id = e.id) AS deliveries,
         (SELECT COUNT(*) ${ELIGIBLE_RECIPIENTS}) AS eligible_devices_now
       FROM notification_events e JOIN books b ON b.id = e.book_id ORDER BY e.created_at DESC LIMIT 50`,
    )
    .bind(null, null, null, null, null, null, null, null, now)
    .all();
  const deliveries = await db.prepare('SELECT status, receipt_status, COUNT(*) AS n FROM notification_deliveries GROUP BY status, receipt_status').all();
  return { events: events.results, deliveriesByStatus: deliveries.results };
}
