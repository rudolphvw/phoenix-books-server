# Configuration

The Worker validates its whole configuration on every request before doing anything else. If anything is missing, malformed or unsafe, **every route answers `503`** with a generic body, and the reason appears only in the Worker log (`npx wrangler tail --env production`). There are no silent fallbacks: a half-configured email provider, for example, is an error, not "no email".

**Variables** go in `wrangler.jsonc` under `env.production.vars`. **Secrets** are set with `npx wrangler secret put <NAME> --env production` and never appear in the repository.

## Core

| Name | Kind | Value |
| --- | --- | --- |
| `ENVIRONMENT` | var | `production` on Cloudflare. `local` and `test` allow loopback-only conveniences that production refuses. |
| `PUBLIC_ORIGIN` | var | Required in production: `https://` plus the member API host, no path or trailing slash. Used for invitation links and the `/connect` page. |
| `SERVER_NAME` | var | Optional. The name the app and `/connect` show, 1 to 80 characters. Default "Phoenix Books server". |
| `AUTH_PEPPER` | secret | Required. At least 32 random bytes, base64url. Keys every stored sign-in code, session and grant hash. Placeholder-looking or low-entropy values are refused. |
| `DB` | D1 binding | The database. |
| `MEDIA` | R2 binding | The audio bucket, unless `MEDIA_BACKEND=origin`. |

## Email

Sign-in codes, admin console codes, invitations and announcements are sent through one transport, chosen by `EMAIL_TRANSPORT`:

| Value | Needs | Behaviour |
| --- | --- | --- |
| `resend` | var `EMAIL_FROM`, secret `RESEND_API_KEY` (`re_…`) | Sends through Resend's API. Create a **sending-only** key restricted to your domain. |
| `cloudflare-email` | var `EMAIL_FROM`, and `"send_email": [{ "name": "EMAIL", "allowed_sender_addresses": ["<EMAIL_FROM>"] }]` in `env.production` | Sends through Cloudflare Email Service. Sending to arbitrary addresses (anyone you invite) needs the Workers Paid plan. |
| `none` | nothing | Sends no email at all. Sign-in starts get the usual neutral answer, but only the [fixed-code account](#fixed-code-sign-in) can sign in. For demo servers. |
| `unconfigured` (default) | nothing | Sign-in returns `503 email_unavailable`. |
| `local-sink` | local only | Stores mail in the local database (`npm run ops -- dev:codes`). Refused in production. |

`EMAIL_FROM` must be a bare lower-case address on a domain your provider has verified (no display name; the display name is always "Phoenix Books"). Emails are plain text with fixed templates.

The sign-in start answers the same `202` whether or not the address is invited and whether or not the provider accepted the message, so it can't be used to find out who is a member. Check the Worker log for `email_send_failed` when someone doesn't receive a code.

## Media

| Name | Kind | Value |
| --- | --- | --- |
| `MEDIA_BACKEND` | var | `r2` (default) or `origin`. |
| `MEDIA_ORIGIN_URL` | var | With `origin`: the gateway's bare `https://` origin. |
| `MEDIA_ORIGIN_KEY` | secret | With `origin`: the Worker's Bearer key for the gateway, 32+ random bytes, different from every other key. |
| `MEDIA_ORIGIN_ACCESS` | var | With `origin`: `service-token` (default, required in production) or `none` (loopback only, outside production). |
| `MEDIA_ORIGIN_ACCESS_CLIENT_ID`, `MEDIA_ORIGIN_ACCESS_CLIENT_SECRET` | secrets | With `origin`: a Cloudflare Access service token that lets the Worker through Access in front of the gateway. |

With `r2`, the bucket stays private: no public access and no `r2.dev` URL. With `origin`, audio stays on your own storage behind a small HTTP gateway reached through a Cloudflare Tunnel and Access. That gateway isn't published in this repository yet, so use `r2` for now.

### Downloads

Listeners download whole files before they play them; nothing is streamed. Each download uses a **grant**: a random token bound to one member and one file, valid for 15 minutes (30 minutes when the phone hands the download to its background transfer service). An expired grant is refreshed and the download resumes from the bytes already on the phone. Revoking a member deletes their grants at once.

The media route must never redirect. iPhone background downloads follow redirects without asking the app and may carry the grant to the redirect's target. Keep Redirect Rules, Page Rules and Access policies off the member API host, and check with `node scripts/remote/noRedirectCheck.ts --origin https://<your host>`.

## Admin console

An optional web page on its **own hostname** for invitations, members, books (edit, publish, unpublish), book requests, new-title email announcements and the audit log. Books are still added with the operator.

It is protected twice: Cloudflare Access in front of the hostname, whose signed token the Worker verifies itself on every request, **and** a six-digit code emailed to an active admin member. The session cookie is `__Host-`, HttpOnly, Secure and SameSite=Strict, lasts at most seven days, and every write needs a per-session CSRF token.

| Name | Kind | Value |
| --- | --- | --- |
| `ADMIN_ORIGIN` | var | The console's bare `https://` origin, for example `https://books-admin.example.com`. Must differ from `PUBLIC_ORIGIN`'s host. |
| `ADMIN_ACCESS_TEAM_DOMAIN` | var | Your Zero Trust team domain, `<team>.cloudflareaccess.com`. |
| `ADMIN_ACCESS_AUD` | var | The Access application's Application Audience (AUD) tag, 64 hex characters. |
| `ADMIN_ACCESS` | var | Leave unset in production (`cloudflare-access`). `none` is accepted only for a loopback origin when running locally. |

All unset: there is no admin surface, and every admin path is `404`. To enable it:

1. Make sure your account is an admin: `npm run ops:remote -- member:list --target …`.
2. In Zero Trust → Access → Applications, add a **self-hosted** application for the console hostname (the whole host, no path). Add one **Allow** policy that includes only the admins' email addresses, with an identity provider that verifies email (Cloudflare's one-time PIN works). Copy the AUD tag and your team domain.
3. In `env.production`, add the route `{ "pattern": "books-admin.example.com", "custom_domain": true }` and the three variables. Don't set `ADMIN_ACCESS`.
4. `npm run check`, then `npx wrangler deploy --env production`, and open the console host in a browser.

To switch it off, remove the route and the three variables and deploy. Deleting only the Access application is not enough: the hostname would stay routed (the Worker then refuses every request, but the route remains).

Running it locally, with Access switched off:

```bash
npx wrangler dev --local --ip 127.0.0.1 --port 8797 \
  --var ADMIN_ORIGIN:http://127.0.0.1:8797 --var ADMIN_ACCESS:none
```

Open `http://127.0.0.1:8797/`. Codes go to the local sink (`npm run ops -- dev:codes`).

## Fixed-code sign-in

For a demo server that a reviewer (for example an app store's) must be able to use without an inbox. Set both secrets, or neither:

| Name | Kind | Value |
| --- | --- | --- |
| `REVIEW_SIGNIN_EMAIL` | secret | One lower-case address. |
| `REVIEW_SIGNIN_CODE` | secret | Six random digits (obvious patterns are refused). |

That address then signs in with that code instead of an emailed one, with the usual attempt limits. It works only while the address is an active **listener** or has a pending invitation, never for an admin. Combine it with `EMAIL_TRANSPORT=none` so that nobody else can sign in at all. Revoke the member (`member:revoke`) between reviews.

## Push notifications

New-title push notifications are **off** (`PUSH_DELIVERY=disabled`) and should stay off on self-hosted servers. Push goes through the published app's Expo project, and a production server must authenticate to it with that project's access token, which a self-hosted server doesn't have. The settings exist for completeness: `PUSH_DELIVERY=expo` needs `PUSH_TOKEN_KEY` and `PUSH_TOKEN_KEY_ID` (a separate 32-byte key that encrypts device tokens at rest), `PUBLIC_ORIGIN` and `EXPO_ACCESS_TOKEN`. There is no cron trigger in `wrangler.jsonc`, so the scheduled sender never runs unless one is added.

With push off, new books can still be announced by email from the admin console, to members who left new-title emails switched on.

## Server discovery

Two unauthenticated routes let the app find and describe a server. Neither reads the database or storage.

- `GET /v1/server-info` → `{"service":"phoenix-books","apiVersion":1,"name":"<SERVER_NAME>"}`. The app checks it before saving an address.
- `GET /connect` → a small page with the server's name and address and an **Open in Phoenix Books** button (`phoenixbooks://connect?server=<host>`). Share this link with listeners.
