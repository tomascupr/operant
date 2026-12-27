import { audit } from "./audit.js";
import type { Database } from "./db.js";

export type ApprovalActor = {
  userId: string | null;
  slackUserId: string | null;
  teamsAadUserId: string | null;
  // `platform:id` tags, with the platform the actor is deciding from first.
  principals: string[];
};

export type ApprovalDecisionResult = { statusCode: number; body: Record<string, unknown> };

const APPROVAL_COLUMNS = `id, workspace_id, requested_by_user_id, status, action, resource, payload,
  decided_by_user_id, decided_at, created_at`;

function uniqueIds(value: unknown): string[] {
  return Array.isArray(value)
    ? Array.from(new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0)))
    : [];
}

// The one path that decides an approval, shared by every surface that can approve. The row
// lock serializes concurrent approvers so the threshold is counted once.
export async function decideApproval(pool: Database, input: {
  workspace: { id: string; company_id: string };
  approvalId: string;
  status: "approved" | "denied";
  actor: ApprovalActor;
}): Promise<ApprovalDecisionResult> {
  const { workspace, approvalId, status, actor } = input;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const pending = await client.query(
      `SELECT payload
       FROM approvals
       WHERE id = $1 AND workspace_id = $2 AND status = 'pending'
       LIMIT 1
       FOR UPDATE`,
      [approvalId, workspace.id],
    );
    if (!pending.rowCount) {
      await client.query("COMMIT");
      return { statusCode: 404, body: { error: "Pending approval not found" } };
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
      await client.query("COMMIT");
      return { statusCode, body };
    };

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
    const settled = status === "denied" || approvalsReceived >= minApprovals;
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
    await record(settled ? `approval.${status}` : "approval.approval_recorded", { approvalsReceived });
    await client.query("COMMIT");
    return { statusCode: 200, body: { ...result.rows[0], approvalDecision: { status, approvalsReceived, minApprovals } } };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
