-- Connected-app actions a person chose to stop confirming, as `pipedream:<app>:<action>`.
-- Not a tool policy: one scoped to a person would shut everyone else out of the action.
CREATE TABLE IF NOT EXISTS always_allowed_actions (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  principal_id text NOT NULL,
  action text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, principal_id, action)
);
