-- Monthly limits in US dollars. NULL means no limit.
ALTER TABLE workspace_settings
  ADD COLUMN IF NOT EXISTS monthly_limit_usd numeric(12, 2) CHECK (monthly_limit_usd > 0),
  ADD COLUMN IF NOT EXISTS person_monthly_limit_usd numeric(12, 2) CHECK (person_monthly_limit_usd > 0);

-- What each model run cost, reported by the plugin. Kept apart from usage_events, which is
-- also filled by observation sync and so could count the same run twice.
CREATE TABLE IF NOT EXISTS model_spending (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  principal_id text,
  provider text NOT NULL,
  model text NOT NULL,
  input_tokens bigint NOT NULL,
  output_tokens bigint NOT NULL,
  -- NULL when the provider reports no price for the model.
  cost_usd numeric(14, 6),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS model_spending_month_idx ON model_spending (workspace_id, created_at);

-- One row per warning sent, so admins hear about each threshold once a month. The limit is
-- part of the key so that raising it warns again at the new amount.
CREATE TABLE IF NOT EXISTS spending_alerts (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  month date NOT NULL,
  subject text NOT NULL,
  percent integer NOT NULL,
  limit_usd numeric(12, 2) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, month, subject, percent, limit_usd)
);
