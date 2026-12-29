-- Bonus requests and finance approval, contractor portal, notifications, appeals.
--
-- Appeals: a contractor can appeal a rejection. While the task is unpaid, an open appeal keeps it out
-- of pay runs (it rolls over) and an overturn is a new review decision. Once a rejected task has been
-- settled in a run, its decision is locked, so an overturn becomes an adjustment: a correction paid
-- in the next run, never an edit to a paid line.

BEGIN;

-- Bonus requests: a lead can withdraw a request before finance decides. Ending a bonus early moves
-- its end date; it stays approved so unpaid work inside its dates is still paid.
ALTER TABLE bonus_rules DROP CONSTRAINT bonus_rules_status_check;
ALTER TABLE bonus_rules ADD CONSTRAINT bonus_rules_status_check CHECK (status IN ('requested', 'approved', 'declined', 'withdrawn', 'ended'));
ALTER TABLE bonus_rules
  ADD COLUMN estimate jsonb,                          -- cost estimate shown to finance when requested
  ADD COLUMN ended_by text,
  ADD COLUMN ended_at timestamptz,
  ADD COLUMN original_ends_at timestamptz;
ALTER TABLE bonus_rules ADD CONSTRAINT bonus_rules_decline_note CHECK (status <> 'declined' OR (decision_note IS NOT NULL AND length(btrim(decision_note)) > 0));
CREATE INDEX bonus_rules_by_project ON bonus_rules (project_id, status);

-- Contractor appeals against a rejection. One appeal per task.
CREATE TABLE appeals (
  id                    bigserial PRIMARY KEY,
  task_id               text NOT NULL UNIQUE REFERENCES tasks(id),
  contractor_id         text NOT NULL REFERENCES contractors(id),
  project_id            text NOT NULL REFERENCES projects(id),
  decision_id           bigint NOT NULL REFERENCES review_decisions(id),  -- the rejection being appealed
  message               text NOT NULL CHECK (length(btrim(message)) BETWEEN 10 AND 4000),
  filed_at              timestamptz NOT NULL DEFAULT now(),
  status                text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'overturned', 'upheld', 'withdrawn')),
  decided_by            text,
  decided_at            timestamptz,
  decision_note         text,
  -- Set when the task was already settled, so the overturn is paid as an adjustment.
  adjustment_id         bigint,
  CHECK ((status IN ('overturned', 'upheld')) = (decided_by IS NOT NULL)),
  CHECK (status NOT IN ('overturned', 'upheld') OR (decision_note IS NOT NULL AND length(btrim(decision_note)) > 0))
);
CREATE INDEX appeals_open ON appeals (project_id, filed_at) WHERE status = 'open';
CREATE INDEX appeals_by_contractor ON appeals (contractor_id, filed_at DESC);

-- Corrections paid in the next run as an "adjustment" pay line. Positive only: paid errors are absorbed.
CREATE TABLE adjustments (
  id              bigserial PRIMARY KEY,
  contractor_id   text NOT NULL REFERENCES contractors(id),
  project_id      text NOT NULL REFERENCES projects(id),
  task_id         text REFERENCES tasks(id),
  appeal_id       bigint REFERENCES appeals(id),
  amount_cents    bigint NOT NULL CHECK (amount_cents > 0),
  reason          text NOT NULL CHECK (length(btrim(reason)) > 0),
  approved_by     text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  paid_in_run_id  text REFERENCES pay_runs(id)
);
CREATE INDEX adjustments_unpaid ON adjustments (contractor_id) WHERE paid_in_run_id IS NULL;
ALTER TABLE appeals ADD CONSTRAINT appeals_adjustment_fk FOREIGN KEY (adjustment_id) REFERENCES adjustments(id);

-- An adjustment, once paid, stays paid in that run; its amount never changes.
CREATE FUNCTION refuse_adjustment_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'adjustments cannot be deleted'; END IF;
  IF NEW.amount_cents <> OLD.amount_cents OR NEW.contractor_id <> OLD.contractor_id OR NEW.project_id <> OLD.project_id THEN
    RAISE EXCEPTION 'adjustment % cannot be edited', OLD.id;
  END IF;
  IF OLD.paid_in_run_id IS NOT NULL AND NEW.paid_in_run_id IS DISTINCT FROM OLD.paid_in_run_id THEN
    RAISE EXCEPTION 'adjustment % was paid in run %; that cannot change', OLD.id, OLD.paid_in_run_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER adjustments_guard BEFORE UPDATE OR DELETE ON adjustments FOR EACH ROW EXECUTE FUNCTION refuse_adjustment_change();

ALTER TABLE pay_lines ADD COLUMN adjustment_id bigint REFERENCES adjustments(id);
ALTER TABLE pay_lines ADD CONSTRAINT pay_lines_adjustment_link CHECK (line_type <> 'adjustment' OR adjustment_id IS NOT NULL);

-- Notifications for contractors and staff: shown in the app, and emailed per the recipient's settings.
CREATE TABLE notifications (
  id              bigserial PRIMARY KEY,
  recipient_type  text NOT NULL CHECK (recipient_type IN ('contractor', 'staff')),
  recipient_id    text NOT NULL,
  kind            text NOT NULL,
  title           text NOT NULL,
  body            text NOT NULL,
  link            text,                                -- in-app location, for example "#tasks"
  dedupe_key      text UNIQUE,                         -- the same event never notifies twice
  created_at      timestamptz NOT NULL DEFAULT now(),
  read_at         timestamptz,
  -- pending: send now; digest: wait for the daily digest; sent; skipped (email turned off); failed.
  email_status    text NOT NULL DEFAULT 'pending' CHECK (email_status IN ('pending', 'digest', 'sent', 'skipped', 'failed')),
  emailed_at      timestamptz,
  email_error     text
);
CREATE INDEX notifications_inbox ON notifications (recipient_type, recipient_id, created_at DESC);
CREATE INDEX notifications_outbox ON notifications (email_status, created_at) WHERE email_status IN ('pending', 'digest');

-- Per-recipient email settings. No row means the defaults in @caspally/notify.
CREATE TABLE notification_preferences (
  recipient_type  text NOT NULL CHECK (recipient_type IN ('contractor', 'staff')),
  recipient_id    text NOT NULL,
  kind            text NOT NULL,
  email           text NOT NULL CHECK (email IN ('immediate', 'digest', 'off')),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (recipient_type, recipient_id, kind)
);

-- Where the review-decision notifier has got to, so each decision notifies once.
CREATE TABLE job_cursors (
  name        text PRIMARY KEY,
  position    bigint NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

COMMIT;
