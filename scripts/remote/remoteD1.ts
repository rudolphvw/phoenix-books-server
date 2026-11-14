/**
 * Opens the pinned remote D1 database as a real D1 binding through
 * Wrangler's official remote bindings (`getPlatformProxy` + `remote: true`).
 *
 * Why this mechanism (Wrangler 4.157.0, reviewed source + docs, 9 Nov 2026):
 *  - D1 documents `"remote": true` on a D1 binding for reaching the remote
 *    database from local tooling; getPlatformProxy enables remote bindings by
 *    default and starts the remote proxy session with the config's
 *    `account_id` and the current Wrangler login.
 *  - The returned `DB` is the standard `cloudflare-internal:d1-api` binding;
 *    `batch()` is one request executed by D1 as one SQL transaction, exactly as
 *    in a deployed Worker. So the existing operator helpers (bootstrap,
 *    invitations, revocation, publication) keep their atomic guards. There is
 *    no public admin HTTP route and no hand-written REST sequence.
 *
 * Safety:
 *  - A minimal generated Wrangler config (private temp dir 0700, file 0600)
 *    contains ONLY the pinned account and the one D1 binding with
 *    remote: true. No vars, secrets, R2 bucket or local state are included;
 *    persistence is off and no .env/.dev.vars files are loaded.
 *  - If the remote session cannot start, getPlatformProxy rejects: there is
 *    no fallback to local state. A binding that answers as Miniflare
 *    (`served_by` contains "miniflare") is refused.
 *  - Schema readiness is checked read-only (applied migrations and required
 *    tables). Nothing is migrated, overwritten or deleted automatically.
 *  - R2 targets only: the config also carries the pinned R2 bucket as MEDIA
 *    with remote: true, so books can be uploaded with the reviewed uploadAsset
 *    helper. An origin-backed target's config never has R2.
 *  - Cleanup (dispose + temp dir removal) runs on success, error and
 *    SIGINT/SIGTERM/SIGHUP via the registered cleanup hook. The temp config
 *    contains identifiers only, never credentials.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GetPlatformProxyOptions, PlatformProxy } from 'wrangler';
import { usesR2, type OperatorTarget } from './target.ts';

export const REQUIRED_MIGRATIONS = ['0001_initial.sql', '0002_atomic_signin_fenced_delivery_encrypted_tokens.sql', '0003_session_bound_push_and_receipts.sql', '0004_fenced_push_device_operations.sql', '0005_push_key_writer_coordination.sql', '0006_book_requests.sql', '0007_admin_console.sql'] as const;
export const REQUIRED_TABLES = [
  'members',
  'invitations',
  'auth_challenges',
  'sessions',
  'sign_in_completions',
  'books',
  'book_assets',
  'chapters',
  'media_grants',
  'notification_events',
  'notification_deliveries',
  'push_devices',
  'push_token_writer',
  'push_retired_token_keys',
  'audit_log',
  'book_requests',
  'admin_auth_challenges',
  'admin_sessions',
  'admin_sign_in_completions',
  'announcements',
  'announcement_books',
  'announcement_recipients',
  'member_book_announcements',
  'admin_email_quota',
] as const;

/**
 * The final shape of migration 0007, which was revised in place before it was ever applied to
 * a durable database. d1_migrations records only the file NAME, so an earlier 0007 would look
 * applied; these fragments of the stored CREATE statements tell the versions apart. A database
 * with an earlier 0007 is refused (rebuild it locally; anything durable needs a new migration).
 */
export const REQUIRED_SHAPE: readonly { name: string; type: 'table' | 'trigger'; contains: readonly string[]; absent?: readonly string[] }[] = [
  { name: 'announcement_recipients', type: 'table', contains: ['attempt_started_at', "'unknown'"], absent: ['payload', 'first_attempt_at', 'attempt_seq'] },
  { name: 'member_book_announcements', type: 'table', contains: ["'attempted'", "'delivered'", 'recorded_at'] },
  { name: 'notification_preferences', type: 'table', contains: ['new_titles_email'] },
  { name: 'admin_sessions_end_on_role_or_status_change', type: 'trigger', contains: ['UPDATE OF role, status ON members', 'UPDATE admin_sessions'] },
];

/** Synthetic sqlite_master rows that satisfy REQUIRED_SHAPE (for test doubles of a remote database). */
export function requiredShapeRows(): { name: string; type: string; sql: string }[] {
  return REQUIRED_SHAPE.map((s) => ({ name: s.name, type: s.type, sql: s.contains.join(' ') }));
}

export const SHAPE_QUERY = `SELECT name, type, sql FROM sqlite_master WHERE name IN (${REQUIRED_SHAPE.map((s) => `'${s.name}'`).join(', ')})`;

export class RemoteDatabaseError extends Error {}

export type ProxyFactory = (options: GetPlatformProxyOptions) => Promise<Pick<PlatformProxy<Record<string, unknown>>, 'env' | 'dispose'>>;

/** The complete Wrangler configuration the operator runs with. */
export function operatorWranglerConfig(target: OperatorTarget) {
  return {
    name: 'phoenix-books-operator-proxy',
    account_id: target.accountId,
    compatibility_date: '2026-11-01',
    d1_databases: [{ binding: 'DB', database_name: target.databaseName, database_id: target.databaseId, remote: true }],
    ...(usesR2(target) ? { r2_buckets: [{ binding: 'MEDIA', bucket_name: target.bucketName, remote: true }] } : {}),
  };
}

/** The remote bindings handed to a command. `media` is the R2 bucket, or null for an origin-backed server. */
export type RemoteBindings = { db: D1Database; media: R2Bucket | null };

/** Short, credential-scrubbed error description for the operator. */
export function redact(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : 'error';
  return text
    .replace(/bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/(token|key|secret|authorization)([=:"\s]+)[^\s",}]+/gi, '$1$2[redacted]')
    .replace(/[A-Za-z0-9_-]{32,}/g, (run) => (/[A-Z]/.test(run) && /[a-z]/.test(run) && /\d/.test(run) ? '[redacted]' : run))
    .slice(0, 300);
}

type Cleanup = () => Promise<void>;
const cleanups = new Set<Cleanup>();
export const DISPOSE_TIMEOUT_MS = 1_000;

async function boundedCleanup(pending: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([pending, new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs every outstanding cleanup (used by signal handlers). Never throws. */
export async function runCleanups(timeoutMs = 10_000): Promise<void> {
  const pending = [...cleanups];
  await boundedCleanup(Promise.allSettled(pending.map((c) => c())), timeoutMs);
}

/**
 * Installs SIGINT/SIGTERM/SIGHUP handlers that close any open remote session
 * and remove its temporary directory before exiting (130/143/129). SIGKILL
 * cannot be handled: then the temp dir (identifiers only, no credentials) and
 * possibly a workerd child remain until the OS cleans them up, and the
 * server-side preview session expires on its own.
 */
export function installSignalCleanup(log: (line: string) => void = (l) => console.error(l)): void {
  let exiting = false;
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    process.on(signal, () => {
      if (exiting) return;
      exiting = true;
      log(`${signal}: closing the remote session and removing temporary files...`);
      void runCleanups().finally(() => process.exit(code));
    });
  }
}

export function outstandingCleanups(): number {
  return cleanups.size;
}

async function probe(db: D1Database): Promise<void> {
  const probeResult = await db.prepare('SELECT 1 AS ok').all<{ ok: number }>();
  const servedBy = String((probeResult.meta as { served_by?: unknown }).served_by ?? '');
  if (/miniflare/i.test(servedBy)) throw new RemoteDatabaseError('the DB binding is a LOCAL Miniflare database; refusing (no fallback to local state)');
  const migrations = await db
    .prepare("SELECT name FROM d1_migrations ORDER BY id")
    .all<{ name: string }>()
    .catch(() => {
      throw new RemoteDatabaseError('the remote database has no d1_migrations table; apply migrations explicitly first (`npx wrangler d1 migrations apply DB --remote --env production`)');
    });
  const applied = new Set(migrations.results.map((r) => r.name));
  const missing = REQUIRED_MIGRATIONS.filter((m) => !applied.has(m));
  if (missing.length > 0) throw new RemoteDatabaseError(`migrations not applied: ${missing.join(', ')} (apply explicitly; the operator never migrates)`);
  const tables = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
  const present = new Set(tables.results.map((r) => r.name));
  const absent = REQUIRED_TABLES.filter((t) => !present.has(t));
  if (absent.length > 0) throw new RemoteDatabaseError(`required tables missing: ${absent.join(', ')}`);
  const shape = await db.prepare(SHAPE_QUERY).all<{ name: string; type: string; sql: string | null }>();
  const wrong: string[] = [];
  for (const want of REQUIRED_SHAPE) {
    const row = shape.results.find((r) => r.name === want.name && r.type === want.type);
    const sql = row?.sql ?? '';
    if (!row || want.contains.some((f) => !sql.includes(f)) || (want.absent ?? []).some((f) => sql.includes(f))) wrong.push(want.name);
  }
  if (wrong.length > 0) {
    throw new RemoteDatabaseError(`schema does not match the final 0007 (${wrong.join(', ')}): an earlier version of 0007 may have been applied; stop and inspect the schema before doing anything else`);
  }
}

/**
 * Opens the remote binding, verifies it, runs `work`, and always cleans up.
 * `factory` is wrangler's getPlatformProxy in the CLI; tests inject a factory
 * to prove that a local binding is refused and that cleanup always happens.
 */
export async function withRemoteDatabase<T>(target: OperatorTarget, factory: ProxyFactory, work: (db: D1Database, bindings: RemoteBindings) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'phoenix-books-ops-'));
  let proxy: Awaited<ReturnType<ProxyFactory>> | null = null;
  let disposal: Promise<void> | null = null;
  const cleanup: Cleanup = async () => {
    // Removing an identifier-only file must never depend on a remote socket closing. Run this
    // synchronously on every cleanup attempt, even when a prior disposal is still outstanding.
    try {
      rmSync(dir, { recursive: true, force: true });
    } finally {
      if (proxy) {
        const current = proxy;
        disposal ??= Promise.resolve().then(() => current.dispose()).catch(() => undefined);
        await boundedCleanup(disposal, DISPOSE_TIMEOUT_MS);
      }
    }
  };
  cleanups.add(cleanup);
  try {
    const configPath = join(dir, 'wrangler.json');
    writeFileSync(configPath, JSON.stringify(operatorWranglerConfig(target), null, 2), { mode: 0o600, flag: 'wx' });
    try {
      proxy = await factory({ configPath, persist: false, remoteBindings: true, envFiles: [] });
    } catch (error) {
      throw new RemoteDatabaseError(`could not open the remote D1 binding (${redact(error)}); nothing was changed and there is no local fallback`);
    }
    const keys = Object.keys(proxy.env).sort();
    const expected = usesR2(target) ? ['DB', 'MEDIA'] : ['DB'];
    if (keys.join(',') !== expected.join(',')) throw new RemoteDatabaseError(`unexpected bindings ${keys.join(',')}; only ${expected.join(' and ')} allowed`);
    const db = proxy.env.DB as D1Database;
    await probe(db);
    const media = usesR2(target) ? (proxy.env.MEDIA as R2Bucket) : null;
    return await work(db, { db, media });
  } finally {
    try {
      await cleanup();
    } finally {
      cleanups.delete(cleanup);
    }
  }
}
