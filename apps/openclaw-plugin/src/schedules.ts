import { jsonResult } from "openclaw/plugin-sdk/core";
import { Type } from "typebox";
import type { ApprovalOrigin, OperantClient, ScheduleInput, ScheduledRunDecision } from "./operant-client.js";
import type { createSpendingGuard } from "./spending.js";

// OpenClaw's published type only covers cron expressions, while the scheduler itself also
// takes one-off and interval jobs and a delivery target.
export interface CronService {
  add(job: Record<string, unknown>): Promise<unknown>;
  remove(id: string): Promise<unknown>;
}

interface ScheduleDependencies {
  operantClient: OperantClient;
  spending: Pick<ReturnType<typeof createSpendingGuard>, "beforeRun">;
  getCron: () => CronService | undefined;
  log: (message: string) => void;
}

interface Requester {
  // Only a person in chat may schedule. A scheduled run has no requester, so it cannot
  // schedule more runs.
  principalId: string | null;
  origin?: ApprovalOrigin;
}

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 };
const durationMs = (value: string) => Number(value.slice(0, -1)) * UNIT_MS[value.slice(-1) as keyof typeof UNIT_MS];
const isDuration = (value: string) => /^[1-9]\d{0,4}[mhd]$/.test(value);

// OpenClaw sets this key itself: agent:<agent>:cron:<job>:run:<run>.
export const cronJobId = (sessionKey: string | undefined) => /^agent:[^:]+:cron:([^:]+)/.exec(sessionKey ?? "")?.[1] ?? null;

type Schedule = Pick<ScheduleInput, "scheduleKind" | "scheduleExpression" | "timezone">;

export function parseSchedule(params: { at?: string; every?: string; cron?: string; timezone?: string }): Schedule | string {
  const { at, every, cron, timezone } = params;
  if ([at, every, cron].filter(Boolean).length !== 1) return "Give exactly one of at, every, or cron.";
  if (every) return { scheduleKind: "every", scheduleExpression: every };
  if (cron) {
    return timezone
      ? { scheduleKind: "cron", scheduleExpression: cron, timezone }
      : "A cron schedule needs the person's timezone. Ask them if you don't know it.";
  }
  if (isDuration(at!)) return { scheduleKind: "at", scheduleExpression: new Date(Date.now() + durationMs(at!)).toISOString() };
  const time = /(Z|[+-]\d{2}:\d{2})$/.test(at!) ? Date.parse(at!) : NaN;
  return Number.isNaN(time)
    ? "Give at as a delay like 20m, or a time with an offset like 2027-01-05T09:00:00+01:00."
    : { scheduleKind: "at", scheduleExpression: new Date(time).toISOString() };
}

function cronSchedule({ scheduleKind, scheduleExpression, timezone }: Schedule) {
  if (scheduleKind === "at") return { kind: "at", at: scheduleExpression };
  if (scheduleKind === "every") return { kind: "every", everyMs: durationMs(scheduleExpression) };
  return { kind: "cron", expr: scheduleExpression, tz: timezone };
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500);
const failed = (error: unknown) => jsonResult({ error: "schedule_failed", message: errorText(error) });

export function createScheduler({ operantClient, spending, getCron, log }: ScheduleDependencies) {
  // Who each running job acts as, confirmed at the start of every run.
  const owners = new Map<string, string>();

  async function removeJob(jobId: string | null): Promise<void> {
    if (!jobId) return;
    try {
      await getCron()?.remove(jobId);
    } catch (error) {
      log(`job ${jobId} was not removed, but its runs are refused: ${errorText(error)}`);
    }
  }

  const reply = (text: string | null) => ({ handled: true, ...(text ? { reply: { text } } : {}) });

  return {
    ownerOf: (sessionKey: string | undefined) => owners.get(cronJobId(sessionKey) ?? "") ?? null,

    // Answering here, before the model, posts the text where the task's results go.
    async beforeRun(jobId: string) {
      owners.delete(jobId);
      let run: ScheduledRunDecision;
      try {
        run = await operantClient.startScheduledRun({ jobId });
      } catch (error) {
        log(`scheduled job ${jobId} was not started: ${errorText(error)}`);
        return reply("A scheduled task did not run because I couldn't check who it belongs to. If it repeats, I'll try again next time.");
      }
      if (run.status === "stop") {
        if (run.remove) await removeJob(jobId);
        return reply(run.notice);
      }
      const principalId = run.status === "run" ? run.principalId : null;
      const blocked = await spending.beforeRun(principalId);
      if (blocked) return reply(`${run.status === "run" ? `The scheduled task "${run.name}"` : "A scheduled task"} did not run. ${blocked.message}`);
      if (principalId) owners.set(jobId, principalId);
      return undefined;
    },

    createTool: ({ principalId, origin }: Requester) => ({
      name: "operant_schedule_create",
      label: "Schedule Task",
      description:
        "Schedule a reminder or a recurring task for the person you are talking to. It runs later as that person, with their access, and the result is posted in this conversation. Tell them the name and next run time you get back.",
      parameters: Type.Object({
        name: Type.String({ description: "Short name the person will recognise.", maxLength: 120 }),
        instructions: Type.String({ description: "What to do when it runs. It runs without this conversation, so include every detail it needs.", maxLength: 4000 }),
        at: Type.Optional(Type.String({ description: "Run once: a delay like 20m, 2h or 1d, or a time with an offset like 2027-01-05T09:00:00+01:00." })),
        every: Type.Optional(Type.String({ description: "Repeat at an interval: 30m, 2h, 1d." })),
        cron: Type.Optional(Type.String({ description: "Repeat at set times: 5-field cron with numbers, e.g. 0 9 * * 1-5. Needs timezone." })),
        timezone: Type.Optional(Type.String({ description: "IANA time zone for cron, e.g. Europe/Prague. Ask if you don't know it." })),
      }, { additionalProperties: false }),
      execute: async (_toolCallId: string, rawParams: unknown) => {
        const cron = getCron();
        if (!principalId || !origin) return jsonResult({ error: "missing_principal_context" });
        if (!cron) return jsonResult({ error: "scheduler_unavailable" });
        const params = rawParams as { name: string; instructions: string; at?: string; every?: string; cron?: string; timezone?: string };
        const schedule = parseSchedule(params);
        if (typeof schedule === "string") return jsonResult({ error: "invalid_schedule", message: schedule });
        const { sessionKey: _sessionKey, ...delivery } = origin;
        let jobId: string | null = null;
        try {
          // Operant saves the task first and returns the text with secrets removed.
          const task = await operantClient.createSchedule({ principalId, name: params.name, message: params.instructions, ...schedule, delivery });
          try {
            const job = (await cron.add({
              name: task.name,
              description: "Scheduled from chat through Operant",
              enabled: true,
              schedule: cronSchedule(schedule),
              sessionTarget: "isolated",
              wakeMode: "now",
              payload: { kind: "agentTurn", message: task.message },
              delivery: { mode: "announce", ...delivery },
            })) as { id: string; state?: { nextRunAtMs?: number } };
            jobId = job.id;
            const { attached } = await operantClient.attachSchedule({ id: task.id, jobId });
            if (!attached) throw new Error("The task was stopped while it was being scheduled.");
            const nextRun = job.state?.nextRunAtMs;
            return jsonResult({ status: "scheduled", id: task.id, name: task.name, nextRunAt: nextRun ? new Date(nextRun).toISOString() : null });
          } catch (error) {
            await removeJob(jobId);
            await operantClient.attachSchedule({ id: task.id, jobId: null, error: errorText(error) }).catch(() => undefined);
            throw error;
          }
        } catch (error) {
          return failed(error);
        }
      },
    }),

    listTool: ({ principalId }: Requester) => ({
      name: "operant_schedule_list",
      label: "List Scheduled Tasks",
      description: "List the active reminders and recurring tasks of the person you are talking to. An admin can ask for everyone's.",
      parameters: Type.Object({
        everyone: Type.Optional(Type.Boolean({ description: "Admins only: include other people's tasks." })),
      }, { additionalProperties: false }),
      execute: async (_toolCallId: string, rawParams: unknown) => {
        if (!principalId) return jsonResult({ error: "missing_principal_context" });
        const { everyone } = (rawParams ?? {}) as { everyone?: boolean };
        return operantClient.listSchedules({ principalId, everyone: everyone === true }).then(jsonResult, failed);
      },
    }),

    cancelTool: ({ principalId }: Requester) => ({
      name: "operant_schedule_cancel",
      label: "Cancel Scheduled Task",
      description: "Stop a reminder or recurring task for good. People can stop their own; admins can stop anyone's. Get the id from operant_schedule_list.",
      parameters: Type.Object({ id: Type.String({ description: "The task id." }) }, { additionalProperties: false }),
      execute: async (_toolCallId: string, rawParams: unknown) => {
        if (!principalId) return jsonResult({ error: "missing_principal_context" });
        try {
          const stopped = await operantClient.cancelSchedule({ principalId, id: (rawParams as { id: string }).id });
          await removeJob(stopped.jobId);
          return jsonResult({ status: "stopped", name: stopped.name });
        } catch (error) {
          return failed(error);
        }
      },
    }),
  };
}
