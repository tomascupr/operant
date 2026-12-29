import type { ApprovalOrigin, ApprovalRequest, ApprovalTicket, ClaimedApproval, OperantClient } from "./operant-client.js";
import {
  PipedreamClientError,
  sanitizePipedreamMessage,
  type PipedreamClient,
  type PipedreamToolCallResult,
} from "./pipedream/client.js";

export const APPROVAL_NAMESPACE = "operant-approval";
const POLL_INTERVAL_MS = 5_000;
const MAX_PREVIEW_CHARS = 2_000;
const MAX_RESULT_CHARS = 1_500;

export interface ChatMessage {
  text: string;
  // Untrusted text (model-written arguments, app output), always shown literally.
  literal?: string;
  // Adds Approve and Deny buttons for this approval.
  approvalId?: string;
  // Also offers Always allow.
  confirm?: boolean;
}

export interface ApprovalDependencies {
  operantClient: OperantClient;
  pipedreamClient: PipedreamClient;
  send(origin: ApprovalOrigin, message: ChatMessage): Promise<void>;
  // Tells the agent's own session how the action ended, so it does not ask again.
  notifyAgent(sessionKey: string, text: string): void;
  log(message: string): void;
}

// Slack gets native blocks: OpenClaw interprets Markdown and [[slack_buttons]] directives in
// message text, which would let untrusted text plant its own controls on an approval card.
export function renderChatPayload(channel: string, message: ChatMessage) {
  if (channel !== "slack") {
    return { text: message.literal ? `${message.text}\n\`\`\`\n${message.literal.replace(/`/g, "'")}\n\`\`\`` : message.text };
  }
  const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text: message.text } }];
  if (message.literal) {
    blocks.push({
      type: "rich_text",
      elements: [{ type: "rich_text_preformatted", elements: [{ type: "text", text: message.literal }] }],
    });
  }
  if (message.approvalId) {
    const buttons = message.confirm
      ? [["approved", "Approve once", "primary"], ["always", "Always allow"], ["denied", "Deny", "danger"]]
      : [["approved", "Approve", "primary"], ["denied", "Deny", "danger"]];
    blocks.push({
      type: "actions",
      elements: buttons.map(([decision, label, style]) => ({
        type: "button",
        action_id: `${APPROVAL_NAMESPACE}:${decision}`,
        value: message.approvalId,
        text: { type: "plain_text", text: label },
        ...(style ? { style } : {}),
      })),
    });
  }
  return { text: message.text, channelData: { slack: { blocks } } };
}

function truncate(text: string, max: number, note: string): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n${note}`;
}

type CardRequest = Pick<ApprovalRequest, "principalId" | "toolName" | "confirm" | "origin">;

export function buildApprovalCard(ticket: ApprovalTicket, request: CardRequest): ChatMessage {
  const preview = truncate(JSON.stringify(ticket.preview, null, 2), MAX_PREVIEW_CHARS, "[cut short: open the Operant dashboard to see all of it]");
  const needed = ticket.minApprovals > 1 ? ` Needs ${ticket.minApprovals} approvals.` : "";
  const requester = mention(request.principalId);
  return {
    // No bold: OpenClaw reads this text as Markdown, and if that changes it, repeats it below the card.
    text: request.confirm
      ? `${requester}, should I run ${request.toolName}?\nIt will use your connected account. Only you can answer.`
      : `Approval needed: ${request.toolName}\nAsked by ${requester}, and will run with their connected account.${needed}`,
    literal: preview,
    approvalId: ticket.approvalId,
    confirm: request.confirm,
  };
}

function mention(principalId: string): string {
  return /^[UW][A-Z0-9]+$/.test(principalId) ? `<@${principalId}>` : principalId;
}

export async function sendApprovalCards(
  deps: Pick<ApprovalDependencies, "send" | "log">,
  ticket: ApprovalTicket,
  request: CardRequest,
): Promise<string[]> {
  const card = buildApprovalCard(ticket, request);
  // People ask in channels without being allowed to message the bot, and OpenClaw ignores
  // their clicks in a DM, so they confirm where they asked.
  const askedIn = request.confirm && request.origin?.channel === "slack" ? request.origin : null;
  const recipients = request.confirm ? [request.principalId] : ticket.cardSlackUserIds;
  const results = await Promise.allSettled(
    recipients.map((id) => deps.send(askedIn ?? { channel: "slack", to: `user:${id}` }, card)),
  );
  return recipients.filter((id, index) => {
    const result = results[index];
    if (result?.status === "fulfilled") return true;
    deps.log(`approval card for ${id} was not delivered: ${errorMessage(result?.reason)}`);
    return false;
  });
}

interface SlackInteraction {
  senderId: string;
  interaction: { payload: string };
  respond: {
    editMessage(message: { text: string; blocks: unknown[] }): Promise<void>;
  };
}

export async function handleApprovalClick(
  deps: Pick<ApprovalDependencies, "operantClient" | "send">,
  ctx: SlackInteraction,
  onApproved: () => void,
): Promise<{ handled: true }> {
  const [choice, approvalId] = ctx.interaction.payload.split(":");
  const always = choice === "always";
  const status = always ? "approved" : choice;
  if ((status !== "approved" && status !== "denied") || !approvalId) return { handled: true };
  // Slack replaces the card with whatever OpenClaw's respond.reply says, which would lose the buttons.
  const tell = (text: string) => deps.send({ channel: "slack", to: `user:${ctx.senderId}` }, { text });
  const result = await deps.operantClient
    .decideApproval({ approvalId, status, ...(always ? { always } : {}), slackUserId: ctx.senderId })
    .catch(() => null);
  if (!result) {
    await tell("Operant could not be reached, so nothing was decided. Try again.");
    return { handled: true };
  }
  if (!result.ok) {
    await tell(`Not recorded: ${result.error ?? "unknown error"}.`);
    return { handled: true };
  }
  if (result.status === "approved") onApproved();
  const progress = result.approvalDecision;
  const text = result.status === "pending" && progress
    ? `Your approval of ${result.action} is recorded (${progress.approvalsReceived} of ${progress.minApprovals}).`
    : `${result.status === "approved" ? "Approved" : "Denied"} by <@${ctx.senderId}>: ${result.action}${always ? "\nI won't ask you about this action again. Undo that under Integrations in the Operant dashboard." : ""}`;
  await ctx.respond.editMessage({ text, blocks: [] });
  return { handled: true };
}

const NOT_RUN_REASONS = {
  denied: "was denied, so it did not run",
  expired: "expired before it could run",
  policy_denied: "did not run, because policy no longer allows it",
  unconfirmed: "was started but never confirmed. Check the app before trying again",
} as const;

export function createApprovalRunner(deps: ApprovalDependencies) {
  let active: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;

  async function run(claim: ClaimedApproval): Promise<{ summary: string; detail?: string }> {
    const { principalId, toolName, args, app } = claim.request;
    if (claim.outcome !== "run") return { summary: `${toolName} ${NOT_RUN_REASONS[claim.outcome]}.` };
    let outcome: "succeeded" | "failed" | "unconfirmed";
    let detail: string;
    try {
      const result = await deps.pipedreamClient.callTool(principalId, toolName, args, app);
      outcome = result.isError ? "failed" : "succeeded";
      detail = resultText(result);
    } catch (error) {
      // A timeout or server error can arrive after the app already acted, so only a clear
      // rejection counts as failed.
      const rejected = error instanceof PipedreamClientError && error.status >= 400 && error.status < 500;
      outcome = rejected ? "failed" : "unconfirmed";
      detail = errorMessage(error);
    }
    await deps.operantClient.completeApproval({ approvalId: claim.approvalId, outcome })
      .catch((error) => deps.log(`approval ${claim.approvalId} ${outcome}, but recording it failed: ${errorMessage(error)}`));
    const summary = outcome === "succeeded" ? `${toolName} was approved and has run.`
      : outcome === "failed" ? `${toolName} was approved but failed.`
        : `${toolName} ${NOT_RUN_REASONS.unconfirmed}.`;
    return { summary, detail: truncate(sanitizePipedreamMessage(detail), MAX_RESULT_CHARS, "[cut short]") };
  }

  async function drain(): Promise<void> {
    for (;;) {
      const { claim } = await deps.operantClient.claimApproval();
      if (!claim) return;
      const { summary, detail } = await run(claim);
      const { origin, principalId } = claim.request;
      if (!origin) continue;
      const text = origin.channel === "slack" ? `${mention(principalId)} ${summary}` : summary;
      await deps.send(origin, { text, literal: detail }).catch((error) => deps.log(`approval result was not delivered: ${errorMessage(error)}`));
      // Only the outcome: app output is untrusted and must not enter the session as a system event.
      if (origin.sessionKey) deps.notifyAgent(origin.sessionKey, summary);
    }
  }

  function tick(): Promise<void> {
    active ??= drain()
      .catch((error) => deps.log(`approval check failed: ${errorMessage(error)}`))
      .finally(() => { active = null; });
    return active;
  }

  return {
    tick,
    start() {
      timer ??= setInterval(() => void tick(), POLL_INTERVAL_MS);
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      await active;
    },
  };
}

function resultText(result: PipedreamToolCallResult): string {
  return (result.content ?? []).map((block) => block.text ?? JSON.stringify(block)).join("\n");
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
