-- Phoenix Books API: initial schema (local candidate; not applied to any remote database).
-- Times are integer milliseconds since the Unix epoch (UTC).
-- Secrets are never stored in plain text: *_hash columns hold SHA-256 (high-entropy
-- tokens) or HMAC-SHA-256 under AUTH_PEPPER (sign-in codes).

CREATE TABLE members (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,              -- normalised, verified at creation
  display_name  TEXT,
  role          TEXT NOT NULL CHECK (role IN ('admin', 'listener')),
  status        TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  created_via   TEXT NOT NULL CHECK (created_via IN ('operator_bootstrap', 'invitation')),
  invitation_id TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  revoked_at    INTEGER
);

-- Member identity is immutable once created. An email change must be an explicit,
-- re-verified flow added by a later migration, never a side effect of sign-in.
CREATE TRIGGER members_identity_immutable
BEFORE UPDATE OF id, email, created_via, invitation_id, created_at ON members
BEGIN
  SELECT RAISE(ABORT, 'member identity is immutable');
END;

CREATE TABLE invitations (
  id                 TEXT PRIMARY KEY,
  email              TEXT NOT NULL,                -- normalised; invitation is bound to it
  token_hash         TEXT NOT NULL UNIQUE,         -- SHA-256 of the invitation token
  role               TEXT NOT NULL DEFAULT 'listener' CHECK (role IN ('listener')),
  invited_by         TEXT,                         -- member id, or NULL for the local operator
  created_at         INTEGER NOT NULL,
  expires_at         INTEGER NOT NULL,
  redeemed_at        INTEGER,
  redeemed_member_id TEXT,
  revoked_at         INTEGER,
  CHECK (expires_at > created_at)
);
CREATE INDEX invitations_email ON invitations (email);

CREATE TABLE auth_challenges (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL,
  code_hash     TEXT NOT NULL,                     -- HMAC(AUTH_PEPPER, id|email|code)
  invitation_id TEXT,                              -- set when the challenge was started with an invitation
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  attempts      INTEGER NOT NULL DEFAULT 0,
  max_attempts  INTEGER NOT NULL,
  consumed_at   INTEGER,
  superseded_at INTEGER
);
CREATE INDEX auth_challenges_email ON auth_challenges (email, created_at);

CREATE TABLE sessions (
  id           TEXT PRIMARY KEY,
  token_hash   TEXT NOT NULL UNIQUE,               -- SHA-256 of the bearer token
  member_id    TEXT NOT NULL REFERENCES members (id),
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  revoked_at   INTEGER
);
CREATE INDEX sessions_member ON sessions (member_id);

-- Fixed-window counters. Keys are HMACs of the subject (email/IP), never raw values.
CREATE TABLE rate_limits (
  key          TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL
);

CREATE TABLE books (
  id           TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  author       TEXT NOT NULL,
  narrator     TEXT NOT NULL DEFAULT '',
  description  TEXT NOT NULL DEFAULT '',
  cover_style  TEXT,                               -- JSON {background, accent, motif}
  duration_sec REAL NOT NULL DEFAULT 0 CHECK (duration_sec >= 0),
  -- draft -> ingesting -> ready -> published (-> unpublished -> published)
  -- ingesting -> failed. Only ready -> published creates a notification.
  status       TEXT NOT NULL CHECK (status IN ('draft', 'ingesting', 'ready', 'failed', 'published', 'unpublished')),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  published_at INTEGER
);
CREATE INDEX books_status_title ON books (status, title COLLATE NOCASE);

CREATE TABLE book_assets (
  id           TEXT PRIMARY KEY,
  book_id      TEXT NOT NULL REFERENCES books (id),
  kind         TEXT NOT NULL CHECK (kind IN ('audio', 'cover')),
  position     INTEGER NOT NULL,
  -- Canonical private object key, generated server-side from ids. Never client input.
  object_key   TEXT NOT NULL UNIQUE CHECK (object_key GLOB 'books/?*/?*' AND object_key NOT LIKE '%..%'),
  content_type TEXT NOT NULL,
  format       TEXT,
  byte_length  INTEGER NOT NULL DEFAULT 0 CHECK (byte_length >= 0),
  duration_sec REAL NOT NULL DEFAULT 0 CHECK (duration_sec >= 0),
  sha256       TEXT,
  status       TEXT NOT NULL CHECK (status IN ('pending', 'uploaded', 'failed')),
  created_at   INTEGER NOT NULL,
  UNIQUE (book_id, kind, position)
);

CREATE TABLE chapters (
  book_id      TEXT NOT NULL REFERENCES books (id),
  id           TEXT NOT NULL,
  asset_id     TEXT NOT NULL REFERENCES book_assets (id),
  position     INTEGER NOT NULL,
  title        TEXT NOT NULL,
  start_sec    REAL NOT NULL CHECK (start_sec >= 0),
  duration_sec REAL NOT NULL CHECK (duration_sec > 0),
  PRIMARY KEY (book_id, id),
  UNIQUE (book_id, position)
);

-- Short-lived, member- and asset-scoped media grants. Usable for many range
-- requests until expiry; every request re-checks membership and publication.
CREATE TABLE media_grants (
  token_hash TEXT PRIMARY KEY,
  member_id  TEXT NOT NULL REFERENCES members (id),
  book_id    TEXT NOT NULL REFERENCES books (id),
  asset_id   TEXT NOT NULL REFERENCES book_assets (id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX media_grants_expiry ON media_grants (expires_at);

CREATE TABLE progress (
  member_id         TEXT NOT NULL REFERENCES members (id),
  book_id           TEXT NOT NULL REFERENCES books (id),
  position_sec      REAL NOT NULL CHECK (position_sec >= 0),
  chapter_id        TEXT,
  rate              REAL NOT NULL,
  finished          INTEGER NOT NULL CHECK (finished IN (0, 1)),
  version           INTEGER NOT NULL CHECK (version >= 1),
  updated_by_device TEXT NOT NULL,
  updated_by_seq    INTEGER NOT NULL,
  recorded_at       TEXT NOT NULL,                 -- device clock, informational only
  updated_at        INTEGER NOT NULL,              -- server clock, informational only
  PRIMARY KEY (member_id, book_id)
);

CREATE TABLE progress_device_seq (
  member_id TEXT NOT NULL,
  book_id   TEXT NOT NULL,
  device_id TEXT NOT NULL,
  last_seq  INTEGER NOT NULL,
  PRIMARY KEY (member_id, book_id, device_id)
);

CREATE TABLE notification_preferences (
  member_id  TEXT PRIMARY KEY REFERENCES members (id),
  new_titles INTEGER NOT NULL CHECK (new_titles IN (0, 1)),
  updated_at INTEGER NOT NULL
);

CREATE TABLE push_devices (
  id              TEXT PRIMARY KEY,
  member_id       TEXT NOT NULL REFERENCES members (id),
  installation_id TEXT NOT NULL,
  platform        TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
  provider        TEXT NOT NULL CHECK (provider IN ('expo', 'fcm', 'apns')),
  token           TEXT NOT NULL UNIQUE,            -- provider push token; never logged
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  UNIQUE (member_id, installation_id)
);

CREATE TABLE notification_events (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('book_published')),
  book_id       TEXT NOT NULL REFERENCES books (id),
  dedupe_key    TEXT NOT NULL UNIQUE,              -- 'book_published:<bookId>': one per book, ever
  status        TEXT NOT NULL CHECK (status IN ('pending', 'fanned_out')),
  created_at    INTEGER NOT NULL,
  fanned_out_at INTEGER
);

CREATE TABLE notification_deliveries (
  id              TEXT PRIMARY KEY,
  event_id        TEXT NOT NULL REFERENCES notification_events (id),
  member_id       TEXT NOT NULL,
  device_id       TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'skipped', 'invalid_token', 'failed')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_result     TEXT,                            -- short code, never a token or provider body
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  UNIQUE (event_id, device_id)
);
CREATE INDEX notification_deliveries_due ON notification_deliveries (status, next_attempt_at);

-- Invitation and membership audit trail. Never contains tokens, codes or push tokens.
CREATE TABLE audit_log (
  id      TEXT PRIMARY KEY,
  at      INTEGER NOT NULL,
  actor   TEXT NOT NULL,                           -- 'operator', 'system' or a member id
  action  TEXT NOT NULL,
  subject TEXT,
  detail  TEXT                                     -- JSON, non-secret
);

-- LOCAL/TEST ONLY sign-in code sink. The Worker refuses to use it unless
-- ENVIRONMENT is local/test AND the request host is loopback; production
-- configuration validation rejects EMAIL_TRANSPORT=local-sink outright.
CREATE TABLE dev_email_sink (
  id         TEXT PRIMARY KEY,
  to_email   TEXT NOT NULL,
  code       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
