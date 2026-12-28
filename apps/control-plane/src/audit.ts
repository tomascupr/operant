import type { Database } from "./db.js";
import { redactRecordForPersistence } from "./redaction.js";
import type { ChatPlatform } from "./schema.js";

export type Queryable = Pick<Database, "query">;
export type Workspace = { id: string; company_id: string };
export type AuditActor = { actorUserId?: string | null; actorSlackUserId?: string | null; actorTeamsAadUserId?: string | null };
export type ChatPrincipal = {
  platform: ChatPlatform;
  principalId: string;
};

export function principalAuditIds(principal: ChatPrincipal | null): { actorSlackUserId: string | null; actorTeamsAadUserId: string | null } {
  return {
    actorSlackUserId: principal?.platform === "slack" ? principal.principalId : null,
    actorTeamsAadUserId: principal?.platform === "msteams" ? principal.principalId : null,
  };
}

export async function audit(pool: Queryable, input: AuditActor & {
  companyId?: string;
  workspaceId?: string;
  eventType: string;
  resourceType: string;
  resourceId?: string;
  outcome?: string;
  metadata?: Record<string, unknown>;
}) {
  await pool.query(
    `INSERT INTO audit_logs (company_id, workspace_id, actor_user_id, actor_slack_user_id, actor_teams_aad_user_id, event_type, resource_type, resource_id, outcome, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      input.companyId ?? null,
      input.workspaceId ?? null,
      input.actorUserId ?? null,
      input.actorSlackUserId ?? null,
      input.actorTeamsAadUserId ?? null,
      input.eventType,
      input.resourceType,
      input.resourceId ?? null,
      input.outcome ?? "success",
      redactRecordForPersistence(input.metadata ?? {}),
    ],
  );
}
