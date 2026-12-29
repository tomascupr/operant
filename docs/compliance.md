# Compliance and data residency

This page records where data lives and who the sub-processors are when you
run Operant. It is scoped to the OSS control plane plus the integrations it
brokers; your own deployment choices (host, region, retention policy) sit on
top of it.

## What Operant stores, and where

Operant holds the following AES-256-GCM encrypted in your own Postgres
(`v1:<iv>:<tag>:<ciphertext>`, key `OPERANT_SECRET_KEY`, never written to
disk in plaintext):

- Slack app, bot, and (optional) user tokens.
- Model provider API keys.
- Microsoft Teams Azure Bot app password (client secret), when Teams is enabled.
- Custom non-Pipedream tool credentials, scoped to the workspace or to a
  specific Slack user.

These never leave the control plane except as SecretRefs that OpenClaw
resolves at runtime over the internal bearer. Residency for this data is
wherever you host Postgres.

The Teams app (client) id and tenant id are stored as plaintext workspace
settings (`workspaces.teams_app_id` / `teams_tenant_id`), not as encrypted
secrets, mirroring how the Slack team id (`workspaces.slack_team_id`) is stored.

Operant also stores the following in your Postgres, redacted (not encrypted)
before INSERT — content is not a credential store, so it is held as searchable
text with token-shaped strings and sensitive keys stripped:

- Team memory entries (workspace-shared context) and private memory entries
  (owner-only context), stored with content redacted for token-shaped strings
  and sensitive keys before INSERT, indexed for full-text search using
  Postgres-native tsvector.
- Skill definitions (admin-curated, workspace-shared named text procedures),
  with body and trigger_hint redacted before INSERT and indexed for full-text
  search.
- Tasks people schedule from chat: name, message, schedule, and where results go.
- The copy of an app action's arguments that approvers see.

The exact arguments of an app action waiting for approval are stored AES-256-GCM
encrypted and deleted once it has run or been turned down. They are left out of
exports. For spending limits, Operant stores the person, model, token counts, and
cost of each run, never message text.

Memory visibility is enforced server-side in SQL: an agent or non-admin only
ever sees team entries plus its own private entries, so private context never
crosses principals. Every write and every agent read emits an audit row.

## Sub-processors

| Sub-processor | Data it holds | Region | Custody |
| --- | --- | --- | --- |
| Pipedream Connect | End-user connected-app OAuth grants and tokens (Gmail, GitHub, Notion, etc.), keyed by each Slack user's external id | Pipedream US infrastructure (`us-east-1` at time of writing; confirm current region in your Pipedream project settings) | Pipedream-controlled. No self-host and no customer-managed key path. |

When the Pipedream marketplace is enabled, the OAuth tokens for the apps your
users connect are stored by Pipedream, **not** in your Postgres and **not**
inside the Operant trust boundary. Operant's role is governance and
attestation: it gates which user may connect which app (RBAC plus tool
policy), brokers short-lived connect tokens (never persisted), enforces
per-user isolation at invocation, audits every touch, and revokes grants
upstream on workspace wipe. It does not take custody of the end-user tokens.

If you need every credential inside your own trust boundary, use the native
per-user SecretRef path (custom tool credentials encrypted in your Postgres)
instead of, or alongside, the Pipedream marketplace.

## Chat transport

Chat message content transits the chat vendor in both directions. Operant does not
store conversations, only what people ask it to remember, schedule, or do in an app
(see above). Slack messages flow over Slack Socket Mode; Teams messages
are delivered by Microsoft Azure Bot Service to the OpenClaw gateway webhook
(`/api/messages`). For Teams deployments, message content in transit plus
Teams/Microsoft Entra (AAD) identifiers are handled by Microsoft-controlled
infrastructure in your Azure Bot registration's region; Operant takes no
custody and stores none of it.

## Audit attribution (two-actor model)

Audit rows carry two principals so both the operator action and the human on
whose behalf a tool ran are attestable:

- `actor_user_id` is the Operant admin/session principal that drove a
  control-plane action. It is `null` for plugin and runtime rows that
  originate from the gateway rather than an admin session.
- `actor_slack_user_id` is the Slack end-user the action was performed for.
  It is populated on the per-user Pipedream touches (connect-token mint and
  deny, disconnect, plugin invocation, wipe revocation) and on per-user
  SecretRef resolves, and is indexed for per-user queries. Workspace-level
  events (catalog search, revocation-failed summaries) leave it `null`.
- `actor_teams_aad_user_id` is the Teams equivalent, the Microsoft Entra (AAD)
  principal an action was performed for. It is populated on the per-user
  Pipedream touches and is indexed for per-user queries, mirroring
  `actor_slack_user_id`, so Slack and Teams per-user attribution are both
  column-indexed. A given audit row carries whichever column matches the active
  platform; the other is `null`.

`metadata.slackUserId` is retained alongside the column for back-compat with
rows written before the column existed.

## Reporting

Security and privacy concerns go to **work@tomcupr.com**. See
[SECURITY.md](../SECURITY.md) for the disclosure process and scope.
