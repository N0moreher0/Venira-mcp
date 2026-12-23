// Tests for the `memory` tool: one overwrite-only handoff note per workspace.
import "./clean-env.js"; // must stay first: inherited VENIRA_* env would change the roots under test
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "venira-memory-ws-"));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "venira-memory-data-"));
process.env.VENIRA_WORKSPACE = workspaceDir;
process.env.VENIRA_DATA_DIR = dataDir;
// Compact mode trims payloads over 8 KiB for most tools; the memory note (cap 10 KB) must still read back whole.
process.env.VENIRA_OUTPUT_MODE = "compact";

const { MEMORY_MAX_BYTES, memoryFilePath, legacyMemoryFilePath, runMemory } = await import("../tools/project-memory.js");

let n = 0;
let failed = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  n += 1;
  if (ok) {
    console.log(`ok ${n} - ${name}`);
  } else {
    failed += 1;
    console.log(`not ok ${n} - ${name}`);
    if (detail !== undefined) console.log(`  detail: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  }
}

type Envelope = { ok?: boolean; data?: Record<string, unknown>; error?: { code?: string; message?: string }; hint?: string };
async function call(args: Record<string, unknown>): Promise<{ env: Envelope; isError: boolean }> {
  const result = await runMemory(args);
  return { env: JSON.parse(result.content[0]?.text ?? "{}") as Envelope, isError: result.isError === true };
}

try {
  const file = memoryFilePath();
  check("note lives at <workspace>/.venira/memory.md", file === path.join(workspaceDir, ".venira", "memory.md"), file);

  // read before any write
  const empty = await call({ action: "read" });
  check("read with no note: ok, exists=false, empty content", empty.env.ok === true && empty.env.data?.exists === false && empty.env.data?.content === "", empty.env);
  check("read with no note: hint tells the AI what to do", typeof empty.env.hint === "string" && empty.env.hint.length > 0, empty.env);
  check("read with no note: version is \"new\"", empty.env.data?.version === "new", empty.env);

  // first write
  const first = "## Goal\nMove the memory note into the workspace\n\n## Next\n- run test:memory\n";
  const w1 = await call({ action: "write", content: first });
  check("first write: ok, replaced=false", w1.env.ok === true && w1.env.data?.replaced === false && w1.env.data?.previous_bytes === 0, w1.env);
  check("first write: reports bytes, updated_at_ms and path", w1.env.data?.bytes === Buffer.byteLength(first) && Number(w1.env.data?.updated_at_ms) > 1_000_000_000_000 && w1.env.data?.path === file, w1.env);
  check("first write: the file is on disk in the workspace", fs.readFileSync(file, "utf8") === first, file);

  const legacyFile = legacyMemoryFilePath();
  check("a workspace write never creates the legacy data-dir note", !fs.existsSync(legacyFile), legacyFile);

  const r1 = await call({ action: "read" });
  check("read returns exactly what was written", r1.env.ok === true && r1.env.data?.exists === true && r1.env.data?.content === first && r1.env.data?.path === file, r1.env);

  // overwrite (not append), multi-byte text survives
  const second = "## Mục tiêu\nĐã xong tool memory — còn viết test.\n";
  const w2 = await call({ action: "write", content: second });
  check("second write: replaced=true with previous_bytes", w2.env.ok === true && w2.env.data?.replaced === true && w2.env.data?.previous_bytes === Buffer.byteLength(first), w2.env);
  const r2 = await call({ action: "read" });
  check("overwrite: only the new note remains (no append)", r2.env.data?.content === second, r2.env);
  check("overwrite: bytes counts UTF-8 bytes, not characters", r2.env.data?.bytes === Buffer.byteLength(second) && Buffer.byteLength(second) > second.length, r2.env);

  // refused writes keep the old note
  const tooBig = await call({ action: "write", content: "x".repeat(MEMORY_MAX_BYTES + 1) });
  check("over the cap: error, isError set", tooBig.isError && tooBig.env.ok === false, tooBig.env);
  const atCap = await call({ action: "write", content: "y".repeat(MEMORY_MAX_BYTES) });
  check("exactly at the cap is accepted", atCap.env.ok === true && atCap.env.data?.bytes === MEMORY_MAX_BYTES, atCap.env);
  check("cap is 10000 bytes", MEMORY_MAX_BYTES === 10_000, MEMORY_MAX_BYTES);
  const readCap = await call({ action: "read" });
  check(
    "compact mode: a note at the cap (above 8 KiB) reads back whole, not trimmed",
    readCap.env.ok === true &&
      readCap.env.data?.content === "y".repeat(MEMORY_MAX_BYTES) &&
      (readCap.env as { trimmed?: boolean }).trimmed !== true,
    { trimmed: (readCap.env as { trimmed?: boolean }).trimmed, length: String(readCap.env.data?.content ?? "").length },
  );
  await call({ action: "write", content: second });

  const empties = [await call({ action: "write", content: "" }), await call({ action: "write", content: "  \n " }), await call({ action: "write" })];
  check("empty or missing content: error", empties.every((r) => r.isError && r.env.ok === false), empties.map((r) => r.env));

  const badAction = await call({ action: "purge", content: "z" });
  check("unknown action: error", badAction.isError && badAction.env.ok === false, badAction.env);

  const still = await call({ action: "read" });
  check("refused writes left the previous note untouched", still.env.data?.content === second, still.env);

  // optimistic lock: if_version
  const vRead = await call({ action: "read" });
  const v0 = String(vRead.env.data?.version ?? "");
  check("read returns a 12-hex version", /^[0-9a-f]{12}$/.test(v0), vRead.env);
  check("version is stable for the same content", String((await call({ action: "read" })).env.data?.version) === v0, v0);
  const third = "## Third\nwritten with the right version\n";
  const wv = await call({ action: "write", content: third, if_version: v0 });
  check(
    "write with the current if_version: ok, returns a new version, no hint",
    wv.env.ok === true && wv.env.data?.replaced === true && typeof wv.env.data?.version === "string" && wv.env.data.version !== v0 && wv.env.hint === undefined,
    wv.env,
  );
  const vAfter = String((await call({ action: "read" })).env.data?.version);
  check("the version a write returns equals the next read's version", wv.env.data?.version === vAfter, { returned: wv.env.data?.version, read: vAfter });
  const stale = await call({ action: "write", content: "stale overwrite\n", if_version: v0 });
  check(
    "stale if_version: conflict, isError, current version named",
    stale.isError && stale.env.ok === false && stale.env.error?.code === "conflict" && String(stale.env.error?.message).includes(vAfter),
    stale.env,
  );
  check("stale if_version: nothing was written", (await call({ action: "read" })).env.data?.content === third);
  const chained = await call({ action: "write", content: second, if_version: String(wv.env.data?.version) });
  check("chained write with the version the last write returned: ok", chained.env.ok === true, chained.env);
  const plain = await call({ action: "write", content: second });
  check(
    "no if_version on an existing note: still overwrites, with a hint",
    plain.env.ok === true && typeof plain.env.hint === "string" && plain.env.hint.includes("if_version"),
    plain.env,
  );
  const badType = await call({ action: "write", content: "x", if_version: 5 });
  check("if_version of the wrong type: error", badType.isError && badType.env.ok === false, badType.env);
  check("a refused if_version write left the note untouched", (await call({ action: "read" })).env.data?.content === second);

  // legacy note is honoured as a fallback and survives a workspace write
  fs.rmSync(path.join(workspaceDir, ".venira"), { recursive: true, force: true });
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  const legacyNote = "legacy note from the data dir\n";
  fs.writeFileSync(legacyFile, legacyNote);
  const r3 = await call({ action: "read" });
  check("legacy fallback: read returns the legacy note, flagged as legacy", r3.env.ok === true && r3.env.data?.exists === true && r3.env.data?.content === legacyNote && r3.env.data?.legacy === true && r3.env.data?.path === legacyFile, r3.env);
  check("legacy fallback: hint says where the note will go", typeof r3.env.hint === "string" && r3.env.hint.includes("<workspace>/.venira/memory.md"), r3.env);
  const w3 = await call({ action: "write", content: "fresh workspace note\n" });
  check("write moves the note into the workspace path", w3.env.data?.path === path.join(workspaceDir, ".venira", "memory.md") && fs.readFileSync(w3.env.data?.path as string, "utf8") === "fresh workspace note\n", w3.env);
  check("a workspace write never deletes the legacy note", fs.readFileSync(legacyFile, "utf8") === legacyNote, legacyFile);
  const r4 = await call({ action: "read" });
  check("after the move, read serves the workspace note, not the legacy one", r4.env.data?.content === "fresh workspace note\n" && r4.env.data?.legacy === undefined, r4.env);

  // if_version="new" is only valid while no note exists
  fs.rmSync(path.join(workspaceDir, ".venira"), { recursive: true, force: true });
  fs.rmSync(legacyFile, { force: true });
  const wNew = await call({ action: "write", content: "created with new\n", if_version: "new" });
  check("if_version=new with no note: ok, replaced=false, no hint", wNew.env.ok === true && wNew.env.data?.replaced === false && wNew.env.hint === undefined, wNew.env);
  const wNew2 = await call({ action: "write", content: "again\n", if_version: "new" });
  check("if_version=new on an existing note: conflict", wNew2.isError && wNew2.env.error?.code === "conflict", wNew2.env);

  // atomic write leaves nothing behind
  const leftovers = fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith(".tmp"));
  check("no .tmp files left behind", leftovers.length === 0, leftovers);


  // partial actions: outline / append / replace / drop
  fs.rmSync(path.join(workspaceDir, ".venira"), { recursive: true, force: true });
  const o0 = await call({ action: "outline" });
  check("outline with no note: exists=false, no sections, version new", o0.env.ok === true && o0.env.data?.exists === false && (o0.env.data?.sections as unknown[]).length === 0 && o0.env.data?.version === "new", o0.env);
  const dropMissing = await call({ action: "drop", sections: ["Chat 3"] });
  check("drop with no note: invalid_request", dropMissing.isError && dropMissing.env.error?.code === "invalid_request", dropMissing.env);

  const note = "# Handoff\n\n## Goal\nship drag\n\n## Chat 3\nold log A\n\n### detail\nsub of chat 3\n\n## Chat 2\nold log B\n\n## Next\n- run verify\n";
  await call({ action: "write", content: note });
  const o1 = await call({ action: "outline" });
  const heads = (o1.env.data?.sections as Array<{ heading: string; level: number; bytes: number }>).map((s) => s.heading);
  check("outline lists every heading in order with level and bytes", JSON.stringify(heads) === JSON.stringify(["# Handoff", "## Goal", "## Chat 3", "### detail", "## Chat 2", "## Next"]), o1.env.data);
  check("outline: free_bytes and version are reported", o1.env.data?.free_bytes === MEMORY_MAX_BYTES - Buffer.byteLength(note) && typeof o1.env.data?.version === "string", o1.env.data);
  check("outline: a parent section counts its children", (o1.env.data?.sections as Array<{ heading: string; bytes: number }>).find((s) => s.heading === "## Chat 3")!.bytes === Buffer.byteLength("## Chat 3\nold log A\n\n### detail\nsub of chat 3\n\n"), o1.env.data);

  // headings inside a fenced block are text, not sections
  await call({ action: "write", content: "# T\n\n## Real\n```\n## not a heading\n```\n" });
  const oFence = await call({ action: "outline" });
  check("outline skips headings inside fenced code", (oFence.env.data?.sections as unknown[]).length === 2, oFence.env.data);
  await call({ action: "write", content: note });

  // append
  const v1 = (await call({ action: "outline" })).env.data?.version as string;
  const ap = await call({ action: "append", content: "## Chat 4\nnew log", if_version: v1 });
  check("append: ok, adds a newline-terminated block at the end", ap.env.ok === true && fs.readFileSync(file, "utf8") === note + "## Chat 4\nnew log\n" && ap.env.data?.appended_bytes === Buffer.byteLength("## Chat 4\nnew log"), ap.env);
  const apStale = await call({ action: "append", content: "x", if_version: v1 });
  check("append with a stale if_version: conflict, note untouched", apStale.isError && apStale.env.error?.code === "conflict" && fs.readFileSync(file, "utf8") === note + "## Chat 4\nnew log\n", apStale.env);
  const apEmpty = await call({ action: "append", content: "  " });
  check("append with empty content: invalid_request", apEmpty.isError && apEmpty.env.error?.code === "invalid_request", apEmpty.env);

  // replace
  const rp = await call({ action: "replace", old_str: "old log A", new_str: "old log A (done)" });
  check("replace: one exact match is changed in place", rp.env.ok === true && fs.readFileSync(file, "utf8").includes("old log A (done)"), rp.env);
  const rpMany = await call({ action: "replace", old_str: "old log", new_str: "x" });
  check("replace: a text that matches twice is refused with the count", rpMany.isError && String(rpMany.env.error?.message).includes("2 places"), rpMany.env);
  const rpNone = await call({ action: "replace", old_str: "does not exist", new_str: "x" });
  check("replace: a missing text is refused", rpNone.isError && String(rpNone.env.error?.message).includes("not found"), rpNone.env);
  const rpDel = await call({ action: "replace", old_str: "new log\n", new_str: "" });
  check("replace: empty new_str deletes the text", rpDel.env.ok === true && !fs.readFileSync(file, "utf8").includes("new log"), rpDel.env);

  // drop
  const before = fs.readFileSync(file, "utf8");
  const dr = await call({ action: "drop", sections: ["chat 3"] });
  const afterDrop = fs.readFileSync(file, "utf8");
  check("drop: removes the section and its sub-sections, keeps the rest", dr.env.ok === true && !afterDrop.includes("Chat 3") && !afterDrop.includes("sub of chat 3") && afterDrop.includes("## Goal") && afterDrop.includes("## Chat 2") && afterDrop.includes("## Next"), afterDrop);
  check("drop: reports what went and how much it freed", (dr.env.data?.dropped as Array<{ heading: string }>)[0].heading === "## Chat 3" && dr.env.data?.freed_bytes === Buffer.byteLength(before) - Buffer.byteLength(afterDrop) && Number(dr.env.data?.freed_bytes) > 0, dr.env.data);
  check("drop: no stacked blank lines at the seam", !/\n{3,}/.test(afterDrop), JSON.stringify(afterDrop));
  const drAmbig = await call({ action: "drop", sections: ["Chat"] });
  check("drop: a prefix that matches several sections is refused, nothing changes", drAmbig.isError && String(drAmbig.env.error?.message).includes("matches") && fs.readFileSync(file, "utf8") === afterDrop, drAmbig.env);
  const drNone = await call({ action: "drop", sections: ["Nope"] });
  check("drop: an unknown heading lists the real ones", drNone.isError && String(drNone.env.hint).includes("## Goal"), drNone.env);
  const drBoth = await call({ action: "drop", sections: ["## Chat 2", "Next"] });
  check("drop: several headings in one call (leading ## is optional)", drBoth.env.ok === true && fs.readFileSync(file, "utf8") === "# Handoff\n\n## Goal\nship drag\n\n## Chat 4\n", JSON.stringify(fs.readFileSync(file, "utf8")));
  await call({ action: "write", content: note });
  const drNested = await call({ action: "drop", sections: ["Chat 3", "detail"] });
  check("drop: a child picked with its own parent is dropped once", drNested.env.ok === true && (drNested.env.data?.dropped as unknown[]).length === 1, drNested.env);
  const drAll = await call({ action: "drop", sections: ["Handoff"] });
  check("drop: dropping the whole note is refused (use write)", drAll.isError && String(drAll.env.error?.message).includes("nothing would remain"), drAll.env);
  const drStale = await call({ action: "drop", sections: ["Goal"], if_version: "deadbeef0000" });
  check("drop with a stale if_version: conflict", drStale.isError && drStale.env.error?.code === "conflict", drStale.env);

  // the point of it all: a full note can be trimmed and extended without resending it
  const filler = "## Old runs\n" + "x".repeat(MEMORY_MAX_BYTES - 200) + "\n";
  await call({ action: "write", content: "# Handoff\n\n" + filler });
  const full = await call({ action: "append", content: "## New\n" + "y".repeat(400) });
  check("append over the cap: refused and points at outline/drop", full.isError && String(full.env.hint).includes("drop"), full.env);
  const freed = await call({ action: "drop", sections: ["Old runs"] });
  const fits = await call({ action: "append", content: "## New\n" + "y".repeat(400) });
  check("after dropping the stale section the same append fits", freed.env.ok === true && fits.env.ok === true, fits.env);

  assert.ok(fs.existsSync(workspaceDir));
} finally {
  fs.rmSync(workspaceDir, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(`\n${n - failed}/${n} passed`);
process.exit(failed === 0 ? 0 : 1);
