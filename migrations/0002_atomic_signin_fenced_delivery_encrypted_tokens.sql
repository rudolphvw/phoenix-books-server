-- 0002: atomic sign-in completion, fenced notification claims, encrypted push tokens.

-- 1. Sign-in: the verification that wins the one-use challenge is recorded on the
--    challenge, and every success write is conditioned on it. sign_in_completions
--    is the transaction guard: its CHECK fails (rolling back the whole D1 batch:
--    consumption, redemption, member, preferences, session) unless a session row
--    for this verification was actually inserted.
ALTER TABLE auth_challenges ADD COLUMN consumed_by TEXT;

CREATE TABLE sign_in_completions (
  verification_id TEXT PRIMARY KEY,
  challenge_id    TEXT NOT NULL UNIQUE,
  member_id       TEXT,
  session_id      TEXT,
  redeemed_invitation_id TEXT,
  created_at      INTEGER NOT NULL,
  CHECK (member_id IS NOT NULL AND session_id IS NOT NULL)
);

-- 2. Notification deliveries: a random fencing token per claim. Completion and
--    invalid-token cleanup require the caller's claim to still be current.
ALTER TABLE notification_deliveries ADD COLUMN claim_token TEXT;

-- 3. Push tokens: replace plaintext storage with an AES-256-GCM envelope plus a
--    keyed fingerprint for uniqueness. SQL cannot encrypt existing rows, and no
--    real provider token has ever been collected (local/test data only), so the
--    old table is dropped: existing local registrations are discarded and apps
--    re-register (they register on every launch after OS permission anyway).
--    Deliveries that reference a discarded device are skipped by the dispatcher.
DROP TABLE push_devices;

CREATE TABLE push_devices (
  id                TEXT PRIMARY KEY,
  member_id         TEXT NOT NULL REFERENCES members (id),
  installation_id   TEXT NOT NULL,
  platform          TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
  provider          TEXT NOT NULL CHECK (provider IN ('expo', 'fcm', 'apns')),
  token_ciphertext  TEXT NOT NULL,                 -- 'v1.<keyId>.<nonce>.<ciphertext+tag>' (base64url)
  token_fingerprint TEXT NOT NULL UNIQUE,          -- HMAC-SHA-256 under a key derived from PUSH_TOKEN_KEY
  key_id            TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  UNIQUE (member_id, installation_id)
);
