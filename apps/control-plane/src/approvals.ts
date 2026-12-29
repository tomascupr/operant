import { createHmac } from "node:crypto";
import type { z } from "zod";
import { audit, type AuditActor, type Queryable, type Workspace } from "./audit.js";
import { withTransaction, type Database } from "./db.js";
import type { summarizeApprovalRequirement } from "./policy.js";
import { redactRecordForPersistence } from "./redaction.js";
import type { pluginApprovalRequestSchema } from "./schema.js";
import { decryptSecret, encryptSecret } from "./secrets.js";

// The exact call to run after approval, and where to report back. Stored encrypted because
// the arguments can hold anything; approvers see the redacted copy in `payload`.
export type ApprovalRequest = z.infer<typeof pluginApprovalRequestSchema>;

export type ApprovalRequirement = ReturnType<typeof summarizeApprovalRequirement> & { selfConfirm?: true };

export type ApprovalActor = {
  userId: string | null;
  slackUserId: string | null;
  teamsAadUserId: string | null;
  // `platform:id` tags, with the platform the actor is deciding from first.
  principals: string[];
};

export type ApprovalDecisionResult = { statusCode: number; body: Record<string, unknown> };

export const APPROVAL_COLUMNS = `id, workspace_id, requested_by_user_id, status, action, resource, payload,
  decided_by_user_id, decided_at, created_at, expires_at, execution_status`;

const APPROVAL_TTL = "24 hours";
// Longer than the plugin's own request timeouts, so only a crashed run is swept up.
const CLAIM_TIMEOUT = "5 minutes";

function uniqueIds(value: unknown): string[] {
  return Array.isArray(value)
    ? Array.from(new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0)))
    : [];
}

export async function createApproval(pool: Database, input: {
  workspace: Workspace;
  actor: AuditActor;
  action: string;
  resource: string;
  payload: Record<string, unknown>;
  requirement: ApprovalRequirement;
  execution?: { request: ApprovalRequest; masterKey: Buffer };
}): Promise<{ approval: Record<string, any>; duplicate: boolean } | null> {
  const { workspace, actor, action, resource, requirement, execution } = input;
  const record = (db: Queryable, eventType: string, resourceId?: string) => audit(db, {
    companyId: workspace.company_id,
    workspaceId: workspace.id,
    ...actor,
    eventType,
    resourceType: "approval",
    resourceId,
    outcome: resourceId ? undefined : "deny",
    metadata: { action, resource, approvalRequirement: requirement },
  });
  if (requirement.approverSlackUserIds.length + requirement.approverTeamsUserIds.length < 1) {
    await record(pool, "approval.request_denied");
    return null;
  }
  const request = execution ? JSON.stringify(execution.request) : null;
  const requestHash = execution && request ? createHmac("sha256", execution.masterKey).update(request).digest("hex") : null;
  return withTransaction(pool, async (db) => {
    if (requestHash) await expirePending(db, workspace.id);
    const inserted = await db.query(
      `INSERT INTO approvals (workspace_id, requested_by_user_id, action, resource, payload,
                              request_encrypted, request_hash, execution_status, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $8::text IS NULL THEN NULL ELSE now() + $9::interval END)
       ON CONFLICT (workspace_id, request_hash) WHERE status = 'pending' AND request_hash IS NOT NULL DO NOTHING
       RETURNING ${APPROVAL_COLUMNS}`,
      [
        workspace.id,
        actor.actorUserId ?? null,
        action,
        resource,
        { ...redactRecordForPersistence(input.payload), operantApproval: requirement },
        execution && request ? encryptSecret(request, execution.masterKey) : null,
        requestHash,
        execution ? "queued" : null,
        APPROVAL_TTL,
      ],
    );
    if (!inserted.rowCount) {
      const existing = await db.query(
        `SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE workspace_id = $1 AND request_hash = $2 ORDER BY created_at DESC LIMIT 1`,
        [workspace.id, requestHash],
      );
      return { approval: existing.rows[0], duplicate: true };
    }
    await record(db, "approval.requested", inserted.rows[0].id);
    return { approval: inserted.rows[0], duplicate: false };
  });
}

async function expirePending(db: Queryable, workspaceId: string): Promise<void> {
  // Only queued approvals expire. Saying so lets this frequent check use the open-approvals index.
  await db.query(
    "UPDATE approvals SET status = 'expired' WHERE workspace_id = $1 AND execution_status = 'queued' AND status = 'pending' AND expires_at <= now()",
    [workspaceId],
  );
}

export type ClaimedApproval = {
  approvalId: string;
  outcome: "run" | "denied" | "expired" | "policy_denied" | "unconfirmed";
  request: ApprovalRequest;
};

// Hands out each settled approval once. A run that was claimed but never reported back may
// or may not have happened, so it is surfaced as unconfirmed and never handed out to run again.
export async function claimApproval(pool: Database, input: {
  workspace: Workspace;
  masterKey: Buffer;
  isDeniedByPolicy: (request: ApprovalRequest) => Promise<boolean>;
}): Promise<ClaimedApproval | null> {
  const { workspace } = input;
  await expirePending(pool, workspace.id);
  return withTransaction(pool, async (client) => {
    const next = await client.query(
      `SELECT id, status, execution_status, request_encrypted, expires_at <= now() AS stale
       FROM approvals
       WHERE workspace_id = $1
         AND ((execution_status = 'queued' AND status <> 'pending')
           OR (execution_status = 'running' AND claimed_at < now() - $2::interval))
       ORDER BY created_at
       LIMIT 1
       FOR UPDATE SKIP LOCKED`,
      [workspace.id, CLAIM_TIMEOUT],
    );
    const row = next.rows[0];
    if (!row) {
      return null;
    }
    const request = JSON.parse(decryptSecret(row.request_encrypted, input.masterKey)) as ApprovalRequest;
    const outcome: ClaimedApproval["outcome"] = row.execution_status === "running" ? "unconfirmed"
      : row.status !== "approved" ? row.status
        : row.stale ? "expired"
          : await input.isDeniedByPolicy(request) ? "policy_denied"
            : "run";
    const executionStatus = outcome === "run" ? "running" : outcome === "unconfirmed" ? "unconfirmed" : "not_run";
    await client.query(
      `UPDATE approvals
       SET execution_status = $2, claimed_at = now(),
           request_encrypted = CASE WHEN $2 = 'running' THEN request_encrypted END
       WHERE id = $1`,
      [row.id, executionStatus],
    );
    await auditExecution(client, workspace, row.id, executionStatus, { reason: outcome });
    return { approvalId: row.id, outcome, request };
  });
}

export async function completeApproval(pool: Database, input: {
  workspace: Workspace;
  approvalId: string;
  outcome: "succeeded" | "failed" | "unconfirmed";
}): Promise<boolean> {
  return withTransaction(pool, async (db) => {
    const updated = await db.query(
      `UPDATE approvals SET execution_status = $3, request_encrypted = NULL
       WHERE id = $1 AND workspace_id = $2 AND execution_status = 'running'`,
      [input.approvalId, input.workspace.id, input.outcome],
    );
    if (!updated.rowCount) return false;
    await auditExecution(db, input.workspace, input.approvalId, input.outcome);
    return true;
  });
}

function auditExecution(db: Queryable, workspace: Workspace, approvalId: string, status: string, metadata: Record<string, unknown> = {}) {
  return audit(db, {
    companyId: workspace.company_id,
    workspaceId: workspace.id,
    eventType: `approval.execution_${status}`,
    resourceType: "approval",
    resourceId: approvalId,
    outcome: status,
    metadata,
  });
}

// The one path that decides an approval, shared by every surface that can approve. The row
// lock serializes concurrent approvers so the threshold is counted once.
export async function decideApproval(pool: Database, input: {
  workspace: Workspace;
  approvalId: string;
  status: "approved" | "denied";
  always?: boolean;
  actor: ApprovalActor;
}): Promise<ApprovalDecisionResult> {
  const { workspace, approvalId, status, actor } = input;
  return withTransaction(pool, async (client) => {
    const pending = await client.query(
      `SELECT payload, requested_by_user_id
       FROM approvals
       WHERE id = $1 AND workspace_id = $2 AND status = 'pending'
         AND (expires_at IS NULL OR expires_at > now())
       LIMIT 1
       FOR UPDATE`,
      [approvalId, workspace.id],
    );
    if (!pending.rowCount) {
      return { statusCode: 404, body: { error: "This was already answered, or it expired" } };
    }
    const requirement = pending.rows[0].payload?.operantApproval ?? {};
    const requiredApprovers = [
      ...uniqueIds(requirement.approverSlackUserIds).map((id) => `slack:${id}`),
      ...uniqueIds(requirement.approverTeamsUserIds).map((id) => `msteams:${id}`),
    ];
    const minApprovals = Math.max(1, Number.isInteger(Number(requirement.minApprovals)) ? Number(requirement.minApprovals) : 1);
    const matchingPrincipal = actor.principals.find((tag) => requiredApprovers.includes(tag));
    const record = (eventType: string, metadata: Record<string, unknown>, outcome?: string) => audit(client, {
      companyId: workspace.company_id,
      workspaceId: workspace.id,
      actorUserId: actor.userId,
      eventType,
      resourceType: "approval",
      resourceId: approvalId,
      outcome,
      metadata: {
        ...metadata,
        minApprovals,
        actorSlackUserId: actor.slackUserId,
        actorTeamsAadUserId: actor.teamsAadUserId,
        actorPrincipal: matchingPrincipal ?? actor.principals[0] ?? null,
      },
    });
    const refuse = async (reason: string, statusCode: number, body: Record<string, unknown>) => {
      await record("approval.decision_denied", { reason, requiredApprovers }, "deny");
      return { statusCode, body };
    };

    // Separation of duties, unless the request is for the requester to confirm. Denying your
    // own request is always allowed: that is just cancelling it.
    if (status === "approved" && !requirement.selfConfirm && actor.userId && pending.rows[0].requested_by_user_id === actor.userId) {
      return await refuse("self_approval", 403, { error: "You cannot approve your own request" });
    }
    if (requiredApprovers.length < 1 || minApprovals > requiredApprovers.length) {
      return await refuse("invalid_approval_requirement", 409, {
        error: "Approval is missing a valid configured approver requirement", requiredApprovers, minApprovals,
      });
    }
    if (!matchingPrincipal) {
      return await refuse("not_an_approver", 403, { error: "Approval decision requires a configured approver", requiredApprovers });
    }
    const existing = await client.query(
      `SELECT status
       FROM approval_decisions
       WHERE approval_id = $1 AND workspace_id = $2 AND decided_by_user_id = $3
       LIMIT 1`,
      [approvalId, workspace.id, actor.userId],
    );
    if (existing.rowCount) {
      return await refuse("duplicate_decision", 409, { error: "Approval decision already recorded", status: existing.rows[0].status });
    }

    await client.query(
      `INSERT INTO approval_decisions (workspace_id, approval_id, decided_by_user_id, status)
       VALUES ($1, $2, $3, $4)`,
      [workspace.id, approvalId, actor.userId, status],
    );
    const counted = await client.query(
      `SELECT count(DISTINCT decided_by_user_id)::int AS approvals_received
       FROM approval_decisions
       WHERE approval_id = $1 AND workspace_id = $2 AND status = 'approved'`,
      [approvalId, workspace.id],
    );
    const approvalsReceived = counted.rows[0]?.approvals_received ?? 0;
    // A requester without an Operant account has no user ID to count.
    const settled = status === "denied" || requirement.selfConfirm || approvalsReceived >= minApprovals;
    const always = Boolean(input.always && status === "approved" && requirement.selfConfirm);
    if (always) {
      await client.query(
        `INSERT INTO always_allowed_actions (workspace_id, principal_id, action)
         SELECT workspace_id, $3, action FROM approvals WHERE id = $1 AND workspace_id = $2
         ON CONFLICT DO NOTHING`,
        [approvalId, workspace.id, actor.slackUserId],
      );
    }
    const result = settled
      ? await client.query(
        `UPDATE approvals
         SET status = $4, decided_by_user_id = $3, decided_at = now()
         WHERE id = $1 AND workspace_id = $2 AND status = 'pending'
         RETURNING ${APPROVAL_COLUMNS}`,
        [approvalId, workspace.id, actor.userId, status],
      )
      : await client.query(
        `SELECT ${APPROVAL_COLUMNS}
         FROM approvals
         WHERE id = $1 AND workspace_id = $2`,
        [approvalId, workspace.id],
      );
    await record(settled ? `approval.${status}` : "approval.approval_recorded", { approvalsReceived, ...(always ? { alwaysAllowed: true } : {}) });
    return { statusCode: 200, body: { ...result.rows[0], approvalDecision: { status: settled ? status : "pending", approvalsReceived, minApprovals } } };
  });
}

// Whether this is a request that this person was asked to confirm, which takes no Operant role.
export async function isOwnConfirmation(db: Queryable, workspaceId: string, approvalId: string, slackUserId: string): Promise<boolean> {
  const own = await db.query(
    `SELECT 1 FROM approvals
     WHERE id = $1 AND workspace_id = $2
       AND payload->'operantApproval' @> jsonb_build_object('selfConfirm', true, 'approverSlackUserIds', jsonb_build_array($3::text))`,
    [approvalId, workspaceId, slackUserId],
  );
  return Boolean(own.rowCount);
}

export async function listAlwaysAllowed(db: Queryable, workspaceId: string, principalId: string): Promise<Array<{ action: string; created_at: string }>> {
  const allowed = await db.query(
    "SELECT action, created_at FROM always_allowed_actions WHERE workspace_id = $1 AND principal_id = $2 ORDER BY action",
    [workspaceId, principalId],
  );
  return allowed.rows;
}
