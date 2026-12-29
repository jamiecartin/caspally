-- Caspally initial schema (PostgreSQL 16+).
-- Money is bigint cents (USD). Time is timestamptz in UTC and whole seconds.
-- Pay lines, review decisions and audit events are append-only: triggers refuse UPDATE and DELETE.

BEGIN;

CREATE TABLE contractors (
  id                    text PRIMARY KEY,
  display_name          text NOT NULL,
  country_code          char(2) NOT NULL,             -- ISO 3166-1 alpha-2; drives privacy and tax rules
  status                text NOT NULL DEFAULT 'onboarding'
                        CHECK (status IN ('onboarding', 'active', 'paused', 'offboarded')),
  payout_rail           text CHECK (payout_rail IN ('paypal', 'stripe')),
  payout_account_ref    text,                         -- provider's account id only; never bank details
  payout_verified_at    timestamptz,
  tax_form_type         text CHECK (tax_form_type IN ('W-9', 'W-8BEN', 'local')),
  tax_form_received_at  timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  CHECK ((payout_rail IS NULL) = (payout_account_ref IS NULL))
);

CREATE TABLE projects (
  id                          text PRIMARY KEY,
  name                        text NOT NULL,
  work_description            text NOT NULL,
  lead_user_id                text NOT NULL,
  auto_approve_score          smallint NOT NULL CHECK (auto_approve_score BETWEEN 0 AND 100),
  spot_check_percent          smallint NOT NULL CHECK (spot_check_percent BETWEEN 0 AND 100),
  escalate_after_days         smallint NOT NULL CHECK (escalate_after_days >= 1),
  screenshot_window_minutes   smallint NOT NULL DEFAULT 5 CHECK (screenshot_window_minutes BETWEEN 1 AND 5),
  screenshot_retention_days   smallint NOT NULL DEFAULT 90 CHECK (screenshot_retention_days >= 1),
  pay_terms_signed_off_by     text,
  pay_terms_signed_off_at     timestamptz,
  created_at                  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE project_members (
  project_id    text NOT NULL REFERENCES projects(id),
  contractor_id text NOT NULL REFERENCES contractors(id),
  joined_at     timestamptz NOT NULL DEFAULT now(),
  left_at       timestamptz,
  PRIMARY KEY (project_id, contractor_id)
);

-- Pay terms. A row is never edited once a pay line uses it; a change is a new version.
CREATE TABLE rate_versions (
  id                text PRIMARY KEY,
  project_id        text NOT NULL REFERENCES projects(id),
  contractor_id     text REFERENCES contractors(id),   -- set for a per-contractor override
  pay_model         text NOT NULL CHECK (pay_model IN ('hourly', 'per_task', 'hybrid')),
  hourly_cents      bigint CHECK (hourly_cents >= 0),
  per_task_cents    bigint CHECK (per_task_cents >= 0),
  guaranteed_cents  bigint CHECK (guaranteed_cents >= 0),
  effective_from    timestamptz NOT NULL,
  effective_to      timestamptz,
  approved_by       text NOT NULL,                     -- rate changes need a second person
  created_by        text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (effective_to IS NULL OR effective_to > effective_from),
  CHECK (approved_by <> created_by),
  CHECK (
    (pay_model = 'hourly'   AND hourly_cents IS NOT NULL AND per_task_cents IS NULL AND guaranteed_cents IS NULL) OR
    (pay_model = 'per_task' AND per_task_cents IS NOT NULL AND hourly_cents IS NULL AND guaranteed_cents IS NULL) OR
    (pay_model = 'hybrid'   AND guaranteed_cents IS NOT NULL AND hourly_cents IS NOT NULL AND per_task_cents IS NULL)
  )
);
CREATE INDEX rate_versions_lookup ON rate_versions (project_id, contractor_id, effective_from);

CREATE TABLE tasks (
  id              text PRIMARY KEY,
  project_id      text NOT NULL REFERENCES projects(id),
  contractor_id   text NOT NULL REFERENCES contractors(id),
  submitted_at    timestamptz NOT NULL,
  output_ref      text,
  auto_qa_score   smallint CHECK (auto_qa_score BETWEEN 0 AND 100),
  paid_in_run_id  text,                                -- set once settled; see trigger below
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tasks_by_contractor ON tasks (contractor_id, submitted_at);
CREATE INDEX tasks_unpaid ON tasks (project_id) WHERE paid_in_run_id IS NULL;

CREATE TABLE work_sessions (
  id                text PRIMARY KEY,
  task_id           text NOT NULL REFERENCES tasks(id),
  contractor_id     text NOT NULL REFERENCES contractors(id),
  started_at        timestamptz NOT NULL,
  ended_at          timestamptz NOT NULL,
  tracked_seconds   integer NOT NULL CHECK (tracked_seconds >= 0),
  idle_discarded_seconds integer NOT NULL DEFAULT 0 CHECK (idle_discarded_seconds >= 0),
  device_id         text NOT NULL,
  device_signature  text NOT NULL,                     -- tracker signs every record
  source            text NOT NULL DEFAULT 'caspally' CHECK (source IN ('caspally', 'hubstaff_import')),
  CHECK (ended_at > started_at),
  CHECK (tracked_seconds <= EXTRACT(EPOCH FROM (ended_at - started_at)))
);
CREATE INDEX work_sessions_by_contractor ON work_sessions (contractor_id, started_at);

-- One row per 10-minute block: activity percent and the screenshot taken at a random moment.
CREATE TABLE activity_blocks (
  session_id        text NOT NULL REFERENCES work_sessions(id),
  block_start       timestamptz NOT NULL,
  activity_percent  smallint NOT NULL CHECK (activity_percent BETWEEN 0 AND 100),
  PRIMARY KEY (session_id, block_start)
);

CREATE TABLE screenshots (
  id                text PRIMARY KEY,
  session_id        text NOT NULL REFERENCES work_sessions(id),
  captured_at       timestamptz NOT NULL,
  storage_key       text NOT NULL,                     -- private bucket; served via short-lived links
  blurred           boolean NOT NULL DEFAULT false,
  deleted_by_contractor_at timestamptz,
  delete_reason     text,
  expires_at        timestamptz NOT NULL                -- retention job deletes the object and the row
);
CREATE INDEX screenshots_expiry ON screenshots (expires_at);

-- Review decisions are append-only. The latest row per task counts. No decision can be added once the task is paid.
CREATE TABLE review_decisions (
  id            bigserial PRIMARY KEY,
  task_id       text NOT NULL REFERENCES tasks(id),
  decision      text NOT NULL CHECK (decision IN ('auto_approved', 'approved', 'rejected')),
  reviewer_id   text NOT NULL,                         -- 'auto-qa' for automatic decisions
  reason_code   text,
  note          text,
  decided_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (decision <> 'rejected' OR reason_code IS NOT NULL)
);
CREATE INDEX review_decisions_latest ON review_decisions (task_id, decided_at DESC);

CREATE TABLE bonus_rules (
  id              text PRIMARY KEY,
  project_id      text NOT NULL REFERENCES projects(id),
  template        text NOT NULL CHECK (template IN ('hourly_uplift', 'window_multiplier', 'task_count', 'quality', 'one_time')),
  params          jsonb NOT NULL,                      -- validated by the pay engine
  starts_at       timestamptz NOT NULL,
  ends_at         timestamptz NOT NULL,
  cap_cents       bigint CHECK (cap_cents >= 0),
  reason          text NOT NULL,
  status          text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'declined', 'ended')),
  requested_by    text NOT NULL,
  requested_at    timestamptz NOT NULL DEFAULT now(),
  decided_by      text,
  decided_at      timestamptz,
  decision_note   text,
  CHECK (ends_at > starts_at),
  CHECK ((status IN ('approved', 'declined')) = (decided_by IS NOT NULL)),
  CHECK (decided_by IS NULL OR decided_by <> requested_by)
);

CREATE TABLE pay_runs (
  id              text PRIMARY KEY,                    -- e.g. 2026-W51
  period_start    timestamptz NOT NULL UNIQUE,         -- Monday 00:00 UTC
  cutoff          timestamptz NOT NULL,                -- Tuesday 23:59:59 UTC the following week
  status          text NOT NULL DEFAULT 'open'
                  CHECK (status IN ('open', 'calculated', 'approved', 'paying', 'paid', 'closed')),
  engine_version  text,
  total_cents     bigint,
  approved_by     text,
  approved_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (cutoff > period_start),
  CHECK ((status IN ('approved', 'paying', 'paid', 'closed')) = (approved_by IS NOT NULL))
);

ALTER TABLE tasks ADD CONSTRAINT tasks_paid_in_run_fk FOREIGN KEY (paid_in_run_id) REFERENCES pay_runs(id);

-- Each project lead confirms their project's total for a run. A new confirmation replaces the old one.
CREATE TABLE project_signoffs (
  run_id          text NOT NULL REFERENCES pay_runs(id),
  project_id      text NOT NULL REFERENCES projects(id),
  confirmed_by    text NOT NULL,
  confirmed_cents bigint NOT NULL,
  confirmed_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, project_id)
);

CREATE TABLE pay_lines (
  id                bigserial PRIMARY KEY,
  run_id            text NOT NULL REFERENCES pay_runs(id),
  contractor_id     text NOT NULL REFERENCES contractors(id),
  project_id        text NOT NULL REFERENCES projects(id),
  line_type         text NOT NULL CHECK (line_type IN ('work', 'guaranteed', 'bonus', 'adjustment')),
  amount_cents      bigint NOT NULL CHECK (amount_cents > 0),  -- no negative lines: paid errors are absorbed
  task_id           text REFERENCES tasks(id),
  rate_version_id   text REFERENCES rate_versions(id),
  bonus_rule_id     text REFERENCES bonus_rules(id),
  detail            text NOT NULL,
  adjustment_reason text,
  adjustment_approved_by text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (line_type <> 'bonus' OR bonus_rule_id IS NOT NULL),
  CHECK (line_type NOT IN ('work', 'guaranteed') OR (task_id IS NOT NULL AND rate_version_id IS NOT NULL)),
  CHECK (line_type <> 'adjustment' OR (adjustment_reason IS NOT NULL AND adjustment_approved_by IS NOT NULL))
);
CREATE INDEX pay_lines_by_run ON pay_lines (run_id, contractor_id);

CREATE TABLE run_exceptions (
  id              bigserial PRIMARY KEY,
  run_id          text NOT NULL REFERENCES pay_runs(id),
  contractor_id   text NOT NULL REFERENCES contractors(id),
  flag_code       text NOT NULL CHECK (flag_code IN ('high_hours', 'pay_spike', 'low_activity', 'no_payout_account', 'tax_form_missing', 'pricing_error', 'unknown_contractor')),
  message         text NOT NULL,
  resolution      text CHECK (resolution IN ('include', 'hold')),
  resolved_by     text,
  resolved_at     timestamptz,
  note            text,
  CHECK ((resolution IS NULL) = (resolved_by IS NULL))
);

CREATE TABLE payouts (
  id                  text PRIMARY KEY,                -- run id + contractor id; doubles as the provider idempotency key
  run_id              text NOT NULL REFERENCES pay_runs(id),
  contractor_id       text NOT NULL REFERENCES contractors(id),
  rail                text NOT NULL CHECK (rail IN ('paypal', 'stripe')),
  amount_cents        bigint NOT NULL CHECK (amount_cents > 0),
  status              text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed', 'returned', 'held')),
  provider_reference  text,
  failure_reason      text,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, contractor_id)
);

CREATE TABLE audit_events (
  id          bigserial PRIMARY KEY,
  actor_id    text NOT NULL,
  action      text NOT NULL,
  record_type text NOT NULL,
  record_id   text NOT NULL,
  before      jsonb,
  after       jsonb,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_events_record ON audit_events (record_type, record_id, at);

-- Append-only enforcement.
CREATE FUNCTION refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only; % is not allowed', TG_TABLE_NAME, TG_OP;
END $$;

CREATE TRIGGER pay_lines_append_only        BEFORE UPDATE OR DELETE ON pay_lines        FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER review_decisions_append_only BEFORE UPDATE OR DELETE ON review_decisions FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER audit_events_append_only     BEFORE UPDATE OR DELETE ON audit_events     FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- Decisions lock once a task is paid: an approval is never reversed after payment.
CREATE FUNCTION refuse_decision_on_paid_task() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM tasks WHERE id = NEW.task_id AND paid_in_run_id IS NOT NULL) THEN
    RAISE EXCEPTION 'task % is already paid; its review decision is locked', NEW.task_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER review_decisions_locked_after_payment BEFORE INSERT ON review_decisions FOR EACH ROW EXECUTE FUNCTION refuse_decision_on_paid_task();

-- A task, once marked paid, stays paid in that run.
CREATE FUNCTION refuse_unpay() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.paid_in_run_id IS NOT NULL AND NEW.paid_in_run_id IS DISTINCT FROM OLD.paid_in_run_id THEN
    RAISE EXCEPTION 'task % was paid in run %; that cannot change', OLD.id, OLD.paid_in_run_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tasks_paid_is_final BEFORE UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION refuse_unpay();

-- Pay lines cannot be added to a run once it is approved.
CREATE FUNCTION refuse_line_on_approved_run() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM pay_runs WHERE id = NEW.run_id AND status NOT IN ('open', 'calculated')) THEN
    RAISE EXCEPTION 'run % is approved; new lines go to the next run', NEW.run_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pay_lines_open_runs_only BEFORE INSERT ON pay_lines FOR EACH ROW EXECUTE FUNCTION refuse_line_on_approved_run();

COMMIT;
