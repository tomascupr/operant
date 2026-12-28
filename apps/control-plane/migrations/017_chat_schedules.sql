-- Tasks people schedule from chat. They live next to dashboard workflows so one job ID
-- lookup finds the creator of either. delivery is where results go; NULL means the row
-- was made in the dashboard.
ALTER TABLE scheduled_workflows ADD COLUMN IF NOT EXISTS delivery jsonb;

ALTER TABLE scheduled_workflows DROP CONSTRAINT IF EXISTS scheduled_workflows_schedule_kind_check;
ALTER TABLE scheduled_workflows
  ADD CONSTRAINT scheduled_workflows_schedule_kind_check CHECK (schedule_kind IN ('cron', 'every', 'at'));

-- Two people may both have a "standup" reminder.
ALTER TABLE scheduled_workflows DROP CONSTRAINT IF EXISTS scheduled_workflows_workspace_id_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS scheduled_workflows_dashboard_name_unique
  ON scheduled_workflows (workspace_id, name) WHERE delivery IS NULL;
