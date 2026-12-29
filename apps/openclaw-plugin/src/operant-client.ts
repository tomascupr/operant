export type PolicyEffect = "allow" | "deny" | "approval_required" | "confirm";

export interface PolicyDecision {
  effect: PolicyEffect;
  reasons: string[];
}

export interface PluginUserContext {
  sessionKey: string;
  workspaceId: string;
  slackUserId: string | null;
  roles: string[];
}

export interface PolicyCheckInput {
  principalId: string | null;
  tool: string;
  action: string;
  readOnly?: boolean;
}

export interface PipedreamAppSummary {
  id: string | null;
  name: string;
  slug: string;
  description: string | null;
  category: string | null;
}

export interface PipedreamAccountSummary {
  id: string;
  app: string | null;
  appName: string | null;
  externalUserId: string | null;
  name: string | null;
  healthy: boolean | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface PipedreamConnectTokenResult {
  app: string | null;
  expiresAt: string | null;
  connectLinkUrl: string;
}

export interface MemoryEntry {
  id: string;
  content: string;
  visibility: "private" | "team";
  scope_key: string | null;
  tags: string[];
  created_at: string;
  updated_at: string;
}

export interface SkillEntry {
  id: string;
  name: string;
  trigger_hint: string;
  body: string;
  tags: string[];
}

export interface MemoryWriteInput {
  principalId: string;
  content: string;
  visibility?: "private" | "team";
  scopeKey?: string;
  tags?: string[];
}

export interface MemorySearchInput {
  principalId: string;
  includePrivate: boolean;
  q?: string;
  tags?: string[];
  limit?: number;
}

export interface ApprovalOrigin {
  channel: string;
  to: string;
  accountId?: string;
  threadId?: string;
  sessionKey?: string;
}

export interface ApprovalRequest {
  principalId: string;
  toolName: string;
  app: string;
  action: string;
  args: Record<string, unknown>;
  // The requester confirms this themselves.
  confirm?: true;
  origin?: ApprovalOrigin;
}

export interface ApprovalTicket {
  status: "pending";
  approvalId: string;
  duplicate: boolean;
  expiresAt: string;
  preview: unknown;
  approverSlackUserIds: string[];
  approverTeamsUserIds: string[];
  minApprovals: number;
  cardSlackUserIds: string[];
}

export interface ApprovalDecisionResult {
  ok: boolean;
  error?: string;
  status?: "pending" | "approved" | "denied";
  action?: string;
  approvalDecision?: { approvalsReceived: number; minApprovals: number };
}

export interface ClaimedApproval {
  approvalId: string;
  outcome: "run" | "denied" | "expired" | "policy_denied" | "unconfirmed";
  request: ApprovalRequest;
}

export interface SpendingRecord {
  id: string;
  principalId: string | null;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  // Null when OpenClaw knows no price for the model.
  costUsd: number | null;
}

export interface SpendingStatus {
  limited: boolean;
  refusal: string | null;
  alerts: string[];
  adminSlackUserIds: string[];
}

export interface ScheduleInput {
  principalId: string;
  name: string;
  message: string;
  scheduleKind: "at" | "every" | "cron";
  scheduleExpression: string;
  timezone?: string;
  delivery: Omit<ApprovalOrigin, "sessionKey">;
}

export type ScheduledRunDecision =
  | { status: "unknown" }
  | { status: "run"; principalId: string; name: string }
  | { status: "stop"; notice: string | null; remove: boolean };

export interface OperantClient {
  createSchedule(input: ScheduleInput): Promise<{ id: string; name: string; message: string }>;
  attachSchedule(input: { id: string; jobId: string | null; error?: string }): Promise<{ attached: boolean }>;
  listSchedules(input: { principalId: string; everyone: boolean }): Promise<{ schedules: Record<string, unknown>[] }>;
  cancelSchedule(input: { principalId: string; id: string }): Promise<{ name: string; jobId: string | null }>;
  startScheduledRun(input: { jobId: string }): Promise<ScheduledRunDecision>;
  checkSpending(input: { principalId: string | null }): Promise<SpendingStatus>;
  recordSpending(input: SpendingRecord): Promise<SpendingStatus>;
  requestApproval(input: ApprovalRequest): Promise<ApprovalTicket | { status: "no_approval_rule"; action: string; resource: string }>;
  decideApproval(input: { approvalId: string; status: "approved" | "denied"; always?: boolean; slackUserId: string }): Promise<ApprovalDecisionResult>;
  claimApproval(): Promise<{ claim: ClaimedApproval | null }>;
  completeApproval(input: { approvalId: string; outcome: "succeeded" | "failed" | "unconfirmed" }): Promise<{ recorded: boolean }>;
  getUserContext(sessionKey: string): Promise<PluginUserContext>;
  checkPolicy(input: PolicyCheckInput): Promise<PolicyDecision>;
  searchPipedreamApps(input: { q?: string; limit?: number }): Promise<{ apps: PipedreamAppSummary[]; pageInfo?: Record<string, unknown> | null }>;
  createPipedreamConnectToken(input: { principalId: string; appSlug?: string }): Promise<PipedreamConnectTokenResult>;
  listPipedreamAccounts(input: { principalId: string; app?: string }): Promise<{ accounts: PipedreamAccountSummary[] }>;
  writeMemory(input: MemoryWriteInput): Promise<{ id: string; createdAt: string }>;
  searchMemory(input: MemorySearchInput): Promise<{ entries: MemoryEntry[] }>;
  searchSkills(input: Omit<MemorySearchInput, "includePrivate">): Promise<{ skills: SkillEntry[] }>;
}

export interface OperantClientOptions {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
}

export class OperantClientError extends Error {
  constructor(public readonly endpoint: string, public readonly status: number, message: string) {
    super(`${endpoint} responded ${status}: ${message}`);
    this.name = "OperantClientError";
  }
}

const DEFAULT_TIMEOUT_MS = 10_000;

export function createOperantClient({ baseUrl, token, fetchImpl = fetch }: OperantClientOptions): OperantClient {
  const root = baseUrl.replace(/\/$/, "");
  async function post<T>(endpoint: string, body: unknown): Promise<T> {
    const response = await fetchImpl(`${root}${endpoint}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new OperantClientError(endpoint, response.status, text.slice(0, 500));
    }
    return (await response.json()) as T;
  }
  return {
    createSchedule(input) {
      return post("/internal/plugin/schedules/create", input);
    },
    attachSchedule(input) {
      return post("/internal/plugin/schedules/attach", input);
    },
    listSchedules(input) {
      return post("/internal/plugin/schedules/list", input);
    },
    cancelSchedule(input) {
      return post("/internal/plugin/schedules/cancel", input);
    },
    startScheduledRun(input) {
      return post("/internal/plugin/schedules/run", input);
    },
    checkSpending(input) {
      return post("/internal/plugin/spending/check", input);
    },
    recordSpending(input) {
      return post("/internal/plugin/spending/record", input);
    },
    requestApproval(input) {
      return post("/internal/plugin/approvals", input);
    },
    decideApproval(input) {
      return post("/internal/plugin/approvals/decision", input);
    },
    claimApproval() {
      return post("/internal/plugin/approvals/claim", {});
    },
    completeApproval(input) {
      return post("/internal/plugin/approvals/complete", input);
    },
    getUserContext(sessionKey) {
      return post<PluginUserContext>("/internal/plugin/user-context", { sessionKey });
    },
    checkPolicy(input) {
      return post<PolicyDecision>("/internal/plugin/policy-check", input);
    },
    searchPipedreamApps(input) {
      return post<{ apps: PipedreamAppSummary[]; pageInfo?: Record<string, unknown> | null }>("/internal/plugin/pipedream/apps", input);
    },
    createPipedreamConnectToken(input) {
      return post<PipedreamConnectTokenResult>("/internal/plugin/pipedream/connect-token", input);
    },
    listPipedreamAccounts(input) {
      return post<{ accounts: PipedreamAccountSummary[] }>("/internal/plugin/pipedream/accounts", input);
    },
    writeMemory(input) {
      return post<{ id: string; createdAt: string }>("/internal/plugin/memory/write", input);
    },
    searchMemory(input) {
      return post<{ entries: MemoryEntry[] }>("/internal/plugin/memory/search", input);
    },
    searchSkills(input) {
      return post<{ skills: SkillEntry[] }>("/internal/plugin/skills/search", input);
    },
  };
}
