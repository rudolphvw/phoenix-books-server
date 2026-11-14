import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { attachOriginAssets, createDraftBook, markReady, publishBook } from '../src/admin/books.ts';
import { handle } from '../src/app.ts';
import { loadConfig, type Env } from '../src/config.ts';
import { decideRange } from '../src/media.ts';
import { httpOriginMediaReader, parseAccessServiceToken, type AccessServiceToken, type FetchLike } from '../src/originMedia.ts';
import { MediaSourceError } from '../src/storage.ts';
import { bookInput, body, call, inviteAndSignIn, makeDeps, syntheticAudio, unique, type TestDeps } from './helpers.ts';

const baseEnv = env as unknown as Env;
const ORIGIN = 'https://origin.phoenixbooks.example.test';

function randomKey(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
function randomFrom(alphabet: string, n: number): string {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return [...b].map((x) => alphabet[x % alphabet.length]).join('');
}
/** Synthetic, per-run Access service-token pairs in both documented secret formats. Never real. */
function syntheticAccess(format: 'cfast' | 'legacy' = 'cfast'): AccessServiceToken {
  return {
    clientId: `${randomFrom('0123456789abcdef', 32)}.access`,
    clientSecret: format === 'cfast' ? `cfast_${randomFrom(ALNUM, 40)}${randomFrom(`${ALNUM}_-`, 8)}` : randomFrom('0123456789abcdef', 64),
  };
}
const ACCESS = syntheticAccess();

type Seen = { url: string; method: string; headers: Record<string, string>; redirect: string | undefined };

/**
 * In-memory stand-in for the origin gateway contract:
 * GET/HEAD /v1/assets/:assetId, Bearer key, single Range, ETag. Records requests.
 */
function fakeOrigin(key: string, files: Map<string, Uint8Array>, access: AccessServiceToken | null = ACCESS) {
  const seen: Seen[] = [];
  const stats = { pulledChunks: 0 };
  const fetchImpl: FetchLike = async (input, init) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    seen.push({ url: input, method: init.method ?? 'GET', headers, redirect: init.redirect });
    const url = new URL(input);
    if (url.origin !== ORIGIN) throw new Error('unexpected host');
    // Access-like edge in front of the gateway (non-strict org: redirect to a login page).
    if (access && (headers['cf-access-client-id'] !== access.clientId || headers['cf-access-client-secret'] !== access.clientSecret)) {
      return new Response('<html>Sign in</html>', { status: 302, headers: { location: 'https://team.cloudflareaccess.example.test/login', 'content-type': 'text/html', 'set-cookie': 'CF_AppSession=x' } });
    }
    if (headers.authorization !== `Bearer ${key}`) return new Response('nope', { status: 401 });
    const m = /^\/v1\/assets\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
    const data = m ? files.get(m[1]!) : undefined;
    if (!data) return new Response(null, { status: 404 });
    const etag = `"${data.length}-${data[0]}"`;
    const base = { etag, 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream' };
    if (init.method === 'HEAD') return new Response(null, { status: 200, headers: { ...base, 'content-length': String(data.length) } });
    const decision = decideRange(headers.range ?? null, data.length);
    if (decision.kind === 'unsatisfiable') return new Response(null, { status: 416, headers: { 'content-range': `bytes */${data.length}` } });
    const slice = decision.kind === 'partial' ? data.slice(decision.range.offset, decision.range.offset + decision.range.length) : data;
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= slice.length) return controller.close();
        stats.pulledChunks++;
        controller.enqueue(slice.slice(sent, sent + 100));
        sent += 100;
      },
    }, { highWaterMark: 0 });
    const extra: Record<string, string> = decision.kind === 'partial'
      ? { 'content-range': `bytes ${decision.range.offset}-${decision.range.offset + decision.range.length - 1}/${data.length}` }
      : {};
    return new Response(stream, { status: decision.kind === 'partial' ? 206 : 200, headers: { ...base, ...extra, 'content-length': String(slice.length) } });
  };
  return { fetchImpl, seen, stats };
}

/** Seeds an origin-backed published book: no upload, assets verified through the origin. */
async function seedOriginBook(deps: TestDeps, files: Map<string, Uint8Array>, withCover = false) {
  const input = bookInput(unique('origin'));
  const a = syntheticAudio(1000, 3);
  const b = syntheticAudio(500, 4);
  // The trusted origin manifest declares size + sha256 for every audio file.
  input.assets[0]!.bytes = a.length;
  input.assets[0]!.sha256 = await sha256(a);
  input.assets[1]!.bytes = b.length;
  input.assets[1]!.sha256 = await sha256(b);
  if (withCover) {
    const cover = syntheticAudio(75, 5);
    input.coverImage = { id: `${input.id}-cover`, contentType: 'image/jpeg', bytes: cover.length, sha256: await sha256(cover) };
    files.set(input.coverImage.id, cover);
  }
  await createDraftBook(deps.db, input, deps.now());
  files.set(input.assets[0]!.id, a);
  files.set(input.assets[1]!.id, b);
  await attachOriginAssets(deps.db, deps.media, input.id, deps.now());
  await markReady(deps.db, deps.media, input.id, deps.now());
  await publishBook(deps.db, input.id, deps.now());
  return input;
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function originDeps(fetchImpl: FetchLike, key: string): TestDeps {
  const deps = makeDeps();
  return Object.assign(deps, { media: httpOriginMediaReader({ origin: ORIGIN, key, access: ACCESS }, fetchImpl) });
}

describe('origin media configuration (fail closed)', () => {
  const pair = syntheticAccess();
  const ok: Env = { ...baseEnv, MEDIA_BACKEND: 'origin', MEDIA_ORIGIN_URL: ORIGIN, MEDIA_ORIGIN_KEY: randomKey(), MEDIA_ORIGIN_ACCESS_CLIENT_ID: pair.clientId, MEDIA_ORIGIN_ACCESS_CLIENT_SECRET: pair.clientSecret };
  const production: Partial<Env> = { ENVIRONMENT: 'production', PUBLIC_ORIGIN: 'https://phoenixbooks.example.test', EMAIL_TRANSPORT: 'unconfigured' };
  const problems = (env: Env): string[] => {
    const loaded = loadConfig(env);
    return loaded.ok ? [] : loaded.problems;
  };
  it('accepts one bare https origin with a separate key and the Access pair (service-token is the default)', () => {
    const loaded = loadConfig(ok);
    expect(loaded.ok && loaded.config.media).toEqual({ backend: 'origin', origin: ORIGIN, key: ok.MEDIA_ORIGIN_KEY, access: pair });
    expect(loadConfig({ ...ok, MEDIA_ORIGIN_ACCESS: 'service-token' }).ok).toBe(true);
    const legacy = syntheticAccess('legacy');
    expect(loadConfig({ ...ok, MEDIA_ORIGIN_ACCESS_CLIENT_SECRET: legacy.clientSecret }).ok).toBe(true);
    expect(loadConfig({ ...ok, ...production }).ok).toBe(true);
  });
  it('requires the Access pair unless explicitly opted out, and refuses half, malformed or reused pairs without echoing values', () => {
    const cases: Partial<Env>[] = [
      { MEDIA_ORIGIN_ACCESS_CLIENT_ID: undefined, MEDIA_ORIGIN_ACCESS_CLIENT_SECRET: undefined },
      { MEDIA_ORIGIN_ACCESS_CLIENT_ID: undefined },
      { MEDIA_ORIGIN_ACCESS_CLIENT_SECRET: undefined },
      { MEDIA_ORIGIN_ACCESS_CLIENT_ID: '' },
      { MEDIA_ORIGIN_ACCESS_CLIENT_ID: pair.clientId.replace('.access', '') },
      { MEDIA_ORIGIN_ACCESS_CLIENT_ID: `${pair.clientId}\r\nx-evil: 1` },
      { MEDIA_ORIGIN_ACCESS_CLIENT_ID: ` ${pair.clientId}` },
      { MEDIA_ORIGIN_ACCESS_CLIENT_SECRET: `${pair.clientSecret}\n` },
      { MEDIA_ORIGIN_ACCESS_CLIENT_SECRET: `${pair.clientSecret.slice(0, 20)}\r\n${pair.clientSecret.slice(22)}` },
      { MEDIA_ORIGIN_ACCESS_CLIENT_SECRET: pair.clientSecret.slice(0, -1) },
      { MEDIA_ORIGIN_ACCESS_CLIENT_SECRET: `cfast_${'a'.repeat(48)}` },
      { MEDIA_ORIGIN_ACCESS_CLIENT_SECRET: 'f'.repeat(64) },
      { MEDIA_ORIGIN_ACCESS_CLIENT_SECRET: 'G'.repeat(64) },
      { MEDIA_ORIGIN_ACCESS_CLIENT_SECRET: 'cfast_changemechangemechangemechangemechangeme1234' },
      { MEDIA_ORIGIN_ACCESS: 'disabled' },
      { MEDIA_ORIGIN_ACCESS: 'none' },
      { MEDIA_ORIGIN_ACCESS: 'none', MEDIA_ORIGIN_URL: 'http://127.0.0.1:8790' },
    ];
    for (const bad of cases) {
      const found = problems({ ...ok, ...bad });
      expect(found.length, JSON.stringify(Object.keys(bad))).toBeGreaterThan(0);
      expect(found.join('\n')).not.toContain(pair.clientSecret.slice(6, 30));
      expect(found.join('\n')).not.toContain(pair.clientId.slice(0, 20));
    }
    // The secret must not double as another key.
    const keyAsSecret = randomFrom('0123456789abcdef', 64);
    expect(problems({ ...ok, MEDIA_ORIGIN_KEY: keyAsSecret, MEDIA_ORIGIN_ACCESS_CLIENT_SECRET: keyAsSecret }).join()).toMatch(/separate/);
  });
  it('refuses Access settings with the r2 backend and the none opt-out in production or for a remote origin', () => {
    expect(problems({ ...baseEnv, MEDIA_ORIGIN_ACCESS: 'none' }).join()).toMatch(/MEDIA_BACKEND is not origin/);
    expect(problems({ ...baseEnv, MEDIA_ORIGIN_ACCESS_CLIENT_ID: pair.clientId }).join()).toMatch(/MEDIA_BACKEND is not origin/);
    const loopbackNone: Env = { ...ok, MEDIA_ORIGIN_URL: 'http://127.0.0.1:8790', MEDIA_ORIGIN_ACCESS: 'none', MEDIA_ORIGIN_ACCESS_CLIENT_ID: undefined, MEDIA_ORIGIN_ACCESS_CLIENT_SECRET: undefined };
    const local = loadConfig(loopbackNone);
    expect(local.ok && local.config.media).toMatchObject({ backend: 'origin', access: null });
    expect(problems({ ...loopbackNone, MEDIA_ORIGIN_URL: ORIGIN }).join()).toMatch(/only for a loopback/);
    expect(problems({ ...loopbackNone, ...production, MEDIA_ORIGIN_URL: ORIGIN }).join()).toMatch(/forbidden in production/);
    expect(problems({ ...ok, ...production, MEDIA_ORIGIN_ACCESS_CLIENT_ID: undefined, MEDIA_ORIGIN_ACCESS_CLIENT_SECRET: undefined }).join()).toMatch(/must both be set/);
  });
  it('validates both documented secret formats and nothing else', () => {
    expect(parseAccessServiceToken(pair.clientId, pair.clientSecret).ok).toBe(true);
    expect(parseAccessServiceToken(pair.clientId, syntheticAccess('legacy').clientSecret).ok).toBe(true);
    for (const [id, secret] of [[pair.clientId, null], [null, pair.clientSecret], [pair.clientId, pair.clientSecret.toUpperCase().replace('CFAST_', 'cfast')], [`${pair.clientId}x`, pair.clientSecret], ['a.access', pair.clientSecret]] as const) {
      expect(parseAccessServiceToken(id, secret).ok).toBe(false);
    }
  });
  it('refuses missing or weak keys, key reuse, non-bare or insecure origins', () => {
    for (const bad of [
      { MEDIA_ORIGIN_KEY: undefined },
      { MEDIA_ORIGIN_KEY: 'short' },
      { MEDIA_ORIGIN_KEY: baseEnv.AUTH_PEPPER },
      { MEDIA_ORIGIN_KEY: baseEnv.PUSH_TOKEN_KEY },
      { MEDIA_ORIGIN_URL: undefined },
      { MEDIA_ORIGIN_URL: `${ORIGIN}/v1` },
      { MEDIA_ORIGIN_URL: `${ORIGIN}/?x=1` },
      { MEDIA_ORIGIN_URL: 'https://user:pass@origin.example.test' },
      { MEDIA_ORIGIN_URL: 'http://origin.example.test' },
      { MEDIA_BACKEND: 'dropbox' },
    ] as Partial<Env>[]) {
      expect(loadConfig({ ...ok, ...bad }).ok, JSON.stringify(Object.keys(bad))).toBe(false);
    }
  });
  it('allows a loopback http origin only outside production', () => {
    expect(loadConfig({ ...ok, MEDIA_ORIGIN_URL: 'http://127.0.0.1:8790' }).ok).toBe(true);
    expect(loadConfig({ ...ok, ...production, MEDIA_ORIGIN_URL: 'http://127.0.0.1:8790' }).ok).toBe(false);
  });
});

describe('origin media adapter', () => {
  it('publishes an origin book with a verifiable image cover and downloads it with or without the cover', async () => {
    const key = randomKey();
    const files = new Map<string, Uint8Array>();
    const deps = originDeps(fakeOrigin(key, files).fetchImpl, key);
    const input = await seedOriginBook(deps, files, true);
    const session = await inviteAndSignIn(deps);
    for (const includeCover of [false, true]) {
      const response = await call(deps, 'POST', `/v1/books/${input.id}/download-grants`, { token: session.token, body: { includeCover } });
      expect(response.status).toBe(200);
      const result = await body<{ grants: { assetId: string; sha256: string; byteLength: number; download: { uri: string; headers: Record<string, string> } }[] }>(response);
      expect(result.grants).toHaveLength(includeCover ? 3 : 2);
      for (const grant of result.grants) {
        const downloaded = await handle(deps, new Request(grant.download.uri, { headers: grant.download.headers }));
        expect(downloaded.status).toBe(200);
        const bytes = new Uint8Array(await downloaded.arrayBuffer());
        expect(bytes.byteLength).toBe(grant.byteLength);
        expect(await sha256(bytes)).toBe(grant.sha256);
      }
    }
  });

  it('rejects missing cover integrity metadata at origin attach and readiness', async () => {
    const key = randomKey();
    const files = new Map<string, Uint8Array>();
    const deps = originDeps(fakeOrigin(key, files).fetchImpl, key);
    const input = await seedOriginBook(deps, files, true);
    await deps.db.prepare("UPDATE books SET status = 'draft' WHERE id = ?").bind(input.id).run();
    await deps.db.prepare("UPDATE book_assets SET status = 'pending', sha256 = NULL WHERE id = ?").bind(input.coverImage!.id).run();
    await expect(attachOriginAssets(deps.db, deps.media, input.id, deps.now())).rejects.toThrow(/sha256/);
    await deps.db.prepare("UPDATE books SET status = 'ingesting' WHERE id = ?").bind(input.id).run();
    await deps.db.prepare("UPDATE book_assets SET status = 'uploaded' WHERE id = ?").bind(input.coverImage!.id).run();
    await expect(markReady(deps.db, deps.media, input.id, deps.now())).rejects.toThrow(/mismatched/);
    expect(await deps.db.prepare('SELECT status FROM books WHERE id = ?').bind(input.id).first()).toMatchObject({ status: 'failed' });
  });

  it('validates declared cover size and checksum before creating a draft', async () => {
    const deps = makeDeps();
    for (const metadata of [{ bytes: 0 }, { bytes: 1.5 }, { bytes: Number.MAX_SAFE_INTEGER + 1 }, { sha256: 'bad' }]) {
      const input = bookInput(unique('bad-cover'), { coverImage: { id: unique('cover'), contentType: 'image/jpeg', ...metadata } });
      await expect(createDraftBook(deps.db, input, deps.now())).rejects.toThrow(/invalid/);
      expect(await deps.db.prepare('SELECT id FROM books WHERE id = ?').bind(input.id).first()).toBeNull();
    }
  });

  it('refuses impossible totals, unsafe integers and missing or inconsistent range lengths', async () => {
    const key = randomKey();
    const cases: Record<string, string>[] = [
      { 'content-range': 'bytes 0-9/1', 'content-length': '10' },
      { 'content-range': 'bytes 0-9/9', 'content-length': '10' },
      { 'content-range': 'bytes 0-9/9007199254740992', 'content-length': '10' },
      { 'content-range': 'bytes 0-9/100', 'content-length': '9' },
      { 'content-range': 'bytes 0-9/100' },
    ];
    for (const headers of cases) {
      let cancelled = false;
      const response = new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 206, headers: { ...headers, etag: '"unchanged"' } });
      const reader = httpOriginMediaReader({ origin: ORIGIN, key, access: ACCESS }, async () => response);
      await expect(reader.get({ assetId: 'asset1', objectKey: 'books/b/asset1.mp3' }, { offset: 0, length: 10 })).rejects.toMatchObject({ code: 'origin_range_mismatch' });
      expect(cancelled).toBe(true);
    }
  });

  it('refuses a GET total that differs from HEAD even when the ETag is unchanged', async () => {
    const key = randomKey();
    const files = new Map<string, Uint8Array>();
    const origin = fakeOrigin(key, files);
    const deps = originDeps(origin.fetchImpl, key);
    const input = await seedOriginBook(deps, files);
    const session = await inviteAndSignIn(deps);
    const result = await body<{ grants: { download: { uri: string; headers: Record<string, string> } }[] }>(await call(deps, 'POST', `/v1/books/${input.id}/download-grants`, { token: session.token, body: {} }));
    for (const range of [undefined, 'bytes=0-9']) {
      let cancelled = false;
      deps.media = httpOriginMediaReader({ origin: ORIGIN, key, access: ACCESS }, async (url, init) => {
        const response = await origin.fetchImpl(url, init);
        if (init.method === 'HEAD') return response;
        const headers = new Headers(response.headers);
        await response.body?.cancel();
        if (range) headers.set('content-range', 'bytes 0-9/1001');
        else headers.set('content-length', '1001');
        return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: response.status, headers });
      });
      const source = result.grants[0]!.download;
      const response = await handle(deps, new Request(source.uri, { headers: { ...source.headers, ...(range ? { range } : {}) } }));
      expect(response.status).toBe(503);
      expect(await body(response)).toEqual({ error: 'media_changed_retry' });
      expect(cancelled).toBe(true);
    }
  });

  it('streams ranges for members through the Worker with the backend-only key', async () => {
    const key = randomKey();
    const files = new Map<string, Uint8Array>();
    const origin = fakeOrigin(key, files);
    const deps = originDeps(origin.fetchImpl, key);
    const input = await seedOriginBook(deps, files);
    const session = await inviteAndSignIn(deps);
    const grants = await body<{ grants: { download: { uri: string; headers: Record<string, string> } }[] }>(
      await call(deps, 'POST', `/v1/books/${input.id}/media-grants`, { token: session.token, body: {} }),
    );
    const source = grants.grants[0]!.download;
    const path = new URL(source.uri).pathname;
    const partial = await call(deps, 'GET', path, { headers: { ...source.headers, range: 'bytes=100-299', cookie: 'x=1' } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe('bytes 100-299/1000');
    expect(new Uint8Array(await partial.arrayBuffer())).toEqual(files.get(input.assets[0]!.id)!.slice(100, 300));
    const head = await call(deps, 'HEAD', path, { headers: source.headers });
    expect(head.headers.get('content-length')).toBe('1000');
    const unsatisfiable = await call(deps, 'GET', path, { headers: { ...source.headers, range: 'bytes=1000-' } });
    expect(unsatisfiable.status).toBe(416);

    // Every origin request: fixed origin, catalogue asset id, backend key, no redirects, no client headers.
    for (const req of origin.seen) {
      expect(req.url.startsWith(`${ORIGIN}/v1/assets/`)).toBe(true);
      expect(req.redirect).toBe('manual');
      expect(req.headers.authorization).toBe(`Bearer ${key}`);
      expect(req.headers.cookie).toBeUndefined();
      expect(req.headers.authorization).not.toContain('pbm_');
    }
    expect(origin.seen.some((r) => r.headers.range === 'bytes=100-299')).toBe(true);
    // The origin key never reaches the client or logs.
    expect(JSON.stringify(grants)).not.toContain(key);
    expect(deps.logs.join('\n')).not.toContain(key);
  });

  it('passes the origin body through as a stream instead of buffering it', async () => {
    const key = randomKey();
    const files = new Map([['asset1', syntheticAudio(10_000)]]);
    const origin = fakeOrigin(key, files);
    const reader = httpOriginMediaReader({ origin: ORIGIN, key, access: ACCESS }, origin.fetchImpl);
    const object = await reader.get({ assetId: 'asset1', objectKey: 'books/b/asset1.mp3' });
    expect(origin.stats.pulledChunks).toBeLessThanOrEqual(1); // nothing read ahead
    const out = new Uint8Array(await new Response(object!.body).arrayBuffer());
    expect(out).toEqual(files.get('asset1'));
    expect(origin.stats.pulledChunks).toBe(100);
  });

  it('refuses redirects, auth failures, mismatched ranges and invalid asset ids without leaking', async () => {
    const key = randomKey();
    const calls: string[] = [];
    const respond = (response: Response): FetchLike => async (input) => {
      calls.push(input);
      return response;
    };
    const ref = { assetId: 'asset1', objectKey: 'books/b/asset1.mp3' };
    const redirect = httpOriginMediaReader({ origin: ORIGIN, key, access: ACCESS }, respond(new Response(null, { status: 302, headers: { location: 'https://evil.example.test/steal' } })));
    await expect(redirect.head(ref)).rejects.toMatchObject({ code: 'origin_redirect_refused' });
    expect(calls).toEqual([`${ORIGIN}/v1/assets/asset1`]); // the redirect target was never fetched
    await expect(httpOriginMediaReader({ origin: ORIGIN, key, access: ACCESS }, respond(new Response('x', { status: 401 }))).head(ref)).rejects.toMatchObject({ code: 'origin_auth_failed' });
    expect(await httpOriginMediaReader({ origin: ORIGIN, key, access: ACCESS }, respond(new Response(null, { status: 404 }))).head(ref)).toBeNull();
    const wrongRange = new Response('abcdefghij', { status: 206, headers: { 'content-range': 'bytes 0-9/100', 'content-length': '10', etag: '"e"' } });
    await expect(httpOriginMediaReader({ origin: ORIGIN, key, access: ACCESS }, respond(wrongRange)).get(ref, { offset: 50, length: 10 })).rejects.toMatchObject({ code: 'origin_range_mismatch' });
    const ignoredRange = new Response('a'.repeat(100), { status: 200, headers: { 'content-length': '100', etag: '"e"' } });
    await expect(httpOriginMediaReader({ origin: ORIGIN, key, access: ACCESS }, respond(ignoredRange)).get(ref, { offset: 50, length: 10 })).rejects.toMatchObject({ code: 'origin_range_mismatch' });
    const noEtag = new Response(null, { status: 200, headers: { 'content-length': '100' } });
    await expect(httpOriginMediaReader({ origin: ORIGIN, key, access: ACCESS }, respond(noEtag)).head(ref)).rejects.toMatchObject({ code: 'origin_invalid_head' });
    calls.length = 0;
    for (const assetId of ['../etc/passwd', 'a/b', 'https://evil.example.test', '%2e%2e']) {
      await expect(httpOriginMediaReader({ origin: ORIGIN, key, access: ACCESS }, respond(new Response(null))).head({ assetId, objectKey: 'x' })).rejects.toBeInstanceOf(MediaSourceError);
    }
    expect(calls).toEqual([]);
    const down: FetchLike = async () => {
      throw new TypeError('connect ECONNREFUSED 10.0.0.5');
    };
    await expect(httpOriginMediaReader({ origin: ORIGIN, key, access: ACCESS }, down).head(ref)).rejects.toMatchObject({ code: 'origin_unreachable' });
  });

  it('answers members with a generic 502 when the origin fails, exposing nothing', async () => {
    const key = randomKey();
    const files = new Map<string, Uint8Array>();
    const origin = fakeOrigin(key, files);
    const deps = originDeps(origin.fetchImpl, key);
    const input = await seedOriginBook(deps, files);
    const session = await inviteAndSignIn(deps);
    const grants = await body<{ grants: { download: { uri: string; headers: Record<string, string> } }[] }>(
      await call(deps, 'POST', `/v1/books/${input.id}/media-grants`, { token: session.token, body: {} }),
    );
    // The origin now rejects the key (e.g. rotated on the origin side).
    const broken = originDeps(fakeOrigin(randomKey(), files).fetchImpl, key);
    const source = grants.grants[0]!.download;
    const response = await handle(broken, new Request(source.uri, { headers: source.headers }));
    expect(response.status).toBe(502);
    const text = await response.text();
    expect(text).toBe(JSON.stringify({ error: 'media_unavailable' }));
    expect(text).not.toContain('origin');
    expect(broken.logs.join('\n')).toContain('origin_auth_failed');
    expect(broken.logs.join('\n')).not.toContain(key);
  });

  it('fails origin ingest when the origin is missing an asset or its size differs', async () => {
    const key = randomKey();
    const files = new Map<string, Uint8Array>();
    const deps = originDeps(fakeOrigin(key, files).fetchImpl, key);
    const input = bookInput(unique('origin-bad'));
    input.assets[0]!.bytes = 1000;
    input.assets[0]!.sha256 = 'a'.repeat(64);
    input.assets[1]!.bytes = 500;
    input.assets[1]!.sha256 = 'b'.repeat(64);
    await createDraftBook(deps.db, input, deps.now());
    files.set(input.assets[0]!.id, syntheticAudio(999));
    files.set(input.assets[1]!.id, syntheticAudio(500));
    await expect(attachOriginAssets(deps.db, deps.media, input.id, deps.now())).rejects.toThrow(/does not match/);
    const row = await deps.db.prepare('SELECT status FROM books WHERE id = ?').bind(input.id).first<{ status: string }>();
    expect(row?.status).toBe('failed');
    const r2deps = makeDeps();
    await expect(attachOriginAssets(r2deps.db, r2deps.media, input.id, r2deps.now())).rejects.toThrow(/origin media reader/);
    // Audio without a declared checksum cannot be attached: devices could not verify it.
    const unverifiable = bookInput(unique('origin-nosha'));
    await createDraftBook(deps.db, unverifiable, deps.now());
    files.set(unverifiable.assets[0]!.id, syntheticAudio(100));
    await expect(attachOriginAssets(deps.db, deps.media, unverifiable.id, deps.now())).rejects.toThrow(/sha256/);
  });
});

describe('origin media adapter behind Cloudflare Access (synthetic service token)', () => {
  const ref = { assetId: 'asset1', objectKey: 'books/b/asset1.mp3' };

  it('sends the static pair with the Bearer key on HEAD, full GET and Range GET, and nothing from the client', async () => {
    const key = randomKey();
    const files = new Map<string, Uint8Array>();
    const origin = fakeOrigin(key, files);
    const deps = originDeps(origin.fetchImpl, key);
    const input = await seedOriginBook(deps, files);
    const session = await inviteAndSignIn(deps);
    const result = await body<{ grants: { download: { uri: string; headers: Record<string, string> } }[] }>(
      await call(deps, 'POST', `/v1/books/${input.id}/download-grants`, { token: session.token, body: {} }),
    );
    const source = result.grants[0]!.download;
    const path = new URL(source.uri).pathname;
    const clientHeaders = { ...source.headers, cookie: 'CF_Authorization=client-jwt', 'cf-access-client-id': 'client.access', 'cf-access-client-secret': 'client-secret', 'cf-access-token': 'client-jwt' };
    expect((await call(deps, 'HEAD', path, { headers: clientHeaders })).status).toBe(200);
    expect((await call(deps, 'GET', path, { headers: clientHeaders })).status).toBe(200);
    expect((await call(deps, 'GET', path, { headers: { ...clientHeaders, range: 'bytes=10-19' } })).status).toBe(206);
    const methods = new Set<string>();
    for (const req of origin.seen) {
      methods.add(`${req.method}${req.headers.range ? '+range' : ''}`);
      expect(req.url.startsWith(`${ORIGIN}/v1/assets/`)).toBe(true);
      expect(req.redirect).toBe('manual');
      expect(req.headers.authorization).toBe(`Bearer ${key}`);
      expect(req.headers['cf-access-client-id']).toBe(ACCESS.clientId);
      expect(req.headers['cf-access-client-secret']).toBe(ACCESS.clientSecret);
      expect(req.headers.cookie).toBeUndefined();
      expect(req.headers['cf-access-token']).toBeUndefined();
      expect(Object.keys(req.headers).sort()).toEqual(['accept', 'authorization', 'cf-access-client-id', 'cf-access-client-secret', ...(req.headers.range ? ['range'] : [])]);
    }
    expect([...methods].sort()).toEqual(['GET', 'GET+range', 'HEAD']);
    const exposed = JSON.stringify(result) + deps.logs.join('\n');
    expect(exposed).not.toContain(ACCESS.clientSecret);
    expect(exposed).not.toContain(ACCESS.clientId);
  });

  it('maps absent or wrong pairs (redirect, 401/403, HTML pages) to safe errors and members to a generic 502', async () => {
    const key = randomKey();
    const files = new Map<string, Uint8Array>();
    const origin = fakeOrigin(key, files);
    const deps = originDeps(origin.fetchImpl, key);
    const input = await seedOriginBook(deps, files);
    const session = await inviteAndSignIn(deps);
    const grants = await body<{ grants: { download: { uri: string; headers: Record<string, string> } }[] }>(
      await call(deps, 'POST', `/v1/books/${input.id}/download-grants`, { token: session.token, body: {} }),
    );
    const source = grants.grants[0]!.download;
    for (const access of [null, syntheticAccess(), { clientId: ACCESS.clientId, clientSecret: syntheticAccess('legacy').clientSecret }]) {
      const broken = makeDeps();
      Object.assign(broken, { db: deps.db, media: httpOriginMediaReader({ origin: ORIGIN, key, access }, origin.fetchImpl) });
      for (const range of [undefined, 'bytes=0-9']) {
        const response = await handle(broken, new Request(source.uri, { headers: { ...source.headers, ...(range ? { range } : {}) } }));
        expect(response.status).toBe(502);
        const text = await response.text();
        expect(text).toBe(JSON.stringify({ error: 'media_unavailable' }));
        expect(response.headers.get('set-cookie')).toBeNull();
        expect(response.headers.get('location')).toBeNull();
      }
      const logs = broken.logs.join('\n');
      expect(logs).toMatch(/origin_unexpected_html|origin_redirect_refused/);
      expect(logs).not.toContain(ACCESS.clientSecret);
      expect(logs).not.toContain(key);
      if (access) expect(logs).not.toContain(access.clientSecret);
    }

    const reply = (response: () => Response): FetchLike => async () => response();
    const reader = (r: () => Response) => httpOriginMediaReader({ origin: ORIGIN, key, access: ACCESS }, reply(r));
    await expect(reader(() => new Response(null, { status: 302, headers: { location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login' } })).head(ref)).rejects.toMatchObject({ code: 'origin_redirect_refused' });
    await expect(reader(() => new Response('denied', { status: 403 })).head(ref)).rejects.toMatchObject({ code: 'origin_auth_failed' });
    await expect(reader(() => new Response('denied', { status: 401 })).get(ref)).rejects.toMatchObject({ code: 'origin_auth_failed' });
    // A 200/206/404 HTML page (e.g. a login or block page) is never treated as a file or an absent asset.
    const html = (status: number) => () => new Response('<html>Sign in</html>', { status, headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': '20', etag: '"x"', 'content-range': 'bytes 0-9/20' } });
    await expect(reader(html(200)).head(ref)).rejects.toMatchObject({ code: 'origin_unexpected_html' });
    await expect(reader(html(200)).get(ref)).rejects.toMatchObject({ code: 'origin_unexpected_html' });
    await expect(reader(html(206)).get(ref, { offset: 0, length: 10 })).rejects.toMatchObject({ code: 'origin_unexpected_html' });
    await expect(reader(html(404)).head(ref)).rejects.toMatchObject({ code: 'origin_unexpected_html' });
  });

  it('bounds the wait for headers even when the fetch implementation ignores the abort signal', async () => {
    vi.useFakeTimers();
    try {
      let cancelled = false;
      let deliver!: (r: Response) => void;
      const ignoresAbort: FetchLike = () => new Promise<Response>((resolve) => { deliver = resolve; });
      const pending = httpOriginMediaReader({ origin: ORIGIN, key: randomKey(), access: ACCESS }, ignoresAbort).head(ref);
      const outcome = expect(pending).rejects.toMatchObject({ code: 'origin_timeout' });
      await vi.advanceTimersByTimeAsync(10_001);
      await outcome;
      deliver(new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 200 }));
      await vi.runAllTimersAsync();
      await Promise.resolve();
      expect(cancelled).toBe(true); // the late response is discarded unread
    } finally {
      vi.useRealTimers();
    }
  });
});
