-- 0007: the private admin web console (docs/configuration.md#admin-console).
-- Additive only: no existing column or row is changed or removed. Times are integer ms (UTC).
-- Nothing here is used unless ADMIN_ORIGIN and the Cloudflare Access settings are configured.

-- 1. Admin sign-in codes. Deliberately a SEPARATE table from auth_challenges, and the code
--    HMAC is domain-separated ('admin-otp|...'), so a member sign-in code can never complete
--    an admin sign-in and an admin code can never mint a member session.
CREATE TABLE admin_auth_challenges (
  id            TEXT PRIMARY KEY,                  -- achl_...
  member_id     TEXT NOT NULL REFERENCES members (id),
  email         TEXT NOT NULL,                     -- normalised; the admin's member email
  code_hash     TEXT NOT NULL,                     -- HMAC(AUTH_PEPPER, 'admin-otp|' || id || '|' || email || '|' || code)
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  attempts      INTEGER NOT NULL DEFAULT 0,
  max_attempts  INTEGER NOT NULL,
  consumed_at   INTEGER,
  consumed_by   TEXT,                              -- the verification that won the one-use code
  superseded_at INTEGER
);
CREATE INDEX admin_auth_challenges_email ON admin_auth_challenges (email, created_at);

-- 2. Admin console sessions (cookie). Only the SHA-256 of the random token is stored. The
--    CSRF token is derived (HMAC under AUTH_PEPPER of the session id and token hash), so it is
--    not stored at all. Each session is bound to the admin's email at creation; every request
--    re-checks that the member is still an active admin with that email.
CREATE TABLE admin_sessions (
  id           TEXT PRIMARY KEY,                   -- ases_...
  token_hash   TEXT NOT NULL UNIQUE,
  member_id    TEXT NOT NULL REFERENCES members (id),
  email        TEXT NOT NULL,
  challenge_id TEXT NOT NULL UNIQUE,               -- one session per consumed code
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,                   -- absolute lifetime, never extended
  last_seen_at INTEGER NOT NULL,
  revoked_at   INTEGER
);
CREATE INDEX admin_sessions_member ON admin_sessions (member_id);

-- Transaction guard for admin sign-in completion (same pattern as sign_in_completions): the
-- CHECK fails, rolling back the whole D1 batch (code consumption, session, audit), unless the
-- session for this verification was actually inserted.
CREATE TABLE admin_sign_in_completions (
  verification_id TEXT PRIMARY KEY,
  challenge_id    TEXT NOT NULL UNIQUE,
  session_id      TEXT,
  created_at      INTEGER NOT NULL,
  CHECK (session_id IS NOT NULL)
);

-- 3. Member preference for the "new in the library" digest email (default on). Exposed
--    additively as newTitlesEmail in GET/PUT /v1/me/notification-preferences.
ALTER TABLE notification_preferences ADD COLUMN new_titles_email INTEGER NOT NULL DEFAULT 1 CHECK (new_titles_email IN (0, 1));

-- 4. Email announcements of published books ("notify people").
CREATE TABLE announcements (
  id              TEXT PRIMARY KEY,                -- ann_...
  created_by      TEXT NOT NULL,                   -- admin member id
  created_at      INTEGER NOT NULL,
  book_ids        TEXT NOT NULL,                   -- JSON array of book ids, in digest order
  recipient_count INTEGER NOT NULL CHECK (recipient_count >= 0),
  completed_at    INTEGER                          -- set once no recipient is pending or sending
);

-- A book is announced by email at most once, ever: the primary key claims it.
CREATE TABLE announcement_books (
  book_id         TEXT PRIMARY KEY REFERENCES books (id),
  announcement_id TEXT NOT NULL REFERENCES announcements (id),
  position        INTEGER NOT NULL,
  created_at      INTEGER NOT NULL
);
CREATE INDEX announcement_books_announcement ON announcement_books (announcement_id, position);

-- One row per member snapshotted when the announcement was created. A send claims a row with
-- a random claim token (fencing), so two tabs or retries cannot send the same row twice; a
-- claim older than the lease may be re-taken (the provider idempotency key covers that).
CREATE TABLE announcement_recipients (
  announcement_id TEXT NOT NULL REFERENCES announcements (id),
  member_id       TEXT NOT NULL REFERENCES members (id),
  status          TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'skipped')),
  claim_token     TEXT,
  claimed_at      INTEGER,
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_result     TEXT,                            -- short allowlisted code, never a provider body
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (announcement_id, member_id)
);
CREATE INDEX announcement_recipients_status ON announcement_recipients (announcement_id, status);

-- Each (member, book) pair is emailed at most once across all announcements.
CREATE TABLE member_book_announcements (
  member_id       TEXT NOT NULL REFERENCES members (id),
  book_id         TEXT NOT NULL REFERENCES books (id),
  announcement_id TEXT NOT NULL REFERENCES announcements (id),
  sent_at         INTEGER NOT NULL,
  PRIMARY KEY (member_id, book_id)
);

-- 5. Console email budget per UTC day (invitation and announcement emails; sign-in codes are
--    not counted here). Reserved atomically BEFORE each provider call; never refunded.
CREATE TABLE admin_email_quota (
  day   TEXT PRIMARY KEY,                          -- 'YYYY-MM-DD' (UTC)
  count INTEGER NOT NULL CHECK (count >= 0)
);

-- 6. LOCAL/TEST ONLY sink for console emails (admin codes, invitations, announcements), the
--    counterpart of dev_email_sink. Used only with EMAIL_TRANSPORT=local-sink, which the Worker
--    honours only outside production for loopback hosts and which production refuses outright.
CREATE TABLE dev_email_outbox (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  to_email   TEXT NOT NULL,
  subject    TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
