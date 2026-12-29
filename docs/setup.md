# Operant Setup Guide

This guide keeps operational setup out of the project README. Use it to run a
single self-hosted Operant trust boundary, configure Slack/OpenClaw, and
optionally produce strict live evidence for customer acceptance packages.

## Fastest path: one command

For a disposable evaluation stack with no checkout, the installer pulls the
official GHCR images, generates a `.env` of fresh random secrets, and starts
Postgres + the control plane + the OpenClaw gateway:

```bash
curl -fsSL https://raw.githubusercontent.com/tomascupr/operant/v0.7.0/install.sh | bash
```

Everything lands in an `operant/` directory; the script prints the dashboard URL
and admin login token when it finishes. Manage it with `docker compose` from
that directory (`docker compose down` stops it). To upgrade, see
[Upgrading](#upgrading). Useful knobs: `OPERANT_DIR`, `OPERANT_HTTP_PORT`,
`OPERANT_VERSION`, and `OPERANT_NO_START=1` (stage files without starting). Use
the from-source path below when you need the sandbox overlay or the
live-acceptance tooling.

The gateway installs its plugins on its first start, which takes a minute or two.
You can change `.env` and run `docker compose up -d` during that time: the
install stops cleanly and starts again, though the stop itself can take up to a
minute. If the gateway is killed instead (a crash, a power cut, `docker kill`, or
`docker rm -f`), its next start can wait about five minutes for OpenClaw's install
lock to expire. Leave it running; it continues by itself. Do not delete the lock,
because it may belong to an install that is still running. If a required plugin
cannot be installed, the gateway container stops. Check
`docker compose logs openclaw-gateway`, then run `docker compose up -d` again.

## Local Stack

```bash
pnpm install
pnpm init:env -- --project-name operant-acme --http-port 18080 --postgres-port 15432 --gateway-port 28789 --output .env.acme
pnpm doctor -- --env .env.acme --preflight-only
pnpm compose:up -- --env .env.acme -d
pnpm doctor -- --env .env.acme
```

Open the dashboard at the `OPERANT_HTTP_PORT` from the env file, for example
`http://localhost:18080`.

Run one Compose project per company/workspace/trust boundary. Do not share an
OpenClaw gateway, state volume, generated config volume, host port set, or
credential set across unrelated workspaces.

`pnpm compose:up -- --env .env.acme -d` starts the dashboard-first stack. Enter
Slack/model credentials in the admin dashboard, then leave that stack running
for employees to mention or DM Operant in Slack.

If your Slack/model values are in a private live env overlay, use the
env-driven live path instead:

```bash
pnpm compose:live -- --env .env.acme --live-env .env.acme.live
```

That command starts Compose, seeds Slack/model credentials and allowlists
through Operant, verifies the generated OpenClaw config, runs doctor/restart
checks, and leaves the live bot running. If no temporary Slack user token is
available, add `--manual-slack-posts --manual-user-id U...` to seed the allowed
human user without trying automated Slack posts.

Stop either path with `pnpm compose:down -- --env .env.acme`; add `-v` only
when deleting local volumes for a disposable evaluation stack.

## Dashboard Setup

### First sign-in

The login form starts with a **Platform** selector (Slack or Microsoft Teams).
It then needs two values:

- **Principal ID** for the chosen platform. For Slack, the **Slack user ID**
  (`U...`); for Teams, the **Teams AAD user ID** (a GUID). This is the human who
  becomes the workspace owner. Find the Slack ID via profile, "Copy member ID";
  find the Teams AAD object ID in Entra.
- **Admin login token**. The generated `OPERANT_ADMIN_LOGIN_TOKEN` from your env
  file. Treat it like a password.

The first credential save promotes that principal to the `owner` role. Later
sign-ins reuse the platform plus principal plus token.

### Workspace naming

The dashboard shows the workspace as `OPERANT_DEFAULT_COMPANY_NAME` /
`OPERANT_DEFAULT_WORKSPACE_NAME` from your env (defaults: "Acme Inc." / "Acme
Slack"). Either edit those before first `pnpm compose:up`, or rename later
from the Setup tab (or `PUT /api/settings` with
`{"companyName": "...", "workspaceName": "..."}`).

### Tab walkthrough

Use the dashboard tabs left to right for a first deployment:

1. **Setup**: sign in with the generated admin login token. The tab has
   dedicated Slack and Microsoft Teams sections to save bot/app tokens, Teams
   app ID/password/tenant ID, and webhook port/path; then save model
   credentials, review masked SecretRef state, and wait for **Ready to run Slack
   acceptance**.
2. **Health**: confirm workspace settings, config history, and Pipedream
   diagnostics before inviting operators.
3. **Integrations**: search Pipedream apps, connect your own accounts,
   preview available actions, and revoke connections when needed.
4. **Policy**: edit channels, tool rules, and approval rules with the structured
   controls; keep the raw JSON editor for full-document edits and advanced
   review.
5. **People**: add Slack users, assign built-in or custom roles, and create
   custom action/resource permission pairs.
6. **Approvals**, **Activity**, and **Usage**: inspect pending decisions,
   sessions/jobs, audit rows, usage events, a daily cost trend, and
   per-user, per-model, and per-tool cost breakdowns. **Usage** also shows
   what each person has spent this month against the
   [spending limits](#spending-limits).
7. **Data** and **OpenClaw**: run export, wipe, retention purge, config
   generation, observation sync, and OpenClaw checks only after confirming the
   dashboard dialog for each high-risk action.
8. **Knowledge**: search and manage team memory entries and admin-curated skill
   definitions. Memory entries are private by default (visible only to the
   owner) or shared as team-visible (visible to all workspace members). In a
   channel the agent searches only team entries, because everyone there can read
   the answer. Skills
   are workspace-shared procedures that admins define; agents retrieve them via
   the operant_skills_search tool. Both are RBAC-gated and audit-attested.
9. **Workflows**: author governed recurring agent runs (cron or interval).
   Operant owns the definition, RBAC (authoring is owner/admin only), and audit;
   OpenClaw cron executes. See "Scheduled workflows" below.

Use **Integration Credentials** on the Data tab for customer-owned API/tool
secrets. Secret values are write-only in the browser; saved rows show masked
SecretRef metadata instead of plaintext.

## Pipedream Connect (per-user SaaS tools)

The OpenClaw gateway ships the Operant plugin (`apps/openclaw-plugin`), which
exposes MCP-shaped tools the agent can call from Slack:
`pipedream_search_apps`, `pipedream_connect_app`,
`pipedream_list_connections`, `pipedream_list_actions`, and
`pipedream_run_action`. They bridge to Pipedream Connect using a
per-Slack-user external id, so each human OAuths their own SaaS account once
and the audit row pins to that human; not a shared service account.

Pipedream Connect is a third-party sub-processor. The end-user OAuth grants
it brokers are stored in Pipedream's own infrastructure, outside your
Operant/Postgres trust boundary; Operant governs and audits that access but
never stores those tokens. The dashboard surfaces this at connect time, and
[compliance.md](compliance.md) records the sub-processor boundary, region,
and the two-actor audit semantics.

The plugin only registers the Pipedream tools when all four required vars are
present in the gateway environment (the OAuth client id and secret, project id,
and MCP URL). `PIPEDREAM_ENVIRONMENT` is optional and defaults to
`development`. With any required var missing, the gateway boot log says so and the
assistant works without connected apps.

To enable Pipedream tools:

1. Sign up at <https://pipedream.com> and create a project. Copy the project id
   from the URL (`proj_xxxxxxx`).
2. In **Project Settings → OAuth Clients**, create a project OAuth client; copy
   the client id and client secret.
3. Decide between `development` and `production` environments. Pipedream
   Connect treats them as separate token namespaces (a user connected in `dev`
   is not connected in `prod`).
4. Add these vars to the env file your stack starts with (`.env.acme`, or
   `operant/.env` for the one-command install), the four required plus the optional
   `PIPEDREAM_ENVIRONMENT`:

   ```bash
   OPERANT_MCP_SOURCE_PIPEDREAM_URL=https://remote.mcp.pipedream.net/v3
   PIPEDREAM_PROJECT_CLIENT_ID=...
   PIPEDREAM_PROJECT_CLIENT_SECRET=...
   PIPEDREAM_PROJECT_ID=proj_xxxxxxx
   PIPEDREAM_ENVIRONMENT=development
   ```

5. Recreate the containers so they read the new values: `pnpm compose:up -- --env
   .env.acme -d`, or `docker compose up -d` in `operant/`. `docker compose restart`
   does not reread the env file.
6. Verify the plugin loaded: `docker compose exec openclaw-gateway openclaw
   plugins list --json` should include a plugin with `"id": "operant"` (name
   `Operant`). If the Pipedream env vars above are incomplete, the gateway boot
   log prints `[operant-plugin] Pipedream env (...) incomplete; Pipedream tools
   will not be registered.`

Pipedream requires an explicit `app` slug for MCP action discovery. Common
slugs: `gmail`, `slack`, `notion`, `github`, `linear`, `hubspot`,
`google_sheets`. The dashboard **Integrations** tab searches the catalog
through Pipedream and shows connection state for the signed-in Slack user.

### Dashboard self-service

1. Open **Integrations**.
2. Search for an app or pick one of the curated cards.
3. Click **Connect**. Operant creates a short-lived Pipedream Connect token
   for your Slack user id and opens Pipedream's hosted OAuth flow.
4. Return to Operant and refresh. The app card and **Connected Accounts** table
   show your connected account.
5. Use **Preview Actions** to inspect allowed MCP tools after Operant policy is
   applied.
6. Click **Disconnect** to revoke the account in Pipedream. Operant verifies
   the account belongs to your Slack user before deleting it.

Connect links are returned to the browser or Slack thread only for the human
who requested them. Operant audits the app, Slack user id, outcome, and expiry,
but not the Connect token or full URL.

### Slack self-service

Once enabled, a Slack user can ask the bot to find and connect apps before
running actions:

1. Bot calls `pipedream_search_apps {"q": "gmail"}` to find candidate app
   slugs.
2. Bot calls `pipedream_connect_app {"app": "gmail"}` to create a connect link
   for the requesting Slack user.
3. Bot can call `pipedream_list_connections {"app": "gmail"}` to confirm the
   user has connected the app.

For execution, the flow is:

1. Bot calls `pipedream_list_actions {"app": "gmail"}`. The plugin filters the
   returned tools through your Operant policy and returns the allowed set as
   JSON, e.g. `gmail-send-email`, `gmail-list-labels`.
2. Bot calls `pipedream_run_action {"toolName": "gmail-send-email", "args":
   {...}}`. The plugin re-checks the policy (deny / approval_required / allow)
   for `pipedream:gmail/send-email`, asks the user first if the action changes
   something (see below), forwards to Pipedream Connect with the
   Slack user id in `x-pd-external-user-id`, and returns the Pipedream
   response.
3. **First call per user per app:** Pipedream responds with a connect link
   (`https://pipedream.com/_static/connect.html?token=ctok_...`). The agent
   posts that URL into the Slack thread; the human clicks it, OAuths their own
   account in their browser, then retries. Subsequent calls run under their
   credentials without connecting again.

The Pipedream-hosted connect link does not require any new Slack scopes; the
bot's existing `chat:write` is enough to post the URL.

To gate or approve Pipedream tools per user/role, use the existing Operant
**Policy Preview** with `tool = pipedream:<app>` (for example
`pipedream:gmail`, `pipedream:notion`) and `action = <action>` (`send-email`,
`*`). Explicit deny beats approval_required beats allow, same as for any other
tool.

Actions that only read run straight away. Pipedream marks which ones do. Before
any other action, Operant asks the Slack user in the same conversation, showing
the details to everyone there. Only that user can answer:

- **Approve once** runs this one action.
- **Always allow** also stops Operant asking that user about that action, whatever
  the arguments. They can undo it under **Integrations**, and disconnecting the
  app undoes it too.
- **Deny** cancels it.

A tool policy that covers the action decides instead: `deny` blocks it,
`approval_required` sends it to the approvers below, and `allow` runs it without
asking. Teams users are not asked yet, because Teams has no buttons to answer with.

When a policy says an action needs approval:

1. Add an approval rule that covers it. Connected-app actions are named
   `pipedream:<app>:<action>` and the resource is the app, so `pipedream:*` on `*`
   covers all of them and `pipedream:gmail:*` covers Gmail. The default
   `risky-actions` rule covers only `exec:*`. Without a matching rule the action
   does not run, and the agent says so.
2. Operant saves the exact action and sends each Slack approver a direct message
   with **Approve** and **Deny**. Slack approvers must also be on the DM
   allowlist, because OpenClaw ignores clicks from anyone else. They, and Teams
   approvers, can always decide under **Approvals** in the dashboard. Approvers
   need a role with `approval:decide`.
3. Once approved, Operant runs the action once with the requester's connected
   account and posts the result where they asked. It checks policy again first,
   so an action denied in the meantime does not run.

Requests expire after 24 hours. If the gateway stops in the middle of a run,
Operant reports the action as unconfirmed after 5 minutes and never retries it:
check the app before asking again.

## Slack App

Start with [deploy/slack/manifest.yaml](../deploy/slack/manifest.yaml), then
follow [deploy/slack/README.md](../deploy/slack/README.md).

The app-level token is separate from the bot token. Slack requires an app-level
token with `connections:write` for `apps.connections.open`, which returns the
temporary Socket Mode WebSocket URL that OpenClaw uses for Slack events and
interactive payloads. The bot token can read/post as the bot, but it cannot
replace the app-level token for ingress.

Do not enter an Event Subscriptions Request URL when using Socket Mode. Socket
Mode and Event Subscriptions must both be on, the Request URL must stay empty,
and the app must be reinstalled or reauthorized after changing scopes or event
subscriptions.

Before debugging OpenClaw, isolate Slack delivery:

```bash
pnpm slack:socket-probe -- --env .env.acme.live --manual-user-id U... --nudge
```

If Slack returns `[WARN] Socket Mode is not turned on.`, enable Socket Mode for
the same Slack app ID as the bot token, save the app, and reinstall or
reauthorize it. If the probe receives `hello` but no human mention event,
repair Event Subscriptions or the app install before running strict Compose E2E.
If public-channel mentions work but manual DM evidence is missing, isolate the
allowed-user DM before running the full strict gate:

```bash
pnpm slack:dm-probe -- --env .env.acme --live-env .env.acme.live --manual-user-id U... --nudge
```

The DM probe verifies that `OPERANT_LIVE_DM_CHANNEL_ID` is the bot DM for the
allowed human with `conversations.open`, posts an optional copy/paste nudge,
mirrors a channel reminder when `SLACK_CHANNEL_ID` is configured, and waits for
the exact human-authored DM message. Bot-authored nudges and channel reminders
are not accepted as evidence.

If Slack shows “Bot DMs are not enabled” or the human cannot type in the bot
DM, fix the Slack app before rerunning: in the Slack app dashboard go to
**Features -> App Home -> Messages Tab**, enable the Messages tab, and keep
user input writable. In the manifest this is
`features.app_home.messages_tab_enabled: true` and
`features.app_home.messages_tab_read_only_enabled: false`; after changing it in
Slack, reinstall or re-authorize the app so the installed bot receives the
updated setting.

If you have a Slack configuration/user token with `app_configurations:read`,
verify the installed manifest instead of relying on the UI:

```bash
pnpm slack:manifest-probe -- --env .env.acme.live
```

Slack app and bot tokens cannot export manifests. The probe needs
`SLACK_CONFIG_TOKEN` plus either `SLACK_APP_ID` or an `xapp-...` app token it
can use to infer the app ID.

For live verifiers, manual human-post mode, and strict acceptance gates, see
[docs/acceptance.md](acceptance.md).

## Microsoft Teams App

> **Microsoft Teams is not supported in this release.** OpenClaw does not accept the
> Teams config Operant generates, so Operant leaves Teams out and serves Slack only.
> Saved Teams settings are kept for when support returns.

Operant runs Microsoft Teams alongside Slack on the same control plane. Teams
reuses OpenClaw's `msteams` channel; Operant does not run a Bot Framework
handler itself. Instead, Azure Bot Service delivers messages to the OpenClaw
gateway webhook (container port `3978`, published as `MSTEAMS_WEBHOOK_HOST_PORT`
and bound to `MSTEAMS_WEBHOOK_HOST_BIND`; `pnpm init:env` scopes both per stack
with `--msteams-webhook-bind`/`--msteams-webhook-port`).

1. Create or reuse an Azure Bot registration and copy its app/client ID, tenant
   ID, and client secret into the dashboard Teams setup fields (or a private
   live env file).
2. Expose the gateway webhook over HTTPS with your own reverse proxy or tunnel
   (Operant does not bundle one), and set the Azure Bot **Messaging endpoint** to
   `https://<your-public-host>/api/messages`.
3. Build the Teams app package from
   [deploy/teams/manifest.json](../deploy/teams/manifest.json) (replace both
   placeholder UUIDs with the Azure Bot app ID). Full walkthrough and the v1 RSC
   permission scope live in [deploy/teams/README.md](../deploy/teams/README.md).

Slack remains fully supported. Pipedream Connect per-user tools key on the
active chat user's principal on both platforms: the plugin forwards the raw
principal id (a Slack member id or a Teams AAD id) and the control plane resolves
the platform from its shape, so Pipedream OAuth isolation, tool policy, and audit
all attribute the correct Slack or Teams user.

### Teams live check

Teams v1 acceptance is human-driven, not automated. Print the checklist and the
required live env keys with:

```bash
pnpm teams:live:preflight
```

Then run the manual acceptance:

```bash
pnpm teams:live:e2e:manual   # alias for: pnpm teams:live:e2e -- --manual-posts
```

Copy `deploy/teams/live.env.example` to a private (gitignored) file and set
`TEAMS_APP_ID`, `TEAMS_APP_PASSWORD`, `TEAMS_TENANT_ID`,
`MSTEAMS_PUBLIC_MESSAGING_ENDPOINT`, and the `OPERANT_LIVE_TEAMS_*` allowed/approver
AAD user IDs plus the team/channel/DM conversation IDs. The script walks the
manual checklist: post a Teams DM to Operant and a channel mention in an
allowlisted team and channel, run OpenClaw `channels status --probe --json`,
sync Operant observations and confirm session/job/usage deltas, then exercise an
approval-required prompt and confirm both the Operant approval record and a
human-observed Teams reply.

Note: `scripts/teams-live-e2e.mjs` accepts only `--manual-posts` and
`--preflight-only` (no `--env`/`--live-env` flags), so load the live env file
into the shell environment instead of passing `--env`.

## OpenClaw Operator Pairing

OpenClaw operator-scoped checks such as secrets reload, exec approvals, and
usage-cost can require an approved paired operator device. The everyday Slack
path; mention/DM the bot, policy decisions, audit, dashboard; does **not**
need a paired operator; you only need this for strict-acceptance runs and the
operator-scoped checks listed above.

If a strict run or `pnpm doctor` reports `pairing required`, inspect and approve
the exact request ID:

```bash
docker compose exec openclaw-gateway openclaw devices list
docker compose exec openclaw-gateway openclaw devices approve <requestId>
```

Expected operator scopes include `operator.read`, `operator.approvals`, and
`operator.talk.secrets`; `operator.admin` satisfies them. Do not use
`openclaw devices approve --latest` as the final approval step because OpenClaw
uses it as a preview.

### Scope upgrades are incremental

OpenClaw escalates an operator device one scope at a time. The first
`docker compose exec openclaw-gateway openclaw devices list` after a fresh
start shows a pending request for `operator.pairing`. Approve it; the next
operator-scoped command (for example `openclaw secrets reload`) requests
`operator.talk.secrets` and creates a second pending request. Approve that
one too. After two approvals the gateway has the scopes needed for
`secrets reload`, exec approvals, and usage-cost.

If you saw `unknown requestId` errors on older releases, that was the
2026.5.12 rotating-request-ID bug, fixed in later versions.

### Spending limits

Set a monthly limit in US dollars for the whole workspace, for each person, or
both, under **Data > Workspace Settings**. Leave a field empty for no limit.

- At 80%, everyone who can change workspace settings gets a Slack message.
- At 100%, new requests are refused with an explanation until the month resets
  (UTC) or an admin raises the limit. A run already in progress finishes, so
  the total can end slightly over.
- A scheduled run counts toward the person who set it up. Runs with no person
  behind them count toward the workspace limit only.
- If Operant cannot be reached while a limit is set, new requests are refused.

Costs come from OpenClaw's price list. The default model, `gpt-6.2-sol`, is on
it. A model without a price there, currently including `gpt-5`, does not count
toward a limit. Operant warns admins when that
happens and shows the uncounted tokens under **Usage**. Embeddings are not
counted. Treat the numbers as estimates and keep a limit at your provider too.

To do this, the generated config gives the Operant plugin OpenClaw's
conversation access. The plugin reads and stores only the person, model, token
counts, and cost, never message text. Existing installs need **Regenerate
OpenClaw Config** and a gateway restart before limits take effect.

## Upgrading

Back up Postgres first. Migrations run when the control plane starts and cannot be
undone. The new gateway rejects config generated by earlier Operant releases, so
regenerate it before the gateway starts:

1. Get the new version and start only the control plane.
   - One-command install: set `OPERANT_VERSION=0.7.0` in `operant/.env`, because the
     installer keeps an existing `.env`. From the directory that contains `operant/`,
     run the new release's install command with `OPERANT_NO_START=1` set for `bash`
     (`curl ... | OPERANT_NO_START=1 bash`) to fetch the new stack files. Then, in
     `operant/`, run `docker compose stop openclaw-gateway`, `docker compose pull`,
     and `docker compose up -d policy-audit`.
   - From source: the default `OPENCLAW_VERSION` is `2026.12.22`, so if your `.env`
     sets an older one, change it. Then run `docker compose build` and
     `docker compose up -d policy-audit`.
2. In the dashboard, open the OpenClaw view and click
   **Regenerate OpenClaw Config**.
3. Run `docker compose up -d`. The first start replaces older copies of the
   Slack, Teams, and Operant plugins, so it takes a little longer.

Each person's direct messages now have their own session. Earlier versions put
everyone's direct messages in one shared session.

From 0.7.0 the assistant asks people before it changes something in their connected
apps. To let an action run without asking, add an `allow` tool policy for it.

## Scheduled Workflows

Operant can author governed recurring agent runs and materialize them into
OpenClaw's cron subsystem: Operant owns the definition, RBAC, and audit;
OpenClaw executes. Use the dashboard **Workflows** tab (or the `/api/workflows*`
endpoints) to create a workflow with a name, an optional description, a `cron`
or `every` schedule, a target channel, and the message the agent should run.

- Authoring is owner/admin-only (`workflow:write`); every role except
  `billing_usage_admin` can read (`workflow:read`). A `timezone` applies to
  `cron` schedules only.
- Creating or applying a workflow runs `openclaw cron add|enable|disable` against
  the gateway. This needs the same operator device-pairing as the checks above,
  with the gateway's cron write-scopes approved.
- Materialization is **fails-soft**: if the control-plane device is not yet
  approved for cron scopes, the row is saved with `materialization_status="error"`
  and a scrubbed error rather than failing the request. Re-run **Apply** once the
  device is paired. The governed definition stays the source of truth either way.
- **Sync** reconciles each materialized row against `openclaw cron list`. A
  vanished gateway job is flagged `drift` and its stale id is cleared, so a later
  **Apply** re-adds a fresh job. Cron run history surfaces through the existing
  jobs mirror (cron-originated tasks carry `runtime: "cron"`).

### Scheduling from chat

Anyone who can talk to the assistant can ask it for a reminder or a recurring
task, for example "every weekday at 9, summarize open tickets here". They can
also ask it to list or cancel their own.

- A task runs as the person who set it up, with the access they have when it
  runs. Tool policies, approvals, and spending limits apply as if they had asked.
- Results go to the conversation where the task was set up.
- If that person can no longer use the assistant there, the task stops and says
  so. Operant does not know when someone's Slack account is deactivated, so
  remove them from the allowlist too.
- A scheduled run cannot schedule more tasks.
- A workspace wipe also stops scheduled tasks and workflows. Operant keeps only
  their OpenClaw job IDs, refuses each job when it next comes due, and removes it
  from OpenClaw then.
- Admins (`workflow:write`) can list and stop everyone's tasks in chat or under
  **Workflows**. Other people see only their own.

This does not need device pairing. OpenClaw's own `automations` tool is turned
off, because its jobs would not belong to anyone. After upgrading, choose
**Regenerate OpenClaw Config** and restart the gateway.

## Integration Credentials

Integration credentials are scoped either to the workspace (shared) or to a
specific Slack user. Leave the **Slack user ID** field blank in the dashboard's
Integration Credentials form to store one workspace-shared row (the
back-compatible default). Set a Slack user ID to store a per-user row, so each
employee can connect their own Gmail/GitHub/Linear/HubSpot token without
sharing it with the workspace. The SecretRef path encodes the scope as
`workspaces/<wsId>/integrations/<kind>/<key>` for shared rows and
`workspaces/<wsId>/users/<slackUserId>/integrations/<kind>/<key>` for
user-scoped rows, and each resolution is recorded as an
`integration_credential.resolved` audit row carrying the parsed `slackUserId`.

To verify customer-owned tool credentials, set
`OPERANT_LIVE_INTEGRATION_CREDENTIALS` to comma-separated `kind/key=ENV_VAR`
entries, for example `github/api-token=GITHUB_TOKEN`.

For labels or structured metadata, use `OPERANT_LIVE_INTEGRATION_CREDENTIALS_JSON`,
a JSON array of objects with `kind`, `key`, optional `label`, optional
`slackUserId`, and either `secretValueEnv` or `secretValue`. Prefer
`secretValueEnv`; generated reports redact referenced env values and
inline JSON secret values before writing evidence.

## Docker Sandbox Overlay

Base Compose intentionally does not mount the host Docker socket into the
OpenClaw gateway, so generated OpenClaw config sets
`agents.defaults.sandbox.mode=off` by default. For Docker-backed OpenClaw tool
sandboxing, use a dedicated single-trust-boundary Docker host:

```bash
pnpm compose:up -- --env .env.acme --file docker-compose.sandbox.yml -d
pnpm compose:smoke -- --env .env.acme --file docker-compose.sandbox.yml --profile queue
```

The overlay sets `OPERANT_OPENCLAW_SANDBOX_MODE=docker`, builds a local gateway
image with Docker CLI installed, adds the gateway process to
`OPENCLAW_DOCKER_GID`, and bootstraps OpenClaw's default sandbox runtime image.
Mounting the Docker socket gives the gateway broad control over the Docker host,
so do not use the overlay on a shared host for unrelated workspaces.
