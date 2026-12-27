import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import plugin, { pingTool } from "../src/index.js";

test("ping tool advertises the operant_ping name and an executable handler", () => {
  assert.equal(pingTool.name, "operant_ping");
  assert.equal(typeof pingTool.execute, "function");
});

test("ping tool returns ok plus an ISO timestamp", async () => {
  const result = await pingTool.execute("call-1", {});
  const [block] = result.content;
  assert.equal(block?.type, "text");
  const body = JSON.parse((block as { text: string }).text);
  assert.equal(body.ok, true);
  assert.match(body.timestamp, /^\d{4}-\d{2}-\d{2}T/);
});

test("the manifest declares every tool the plugin registers", () => {
  const env = {
    OPERANT_CONTROL_PLANE_URL: "http://127.0.0.1:9",
    OPERANT_INTERNAL_TOKEN: "test",
    OPERANT_MCP_SOURCE_PIPEDREAM_URL: "http://127.0.0.1:9",
    PIPEDREAM_PROJECT_CLIENT_ID: "test",
    PIPEDREAM_PROJECT_CLIENT_SECRET: "test",
    PIPEDREAM_PROJECT_ID: "test",
  };
  const previous = { ...process.env };
  const registered: string[] = [];
  Object.assign(process.env, env);
  try {
    plugin.register({
      on: () => {},
      registerService: () => {},
      registerInteractiveHandler: () => {},
      registerTool: (tool: { name: string } | ((ctx: object) => { name: string })) => {
        registered.push(typeof tool === "function" ? tool({}).name : tool.name);
      },
    } as never);
  } finally {
    process.env = previous;
  }
  // OpenClaw refuses to expose a registered tool that contracts.tools leaves out.
  const manifest = JSON.parse(readFileSync(new URL("../../openclaw.plugin.json", import.meta.url), "utf8"));
  assert.deepEqual([...manifest.contracts.tools].sort(), registered.sort());
});
