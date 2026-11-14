import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { probes, runCheck, summary } from './noRedirectCheck.ts';

function fakeFetch(answer: (url: string, init: RequestInit) => Response | Error): { fetch: typeof fetch; seen: { url: string; init: RequestInit }[] } {
  const seen: { url: string; init: RequestInit }[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, init: init ?? {} });
    const r = answer(url, init ?? {});
    if (r instanceof Error) throw r;
    return r;
  }) as typeof fetch;
  return { fetch: fn, seen };
}

describe('no-redirect check of the live media route', () => {
  it('never follows redirects and never sends an issued credential', async () => {
    const { fetch, seen } = fakeFetch(() => new Response(null, { status: 403 }));
    const outcome = await runCheck(fetch, 'https://example.test');
    assert.equal(outcome.kind, 'ok');
    assert.ok(seen.length >= 40);
    for (const { url, init } of seen) {
      assert.equal(init.redirect, 'manual');
      assert.ok(url.startsWith('https://example.test/'));
      const auth = (init.headers as Record<string, string>).authorization;
      if (auth) assert.match(auth, /^Bearer pbm_[A-Za-z0-9_-]{43}$/);
    }
    assert.ok(seen.some(({ url }) => url.includes('/V1/MEDIA/ASSET/')));
    assert.ok(seen.some(({ init }) => init.method === 'HEAD'));
    assert.match(summary(outcome, 'https://example.test'), /passed/);
  });

  it('a fresh random grant every run', () => {
    const a = probes().find((p) => p.headers.authorization)!.headers.authorization;
    const b = probes().find((p) => p.headers.authorization)!.headers.authorization;
    assert.notEqual(a, b);
  });

  it('reports a 3xx, a Location header or an opaque redirect as a redirect', async () => {
    for (const bad of [
      () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.test/' } }),
      () => new Response(null, { status: 308 }),
      () => new Response(null, { status: 403, headers: { location: '/x' } }),
    ]) {
      const { fetch } = fakeFetch((url) => (url.includes('/V1/') ? bad() : new Response(null, { status: 404 })));
      const outcome = await runCheck(fetch, 'https://example.test');
      assert.equal(outcome.kind, 'redirect');
      assert.match(summary(outcome, 'https://example.test'), /REDIRECTS/);
    }
  });

  it('a network failure is reported as unreachable, not as passed', async () => {
    const { fetch } = fakeFetch(() => new TypeError('fetch failed'));
    const outcome = await runCheck(fetch, 'https://example.test');
    assert.equal(outcome.kind, 'unreachable');
    assert.match(summary(outcome, 'https://example.test'), /could not reach/);
  });
});
