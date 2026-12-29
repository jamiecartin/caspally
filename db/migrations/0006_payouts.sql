-- Payouts through PayPal Payouts and Stripe Connect, provider status updates, retries,
-- shadow-run tracking and the go-live switch.
--
-- Money only moves from the payout service. A payout row is created when finance approves a run;
-- each try at sending it is a payout_attempt. The idempotency key a provider sees is derived from the
-- payout and the attempt number, and a new attempt is only made once the previous one has definitely
-- failed, so a retry can never pay someone twice.

BEGIN;

-- Platform-wide settings that finance controls. Values are JSON.
--   payout_mode:     "shadow" (Caspally calculates, money is paid the usual way) or "live" (Caspally pays)
--   payouts_paused:  true stops the payout service sending anything until finance resumes it
--   payout_schedule: when each rail is released after approval, for example
--                    {"paypal": {"weekday": 4, "time": "16:00"}, "stripe": {"weekday": 4, "time": "16:00"}} (UTC; 4 = Thursday)
CREATE TABLE platform_settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO platform_settings (key, value, updated_by) VALUES
  ('payout_mode', '"shadow"', 'migration'),
  ('payouts_paused', 'false', 'migration'),
  ('payout_schedule', '{"paypal": {"weekday": 4, "time": "16:00"}, "stripe": {"weekday": 4, "time": "16:00"}}', 'migration');

-- Each run remembers whether it was approved in shadow or live mode.
ALTER TABLE pay_runs ADD COLUMN payout_mode text CHECK (payout_mode IN ('shadow', 'live'));
ALTER TABLE pay_runs ADD COLUMN closed_by text, ADD COLUMN closed_at timestamptz, ADD COLUMN close_note text;

-- Payout statuses:
--   manual        approved in shadow mode; paid outside Caspally
--   queued        waiting for its release time
--   sending       claimed by the payout service; the provider's answer is not yet recorded
--   sent          accepted by the provider, final result pending (PayPal)
--   paid          the provider confirmed the money reached the contractor's account
--   unclaimed     PayPal: no account for the recipient yet; PayPal returns it after 30 days
--   failed        the provider refused it; finance retries once the account is fixed
--   returned      paid, then returned or reversed by the provider
--   carried_over  failed or returned, and finance closed the run without it; can still be retried
--   held          kept back by finance
ALTER TABLE payouts DROP CONSTRAINT payouts_status_check;
ALTER TABLE payouts ADD CONSTRAINT payouts_status_check CHECK (status IN (
  'manual', 'queued', 'sending', 'sent', 'paid', 'unclaimed', 'failed', 'returned', 'carried_over', 'held'));
ALTER TABLE payouts
  ADD COLUMN release_at     timestamptz,
  ADD COLUMN attempts       smallint NOT NULL DEFAULT 0,
  ADD COLUMN failure_code   text,
  ADD COLUMN sent_at        timestamptz,
  ADD COLUMN paid_at        timestamptz,
  ADD COLUMN failed_at      timestamptz,
  ADD COLUMN created_at     timestamptz NOT NULL DEFAULT now();
-- Before this migration Caspally never sent money: runs already approved were paid the usual way.
UPDATE pay_runs SET payout_mode = 'shadow' WHERE approved_calculation_id IS NOT NULL;
UPDATE payouts SET status = 'manual' WHERE status = 'queued';

CREATE INDEX payouts_due ON payouts (release_at) WHERE status = 'queued';
CREATE INDEX payouts_open ON payouts (status, updated_at) WHERE status IN ('sending', 'sent', 'unclaimed');
CREATE INDEX payouts_by_contractor ON payouts (contractor_id, created_at DESC);

-- One row per try. The account and amount are copied at the time of sending.
CREATE TABLE payout_attempts (
  payout_id           text NOT NULL REFERENCES payouts(id),
  attempt             smallint NOT NULL CHECK (attempt > 0),
  rail                text NOT NULL CHECK (rail IN ('paypal', 'stripe')),
  account_ref         text NOT NULL,
  amount_cents        bigint NOT NULL CHECK (amount_cents > 0),
  idempotency_key     text NOT NULL UNIQUE,
  batch_key           text,                             -- PayPal sender_batch_id (ours)
  provider_batch_id   text,                             -- PayPal payout_batch_id (theirs)
  started_at          timestamptz NOT NULL DEFAULT now(),
  outcome             text CHECK (outcome IN ('sent', 'paid', 'unclaimed', 'failed', 'returned')),
  provider_reference  text,                             -- PayPal payout item id or Stripe transfer id
  provider_status     text,
  failure_code        text,
  failure_reason      text,
  finished_at         timestamptz,
  PRIMARY KEY (payout_id, attempt)
);
CREATE INDEX payout_attempts_reference ON payout_attempts (provider_reference);
CREATE INDEX payout_attempts_batch ON payout_attempts (batch_key);

-- Webhook events, kept as received. The provider's event id makes a repeated delivery harmless.
CREATE TABLE provider_events (
  id           text PRIMARY KEY,                       -- "<provider>:<event id>"
  provider     text NOT NULL CHECK (provider IN ('paypal', 'stripe')),
  event_type   text NOT NULL,
  payout_id    text REFERENCES payouts(id),
  received_at  timestamptz NOT NULL DEFAULT now(),
  applied      boolean NOT NULL,
  note         text,
  payload      jsonb NOT NULL
);
CREATE TRIGGER provider_events_append_only BEFORE UPDATE OR DELETE ON provider_events FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- A shadow-run difference finance has explained (for example "manual sheet missed a late approval").
CREATE TABLE shadow_explanations (
  comparison_id  bigint NOT NULL REFERENCES shadow_comparisons(id),
  contractor_id  text NOT NULL,
  explanation    text NOT NULL CHECK (length(btrim(explanation)) > 0),
  explained_by   text NOT NULL,
  explained_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (comparison_id, contractor_id)
);
CREATE TRIGGER shadow_explanations_append_only BEFORE UPDATE OR DELETE ON shadow_explanations FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- Go-live: one person asks, a second person confirms. Kept for good.
CREATE TABLE go_live_requests (
  id            bigserial PRIMARY KEY,
  requested_by  text NOT NULL,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  basis         jsonb NOT NULL,                         -- the shadow runs that met the gate
  note          text,
  confirmed_by  text,
  confirmed_at  timestamptz,
  cancelled_by  text,
  cancelled_at  timestamptz,
  CHECK (confirmed_by IS NULL OR confirmed_by <> requested_by),
  CHECK (confirmed_by IS NULL OR cancelled_by IS NULL)
);
CREATE UNIQUE INDEX go_live_one_open ON go_live_requests ((true)) WHERE confirmed_by IS NULL AND cancelled_by IS NULL;

COMMIT;
