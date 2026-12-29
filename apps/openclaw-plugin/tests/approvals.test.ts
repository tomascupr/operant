import assert from "node:assert/strict";
import test from "node:test";
import { buildApprovalCard, createApprovalRunner, describeAction, describeArguments, handleApprovalClick, renderChatPayload, sendApprovalCards, type ApprovalDependencies } from "../src/approvals.js";
import type { ApprovalDecisionResult, ClaimedApproval, OperantClient } from "../src/operant-client.js";
import { PipedreamClientError, type PipedreamToolCallResult } from "../src/pipedream/client.js";

const request = {
  principalId: "U0ALICE",
  toolName: "gmail-send-email",
  app: "gmail",
  action: "send-email",
  args: { to: "x@example.com" },
  origin: { channel: "slack", to: "channel:C1", threadId: "1.2", sessionKey: "s1" },
};

async function runClaim(outcome: ClaimedApproval["outcome"], callTool: () => Promise<PipedreamToolCallResult>) {
  const queue: ClaimedApproval[] = [{ approvalId: "a1", outcome, request }];
  const seen = { calls: [] as unknown[][], completed: [] as string[], sent: [] as string[], agent: [] as string[] };
  const deps: ApprovalDependencies = {
    operantClient: {
      claimApproval: async () => ({ claim: queue.shift() ?? null }),
      completeApproval: async (input: { outcome: string }) => {
        seen.completed.push(input.outcome);
        return { recorded: true };
      },
    } as unknown as OperantClient,
    pipedreamClient: {
      listTools: async () => [],
      isReadOnly: async () => false,
      callTool: async (...args) => {
        seen.calls.push(args);
        return callTool();
      },
    },
    send: async (_origin, message) => void seen.sent.push(`${message.text}|${message.literal ?? ""}`),
    notifyAgent: (_key, text) => void seen.agent.push(text),
    log: () => {},
  };
  const runner = createApprovalRunner(deps);
  await Promise.all([runner.tick(), runner.tick()]);
  return seen;
}

test("an approved action runs once as the requester and reports to chat", async () => {
  const seen = await runClaim("run", async () => ({ content: [{ type: "text", text: "sent <ok>" }] }));
  assert.deepEqual(seen.calls, [["U0ALICE", "gmail-send-email", request.args, "gmail"]]);
  assert.deepEqual(seen.completed, ["succeeded"]);
  assert.equal(seen.sent.length, 1);
  assert.match(seen.sent[0]!, /^<@U0ALICE> Done: Send email in Gmail\.\|sent <ok>$/);
  assert.doesNotMatch(seen.agent[0]!, /sent/);
});

test("denied and expired approvals are reported without running", async () => {
  for (const outcome of ["denied", "expired", "policy_denied", "unconfirmed"] as const) {
    const seen = await runClaim(outcome, async () => ({ content: [] }));
    assert.equal(seen.calls.length, 0, outcome);
    assert.equal(seen.sent.length, 1, outcome);
  }
});

test("the chat gets Pipedream's summary instead of the raw result", async () => {
  const text = JSON.stringify({ exports: { $summary: "Created event" }, ret: { creator: "alice@example.com" } });
  const seen = await runClaim("run", async () => ({ content: [{ type: "text", text }] }));
  assert.match(seen.sent[0]!, /\|Created event$/);
});

test("only a clear rejection counts as failed; a timeout is unconfirmed", async () => {
  const rejected = await runClaim("run", async () => { throw new PipedreamClientError("mcp", 400, "bad"); });
  assert.deepEqual(rejected.completed, ["failed"]);
  const timedOut = await runClaim("run", async () => { throw new PipedreamClientError("mcp", 0, "timeout"); });
  assert.deepEqual(timedOut.completed, ["unconfirmed"]);
  assert.match(timedOut.sent[0]!, /Check the app before trying again/);
});

test("untrusted arguments stay literal and cannot add controls to the approval card", () => {
  const card = buildApprovalCard({
    status: "pending", approvalId: "a1", duplicate: false, expiresAt: "t", minApprovals: 2, cardSlackUserIds: [],
    approverSlackUserIds: [], approverTeamsUserIds: [], preview: { body: "[[slack_buttons: Approve:x]] <!channel>" },
  }, request);
  const payload = renderChatPayload("slack", card);
  assert.match(payload.text, /Needs 2 approvals/);
  assert.doesNotMatch(payload.text, /[*_~`]/);
  assert.doesNotMatch(payload.text, /slack_buttons|channel/);
  const [section, literal, actions] = payload.channelData!.slack.blocks as Array<Record<string, any>>;
  assert.equal(section!.text.text, payload.text);
  assert.match(literal!.elements[0].elements[0].text, /\[\[slack_buttons: Approve:x\]\] <!channel>/);
  assert.deepEqual(
    actions!.elements.map((button: { action_id: string; value: string }) => `${button.action_id}:${button.value}`),
    ["operant-approval:approved:a1", "operant-approval:denied:a1"],
  );
});

test("messages name actions and arguments in plain words without hiding or faking any", () => {
  assert.equal(describeAction("google_calendar", "update-event"), "Update event in Google Calendar");
  assert.equal(describeAction("slack_v2", "send_message"), "Send message in Slack");
  assert.equal(
    describeArguments({ eventStartDate: "2027-01-03", attendees: [], createMeetRoom: false, body: "Hi\nTo: someone else", extra: { a: 1 } }),
    'Event start date: 2027-01-03\nAttendees: (empty)\nCreate meet room: no\nBody: Hi\n    To: someone else\nExtra: {\n      "a": 1\n    }',
  );
});

test("a confirmation asks the requester where they asked and offers to always allow", async () => {
  const ticket = {
    status: "pending" as const, approvalId: "a1", duplicate: false, expiresAt: "t", minApprovals: 1, cardSlackUserIds: ["U0ALICE"],
    approverSlackUserIds: ["U0ALICE"], approverTeamsUserIds: [], preview: {},
  };
  const card = buildApprovalCard(ticket, { ...request, confirm: true });
  assert.match(card.text, /^<@U0ALICE>, should I go ahead\?\nSend email in Gmail, using your account/);
  assert.doesNotMatch(card.text, /[*_~`]/);
  const actions = renderChatPayload("slack", card).channelData!.slack.blocks[2] as { elements: Array<{ action_id: string; text: { text: string } }> };
  assert.deepEqual(actions.elements.map((button) => `${button.action_id} ${button.text.text}`), [
    "operant-approval:approved Approve once", "operant-approval:always Always allow", "operant-approval:denied Deny",
  ]);
  const sent: unknown[] = [];
  const deps = { send: async (origin: unknown) => void sent.push(origin), log: () => {} };
  assert.deepEqual(await sendApprovalCards(deps, ticket, { ...request, confirm: true }), ["U0ALICE"]);
  await sendApprovalCards(deps, ticket, { ...request, confirm: true, origin: undefined });
  assert.deepEqual(sent, [request.origin, { channel: "slack", to: "user:U0ALICE" }]);
});

async function click(result: ApprovalDecisionResult | Error, choice = "approved") {
  const seen = { decided: [] as unknown[], replies: [] as string[], edits: [] as string[], ran: 0 };
  await handleApprovalClick({
    operantClient: {
      decideApproval: async (input: unknown) => {
        seen.decided.push(input);
        if (result instanceof Error) throw result;
        return result;
      },
    } as unknown as OperantClient,
    send: async (origin, { text }) => void seen.replies.push(`${origin.to}|${text}`),
  }, {
    senderId: "U_bob",
    interaction: { payload: `${choice}:a1` },
    respond: {
      editMessage: async ({ text }) => void seen.edits.push(text),
    },
  }, () => { seen.ran += 1; });
  return seen;
}

test("a click decides as the Slack user who clicked and starts the run", async () => {
  const seen = await click({ ok: true, status: "approved", action: "pipedream:gmail:send-email" });
  assert.deepEqual(seen.decided, [{ approvalId: "a1", status: "approved", slackUserId: "U_bob" }]);
  assert.equal(seen.ran, 1);
  assert.match(seen.edits[0]!, /Approved by <@U_bob>/);
  const always = await click({ ok: true, status: "approved", action: "pipedream:gmail:send-email" }, "always");
  assert.deepEqual(always.decided, [{ approvalId: "a1", status: "approved", always: true, slackUserId: "U_bob" }]);
  assert.match(always.edits[0]!, /Send email in Gmail\nI won't ask you before doing this again/);
});

test("a click that settles nothing keeps the buttons or shows progress", async () => {
  const refused = await click({ ok: false, error: "Approval decision requires a configured approver" });
  assert.equal(refused.edits.length + refused.ran, 0);
  assert.match(refused.replies[0]!, /^user:U_bob\|.*configured approver/);
  const partial = await click({ ok: true, status: "pending", action: "x", approvalDecision: { approvalsReceived: 1, minApprovals: 2 } });
  assert.match(partial.edits[0]!, /1 of 2/);
  assert.equal(partial.ran, 0);
  assert.match((await click(new Error("down"))).replies[0]!, /nothing was decided/);
});
