-- Only one token-encryption key may write registrations at a time. A Worker can advance
-- the active writer only when it retains that writer's key; retired keys never become
-- writers again. Markers are domain-separated HMACs, not keys or authentication credentials.
CREATE TABLE push_token_writer (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  active_key TEXT
);
INSERT INTO push_token_writer (id, active_key) VALUES (1, NULL);
CREATE TABLE push_retired_token_keys (
  key_marker TEXT PRIMARY KEY
);

-- Pre-coordination rows might already contain mixed-key duplicates. Require a fresh
-- registration before any of them can receive alerts. No member or book data is removed.
UPDATE push_devices SET fence = NULL;
