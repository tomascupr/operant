import assert from "node:assert/strict";
import test from "node:test";
import type { OperantClient, ScheduledRunDecision, ScheduleInput } from "../src/operant-client.js";
import { createScheduler, cronJobId, parseSchedule } from "../src/schedules.js";

const sessionKey = "agent:main:cron:job-1:run:r1";
const origin = { channel: "slack", to: "channel:C1", threadId: "1.2", sessionKey: "agent:main:slack:channel:c1" };

function setup(options: { decide?: () => ScheduledRunDecision; attach?: () => boolean; budget?: string } = {}) {
  const seen = { saved: [] as ScheduleInput[], attached: [] as unknown[], jobs: [] as Record<string, any>[], removed: [] as string[], checked: [] as (string | null)[] };
  const scheduler = createScheduler({
    operantClient: {
      createSchedule: async (input: ScheduleInput) => {
        seen.saved.push(input);
        return { id: "task-1", name: input.name, message: "[redacted text]" };
      },
      attachSchedule: async (input: unknown) => {
        seen.attached.push(input);
        return { attached: options.attach?.() ?? true };
      },
      cancelSchedule: async () => ({ name: "standup", jobId: "job-1" }),
      startScheduledRun: async () => options.decide?.() ?? { status: "run", principalId: "U1", name: "standup" },
    } as unknown as OperantClient,
    spending: {
      beforeRun: async (principalId) => {
        seen.checked.push(principalId);
        return options.budget ? { outcome: "block" as const, reason: "spending_limit", message: options.budget } : undefined;
      },
    },
    getCron: () => ({
      add: async (job) => {
        seen.jobs.push(job);
        return { id: "job-1", state: { nextRunAtMs: 0 } };
      },
      remove: async (id) => void seen.removed.push(id),
    }),
    log: () => {},
  });
  return { scheduler, seen };
}

const body = (result: { content: unknown[] }) => JSON.parse((result.content[0] as { text: string }).text);

test("a schedule is one of a delay, an exact time, an interval, or cron with a time zone", () => {
  const inTwentyMinutes = parseSchedule({ at: "20m" }) as { scheduleExpression: string };
  assert.ok(Math.abs(Date.parse(inTwentyMinutes.scheduleExpression) - Date.now() - 20 * 60_000) < 5_000);
  assert.deepEqual(parseSchedule({ at: "2027-01-05T09:00:00+01:00" }), { scheduleKind: "at", scheduleExpression: "2027-01-05T08:00:00.000Z" });
  assert.deepEqual(parseSchedule({ cron: "0 9 * * 1", timezone: "Europe/Prague" }), { scheduleKind: "cron", scheduleExpression: "0 9 * * 1", timezone: "Europe/Prague" });
  // A time without an offset would silently mean the server's own zone.
  assert.match(parseSchedule({ at: "2027-01-05T09:00:00" }) as string, /offset/);
  assert.match(parseSchedule({ cron: "0 9 * * 1" }) as string, /timezone/);
  assert.match(parseSchedule({ at: "20m", every: "1h" }) as string, /exactly one/);
});

test("scheduling hands OpenClaw the redacted text and the conversation it came from", async () => {
  const { scheduler, seen } = setup();
  const result = body(await scheduler.createTool({ principalId: "U1", origin }).execute("c", { name: "standup", instructions: "token xoxb-1", every: "2h" }));
  assert.equal(result.status, "scheduled");
  assert.equal(seen.saved[0].principalId, "U1");
  assert.equal(seen.jobs[0].payload.message, "[redacted text]");
  assert.deepEqual(seen.jobs[0].schedule, { kind: "every", everyMs: 7_200_000 });
  assert.deepEqual(seen.jobs[0].delivery, { mode: "announce", channel: "slack", to: "channel:C1", threadId: "1.2" });
  assert.deepEqual(seen.attached, [{ id: "task-1", jobId: "job-1" }]);
});

test("a job that cannot be tied to its task is removed again", async () => {
  const { scheduler, seen } = setup({ attach: () => false });
  const result = body(await scheduler.createTool({ principalId: "U1", origin }).execute("c", { name: "standup", instructions: "x", every: "2h" }));
  assert.equal(result.error, "schedule_failed");
  assert.deepEqual(seen.removed, ["job-1"]);
});

test("a scheduled run cannot schedule more work", async () => {
  const { scheduler, seen } = setup();
  const result = body(await scheduler.createTool({ principalId: null, origin }).execute("c", { name: "again", instructions: "x", every: "1m" }));
  assert.equal(result.error, "missing_principal_context");
  assert.equal(seen.jobs.length, 0);
});

test("a run acts as its creator only while Operant confirms it", async () => {
  let decide: () => ScheduledRunDecision = () => ({ status: "run", principalId: "U1", name: "standup" });
  const { scheduler, seen } = setup({ decide: () => decide() });
  assert.equal(scheduler.ownerOf(sessionKey), null);
  assert.equal(await scheduler.beforeRun("job-1"), undefined);
  assert.equal(scheduler.ownerOf(sessionKey), "U1");
  assert.equal(scheduler.ownerOf("agent:main:slack:direct:u2"), null);
  assert.deepEqual(seen.checked, ["U1"]);

  decide = () => {
    throw new Error("down");
  };
  assert.equal((await scheduler.beforeRun("job-1"))?.handled, true);
  assert.equal(scheduler.ownerOf(sessionKey), null);

  decide = () => ({ status: "stop", notice: "stopped", remove: true });
  assert.deepEqual(await scheduler.beforeRun("job-1"), { handled: true, reply: { text: "stopped" } });
  assert.deepEqual(seen.removed, ["job-1"]);
  assert.equal(scheduler.ownerOf(sessionKey), null);

  // Jobs Operant did not create still run, with nobody's access.
  decide = () => ({ status: "unknown" });
  assert.equal(await scheduler.beforeRun("job-1"), undefined);
  assert.equal(scheduler.ownerOf(sessionKey), null);
});

test("a used-up budget stops the run and says which task it was", async () => {
  const { scheduler } = setup({ budget: "Budget used up." });
  const blocked = await scheduler.beforeRun("job-1");
  assert.match(blocked?.reply?.text ?? "", /"standup" did not run\. Budget used up\./);
  assert.equal(scheduler.ownerOf(sessionKey), null);
});

test("only OpenClaw's own cron session keys count as a scheduled run", () => {
  assert.equal(cronJobId(sessionKey), "job-1");
  assert.equal(cronJobId("agent:main:slack:channel:c1:thread:cron:job-1"), null);
  assert.equal(cronJobId(undefined), null);
});
