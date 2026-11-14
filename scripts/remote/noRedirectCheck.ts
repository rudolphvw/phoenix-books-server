/**
 * Read-only check, meant to run daily, that a server's media route never redirects. iOS background
 * downloads follow redirects without asking the app and may carry
 * the download grant to the redirect target, so the iOS background-download path relies on this
 * route never answering 3xx. The Worker code is covered by tests; this check catches what tests
 * cannot see: a Cloudflare zone rule (Redirect Rule, Page Rule, Access, a custom-domain change).
 *
 * It sends only unauthenticated requests or requests with a random, never-issued grant-shaped
 * value, so it reads nothing, changes nothing and needs no credential.
 *
 * Run: node scripts/remote/noRedirectCheck.ts --origin https://books.example.com [--alert <command>]
 * Exit 0: no redirect. Exit 1: a redirect (or a Location header) was seen. Exit 2: the check could not run.
 */
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';

export type Probe = { method: 'GET' | 'HEAD'; path: string; headers: Record<string, string>; label: string };
export type ProbeResult = { label: string; status: number | null; location: boolean; error?: string };
export type CheckOutcome = { kind: 'ok' | 'redirect' | 'unreachable'; results: ProbeResult[] };

function randomGrant(): string {
  return `pbm_${randomBytes(32).toString('base64url')}`; // 43 characters, the issued shape; never issued
}

/** The request variants: the media route's own path and the ways a zone rule might match it. */
export function probes(grant = randomGrant()): Probe[] {
  const asset = `ast_check${randomBytes(6).toString('hex')}`;
  const paths: [string, string][] = [
    [`/v1/media/asset/${asset}`, 'media'],
    [`/v1/media/asset/${asset}/`, 'trailing slash'],
    [`/V1/MEDIA/ASSET/${asset}`, 'upper case'],
    [`//v1/media/asset/${asset}`, 'double slash'],
    [`/v1/media/asset/${asset}?check=1`, 'query'],
    [`/v1/media/asset/${asset}%2Fx`, 'encoded slash'],
    ['/v1/media/asset/', 'no asset'],
  ];
  const auths: [Record<string, string>, string][] = [
    [{}, 'no grant'],
    [{ authorization: `Bearer ${grant}` }, 'unknown grant'],
    [{ authorization: `Bearer ${grant}`, range: 'bytes=0-1023' }, 'unknown grant + range'],
  ];
  const list: Probe[] = [];
  for (const [path, p] of paths) {
    for (const method of ['GET', 'HEAD'] as const) {
      for (const [headers, a] of auths) list.push({ method, path, headers, label: `${method} ${p}, ${a}` });
    }
  }
  list.push({ method: 'GET', path: '/v1/health', headers: {}, label: 'GET health' });
  return list;
}

export async function runCheck(fetchImpl: typeof fetch, origin: string, list = probes()): Promise<CheckOutcome> {
  const results: ProbeResult[] = [];
  for (const probe of list) {
    try {
      const response = await fetchImpl(origin + probe.path, {
        method: probe.method,
        headers: { 'user-agent': 'phoenix-books-no-redirect-check', ...probe.headers },
        redirect: 'manual',
        signal: AbortSignal.timeout(20_000),
      });
      await response.body?.cancel();
      results.push({ label: probe.label, status: response.status, location: response.headers.has('location') });
    } catch (error) {
      results.push({ label: probe.label, status: null, location: false, error: error instanceof Error ? error.name : 'error' });
    }
  }
  // A manual-mode fetch may report a redirect as an opaque response with status 0.
  const redirected = results.some((r) => r.location || (r.status !== null && (r.status === 0 || (r.status >= 300 && r.status < 400))));
  if (redirected) return { kind: 'redirect', results };
  return { kind: results.some((r) => r.status === null) ? 'unreachable' : 'ok', results };
}

export function summary(outcome: CheckOutcome, origin: string): string {
  const bad = outcome.results.filter((r) => r.location || r.status === null || r.status === 0 || (r.status >= 300 && r.status < 400));
  const lines = bad.slice(0, 6).map((r) => `${r.label}: ${r.status ?? r.error}${r.location ? ' + Location' : ''}`);
  if (outcome.kind === 'redirect') {
    return [
      'Phoenix Books: the media route REDIRECTS. iPhone background downloads may send download grants to the redirect target.',
      `Remove the Cloudflare rule (Redirect Rule, Page Rule, Access policy) that matches ${new URL(origin).host} now.`,
      ...lines,
    ].join('\n');
  }
  if (outcome.kind === 'unreachable') return ['Phoenix Books no-redirect check could not reach the media route.', ...lines].join('\n');
  return `Phoenix Books no-redirect check passed: ${outcome.results.length} requests, none redirected.`;
}

async function main() {
  const alertIndex = process.argv.indexOf('--alert');
  const alert = alertIndex > 0 ? process.argv[alertIndex + 1] : undefined;
  const originIndex = process.argv.indexOf('--origin');
  const raw = originIndex > 0 ? process.argv[originIndex + 1] : undefined;
  let origin: string;
  try {
    const url = new URL(raw ?? '');
    if (url.protocol !== 'https:' || url.origin !== raw) throw new Error('not a bare origin');
    origin = url.origin;
  } catch {
    console.error('usage: node scripts/remote/noRedirectCheck.ts --origin https://books.example.com [--alert <command>]');
    process.exitCode = 2;
    return;
  }
  const outcome = await runCheck(fetch, origin);
  const text = summary(outcome, origin);
  const statuses = [...new Set(outcome.results.map((r) => r.status ?? r.error))].join(',');
  console.log(`${new Date().toISOString()} ${outcome.kind} statuses=${statuses} ${text.split('\n')[0]}`);
  if (outcome.kind !== 'ok' && alert) spawnSync(alert, ['--timeout', '2', text], { timeout: 15_000, stdio: 'ignore' });
  process.exitCode = outcome.kind === 'ok' ? 0 : outcome.kind === 'redirect' ? 1 : 2;
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
