-- A workspace wipe deletes scheduled workflows, but their jobs are still in OpenClaw. Only
-- the job IDs stay here, so those jobs are refused instead of running as nobody's.
CREATE TABLE IF NOT EXISTS wiped_schedule_jobs (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  openclaw_cron_id text NOT NULL,
  PRIMARY KEY (workspace_id, openclaw_cron_id)
);
