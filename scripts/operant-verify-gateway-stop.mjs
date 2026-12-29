#!/usr/bin/env node

// Runs the gateway start command from each Compose file against a stand-in `openclaw`
// and checks that stops and failed starts neither strand a plugin install nor disturb a live one.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const composeFiles = ["docker-compose.yml", "docker-compose.quickstart.yml", "docker-compose.sandbox.yml"];

// Like OpenClaw: one install at a time, a waiting install leaves the lock alone, and a
// stopped install takes a moment to clean up before it releases its own lock.
const fakeOpenclaw = `#!/usr/bin/env node
const fs = require("node:fs");
const state = process.env.OPENCLAW_STATE_DIR;
const lock = state + "/lock";
const args = process.argv.slice(2);
const log = (line) => fs.appendFileSync(process.env.TEST_LOG, line + "\\n");
const installed = () => fs.readdirSync(state).filter((name) => name.startsWith("plugin-"));
if (args[0] === "plugins" && args[1] === "list") {
  console.log(JSON.stringify({ plugins: installed().map((name) => ({ id: name.slice(7), version: "1.0.0" })) }));
} else if (args[0] === "plugins" && args[1] === "install") {
  if (process.env.TEST_INSTALL_MS === "fail") { log("install failed"); process.exit(1); }
  let held = false;
  const release = () => { if (held) fs.rmSync(lock); };
  process.on("SIGTERM", () => setTimeout(() => { release(); log("install stopped"); process.exit(143); }, 700));
  const id = /(slack|msteams|openclaw-plugin)-/.exec(args.at(-1))[1].replace("openclaw-plugin", "operant");
  const attempt = () => {
    try { fs.writeFileSync(lock, String(process.pid), { flag: "wx" }); } catch { log("install waiting"); return setTimeout(attempt, 50); }
    held = true;
    log("install started");
    setTimeout(() => { fs.writeFileSync(state + "/plugin-" + id, ""); release(); process.exit(0); }, Number(process.env.TEST_INSTALL_MS));
  };
  attempt();
} else if (args[0] === "approvals") {
  if (args[1] === "get") console.log('{"file":{}}');
} else if (args[0] === "gateway") {
  process.on("SIGTERM", () => { log("gateway stopped"); process.exit(0); });
  log("gateway started " + process.pid);
  setInterval(() => {}, 1000);
}
`;

function startCommand(source) {
  const block = /^  openclaw-gateway:\n[\s\S]*?^    command:\n      - sh\n      - -lc\n      - \|\n((?: {8}.*\n?)+)/m.exec(source);
  assert(block, "gateway start command not found");
  return block[1].replace(/^ {8}/gm, "").replaceAll("$$", "$");
}

async function createHarness(command) {
  const root = await mkdtemp(path.join(os.tmpdir(), "operant-gateway-stop-"));
  const state = path.join(root, "state");
  const bin = path.join(root, "bin");
  const packages = path.join(root, "packages");
  await Promise.all([state, bin, packages].map((dir) => mkdir(dir)));
  await Promise.all(
    ["openclaw-slack-1.0.0.tgz", "openclaw-msteams-1.0.0.tgz", "operant-openclaw-plugin-1.0.0.tgz"].map((name) =>
      writeFile(path.join(packages, name), "")
    )
  );
  const ensure = await readFile(path.join(repoRoot, "deploy/openclaw/ensure-channel-plugins.sh"), "utf8");
  for (const [name, content] of [
    ["openclaw", fakeOpenclaw],
    ["operant-ensure-channel-plugins", ensure],
    ["docker", "#!/bin/sh\nexit 0\n"]
  ]) {
    await writeFile(path.join(bin, name), content);
    await chmod(path.join(bin, name), 0o755);
  }
  const running = [];
  return {
    lock: path.join(state, "lock"),
    start(name, installMs) {
      const logFile = path.join(root, `${name}.log`);
      // Its own process group, as tini gives the container's main command.
      const child = spawn("sh", ["-c", command.replaceAll("/home/node/.openclaw", state)], {
        detached: true,
        stdio: "ignore",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          OPENCLAW_STATE_DIR: state,
          OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
          OPERANT_PLUGIN_PACKAGE_DIR: packages,
          TEST_LOG: logFile,
          TEST_INSTALL_MS: String(installMs)
        }
      });
      const exited = Promise.race([
        new Promise((resolve) => child.once("exit", (code) => resolve(code))),
        delay(10_000, "still running after 10s", { ref: false })
      ]);
      const log = async () => (existsSync(logFile) ? await readFile(logFile, "utf8") : "");
      running.push(child);
      return {
        pid: child.pid,
        exited,
        log,
        stop: () => child.kill("SIGTERM"),
        async waitFor(text) {
          for (let i = 0; i < 400; i += 1) {
            if ((await log()).includes(text)) return;
            await delay(25);
          }
          assert.fail(`${name}: timed out waiting for "${text}"; log:\n${await log()}`);
        }
      };
    },
    async cleanup() {
      for (const child of running) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      await rm(root, { recursive: true, force: true });
    }
  };
}

async function withHarness(command, run) {
  const harness = await createHarness(command);
  try {
    await run(harness);
  } finally {
    await harness.cleanup();
  }
}

async function stopDuringInstall(harness) {
  const first = harness.start("first", 60_000);
  await first.waitFor("install started");
  first.stop();
  assert.equal(await first.exited, 143);
  // Nothing outlives the container's main command, so the lock must be gone by now.
  assert(!existsSync(harness.lock), "the interrupted install left its lock behind");
  assert.equal(await first.log(), "install started\ninstall stopped\n");

  const second = harness.start("second", 10);
  await second.waitFor("gateway started");
  assert(!(await second.log()).includes("install waiting"), "the next start had to wait for a lock");
}

async function liveInstallIsProtected(harness) {
  const live = harness.start("live", 2_500);
  await live.waitFor("install started");
  const owner = await readFile(harness.lock, "utf8");
  const other = harness.start("other", 10);
  await other.waitFor("install waiting");
  other.stop();
  assert.equal(await other.exited, 143);
  assert.equal(await readFile(harness.lock, "utf8"), owner, "stopping another start disturbed the live install's lock");
  assert(!(await other.log()).includes("install started"));
  await live.waitFor("gateway started");
  assert(!(await live.log()).includes("install stopped"), "stopping another start interrupted the live install");
}

async function failedInstallStartsNoGateway(harness) {
  const live = harness.start("live", 1_500);
  await live.waitFor("install started");
  const other = harness.start("other", "fail");
  assert.equal(await other.exited, 1);
  assert(!(await other.log()).includes("gateway started"), "a gateway started without its plugins");
  await live.waitFor("gateway started");
}

async function gatewayReceivesStop(harness) {
  const gateway = harness.start("gateway", 10);
  await gateway.waitFor("gateway started");
  assert((await gateway.log()).includes(`gateway started ${gateway.pid}\n`), "the gateway must replace the start shell");
  gateway.stop();
  assert.equal(await gateway.exited, 0);
  assert.equal((await gateway.log()).split("gateway stopped").length, 2);
}

const results = await Promise.allSettled(
  composeFiles.flatMap((file) =>
    [stopDuringInstall, liveInstallIsProtected, failedInstallStartsNoGateway, gatewayReceivesStop].map(async (check) => {
      const source = await readFile(path.join(repoRoot, file), "utf8");
      if (!file.includes("sandbox")) assert.match(source, /^    stop_grace_period: 60s$/m, `${file}: stop_grace_period`);
      try {
        await withHarness(startCommand(source), check);
      } catch (error) {
        throw new Error(`${file}: ${check.name}: ${error.message}`);
      }
    })
  )
);
const failures = results.filter((result) => result.status === "rejected");
for (const failure of failures) process.stderr.write(`- ${failure.reason.message}\n`);
if (failures.length > 0) process.exit(1);
process.stdout.write(`Gateway stop checks passed for ${composeFiles.join(", ")}\n`);
