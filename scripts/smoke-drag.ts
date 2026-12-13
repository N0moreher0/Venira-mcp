/**
 * Manual smoke test for screen_act drag on Windows: opens a WinForms window that logs where the
 * mouse is pressed and released, drags across it with the REAL mouse, and compares the points.
 * It moves the cursor for about a second. Run: npx tsx scripts/smoke-drag.ts
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { interactWithUI } from "../tools/screenshot.js";

if (process.platform !== "win32") {
  console.log("smoke-drag: Windows only, skipped");
  process.exit(0);
}

const log = path.join(os.tmpdir(), "venira-drag-" + Date.now() + ".log");
fs.writeFileSync(log, "");
const script = path.resolve(import.meta.dirname ?? ".", "smoke-drag.ps1");
const child = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", script, "-Log", log], { stdio: "ignore" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lines = () => fs.readFileSync(log, "utf8").split(/\r?\n/).filter(Boolean);

async function main(): Promise<void> {
  for (let i = 0; i < 60 && !lines().includes("ready"); i++) await sleep(250);
  if (!lines().includes("ready")) throw new Error("the test window never opened");
  await sleep(600);
  const from: [number, number] = [320, 320];
  const to: [number, number] = [700, 560];
  const result = await interactWithUI({
    actions: [{ type: "drag", x: from[0], y: from[1], toX: to[0], toY: to[1], steps: 25 }],
    windowTitle: "VENIRA-DRAG-TEST",
    verifyAfter: false,
    stealth: "off",
  });
  console.log("interact:", result.ok, JSON.stringify(result.actions), result.error ?? "");
  await sleep(400);
  const got = lines();
  console.log(got.join("\n"));
  const down = got.find((l) => l.startsWith("down Left"));
  const up = got.find((l) => l.startsWith("up Left"));
  if (!result.ok || !down || !up) throw new Error("drag did not produce a down and an up event");
  const [dx, dy] = down.split(" ").slice(2).map(Number);
  const [ux, uy, , ] = up.split(" ").slice(2).map((v) => Number(v.replace("moves=", "")));
  const moves = Number((up.match(/moves=(\d+)/) ?? [])[1] ?? 0);
  const near = (a: number, b: number) => Math.abs(a - b) <= 3;
  if (!near(dx, from[0]) || !near(dy, from[1])) throw new Error("press at " + dx + "," + dy + ", expected " + from);
  if (!near(ux, to[0]) || !near(uy, to[1])) throw new Error("release at " + ux + "," + uy + ", expected " + to);
  if (moves < 10) throw new Error("only " + moves + " mouse-move events while the button was down");
  console.log("smoke-drag: OK (press " + dx + "," + dy + " -> release " + ux + "," + uy + ", " + moves + " moves)");
}

main()
  .catch((e) => { console.error("smoke-drag FAILED:", e instanceof Error ? e.message : e); process.exitCode = 1; })
  .finally(() => {
    child.kill();
    try { fs.unlinkSync(log); } catch {}
    // the engine keeps a resident PowerShell worker alive; leave explicitly
    setTimeout(() => process.exit(process.exitCode ?? 0), 200);
  });
