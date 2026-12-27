-- Approvals raised by the agent carry the exact call to run once approved. NULL
-- execution_status means the approval has nothing for Operant to run (API-created rows).
ALTER TABLE approvals
  ADD COLUMN IF NOT EXISTS request_encrypted text,
  ADD COLUMN IF NOT EXISTS request_hash text,
  ADD COLUMN IF NOT EXISTS expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS execution_status text
    CHECK (execution_status IN ('queued', 'running', 'succeeded', 'failed', 'unconfirmed', 'not_run')),
  ADD COLUMN IF NOT EXISTS claimed_at timestamptz;

-- One open approval per identical request, so a retrying agent cannot queue it twice.
CREATE UNIQUE INDEX IF NOT EXISTS approvals_pending_request_unique
  ON approvals (workspace_id, request_hash)
  WHERE status = 'pending' AND request_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS approvals_open_execution_idx
  ON approvals (workspace_id, execution_status)
  WHERE execution_status IN ('queued', 'running');
