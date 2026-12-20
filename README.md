# Phoenix Books server

The library server for [Phoenix Books](#the-app), an audiobook player for private libraries. Run one for your family or friends: you invite listeners by email, they type your server's address into the app, sign in with a one-time code, and download books to listen offline.

It runs entirely on Cloudflare's developer platform:

| Part | Cloudflare product | Holds |
| --- | --- | --- |
| API | Workers | Sign-in, catalogue, download grants, book requests, account deletion |
| Database | D1 | Members, invitations, sessions, the catalogue, audit log |
| Audio and covers | R2 (private bucket) | Book files, served only through short-lived download grants |
| Sign-in email | Resend or Cloudflare Email Service | Six-digit sign-in codes and invitations |
| Admin console (optional) | Workers + Cloudflare Access | A web page for invitations, members, books, requests and announcements |

A small family library usually fits within Cloudflare's free allowances. Check current [Workers](https://developers.cloudflare.com/workers/platform/pricing/), [D1](https://developers.cloudflare.com/d1/platform/pricing/) and [R2](https://developers.cloudflare.com/r2/pricing/) pricing for your size.

## Try it locally

Node 22.18 or newer. Nothing here touches your Cloudflare account.

```bash
npm ci
npm run setup:local          # writes .dev.vars with fresh random local secrets
npm run db:migrate:local
npm run ops -- admin:bootstrap --email you@example.com
npm run ops -- book:sample   # two short CC0 sample books
npm run ops -- book:list     # then: npm run ops -- book:publish --id <id>
npm run dev                  # http://127.0.0.1:8787
```

Locally, sign-in codes go to a sink instead of email: `npm run ops -- dev:codes`.

## Run your own

Follow [docs/self-hosting.md](docs/self-hosting.md). In short: create a D1 database and an R2 bucket, fill in `env.production` in `wrangler.jsonc`, set two secrets, apply the migrations, deploy, then use the remote operator (`npm run ops:remote`) to create your admin account, invite listeners and upload books.

Every setting is described in [docs/configuration.md](docs/configuration.md).

## Checks

```bash
npm run check   # typecheck, Worker tests (real local D1/R2 in workerd), operator tests, deploy dry run
```

## The app

Phoenix Books for iPhone and Android connects to any Phoenix Books server: the listener enters the server's address (for example `books.example.com`), or opens the `https://<your host>/connect` page on their phone. The app keeps listening position, bookmarks and imported books on the phone; the server never receives them.

## What is not here yet

- **Book preparation toolkit.** Books are added from a manifest that lists each audio file with its size, SHA-256, duration and chapters ([format](docs/self-hosting.md#adding-books)). A tool that builds manifests and covers from a folder of MP3/M4B files will follow.
- **Home storage gateway.** The Worker can read audio from a private HTTP gateway in front of your own storage (`MEDIA_BACKEND=origin`) instead of R2. The gateway itself is not published yet, so use R2.

## Licence

The server code is available under the [MIT License](LICENSE). The [sample manifest](samples/manifest.json) records the CC0 dedication for the original sample text and how the audio was generated. Only upload recordings, artwork and other material you have permission to share.
