/**
 * A tool call must answer before the MCP client drops it: shell waits are
 * capped (VENIRA_MAX_CALL_S) and hand back a run_id instead of losing output.
 *
 * Run with: npm run test:call-budget
 */
import "./clean-env.js"; // must stay first
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const tempDir = await mkdtemp(path.join(os.tmpdir(), "venira-call-budget-"));
const workspaceDir = path.join(tempDir, "workspace");
await mkdir(workspaceDir, { recursive: true });
await writeFile(
  path.join(workspaceDir, "package.json"),
  JSON.stringify({ scripts: { test: "node -e \"setTimeout(function(){console.log('slow-done');},8000);\"" } }),
);
process.env.VENIRA_WORKSPACE = workspaceDir;
process.env.VENIRA_DATA_DIR = path.join(tempDir, "data");
process.env.VENIRA_SNAPSHOT_DIR = path.join(tempDir, "snapshots");
process.env.VENIRA_SECURITY_PROFILE = "balanced";
process.env.VENIRA_MAX_CALL_S = "10"; // waits cap at 5 s

const budget = await import("../lib/call-budget.js");
const shellModule = await import("../lib/corehost-shell.js");
const { createSdkBridge } = await import("../lib/sdk-bridge.js");
const { executeJs } = await import("../lib/js-executor.js");
const shell = process.platform === "win32" ? "cmd" : "bash";

type Data = Record<string, unknown>;
const run = async (args: Data): Promise<Data> =>
  ((await shellModule.opShellRun({ command: "npm test", shell, ...args }, workspaceDir, "budget")).result?.data ?? {}) as Data;
const status = async (runId: unknown): Promise<Data> => {
  const deadline = Date.now() + 25_000;
  let data: Data = {};
  while (Date.now() < deadline) {
    data = ((await shellModule.opShellStatus({ run_id: runId, wait_seconds: 999 })).result?.data ?? {}) as Data;
    if (data.running !== true) return data;
  }
  return data;
};

assert.equal(budget.maxCallSeconds(), 10);
assert.equal(budget.maxWaitSeconds(), 5);
assert.equal(budget.clampWaitSeconds(999), 5);
assert.equal(budget.clampWaitSeconds(-1), 0);
assert.equal(budget.clampWaitSeconds("abc"), 0);
console.log("ok - clamps");

for (const args of [{ background: false }, { wait_s: 300 }]) {
  const first = await run(args);
  assert.equal(first.running, true, "a capped wait must hand back a live run");
  assert.ok(first.run_id);
  if ("wait_s" in args) assert.equal(first.wait_capped, true);
  const done = await status(first.run_id);
  assert.equal(done.running, false);
  assert.match(String(done.stdout), /slow-done/);
  console.log(`ok - ${JSON.stringify(args)} is capped and the output is still readable`);
}

const seen: Data[] = [];
const bridge = createSdkBridge(
  async (_op, args) => {
    seen.push(args);
    return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
  },
  { deadlineMs: Date.now() + 20_000 },
);
const result = await executeJs('await venira.shell("x", { wait_s: 280 });', { cwd: workspaceDir, timeout: 20_000, bridge });
assert.equal(result.ok, true, result.stderr_tail);
assert.ok(Number(seen[0]?.wait_s) <= 17, "wait_s must fit the snippet deadline");
assert.ok(Number(seen[0]?.max_block_s) <= 17);
console.log("ok - a shell wait inside execute_js ends before the snippet deadline");
process.exit(0);
