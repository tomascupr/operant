import assert from "node:assert/strict";
import test from "node:test";
import type { OperantClient, SpendingRecord, SpendingStatus } from "../src/operant-client.js";
import { createSpendingGuard } from "../src/spending.js";

const open: SpendingStatus = { limited: true, refusal: null, alerts: [], adminSlackUserIds: [] };
const run = { provider: "openai", model: "m1", usage: { input: 10, cacheRead: 5, output: 7, cost: { total: 0.25 } } };

function setup(respond: () => SpendingStatus) {
  const seen = { records: [] as SpendingRecord[], sent: [] as string[], logs: [] as string[] };
  const guard = createSpendingGuard({
    operantClient: {
      checkSpending: async () => respond(),
      recordSpending: async (input: SpendingRecord) => {
        seen.records.push(input);
        return respond();
      },
    } as unknown as OperantClient,
    send: async (origin, message) => void seen.sent.push(`${origin.to}|${message.text}`),
    log: (message) => void seen.logs.push(message),
  }, [0, 0]);
  return { guard, seen };
}

const outage = () => {
  throw new Error("down");
};

test("refuses a new run with the message Operant wrote for the person", async () => {
  const { guard } = setup(() => ({ ...open, refusal: "limit used up" }));
  assert.deepEqual(await guard.beforeRun("U1"), { outcome: "block", reason: "spending_limit", message: "limit used up" });
});

test("an Operant outage stops new runs only when limits are known to be set", async () => {
  let respond: () => SpendingStatus = outage;
  const { guard } = setup(() => respond());
  assert.equal(await guard.beforeRun("U1"), undefined);
  respond = () => open;
  assert.equal(await guard.beforeRun("U1"), undefined);
  respond = outage;
  assert.equal((await guard.beforeRun("U1"))?.reason, "spending_check_unavailable");
  respond = () => ({ ...open, limited: false });
  await guard.beforeRun("U1");
  respond = outage;
  assert.equal(await guard.beforeRun("U1"), undefined);
});

test("reports counts and price only, and never reports an unknown price as free", async () => {
  const { guard, seen } = setup(() => open);
  await guard.afterRun("U1", { ...run, assistantTexts: ["secret"] } as typeof run);
  await guard.afterRun(null, { ...run, usage: { input: 1, output: 1, cost: { total: 0 } } });
  await guard.afterRun("U1", { ...run, usage: undefined });
  const [first, second] = seen.records;
  assert.equal(seen.records.length, 2);
  assert.deepEqual({ ...first, id: "" }, {
    id: "", principalId: "U1", provider: "openai", model: "m1", inputTokens: 15, outputTokens: 7, costUsd: 0.25,
  });
  assert.equal(second?.costUsd, null);
});

test("retries under the same id so a run is counted once, and logs a run it had to give up on", async () => {
  let failures = 2;
  const { guard, seen } = setup(() => (failures-- > 0 ? outage() : open));
  await guard.afterRun("U1", run);
  assert.equal(seen.records.length, 3);
  assert.equal(new Set(seen.records.map((entry) => entry.id)).size, 1);
  assert.deepEqual(seen.logs, []);
  failures = 3;
  await guard.afterRun("U1", run);
  assert.match(seen.logs.join(), /not counted/);
});

test("sends each admin the warnings Operant returns", async () => {
  const { guard, seen } = setup(() => ({ ...open, alerts: ["80% used", "no price"], adminSlackUserIds: ["U8", "U9"] }));
  await guard.afterRun("U1", run);
  assert.deepEqual(seen.sent, ["user:U8|80% used\nno price", "user:U9|80% used\nno price"]);
});
