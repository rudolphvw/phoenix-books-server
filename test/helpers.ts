import { env } from 'cloudflare:test';
import { createDraftBook, markReady, publishBook, uploadAsset, type BookInput } from '../src/admin/books.ts';
import { bootstrapAdmin, createInvitation } from '../src/admin/operator.ts';
import { handle } from '../src/app.ts';
import { loadConfig, type Env } from '../src/config.ts';
import type { Deps } from '../src/deps.ts';
import type { EmailSender, SignInCodeMessage } from '../src/email.ts';
import { r2MediaReader, r2ObjectStore } from '../src/storage.ts';

let counter = 0;
export function unique(prefix: string): string {
  counter += 1;
  return `${prefix}-${Date.now().toString(36)}-${counter}`;
}
export function uniqueEmail(prefix = 'listener'): string {
  return `${unique(prefix)}@example.test`;
}

export type TestDeps = Deps & {
  clock: { now: number };
  sent: SignInCodeMessage[];
  logs: string[];
  flush: () => Promise<void>;
  advance: (ms: number) => void;
};

/** Real local D1 + R2 bindings, injected fake email sink, controllable clock. */
export function makeDeps(overrides: Partial<Env> = {}): TestDeps {
  const loaded = loadConfig({ ...(env as unknown as Env), ...overrides });
  if (!loaded.ok) throw new Error(`test config invalid: ${loaded.problems.join('; ')}`);
  const clock = { now: Date.now() };
  const sent: SignInCodeMessage[] = [];
  const logs: string[] = [];
  const pending: Promise<unknown>[] = [];
  const email: EmailSender = {
    kind: 'test-fake',
    async sendSignInCode(message) {
      sent.push(message);
    },
  };
  return {
    db: env.DB,
    store: r2ObjectStore(env.MEDIA!),
    media: r2MediaReader(env.MEDIA!),
    config: loaded.config,
    email,
    now: () => clock.now,
    defer: (work) => {
      pending.push(work);
    },
    log: (event, fields) => {
      logs.push(JSON.stringify({ event, ...fields }));
    },
    clock,
    sent,
    logs,
    flush: async () => {
      await Promise.all(pending.splice(0));
    },
    advance: (ms) => {
      clock.now += ms;
    },
  };
}

export async function call(
  deps: TestDeps,
  method: string,
  path: string,
  opts: { body?: unknown; token?: string; headers?: Record<string, string>; ip?: string; host?: string } = {},
): Promise<Response> {
  // Distinct documentation-range IP per call unless a test pins one, so per-IP limits are exercised deliberately.
  const headers: Record<string, string> = { 'cf-connecting-ip': opts.ip ?? `2001:db8::${(++counter).toString(16)}`, ...(opts.headers ?? {}) };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const response = await handle(
    deps,
    new Request(`http://${opts.host ?? 'localhost'}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }),
  );
  await deps.flush();
  return response;
}

export async function body<T = Record<string, unknown>>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

/** Requests a code and returns the code captured by the fake sender (or null when none was sent). */
export async function requestCode(deps: TestDeps, email: string, invitationToken?: string, ip?: string): Promise<{ response: Response; code: string | null }> {
  const before = deps.sent.length;
  const response = await call(deps, 'POST', '/v1/auth/email/start', { body: invitationToken ? { email, invitationToken } : { email }, ip });
  const message = deps.sent.length > before ? deps.sent[deps.sent.length - 1]! : null;
  return { response, code: message?.code ?? null };
}

export async function verify(deps: TestDeps, email: string, code: string, ip?: string): Promise<Response> {
  return call(deps, 'POST', '/v1/auth/email/verify', { body: { email, code }, ip });
}

export type Session = { token: string; memberId: string; email: string };

/** Full invitation flow: operator creates invite, invitee verifies email and redeems. */
export async function inviteAndSignIn(deps: TestDeps, email = uniqueEmail()): Promise<Session> {
  const invite = await createInvitation(deps.db, { email, invitedBy: null }, deps.now());
  const { code } = await requestCode(deps, email, invite.token);
  if (!code) throw new Error('no code sent');
  const response = await verify(deps, email, code);
  if (response.status !== 200) throw new Error(`verify failed ${response.status} ${await response.text()}`);
  const data = await body<{ sessionToken: string; member: { id: string } }>(response);
  return { token: data.sessionToken, memberId: data.member.id, email };
}

export async function ensureAdmin(deps: TestDeps): Promise<void> {
  const existing = await deps.db.prepare("SELECT 1 FROM members WHERE role = 'admin'").first();
  if (!existing) await bootstrapAdmin(deps.db, uniqueEmail('admin'), deps.now());
}

export function syntheticAudio(length: number, seed = 1): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 31 + seed * 7) & 0xff;
  return bytes;
}

export function bookInput(id = unique('book'), extra: Partial<BookInput> = {}): BookInput {
  return {
    id,
    title: `Sample ${id}`,
    author: 'Fixture Author',
    narrator: 'Fixture Narrator',
    description: 'Synthetic test content.',
    cover: { background: '#123456', accent: '#abcdef', motif: 'waves' },
    assets: [
      { id: `${id}-a1`, format: 'mp3', durationSec: 100, chapters: [{ id: `${id}-c1`, title: 'One', startSec: 0, durationSec: 60 }, { id: `${id}-c2`, title: 'Two', startSec: 60, durationSec: 40 }] },
      { id: `${id}-a2`, format: 'm4b', durationSec: 50, chapters: [{ id: `${id}-c3`, title: 'Three', startSec: 0, durationSec: 50 }] },
    ],
    ...extra,
  };
}

/** Creates, uploads, readies and (optionally) publishes a synthetic book in real local D1/R2. */
export async function seedBook(deps: TestDeps, opts: { id?: string; publish?: boolean; title?: string; author?: string; sizes?: [number, number] } = {}) {
  const input = bookInput(opts.id, { ...(opts.title ? { title: opts.title } : {}), ...(opts.author ? { author: opts.author } : {}) });
  const now = deps.now();
  await createDraftBook(deps.db, input, now);
  const sizes = opts.sizes ?? [1000, 500];
  const data = [syntheticAudio(sizes[0], 1), syntheticAudio(sizes[1], 2)];
  await uploadAsset(deps.db, deps.store, input.id, input.assets[0]!.id, data[0]!, now);
  await uploadAsset(deps.db, deps.store, input.id, input.assets[1]!.id, data[1]!, now);
  await markReady(deps.db, deps.media, input.id, now);
  if (opts.publish !== false) await publishBook(deps.db, input.id, now);
  return { input, data };
}

// ---------- fenced push-device protocol (independent of src: pins the wire contract) ----------

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export type Installation = { installationId: string; proof: string };

/** A device-held installation proof (32 random bytes) and the public id it commits to. */
export async function newInstallation(): Promise<Installation> {
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  const proof = b64url(raw);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`phoenixbooks.push-installation.v1\u0000${proof}`)));
  return { installationId: `ins_${b64url(digest).slice(0, 22)}`, proof };
}

export function expoPushToken(): string {
  return `ExponentPushToken[${unique('tok').replace(/[^A-Za-z0-9_-]/g, '')}]`;
}

export async function reserveDevice(deps: TestDeps, session: Session, inst: Installation): Promise<number> {
  const r = await call(deps, 'POST', `/v1/me/devices/${inst.installationId}/reservation`, { token: session.token, body: { proof: inst.proof } });
  if (r.status !== 200) throw new Error(`reserve failed ${r.status} ${await r.text()}`);
  return (await body<{ fence: number }>(r)).fence;
}

export function putDevice(deps: TestDeps, session: Session, inst: Installation, fence: number, token: string, platform: 'ios' | 'android' = 'ios'): Promise<Response> {
  return call(deps, 'PUT', `/v1/me/devices/${inst.installationId}`, { token: session.token, body: { proof: inst.proof, fence, platform, provider: 'expo', token } });
}

export function disableDevice(deps: TestDeps, session: Session, inst: Installation, fence: number): Promise<Response> {
  return call(deps, 'POST', `/v1/me/devices/${inst.installationId}/disable`, { token: session.token, body: { proof: inst.proof, fence } });
}

/** Reserve + register in one step (the normal, uncontended path). */
export async function registerFenced(deps: TestDeps, session: Session, opts: { token?: string; inst?: Installation; platform?: 'ios' | 'android' } = {}) {
  const inst = opts.inst ?? (await newInstallation());
  const token = opts.token ?? expoPushToken();
  const fence = await reserveDevice(deps, session, inst);
  const response = await putDevice(deps, session, inst, fence, token, opts.platform);
  return { response, token, inst, installationId: inst.installationId, fence };
}

/** Reserve + disable. */
export async function disableFenced(deps: TestDeps, session: Session, inst: Installation): Promise<Response> {
  return disableDevice(deps, session, inst, await reserveDevice(deps, session, inst));
}

/**
 * Holds the FIRST `batch()` the wrapped request performs until released: the request has done all
 * its reads and validation but its atomic D1 write has not committed (a delayed/in-flight mutation).
 */
export function holdFirstBatch(deps: TestDeps): { deps: TestDeps; reached: Promise<void>; release: () => void } {
  let release!: () => void;
  let reach!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const reached = new Promise<void>((r) => (reach = r));
  let held = false;
  const db = new Proxy(deps.db, {
    get(target, prop) {
      if (prop === 'batch') {
        return async (statements: D1PreparedStatement[]) => {
          if (!held) {
            held = true;
            reach();
            await gate;
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { deps: { ...deps, db }, reached, release };
}
