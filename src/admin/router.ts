/**
 * The admin console's HTTP surface (docs/configuration.md#admin-console).
 *
 * Host separation: the console and /v1/admin/... answer ONLY on ADMIN_ORIGIN. With no admin
 * configuration every admin path is 404 on every host; on the member API host admin paths are
 * 404; and the admin host serves nothing but the console and the admin API (no member routes).
 *
 * Every request to the admin host must pass, in order:
 *   1. Cloudflare Access: a verified application token (access.ts) whose email is checked
 *      again below. Skipped only for the explicit loopback local/test opt-out (ADMIN_ACCESS=none).
 *   2. For /v1/admin/... except session/auth: a valid admin session cookie bound to the same
 *      email, for a member who is still an active admin (session.ts).
 *   3. For every state-changing method: Origin exactly ADMIN_ORIGIN, Content-Type
 *      application/json, and (once signed in) the per-session CSRF header.
 *
 * Every response carries a strict CSP (scripts and styles only from same-origin files; no
 * inline code, no eval), frame-ancestors 'none', no-store, nosniff and no-referrer.
 */
import { canonicalHostname, type AdminConfig } from '../config.ts';
import type { Deps } from '../deps.ts';
import { normalizeEmail } from '../email.ts';
import { clientIp, errorResponse, HttpError, json, onlyFields, readJsonObject } from '../http.ts';
import { ACCESS_HEADER, AccessDenied, AccessKeyCache, verifyAccessJwt, type FetchLike } from './access.ts';
import { createAnnouncement, DEFAULT_PACING_MS, listAnnouncements, previewAnnouncement, resolveUnknown, sendAnnouncement } from './announcements.ts';
import * as data from './console.ts';
import {
  ADMIN_SESSION_TTL_MS,
  checkCsrf,
  clearedCookie,
  csrfTokenFor,
  emailAvailable,
  resolveAdminSession,
  revokeAdminSession,
  sessionCookie,
  startAdminSignIn,
  verifyAdminSignIn,
  type AdminContext,
} from './session.ts';
import { CONSOLE_CSS, CONSOLE_HTML, CONSOLE_ICON, CONSOLE_JS } from './ui/assets.ts';

export type AdminRuntime = { fetch: FetchLike; keys: AccessKeyCache; pacingMs: number };

export const defaultAdminRuntime: AdminRuntime = {
  fetch: (input, init) => fetch(input, init),
  keys: new AccessKeyCache(),
  pacingMs: DEFAULT_PACING_MS,
};

export const CONSOLE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "manifest-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "require-trusted-types-for 'script'",
  'trusted-types',
].join('; ');

function securityHeaders(cfg: AdminConfig): Record<string, string> {
  return {
    'content-security-policy': CONSOLE_CSP,
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
    ...(cfg.origin.startsWith('https:') ? { 'strict-transport-security': 'max-age=31536000' } : {}),
  };
}

function withHeaders(response: Response, headers: Record<string, string>): Response {
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(headers)) out.headers.set(k, v);
  if (!out.headers.has('cache-control')) out.headers.set('cache-control', 'no-store');
  return out;
}

export function isAdminApiPath(path: string): boolean {
  return path === '/v1/admin' || path.startsWith('/v1/admin/');
}

/**
 * Dispatch hook called by app.ts before the member routes. Returns null when the request is
 * not for the admin surface (the member router handles it), otherwise the complete response.
 */
export async function routeAdmin(deps: Deps, request: Request, runtime: AdminRuntime = defaultAdminRuntime): Promise<Response | null> {
  const cfg = deps.config.admin;
  const url = new URL(request.url);
  const adminPath = isAdminApiPath(url.pathname);
  if (!cfg) return adminPath ? errorResponse(404, 'not_found') : null;
  if (canonicalHostname(url.hostname) !== canonicalHostname(new URL(cfg.origin).hostname)) {
    // Not the admin host name in any spelling: admin paths do not exist here.
    return adminPath ? errorResponse(404, 'not_found') : null;
  }
  if (url.origin !== cfg.origin) {
    // The admin host name under another scheme, port, case or with a trailing dot: never the
    // member API, never the console. Only the one canonical origin is served.
    await request.body?.cancel().catch(() => undefined);
    return withHeaders(errorResponse(404, 'not_found'), securityHeaders(cfg));
  }
  return withHeaders(await serveAdminHost(deps, request, url, cfg, runtime), securityHeaders(cfg));
}

const STATIC: Record<string, { body: string; type: string; cache: string }> = {
  '/': { body: CONSOLE_HTML, type: 'text/html; charset=utf-8', cache: 'no-store' },
  '/assets/console.css': { body: CONSOLE_CSS, type: 'text/css; charset=utf-8', cache: 'no-store' },
  '/assets/console.js': { body: CONSOLE_JS, type: 'text/javascript; charset=utf-8', cache: 'no-store' },
  '/assets/icon.svg': { body: CONSOLE_ICON, type: 'image/svg+xml', cache: 'no-store' },
};

async function serveAdminHost(deps: Deps, request: Request, url: URL, cfg: AdminConfig, runtime: AdminRuntime): Promise<Response> {
  const api = isAdminApiPath(url.pathname);
  // Factor 1: Cloudflare Access, on every request to this host (pages, assets and API).
  let identity: string | null = null;
  if (cfg.access) {
    try {
      identity = (await verifyAccessJwt(request.headers.get(ACCESS_HEADER), cfg.access, { fetch: runtime.fetch, cache: runtime.keys, nowMs: deps.now() })).email;
    } catch (error) {
      const reason = error instanceof AccessDenied ? error.reason : 'error';
      deps.log('admin_access_denied', { reason });
      await request.body?.cancel().catch(() => undefined);
      // The token could not be checked at all (certs endpoint down or slow, no unexpired keys):
      // refuse, but say "unavailable" so the console can tell an outage from a denial.
      if (reason.startsWith('jwks_') || reason === 'error') {
        return api ? errorResponse(503, 'access_unavailable') : new Response('Access verification is temporarily unavailable.', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '10' } });
      }
      return api ? errorResponse(403, 'access_denied') : new Response('Access denied.', { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
  }

  if (!api) {
    const asset = STATIC[url.pathname];
    if (!asset || (request.method !== 'GET' && request.method !== 'HEAD')) {
      await request.body?.cancel().catch(() => undefined);
      return asset ? errorResponse(405, 'method_not_allowed') : new Response('Not found.', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    return new Response(request.method === 'HEAD' ? null : asset.body, { status: 200, headers: { 'content-type': asset.type, 'cache-control': asset.cache } });
  }

  try {
    return await dispatchApi(deps, request, url, cfg, identity, runtime);
  } catch (error) {
    await request.body?.cancel().catch(() => undefined);
    if (error instanceof HttpError) return errorResponse(error.status, error.code, error.extra);
    deps.log('admin_unhandled_error', { path: url.pathname.slice(0, 60), name: error instanceof Error ? error.name : 'unknown' });
    return errorResponse(500, 'internal_error');
  }
}

type Ctx = { deps: Deps; request: Request; url: URL; params: string[]; admin: AdminContext; runtime: AdminRuntime };
type Route = { method: 'GET' | 'HEAD' | 'POST' | 'PATCH'; pattern: RegExp; handler: (ctx: Ctx) => Promise<Response> };

const SEG = '([^/]+)';
const body = (ctx: Ctx) => readJsonObject(ctx.request);
const emptyBody = async (ctx: Ctx) => onlyFields(await body(ctx), []);

/** Authenticated routes. Session, CSRF (for writes) and Access have been checked before these run. */
const ROUTES: Route[] = [
  { method: 'GET', pattern: /^\/v1\/admin\/overview$/, handler: async ({ deps }) => json(await data.overview(deps)) },
  { method: 'GET', pattern: /^\/v1\/admin\/members$/, handler: async ({ deps }) => json(await data.listMembers(deps)) },
  {
    method: 'POST',
    pattern: new RegExp(`^/v1/admin/members/${SEG}/revoke$`),
    handler: async (ctx) => (await emptyBody(ctx), json(await data.revokeMemberAction(ctx.deps, ctx.admin, ctx.params[0]))),
  },
  {
    method: 'POST',
    pattern: new RegExp(`^/v1/admin/members/${SEG}/reinstate$`),
    handler: async (ctx) => (await emptyBody(ctx), json(await data.reinstateMemberAction(ctx.deps, ctx.admin, ctx.params[0]))),
  },
  { method: 'POST', pattern: new RegExp(`^/v1/admin/members/${SEG}/role$`), handler: async (ctx) => json(await data.setRoleAction(ctx.deps, ctx.admin, ctx.params[0], await body(ctx))) },
  { method: 'GET', pattern: /^\/v1\/admin\/invitations$/, handler: async ({ deps }) => json(await data.listInvitations(deps)) },
  { method: 'POST', pattern: /^\/v1\/admin\/invitations$/, handler: async (ctx) => json(await data.createInvitationAction(ctx.deps, ctx.admin, await body(ctx)), 201) },
  {
    method: 'POST',
    pattern: new RegExp(`^/v1/admin/invitations/${SEG}/revoke$`),
    handler: async (ctx) => (await emptyBody(ctx), json(await data.revokeInvitationAction(ctx.deps, ctx.admin, ctx.params[0]))),
  },
  { method: 'GET', pattern: /^\/v1\/admin\/books$/, handler: async ({ deps }) => json(await data.listBooks(deps)) },
  { method: 'GET', pattern: new RegExp(`^/v1/admin/books/${SEG}$`), handler: async ({ deps, params }) => json(await data.getBook(deps, params[0])) },
  { method: 'PATCH', pattern: new RegExp(`^/v1/admin/books/${SEG}$`), handler: async (ctx) => json(await data.patchBook(ctx.deps, ctx.admin, ctx.params[0], await body(ctx))) },
  {
    method: 'POST',
    pattern: new RegExp(`^/v1/admin/books/${SEG}/publish$`),
    handler: async (ctx) => (await emptyBody(ctx), json(await data.publishAction(ctx.deps, ctx.admin, ctx.params[0]))),
  },
  {
    method: 'POST',
    pattern: new RegExp(`^/v1/admin/books/${SEG}/unpublish$`),
    handler: async (ctx) => (await emptyBody(ctx), json(await data.unpublishAction(ctx.deps, ctx.admin, ctx.params[0]))),
  },
  { method: 'GET', pattern: new RegExp(`^/v1/admin/books/${SEG}/cover$`), handler: async ({ deps, params, request }) => data.bookCover(deps, params[0], request) },
  { method: 'HEAD', pattern: new RegExp(`^/v1/admin/books/${SEG}/cover$`), handler: async ({ deps, params, request }) => data.bookCover(deps, params[0], request) },
  { method: 'GET', pattern: /^\/v1\/admin\/requests$/, handler: async ({ deps, url }) => json(await data.listRequests(deps, url.searchParams)) },
  { method: 'PATCH', pattern: new RegExp(`^/v1/admin/requests/${SEG}$`), handler: async (ctx) => json(await data.patchRequest(ctx.deps, ctx.admin, ctx.params[0], await body(ctx))) },
  { method: 'GET', pattern: /^\/v1\/admin\/announcements$/, handler: async ({ deps }) => json(await listAnnouncements(deps)) },
  { method: 'GET', pattern: /^\/v1\/admin\/announcements\/preview$/, handler: async ({ deps, admin, url }) => json(await previewAnnouncement(deps, admin, url.searchParams)) },
  {
    method: 'POST',
    pattern: /^\/v1\/admin\/announcements$/,
    handler: async (ctx) => json(await createAnnouncement(ctx.deps, ctx.admin, await body(ctx)), 201),
  },
  {
    method: 'POST',
    pattern: new RegExp(`^/v1/admin/announcements/${SEG}/send$`),
    handler: async (ctx) => json(await sendAnnouncement(ctx.deps, ctx.admin, ctx.params[0], await body(ctx), { pacingMs: ctx.runtime.pacingMs })),
  },
  {
    method: 'POST',
    pattern: new RegExp(`^/v1/admin/announcements/${SEG}/unknown$`),
    handler: async (ctx) => json(await resolveUnknown(ctx.deps, ctx.admin, ctx.params[0], await body(ctx))),
  },
  { method: 'GET', pattern: /^\/v1\/admin\/audit$/, handler: async ({ deps, url }) => json(await data.listAudit(deps, url.searchParams)) },
];

const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

/** Writes must come from the console page itself: exact Origin and a JSON body. */
function checkWriteOrigin(request: Request, cfg: AdminConfig): void {
  if (request.headers.get('origin') !== cfg.origin) throw new HttpError(403, 'origin_mismatch');
  if (!/^application\/json\b/i.test(request.headers.get('content-type') ?? '')) throw new HttpError(415, 'json_required');
}

/** The email the admin signs in as: the Access identity, or the typed one in the loopback opt-out. */
function signInEmail(identity: string | null, typed: unknown): string {
  if (identity !== null) {
    if (typed !== undefined && normalizeEmail(typed) !== identity) throw new HttpError(403, 'identity_mismatch');
    return identity;
  }
  const email = normalizeEmail(typed);
  if (!email) throw new HttpError(400, 'invalid_email');
  return email;
}

async function dispatchApi(deps: Deps, request: Request, url: URL, cfg: AdminConfig, identity: string | null, runtime: AdminRuntime): Promise<Response> {
  const path = url.pathname;
  const method = request.method;
  if (WRITE_METHODS.has(method)) checkWriteOrigin(request, cfg);

  if (path === '/v1/admin/session' && method === 'GET') {
    const admin = await resolveAdminSession(deps, request, identity);
    const base = { accessIdentity: identity, accessMode: cfg.access ? 'cloudflare-access' : 'none-local-only', emailAvailable: emailAvailable(deps) };
    if (!admin) return json({ signedIn: false, ...base });
    return json({
      signedIn: true,
      ...base,
      admin: { id: admin.member.id, email: admin.member.email, displayName: admin.member.displayName },
      csrfToken: await csrfTokenFor(deps, admin),
      expiresAt: admin.expiresAt,
    });
  }
  if (path === '/v1/admin/auth/start' && method === 'POST') {
    const payload = await readJsonObject(request);
    onlyFields(payload, ['email']);
    return json(await startAdminSignIn(deps, { email: signInEmail(identity, payload.email), ip: clientIp(request) }), 202);
  }
  if (path === '/v1/admin/auth/verify' && method === 'POST') {
    const payload = await readJsonObject(request);
    onlyFields(payload, ['email', 'code']);
    const result = await verifyAdminSignIn(deps, { email: signInEmail(identity, payload.email), code: payload.code, ip: clientIp(request) });
    return json({ signedIn: true, expiresAt: result.expiresAt, sessionLifetimeSec: ADMIN_SESSION_TTL_MS / 1000 }, 200, { 'set-cookie': sessionCookie(result.token, result.expiresAt, deps.now()) });
  }
  if (path === '/v1/admin/auth/sign-out' && method === 'POST') {
    const admin = await resolveAdminSession(deps, request, identity);
    if (admin) {
      await checkCsrf(deps, admin, request);
      await revokeAdminSession(deps, admin);
    }
    await request.body?.cancel().catch(() => undefined);
    return json({ signedOut: true }, 200, { 'set-cookie': clearedCookie() });
  }
  if (['/v1/admin/session', '/v1/admin/auth/start', '/v1/admin/auth/verify', '/v1/admin/auth/sign-out'].includes(path)) throw new HttpError(405, 'method_not_allowed');

  let pathMatched = false;
  for (const route of ROUTES) {
    const match = route.pattern.exec(path);
    if (!match) continue;
    pathMatched = true;
    if (route.method !== method) continue;
    // Factor 2 + CSRF before any body is read or any work is done.
    const admin = await resolveAdminSession(deps, request, identity);
    if (!admin) throw new HttpError(401, 'admin_session_required');
    if (WRITE_METHODS.has(method)) await checkCsrf(deps, admin, request);
    let params: string[];
    try {
      params = match.slice(1).map((p) => decodeURIComponent(p));
    } catch {
      throw new HttpError(404, 'not_found');
    }
    return route.handler({ deps, request, url, params, admin, runtime });
  }
  throw new HttpError(pathMatched ? 405 : 404, pathMatched ? 'method_not_allowed' : 'not_found');
}
