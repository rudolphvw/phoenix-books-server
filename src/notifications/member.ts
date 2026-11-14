/** Member-facing notification preference and push-device registration APIs. */
import type { AuthContext } from '../auth/sessions.ts';
import { newId } from '../crypto.ts';
import type { Deps } from '../deps.ts';
import { HttpError, onlyFields } from '../http.ts';
import { fingerprintTokenCandidates, keyringFor, openToken, sealToken, writerKeyMarkers, type PushTokenKeyring } from './tokenCrypto.ts';

export async function getPreferences(deps: Deps, auth: AuthContext) {
  const row = await deps.db
    .prepare('SELECT new_titles, new_titles_email FROM notification_preferences WHERE member_id = ?')
    .bind(auth.member.id)
    .first<{ new_titles: number; new_titles_email: number }>();
  // Default for members without a row (e.g. the bootstrap admin): new-title alerts on.
  // Nothing is sent unless the member has also registered a device (OS permission granted).
  // newTitlesEmail (additive, migration 0007): the admin console's new-title digest email, default on.
  return { newTitles: row ? row.new_titles === 1 : true, newTitlesEmail: row ? row.new_titles_email === 1 : true };
}

/**
 * Updates either or both preferences. Older apps send only {newTitles}; the email preference is
 * then left as it is. Unknown fields and non-boolean values are refused.
 */
export async function putPreferences(deps: Deps, auth: AuthContext, body: Record<string, unknown>) {
  onlyFields(body, ['newTitles', 'newTitlesEmail']);
  if (body.newTitles === undefined && body.newTitlesEmail === undefined) throw new HttpError(400, 'invalid_field', { field: 'newTitles' });
  if (body.newTitles !== undefined && typeof body.newTitles !== 'boolean') throw new HttpError(400, 'invalid_field', { field: 'newTitles' });
  if (body.newTitlesEmail !== undefined && typeof body.newTitlesEmail !== 'boolean') throw new HttpError(400, 'invalid_field', { field: 'newTitlesEmail' });
  const push = body.newTitles === undefined ? null : body.newTitles ? 1 : 0;
  const email = body.newTitlesEmail === undefined ? null : body.newTitlesEmail ? 1 : 0;
  await deps.db
    .prepare(
      `INSERT INTO notification_preferences (member_id, new_titles, new_titles_email, updated_at) VALUES (?1, COALESCE(?2, 1), COALESCE(?3, 1), ?4)
       ON CONFLICT (member_id) DO UPDATE SET new_titles = COALESCE(?2, new_titles), new_titles_email = COALESCE(?3, new_titles_email), updated_at = excluded.updated_at`,
    )
    .bind(auth.member.id, push, email, deps.now())
    .run();
  return getPreferences(deps, auth);
}

const TOKEN_PATTERN = /^[\x21-\x7e]{16,4096}$/; // printable ASCII, no whitespace
const EXPO_TOKEN = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,200}\]$/;

/** Base64url of 32 random bytes, held only in the phone's secure store. */
const PROOF_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** A reservation must be used within this time on the SERVER clock (bounds tombstone retention). */
export const RESERVATION_TTL_MS = 10 * 60_000;
/** Ordering metadata older than this can no longer fence anything (reservations long expired). */
export const FENCE_RETENTION_MS = 24 * 60 * 60_000;
/** SQLite's execution clock, not a Worker timestamp captured before a delayed database call. */
export const FENCE_DB_NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
const INSTALLATION_DOMAIN = 'phoenixbooks.push-installation.v1\u0000';

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The public installation id that a device-held proof commits to. */
export async function installationIdFor(proof: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(INSTALLATION_DOMAIN + proof)));
  return `ins_${base64url(digest).slice(0, 22)}`;
}

/**
 * Installation ids are public metadata (they appear in device lists and payload-free logs). Every
 * fenced mutation must present the proof the id commits to, so another member who learns the id
 * cannot reserve, register, disable or advance the fence of someone else's installation.
 */
async function requireInstallation(installationId: string, body: Record<string, unknown>): Promise<void> {
  if (!/^ins_[A-Za-z0-9_-]{22}$/.test(installationId)) throw new HttpError(404, 'not_found');
  if (typeof body.proof !== 'string' || !PROOF_PATTERN.test(body.proof)) throw new HttpError(400, 'invalid_field', { field: 'proof' });
  if ((await installationIdFor(body.proof)) !== installationId) throw new HttpError(403, 'installation_proof_invalid');
}

function requireFence(body: Record<string, unknown>): number {
  const f = body.fence;
  if (typeof f !== 'number' || !Number.isSafeInteger(f) || f < 1) throw new HttpError(400, 'invalid_field', { field: 'fence' });
  return f;
}

/**
 * Phase 1 of every device mutation. Atomically takes the next global sequence value as this
 * installation's fence, bound to the calling session. Every earlier reservation for this
 * installation (from any session or member, including requests still in flight) can no longer
 * commit. A reservation changes no registration, so a delayed reservation can only cancel.
 */
export async function reserveDevice(deps: Deps, auth: AuthContext, installationId: string, body: Record<string, unknown>) {
  onlyFields(body, ['proof']);
  await requireInstallation(installationId, body);
  const db = deps.db;
  const results = await db.batch([
    db.prepare('UPDATE push_sequence SET value = value + 1 WHERE id = 1'),
    db.prepare(
      `INSERT INTO push_installations (installation_id, fence, reserved_session_id, reserved_at, updated_at)
       VALUES (?1, (SELECT value FROM push_sequence WHERE id = 1), ?2, ${FENCE_DB_NOW_MS}, ${FENCE_DB_NOW_MS})
       ON CONFLICT (installation_id) DO UPDATE SET fence = excluded.fence, reserved_session_id = excluded.reserved_session_id,
         reserved_at = excluded.reserved_at, updated_at = excluded.updated_at`,
    ).bind(installationId, auth.sessionId),
    db.prepare('SELECT fence FROM push_installations WHERE installation_id = ?1').bind(installationId),
  ]);
  const fence = (results[2]?.results?.[0] as { fence: number } | undefined)?.fence;
  if (typeof fence !== 'number') throw new Error('reservation was not recorded');
  return { installationId, fence };
}

/**
 * The FIRST statement claims a still-open reservation using the database execution clock. Its
 * unique claim replaces the session id only inside this atomic batch; every following statement
 * requires that claim, and the last clears it. This checks expiry once, before any mutation, so a
 * clock tick between statements cannot produce a partly-applied batch or a false 409. A failure
 * rolls back the claim too. The marker is never a usable session id or a committed open lease.
 */
function claimReservation(db: D1Database, installationId: string, fence: number, sessionId: string, claim: string, writers: string[], fingerprints: string[] = []): D1PreparedStatement {
  return db.prepare(`UPDATE push_installations SET reserved_session_id = ?4
    WHERE installation_id = ?1 AND fence = ?2 AND reserved_session_id = ?3
      AND reserved_at > ${FENCE_DB_NOW_MS} - ${RESERVATION_TTL_MS}
      AND NOT EXISTS (SELECT 1 FROM push_retired_token_keys WHERE key_marker = ?5)
      AND EXISTS (SELECT 1 FROM push_token_writer WHERE id = 1 AND (active_key IS NULL OR active_key IN (${writers.map((_, i) => `?${i + 5}`).join(', ')})))
      ${fingerprints.length ? `AND ${tokenNotNewer(fingerprints, 5 + writers.length)}` : ''}`)
    .bind(installationId, fence, sessionId, claim, ...writers, ...fingerprints);
}

/**
 * An overlapping old-key Worker cannot match token fingerprints produced by the new key.
 * Serialize those writers in the same transaction as the mutation: a configured key may replace
 * only a writer it retains, then retires its previous keys permanently. An old deployment cannot
 * switch the writer back, even when it knows the new key as "previous" after a code rollback.
 */
function coordinateWriter(db: D1Database, markers: string[], installationId: string, fence: number, claim: string): D1PreparedStatement[] {
  const [current, ...previous] = markers;
  return [
    db.prepare(`UPDATE push_token_writer SET active_key = ?4 WHERE id = 1 AND ${RESERVATION_CLAIMED}`)
      .bind(installationId, fence, claim, current!),
    ...previous.filter((marker) => marker !== current).map((marker) => db.prepare(`INSERT OR IGNORE INTO push_retired_token_keys (key_marker)
      SELECT ?5 WHERE ${RESERVATION_CLAIMED} AND EXISTS (SELECT 1 FROM push_token_writer WHERE id = 1 AND active_key = ?4)`)
      .bind(installationId, fence, claim, current!, marker)),
  ];
}

const RESERVATION_CLAIMED = `EXISTS (SELECT 1 FROM push_installations pi WHERE pi.installation_id = ?1 AND pi.fence = ?2
  AND pi.reserved_session_id = ?3)`;

function tokenNotNewer(fingerprints: string[], firstParam: number): string {
  return `NOT EXISTS (SELECT 1 FROM push_token_fences tf WHERE tf.fence > ?2 AND tf.fingerprint IN (${fingerprints.map((_, i) => `?${firstParam + i}`).join(', ')}))`;
}

/**
 * Phase 2 (enable/refresh). The app calls this only after the OS push permission has been granted
 * AND the member explicitly enabled notifications on this device. A server-side preference is not
 * OS consent, and registration is not a send. The registration is bound to the calling session.
 * Commits only under the open reservation `fence`, and only if no newer operation registered or
 * removed the same push token (from any installation). Otherwise 409 `registration_superseded`
 * and nothing changes.
 */
export async function registerDevice(deps: Deps, auth: AuthContext, installationId: string, body: Record<string, unknown>) {
  onlyFields(body, ['proof', 'fence', 'platform', 'provider', 'token']);
  await requireInstallation(installationId, body);
  const fence = requireFence(body);
  const { platform, provider, token } = body;
  const bad = (field: string) => new HttpError(400, 'invalid_field', { field });
  if (platform !== 'ios' && platform !== 'android') throw bad('platform');
  if (provider !== 'expo' && provider !== 'fcm' && provider !== 'apns') throw bad('provider');
  if (provider === 'apns' && platform !== 'ios') throw bad('provider');
  if (provider === 'fcm' && platform !== 'android') throw bad('provider');
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) throw bad('token');
  if (provider === 'expo' && !EXPO_TOKEN.test(token)) throw bad('token');

  // Fail closed: without a configured PUSH_TOKEN_KEY no token is accepted or stored.
  let ring: PushTokenKeyring;
  try {
    ring = await keyringFor(deps.config);
  } catch {
    throw new HttpError(503, 'push_unavailable');
  }
  const sealed = await sealToken(ring, token, auth.member.id, installationId);
  const fingerprints = await fingerprintTokenCandidates(ring, token);
  const writers = await writerKeyMarkers(ring);

  const now = deps.now();
  const db = deps.db;
  const registrationId = newId('reg');
  const claim = newId('pushclaim');
  const fp = 4; // first fingerprint parameter
  const guard = RESERVATION_CLAIMED;
  const g = [installationId, fence, claim, ...fingerprints] as const;
  const next = fp + fingerprints.length;
  const writerSteps = coordinateWriter(db, writers, installationId, fence, claim);
  // One atomic batch; every statement is guarded and the reservation is consumed last.
  const results = await db.batch([
    claimReservation(db, installationId, fence, auth.sessionId, claim, writers, fingerprints),
    ...writerSteps,
    // A token identifies one app installation: another member's or installation's registration of
    // it is removed so alerts never go to a previous owner. Lookup is by keyed fingerprints.
    db.prepare(`DELETE FROM push_devices WHERE token_fingerprint IN (${fingerprints.map((_, i) => `?${fp + i}`).join(', ')})
      AND NOT (member_id = ?${next} AND installation_id = ?1) AND ${guard}`).bind(...g, auth.member.id),
    // This installation now belongs to the registering member: the device proof shows the request
    // comes from this phone, so a previous member's registration here (e.g. after Forget) goes.
    db.prepare(`DELETE FROM push_devices WHERE installation_id = ?1 AND member_id <> ?${next} AND ${guard}`).bind(...g, auth.member.id),
    db.prepare(
      `INSERT INTO push_devices (id, member_id, installation_id, platform, provider, token_ciphertext, token_fingerprint, key_id, created_at, updated_at, session_id, registration_id, fence)
       SELECT ?${next}, ?${next + 1}, ?1, ?${next + 2}, ?${next + 3}, ?${next + 4}, ?${next + 5}, ?${next + 6}, ?${next + 7}, ?${next + 7}, ?${next + 8}, ?${next + 9}, ?2
       WHERE ${guard}
       ON CONFLICT (member_id, installation_id) DO UPDATE SET platform = excluded.platform, provider = excluded.provider,
         token_ciphertext = excluded.token_ciphertext, token_fingerprint = excluded.token_fingerprint,
         key_id = excluded.key_id, updated_at = excluded.updated_at,
         session_id = excluded.session_id, registration_id = excluded.registration_id, fence = excluded.fence`,
    ).bind(...g, newId('dev'), auth.member.id, platform, provider, sealed.ciphertext, sealed.fingerprint, sealed.keyId, now, auth.sessionId, registrationId),
    // Advance EVERY retained-key alias so in-flight requests with the previous keyring see it.
    ...fingerprints.map((fingerprint) => db.prepare(
      `INSERT INTO push_token_fences (fingerprint, fence, updated_at) SELECT ?${next}, ?2, ${FENCE_DB_NOW_MS} WHERE ${guard}
       ON CONFLICT (fingerprint) DO UPDATE SET fence = MAX(push_token_fences.fence, excluded.fence), updated_at = excluded.updated_at`,
    ).bind(...g, fingerprint)),
    // Consume the reservation LAST (it is what the guard reads). A replay cannot commit again.
    db.prepare(`UPDATE push_installations SET reserved_session_id = NULL, updated_at = ${FENCE_DB_NOW_MS} WHERE installation_id = ?1 AND ${RESERVATION_CLAIMED}`).bind(installationId, fence, claim),
  ]);
  const committed = (results[writerSteps.length + 3]?.meta.changes ?? 0) === 1 && (results.at(-1)?.meta.changes ?? 0) === 1;
  if (!committed) throw new HttpError(409, 'registration_superseded');
  return { installationId, platform, provider, registered: true, registrationId, fence };
}

/**
 * Phase 2 (turn off). Removes EVERY registration of this installation (any member: the device
 * proof shows the phone itself asks for alerts to stop) and tombstones their tokens at this fence,
 * so no earlier operation can later activate any of them. Commits only under the open
 * reservation; a stale or replayed disable gets 409 and removes nothing newer.
 * A 200 therefore means: Off, and nothing reserved before `fence` can turn it on again.
 */
export async function disableDevice(deps: Deps, auth: AuthContext, installationId: string, body: Record<string, unknown>) {
  onlyFields(body, ['proof', 'fence']);
  await requireInstallation(installationId, body);
  const fence = requireFence(body);
  const db = deps.db;
  // Reserving Disable already fences all earlier writes on this installation. A newer reservation
  // invalidates this batch, so the rows read here cannot be replaced by an unnoticed valid writer.
  const rows = (await db.prepare('SELECT member_id, token_ciphertext, token_fingerprint FROM push_devices WHERE installation_id = ?')
    .bind(installationId).all<{ member_id: string; token_ciphertext: string; token_fingerprint: string }>()).results;
  const fingerprints = new Set(rows.map((row) => row.token_fingerprint));
  let ring: PushTokenKeyring;
  try {
    ring = await keyringFor(deps.config);
    for (const row of rows) {
      const token = await openToken(ring, row.token_ciphertext, row.member_id, installationId);
      for (const fingerprint of await fingerprintTokenCandidates(ring, token)) fingerprints.add(fingerprint);
    }
  } catch {
    // Without the retained key we cannot safely fence other installations carrying this token.
    throw new HttpError(503, 'push_unavailable');
  }
  const claim = newId('pushclaim');
  const writers = await writerKeyMarkers(ring);
  const g = [installationId, fence, claim] as const;
  const results = await db.batch([
    claimReservation(db, installationId, fence, auth.sessionId, claim, writers),
    ...coordinateWriter(db, writers, installationId, fence, claim),
    ...[...fingerprints].map((fingerprint) => db.prepare(
      `INSERT INTO push_token_fences (fingerprint, fence, updated_at)
       SELECT ?4, ?2, ${FENCE_DB_NOW_MS} WHERE ${RESERVATION_CLAIMED}
       ON CONFLICT (fingerprint) DO UPDATE SET fence = MAX(push_token_fences.fence, excluded.fence), updated_at = excluded.updated_at`,
    ).bind(...g, fingerprint)),
    db.prepare(`DELETE FROM push_devices WHERE installation_id = ?1 AND ${RESERVATION_CLAIMED}`).bind(...g),
    db.prepare(`UPDATE push_installations SET reserved_session_id = NULL, updated_at = ${FENCE_DB_NOW_MS} WHERE installation_id = ?1 AND ${RESERVATION_CLAIMED}`).bind(...g),
  ]);
  if ((results.at(-1)?.meta.changes ?? 0) !== 1) throw new HttpError(409, 'registration_superseded');
  return { installationId, registered: false, fence };
}

export async function listDevices(deps: Deps, auth: AuthContext) {
  const rows = await deps.db
    .prepare('SELECT installation_id, platform, provider, updated_at FROM push_devices WHERE member_id = ? ORDER BY updated_at DESC')
    .bind(auth.member.id)
    .all<{ installation_id: string; platform: string; provider: string; updated_at: number }>();
  // Tokens are never returned.
  return { items: rows.results.map((r) => ({ installationId: r.installation_id, platform: r.platform, provider: r.provider, updatedAt: r.updated_at })) };
}
