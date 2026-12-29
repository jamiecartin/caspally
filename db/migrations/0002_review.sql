-- Review tool, auto-QA, staff access, and imports from Hubstaff and the review spreadsheet.

BEGIN;

-- Contractor email, used only to match Hubstaff members and spreadsheet rows to contractors.
ALTER TABLE contractors ADD COLUMN email text UNIQUE;

-- Staff who use the review tool, finance console and admin tools. Contractors are separate.
CREATE TABLE staff_users (
  id            text PRIMARY KEY,
  display_name  text NOT NULL,
  email         text NOT NULL UNIQUE,
  role          text NOT NULL CHECK (role IN ('reviewer', 'lead', 'finance', 'admin')),
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Reviewers and leads only see the projects listed here. Finance and admins see all.
CREATE TABLE staff_project_access (
  user_id     text NOT NULL REFERENCES staff_users(id),
  project_id  text NOT NULL REFERENCES projects(id),
  PRIMARY KEY (user_id, project_id)
);

-- What the contractor sees when a task is rejected. Project-specific codes have a project_id.
CREATE TABLE reason_codes (
  code        text PRIMARY KEY,
  label       text NOT NULL,
  project_id  text REFERENCES projects(id),
  active      boolean NOT NULL DEFAULT true
);
INSERT INTO reason_codes (code, label) VALUES
  ('guidelines', 'Did not follow guidelines'),
  ('incomplete', 'Incomplete work'),
  ('quality', 'Quality below the bar'),
  ('duplicate', 'Copied or duplicate work'),
  ('off_task', 'Time not spent on the task');

-- Tasks: what the contractor claimed, where the task came from, and auto-QA.
ALTER TABLE tasks
  ADD COLUMN work_date         date,
  ADD COLUMN claimed_seconds   integer CHECK (claimed_seconds >= 0),
  ADD COLUMN external_ref      text,
  ADD COLUMN source            text NOT NULL DEFAULT 'intake' CHECK (source IN ('intake', 'spreadsheet_import', 'caspally')),
  ADD COLUMN auto_qa_checked_at timestamptz,
  ADD COLUMN spot_check        boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX tasks_external_ref ON tasks (source, external_ref) WHERE external_ref IS NOT NULL;
CREATE INDEX tasks_by_day ON tasks (contractor_id, project_id, work_date);

ALTER TABLE review_decisions
  ADD COLUMN source text NOT NULL DEFAULT 'reviewer' CHECK (source IN ('reviewer', 'auto_qa', 'spreadsheet_import'));
ALTER TABLE review_decisions
  ADD CONSTRAINT review_decisions_auto_source CHECK ((decision = 'auto_approved') = (source = 'auto_qa'));

-- The decision that counts for each task (latest by time, then id).
CREATE VIEW task_review_status AS
SELECT DISTINCT ON (t.id)
  t.id AS task_id,
  COALESCE(d.decision, 'submitted') AS status,
  d.decided_at,
  d.reviewer_id,
  d.reason_code,
  d.note
FROM tasks t
LEFT JOIN review_decisions d ON d.task_id = t.id
ORDER BY t.id, d.decided_at DESC NULLS LAST, d.id DESC;

-- Links between our records and other systems (Hubstaff users, projects, tasks; spreadsheet names).
CREATE TABLE external_ids (
  system       text NOT NULL CHECK (system IN ('hubstaff', 'spreadsheet')),
  kind         text NOT NULL CHECK (kind IN ('user', 'project', 'task')),
  external_id  text NOT NULL,
  internal_id  text NOT NULL,
  PRIMARY KEY (system, kind, external_id)
);

-- Raw 10-minute activity slots from the Hubstaff API, stored as received (times in seconds).
-- Upserted by Hubstaff's id, so re-importing a window is safe.
CREATE TABLE hubstaff_activities (
  id                  bigint PRIMARY KEY,
  hubstaff_user_id    bigint NOT NULL,
  hubstaff_project_id bigint NOT NULL,
  hubstaff_task_id    bigint,
  starts_at           timestamptz NOT NULL,
  slot_date           date NOT NULL,
  tracked_seconds     integer NOT NULL CHECK (tracked_seconds >= 0),
  overall_seconds     integer NOT NULL CHECK (overall_seconds >= 0),
  keyboard_seconds    integer NOT NULL DEFAULT 0,
  mouse_seconds       integer NOT NULL DEFAULT 0,
  billable            boolean,
  updated_at_source   timestamptz,
  imported_at         timestamptz NOT NULL DEFAULT now(),
  linked_task_id      text REFERENCES tasks(id),
  link_status         text NOT NULL DEFAULT 'unlinked' CHECK (link_status IN ('unlinked', 'linked', 'no_task', 'ambiguous', 'unmapped'))
);
CREATE INDEX hubstaff_activities_day ON hubstaff_activities (hubstaff_user_id, hubstaff_project_id, slot_date);
CREATE INDEX hubstaff_activities_unlinked ON hubstaff_activities (link_status) WHERE link_status <> 'linked';

CREATE TABLE import_runs (
  id           bigserial PRIMARY KEY,
  kind         text NOT NULL CHECK (kind IN ('hubstaff', 'spreadsheet', 'link_time')),
  started_by   text NOT NULL,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  params       jsonb NOT NULL DEFAULT '{}',
  stats        jsonb,
  error        text
);

-- Migration bookkeeping (created here if the runner has not already).
CREATE TABLE IF NOT EXISTS schema_migrations (
  name        text PRIMARY KEY,
  applied_at  timestamptz NOT NULL DEFAULT now()
);

COMMIT;
