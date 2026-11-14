/**
 * Local smoke test against a running `npm run dev` (wrangler dev --local on
 * 127.0.0.1:8787). Reads the sign-in code from the local sink in the shared
 * .wrangler/state. Prints check names and statuses only — never codes or tokens.
 *
 *   npm run smoke -- --email operator@phoenixbooks.local.test [--url http://127.0.0.1:8787]
 */
import { openLocal } from './local-platform.ts';

const args = process.argv.slice(2);
const opt = (name: string, fallback?: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const base = opt('url', 'http://127.0.0.1:8787')!;
const email = opt('email');
if (!email) throw new Error('--email of an active local member is required (e.g. the bootstrapped admin)');
const url = new URL(base);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('smoke only targets a loopback wrangler dev server');

const results: { check: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail: string | number) {
  results.push({ check: name, ok, detail: String(detail) });
}
const json = { 'content-type': 'application/json' };

const health = await fetch(`${base}/v1/health`);
check('health 200', health.status === 200, health.status);
const unauth = await fetch(`${base}/v1/books`);
check('unauthenticated catalogue 401', unauth.status === 401, unauth.status);

const big = await fetch(`${base}/v1/auth/email/start`, { method: 'POST', headers: json, body: JSON.stringify({ email, pad: 'é'.repeat(9000) }) });
check('oversized UTF-8 body 413', big.status === 413, big.status);

const start = await fetch(`${base}/v1/auth/email/start`, { method: 'POST', headers: json, body: JSON.stringify({ email }) });
check('sign-in start 202', start.status === 202, start.status);

const { env, dispose } = await openLocal();
const row = await env.DB.prepare('SELECT code FROM dev_email_sink WHERE to_email = ? ORDER BY created_at DESC LIMIT 1').bind(email.trim().toLowerCase()).first<{ code: string }>();
await dispose();
check('code captured by local sink', !!row, row ? 'yes' : 'no (cooldown? wait 30s)');
if (!row) finish();

const wrong = await fetch(`${base}/v1/auth/email/verify`, { method: 'POST', headers: json, body: JSON.stringify({ email, code: row!.code === '000000' ? '111111' : '000000' }) });
check('wrong code 401', wrong.status === 401, wrong.status);
const verify = await fetch(`${base}/v1/auth/email/verify`, { method: 'POST', headers: json, body: JSON.stringify({ email, code: row!.code }) });
check('verify 200', verify.status === 200, verify.status);
const replay = await fetch(`${base}/v1/auth/email/verify`, { method: 'POST', headers: json, body: JSON.stringify({ email, code: row!.code }) });
check('code replay 401', replay.status === 401, replay.status);
const { sessionToken } = (await verify.json()) as { sessionToken: string };
const auth = { authorization: `Bearer ${sessionToken}` };

const books = (await (await fetch(`${base}/v1/books`, { headers: auth })).json()) as { items: { id: string }[] };
check('catalogue lists published books', Array.isArray(books.items), `${books.items.length} published`);
const first = books.items[0];
if (first) {
  const grants = (await (await fetch(`${base}/v1/books/${first.id}/download-grants`, { method: 'POST', headers: { ...auth, ...json }, body: '{}' })).json()) as {
    manifest: { totalBytes: number; assets: { assetId: string; byteLength: number; sha256: string }[] };
    grants: { assetId: string; download: { uri: string; headers: Record<string, string> }; byteLength: number; sha256: string }[];
  };
  const grant = grants.grants[0]!;
  const uri = grant.download.uri;
  check('grant URI has no credential or storage key', !uri.includes('pbm_') && !uri.includes('books/') && !JSON.stringify(grants).includes('"url"'), 'ok');
  const noHeader = await fetch(uri);
  check('media without Authorization 403', noHeader.status === 403, noHeader.status);
  const mediaFetch = (init: RequestInit & { headers?: Record<string, string> } = {}) => fetch(uri, { ...init, headers: { ...grant.download.headers, ...(init.headers ?? {}) } });
  const head = await mediaFetch({ method: 'HEAD' });
  check('media HEAD 200', head.status === 200 && head.headers.get('accept-ranges') === 'bytes', `${head.status} len=${head.headers.get('content-length')}`);
  const range = await mediaFetch({ headers: { range: 'bytes=0-1023' } });
  check('media range 206', range.status === 206 && (await range.arrayBuffer()).byteLength === 1024, `${range.status} ${range.headers.get('content-range')}`);
  const bad = await mediaFetch({ headers: { range: `bytes=${grant.byteLength}-` } });
  check('media unsatisfiable 416', bad.status === 416, `${bad.status} ${bad.headers.get('content-range')}`);
  // Download-only: fetch the rest of the file after the first 1024 bytes (resume) and verify it.
  const firstPart = new Uint8Array(await (await mediaFetch({ headers: { range: 'bytes=0-1023' } })).arrayBuffer());
  const restPart = new Uint8Array(await (await mediaFetch({ headers: { range: 'bytes=1024-' } })).arrayBuffer());
  const file = new Uint8Array(firstPart.length + restPart.length);
  file.set(firstPart);
  file.set(restPart, firstPart.length);
  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', file))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const entry = grants.manifest.assets.find((a) => a.assetId === grant.assetId)!;
  check('resumed download matches manifest size+sha256', file.length === entry.byteLength && digest === entry.sha256, `${file.length} bytes`);
  const detail = (await (await fetch(`${base}/v1/books/${first.id}`, { headers: auth })).json()) as { book: { assets: { chapters: { id: string }[] }[] } };
  const progressBody = { positionSec: 5, chapterId: detail.book.assets[0]!.chapters[0]!.id, rate: 1, finished: false, deviceId: `smoke-${Date.now()}`, deviceSeq: 1, recordedAt: new Date().toISOString(), baseVersion: null };
  const p = await fetch(`${base}/v1/progress/${first.id}`, { method: 'PUT', headers: { ...auth, ...json }, body: JSON.stringify(progressBody) });
  const pBody = (await p.json()) as { status: string };
  check('progress write accepted or conflict', p.status === 200 || p.status === 409, `${p.status} ${pBody.status}`);
} else {
  check('media checks', true, 'skipped: no published book (run npm run ops -- book:publish --id ...)');
}

const signOut = await fetch(`${base}/v1/auth/sign-out`, { method: 'POST', headers: auth });
check('sign-out 200', signOut.status === 200, signOut.status);
const after = await fetch(`${base}/v1/me`, { headers: auth });
check('session revoked 401', after.status === 401, after.status);
finish();

function finish(): never {
  console.table(results);
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `${failed} check(s) failed` : 'all smoke checks passed');
  process.exit(failed ? 1 : 0);
}
