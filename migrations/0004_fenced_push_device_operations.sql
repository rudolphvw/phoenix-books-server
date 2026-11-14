-- 0004: durable server-side ordering of push-device mutations.
--
-- Every register or disable is two-phase. A reservation atomically takes the next value of one
-- global sequence and makes it the installation's fence, which cancels every earlier reservation
-- for that installation. The following register/disable commits only while that exact fence is
-- still the installation's newest, unconsumed, unexpired (server clock) reservation, made by the
-- same session. Every statement of the commit batch carries that guard, so a request that is held
-- in the network, retried, or arrives after the app timed out and moved on cannot commit after a
-- newer operation, even across app restarts or a member change on the same installation.
--
-- push_token_fences are tombstones keyed by the keyed HMAC fingerprint (never the token): the
-- newest fence that registered or removed that token. A delayed register from ANOTHER installation
-- (e.g. before a reinstall) carrying an older fence cannot take the token back.
--
-- The installation id is public. Every fenced call must present the device-held proof that the
-- id commits to (installationId = ins_ + first 22 base64url chars of SHA-256 of a domain-separated
-- proof); the server stores no proof and no verifier.

CREATE TABLE push_sequence (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  value INTEGER NOT NULL CHECK (value >= 0)
);
INSERT INTO push_sequence (id, value) VALUES (1, 0);

CREATE TABLE push_installations (
  installation_id TEXT PRIMARY KEY,
  fence INTEGER NOT NULL,
  -- The session holding the open reservation; NULL once consumed by a register/disable.
  reserved_session_id TEXT,
  reserved_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE push_token_fences (
  fingerprint TEXT PRIMARY KEY,
  fence INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX push_token_fences_updated ON push_token_fences (updated_at);
CREATE INDEX push_installations_updated ON push_installations (updated_at);

-- The fence that wrote the row. Rows written by the pre-fencing protocol keep NULL and are not
-- eligible for fan-out or send until the app registers again through the fenced protocol.
ALTER TABLE push_devices ADD COLUMN fence INTEGER;
CREATE INDEX push_devices_installation ON push_devices (installation_id);
