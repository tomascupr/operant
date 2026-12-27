import { audit, type Queryable } from "./audit.js";
import { withTransaction, type Database } from "./db.js";

type Workspace = { id: string; company_id: string };

export type SpendingRecord = {
  id: string;
  principalId: string | null;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
};

export type SpendingStatus = {
  limited: boolean;
  refusal: string | null;
  alerts: string[];
  adminSlackUserIds: string[];
};

const WARN_PERCENT = 80;
// Months are UTC, so the reset does not depend on the database's time zone.
const MONTH_START = "date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'";

async function loadLimits(db: Queryable, workspaceId: string): Promise<{ workspace: number | null; person: number | null }> {
  const result = await db.query(
    `SELECT monthly_limit_usd::float8 AS workspace, person_monthly_limit_usd::float8 AS person
     FROM workspace_settings WHERE workspace_id = $1`,
    [workspaceId],
  );
  return result.rows[0] ?? { workspace: null, person: null };
}

export async function recordSpending(db: Queryable, workspaceId: string, record: SpendingRecord): Promise<void> {
  await db.query(
    `INSERT INTO model_spending (id, workspace_id, principal_id, provider, model, input_tokens, output_tokens, cost_usd)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (id) DO NOTHING`,
    [record.id, workspaceId, record.principalId, record.provider, record.model, record.inputTokens, record.outputTokens, record.costUsd],
  );
}

// Says whether a new run may start, and which warnings admins have not had yet. Used both
// after a run is recorded and before one starts, because lowering a limit can cross a
// threshold without any new spending.
export async function spendingStatus(pool: Database, workspace: Workspace, principalId: string | null): Promise<SpendingStatus> {
  const limits = await loadLimits(pool, workspace.id);
  if (limits.workspace === null && limits.person === null) {
    return { limited: false, refusal: null, alerts: [], adminSlackUserIds: [] };
  }
  return withTransaction(pool, async (db) => {
    const totals = await db.query(
      `SELECT COALESCE(sum(cost_usd), 0)::float8 AS workspace,
              COALESCE(sum(cost_usd) FILTER (WHERE principal_id = $2), 0)::float8 AS person,
              COALESCE(array_agg(DISTINCT provider || '/' || model) FILTER (WHERE cost_usd IS NULL), '{}') AS unpriced,
              to_char(date_trunc('month', now() AT TIME ZONE 'UTC') + interval '1 month', 'FMMonth FMDD') AS resets_on
       FROM model_spending
       WHERE workspace_id = $1 AND created_at >= ${MONTH_START}`,
      [workspace.id, principalId],
    );
    const { unpriced, resets_on: resetsOn, ...spent } = totals.rows[0];
    const alerts: string[] = [];
    // True the first time only, even when several runs cross a threshold together.
    const claimAlert = async (subject: string, percent: number, limit: number) => {
      const inserted = await db.query(
        `INSERT INTO spending_alerts (workspace_id, month, subject, percent, limit_usd)
         VALUES ($1, date_trunc('month', now() AT TIME ZONE 'UTC')::date, $2, $3, $4)
         ON CONFLICT DO NOTHING RETURNING percent`,
        [workspace.id, subject, percent, limit],
      );
      if (!inserted.rowCount) return false;
      await audit(db, {
        companyId: workspace.company_id,
        workspaceId: workspace.id,
        eventType: "spending.alert",
        resourceType: "spending_limit",
        metadata: { subject, percent, limitUsd: limit },
      });
      return true;
    };

    let refusal: string | null = null;
    const scopes = [
      { subject: "workspace", limit: limits.workspace, used: spent.workspace, who: "This workspace", whose: "This workspace's" },
      ...(principalId
        ? [{ subject: principalId, limit: limits.person, used: spent.person, who: `<@${principalId}>`, whose: "Your" }]
        : []),
    ];
    for (const { subject, limit, used, who, whose } of scopes) {
      if (limit === null) continue;
      const amounts = `$${used.toFixed(2)} of the $${limit.toFixed(2)} monthly limit`;
      if (used >= limit) {
        // Avoid the words "spending limit" here: OpenClaw takes them for the model provider's
        // own billing error and replaces the whole message.
        refusal ??= `${whose} AI budget for this month is used up, so I can't start anything new until ${resetsOn}. An admin can raise it in Operant.`;
        // Claim the earlier warning too, so it cannot arrive after this one.
        await claimAlert(subject, WARN_PERCENT, limit);
        if (await claimAlert(subject, 100, limit)) {
          alerts.push(`${who} has used ${amounts}. New requests are refused until ${resetsOn}, or until you raise the limit in Operant.`);
        }
      } else if (used >= (limit * WARN_PERCENT) / 100 && (await claimAlert(subject, WARN_PERCENT, limit))) {
        alerts.push(`${who} has used ${amounts}. At 100%, new requests are refused until ${resetsOn}.`);
      }
    }
    for (const model of unpriced as string[]) {
      if (await claimAlert(`unpriced:${model}`, 0, 0)) {
        alerts.push(`OpenClaw has no price for ${model}, so its use does not count toward spending limits. Pick a model with a known price for limits to work.`);
      }
    }

    return { limited: true, refusal, alerts, adminSlackUserIds: alerts.length ? await loadAdminSlackUserIds(db, workspace) : [] };
  });
}

// Whoever can change the limits is told about them.
async function loadAdminSlackUserIds(db: Queryable, workspace: Workspace): Promise<string[]> {
  const result = await db.query(
    `SELECT DISTINCT u.slack_user_id
     FROM users u
     JOIN role_assignments ra ON ra.user_id = u.id AND (ra.workspace_id IS NULL OR ra.workspace_id = $2)
     JOIN role_permissions rp ON rp.role_id = ra.role_id
     JOIN permissions p ON p.id = rp.permission_id
     WHERE u.company_id = $1 AND u.slack_user_id IS NOT NULL
       AND 'settings:update' LIKE replace(p.action, '*', '%') AND 'workspace' LIKE replace(p.resource, '*', '%')`,
    [workspace.company_id, workspace.id],
  );
  return result.rows.map((row) => row.slack_user_id);
}

export async function spendingSummary(db: Queryable, workspaceId: string) {
  const limits = await loadLimits(db, workspaceId);
  const people = await db.query(
    `SELECT principal_id, COALESCE(sum(cost_usd), 0)::float8 AS cost_usd,
            COALESCE(sum(input_tokens + output_tokens) FILTER (WHERE cost_usd IS NULL), 0)::float8 AS unpriced_tokens
     FROM model_spending
     WHERE workspace_id = $1 AND created_at >= ${MONTH_START}
     GROUP BY principal_id
     ORDER BY cost_usd DESC, principal_id`,
    [workspaceId],
  );
  return {
    limitUsd: limits.workspace,
    personLimitUsd: limits.person,
    spentUsd: people.rows.reduce((sum, row) => sum + row.cost_usd, 0),
    byPerson: people.rows,
  };
}
