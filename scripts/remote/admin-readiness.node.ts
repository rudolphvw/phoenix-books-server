/**
 * Admin console readiness of the remote operator and the template Worker configuration.
 * The operator never migrates; it refuses a database that lacks a required migration or table,
 * so these lists must name every migration (including 0006/0007) and the console's tables.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy, unstable_readConfig, unstable_splitSqlQuery } from 'wrangler';
import { REQUIRED_MIGRATIONS, REQUIRED_TABLES, withRemoteDatabase, type ProxyFactory } from './remoteD1.ts';
import type { OperatorTarget } from './target.ts';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../../migrations');
const LOCAL_ONLY_TABLES = new Set(['dev_email_sink', 'dev_email_outbox']);

describe('operator readiness for the admin console migrations', () => {
  it('requires every migration file, in order, including 0006 and 0007', () => {
    const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
    assert.deepEqual([...REQUIRED_MIGRATIONS], files);
    assert.ok(files.includes('0006_book_requests.sql'));
    assert.ok(files.includes('0007_admin_console.sql'));
  });

  it('requires every non-local table that 0006 and 0007 create', () => {
    for (const name of ['0006_book_requests.sql', '0007_admin_console.sql']) {
      const sql = readFileSync(join(migrationsDir, name), 'utf8');
      const tables = [...sql.matchAll(/CREATE TABLE (\w+)/g)].map((m) => m[1]!);
      assert.ok(tables.length > 0);
      for (const table of tables) {
        if (LOCAL_ONLY_TABLES.has(table)) continue;
        assert.ok((REQUIRED_TABLES as readonly string[]).includes(table), `${table} from ${name} must be in REQUIRED_TABLES`);
      }
    }
  });

  it('0006 and 0007 are additive: they never drop, delete or rewrite existing data', () => {
    for (const name of ['0006_book_requests.sql', '0007_admin_console.sql']) {
      // The only UPDATE allowed is inside 0007's console-session trigger body (it runs on later
      // member changes, never when the migration is applied).
      const sql = readFileSync(join(migrationsDir, name), 'utf8')
        .replace(/--.*$/gm, '')
        .replace(/CREATE TRIGGER admin_sessions_end_on_role_or_status_change\s+AFTER UPDATE OF role, status ON members[\s\S]*?\bEND;/, '');
      assert.doesNotMatch(sql, /\b(DROP|DELETE|UPDATE)\b/i, name);
      assert.doesNotMatch(sql, /ALTER TABLE \w+ (?!ADD COLUMN)/i, name);
    }
  });

});

describe('admin console configuration', () => {
  it('production either has no console or exactly the three settings on its own hostname', () => {
    const config = unstable_readConfig({ config: resolve(here, '../../wrangler.jsonc'), env: 'production' });
    const vars = (config.vars ?? {}) as Record<string, unknown>;
    const admin = Object.fromEntries(Object.entries(vars).filter(([key]) => key.startsWith('ADMIN_')));
    const routes = ((config.routes ?? []) as { pattern?: string; custom_domain?: boolean }[]).map((r) => r.pattern);
    if (Object.keys(admin).length === 0) {
      assert.equal(routes.length, 1, 'without a console the only route is the member API host');
      return;
    }
    // ADMIN_ACCESS must never be set here (its only other value, "none", disables the Access factor).
    assert.deepEqual(Object.keys(admin).sort(), ['ADMIN_ACCESS_AUD', 'ADMIN_ACCESS_TEAM_DOMAIN', 'ADMIN_ORIGIN']);
    assert.match(String(admin.ADMIN_ACCESS_TEAM_DOMAIN), /^[a-z0-9-]+\.cloudflareaccess\.com$/);
    assert.match(String(admin.ADMIN_ACCESS_AUD), /^[0-9a-f]{64}$/);
    assert.notEqual(admin.ADMIN_ORIGIN, vars.PUBLIC_ORIGIN);
    assert.deepEqual(routes.sort(), [new URL(String(admin.ADMIN_ORIGIN)).host, new URL(String(vars.PUBLIC_ORIGIN)).host].sort());
  });

  it('the local configuration has no admin settings, and no environment has an alternate entry point', () => {
    const local = unstable_readConfig({ config: resolve(here, '../../wrangler.jsonc') });
    for (const key of Object.keys((local.vars ?? {}) as Record<string, unknown>)) assert.ok(!key.startsWith('ADMIN_'), `${key} must not be set at the top level`);
    assert.doesNotMatch(JSON.stringify(local.routes ?? []), /admin/);
    for (const env of ['production', undefined]) {
      const config = unstable_readConfig({ config: resolve(here, '../../wrangler.jsonc'), ...(env ? { env } : {}) });
      // No alternate public entry point to the same Worker: the console's host separation
      // assumes the only routes are the configured custom domains.
      assert.equal(config.workers_dev, false, `${env ?? 'top level'}: workers_dev must stay false`);
      assert.equal(config.preview_urls, false, `${env ?? 'top level'}: preview_urls must stay false`);
    }
  });
});

describe('operator preflight tells versions of 0007 apart (same file name, different shape)', () => {
  const target = { accountId: '1234567890abcdef1234567890abcdef', databaseName: 'phoenix-books', databaseId: '11111111-2222-4333-8444-555555555555', bucketName: null } as unknown as OperatorTarget;

  /** A real local D1 with 0001-0006 and the given 0007 text, recorded under the real file name. */
  async function databaseWith(version0007: string) {
    const dir = mkdtempSync(join(tmpdir(), 'pb-readiness-'));
    const configPath = join(dir, 'wrangler.json');
    writeFileSync(configPath, JSON.stringify({ name: 'readiness-test', compatibility_date: '2026-11-01', d1_databases: [{ binding: 'DB', database_name: 'phoenix-books', database_id: target.databaseId }] }));
    const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath, persist: { path: join(dir, 'state') }, remoteBindings: false, envFiles: [] });
    const db = proxy.env.DB;
    await db.exec('CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT)');
    for (const name of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
      const text = name === '0007_admin_console.sql' ? version0007 : readFileSync(join(migrationsDir, name), 'utf8');
      const statements = unstable_splitSqlQuery(text).filter((x) => x.trim());
      await db.batch([...statements.map((x) => db.prepare(x)), db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').bind(name)]);
    }
    // Answer the identity probe like a remote server; everything else is the real local binding.
    const wrapped = new Proxy(db, {
      get(obj, prop, receiver) {
        if (prop === 'prepare') return (sql: string) => (sql === 'SELECT 1 AS ok' ? { all: async () => ({ results: [{ ok: 1 }], success: true, meta: { served_by: 'readiness-test-double' } }) } : obj.prepare(sql));
        const value = Reflect.get(obj, prop, receiver) as unknown;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(obj) : value;
      },
    });
    const factory: ProxyFactory = async () => ({ env: { DB: wrapped }, dispose: async () => undefined });
    return { factory, close: async () => { await proxy.dispose(); rmSync(dir, { recursive: true, force: true }); } };
  }

  const versions: [string, string][] = [['the first 0007 (no session trigger)', '0007_admin_console.first-version.sql'], ['the second 0007 (stored payloads)', '0007_admin_console.second-version.sql']];
  for (const [label, file] of versions) {
    it(`refuses a database that carries ${label}`, async () => {
      const old = readFileSync(join(here, 'fixtures', file), 'utf8');
      const { factory, close } = await databaseWith(old);
      try {
        await assert.rejects(withRemoteDatabase(target, factory, async () => 'worked'), /schema does not match the final 0007/);
      } finally {
        await close();
      }
    });
  }

  it('accepts a database with the final 0007', async () => {
    const { factory, close } = await databaseWith(readFileSync(join(migrationsDir, '0007_admin_console.sql'), 'utf8'));
    try {
      assert.equal(await withRemoteDatabase(target, factory, async () => 'worked'), 'worked');
    } finally {
      await close();
    }
  });
});
