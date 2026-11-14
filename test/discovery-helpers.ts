import { createDraftBook, markReady, publishBook, uploadAsset } from '../src/admin/books.ts';
import { bookInput, call, syntheticAudio, unique, type Session, type TestDeps } from './helpers.ts';

export type CoverType = 'image/jpeg' | 'image/png' | 'image/webp';

/** Synthetic cover bytes (a JPEG/PNG-looking header plus a deterministic pattern). Not a real image. */
export function syntheticCover(length = 300, seed = 9): Uint8Array<ArrayBuffer> {
  const bytes = syntheticAudio(length, seed);
  bytes.set([0xff, 0xd8, 0xff, 0xe0], 0);
  return bytes;
}

export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/**
 * Seeds a book in real local D1/R2 like helpers.seedBook, optionally with an uploaded cover image.
 * Returns the cover bytes and the asset id so tests can tamper with storage.
 */
export async function seedBookWithCover(
  deps: TestDeps,
  opts: { id?: string; title?: string; author?: string; publish?: boolean; cover?: { bytes?: Uint8Array<ArrayBuffer>; contentType?: CoverType } | false } = {},
) {
  const id = opts.id ?? unique('cbook');
  const input = bookInput(id, { ...(opts.title ? { title: opts.title } : {}), ...(opts.author ? { author: opts.author } : {}) });
  const coverBytes = opts.cover === false ? null : (opts.cover?.bytes ?? syntheticCover());
  if (coverBytes) input.coverImage = { id: `${id}-cover`, contentType: (opts.cover && opts.cover.contentType) || 'image/jpeg' };
  const now = deps.now();
  await createDraftBook(deps.db, input, now);
  await uploadAsset(deps.db, deps.store, id, input.assets[0]!.id, syntheticAudio(400, 1), now);
  await uploadAsset(deps.db, deps.store, id, input.assets[1]!.id, syntheticAudio(200, 2), now);
  if (coverBytes) await uploadAsset(deps.db, deps.store, id, input.coverImage!.id, coverBytes, now);
  await markReady(deps.db, deps.media, id, now);
  if (opts.publish !== false) await publishBook(deps.db, id, now);
  return { input, coverBytes, coverAssetId: coverBytes ? `${id}-cover` : null };
}

/** Marks a member inactive while leaving their sessions in place (the 403 membership_inactive path). */
export async function deactivate(deps: TestDeps, session: Session): Promise<void> {
  await deps.db.prepare("UPDATE members SET status = 'revoked', revoked_at = ? WHERE id = ?").bind(deps.now(), session.memberId).run();
}

export function get(deps: TestDeps, path: string, session?: Session, headers: Record<string, string> = {}) {
  return call(deps, 'GET', path, { ...(session ? { token: session.token } : {}), headers });
}
