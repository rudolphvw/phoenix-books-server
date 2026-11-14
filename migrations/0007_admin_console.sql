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

-- One row per member snapshotted when the announcement was created. A send claims rows with a
-- random claim token (fencing), so two tabs or retries cannot send the same row twice. Before
-- the provider call the attempt's start is recorded (attempt_started_at, fenced on the claim,
-- in the same transaction that takes one unit of the CURRENT UTC day's email budget). No
-- message content is ever stored: a later attempt always uses current titles and eligibility.
--   accepted              -> 'sent'
--   definitely refused    -> 'failed' (retryable only by the admin, as a fresh attempt)
--   anything else         -> 'unknown' (never retried automatically; the admin marks it
--                            delivered or deliberately resends it, a possible duplicate)
-- A row left 'sending' after its lease with attempt_started_at set (the Worker stopped after
-- starting the attempt) becomes 'unknown'; without it, it is simply claimed again.
CREATE TABLE announcement_recipients (
  announcement_id    TEXT NOT NULL REFERENCES announcements (id),
  member_id          TEXT NOT NULL REFERENCES members (id),
  status             TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'skipped', 'unknown')),
  claim_token        TEXT,
  claimed_at         INTEGER,
  attempts           INTEGER NOT NULL DEFAULT 0,
  attempt_started_at INTEGER,                        -- set before the provider call; cleared when a new attempt is allowed
  last_result        TEXT,                           -- short allowlisted code, never a provider body
  updated_at         INTEGER NOT NULL,
  PRIMARY KEY (announcement_id, member_id)
);
CREATE INDEX announcement_recipients_status ON announcement_recipients (announcement_id, status);

-- The delivery ledger: each (member, book) pair is emailed at most once across all
-- announcements. A row is written as 'attempted' in the same transaction that starts the
-- provider attempt, becomes 'delivered' when the provider accepts (or the admin marks an
-- unknown outcome delivered), and is removed only when the provider definitely refused the
-- message or the admin deliberately resends. Any row, attempted or delivered, excludes that
-- book from every later automatic email to that member.
CREATE TABLE member_book_announcements (
  member_id       TEXT NOT NULL REFERENCES members (id),
  book_id         TEXT NOT NULL REFERENCES books (id),
  announcement_id TEXT NOT NULL REFERENCES announcements (id),
  state           TEXT NOT NULL CHECK (state IN ('attempted', 'delivered')),
  recorded_at     INTEGER NOT NULL,
  PRIMARY KEY (member_id, book_id)
);
CREATE INDEX member_book_announcements_announcement ON member_book_announcements (announcement_id, member_id);

-- 5. Console email budget per UTC day (invitation and announcement emails; sign-in codes are
--    not counted here). One unit is taken for the CURRENT UTC day atomically with recording
--    each provider attempt's start, immediately before the call; never refunded.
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

-- 7. Console sessions cannot outlive a role or status change. Any change of a member's role or
--    status (console, operator CLI or any later path) revokes that member's open console sessions
--    in the same statement and transaction, so a demoted or revoked admin who is later promoted
--    or reinstated must sign in again; an old session can never become valid again.
CREATE TRIGGER admin_sessions_end_on_role_or_status_change
AFTER UPDATE OF role, status ON members
WHEN OLD.role IS NOT NEW.role OR OLD.status IS NOT NEW.status
BEGIN
  UPDATE admin_sessions
     SET revoked_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
   WHERE member_id = NEW.id AND revoked_at IS NULL;
END;
