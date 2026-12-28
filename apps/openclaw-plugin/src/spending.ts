import { randomUUID } from "node:crypto";
import { errorMessage, type ApprovalDependencies } from "./approvals.js";
import type { SpendingRecord, SpendingStatus } from "./operant-client.js";

interface RunUsage {
  provider: string;
  model: string;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };
}

const RETRY_DELAYS_MS = [1_000, 10_000];

export function createSpendingGuard(deps: Pick<ApprovalDependencies, "operantClient" | "send" | "log">, retryDelaysMs = RETRY_DELAYS_MS) {
  const { operantClient, send, log } = deps;
  let limited = false;

  async function warnAdmins(status: SpendingStatus): Promise<void> {
    limited = status.limited;
    if (!status.alerts.length) return;
    const text = status.alerts.join("\n");
    if (!status.adminSlackUserIds.length) log(`no admin has a Slack account to warn: ${text}`);
    await Promise.all(status.adminSlackUserIds.map((id) =>
      send({ channel: "slack", to: `user:${id}` }, { text })
        .catch((error) => log(`spending warning for ${id} was not delivered: ${errorMessage(error)}`))));
  }

  async function record(entry: SpendingRecord): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        // The id stays the same across attempts, so a repeat is not counted twice.
        return await warnAdmins(await operantClient.recordSpending(entry));
      } catch (error) {
        const delay = retryDelaysMs[attempt];
        if (delay === undefined) {
          log(`a run was not counted toward spending limits: ${errorMessage(error)}`);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  return {
    async beforeRun(principalId: string | null) {
      let status: SpendingStatus;
      try {
        status = await operantClient.checkSpending({ principalId });
      } catch (error) {
        log(`spending limits could not be checked: ${errorMessage(error)}`);
        // Without limits, an Operant outage should not stop chat.
        if (!limited) return undefined;
        return {
          outcome: "block" as const,
          reason: "spending_check_unavailable",
          message: "I can't check this month's AI budget right now, so I haven't started. Please try again in a few minutes.",
        };
      }
      void warnAdmins(status);
      return status.refusal
        ? { outcome: "block" as const, reason: "spending_limit", message: status.refusal }
        : undefined;
    },

    async afterRun(principalId: string | null, { provider, model, usage }: RunUsage): Promise<void> {
      const inputTokens = (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
      const outputTokens = usage?.output ?? 0;
      const cost = usage?.cost?.total ?? 0;
      if (!inputTokens && !outputTokens && !cost) return;
      // OpenClaw reports 0 for a model it has no price for.
      await record({ id: randomUUID(), principalId, provider, model, inputTokens, outputTokens, costUsd: cost > 0 ? cost : null });
    },
  };
}
