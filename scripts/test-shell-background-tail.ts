/**
 * P1 (minimal-mode roadmap): fast background commands must report their
 * output on the first envelope.
 *
 * A background shell_run returns almost immediately. When the child exits
 * within the async wait window, 'exit' fires (running=false, exit_code=0)
 * before 'close' flushed stdio, and the envelope used to carry empty
 * stdout_tail/stderr_tail - while the very same command with background:0
 * always returned full output. This suite pins the fix: whenever the
 * returned envelope says running:false, the tails must already be final.
 *
 * Run with: npm run test:shell-background-tail
 */
import "./clean-env.js"; // must stay first: inherited VENIRA_* env would change behavior
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDir = await mkdtemp(path.join(os.tmpdir(), "venira-shell-bg-tail-"));
const workspaceDir = path.join(tempDir, "workspace");
await mkdir(workspaceDir, { recursive: true });
// A slow job the balanced policy can follow: `npm run` of a workspace script
// whose body passes the safety scan, with a plain file redirect (allowed).
await writeFile(
  path.join(workspaceDir, "package.json"),
  JSON.stringify({
    // SCRIPT_NAME_OK only accepts conventional names (build/test/lint/check...).
    scripts: { test: "node -e \"setTimeout(function(){console.log('slow-done');},4000);\"" },
  }),
);
process.env.VENIRA_WORKSPACE = workspaceDir;
process.env.VENIRA_DATA_DIR = path.join(tempDir, "data");
process.env.VENIRA_SNAPSHOT_DIR = path.join(tempDir, "snapshots");
process.env.VENIRA_SECURITY_PROFILE = "balanced";
process.env.VENIRA_SHELL_CACHE = "0";

const shellModule = (await import(
  pathToFileURL(path.join(repoRoot, "lib", "corehost-shell.ts")).href
)) as typeof import("../lib/corehost-shell.js");

const shell = process.platform === "win32" ? "cmd" : "bash";
const SESSION = "bg-tail-session";

type RunData = {
  run_id: string;
  running: boolean | null;
  exit_code: number | null;
  timed_out?: boolean;
  wait_s?: number;
  hybrid_finished?: boolean;
  stdout?: string;
  stderr?: string;
  stdout_tail?: string;
  stderr_tail?: string;
};

const attempt = async (command: string, args: Record<string, unknown> = {}): Promise<RunData> => {
  const response = await shellModule.opShellRun({ command, shell, ...args }, workspaceDir, SESSION);
  return (response.result?.data ?? {}) as RunData;
};

let checks = 0;
const failures: string[] = [];
async function check(name: string, fn: () => Promise<void> | void) {
  checks += 1;
  try {
    await fn();
    console.log(`ok ${checks} - ${name}`);
  } catch (error) {
    console.log(`not ok ${checks} - ${name} (${error instanceof Error ? error.message : String(error)})`);
    failures.push(name);
  }
}

await check("a fast background command reports its stdout on the first envelope", async () => {
  // Several consecutive runs: the race showed up on repeated fast calls.
  for (let i = 0; i < 6; i += 1) {
    const data = await attempt("echo bg-tail-marker");
    assert.equal(data.running, false, `run ${i}: the fast command must already be done`);
    assert.equal(data.exit_code, 0, `run ${i}: exit code must be 0`);
    assert.match(
      data.stdout_tail ?? "",
      /bg-tail-marker/,
      `run ${i}: stdout_tail must carry the echo output once running:false`,
    );
    assert.match(
      data.stdout ?? "",
      /bg-tail-marker/,
      `run ${i}: the canonical stdout field must carry the echo output`,
    );
    assert.equal(typeof (data.stderr ?? ""), "string", `run ${i}: stderr must be present even when empty`);
  }
});

await check("a fast background failure reports its stderr on the first envelope", async () => {
  const missing = process.platform === "win32" ? "type missing-bg.txt" : "cat missing-bg.txt";
  const data = await attempt(missing);
  assert.equal(data.running, false);
  assert.notEqual(data.exit_code, 0);
  // The message text is locale-dependent (and on Windows it does not name
  // the file), so pin the contract, not the wording: non-empty stderr.
  assert.ok(
    (data.stderr_tail ?? "").length > 0,
    "stderr_tail must carry the error once running:false",
  );
  assert.ok(
    (data.stderr ?? "").length > 0,
    "the canonical stderr field must carry the error once running:false",
  );
});

await check("foreground short commands expose stdout/stderr alongside the tail aliases", async () => {
  const data = await attempt("echo fg-marker", { background: 0 });
  assert.equal(data.running, false);
  assert.equal(data.exit_code, 0);
  assert.match(data.stdout ?? "", /fg-marker/, "foreground output must land in the canonical stdout field");
  assert.match(data.stdout_tail ?? "", /fg-marker/, "foreground output must also remain available as stdout_tail");
  assert.equal(typeof (data.stderr ?? ""), "string");
  assert.equal(typeof (data.stderr_tail ?? ""), "string");
});

await check("a slow background command still returns running:true without waiting", async () => {
  // npm startup + a 4 s sleep: well past the async return grace.
  const waitCmd = "npm test > slow-out.txt";
  const started = Date.now();
  const data = await attempt(waitCmd);
  const elapsed = Date.now() - started;
  assert.equal(
    data.running,
    true,
    `the slow command must still be running in the envelope; got ${JSON.stringify(data).slice(0, 500)}`,
  );
  assert.ok(elapsed < 2000, `the async path must return fast, took ${elapsed}ms`);
  assert.equal(typeof (data.stdout ?? ""), "string", "a running background command must still expose stdout");
  // Poll once: by now 'close' has fired and the tail must be readable.
  const status = await shellModule.opShellStatus({ run_id: data.run_id, wait_seconds: 8 });
  const sdata = (status.result?.data ?? {}) as { running: boolean | null; stdout?: string; stderr?: string; stdout_tail?: string; stderr_tail?: string };
  assert.equal(sdata.running, false, "the slow command must finish within the poll wait");
  assert.equal(typeof sdata.stdout, "string", "poll must expose the canonical stdout field");
  assert.equal(typeof sdata.stderr, "string", "poll must expose the canonical stderr field");
  assert.equal(typeof sdata.stdout_tail, "string", "poll must expose stdout_tail");
  assert.equal(typeof sdata.stderr_tail, "string", "poll must expose stderr_tail");
});

await check("a timed-out background command reports timed_out after polling", async () => {
  const data = await attempt("npm test > timeout-out.txt", { timeout_s: 1 });
  if (data.running === true) {
    // The hard timeout fires shortly after the 500 ms return grace.
    const status = await shellModule.opShellStatus({ run_id: data.run_id, wait_seconds: 3 });
    const sdata = (status.result?.data ?? {}) as { running: boolean | null; timed_out?: boolean; exit_code: number | null };
    assert.equal(sdata.running, false, "the timed-out command must stop inside the poll wait");
    assert.equal(sdata.timed_out, true, "the run must be marked timed_out");
    assert.ok(sdata.exit_code === null || sdata.exit_code !== 0, "a timed-out run must not exit 0");
  } else {
    assert.equal(data.running, false);
    assert.equal(data.timed_out, true, "the run must be marked timed_out");
    assert.ok(data.exit_code === null || data.exit_code !== 0, "a timed-out run must not exit 0");
  }
});

await check("wait_s returns the final output when the command finishes in time", async () => {
  const data = await attempt("echo hybrid-fast", { wait_s: 2 });
  assert.equal(data.running, false, "a fast command must finish inside the wait_s window");
  assert.equal(data.exit_code, 0);
  assert.equal(data.hybrid_finished, true, "the hybrid path must mark that it finished in time");
  assert.equal(data.wait_s, 2, "the wait_s field must be echoed back");
  assert.match(data.stdout ?? "", /hybrid-fast/, "the final stdout must be present");
  assert.match(data.stdout_tail ?? "", /hybrid-fast/, "the stdout_tail alias must carry the same output");
});

await check("wait_s shorter than the command returns running:true for polling", async () => {
  const data = await attempt("npm test > hybrid-short.txt", { wait_s: 1 });
  assert.equal(data.running, true, "the slow command must still be running after a 1 s wait_s");
  assert.equal(data.hybrid_finished, false, "the hybrid path must say it did not finish in time");
  const status = await shellModule.opShellStatus({ run_id: data.run_id, wait_seconds: 8 });
  const sdata = (status.result?.data ?? {}) as { running: boolean | null };
  assert.equal(sdata.running, false, "the command must finish inside the poll wait");
});

await check("wait_s long enough for the command returns the final output", async () => {
  const data = await attempt("npm test", { wait_s: 6 });
  assert.equal(data.running, false, "the command must finish inside the 6 s wait_s window");
  assert.equal(data.exit_code, 0);
  assert.equal(data.hybrid_finished, true);
  assert.match(data.stdout ?? "", /slow-done/, "the final stdout must be present");
  assert.match(data.stdout_tail ?? "", /slow-done/, "the stdout_tail alias must carry the same output");
});

console.log("\n" + (failures.length === 0 ? "PASS" : "FAIL") + ": " + (checks - failures.length) + "/" + checks + " checks");
if (failures.length > 0) {
  for (const name of failures) console.log("  failed: " + name);
  process.exit(1);
}
