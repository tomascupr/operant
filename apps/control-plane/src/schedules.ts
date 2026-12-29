import type { z } from "zod";
import { audit, principalAuditIds, type AuditActor, type ChatPrincipal, type Queryable, type Workspace } from "./audit.js";
import { evaluatePolicy } from "./policy.js";
import { redactRecordForPersistence } from "./redaction.js";
import type { ChannelPolicyRecord, pluginScheduleCreateSchema } from "./schema.js";

type AccessPolicy = { allowedDmUserIds: string[]; allowedTeamsDmUserIds: string[]; channelPolicies: ChannelPolicyRecord[] };

export type ScheduledRunDecision =
  // Not a job Operant knows, for example one an operator added with the OpenClaw CLI.
  | { status: "unknown" }
  | { status: "run"; principalId: string; name: string }
  | { status: "stop"; notice: string | null; remove: boolean };

async function auditSchedule(db: Queryable, workspace: Workspace, actor: AuditActor, eventType: string, id: string, metadata: Record<string, unknown>, outcome = "success") {
  await audit(db, {
    companyId: workspace.company_id,
    workspaceId: workspace.id,
    ...actor,
    eventType,
    resourceType: "workflow",
    resourceId: id,
    outcome,
    metadata: { source: "chat", ...metadata },
  });
}

export async function createSchedule(db: Queryable, workspace: Workspace, principal: ChatPrincipal, input: z.infer<typeof pluginScheduleCreateSchema>) {
  const safe = redactRecordForPersistence({ name: input.name, message: input.message }) as { name: string; message: string };
  const targetChannel = input.delivery.to.replace(/^(channel|user):/, "");
  // One-off times are stored as UTC ISO strings, so they compare as text.
  await db.query(
    `DELETE FROM scheduled_workflows WHERE workspace_id = $1 AND schedule_kind = 'at' AND schedule_expression < $2`,
    [workspace.id, new Date(Date.now() - 7 * 86_400_000).toISOString()],
  );
  const inserted = await db.query(
    `INSERT INTO scheduled_workflows
       (workspace_id, owner_principal_id, owner_platform, name, schedule_kind, schedule_expression, timezone, target_channel, message, delivery)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id, name, message`,
    [workspace.id, principal.principalId, principal.platform, safe.name, input.scheduleKind, input.scheduleExpression, input.timezone ?? null, targetChannel, safe.message, input.delivery],
  );
  const row = inserted.rows[0];
  await auditSchedule(db, workspace, principalAuditIds(principal), "workflow.created", row.id, {
    name: row.name,
    scheduleKind: input.scheduleKind,
    scheduleExpression: input.scheduleExpression,
    targetChannel,
  });
  return row as { id: string; name: string; message: string };
}

export async function attachScheduleJob(db: Queryable, workspace: Workspace, input: { id: string; jobId: string | null; error?: string }): Promise<boolean> {
  const updated = await db.query(
    `UPDATE scheduled_workflows
     SET openclaw_cron_id = $3, enabled = $3::text IS NOT NULL, materialization_error = $4,
         materialization_status = CASE WHEN $3::text IS NULL THEN 'error' ELSE 'materialized' END,
         last_materialized_at = now(), updated_at = now()
     WHERE id = $1 AND workspace_id = $2 AND delivery IS NOT NULL AND openclaw_cron_id IS NULL AND enabled`,
    [input.id, workspace.id, input.jobId, input.error ?? null],
  );
  return Boolean(updated.rowCount);
}

export async function listSchedules(db: Queryable, workspace: Workspace, principal: ChatPrincipal, everyone: boolean) {
  const rows = await db.query(
    `SELECT id, owner_principal_id, name, schedule_kind, schedule_expression, timezone, target_channel, message
     FROM scheduled_workflows
     WHERE workspace_id = $1 AND enabled AND ($2::text IS NULL OR owner_principal_id = $2)
       AND NOT (schedule_kind = 'at' AND schedule_expression < $3)
     ORDER BY created_at DESC
     LIMIT 100`,
    [workspace.id, everyone ? null : principal.principalId, new Date().toISOString()],
  );
  return rows.rows.map(({ message, ...row }) => ({
    ...row,
    // An admin may ask in a shared channel, so other people's text stays out of the answer.
    ...(row.owner_principal_id === principal.principalId ? { message } : {}),
  }));
}

// Every scheduled run asks Operant first, so clearing `enabled` stops the task even when the
// job is still in OpenClaw. `ownerId` limits this to that person's own tasks; null allows any.
export async function stopSchedule(db: Queryable, workspace: Workspace, id: string, by: { ownerId: string | null; actor: AuditActor; source: "chat" | "dashboard" }): Promise<{ name: string; jobId: string | null } | null> {
  const stopped = await db.query(
    `UPDATE scheduled_workflows
     SET enabled = false, materialization_status = 'disabled', updated_at = now()
     WHERE id = $1 AND workspace_id = $2 AND delivery IS NOT NULL AND enabled AND ($3::text IS NULL OR owner_principal_id = $3)
     RETURNING name, openclaw_cron_id`,
    [id, workspace.id, by.ownerId],
  );
  const row = stopped.rows[0];
  if (!row) return null;
  await auditSchedule(db, workspace, by.actor, "workflow.stopped", id, { name: row.name, source: by.source });
  return { name: row.name, jobId: row.openclaw_cron_id };
}

// A scheduled run acts as whoever set it up, with the access they have now.
export async function startScheduledRun(db: Queryable, workspace: Workspace, jobId: string, loadPolicy: () => Promise<AccessPolicy>): Promise<ScheduledRunDecision> {
  const found = await db.query(
    `SELECT id, owner_principal_id, owner_platform, name, target_channel, enabled, delivery IS NOT NULL AS from_chat
     FROM scheduled_workflows WHERE workspace_id = $1 AND openclaw_cron_id = $2`,
    [workspace.id, jobId],
  );
  const row = found.rows[0];
  if (!row) {
    const wiped = await db.query(
      `SELECT 1 FROM wiped_schedule_jobs WHERE workspace_id = $1 AND openclaw_cron_id = $2`,
      [workspace.id, jobId],
    );
    return wiped.rowCount ? { status: "stop", notice: null, remove: true } : { status: "unknown" };
  }
  // Dashboard workflows keep their job so an admin can enable them again.
  if (!row.enabled) return { status: "stop", notice: null, remove: row.from_chat };

  const principal: ChatPrincipal = { platform: row.owner_platform, principalId: row.owner_principal_id };
  const target: string = row.target_channel;
  const inChannel = principal.platform === "slack" && /^[CG]/.test(target);
  const access = evaluatePolicy({
    channelType: principal.platform,
    principalId: principal.principalId,
    chatType: inChannel ? "channel" : "direct",
    slackChannelId: inChannel ? target : undefined,
    action: "message",
    resource: principal.platform,
    userRoleNames: [],
  }, { ...(await loadPolicy()), toolPolicies: [] });
  if (access.effect === "deny") {
    await db.query(
      `UPDATE scheduled_workflows
       SET enabled = false, materialization_status = 'disabled', materialization_error = $2, updated_at = now()
       WHERE id = $1`,
      [row.id, access.reasons.join(" ")],
    );
    await auditSchedule(db, workspace, principalAuditIds(principal), "workflow.stopped", row.id, { name: row.name, reasons: access.reasons }, "deny");
    return {
      status: "stop",
      notice: `I stopped the scheduled task "${row.name}" because the person who set it up can no longer use me here.`,
      // Removing a job during its own run also drops the notice. The next run removes it.
      remove: false,
    };
  }
  await auditSchedule(db, workspace, principalAuditIds(principal), "workflow.run_started", row.id, { name: row.name });
  return { status: "run", principalId: principal.principalId, name: row.name };
}
