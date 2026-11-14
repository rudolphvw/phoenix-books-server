/**
 * Remote operator tests. NOTHING here contacts Cloudflare: the Cloudflare
 * API, the Wrangler credential and the media origin are controlled fakes, and
 * the "remote" database is a disposable LOCAL Miniflare D1 opened through the
 * same getPlatformProxy/d1-api binding path. Run: npm run test:operator
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy, unstable_readConfig, unstable_splitSqlQuery, type GetPlatformProxyOptions } from 'wrangler';
import { runRemoteOperator, type OperatorDeps } from '../ops-remote.ts';
import { cloudflareApi, CLOUDFLARE_API, parseCredential, PINNED_WRANGLER_VERSION, verifyTarget, type FetchLike } from './cloudflareApi.ts';
import { CommandError, MAX_R2_UPLOAD_BYTES, ORIGIN_ACCESS_SCHEMA, parseArgs } from './commands.ts';
import { DISPOSE_TIMEOUT_MS, operatorWranglerConfig, outstandingCleanups, RemoteDatabaseError, runCleanups, withRemoteDatabase, type ProxyFactory } from './remoteD1.ts';
import { createPrivateOutput, loadTargetFile, parseTarget, readSecretFile, TARGET_SCHEMA, TargetError, type OperatorTarget, type R2Target } from './target.ts';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../../migrations');
const sandbox = mkdtempSync(join(tmpdir(), 'pb-operator-test-'));
const OTHER_ACCOUNT = 'fedcba0987654321fedcba0987654321';
const FAKE_TOKEN = `fake-wrangler-oauth-${'t'.repeat(30)}`;
const ORIGIN_KEY = 'origin-test-key-'.padEnd(48, 'q');
/** Synthetic per-run Access service token (never a real credential). */
function syntheticAccess(): { clientId: string; clientSecret: string } {
  const alnum = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const pick = (alphabet: string, n: number) => [...randomBytes(n)].map((b) => alphabet[b % alphabet.length]).join('');
  return { clientId: `${randomBytes(16).toString('hex')}.access`, clientSecret: `cfast_${pick(alnum, 40)}${pick(alnum, 8)}` };
}
const ACCESS = syntheticAccess();
const accessFile = (value: unknown = { schema: ORIGIN_ACCESS_SCHEMA, ...ACCESS }, mode = 0o600) => privateFile(typeof value === 'string' ? value : JSON.stringify(value), mode);

/** An origin-backed server: audio is read from a private gateway, the operator never binds R2. */
const target: OperatorTarget = {
  schema: TARGET_SCHEMA,
  accountId: '1234567890abcdef1234567890abcdef',
  accountName: 'Example account test double',
  zoneName: 'example.com',
  zoneId: 'abcdefabcdefabcdefabcdefabcdef12',
  hostname: 'books.example.com',
  databaseName: 'phoenix-books',
  databaseId: '11111111-2222-4333-8444-555555555555',
  mediaOrigin: 'https://media-origin.phoenixbooks.test',
  bucketName: null,
};

/** An R2-backed server (the default self-hosted shape) in the same account. */
const r2Target: R2Target = {
  schema: TARGET_SCHEMA,
  accountId: target.accountId,
  accountName: target.accountName,
  zoneName: 'example.com',
  zoneId: target.zoneId,
  hostname: 'listen.example.com',
  databaseName: 'phoenix-books-r2',
  databaseId: '66666666-7777-4888-8999-aaaaaaaaaaaa',
  mediaOrigin: null,
  bucketName: 'phoenix-books-media',
};

let fileCounter = 0;
function privateFile(content: string, mode = 0o600): string {
  const path = join(sandbox, `file-${++fileCounter}`);
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
  return path;
}
const targetFile = (value: unknown = target) => privateFile(JSON.stringify(value), 0o600);

// --- fake Cloudflare API -------------------------------------------------------

type ApiState = { account?: unknown; zones?: unknown; database?: unknown; bucket?: unknown; status?: Partial<Record<'account' | 'zones' | 'database' | 'bucket', number>> };
function fakeApi(state: ApiState = {}, t: OperatorTarget = target): { fetch: FetchLike; urls: string[]; inits: RequestInit[] } {
  const urls: string[] = [];
  const inits: RequestInit[] = [];
  const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
  return {
    urls,
    inits,
    fetch: async (url, init) => {
      urls.push(url);
      inits.push(init);
      const u = new URL(url);
      const kind = u.pathname.endsWith('/zones') ? 'zones' : u.pathname.includes('/d1/database/') ? 'database' : u.pathname.includes('/r2/buckets/') ? 'bucket' : 'account';
      const status = state.status?.[kind];
      if (status) return new Response(JSON.stringify({ success: false, errors: [{ message: `secret detail ${FAKE_TOKEN}` }] }), { status });
      if (kind === 'account') return ok(state.account ?? { id: t.accountId, name: t.accountName });
      if (kind === 'zones') return ok(state.zones ?? [{ id: t.zoneId, name: t.zoneName, status: 'active', account: { id: t.accountId, name: t.accountName } }]);
      if (kind === 'bucket') return ok(state.bucket ?? { name: 'phoenix-books-media', creation_date: '2026-11-13T17:35:19.958Z', location: 'WEUR' });
      return ok(state.database ?? { uuid: t.databaseId, name: t.databaseName, created_at: '2026-11-10T00:00:00Z' });
    },
  };
}

// --- disposable local D1 standing in for the remote database -------------------

let local: { db: D1Database; dispose: () => Promise<void> };

async function openLocalD1(): Promise<typeof local> {
  const dir = mkdtempSync(join(sandbox, 'd1-'));
  const configPath = join(dir, 'wrangler.json');
  writeFileSync(configPath, JSON.stringify({ name: 'operator-test', compatibility_date: '2026-11-01', d1_databases: [{ binding: 'DB', database_name: 'phoenix-books', database_id: target.databaseId }] }));
  const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath, persist: { path: join(dir, 'state') }, remoteBindings: false, envFiles: [] });
  const db = proxy.env.DB;
  await db.exec('CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT)');
  for (const name of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    const statements = unstable_splitSqlQuery(readFileSync(join(migrationsDir, name), 'utf8')).filter((s) => s.trim());
    await db.batch([...statements.map((s) => db.prepare(s)), db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').bind(name)]);
  }
  return { db, dispose: proxy.dispose };
}

/**
 * Test double for the remote session: the real local D1 binding, except that
 * the identity probe answers like a non-Miniflare server. Everything else
 * (prepare/bind/batch transactions) is the genuine binding.
 */
function remoteDouble(db: D1Database, calls: GetPlatformProxyOptions[] = [], media?: R2Bucket): ProxyFactory {
  const wrapped = new Proxy(db, {
    get(obj, prop, receiver) {
      if (prop === 'prepare') {
        return (sql: string) => (sql === 'SELECT 1 AS ok' ? { all: async () => ({ results: [{ ok: 1 }], success: true, meta: { served_by: 'v3-prod-test-double' } }) } : obj.prepare(sql));
      }
      const value = Reflect.get(obj, prop, receiver);
      return typeof value === 'function' ? value.bind(obj) : value;
    },
  });
  return async (options) => {
    calls.push(options);
    return { env: media ? { DB: wrapped, MEDIA: media } : { DB: wrapped }, dispose: async () => undefined };
  };
}

type Run = { code: number; output: string; proxyCalls: GetPlatformProxyOptions[]; api: ReturnType<typeof fakeApi>; originRequests: { url: string; init: RequestInit }[] };

async function run(argv: string[], opts: { api?: ApiState; apiTarget?: OperatorTarget; tty?: boolean; factory?: ProxyFactory; version?: string; origin?: FetchLike; media?: R2Bucket } = {}): Promise<Run> {
  const lines: string[] = [];
  const proxyCalls: GetPlatformProxyOptions[] = [];
  const api = fakeApi(opts.api, opts.apiTarget);
  const originRequests: { url: string; init: RequestInit }[] = [];
  const deps: OperatorDeps = {
    wranglerVersion: () => opts.version ?? PINNED_WRANGLER_VERSION,
    readCredential: async () => ({ kind: 'bearer', token: FAKE_TOKEN }),
    apiFetch: api.fetch,
    proxyFactory: opts.factory ?? remoteDouble(local.db, proxyCalls, opts.media),
    originFetch: async (url, init) => {
      originRequests.push({ url, init });
      return (opts.origin ?? (async () => new Response(null, { status: 404 })))(url, init);
    },
    io: { out: (l) => lines.push(l), table: (rows) => lines.push(JSON.stringify(rows)), stdoutIsTty: opts.tty ?? false },
    now: () => Date.now(),
  };
  const code = await runRemoteOperator(argv, deps);
  return { code, output: lines.join('\n'), proxyCalls, api, originRequests };
}

/**
 * Access-like gate for the fake origin: requires the synthetic pair AND (left to the
 * wrapped origin) the Bearer key; otherwise answers like a non-strict Access org.
 */
function accessGate(inner: FetchLike, pair = ACCESS): FetchLike {
  return async (url, init) => {
    const headers = init.headers as Record<string, string>;
    if (headers['cf-access-client-id'] !== pair.clientId || headers['cf-access-client-secret'] !== pair.clientSecret) {
      return new Response('<html>Sign in</html>', { status: 302, headers: { location: 'https://team.cloudflareaccess.test/cdn-cgi/access/login', 'content-type': 'text/html' } });
    }
    if (headers.authorization !== `Bearer ${ORIGIN_KEY}`) return new Response('{"error":"unauthorized"}', { status: 401 });
    return inner(url, init);
  };
}

async function count(sql: string, ...binds: unknown[]): Promise<number> {
  return (await local.db.prepare(sql).bind(...binds).first<{ n: number }>())!.n;
}

before(async () => {
  local = await openLocalD1();
});
after(async () => {
  await local.dispose();
  rmSync(sandbox, { recursive: true, force: true });
});

// -----------------------------------------------------------------------------

describe('pinned target', () => {
  it('accepts an origin target and refuses malformed or inconsistent values', () => {
    assert.deepEqual(parseTarget(target), target);
    const bad: Partial<Record<keyof OperatorTarget | 'apiToken', unknown>>[] = [
      { accountId: '00000000000000000000000000000000' },
      { accountId: 'not-hex' },
      { zoneName: 'Example.COM' },
      { zoneName: 'localhost' },
      { hostname: 'books.example.org' },
      { hostname: 'evilexample.com' },
      { databaseName: 'Phoenix Books' },
      { databaseId: '00000000-0000-4000-8000-000000000001' },
      { mediaOrigin: 'http://media.phoenixbooks.test' },
      { mediaOrigin: 'https://media.phoenixbooks.test/path' },
      { bucketName: 'phoenix-books-media' },
      { schema: 'phoenix-books-production-target/v1' },
      { apiToken: 'x' },
    ];
    for (const change of bad) assert.throws(() => parseTarget({ ...target, ...change }), TargetError, JSON.stringify(change));
    assert.deepEqual(parseTarget({ ...target, hostname: 'example.com' }), { ...target, hostname: 'example.com' });
  });

  it('accepts an R2 target and refuses a bad bucket or a bucket plus an origin', () => {
    assert.deepEqual(parseTarget(r2Target), r2Target);
    const bad: Record<string, unknown>[] = [
      { bucketName: 'Bad_Bucket' },
      { bucketName: 'x' },
      { mediaOrigin: 'https://media.example.com' },
      { bucketName: undefined },
    ];
    for (const change of bad) assert.throws(() => parseTarget(JSON.parse(JSON.stringify({ ...r2Target, ...change }))), TargetError, JSON.stringify(change));
  });

  it('reads the target only from an owner-controlled regular file', () => {
    assert.deepEqual(loadTargetFile(targetFile()), target);
    const open = targetFile();
    chmodSync(open, 0o666);
    assert.throws(() => loadTargetFile(open), /too open/);
    const link = join(sandbox, 'target-link.json');
    symlinkSync(targetFile(), link);
    assert.throws(() => loadTargetFile(link), /symlink/);
  });

  it('reads secrets only from 0600 files and creates one-time outputs privately and exclusively', () => {
    assert.equal(readSecretFile(privateFile(`${ORIGIN_KEY}\n`), 'key'), ORIGIN_KEY);
    assert.throws(() => readSecretFile(privateFile(ORIGIN_KEY, 0o644), 'key'), /too open/);
    const path = join(sandbox, 'once.txt');
    const out = createPrivateOutput(path);
    out.write('x');
    out.close();
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.throws(() => createPrivateOutput(path), /new path/);
  });
});

describe('Worker configuration (wrangler.jsonc env.production)', () => {
  // Holds for the template and for a filled-in copy alike: only invariants, never your values.
  it('binds D1 and R2 directly, keeps push off unless configured and tracks no secret', () => {
    const config = unstable_readConfig({ config: resolve(here, '../../wrangler.jsonc'), env: 'production' });
    const vars = config.vars as Record<string, unknown>;
    assert.equal(vars.ENVIRONMENT, 'production');
    assert.match(String(vars.PUBLIC_ORIGIN), /^https:\/\/[a-z0-9.-]+$/);
    assert.ok(['r2', 'origin'].includes(String(vars.MEDIA_BACKEND)));
    if (vars.MEDIA_BACKEND === 'r2') assert.deepEqual(config.r2_buckets.map((b: { binding: string }) => b.binding), ['MEDIA']);
    for (const secret of ['AUTH_PEPPER', 'RESEND_API_KEY', 'PUSH_TOKEN_KEY', 'MEDIA_ORIGIN_KEY', 'MEDIA_ORIGIN_ACCESS_CLIENT_SECRET', 'EXPO_ACCESS_TOKEN', 'REVIEW_SIGNIN_CODE']) {
      assert.equal(vars[secret], undefined, `${secret} is a secret: use wrangler secret put, never wrangler.jsonc`);
    }
    assert.equal(config.d1_databases.length, 1);
    assert.equal(config.d1_databases[0]!.binding, 'DB');
    assert.equal(config.d1_databases[0]!.remote, undefined, 'the Worker config never uses remote bindings');
    assert.equal(config.triggers?.crons?.length ?? 0, 0, 'no scheduled push unless you add it deliberately');
  });
});

describe('arguments', () => {
  it('never echoes untrusted command, positional or flag-name text, including missing values', async () => {
    const secret = 're_SYNTHETIC_ONLY_Abc123_not_a_real_credential';
    for (const argv of [
      [secret],
      ['member:list', secret],
      ['member:list', `--${secret}`, 'x'],
      ['member:list', `--${secret}`],
      ['member:list', `--${secret}`, `--${secret}`],
    ]) {
      const result = await run(argv);
      assert.equal(result.code, 1);
      assert.ok(!result.output.includes(secret));
      assert.ok(!result.output.includes(secret.slice(0, 20)));
      assert.equal(result.api.urls.length, 0);
      assert.equal(result.proxyCalls.length, 0);
    }
  });
  it('has no local-only, upload or raw-SQL command and no remote/env switch', () => {
    for (const command of ['dev:codes', 'book:ingest', 'book:sample', 'sql', 'db:migrate']) assert.throws(() => parseArgs([command, '--target', 't']), CommandError);
    assert.throws(() => parseArgs(['member:list', '--target', 't', '--remote', 'true']), /not accepted/);
    assert.throws(() => parseArgs(['member:list', '--target', 't', '--env', 'production']), /not accepted/);
    assert.throws(() => parseArgs(['member:list']), /--target/);
    assert.throws(() => parseArgs(['member:role', '--target', 't', '--id', 'mem_1', '--role', 'owner']), /admin or listener/);
  });

  it('refuses the R2 upload for an origin target before any API call or session', async () => {
    const manifestPath = privateFile(JSON.stringify({ books: [] }));
    const result = await run(['book:upload-r2', '--target', targetFile(), '--manifest', manifestPath]);
    assert.equal(result.code, 1);
    assert.match(result.output, /needs an R2 target/);
    assert.equal(result.api.urls.length, 0);
    assert.equal(result.proxyCalls.length, 0);
  });

  it('refuses credential-looking values on the command line', () => {
    for (const value of ['pbi_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG', 're_123456789abcdefghijk', 'Bearer abc', 'eyJhbGciOi', 'Ab1'.repeat(15)]) {
      assert.throws(() => parseArgs(['invite:revoke', '--target', 't', '--id', value]), /credential/);
    }
    assert.equal(parseArgs(['book:publish', '--target', 't', '--id', 'the-lantern-keepers-almanac-and-other-stories']).flags.get('id'), 'the-lantern-keepers-almanac-and-other-stories');
  });

  it('accepts only Bearer Wrangler credentials', () => {
    assert.deepEqual(parseCredential(`{"type":"oauth","token":"${FAKE_TOKEN}"}`), { kind: 'bearer', token: FAKE_TOKEN });
    assert.throws(() => parseCredential('{"type":"api_key","key":"k","email":"e"}'), /global API key/);
    assert.throws(() => parseCredential('Not logged in'), /could not read/);
  });

  it('reads the pinned CLI\'s complete pretty-printed JSON without exposing invalid input', () => {
    for (const type of ['oauth', 'api_token']) {
      assert.deepEqual(parseCredential(`\n${JSON.stringify({ type, token: FAKE_TOKEN }, null, 2)}\n`), { kind: 'bearer', token: FAKE_TOKEN });
    }
    assert.throws(() => parseCredential(JSON.stringify({ type: 'api_key', key: FAKE_TOKEN, email: 'e' }, null, 2)), /global API key/);
    for (const input of [`{"type":"oauth","token":"${FAKE_TOKEN}"`, `banner\n${JSON.stringify({ type: 'oauth', token: FAKE_TOKEN })}`, 'null']) {
      assert.throws(() => parseCredential(input), (error: unknown) => error instanceof Error && error.message === 'could not read the Wrangler credential');
    }
  });
});

describe('Cloudflare identity verification (fake API)', () => {
  it('sends the credential only as a header to the fixed API host, refusing redirects', async () => {
    const api = fakeApi();
    await verifyTarget(cloudflareApi({ kind: 'bearer', token: FAKE_TOKEN }, api.fetch), target);
    assert.equal(api.urls.length, 3);
    for (const [i, url] of api.urls.entries()) {
      assert.ok(url.startsWith(`${CLOUDFLARE_API}/`));
      assert.ok(!url.includes(FAKE_TOKEN));
      assert.equal(api.inits[i]!.redirect, 'manual');
      assert.equal(api.inits[i]!.method, 'GET');
      assert.equal((api.inits[i]!.headers as Record<string, string>).authorization, `Bearer ${FAKE_TOKEN}`);
    }
    assert.ok(api.urls[1]!.includes('account.id=1234567890abcdef1234567890abcdef'));
    const redirect = cloudflareApi({ kind: 'bearer', token: FAKE_TOKEN }, async () => new Response(null, { status: 302, headers: { location: 'https://evil.test/' } }));
    await assert.rejects(redirect.get(`/accounts/${target.accountId}`), /status_302/);
    const huge = cloudflareApi({ kind: 'bearer', token: FAKE_TOKEN }, async () => new Response('x'.repeat(300 * 1024)));
    await assert.rejects(huge.get(`/accounts/${target.accountId}`), /too_large/);
    await assert.rejects(cloudflareApi({ kind: 'bearer', token: FAKE_TOKEN }, api.fetch).get('/user/tokens/verify'), /unexpected API path/);
  });

  const wrongTargets: [string, ApiState][] = [
    ['account not visible to this login (another account)', { status: { account: 403 } }],
    ['account name differs', { account: { id: target.accountId, name: 'Some other account' } }],
    ['zone missing from the account', { zones: [] }],
    ['zone owned by a different account', { zones: [{ id: target.zoneId, name: target.zoneName, status: 'active', account: { id: OTHER_ACCOUNT } }] }],
    ['zone id differs', { zones: [{ id: 'ffffffffffffffffffffffffffffffff', name: target.zoneName, status: 'active', account: { id: target.accountId } }] }],
    ['zone not active', { zones: [{ id: target.zoneId, name: target.zoneName, status: 'pending', account: { id: target.accountId } }] }],
    ['database missing', { status: { database: 404 } }],
    ['database name differs', { database: { uuid: target.databaseId, name: 'other-db' } }],
  ];
  for (const [label, api] of wrongTargets) {
    it(`fails before opening any database when the ${label}`, async () => {
      const before = await count('SELECT COUNT(*) AS n FROM members');
      const result = await run(['admin:bootstrap', '--target', targetFile(), '--email', 'wrong-target@phoenixbooks.test'], { api });
      assert.equal(result.code, 1);
      assert.equal(result.proxyCalls.length, 0, 'no remote session may start');
      assert.equal(await count('SELECT COUNT(*) AS n FROM members'), before);
      assert.ok(!result.output.includes(FAKE_TOKEN));
      assert.ok(!result.output.includes('VERIFIED'));
      assert.match(result.output, /Nothing was changed/);
    });
  }

  it('refuses an unpinned Wrangler version before any API request', async () => {
    const version = await run(['member:list', '--target', targetFile()], { version: '4.158.0' });
    assert.equal(version.code, 1);
    assert.equal(version.api.urls.length, 0);
  });
});

describe('remote database session', () => {
  it('generates a minimal remote-only config: pinned account, one D1 binding, no R2, vars or secrets', () => {
    assert.deepEqual(operatorWranglerConfig(target), {
      name: 'phoenix-books-operator-proxy',
      account_id: target.accountId,
      compatibility_date: '2026-11-01',
      d1_databases: [{ binding: 'DB', database_name: 'phoenix-books', database_id: target.databaseId, remote: true }],
    });
  });

  it('adds only the pinned bucket, remote, for an R2 target', () => {
    assert.deepEqual(operatorWranglerConfig(r2Target), {
      name: 'phoenix-books-operator-proxy',
      account_id: r2Target.accountId,
      compatibility_date: '2026-11-01',
      d1_databases: [{ binding: 'DB', database_name: 'phoenix-books-r2', database_id: r2Target.databaseId, remote: true }],
      r2_buckets: [{ binding: 'MEDIA', bucket_name: 'phoenix-books-media', remote: true }],
    });
  });

  it('writes the config privately, requests remote bindings without persistence or env files, and always cleans up', async () => {
    const box: { seen?: { dir: string; dirMode: number; fileMode: number; options: GetPlatformProxyOptions } } = {};
    const factory: ProxyFactory = async (options) => {
      const dir = resolve(options.configPath!, '..');
      box.seen = { dir, dirMode: statSync(dir).mode & 0o777, fileMode: statSync(options.configPath!).mode & 0o777, options };
      return remoteDouble(local.db)(options);
    };
    assert.equal(await withRemoteDatabase(target, factory, async () => 'done'), 'done');
    assert.ok(box.seen);
    const s = box.seen;
    assert.equal(s.dirMode, 0o700);
    assert.equal(s.fileMode, 0o600);
    assert.deepEqual({ persist: s.options.persist, remoteBindings: s.options.remoteBindings, envFiles: s.options.envFiles }, { persist: false, remoteBindings: true, envFiles: [] });
    assert.equal(existsSync(s.dir), false);
    assert.equal(outstandingCleanups(), 0);
  });

  it('removes config during active work even if disposal never settles; finalization stays bounded', async () => {
    let dir = '';
    let finishWork!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((r) => { entered = r; });
    let disposals = 0;
    const factory: ProxyFactory = async (options) => {
      dir = resolve(options.configPath!, '..');
      const proxy = await remoteDouble(local.db)(options);
      return { ...proxy, dispose: () => { disposals++; return new Promise(() => undefined); } };
    };
    const work = withRemoteDatabase(target, factory, () => {
      entered();
      return new Promise<void>((r) => { finishWork = r; });
    });
    await started;
    await runCleanups(30);
    assert.equal(existsSync(dir), false, 'removal is independent of disposal');
    assert.equal(outstandingCleanups(), 1, 'registration survives interrupted active work');
    finishWork();
    const start = Date.now();
    await work;
    assert.ok(Date.now() - start < DISPOSE_TIMEOUT_MS + 1500, 'normal finalization is also bounded');
    assert.equal(outstandingCleanups(), 0);
    assert.equal(disposals, 1, 'concurrent cleanup reuses the disposal operation');
  });

  it('keeps cleanup registered if a signal arrives during normal disposal', async () => {
    let dir = '';
    let disposeStarted!: () => void;
    let finishDispose!: () => void;
    const started = new Promise<void>((r) => { disposeStarted = r; });
    const factory: ProxyFactory = async (options) => {
      dir = resolve(options.configPath!, '..');
      const proxy = await remoteDouble(local.db)(options);
      return { ...proxy, dispose: () => { disposeStarted(); return new Promise<void>((r) => { finishDispose = r; }); } };
    };
    const work = withRemoteDatabase(target, factory, async () => undefined);
    await started;
    assert.equal(outstandingCleanups(), 1);
    assert.equal(existsSync(dir), false);
    const signal = runCleanups(30);
    finishDispose();
    await Promise.all([work, signal]);
    assert.equal(outstandingCleanups(), 0);
  });

  it('never falls back to local state: a failed remote session or a Miniflare binding is refused', async () => {
    let dir = '';
    await assert.rejects(
      withRemoteDatabase(target, async (o) => {
        dir = resolve(o.configPath!, '..');
        throw new Error(`Failed to start the remote proxy session token=${FAKE_TOKEN}`);
      }, async () => assert.fail('work must not run')),
      (error: Error) => error instanceof RemoteDatabaseError && /no local fallback/.test(error.message) && !error.message.includes(FAKE_TOKEN),
    );
    assert.equal(existsSync(dir), false);
    // The REAL getPlatformProxy with remote bindings forced off yields a local Miniflare D1: refused.
    await assert.rejects(
      withRemoteDatabase(target, (o) => getPlatformProxy({ ...o, remoteBindings: false }), async () => assert.fail('work must not run')),
      /LOCAL Miniflare/,
    );
    assert.equal(outstandingCleanups(), 0);
  });

  for (const [signal, expected] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    for (const phase of ['work', 'dispose'] as const) {
      it(`${signal} during ${phase} cleans the config even when disposal hangs`, { timeout: 30_000 }, async () => {
        const harness = join(sandbox, `harness-${signal}-${phase}.ts`);
        writeFileSync(harness, [
          `import { installSignalCleanup, withRemoteDatabase, REQUIRED_TABLES, REQUIRED_MIGRATIONS, SHAPE_QUERY, requiredShapeRows } from ${JSON.stringify(join(here, 'remoteD1.ts'))};`,
          'installSignalCleanup(() => undefined);',
          'setInterval(() => undefined, 1000);',
          'let configPath;',
          `const phase = ${JSON.stringify(phase)};`,
          `const db = { prepare: (sql) => ({ all: async () => ({ success: true, meta: { served_by: 'remote-test-double' }, results: sql === 'SELECT 1 AS ok' ? [{ok:1}] : sql === SHAPE_QUERY ? requiredShapeRows() : (sql.includes('d1_migrations') ? REQUIRED_MIGRATIONS : REQUIRED_TABLES).map(name => ({name})) }) }) };`,
          `await withRemoteDatabase(${JSON.stringify(target)}, async (o) => { configPath = o.configPath; return {env: {DB: db}, dispose: () => { if (phase === 'dispose') console.log('ready ' + configPath); return new Promise(() => undefined); }}; }, async () => { if (phase === 'work') { console.log('ready ' + configPath); await new Promise(() => undefined); } });`,
        ].join('\n'));
        const child = spawn(process.execPath, [harness], { stdio: ['ignore', 'pipe', 'pipe'] });
        let configPath = '';
        try {
          configPath = await new Promise<string>((ready, reject) => {
            let out = '';
            child.stdout.on('data', (chunk: Buffer) => {
              out += chunk.toString();
              const match = /ready (\S+)/.exec(out);
              if (match) ready(match[1]!);
            });
            child.once('exit', () => reject(new Error('signal harness exited before ready')));
          });
          const exited = new Promise<number | null>((r) => child.once('exit', r));
          child.kill(signal);
          assert.equal(await exited, expected);
          assert.equal(existsSync(resolve(configPath, '..')), false);
        } finally {
          if (child.exitCode === null) child.kill('SIGKILL');
          if (configPath) rmSync(resolve(configPath, '..'), { recursive: true, force: true });
        }
      });
    }

    it(`${signal} while the remote session is starting removes the private temp config and exits ${expected}`, { timeout: 30_000 }, async () => {
      const harness = join(sandbox, `harness-${signal}.ts`);
      writeFileSync(harness, [
        `import { installSignalCleanup, withRemoteDatabase } from ${JSON.stringify(join(here, 'remoteD1.ts'))};`,
        'installSignalCleanup(() => undefined);',
        'setInterval(() => undefined, 1000); // stands in for the live remote session sockets',
        `await withRemoteDatabase(${JSON.stringify(target)}, (o) => { console.log('ready ' + o.configPath); return new Promise(() => undefined); }, async () => undefined);`,
      ].join('\n'));
      const child = spawn(process.execPath, [harness], { stdio: ['ignore', 'pipe', 'pipe'] });
      const configPath = await new Promise<string>((resolveReady, reject) => {
        let out = '';
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString();
          const m = /ready (\S+)/.exec(out);
          if (m) resolveReady(m[1]!);
        });
        child.once('exit', () => reject(new Error(`harness exited early: ${out}`)));
      });
      assert.equal(statSync(configPath).mode & 0o777, 0o600);
      const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
      child.kill(signal);
      assert.equal(await exited, expected);
      assert.equal(existsSync(resolve(configPath, '..')), false);
    });
  }

  it('refuses extra bindings and an unmigrated database, and never migrates', async () => {
    await assert.rejects(withRemoteDatabase(target, async () => ({ env: { DB: local.db, MEDIA: {} }, dispose: async () => undefined }), async () => undefined), /only DB allowed/);
    await assert.rejects(withRemoteDatabase(r2Target, async () => ({ env: { DB: local.db }, dispose: async () => undefined }), async () => undefined), /only DB and MEDIA allowed/);
    await local.db.exec("CREATE TABLE IF NOT EXISTS migration_backup AS SELECT * FROM d1_migrations; DELETE FROM d1_migrations WHERE name LIKE '0002%'");
    try {
      const result = await run(['member:list', '--target', targetFile()]);
      assert.equal(result.code, 1);
      assert.match(result.output, /migrations not applied: 0002/);
    } finally {
      await local.db.exec("INSERT OR IGNORE INTO d1_migrations SELECT * FROM migration_backup; DROP TABLE migration_backup");
    }
  });
});

describe('commands through the verified operator path (local D1 double)', () => {
  it('rolls back the whole bootstrap batch when a statement fails (transaction through the binding)', async () => {
    await local.db.exec("CREATE TRIGGER fail_bootstrap BEFORE INSERT ON audit_log WHEN NEW.action = 'member.bootstrap_admin' BEGIN SELECT RAISE(ABORT, 'injected'); END");
    try {
      const result = await run(['admin:bootstrap', '--target', targetFile(), '--email', 'first-admin@phoenixbooks.test']);
      assert.equal(result.code, 1);
      assert.equal(await count("SELECT COUNT(*) AS n FROM members WHERE email = 'first-admin@phoenixbooks.test'"), 0);
      assert.equal(await count("SELECT COUNT(*) AS n FROM notification_preferences np JOIN members m ON m.id = np.member_id WHERE m.email = 'first-admin@phoenixbooks.test'"), 0);
    } finally {
      await local.db.exec('DROP TRIGGER fail_bootstrap');
    }
  });

  it('bootstraps the first admin once, showing the verified target first', async () => {
    const first = await run(['admin:bootstrap', '--target', targetFile(), '--email', 'First-Admin@PhoenixBooks.test']);
    assert.equal(first.code, 0, first.output);
    assert.ok(first.output.indexOf('VERIFIED') < first.output.indexOf('First admin created'));
    assert.match(first.output, /WRITES to the remote database of books\.example\.com/);
    assert.equal(first.proxyCalls.length, 1);
    assert.equal(await count("SELECT COUNT(*) AS n FROM members WHERE role = 'admin' AND email = 'first-admin@phoenixbooks.test'"), 1);
    const second = await run(['admin:bootstrap', '--target', targetFile(), '--email', 'second@phoenixbooks.test']);
    assert.equal(second.code, 1);
    assert.match(second.output, /admin already exists/);
  });

  it('shows an invitation token once and only privately', async () => {
    const before = await count('SELECT COUNT(*) AS n FROM invitations');
    const piped = await run(['invite:create', '--target', targetFile(), '--email', 'piped@phoenixbooks.test']);
    assert.equal(piped.code, 1);
    assert.match(piped.output, /refusing to print/);
    assert.equal(await count('SELECT COUNT(*) AS n FROM invitations'), before, 'refused before any write');

    const tokenPath = join(sandbox, 'invite-token.txt');
    const filed = await run(['invite:create', '--target', targetFile(), '--email', 'friend@phoenixbooks.test', '--token-file', tokenPath]);
    assert.equal(filed.code, 0, filed.output);
    const token = readFileSync(tokenPath, 'utf8').trim();
    assert.match(token, /^pbi_[A-Za-z0-9_-]{43}$/);
    assert.equal(statSync(tokenPath).mode & 0o777, 0o600);
    assert.ok(!filed.output.includes(token));
    assert.equal(await count("SELECT COUNT(*) AS n FROM invitations WHERE email = 'friend@phoenixbooks.test'"), 1);
    assert.equal(await count('SELECT COUNT(*) AS n FROM invitations WHERE token_hash = ?', token), 0, 'only the hash is stored');

    const reused = await run(['invite:create', '--target', targetFile(), '--email', 'reuse@phoenixbooks.test', '--token-file', tokenPath]);
    assert.equal(reused.code, 1);
    assert.equal(await count("SELECT COUNT(*) AS n FROM invitations WHERE email = 'reuse@phoenixbooks.test'"), 0);

    const tty = await run(['invite:create', '--target', targetFile(), '--email', 'tty@phoenixbooks.test'], { tty: true });
    assert.equal(tty.code, 0);
    assert.equal((tty.output.match(/pbi_[A-Za-z0-9_-]{43}/g) ?? []).length, 1);

    const list = await run(['invite:list', '--target', targetFile()]);
    assert.match(list.output, /friend@phoenixbooks\.test/);
    assert.ok(!list.output.includes('token_hash'));
  });

  it('revokes, reinstates and changes roles through the audited helpers', async () => {
    const id = (await local.db.prepare("SELECT id FROM members WHERE email = 'first-admin@phoenixbooks.test'").first<{ id: string }>())!.id;
    const auditBefore = await count('SELECT COUNT(*) AS n FROM audit_log WHERE subject = ?', id);
    assert.equal((await run(['member:role', '--target', targetFile(), '--id', id, '--role', 'listener'])).code, 0);
    assert.equal((await run(['member:revoke', '--target', targetFile(), '--id', id])).code, 0);
    assert.equal((await local.db.prepare('SELECT status FROM members WHERE id = ?').bind(id).first<{ status: string }>())!.status, 'revoked');
    assert.equal((await run(['member:reinstate', '--target', targetFile(), '--id', id])).code, 0);
    assert.equal((await run(['member:role', '--target', targetFile(), '--id', id, '--role', 'admin'])).code, 0);
    assert.equal(await count('SELECT COUNT(*) AS n FROM audit_log WHERE subject = ?', id), auditBefore + 4);
  });

  it('attaches origin audio by authenticated HEAD only, then publishes once with an unsent event', async () => {
    const sizes = { 'op-book-a1': 940_099_894, 'op-cover': 52_000 } as Record<string, number>;
    const manifestPath = privateFile(JSON.stringify({
      books: [{
        id: 'op-book', title: 'Operator Book', author: 'Fixture Author',
        coverImage: { id: 'op-cover', contentType: 'image/jpeg', bytes: sizes['op-cover'], sha256: 'b'.repeat(64) },
        assets: [{ id: 'op-book-a1', format: 'm4b', durationSec: 3600, bytes: sizes['op-book-a1'], sha256: 'a'.repeat(64), chapters: [{ id: 'op-c1', title: 'One', startSec: 0, durationSec: 3600 }] }],
      }],
    }));
    const keyFile = privateFile(ORIGIN_KEY);
    const origin: FetchLike = async (url, init) => {
      const id = new URL(url).pathname.split('/').pop()!;
      return new Response(null, { status: 200, headers: { 'content-length': String(sizes[id]), etag: `"${id}"` } });
    };
    const attached = await run(['book:attach-origin', '--target', targetFile(), '--manifest', manifestPath, '--origin-key-file', keyFile, '--origin-access-file', accessFile()], { origin: accessGate(origin) });
    assert.equal(attached.code, 0, attached.output);
    assert.ok(attached.originRequests.length >= 2);
    for (const { url, init } of attached.originRequests) {
      assert.equal(init.method, 'HEAD');
      assert.ok(url.startsWith(`${target.mediaOrigin}/v1/assets/`));
      const headers = init.headers as Record<string, string>;
      assert.equal(headers.authorization, `Bearer ${ORIGIN_KEY}`);
      assert.equal(headers['cf-access-client-id'], ACCESS.clientId);
      assert.equal(headers['cf-access-client-secret'], ACCESS.clientSecret);
      assert.deepEqual(Object.keys(headers).sort(), ['accept', 'authorization', 'cf-access-client-id', 'cf-access-client-secret']);
      assert.equal(init.redirect, 'manual');
    }
    for (const secret of [ORIGIN_KEY, ACCESS.clientId, ACCESS.clientSecret]) assert.ok(!attached.output.includes(secret));
    assert.equal((await local.db.prepare("SELECT status FROM books WHERE id = 'op-book'").first<{ status: string }>())!.status, 'ready');

    const published = await run(['book:publish', '--target', targetFile(), '--id', 'op-book']);
    assert.match(published.output, /queued \(NOT sent/);
    const again = await run(['book:publish', '--target', targetFile(), '--id', 'op-book']);
    assert.match(again.output, /already published/);
    assert.equal(await count("SELECT COUNT(*) AS n FROM notification_events WHERE book_id = 'op-book'"), 1);
    assert.match((await run(['outbox:list', '--target', targetFile()])).output, /op-book/);
    assert.equal((await run(['book:unpublish', '--target', targetFile(), '--id', 'op-book'])).code, 0);
  });

  it('refuses origin ingest when the origin size differs, when the key file is not private, or the origin is unpinned', async () => {
    const manifestPath = privateFile(JSON.stringify({ books: [{ id: 'op-bad', title: 'Bad', author: 'A', assets: [{ id: 'op-bad-a1', format: 'm4b', durationSec: 10, bytes: 100, sha256: 'c'.repeat(64), chapters: [{ id: 'op-bad-c1', title: 'C', startSec: 0, durationSec: 10 }] }] }] }));
    const mismatch = await run(['book:attach-origin', '--target', targetFile(), '--manifest', manifestPath, '--origin-key-file', privateFile(ORIGIN_KEY), '--origin-access-file', accessFile()], {
      origin: accessGate(async () => new Response(null, { status: 200, headers: { 'content-length': '99', etag: '"x"' } })),
    });
    assert.equal(mismatch.code, 1);
    assert.equal((await local.db.prepare("SELECT status FROM books WHERE id = 'op-bad'").first<{ status: string }>())!.status, 'failed');
    const openKey = await run(['book:attach-origin', '--target', targetFile(), '--manifest', manifestPath, '--book', 'op-bad', '--origin-key-file', privateFile(ORIGIN_KEY, 0o644), '--origin-access-file', accessFile()]);
    assert.match(openKey.output, /too open/);
    assert.equal(openKey.originRequests.length, 0);
    assert.equal(openKey.proxyCalls.length, 0, 'credential files are checked before the database opens');
    const unpinned = await run(['book:attach-origin', '--target', targetFile({ ...target, mediaOrigin: null }), '--manifest', manifestPath, '--origin-key-file', privateFile(ORIGIN_KEY), '--origin-access-file', accessFile()]);
    assert.match(unpinned.output, /mediaOrigin is null/);
    assert.equal(unpinned.proxyCalls.length, 0);
    assert.equal(unpinned.api.urls.length, 0);
  });

  const accessManifest = (id: string) => privateFile(JSON.stringify({ books: [{ id, title: 'Access', author: 'A', coverImage: { id: `${id}-cover`, contentType: 'image/png', bytes: 50, sha256: 'e'.repeat(64) }, assets: [{ id: `${id}-a1`, format: 'm4b', durationSec: 10, bytes: 100, sha256: 'd'.repeat(64), chapters: [{ id: `${id}-c1`, title: 'C', startSec: 0, durationSec: 10 }] }] }] }));
  const sized: FetchLike = async (url) => new Response(null, { status: 200, headers: { 'content-length': url.endsWith('-cover') ? '50' : '100', etag: '"sha256-x"' } });

  for (const kind of ['audio', 'cover'] as const) {
    for (const missingInLast of [false, true]) {
      it(`missing ${kind} in the ${missingInLast ? 'last' : 'first'} selected book leaves all books/assets/audit rows untouched`, async () => {
        const id = `op-missing-${kind}-${missingInLast ? 'last' : 'first'}`;
        const first = JSON.parse(readFileSync(accessManifest(`${id}-one`), 'utf8')).books[0];
        const last = JSON.parse(readFileSync(accessManifest(`${id}-two`), 'utf8')).books[0];
        const missing = missingInLast ? last : first;
        const missingId = kind === 'audio' ? missing.assets[0].id : missing.coverImage.id;
        const manifestPath = privateFile(JSON.stringify({ books: [first, last] }));
        const before = await Promise.all(['books', 'book_assets', 'audit_log'].map((table) => count(`SELECT COUNT(*) AS n FROM ${table}`)));
        const result = await run(['book:attach-origin', '--target', targetFile(), '--manifest', manifestPath, '--origin-key-file', privateFile(ORIGIN_KEY), '--origin-access-file', accessFile()], {
          origin: accessGate(async (url, init) => url.endsWith(`/${missingId}`)
            ? new Response(null, { status: 404, headers: { 'content-type': 'application/json' } })
            : sized(url, init)),
        });
        assert.equal(result.code, 1);
        assert.match(result.output, /nothing was written/);
        assert.deepEqual(await Promise.all(['books', 'book_assets', 'audit_log'].map((table) => count(`SELECT COUNT(*) AS n FROM ${table}`))), before);
        if (missingInLast) assert.ok(result.originRequests.some((r) => r.url.endsWith(`/${first.coverImage.id}`)), 'the earlier whole book passed preflight before the last missing asset');
      });
    }
  }

  it('refuses missing, half, malformed, reused or non-private Access files before any API call or database session', async () => {
    const manifestPath = accessManifest('op-access-cfg');
    const leaky = `${ACCESS.clientSecret.slice(0, 30)}\r\nx-injected: 1`;
    const cases: [string, string[], RegExp][] = [
      ['flag absent', [], /--origin-access-file is required/],
      ['group-readable', ['--origin-access-file', accessFile(undefined, 0o640)], /too open/],
      ['symlink', ['--origin-access-file', (() => { const link = join(sandbox, `access-link-${++fileCounter}`); symlinkSync(accessFile(), link); return link; })()], /symlink/],
      ['not JSON', ['--origin-access-file', accessFile(`clientSecret=${ACCESS.clientSecret}`)], /not valid JSON/],
      ['half pair', ['--origin-access-file', accessFile({ schema: ORIGIN_ACCESS_SCHEMA, clientId: ACCESS.clientId })], /exactly schema/],
      ['extra field', ['--origin-access-file', accessFile({ schema: ORIGIN_ACCESS_SCHEMA, ...ACCESS, origin: 'https://evil.test' })], /exactly schema/],
      ['wrong schema', ['--origin-access-file', accessFile({ schema: 'v0', ...ACCESS })], /exactly schema/],
      ['empty secret', ['--origin-access-file', accessFile({ schema: ORIGIN_ACCESS_SCHEMA, clientId: ACCESS.clientId, clientSecret: '' })], /must both be set/],
      ['CRLF secret', ['--origin-access-file', accessFile({ schema: ORIGIN_ACCESS_SCHEMA, clientId: ACCESS.clientId, clientSecret: leaky })], /client secret must be/],
      ['CRLF id', ['--origin-access-file', accessFile({ schema: ORIGIN_ACCESS_SCHEMA, clientId: `${ACCESS.clientId}\r\nx: 1`, clientSecret: ACCESS.clientSecret })], /client id must/],
      ['secret reused as origin key', ['--origin-access-file', accessFile({ schema: ORIGIN_ACCESS_SCHEMA, clientId: ACCESS.clientId, clientSecret: 'a1b2c3d4e5f60718'.repeat(4) })], /must differ/],
    ];
    for (const [label, extra, expected] of cases) {
      const keyFile = label === 'secret reused as origin key' ? privateFile('a1b2c3d4e5f60718'.repeat(4)) : privateFile(ORIGIN_KEY);
      const result = await run(['book:attach-origin', '--target', targetFile(), '--manifest', manifestPath, '--origin-key-file', keyFile, ...extra], { origin: accessGate(sized) });
      assert.equal(result.code, 1, label);
      assert.match(result.output, expected, label);
      assert.match(result.output, /Nothing was changed/, label);
      assert.equal(result.api.urls.length, 0, `${label}: no Cloudflare API call`);
      assert.equal(result.proxyCalls.length, 0, `${label}: no database session`);
      assert.equal(result.originRequests.length, 0, `${label}: no origin request`);
      for (const secret of [ACCESS.clientSecret, ACCESS.clientSecret.slice(6, 30), ACCESS.clientId]) assert.ok(!result.output.includes(secret), `${label}: secret echoed`);
    }
    assert.equal(await count("SELECT COUNT(*) AS n FROM books WHERE id = 'op-access-cfg'"), 0);
  });

  it('writes nothing when the Access edge denies or redirects, or the origin rejects the key', async () => {
    const manifestPath = accessManifest('op-access-denied');
    const auditBefore = await count('SELECT COUNT(*) AS n FROM audit_log');
    const wrongPair = syntheticAccess();
    const denials: [string, string, FetchLike, RegExp][] = [
      ['wrong pair (non-strict org redirects to login)', accessFile({ schema: ORIGIN_ACCESS_SCHEMA, ...wrongPair }), accessGate(sized), /origin_redirect_refused|origin_unexpected_html/],
      ['strict org 403', accessFile(), async () => new Response('Forbidden', { status: 403 }), /origin_auth_failed/],
      ['Access login page as 200 HTML', accessFile(), async () => new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html', 'content-length': '18', etag: '"x"' } }), /origin_unexpected_html/],
      ['plain redirect', accessFile(), async () => new Response(null, { status: 307, headers: { location: 'https://elsewhere.test/' } }), /origin_redirect_refused/],
      ['origin key rejected behind Access', accessFile(), accessGate(async () => new Response('{"error":"unauthorized"}', { status: 401 })), /origin_auth_failed/],
    ];
    for (const [label, file, origin, expected] of denials) {
      const result = await run(['book:attach-origin', '--target', targetFile(), '--manifest', manifestPath, '--origin-key-file', privateFile(ORIGIN_KEY), '--origin-access-file', file], { origin });
      assert.equal(result.code, 1, label);
      assert.match(result.output, expected, label);
      assert.match(result.output, /nothing was written/, label);
      assert.equal(result.originRequests.length, 1, `${label}: stops at the first refused HEAD, no redirect followed`);
      assert.equal(result.originRequests[0]!.init.method, 'HEAD');
      for (const secret of [ORIGIN_KEY, ACCESS.clientSecret, ACCESS.clientId, wrongPair.clientSecret]) assert.ok(!result.output.includes(secret), `${label}: secret echoed`);
    }
    assert.equal(await count("SELECT COUNT(*) AS n FROM books WHERE id = 'op-access-denied'"), 0);
    assert.equal(await count("SELECT COUNT(*) AS n FROM book_assets WHERE book_id = 'op-access-denied'"), 0);
    assert.equal(await count('SELECT COUNT(*) AS n FROM audit_log'), auditBefore);

    const accepted = await run(['book:attach-origin', '--target', targetFile(), '--manifest', manifestPath, '--origin-key-file', privateFile(ORIGIN_KEY), '--origin-access-file', accessFile()], { origin: accessGate(sized) });
    assert.equal(accepted.code, 0, accepted.output);
    assert.equal((await local.db.prepare("SELECT status FROM books WHERE id = 'op-access-denied'").first<{ status: string }>())!.status, 'ready');
  });

  it('never prints the Wrangler credential or the origin key', async () => {
    const all = await run(['member:list', '--target', targetFile()]);
    assert.equal(all.code, 0);
    assert.ok(!all.output.includes(FAKE_TOKEN));
    assert.ok(!all.output.includes(ORIGIN_KEY));
    assert.ok(!all.output.includes(ACCESS.clientSecret));
  });
});

describe('R2 target: R2 upload through the verified operator path (local D1 + R2 doubles)', () => {
  let r2: { bucket: R2Bucket; dispose: () => Promise<void> };
  const r2File = () => targetFile(r2Target);
  const root = join(sandbox, 'r2-build');
  const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

  before(async () => {
    const dir = mkdtempSync(join(sandbox, 'r2-'));
    const configPath = join(dir, 'wrangler.json');
    writeFileSync(configPath, JSON.stringify({ name: 'operator-r2-test', compatibility_date: '2026-11-01', r2_buckets: [{ binding: 'MEDIA', bucket_name: 'phoenix-books-media' }] }));
    const proxy = await getPlatformProxy<{ MEDIA: R2Bucket }>({ configPath, persist: { path: join(dir, 'state') }, remoteBindings: false, envFiles: [] });
    r2 = { bucket: proxy.env.MEDIA, dispose: proxy.dispose };
  });
  after(async () => {
    await r2.dispose();
  });

  function r2Book(id: string, opts: { tamper?: boolean } = {}) {
    mkdirSync(join(root, 'media', id), { recursive: true });
    const audio = randomBytes(64 * 1024);
    const cover = randomBytes(2048);
    writeFileSync(join(root, 'media', id, `${id}-part-01.mp3`), audio);
    writeFileSync(join(root, 'media', id, 'cover.jpg'), cover);
    const manifest = {
      books: [{
        id, title: 'Sample Book', author: 'Public Domain Author', narrator: 'Volunteer narrator',
        coverImage: { id: `${id}-cover`, contentType: 'image/jpeg', bytes: cover.byteLength, sha256: sha(cover), file: `media/${id}/cover.jpg` },
        assets: [{ id: `${id}-a1`, format: 'mp3', durationSec: 60, bytes: audio.byteLength, sha256: opts.tamper ? 'd'.repeat(64) : sha(audio), file: `media/${id}/${id}-part-01.mp3`, chapters: [{ id: `${id}-c1`, title: 'One', startSec: 0, durationSec: 60 }] }],
      }],
    };
    const manifestPath = join(root, `${id}.manifest.json`);
    writeFileSync(manifestPath, JSON.stringify(manifest));
    return { manifestPath, audio, cover };
  }

  it('verifies the bucket, uploads with the reviewed helper, marks ready and publishes in the R2 target database', async () => {
    const { manifestPath, audio } = r2Book('r2-book');
    const uploaded = await run(['book:upload-r2', '--target', r2File(), '--manifest', manifestPath], { apiTarget: r2Target, media: r2.bucket });
    assert.equal(uploaded.code, 0, uploaded.output);
    assert.match(uploaded.output, /Target \(VERIFIED/);
    assert.match(uploaded.output, /WRITES to the remote database of listen\.example\.com/);
    assert.ok(uploaded.api.urls.some((u) => u.endsWith('/r2/buckets/phoenix-books-media')));
    const object = await r2.bucket.get('books/r2-book/r2-book-a1.mp3');
    assert.ok(object);
    assert.equal(sha(new Uint8Array(await object.arrayBuffer())), sha(audio));
    assert.ok(await r2.bucket.head('books/r2-book/r2-book-cover.jpg'));
    assert.equal((await local.db.prepare("SELECT status FROM books WHERE id = 'r2-book'").first<{ status: string }>())!.status, 'ready');
    const published = await run(['book:publish', '--target', r2File(), '--id', 'r2-book'], { apiTarget: r2Target, media: r2.bucket });
    assert.equal(published.code, 0, published.output);
    assert.equal((await local.db.prepare("SELECT status FROM books WHERE id = 'r2-book'").first<{ status: string }>())!.status, 'published');
  });

  it('checks every file against the manifest before any API call, session or write', async () => {
    const tampered = r2Book('r2-tampered', { tamper: true });
    const outside = r2Book('r2-outside');
    const outsideManifest = JSON.parse(readFileSync(outside.manifestPath, 'utf8'));
    outsideManifest.books[0].assets[0].file = '../escape.mp3';
    writeFileSync(join(sandbox, 'escape.mp3'), outside.audio);
    writeFileSync(outside.manifestPath, JSON.stringify(outsideManifest));
    const linked = r2Book('r2-linked');
    const linkedPath = join(root, 'media', 'r2-linked', 'r2-linked-part-01.mp3');
    rmSync(linkedPath);
    symlinkSync(join(sandbox, 'escape.mp3'), linkedPath);
    for (const [manifestPath, message] of [[tampered.manifestPath, /does not match the manifest sha256/], [outside.manifestPath, /outside --root/], [linked.manifestPath, /not a regular file/]] as const) {
      const result = await run(['book:upload-r2', '--target', r2File(), '--manifest', manifestPath], { apiTarget: r2Target, media: r2.bucket });
      assert.equal(result.code, 1);
      assert.match(result.output, message);
      assert.equal(result.api.urls.length, 0);
      assert.equal(result.proxyCalls.length, 0);
    }
    assert.equal(await count("SELECT COUNT(*) AS n FROM books WHERE id IN ('r2-tampered', 'r2-outside', 'r2-linked')"), 0);
    assert.equal(MAX_R2_UPLOAD_BYTES, 95 * 1024 * 1024);
  });

  it('refuses a file reached through a symlinked parent directory that leaves --root', async () => {
    const outside = mkdtempSync(join(sandbox, 'outside-'));
    const audio = randomBytes(4096);
    writeFileSync(join(outside, 'audio.mp3'), audio);
    const linkedRoot = mkdtempSync(join(sandbox, 'linked-root-'));
    symlinkSync(outside, join(linkedRoot, 'media'));
    const manifestPath = join(linkedRoot, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify({ books: [{ id: 'r2-parent-link', title: 'T', author: 'A', assets: [{ id: 'r2-parent-link-a1', format: 'mp3', durationSec: 10, bytes: audio.byteLength, sha256: sha(audio), file: 'media/audio.mp3', chapters: [{ id: 'r2-parent-link-c1', title: 'C', startSec: 0, durationSec: 10 }] }] }] }));
    const result = await run(['book:upload-r2', '--target', r2File(), '--manifest', manifestPath, '--root', linkedRoot], { apiTarget: r2Target, media: r2.bucket });
    assert.equal(result.code, 1);
    assert.match(result.output, /outside --root/);
    assert.equal(result.api.urls.length, 0);
    assert.equal(result.proxyCalls.length, 0);
    assert.equal(await count("SELECT COUNT(*) AS n FROM books WHERE id = 'r2-parent-link'"), 0);
  });

  it('fails before opening any session when the bucket is missing or misnamed', async () => {
    const { manifestPath } = r2Book('r2-nobucket');
    for (const api of [{ status: { bucket: 404 } }, { bucket: { name: 'some-other-bucket' } }] as ApiState[]) {
      const result = await run(['book:upload-r2', '--target', r2File(), '--manifest', manifestPath], { api, apiTarget: r2Target, media: r2.bucket });
      assert.equal(result.code, 1);
      assert.equal(result.proxyCalls.length, 0);
      assert.match(result.output, /Nothing was changed/);
    }
  });
});
