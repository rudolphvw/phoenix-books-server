/**
 * Phoenix Books LOCAL operator CLI. Works ONLY against local Miniflare state
 * (.wrangler/state) — never a remote database or bucket. Sends no email and
 * no push notifications. The remote operator is a separate, explicit
 * command: `npm run ops:remote` (scripts/ops-remote.ts,
 * docs/self-hosting.md). Nothing here can reach it.
 *
 *   npm run ops -- <command> [--flag value]
 *
 * Commands
 *   admin:bootstrap --email E          create the first admin (once)
 *   invite:create --email E [--days N] create an invitation; prints the token ONCE (not emailed)
 *   invite:list | invite:revoke --id I
 *   member:list | member:revoke --id M | member:reinstate --id M | member:role --id M --role admin|listener
 *   book:ingest --manifest F [--root D] [--book B]  draft + upload to local R2 + verify -> ready (not published)
 *   book:attach-origin --manifest F [--book B]  draft + verify audio already on the private origin -> ready
 *   book:sample                         ingest the repo's CC0 sample books (samples/, read-only)
 *   book:list | book:publish --id B | book:unpublish --id B | book:fail --id B
 *   outbox:list                         inspect notification events/deliveries (read-only; sends nothing)
 *   dev:codes [--email E]               show sign-in codes captured by the local sink
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachOriginAssets, createDraftBook, markFailed, markReady, publishBook, unpublishBook, uploadAsset } from '../src/admin/books.ts';
import { loadConfig } from '../src/config.ts';
import { httpOriginMediaReader } from '../src/originMedia.ts';
import { bootstrapAdmin, createInvitation, reinstateMember, revokeInvitation, revokeMember, setRole } from '../src/admin/operator.ts';
import { previewOutbox } from '../src/notifications/dispatcher.ts';
import { listBooksForOperator, listInvitations, listMembers } from '../src/admin/queries.ts';
import { r2MediaReader, r2ObjectStore } from '../src/storage.ts';
import type { Env } from '../src/config.ts';
import { openLocal } from './local-platform.ts';
import { toInput, type Manifest } from './manifest.ts';

const here = dirname(fileURLToPath(import.meta.url));
const [command, ...rest] = process.argv.slice(2);
const flags = new Map<string, string>();
for (let i = 0; i < rest.length; i++) {
  const key = rest[i]!;
  if (key.startsWith('--')) flags.set(key.slice(2), rest[i + 1] && !rest[i + 1]!.startsWith('--') ? rest[++i]! : 'true');
}
function flag(name: string): string {
  const value = flags.get(name);
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

async function ingest(env: Env, db: D1Database, store: ReturnType<typeof r2ObjectStore>, manifestPath: string, root: string, only?: string) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
  for (const book of manifest.books.filter((b) => !only || b.id === only)) {
    await createDraftBook(db, toInput(book), Date.now());
    for (const asset of [...book.assets, ...(book.coverImage ? [book.coverImage] : [])]) {
      if (!asset.file) throw new Error(`asset ${asset.id} needs a file for R2 upload`);
      const file = resolve(root, asset.file);
      const rel = relative(root, file);
      if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`asset path escapes --root: ${asset.file}`);
      const bytes = new Uint8Array(readFileSync(file));
      await uploadAsset(db, store, book.id, asset.id, bytes, Date.now());
      console.log(`  uploaded ${asset.id} (${bytes.byteLength} bytes, sha256 ${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}…)`);
    }
    await markReady(db, r2MediaReader(env.MEDIA), book.id, Date.now());
    console.log(`book ${book.id}: ready (not published). Publish with: npm run ops -- book:publish --id ${book.id}`);
  }
}

async function main() {
  if (!command || command === 'help' || command === '--help') {
    console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
    return;
  }
  const { env, dispose } = await openLocal();
  const db = env.DB;
  const store = r2ObjectStore(env.MEDIA);
  const now = Date.now();
  try {
    switch (command) {
      case 'admin:bootstrap': {
        const admin = await bootstrapAdmin(db, flag('email'), now);
        console.log(`First admin created: ${admin.memberId} <${admin.email}>. Sign in with the email-code flow.`);
        break;
      }
      case 'invite:create': {
        const days = Number(flags.get('days') ?? '7');
        const invite = await createInvitation(db, { email: flag('email'), invitedBy: null, ttlMs: days * 24 * 60 * 60_000 }, now);
        console.log(`Invitation ${invite.invitationId} for ${invite.email}, expires ${new Date(invite.expiresAt).toISOString()}.`);
        console.log('Invitation token (shown once, stored only as a hash; NOT emailed — deliver it yourself for local testing):');
        console.log(invite.token);
        break;
      }
      case 'invite:list':
        console.table(await listInvitations(db));
        break;
      case 'invite:revoke':
        console.log((await revokeInvitation(db, flag('id'), now)) ? 'revoked' : 'not revoked (unknown, redeemed or already revoked)');
        break;
      case 'member:list':
        console.table(await listMembers(db));
        break;
      case 'member:revoke':
        console.log((await revokeMember(db, flag('id'), now)) ? 'revoked; sessions and media grants removed' : 'not changed');
        break;
      case 'member:reinstate':
        console.log((await reinstateMember(db, flag('id'), now)) ? 'reinstated' : 'not changed');
        break;
      case 'member:role':
        console.log((await setRole(db, flag('id'), flag('role') as 'admin' | 'listener', now)) ? 'role set' : 'unknown member');
        break;
      case 'book:ingest': {
        const manifest = resolve(flag('manifest'));
        await ingest(env, db, store, manifest, resolve(flags.get('root') ?? dirname(manifest)), flags.get('book'));
        break;
      }
      case 'book:sample': {
        // Repository-owned CC0 text synthesised with eSpeak NG (samples/manifest.json). Read-only.
        const samples = resolve(here, '../samples');
        await ingest(env, db, store, resolve(samples, 'manifest.json'), samples);
        break;
      }
      case 'book:attach-origin': {
        // Metadata from a manifest; audio stays on the private origin (needs MEDIA_BACKEND=origin,
        // MEDIA_ORIGIN_URL, MEDIA_ORIGIN_KEY and MEDIA_ORIGIN_ACCESS (service-token pair, or
        // none for a loopback gateway) in .dev.vars, and the local origin gateway running).
        const loaded = loadConfig(env);
        if (!loaded.ok || loaded.config.media.backend !== 'origin') throw new Error('origin media is not configured (see docs/configuration.md: Media sources)');
        const reader = httpOriginMediaReader({ origin: loaded.config.media.origin, key: loaded.config.media.key, access: loaded.config.media.access });
        const manifest = JSON.parse(readFileSync(resolve(flag('manifest')), 'utf8')) as Manifest;
        for (const book of manifest.books.filter((b) => !flags.get('book') || b.id === flags.get('book'))) {
          await createDraftBook(db, toInput(book), Date.now());
          await attachOriginAssets(db, reader, book.id, Date.now());
          await markReady(db, reader, book.id, Date.now());
          console.log(`book ${book.id}: ready from origin (not published)`);
        }
        break;
      }
      case 'book:list':
        console.table(await listBooksForOperator(db));
        break;
      case 'book:publish': {
        const result = await publishBook(db, flag('id'), now);
        console.log(result.transitioned ? `published; notification event ${result.eventCreated ? 'queued (NOT sent: push delivery disabled)' : 'already existed (deduplicated)'}` : 'already published (no change)');
        break;
      }
      case 'book:unpublish':
        console.log((await unpublishBook(db, flag('id'), now)) ? 'unpublished; outstanding media grants removed' : 'not published');
        break;
      case 'book:fail':
        await markFailed(db, flag('id'), 'operator', now);
        console.log('marked failed (if it was draft/ingesting/ready)');
        break;
      case 'outbox:list': {
        const preview = await previewOutbox(db);
        console.log('Notification events (push delivery is disabled; nothing is sent):');
        console.table(preview.events);
        console.table(preview.deliveriesByStatus);
        break;
      }
      case 'dev:codes': {
        const email = flags.get('email');
        const rows = await db
          .prepare(`SELECT to_email, code, datetime(created_at / 1000, 'unixepoch') AS created, datetime(expires_at / 1000, 'unixepoch') AS expires FROM dev_email_sink ${email ? 'WHERE to_email = ?' : ''} ORDER BY created_at DESC LIMIT 10`)
          .bind(...(email ? [email.trim().toLowerCase()] : []))
          .all();
        console.table(rows.results);
        break;
      }
      default:
        throw new Error(`unknown command ${command}; run: npm run ops -- help`);
    }
  } finally {
    await dispose();
  }
}

main().catch((error: unknown) => {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
