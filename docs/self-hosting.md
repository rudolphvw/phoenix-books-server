# Running your own Phoenix Books server

This guide sets up a server on your own Cloudflare account, with audio stored in a private R2 bucket. It takes about an hour, most of it waiting for DNS and email verification.

You need:

- A Cloudflare account, and a domain whose DNS is on Cloudflare (an **active** zone). The server gets a host on it, such as `books.example.com`.
- R2 enabled on the account (dashboard → R2). Cloudflare asks for a payment method even for the free allowance.
- Node 22.18 or newer, and this repository with `npm ci` run.
- For sign-in email: a [Resend](https://resend.com) account with your sending domain verified, or Cloudflare Email Service (see [email](configuration.md#email)).

Run every command from the repository root. Wrangler is pinned in `package.json`; use it through `npx wrangler` so the version matches the one the operator was tested with.

## 1. Log in and create the database and bucket

```bash
npx wrangler login
npx wrangler whoami                          # note the account name and account ID
npx wrangler d1 create phoenix-books         # note the database_id it prints
npx wrangler r2 bucket create phoenix-books-media
```

Don't pass `--update-config` to `d1 create`; you'll put the ID in `wrangler.jsonc` yourself.

## 2. Fill in `wrangler.jsonc`

Edit `env.production`. Every value marked `EDIT` must change:

| Field | Value |
| --- | --- |
| `account_id` | Your account ID from `wrangler whoami` |
| `routes[0].pattern` | The host listeners will type, for example `books.example.com` |
| `vars.PUBLIC_ORIGIN` | `https://` plus that host |
| `vars.EMAIL_FROM` | A sender address on your verified email domain |
| `vars.SERVER_NAME` | The name the app shows for your server (1 to 80 characters) |
| `d1_databases[0].database_id` | The ID printed by `d1 create` |
| `r2_buckets[0].bucket_name` | Only if you named the bucket something other than `phoenix-books-media` |

Then run `npm run check`: it type-checks, runs the tests and bundles your production configuration without deploying it.

## 3. Set the secrets

Secrets go to Cloudflare through stdin, never as command-line arguments or files in the repository.

```bash
# Required: the key that protects sign-in codes, sessions and download grants (32 random bytes).
node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64url"))' \
  | npx wrangler secret put AUTH_PEPPER --env production

# With EMAIL_TRANSPORT=resend: a sending-only API key restricted to your domain.
npx wrangler secret put RESEND_API_KEY --env production    # paste the re_... key when asked
```

You don't need to keep a copy. If `AUTH_PEPPER` is ever replaced, current sign-ins, codes and download grants stop working and listeners sign in again.

## 4. Create the tables and deploy

Apply the migrations **before** the first deploy, and before every deploy that adds a migration.

```bash
npx wrangler d1 migrations apply DB --env production --remote
npx wrangler deploy --env production
curl -s https://books.example.com/v1/server-info
# {"service":"phoenix-books","apiVersion":1,"name":"<your SERVER_NAME>"}
```

If every route answers `503`, the configuration was refused. `npx wrangler tail --env production` shows which setting is wrong (values are never logged).

**Don't add redirect rules to this host** (Redirect Rules, Page Rules, an "Always use HTTPS" exception that redirects, or an Access policy). iPhone background downloads follow redirects and can carry the download grant with them. `node scripts/remote/noRedirectCheck.ts --origin https://books.example.com` checks this without credentials; run it after changing anything on the zone.

## 5. The remote operator

`npm run ops:remote` manages a deployed server from your computer: the first admin, invitations, members and books. Before each command it checks your Wrangler login against a **target file** that pins exactly which account, zone, database and bucket it may touch, so a typo can't reach a different database.

Copy [`operator-target.example.json`](../operator-target.example.json) somewhere private (outside the repository), fill it in and make it readable only by you:

| Field | Where to find it |
| --- | --- |
| `accountId`, `accountName` | `npx wrangler whoami` (the name exactly as shown) |
| `zoneName`, `zoneId` | The domain's Overview page in the dashboard (API section, right-hand column) |
| `hostname` | The host from `routes` |
| `databaseName`, `databaseId` | From `d1 create` |
| `bucketName` | Your R2 bucket. Leave `mediaOrigin` as `null` |

```bash
chmod 600 ~/phoenix-books-target.json
npm run ops:remote -- help
npm run ops:remote -- preflight --target ~/phoenix-books-target.json
npm run ops:remote -- admin:bootstrap --target ~/phoenix-books-target.json --email you@example.com
```

The operator never migrates, deletes or runs raw SQL. Write commands say `WRITES to the remote database of <host>` before they run. If a command stops before the database opens, it prints "Nothing was changed".

## 6. Invite listeners

```bash
npm run ops:remote -- invite:create --target ~/phoenix-books-target.json --email friend@example.com --token-file ~/invite-friend.txt
```

The invitation code is shown once: written to a new private file, or printed only when the output is a terminal. Only a hash is stored, so a lost code means revoking it (`invite:revoke`) and inviting again. Send the listener:

1. the server address (`books.example.com`), or the link `https://books.example.com/connect`, which opens the app with the address filled in;
2. the invitation code, to paste on their first sign-in with **First sign-in with an invitation** switched on.

They sign in with their email address and a six-digit code the server emails them. The [admin console](configuration.md#admin-console) can create and email invitations for you instead.

## Adding books

Books are uploaded from a **manifest**: a JSON file that lists each book, its audio files in playback order and their chapters. The upload checks every file against its declared size and SHA-256 before contacting Cloudflare, uploads to R2, verifies, and leaves the book `ready`. Publishing is a separate step.

```bash
npm run ops:remote -- book:upload-r2 --target ~/phoenix-books-target.json --manifest ~/books/manifest.json --root ~/books
npm run ops:remote -- book:list --target ~/phoenix-books-target.json
npm run ops:remote -- book:publish --target ~/phoenix-books-target.json --id quiet-harbour-notes
```

[`samples/manifest.json`](../samples/manifest.json) is a complete example. The fields the server uses:

```jsonc
{
  "books": [
    {
      "id": "quiet-harbour-notes",          // letters, digits, - and _, up to 64; unique per server
      "title": "Notes from a Quiet Harbour",  // 1 to 300 characters
      "author": "A. Writer",                  // 1 to 300
      "narrator": "A. Reader",                // optional, up to 300
      "description": "…",                     // optional, up to 5,000
      "coverImage": {                         // optional: JPEG, PNG or WebP
        "id": "quiet-harbour-cover", "contentType": "image/jpeg",
        "bytes": 48213, "sha256": "<64 hex>", "file": "covers/quiet-harbour.jpg"
      },
      "assets": [                             // 1 to 500 audio files, in playback order
        {
          "id": "harbour-book",               // unique per server
          "file": "audio/harbour-book.m4b",   // relative to --root; symlinks are refused
          "format": "m4b",                    // "mp3" or "m4b"
          "durationSec": 64.785,
          "bytes": 450283,
          "sha256": "<64 hex>",
          "chapters": [                       // at least one per file; times within this file
            { "id": "harbour-ch1", "title": "Morning Ropes", "startSec": 0, "durationSec": 23.128 }
          ]
        }
      ]
    }
  ]
}
```

`ffprobe -show_format -show_chapters <file>` gives the duration and any embedded chapters, and `sha256sum` (or `shasum -a 256`) the hash. A single file larger than 95 MiB must be split first: uploads go through the Workers request-body limit. Only upload books you have the right to share with your listeners.

## Account deletion

Listeners delete their own account in the app (**Profile → Account → Delete account**), which calls `DELETE /v1/me` with the body `{"confirm":"DELETE"}`. In one transaction the server deletes the member, their sessions, download grants, invitations, requests and notification settings. The audit log keeps only the member's random ID. The last remaining admin can't delete their own account.

If someone can't open the app, `member:revoke` ends their access at once (sessions and download grants are removed). There is no operator command yet that deletes another member's data.

## Updating

```bash
git pull && npm ci && npm run check
npx wrangler d1 migrations apply DB --env production --remote   # when new migrations arrived
npx wrangler deploy --env production
```

Always apply migrations first: a new Worker version may read columns they add.
