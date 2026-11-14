/**
 * Read-only Cloudflare API identity checks for the remote operator.
 *
 * Credentials: the operator reuses Wrangler's CURRENT login on this machine
 * (`wrangler auth token --json`, captured from a child process into memory).
 * The token is never printed, logged, written to disk, put in a URL or passed
 * as a command-line argument. Only Bearer credentials (OAuth or API token) are
 * accepted; a global API key is refused.
 *
 * Requests: GET only, to the fixed host api.cloudflare.com, redirects refused,
 * bounded time and response size. Errors carry only status-derived codes,
 * never response bodies.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostnameInZone, usesR2, type OperatorTarget } from './target.ts';

export const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4';
const API_TIMEOUT_MS = 15_000;
const MAX_API_RESPONSE_BYTES = 256 * 1024;

export type Credential = { readonly kind: 'bearer'; readonly token: string };
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export class IdentityError extends Error {}

const serviceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** The exact Wrangler release whose remote-binding and D1 semantics were reviewed. */
export const PINNED_WRANGLER_VERSION = '4.157.0';

export function installedWranglerVersion(): string {
  const require = createRequire(resolve(serviceRoot, 'package.json'));
  return (require('wrangler/package.json') as { version: string }).version;
}

/** Captures `wrangler auth token --json` into memory. Output is never echoed. */
export async function readWranglerCredential(): Promise<Credential> {
  const require = createRequire(resolve(serviceRoot, 'package.json'));
  const bin = resolve(dirname(require.resolve('wrangler/package.json')), 'bin/wrangler.js');
  const child = spawn(process.execPath, [bin, 'auth', 'token', '--json'], {
    cwd: serviceRoot,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1' },
  });
  let out = '';
  let tooLarge = false;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (out.length + chunk.length > 64 * 1024) tooLarge = true;
    else out += chunk;
  });
  const code = await new Promise<number | null>((resolveExit) => child.once('close', resolveExit));
  if (code !== 0 || tooLarge) throw new IdentityError('wrangler is not logged in (run `npx wrangler login` with the account that owns the server)');
  return parseCredential(out);
}

export function parseCredential(output: string): Credential {
  let parsed: { type?: unknown; token?: unknown } | null = null;
  try {
    // Wrangler 4.157.0 suppresses banners for --json and pretty-prints the object.
    // Parse the complete document; never include rejected credential output in errors.
    parsed = JSON.parse(output.trim()) as { type?: unknown; token?: unknown } | null;
  } catch {
    parsed = null;
  }
  if (!parsed) throw new IdentityError('could not read the Wrangler credential');
  if (parsed.type === 'api_key') throw new IdentityError('a global API key is refused; use `wrangler login` or a scoped CLOUDFLARE_API_TOKEN');
  if ((parsed.type !== 'oauth' && parsed.type !== 'api_token') || typeof parsed.token !== 'string' || !/^[\x21-\x7e]{20,2048}$/.test(parsed.token)) {
    throw new IdentityError('unexpected Wrangler credential shape');
  }
  return { kind: 'bearer', token: parsed.token };
}

const PATHS = [/^\/accounts\/[0-9a-f]{32}$/, /^\/zones$/, /^\/accounts\/[0-9a-f]{32}\/d1\/database\/[0-9a-f-]{36}$/, /^\/accounts\/[0-9a-f]{32}\/r2\/buckets\/[a-z0-9-]{3,63}$/];

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_API_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new IdentityError('cloudflare_api_response_too_large');
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new IdentityError('cloudflare_api_invalid_json');
  }
}

export function cloudflareApi(credential: Credential, fetchImpl: FetchLike = (input, init) => fetch(input, init)) {
  return {
    async get(path: string, query: Record<string, string> = {}): Promise<unknown> {
      if (!PATHS.some((re) => re.test(path))) throw new IdentityError('refusing an unexpected API path');
      const url = new URL(`${CLOUDFLARE_API}${path}`);
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
      try {
        let response: Response;
        try {
          response = await fetchImpl(url.href, {
            method: 'GET',
            headers: { authorization: `Bearer ${credential.token}`, accept: 'application/json' },
            redirect: 'manual',
            signal: controller.signal,
          });
        } catch {
          throw new IdentityError(controller.signal.aborted ? 'cloudflare_api_timeout' : 'cloudflare_api_unreachable');
        }
        if (response.status !== 200) {
          await response.body?.cancel().catch(() => undefined);
          throw new IdentityError(`cloudflare_api_status_${response.status} for ${path.replace(/[0-9a-f-]{32,36}/g, ':id').replace(/\/r2\/buckets\/.*/, '/r2/buckets/:name')}`);
        }
        const body = (await boundedJson(response)) as { success?: unknown; result?: unknown } | null;
        if (!body || body.success !== true) throw new IdentityError('cloudflare_api_unsuccessful');
        return body.result;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export type VerifiedIdentity = { accountName: string; zoneStatus: string; databaseCreatedAt: string | null; bucketCreatedAt?: string | null };

/**
 * Proves, with the current credential, that the pinned account exists under
 * that name, that it owns the pinned active zone, and that the pinned D1
 * database id belongs to that account with the expected name. Any mismatch
 * throws before a database binding is ever opened. For an R2 target, the pinned R2 bucket must
 * also exist in that account.
 */
export async function verifyTarget(api: ReturnType<typeof cloudflareApi>, target: OperatorTarget): Promise<VerifiedIdentity> {
  const account = (await api.get(`/accounts/${target.accountId}`)) as { id?: unknown; name?: unknown } | null;
  if (!account || account.id !== target.accountId) throw new IdentityError('account id mismatch: the current Wrangler login cannot see the pinned account');
  if (account.name !== target.accountName) throw new IdentityError('account name mismatch: refusing a different account');

  const zones = (await api.get('/zones', { name: target.zoneName, 'account.id': target.accountId, per_page: '5' })) as
    | { id?: unknown; name?: unknown; status?: unknown; account?: { id?: unknown } }[]
    | null;
  if (!Array.isArray(zones) || zones.length !== 1) throw new IdentityError(`zone ${target.zoneName} is not in the pinned account`);
  const zone = zones[0]!;
  if (zone.id !== target.zoneId || zone.name !== target.zoneName || zone.account?.id !== target.accountId) throw new IdentityError('zone id/name/account mismatch');
  if (zone.status !== 'active') throw new IdentityError(`zone ${target.zoneName} is not active`);
  if (typeof zone.name !== 'string' || !hostnameInZone(target.hostname, zone.name)) throw new IdentityError('hostname is outside the verified zone');

  const database = (await api.get(`/accounts/${target.accountId}/d1/database/${target.databaseId}`)) as { uuid?: unknown; name?: unknown; created_at?: unknown } | null;
  if (!database || database.uuid !== target.databaseId || database.name !== target.databaseName) throw new IdentityError('D1 database id/name mismatch in the pinned account');
  const identity: VerifiedIdentity = { accountName: account.name, zoneStatus: zone.status, databaseCreatedAt: typeof database.created_at === 'string' ? database.created_at : null };
  if (usesR2(target)) {
    const bucket = (await api.get(`/accounts/${target.accountId}/r2/buckets/${target.bucketName}`)) as { name?: unknown; creation_date?: unknown } | null;
    if (!bucket || bucket.name !== target.bucketName) throw new IdentityError('R2 bucket name mismatch in the pinned account');
    identity.bucketCreatedAt = typeof bucket.creation_date === 'string' ? bucket.creation_date : null;
  }
  return identity;
}
