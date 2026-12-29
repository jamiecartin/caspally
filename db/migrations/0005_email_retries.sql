-- Email retries: a failed send is tried again with back-off, up to 5 attempts, before it stays failed.

BEGIN;

ALTER TABLE notifications
  ADD COLUMN email_attempts smallint NOT NULL DEFAULT 0,
  ADD COLUMN email_retry_at timestamptz;
DROP INDEX notifications_outbox;
CREATE INDEX notifications_outbox ON notifications (email_status, created_at) WHERE email_status IN ('pending', 'digest', 'failed');

COMMIT;
