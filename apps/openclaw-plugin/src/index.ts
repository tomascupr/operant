import { definePluginEntry, jsonResult, type AnyAgentTool, type OpenClawConfig, type OpenClawPluginToolContext } from "openclaw/plugin-sdk/core";
import { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound";
import { Type } from "typebox";
import { APPROVAL_NAMESPACE, createApprovalRunner, handleApprovalClick, renderChatPayload, type ApprovalDependencies } from "./approvals.js";
import { createOperantClient, type OperantClient } from "./operant-client.js";
import { createMemorySearchTool, createMemoryWriteTool, createSkillsSearchTool } from "./memory/tools.js";
import { createScheduler, cronJobId, type CronService } from "./schedules.js";
import { createSpendingGuard } from "./spending.js";
import { createPipedreamClient, type PipedreamClient } from "./pipedream/client.js";
import {
  createPipedreamConnectAppTool,
  createPipedreamListActionsTool,
  createPipedreamListConnectionsTool,
  createPipedreamRunActionTool,
  createPipedreamSearchAppsTool,
} from "./pipedream/tools.js";

export const PingToolParameters = Type.Object({}, { additionalProperties: false });

export const pingTool = {
  name: "operant_ping",
  label: "Operant Ping",
  description: "Health check exposed by the Operant plugin. Returns ok and a server timestamp.",
  parameters: PingToolParameters,
  execute: async (_toolCallId: string, _rawParams: unknown) =>
    jsonResult({ ok: true, timestamp: new Date().toISOString() }),
};

interface ResolvedEnv {
  operantBaseUrl: string;
  operantInternalToken: string;
  pipedreamMcpUrl: string | null;
  pipedreamClientId: string | null;
  pipedreamClientSecret: string | null;
  pipedreamProjectId: string | null;
  pipedreamEnvironment: "development" | "production";
}

export function readPluginEnv(env: NodeJS.ProcessEnv): ResolvedEnv | null {
  const operantBaseUrl = env.OPERANT_CONTROL_PLANE_URL?.trim();
  const operantInternalToken = env.OPERANT_INTERNAL_TOKEN?.trim();
  if (!operantBaseUrl || !operantInternalToken) return null;
  const pipedreamEnvironment = env.PIPEDREAM_ENVIRONMENT?.trim() === "production" ? "production" : "development";
  return {
    operantBaseUrl,
    operantInternalToken,
    pipedreamMcpUrl: env.OPERANT_MCP_SOURCE_PIPEDREAM_URL?.trim() || null,
    pipedreamClientId: env.PIPEDREAM_PROJECT_CLIENT_ID?.trim() || null,
    pipedreamClientSecret: env.PIPEDREAM_PROJECT_CLIENT_SECRET?.trim() || null,
    pipedreamProjectId: env.PIPEDREAM_PROJECT_ID?.trim() || null,
    pipedreamEnvironment,
  };
}

export interface PipedreamWiring {
  pipedreamClient: PipedreamClient;
}

export function buildPipedreamWiring(env: ResolvedEnv): PipedreamWiring | null {
  if (!env.pipedreamMcpUrl || !env.pipedreamClientId || !env.pipedreamClientSecret || !env.pipedreamProjectId) return null;
  const pipedreamClient = createPipedreamClient({
    mcpUrl: env.pipedreamMcpUrl,
    clientId: env.pipedreamClientId,
    clientSecret: env.pipedreamClientSecret,
    projectId: env.pipedreamProjectId,
    environment: env.pipedreamEnvironment,
  });
  return { pipedreamClient };
}

export default definePluginEntry({
  id: "operant",
  name: "Operant",
  description: "Operant control-plane bridge: per-user policy, RBAC, and integration credentials for OpenClaw tools.",
  register(api) {
    api.registerTool(pingTool);
    const env = readPluginEnv(process.env);
    if (!env) {
      console.warn(
        "[operant-plugin] OPERANT_CONTROL_PLANE_URL / OPERANT_INTERNAL_TOKEN not set; only operant_ping is registered.",
      );
      return;
    }
    const operantClient = createOperantClient({ baseUrl: env.operantBaseUrl, token: env.operantInternalToken });

    const log = (message: string) => api.logger.warn(`[operant-plugin] ${message}`);
    const send: ApprovalDependencies["send"] = async (origin, message) => {
      const result = await sendDurableMessageBatch({
        cfg: api.runtime.config.current() as OpenClawConfig,
        channel: origin.channel as Parameters<typeof sendDurableMessageBatch>[0]["channel"],
        to: origin.to,
        accountId: origin.accountId,
        threadId: origin.threadId,
        payloads: [renderChatPayload(origin.channel, message)],
      });
      if (result.status === "failed" || result.status === "partial_failed") throw result.error;
      if (result.status === "suppressed") throw new Error(result.reason);
    };

    const spending = createSpendingGuard({ operantClient, send, log });
    let cron: CronService | undefined;
    const schedules = createScheduler({ operantClient, spending, getCron: () => cron, log });
    // OpenClaw replaces its scheduler on some config reloads.
    for (const event of ["gateway_start", "cron_reconciled"] as const) {
      api.on(event, (_event: unknown, ctx: { getCron?: () => unknown }) => void (cron = ctx.getCron?.() as CronService | undefined));
    }
    api.on("before_agent_reply", (_event, ctx) => (ctx.jobId ? schedules.beforeRun(ctx.jobId) : undefined), { eligibleTriggers: ["cron"] });
    api.on("before_agent_run", (_event, ctx) => (cronJobId(ctx.sessionKey) ? undefined : spending.beforeRun(ctx.senderId ?? null)));
    // These events also carry the conversation. Only the counts and the price are read.
    api.on("llm_output", ({ provider, model, usage }, ctx) => spending.afterRun(ctx.senderId ?? schedules.ownerOf(ctx.sessionKey), { provider, model, usage }));

    const originOf = (ctx: OpenClawPluginToolContext) => ctx.deliveryContext?.channel && ctx.deliveryContext.to
      ? {
          channel: ctx.deliveryContext.channel,
          to: ctx.deliveryContext.to,
          accountId: ctx.deliveryContext.accountId,
          threadId: ctx.deliveryContext.threadId?.toString(),
          sessionKey: ctx.sessionKey,
        }
      : undefined;
    const requesterOf = (ctx: OpenClawPluginToolContext) => ({ principalId: ctx.requesterSenderId ?? null, origin: originOf(ctx) });
    api.registerTool((ctx) => schedules.createTool(requesterOf(ctx)));
    api.registerTool((ctx) => schedules.listTool(requesterOf(ctx)));
    api.registerTool((ctx) => schedules.cancelTool(requesterOf(ctx)));

    // Registers a tool that acts as the person in chat or, in a scheduled run, as whoever set
    // it up. That is looked up when the tool runs, after the run was allowed to start.
    const registerPersonalTool = (build: (principalId: string | null, ctx: OpenClawPluginToolContext) => AnyAgentTool) =>
      api.registerTool((ctx) => ({
        ...build(null, ctx),
        execute: (toolCallId, params) => build(ctx.requesterSenderId ?? schedules.ownerOf(ctx.sessionKey), ctx).execute(toolCallId, params),
      }));

    // Memory and skills tools only need the Operant base env, so register them before
    // the Pipedream wiring check (which may short-circuit the rest of registration).
    registerPersonalTool((principalId) => createMemoryWriteTool({ operantClient, principalId }));
    // A scheduled run has its own session, so there the delivery address tells where the answer goes.
    const inDirectMessage = (ctx: OpenClawPluginToolContext) =>
      Boolean(ctx.sessionKey?.includes(":direct:") || ctx.deliveryContext?.to?.startsWith("user:"));
    registerPersonalTool((principalId, ctx) => createMemorySearchTool({ operantClient, principalId, inDirectMessage: inDirectMessage(ctx) }));
    registerPersonalTool((principalId) => createSkillsSearchTool({ operantClient, principalId }));

    const pipedream = buildPipedreamWiring(env);
    if (!pipedream) {
      console.warn(
        "[operant-plugin] Pipedream env (OPERANT_MCP_SOURCE_PIPEDREAM_URL, PIPEDREAM_PROJECT_CLIENT_ID, PIPEDREAM_PROJECT_CLIENT_SECRET, PIPEDREAM_PROJECT_ID) incomplete; Pipedream tools will not be registered.",
      );
      return;
    }
    // The chat user's raw principal id (a Slack member id or a Teams AAD id). The control
    // plane resolves the platform from its shape, so policy and audit attribute Teams users
    // correctly instead of as Slack actors.
    const personalDeps = (principalId: string | null) => ({ pipedreamClient: pipedream.pipedreamClient, operantClient, principalId });
    registerPersonalTool((principalId) => createPipedreamSearchAppsTool(personalDeps(principalId)));
    registerPersonalTool((principalId) => createPipedreamConnectAppTool(personalDeps(principalId)));
    registerPersonalTool((principalId) => createPipedreamListConnectionsTool(personalDeps(principalId)));
    registerPersonalTool((principalId) => createPipedreamListActionsTool(personalDeps(principalId)));

    const approvals: ApprovalDependencies = {
      operantClient,
      pipedreamClient: pipedream.pipedreamClient,
      send,
      notifyAgent: (sessionKey, text) => void api.runtime.system.enqueueSystemEvent(text, { sessionKey }),
      log,
    };
    registerPersonalTool((principalId, ctx) => createPipedreamRunActionTool({ ...personalDeps(principalId), send, log, origin: originOf(ctx) }));

    const runner = createApprovalRunner(approvals);
    api.registerService({ id: "operant-approvals", start: () => runner.start(), stop: () => runner.stop() });
    api.registerInteractiveHandler({
      channel: "slack",
      namespace: APPROVAL_NAMESPACE,
      handler: (ctx) => handleApprovalClick(
        approvals,
        ctx as Parameters<typeof handleApprovalClick>[1],
        () => void runner.tick(),
      ),
    });
  },
});
