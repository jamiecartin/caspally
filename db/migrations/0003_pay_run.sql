-- Weekly pay run, lead confirmation, finance exceptions and holds, batch approval, shadow comparison.
--
-- A run is calculated as often as needed while it is open. Every calculation is stored, unchanged,
-- in run_calculations. Pay lines (the permanent ledger) are written only when finance approves the
-- batch, from the calculation that was approved, and only for contractors who are not held.

BEGIN;

CREATE TABLE run_calculations (
  id                bigserial PRIMARY KEY,
  run_id            text NOT NULL REFERENCES pay_runs(id),
  -- preview: before the review cut-off, for information; official: after the cut-off, the one leads and finance sign.
  kind              text NOT NULL CHECK (kind IN ('preview', 'official')),
  calculated_by     text NOT NULL,                     -- staff id, or 'pay-run-job'
  calculated_at     timestamptz NOT NULL DEFAULT now(),
  engine_version    text NOT NULL,
  input_digest      text NOT NULL,                     -- sha256 of the engine input; equal digests mean equal results
  total_cents       bigint NOT NULL CHECK (total_cents >= 0),
  contractor_count  integer NOT NULL,
  flagged_count     integer NOT NULL,
  result            jsonb NOT NULL                     -- engine result plus per-project statistics
);
CREATE INDEX run_calculations_by_run ON run_calculations (run_id, id DESC);
CREATE TRIGGER run_calculations_append_only BEFORE UPDATE OR DELETE ON run_calculations FOR EACH ROW EXECUTE FUNCTION refuse_change();

ALTER TABLE pay_runs
  ADD COLUMN current_calculation_id bigint REFERENCES run_calculations(id),
  ADD COLUMN approved_calculation_id bigint REFERENCES run_calculations(id),
  ADD COLUMN held_cents bigint,
  ADD COLUMN paid_contractors integer,
  ADD COLUMN held_contractors integer;
ALTER TABLE pay_runs ADD CONSTRAINT pay_runs_approved_calculation
  CHECK ((status IN ('approved', 'paying', 'paid', 'closed')) = (approved_calculation_id IS NOT NULL));

-- A lead's confirmation is for one calculation. If a recalculation changes the project's total, the lead confirms again.
ALTER TABLE project_signoffs
  ADD COLUMN calculation_id bigint NOT NULL REFERENCES run_calculations(id),
  ADD COLUMN note text;

-- Exceptions are regenerated with each calculation; a resolution carries over when the payment is unchanged.
ALTER TABLE run_exceptions
  ADD COLUMN calculation_id bigint REFERENCES run_calculations(id),
  ADD COLUMN payment_cents bigint;
ALTER TABLE run_exceptions DROP CONSTRAINT run_exceptions_flag_code_check;
ALTER TABLE run_exceptions ADD CONSTRAINT run_exceptions_flag_code_check CHECK (flag_code IN (
  'high_hours', 'pay_spike', 'low_activity', 'no_payout_account', 'tax_form_missing', 'pricing_error', 'unknown_contractor',
  'hours_mismatch', 'manual_hold'));
-- Every resolution has a note.
ALTER TABLE run_exceptions ADD CONSTRAINT run_exceptions_note_required
  CHECK (resolution IS NULL OR (note IS NOT NULL AND length(btrim(note)) > 0));
-- Some problems cannot be paid through: no payout account, a pricing error, an unknown contractor, or a manual hold.
ALTER TABLE run_exceptions ADD CONSTRAINT run_exceptions_hold_only
  CHECK (resolution IS DISTINCT FROM 'include' OR flag_code NOT IN ('no_payout_account', 'pricing_error', 'unknown_contractor', 'manual_hold'));
CREATE INDEX run_exceptions_by_run ON run_exceptions (run_id, contractor_id);
-- At most one manual hold per contractor per run.
CREATE UNIQUE INDEX run_exceptions_one_manual_hold ON run_exceptions (run_id, contractor_id) WHERE flag_code = 'manual_hold';

-- Each pay line records the calculation it came from.
ALTER TABLE pay_lines ADD COLUMN calculation_id bigint REFERENCES run_calculations(id);

-- Shadow runs: the totals finance calculated by hand, compared with the engine, per contractor.
CREATE TABLE shadow_comparisons (
  id              bigserial PRIMARY KEY,
  run_id          text NOT NULL REFERENCES pay_runs(id),
  calculation_id  bigint NOT NULL REFERENCES run_calculations(id),
  uploaded_by     text NOT NULL,
  uploaded_at     timestamptz NOT NULL DEFAULT now(),
  source_name     text,
  matches         boolean NOT NULL,
  report          jsonb NOT NULL
);
CREATE TRIGGER shadow_comparisons_append_only BEFORE UPDATE OR DELETE ON shadow_comparisons FOR EACH ROW EXECUTE FUNCTION refuse_change();

CREATE INDEX audit_events_recent ON audit_events (at DESC);

COMMIT;
