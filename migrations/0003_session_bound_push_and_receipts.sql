-- 0003: session-bound push registrations and Expo push receipt tracking.

-- 1. A push registration is bound to the session that created it. Fan-out and the
--    send-time re-check require that session to be unrevoked and unexpired, so a
--    registration left behind by a server sign-out (or sign-out everywhere, or
--    session expiry) stops being eligible without any client call. Rows without a
--    session (created before this migration; local/test data only) are ineligible
--    until the app registers again. registration_id changes on every upsert, so a
--    late DELETE from an older client operation cannot remove a newer registration.
ALTER TABLE push_devices ADD COLUMN session_id TEXT;
ALTER TABLE push_devices ADD COLUMN registration_id TEXT;
CREATE INDEX push_devices_session ON push_devices (session_id);

-- 2. Provider acceptance is not delivery. For providers with receipts (Expo), a
--    delivery whose ticket was accepted stays status 'sent' (= accepted by the
--    provider) with receipt_status 'pending' and the ticket id; a later receipt
--    check records 'ok' (handed to APNs/FCM; still NOT proof the phone showed it),
--    'error' (with a short code in last_result) or 'unknown' (no receipt within
--    the provider's retention window). ticket_fingerprint is the token fingerprint
--    the ticket was issued for: a DeviceNotRegistered receipt removes the device
--    only while it still holds that exact token. Receipt checks reuse claim_token
--    as their fencing token.
ALTER TABLE notification_deliveries ADD COLUMN provider_ticket TEXT;
ALTER TABLE notification_deliveries ADD COLUMN ticket_fingerprint TEXT;
ALTER TABLE notification_deliveries ADD COLUMN accepted_at INTEGER;
ALTER TABLE notification_deliveries ADD COLUMN receipt_status TEXT CHECK (receipt_status IS NULL OR receipt_status IN ('pending', 'ok', 'error', 'unknown'));
ALTER TABLE notification_deliveries ADD COLUMN receipt_check_at INTEGER;
ALTER TABLE notification_deliveries ADD COLUMN receipt_attempts INTEGER NOT NULL DEFAULT 0;
CREATE INDEX notification_deliveries_receipts ON notification_deliveries (receipt_status, receipt_check_at);
