-- Payout account import and connect step (Stripe Express, Log in with PayPal),
-- and tax forms collected in the portal.

BEGIN;

-- Every payout account a contractor has had, kept for good. Never bank details: a PayPal payer id or
-- email, or a Stripe connected account id.
CREATE TABLE payout_account_changes (
  id             bigserial PRIMARY KEY,
  contractor_id  text NOT NULL REFERENCES contractors(id),
  rail           text NOT NULL CHECK (rail IN ('paypal', 'stripe')),
  account_ref    text NOT NULL,
  verified       boolean NOT NULL,
  source         text NOT NULL CHECK (source IN ('import', 'stripe_onboarding', 'paypal_login', 'provider_webhook')),
  changed_by     text NOT NULL,
  changed_at     timestamptz NOT NULL DEFAULT now(),
  previous_rail  text,
  previous_ref   text
);
CREATE INDEX payout_account_changes_by_contractor ON payout_account_changes (contractor_id, changed_at DESC);
CREATE TRIGGER payout_account_changes_append_only BEFORE UPDATE OR DELETE ON payout_account_changes FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- One account can only belong to one contractor.
CREATE UNIQUE INDEX contractors_one_payout_account ON contractors (payout_rail, payout_account_ref) WHERE payout_account_ref IS NOT NULL;

-- A connect attempt. The id is the random state value that ties the provider's redirect back to
-- the contractor who started it.
CREATE TABLE onboarding_sessions (
  id             text PRIMARY KEY,
  contractor_id  text NOT NULL REFERENCES contractors(id),
  rail           text NOT NULL CHECK (rail IN ('paypal', 'stripe')),
  account_ref    text,                                 -- Stripe: the Express account being set up
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  completed_at   timestamptz,
  outcome        text
);
CREATE INDEX onboarding_sessions_by_contractor ON onboarding_sessions (contractor_id, created_at DESC);
CREATE INDEX onboarding_sessions_account ON onboarding_sessions (account_ref) WHERE account_ref IS NOT NULL;

-- Tax forms. The tax id is encrypted (AES-256-GCM) with a key the database never sees; only its
-- last 4 digits are stored in clear. A new submission supersedes the previous one.
CREATE TABLE tax_forms (
  id               bigserial PRIMARY KEY,
  contractor_id    text NOT NULL REFERENCES contractors(id),
  form_type        text NOT NULL CHECK (form_type IN ('W-9', 'W-8BEN')),
  status           text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'rejected', 'superseded')),
  legal_name       text NOT NULL,
  data             jsonb NOT NULL,                     -- the form's other fields; never the tax id
  tin_kind         text NOT NULL CHECK (tin_kind IN ('ssn', 'itin', 'ein', 'foreign', 'none')),
  tin_last4        text,
  tin_ciphertext   text,
  tin_key_id       text,
  signature_name   text NOT NULL,
  signed_on        date NOT NULL,
  submitted_at     timestamptz NOT NULL DEFAULT now(),
  rejected_by      text,
  rejected_at      timestamptz,
  reject_reason    text,
  superseded_at    timestamptz,
  CHECK ((tin_ciphertext IS NULL) = (tin_kind = 'none')),
  CHECK ((tin_ciphertext IS NULL) = (tin_key_id IS NULL)),
  CHECK (status <> 'rejected' OR (rejected_by IS NOT NULL AND length(btrim(reject_reason)) > 0))
);
CREATE INDEX tax_forms_by_contractor ON tax_forms (contractor_id, submitted_at DESC);
CREATE UNIQUE INDEX tax_forms_one_current ON tax_forms (contractor_id) WHERE status = 'submitted';

COMMIT;
