/**
 * Request routing for the member API. Every member route authenticates the
 * session and re-checks active membership server-side
 * (auth/sessions.ts#authenticate). The only privileged HTTP surface is the
 * optional admin console, which answers solely on its own ADMIN_ORIGIN host
 * behind Cloudflare Access plus an admin session (admin/router.ts,
 * docs/configuration.md#admin-console); it is dispatched before the member routes below.
 */
import { deleteOwnAccount } from './account.ts';
import { authenticate, revokeAllSessions, revokeSession } from './auth/sessions.ts';
import { startSignIn, verifySignIn } from './auth/signin.ts';
import { getPublishedBook, listBooks } from './catalogue.ts';
import { routeAdmin } from './admin/router.ts';
import { connectPage, publicOrigin, serverInfo } from './connect.ts';
import { serveCover } from './covers.ts';
import type { Deps } from './deps.ts';
import { discover, listAuthors } from './discovery.ts';
import { clientIp, errorResponse, HttpError, json, onlyFields, readJsonObject } from './http.ts';
import { issueGrants, serveMedia } from './media.ts';
import { disableDevice, getPreferences, listDevices, putPreferences, registerDevice, reserveDevice } from './notifications/member.ts';
import { getProgress, listProgress, putProgress } from './progress.ts';
import { createRequest, listRequests, withdrawRequest } from './requests.ts';

type Handler = (deps: Deps, request: Request, params: string[]) => Promise<Response>;
type Route = { method: string; pattern: RegExp; handler: Handler };

const SEG = '([^/]+)';

const routes: Route[] = [
  {
    method: 'GET',
    pattern: /^\/v1\/health$/,
    handler: async (deps) => json({ ok: true, service: 'phoenix-books-api', environment: deps.config.environment }),
  },
  // Server discovery for the app and the /connect page (connect.ts). No auth, no storage access.
  {
    method: 'GET',
    pattern: /^\/v1\/server-info$/,
    handler: async (deps) => serverInfo(deps),
  },
  {
    method: 'GET',
    pattern: /^\/connect$/,
    handler: async (deps, request) => connectPage(deps, request),
  },
  {
    method: 'HEAD',
    pattern: /^\/connect$/,
    handler: async (deps, request) => connectPage(deps, request),
  },
  {
    method: 'POST',
    pattern: /^\/v1\/auth\/email\/start$/,
    handler: async (deps, request) => {
      const body = await readJsonObject(request);
      onlyFields(body, ['email', 'invitationToken']);
      return json(await startSignIn(deps, { email: body.email, invitationToken: body.invitationToken, ip: clientIp(request) }), 202);
    },
  },
  {
    method: 'POST',
    pattern: /^\/v1\/auth\/email\/verify$/,
    handler: async (deps, request) => {
      const body = await readJsonObject(request);
      onlyFields(body, ['email', 'code']);
      return json(await verifySignIn(deps, { email: body.email, code: body.code, ip: clientIp(request) }));
    },
  },
  {
    method: 'POST',
    pattern: /^\/v1\/auth\/sign-out$/,
    handler: async (deps, request) => {
      const auth = await authenticate(deps, request);
      await revokeSession(deps, auth.sessionId);
      return json({ signedOut: true });
    },
  },
  {
    method: 'POST',
    pattern: /^\/v1\/auth\/sign-out-all$/,
    handler: async (deps, request) => {
      const auth = await authenticate(deps, request);
      const revoked = await revokeAllSessions(deps.db, auth.member.id, deps.now());
      // Every session has ended, so no device of this member may keep downloading: outstanding
      // media grants (including 30-minute background ones) are deleted after the sessions. A grant
      // request already past `authenticate` cannot add one afterwards: its insert only succeeds
      // while its session is unrevoked (media.ts `issueGrants`). A single-device sign-out cannot
      // delete grants without also stopping the member's other devices, because grants are not
      // bound to a session (docs/configuration.md#downloads, open risk).
      await deps.db.prepare('DELETE FROM media_grants WHERE member_id = ?').bind(auth.member.id).run();
      return json({ signedOut: true, sessionsRevoked: revoked });
    },
  },
  {
    method: 'GET',
    pattern: /^\/v1\/me$/,
    handler: async (deps, request) => json({ member: (await authenticate(deps, request)).member }),
  },
  {
    method: 'PATCH',
    pattern: /^\/v1\/me$/,
    handler: async (deps, request) => {
      const auth = await authenticate(deps, request);
      const body = await readJsonObject(request);
      // Members may change only their display name. Role, status, email and id are not editable here.
      onlyFields(body, ['displayName']);
      const name = body.displayName;
      if (name !== null && (typeof name !== 'string' || name.trim().length === 0 || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name))) {
        throw new HttpError(400, 'invalid_field', { field: 'displayName' });
      }
      const displayName = name === null ? null : (name as string).trim();
      await deps.db.prepare('UPDATE members SET display_name = ?, updated_at = ? WHERE id = ?').bind(displayName, deps.now(), auth.member.id).run();
      return json({ member: { ...auth.member, displayName } });
    },
  },
  {
    // Permanent self-service account deletion on this server (account.ts, docs/self-hosting.md#account-deletion).
    // Authenticates first, so an anonymous call is 401 whatever its body; then requires
    // {"confirm":"DELETE"}.
    method: 'DELETE',
    pattern: /^\/v1\/me$/,
    handler: async (deps, request) => {
      const auth = await authenticate(deps, request);
      return json(await deleteOwnAccount(deps, auth, await readJsonObject(request)));
    },
  },
  {
    method: 'GET',
    pattern: /^\/v1\/books$/,
    handler: async (deps, request) => {
      await authenticate(deps, request);
      return json(await listBooks(deps, new URL(request.url).searchParams));
    },
  },
  {
    method: 'GET',
    pattern: new RegExp(`^/v1/books/${SEG}$`),
    handler: async (deps, request, [bookId]) => {
      await authenticate(deps, request);
      return json({ book: await getPublishedBook(deps, bookId!) });
    },
  },
  // Discovery and member book requests (discovery.ts, covers.ts, requests.ts).
  {
    method: 'GET',
    pattern: /^\/v1\/authors$/,
    handler: async (deps, request) => {
      await authenticate(deps, request);
      return json(await listAuthors(deps, new URL(request.url).searchParams));
    },
  },
  {
    method: 'GET',
    pattern: /^\/v1\/discover$/,
    handler: async (deps, request) => {
      await authenticate(deps, request);
      return json(await discover(deps));
    },
  },
  {
    method: 'GET',
    pattern: new RegExp(`^/v1/books/${SEG}/cover$`),
    handler: async (deps, request, [bookId]) => serveCover(deps, request, bookId!),
  },
  {
    method: 'HEAD',
    pattern: new RegExp(`^/v1/books/${SEG}/cover$`),
    handler: async (deps, request, [bookId]) => serveCover(deps, request, bookId!),
  },
  {
    method: 'POST',
    pattern: /^\/v1\/requests$/,
    handler: async (deps, request) => {
      const auth = await authenticate(deps, request);
      const result = await createRequest(deps, auth, await readJsonObject(request));
      return json(result.body, result.status);
    },
  },
  {
    method: 'GET',
    pattern: /^\/v1\/requests$/,
    handler: async (deps, request) => json(await listRequests(deps, await authenticate(deps, request))),
  },
  {
    method: 'DELETE',
    pattern: new RegExp(`^/v1/requests/${SEG}$`),
    handler: async (deps, request, [requestId]) => json(await withdrawRequest(deps, await authenticate(deps, request), requestId!)),
  },
  {
    // Download grants. `/media-grants` is kept as a stable alias of the same handler.
    method: 'POST',
    pattern: new RegExp(`^/v1/books/${SEG}/(?:download|media)-grants$`),
    handler: async (deps, request, [bookId]) => {
      const auth = await authenticate(deps, request);
      const body = await readJsonObject(request);
      return json(await issueGrants(deps, auth, bookId!, body, publicOrigin(deps, request)));
    },
  },
  {
    method: 'GET',
    pattern: new RegExp(`^/v1/media/asset/${SEG}$`),
    handler: async (deps, request, [assetId]) => serveMedia(deps, request, assetId!),
  },
  {
    method: 'HEAD',
    pattern: new RegExp(`^/v1/media/asset/${SEG}$`),
    handler: async (deps, request, [assetId]) => serveMedia(deps, request, assetId!),
  },
  {
    method: 'GET',
    pattern: /^\/v1\/progress$/,
    handler: async (deps, request) => json(await listProgress(deps, await authenticate(deps, request))),
  },
  {
    method: 'GET',
    pattern: new RegExp(`^/v1/progress/${SEG}$`),
    handler: async (deps, request, [bookId]) => json(await getProgress(deps, await authenticate(deps, request), bookId!)),
  },
  {
    method: 'PUT',
    pattern: new RegExp(`^/v1/progress/${SEG}$`),
    handler: async (deps, request, [bookId]) => {
      const auth = await authenticate(deps, request);
      const result = await putProgress(deps, auth, bookId!, await readJsonObject(request));
      return json(result, result.status === 'conflict' ? 409 : 200);
    },
  },
  {
    method: 'GET',
    pattern: /^\/v1\/me\/notification-preferences$/,
    handler: async (deps, request) => json(await getPreferences(deps, await authenticate(deps, request))),
  },
  {
    method: 'PUT',
    pattern: /^\/v1\/me\/notification-preferences$/,
    handler: async (deps, request) => {
      const auth = await authenticate(deps, request);
      return json(await putPreferences(deps, auth, await readJsonObject(request)));
    },
  },
  {
    method: 'GET',
    pattern: /^\/v1\/me\/devices$/,
    handler: async (deps, request) => json(await listDevices(deps, await authenticate(deps, request))),
  },
  // Fenced device mutations (notifications/member.ts): reserve, then register or disable under that
  // reservation. Every body carries the device-held installation proof; nothing goes in the URL.
  {
    method: 'POST',
    pattern: new RegExp(`^/v1/me/devices/${SEG}/reservation$`),
    handler: async (deps, request, [installationId]) => {
      const auth = await authenticate(deps, request);
      return json(await reserveDevice(deps, auth, installationId!, await readJsonObject(request)));
    },
  },
  {
    method: 'PUT',
    pattern: new RegExp(`^/v1/me/devices/${SEG}$`),
    handler: async (deps, request, [installationId]) => {
      const auth = await authenticate(deps, request);
      return json(await registerDevice(deps, auth, installationId!, await readJsonObject(request)));
    },
  },
  {
    method: 'POST',
    pattern: new RegExp(`^/v1/me/devices/${SEG}/disable$`),
    handler: async (deps, request, [installationId]) => {
      const auth = await authenticate(deps, request);
      return json(await disableDevice(deps, auth, installationId!, await readJsonObject(request)));
    },
  },
];

export async function handle(deps: Deps, request: Request): Promise<Response> {
  // Admin host / admin paths first (null = not an admin request; 404s admin paths elsewhere).
  const admin = await routeAdmin(deps, request);
  if (admin) return admin;
  const url = new URL(request.url);
  const path = url.pathname;
  let pathMatched = false;
  for (const route of routes) {
    const match = route.pattern.exec(path);
    if (!match) continue;
    pathMatched = true;
    if (route.method !== request.method) continue;
    let params: string[];
    try {
      params = match.slice(1).map((p) => decodeURIComponent(p));
    } catch {
      return errorResponse(404, 'not_found');
    }
    try {
      return await route.handler(deps, request, params);
    } catch (error) {
      if (error instanceof HttpError) {
        const response = errorResponse(error.status, error.code, error.extra);
        if (error.status === 401) response.headers.set('www-authenticate', 'Bearer');
        return response;
      }
      deps.log('unhandled_error', { route: route.pattern.source.slice(0, 60), name: error instanceof Error ? error.name : 'unknown' });
      return errorResponse(500, 'internal_error');
    }
  }
  return pathMatched ? errorResponse(405, 'method_not_allowed') : errorResponse(404, 'not_found');
}
