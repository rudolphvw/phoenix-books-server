/**
 * Remote operator commands. Each one calls the SAME reviewed helpers as
 * the local CLI and the tests (src/admin/*), so atomic guards, audit rows and
 * readiness checks are unchanged. There is no ad-hoc SQL write here.
 *
 * Deliberately absent remotely: dev:codes (local sink), book:ingest and
 * book:sample (local fixtures), migrations, deletes and any raw SQL. The one
 * R2 upload command, book:upload-r2, runs only against an R2 target (one whose
 * target file names a bucket) and is refused for an origin-backed server.
 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { attachOriginAssets, createDraftBook, markFailed, markReady, publishBook, unpublishBook, uploadAsset } from '../../src/admin/books.ts';
import { bootstrapAdmin, createInvitation, reinstateMember, revokeInvitation, revokeMember, setRole } from '../../src/admin/operator.ts';
import { listBooksForOperator, listInvitations, listMembers } from '../../src/admin/queries.ts';
import { previewOutbox } from '../../src/notifications/dispatcher.ts';
import { httpOriginMediaReader, parseAccessServiceToken, type FetchLike, type OriginConfig } from '../../src/originMedia.ts';
import { MediaSourceError, r2MediaReader, r2ObjectStore, type MediaReader } from '../../src/storage.ts';
import { toInput, type Manifest } from '../manifest.ts';
import { createPrivateOutput, readPrivateJsonFile, readSecretFile, usesR2, type OperatorTarget } from './target.ts';

export type OperatorIo = {
  out(line: string): void;
  table(rows: unknown): void;
  /** Whether stdout is an interactive terminal (tokens are never printed to pipes/logs). */
  stdoutIsTty: boolean;
};

export type CommandContext = {
  db: D1Database;
  /** The target's remote R2 bucket; null for an origin-backed server (which never binds R2). */
  media: R2Bucket | null;
  target: OperatorTarget;
  flags: ReadonlyMap<string, string>;
  io: OperatorIo;
  now: () => number;
  /** Node fetch for the media origin (tests inject a fake gateway). */
  originFetch: FetchLike;
  /** Result of the command's beforeDatabase step (validated private inputs), if any. */
  prepared?: unknown;
};

export class CommandError extends Error {}

type Command = {
  /** Allowed flags besides --target. */
  flags: readonly string[];
  required: readonly string[];
  mutates: boolean;
  /** Only for an R2 target; refused for an origin target before any API call or database session. */
  r2Only?: boolean;
  summary: string;
  /** Runs BEFORE the database is opened (argument/file checks that need no network). */
  prepare?: (flags: ReadonlyMap<string, string>) => void;
  /**
   * Runs after the pinned target file loads and BEFORE any Cloudflare API call or
   * database session: reads and validates private credential files. Its result is
   * passed to run() as ctx.prepared.
   */
  beforeDatabase?: (flags: ReadonlyMap<string, string>, target: OperatorTarget) => unknown;
  run: (ctx: CommandContext) => Promise<void>;
};

const MAX_MANIFEST_BYTES = 5 * 1024 * 1024;

function flag(ctx: CommandContext, name: string): string {
  const value = ctx.flags.get(name);
  if (!value) throw new CommandError(`--${name} is required`);
  return value;
}

/** HEAD-only origin reader: production ingest checks size/ETag and never downloads audio. */
function headOnly(reader: MediaReader): MediaReader {
  return {
    kind: reader.kind,
    head: (ref) => reader.head(ref),
    get: async () => {
      throw new CommandError('production ingest never downloads media');
    },
  };
}

export const ORIGIN_ACCESS_SCHEMA = 'phoenix-books-origin-access/v1';

/**
 * Cloudflare Access service-token pair for the private origin, from a private JSON file:
 *   {"schema":"phoenix-books-origin-access/v1","clientId":"<id>.access","clientSecret":"<secret>"}
 * Values are validated with the Worker's own rules; messages never echo a value.
 */
export function readOriginAccessFile(path: string): NonNullable<OriginConfig['access']> {
  const raw = readPrivateJsonFile(resolve(path), 'origin access file');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new CommandError('origin access file must be a JSON object');
  const value = raw as Record<string, unknown>;
  const keys = Object.keys(value).sort().join(',');
  if (keys !== 'clientId,clientSecret,schema' || value.schema !== ORIGIN_ACCESS_SCHEMA) {
    throw new CommandError(`origin access file must contain exactly schema (${ORIGIN_ACCESS_SCHEMA}), clientId and clientSecret`);
  }
  const parsed = parseAccessServiceToken(value.clientId, value.clientSecret);
  if (!parsed.ok) throw new CommandError(`origin access file: ${parsed.problem}`);
  return parsed.token;
}

/** Validated origin connection for book:attach-origin, built before the database opens. */
function originReaderConfig(flags: ReadonlyMap<string, string>, target: OperatorTarget): OriginConfig {
  if (!target.mediaOrigin) throw new CommandError('mediaOrigin is null in the target file; decide and pin the private origin first');
  const keyFile = flags.get('origin-key-file');
  const accessFile = flags.get('origin-access-file');
  if (!keyFile) throw new CommandError('--origin-key-file is required');
  if (!accessFile) throw new CommandError('--origin-access-file is required (the private origin sits behind Cloudflare Access)');
  const key = readSecretFile(resolve(keyFile), 'origin key file');
  const access = readOriginAccessFile(accessFile);
  if (access.clientSecret === key) throw new CommandError('the Access client secret must differ from the origin key');
  return { origin: target.mediaOrigin, key, access };
}

function readManifest(path: string): Manifest {
  const file = resolve(path);
  if (statSync(file).size > MAX_MANIFEST_BYTES) throw new CommandError('manifest is too large');
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as Manifest;
  if (!manifest || !Array.isArray(manifest.books)) throw new CommandError('manifest must have a books array');
  return manifest;
}

/**
 * Largest single file book:upload-r2 sends. The remote R2 binding carries each put as one request
 * through Cloudflare's preview session, which is subject to the Workers request-body limit.
 */
export const MAX_R2_UPLOAD_BYTES = 95 * 1024 * 1024;

type PlannedUpload = { bookId: string; assetId: string; path: string; bytes: number; sha256: string };

/**
 * R2 uploads, checked BEFORE any Cloudflare API call or database session: every audio file and
 * cover named by the trusted manifest must be a regular file (no symlink) inside --root, at most
 * MAX_R2_UPLOAD_BYTES, and match the manifest's declared byte size and SHA-256 exactly.
 */
function planR2Uploads(flags: ReadonlyMap<string, string>, target: OperatorTarget): PlannedUpload[] {
  if (!usesR2(target)) throw new CommandError('book:upload-r2 needs an R2 target (bucketName set); an origin-backed server reads audio from its gateway');
  const manifestPath = resolve(flags.get('manifest')!);
  let root: string;
  try {
    // Containment is checked on real paths: a symlinked directory anywhere below --root must not
    // lead outside it (--root itself may be reached through a symlink; its real path is the root).
    root = realpathSync(resolve(flags.get('root') ?? resolve(manifestPath, '..')));
  } catch {
    throw new CommandError('--root cannot be resolved');
  }
  const only = flags.get('book');
  const books = readManifest(manifestPath).books.filter((b) => !only || b.id === only);
  if (books.length === 0) throw new CommandError('no matching book in the manifest');
  const plan: PlannedUpload[] = [];
  for (const book of books) {
    const assets = [...(Array.isArray(book.assets) ? book.assets : []), ...(book.coverImage ? [book.coverImage] : [])] as { id: string; file?: string; bytes?: number; sha256?: string }[];
    for (const asset of assets) {
      if (typeof asset.file !== 'string' || asset.file === '') throw new CommandError(`asset ${String(asset.id)} of ${book.id} has no file`);
      const lexical = resolve(root, asset.file);
      const outside = (p: string) => {
        const rel = relative(root, p);
        return rel === '' || rel.startsWith('..') || isAbsolute(rel);
      };
      if (outside(lexical)) throw new CommandError(`asset ${asset.id}: its file is outside --root`);
      const stat = lstatSync(lexical, { throwIfNoEntry: false });
      if (!stat || !stat.isFile() || stat.isSymbolicLink()) throw new CommandError(`asset ${asset.id}: its file is missing or not a regular file`);
      const path = realpathSync(lexical);
      if (outside(path)) throw new CommandError(`asset ${asset.id}: its file is outside --root (through a symlinked directory)`);
      if (stat.size > MAX_R2_UPLOAD_BYTES) throw new CommandError(`asset ${asset.id} is larger than ${MAX_R2_UPLOAD_BYTES} bytes; split it before uploading`);
      if (!Number.isSafeInteger(asset.bytes) || asset.bytes !== stat.size || typeof asset.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(asset.sha256)) {
        throw new CommandError(`asset ${asset.id}: the manifest must declare its exact byte size and sha256`);
      }
      const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
      if (sha256 !== asset.sha256) throw new CommandError(`asset ${asset.id}: file does not match the manifest sha256`);
      plan.push({ bookId: book.id, assetId: asset.id, path, bytes: stat.size, sha256 });
    }
  }
  return plan;
}

export const REMOTE_COMMANDS: Record<string, Command> = {
  preflight: {
    flags: [],
    required: [],
    mutates: false,
    summary: 'verify account, zone, database identity and schema readiness (read-only)',
    run: async (ctx) => ctx.io.out('Preflight passed: identity verified, remote D1 binding confirmed, migrations present. Nothing was changed.'),
  },
  'admin:bootstrap': {
    flags: ['email'],
    required: ['email'],
    mutates: true,
    summary: 'create the first admin (refused if any admin exists)',
    run: async (ctx) => {
      const admin = await bootstrapAdmin(ctx.db, flag(ctx, 'email'), ctx.now());
      ctx.io.out(`First admin created: ${admin.memberId} <${admin.email}>. They sign in with the email-code flow once email is configured.`);
    },
  },
  'invite:create': {
    flags: ['email', 'days', 'token-file'],
    required: ['email'],
    mutates: true,
    summary: 'create an email-bound invitation; the token is shown ONCE (0600 --token-file, or an interactive terminal)',
    prepare: (flags) => {
      const days = Number(flags.get('days') ?? '7');
      if (!Number.isInteger(days) || days < 1 || days > 30) throw new CommandError('--days must be an integer from 1 to 30');
    },
    run: async (ctx) => {
      const tokenFile = ctx.flags.get('token-file');
      if (!tokenFile && !ctx.io.stdoutIsTty) throw new CommandError('refusing to print an invitation token to a pipe or log; pass --token-file <new path> or run in a terminal');
      // Create the private output BEFORE the database write, so the token is never lost after creation.
      const output = tokenFile ? createPrivateOutput(resolve(tokenFile)) : null;
      try {
        const invite = await createInvitation(ctx.db, { email: flag(ctx, 'email'), invitedBy: null, ttlMs: Number(ctx.flags.get('days') ?? '7') * 24 * 60 * 60_000 }, ctx.now());
        ctx.io.out(`Invitation ${invite.invitationId} for ${invite.email}, expires ${new Date(invite.expiresAt).toISOString()}. Stored only as a hash; NOT emailed.`);
        if (output) {
          output.write(`${invite.token}\n`);
          ctx.io.out('Token written once to the private --token-file (0600). Deliver it privately, then delete the file.');
        } else {
          ctx.io.out('Invitation token (shown ONCE; deliver it privately):');
          ctx.io.out(invite.token);
        }
      } finally {
        output?.close();
      }
    },
  },
  'invite:list': { flags: [], required: [], mutates: false, summary: 'list invitations (no token hashes)', run: async (ctx) => ctx.io.table(await listInvitations(ctx.db)) },
  'invite:revoke': {
    flags: ['id'],
    required: ['id'],
    mutates: true,
    summary: 'revoke an unredeemed invitation',
    run: async (ctx) => ctx.io.out((await revokeInvitation(ctx.db, flag(ctx, 'id'), ctx.now())) ? 'revoked' : 'not revoked (unknown, redeemed or already revoked)'),
  },
  'member:list': { flags: [], required: [], mutates: false, summary: 'list members', run: async (ctx) => ctx.io.table(await listMembers(ctx.db)) },
  'member:revoke': {
    flags: ['id'],
    required: ['id'],
    mutates: true,
    summary: 'revoke a member (sessions and download grants removed)',
    run: async (ctx) => ctx.io.out((await revokeMember(ctx.db, flag(ctx, 'id'), ctx.now())) ? 'revoked; sessions and media grants removed' : 'not changed'),
  },
  'member:reinstate': {
    flags: ['id'],
    required: ['id'],
    mutates: true,
    summary: 'reinstate a revoked member',
    run: async (ctx) => ctx.io.out((await reinstateMember(ctx.db, flag(ctx, 'id'), ctx.now())) ? 'reinstated' : 'not changed'),
  },
  'member:role': {
    flags: ['id', 'role'],
    required: ['id', 'role'],
    mutates: true,
    summary: 'set role admin|listener',
    prepare: (flags) => {
      if (flags.get('role') !== 'admin' && flags.get('role') !== 'listener') throw new CommandError('--role must be admin or listener');
    },
    run: async (ctx) => ctx.io.out((await setRole(ctx.db, flag(ctx, 'id'), flag(ctx, 'role') as 'admin' | 'listener', ctx.now())) ? 'role set' : 'unknown member'),
  },
  'book:attach-origin': {
    flags: ['manifest', 'book', 'origin-key-file', 'origin-access-file'],
    required: ['manifest', 'origin-key-file', 'origin-access-file'],
    mutates: true,
    summary: 'draft + Access-gated, authenticated HEAD of audio already on the private origin -> ready (not published; nothing uploaded)',
    prepare: (flags) => {
      readManifest(flags.get('manifest')!);
    },
    beforeDatabase: originReaderConfig,
    run: async (ctx) => {
      const config = ctx.prepared as OriginConfig | undefined;
      if (!config) throw new CommandError('origin credentials were not validated before the database opened');
      const reader = headOnly(httpOriginMediaReader(config, ctx.originFetch));
      const only = ctx.flags.get('book');
      const books = readManifest(flag(ctx, 'manifest')).books.filter((b) => !only || b.id === only);
      if (books.length === 0) throw new CommandError('no matching book in the manifest');
      // Read-only preflight: the Access edge and the origin key must accept every asset's
      // HEAD before any row is written, so a denied, redirected or unreachable origin
      // leaves the database untouched. Size checks stay with attachOriginAssets/markReady.
      for (const book of books) {
        const ids = [...(Array.isArray(book.assets) ? book.assets.map((a) => a.id) : []), ...(book.coverImage ? [book.coverImage.id] : [])];
        for (const assetId of ids) {
          try {
            const info = await reader.head({ assetId: String(assetId), objectKey: '' });
            if (info === null) throw new MediaSourceError('origin_asset_missing');
          } catch (error) {
            if (error instanceof MediaSourceError) throw new CommandError(`origin preflight failed (${error.code}); nothing was written`);
            throw error;
          }
        }
      }
      for (const book of books) {
        await createDraftBook(ctx.db, toInput(book), ctx.now());
        await attachOriginAssets(ctx.db, reader, book.id, ctx.now());
        await markReady(ctx.db, reader, book.id, ctx.now());
        ctx.io.out(`book ${book.id}: ready from origin (NOT published)`);
      }
    },
  },
  'book:upload-r2': {
    flags: ['manifest', 'root', 'book'],
    required: ['manifest'],
    mutates: true,
    r2Only: true,
    summary: 'R2 targets only: draft + upload audio/cover to the R2 bucket + verify -> ready (not published)',
    prepare: (flags) => {
      readManifest(flags.get('manifest')!);
    },
    beforeDatabase: planR2Uploads,
    run: async (ctx) => {
      const plan = ctx.prepared as PlannedUpload[] | undefined;
      if (!plan || !usesR2(ctx.target) || !ctx.media) throw new CommandError('book:upload-r2 needs the verified R2 target and its bucket');
      const store = r2ObjectStore(ctx.media);
      const only = ctx.flags.get('book');
      const books = readManifest(flag(ctx, 'manifest')).books.filter((b) => !only || b.id === only);
      for (const book of books) {
        await createDraftBook(ctx.db, toInput(book), ctx.now());
        for (const item of plan.filter((p) => p.bookId === book.id)) {
          const bytes = new Uint8Array(readFileSync(item.path));
          if (bytes.byteLength !== item.bytes || createHash('sha256').update(bytes).digest('hex') !== item.sha256) {
            await markFailed(ctx.db, book.id, 'asset_changed_during_upload', ctx.now());
            throw new CommandError(`asset ${item.assetId} changed after the preflight; book marked failed`);
          }
          await uploadAsset(ctx.db, store, book.id, item.assetId, bytes, ctx.now());
          ctx.io.out(`  uploaded ${item.assetId} (${item.bytes} bytes, sha256 ${item.sha256.slice(0, 12)}...)`);
        }
        await markReady(ctx.db, r2MediaReader(ctx.media), book.id, ctx.now());
        ctx.io.out(`book ${book.id}: ready in the R2 bucket (NOT published)`);
      }
    },
  },
  'book:list': { flags: [], required: [], mutates: false, summary: 'list books', run: async (ctx) => ctx.io.table(await listBooksForOperator(ctx.db)) },
  'book:publish': {
    flags: ['id'],
    required: ['id'],
    mutates: true,
    summary: 'publish a ready/unpublished book (one notification event, never sent: push disabled)',
    run: async (ctx) => {
      const result = await publishBook(ctx.db, flag(ctx, 'id'), ctx.now());
      ctx.io.out(result.transitioned ? `published; notification event ${result.eventCreated ? 'queued (NOT sent: push delivery disabled)' : 'already existed (deduplicated)'}` : 'already published (no change)');
    },
  },
  'book:unpublish': {
    flags: ['id'],
    required: ['id'],
    mutates: true,
    summary: 'unpublish a book (outstanding download grants removed)',
    run: async (ctx) => ctx.io.out((await unpublishBook(ctx.db, flag(ctx, 'id'), ctx.now())) ? 'unpublished; outstanding media grants removed' : 'not published'),
  },
  'book:fail': {
    flags: ['id'],
    required: ['id'],
    mutates: true,
    summary: 'mark a draft/ingesting/ready book failed',
    run: async (ctx) => {
      await markFailed(ctx.db, flag(ctx, 'id'), 'operator', ctx.now());
      ctx.io.out('marked failed (if it was draft/ingesting/ready)');
    },
  },
  'outbox:list': {
    flags: [],
    required: [],
    mutates: false,
    summary: 'preview notification events (read-only; nothing is sent)',
    run: async (ctx) => {
      const preview = await previewOutbox(ctx.db);
      ctx.io.out('Notification events (push delivery is disabled; nothing is sent):');
      ctx.io.table(preview.events);
      ctx.io.table(preview.deliveriesByStatus);
    },
  },
};

/** Values that look like credentials must never be passed as arguments. */
const SECRET_PREFIX = /^(pbi_|pbs_|pbm_|re_|Bearer\s|eyJ)/i;
function looksLikeSecret(value: string): boolean {
  return SECRET_PREFIX.test(value) || (value.length >= 40 && /^[A-Za-z0-9_-]+$/.test(value) && /[A-Z]/.test(value) && /[a-z]/.test(value) && /\d/.test(value));
}

export type ParsedArgs = { command: string; spec: Command; flags: Map<string, string>; targetPath: string };

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const [command, ...rest] = argv;
  if (!command || !Object.hasOwn(REMOTE_COMMANDS, command)) {
    throw new CommandError('unknown remote command; run: npm run ops:remote -- help');
  }
  const spec = REMOTE_COMMANDS[command]!;
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const key = rest[i]!;
    if (!key.startsWith('--')) throw new CommandError('unexpected positional argument');
    const name = key.slice(2);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) throw new CommandError('each flag needs a value');
    i++;
    if (name !== 'target' && !spec.flags.includes(name)) throw new CommandError('flag is not accepted (the remote operator has no --remote/--env/--local switches)');
    if (flags.has(name)) throw new CommandError(`--${name} given twice`);
    if (looksLikeSecret(value)) throw new CommandError(`--${name} looks like a credential; secrets are read only from private files`);
    flags.set(name, value);
  }
  const targetPath = flags.get('target');
  if (!targetPath) throw new CommandError('--target <private operator-target.json> is required');
  flags.delete('target');
  for (const name of spec.required) if (!flags.get(name)) throw new CommandError(`--${name} is required`);
  spec.prepare?.(flags);
  return { command, spec, flags, targetPath };
}

export function helpText(): string {
  const lines = [
    'Phoenix Books REMOTE operator (explicit; separate from the local `npm run ops`).',
    'Every command verifies the pinned Cloudflare account, zone and D1 database with the',
    'current Wrangler login, then opens the database through a Wrangler remote binding.',
    '',
    '  npm run ops:remote -- <command> --target <operator-target.json> [flags]',
    '',
  ];
  for (const [name, spec] of Object.entries(REMOTE_COMMANDS)) {
    lines.push(`  ${name.padEnd(20)} ${spec.flags.map((f) => (spec.required.includes(f) ? `--${f} X` : `[--${f} X]`)).join(' ').padEnd(52)} ${spec.summary}`);
  }
  lines.push('', 'Not available remotely: dev:codes, book:ingest, book:sample, migrations, deletes, raw SQL.');
  lines.push('book:upload-r2 works only with a target file that names an R2 bucket (bucketName).');
  return lines.join('\n');
}
