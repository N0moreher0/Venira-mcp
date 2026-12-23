import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { recordMetric } from "../lib/metrics.js";
import { buildEnvelope, errorEnvelope, newRequestId, toolResult } from "../lib/output.js";
import type { RustResponse, ToolResult } from "../lib/output.js";
import { WORKSPACE, activeDataDir } from "../lib/workspace.js";
import type { Args } from "./project-cache.js";

// `memory` tool: one handoff note per workspace that outlives the chat. The AI that is about to run out of
// context (or finish) overwrites it (action=write) or trims it in place (outline / append / replace / drop,
// so stale sections can go without resending the whole note); the next AI reads it first. Plain markdown on disk AT THE WORKSPACE
// ROOT (<workspace>/.venira/memory.md), so the note travels with the project — and a human can open or edit it too.
// Not audit-logged and not encrypted: never put secrets in it.

/**
 * Hard cap on the note, in bytes. Still small on purpose: a handoff is a summary (goal, decisions, files, next
 * steps), but 10 KB leaves room for several agents to share context. A read stays whole even in
 * VENIRA_OUTPUT_MODE=compact because `buildEnvelope` never previews the `memory` kind (it is bounded by this cap).
 */
export const MEMORY_MAX_BYTES = 10_000;

/** The note: `<workspace>/.venira/memory.md` (follows `switch_workspace`). */
export function memoryFilePath(): string {
  return path.join(path.resolve(WORKSPACE), ".venira", "memory.md");
}

/**
 * Legacy location (pre-4.4.0): `<data dir>/memory/<workspace name>-<hash of its absolute path>.md`.
 * Still read as a fallback so existing notes are not lost; never written anymore.
 */
export function legacyMemoryFilePath(): string {
  const root = path.resolve(WORKSPACE);
  const key = process.platform === "win32" ? root.toLowerCase() : root;
  const slug = path.basename(root).replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 40) || "workspace";
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 12);
  return path.join(activeDataDir(), "memory", `${slug}-${hash}.md`);
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

type Note = { content: string; bytes: number; updated_at_ms: number; version: string };

/** Content fingerprint (first 12 hex of sha256). `read` returns it, `write` takes it back as `if_version`. */
export function versionOf(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex").slice(0, 12);
}

/** Version reported (and accepted as `if_version`) while no note exists yet. */
const NEW_NOTE_VERSION = "new";

async function tryRead(file: string): Promise<Note | null> {
  try {
    const [content, stat] = await Promise.all([fs.readFile(file, "utf8"), fs.stat(file)]);
    return {
      content,
      bytes: Buffer.byteLength(content, "utf8"),
      updated_at_ms: Math.round(stat.mtimeMs),
      version: versionOf(content),
    };
  } catch (error) {
    if (!isNotFound(error)) throw error;
    return null;
  }
}

async function readMemory(): Promise<{ data: Record<string, unknown>; hint?: string }> {
  const file = memoryFilePath();
  const local = await tryRead(file);
  if (local) {
    return { data: { exists: true, ...local, path: file } };
  }
  const legacy = await tryRead(legacyMemoryFilePath());
  if (legacy) {
    return {
      data: { exists: true, ...legacy, path: legacyMemoryFilePath(), legacy: true },
      hint: "This note lives in the legacy data-dir location. The next write moves it into <workspace>/.venira/memory.md.",
    };
  }
  return {
    data: { exists: false, content: "", bytes: 0, version: NEW_NOTE_VERSION, path: file },
    hint: "No saved context for this workspace yet. Start the task normally and write a note before you finish.",
  };
}

async function writeMemory(
  content: unknown,
  ifVersion: unknown,
): Promise<{ data: Record<string, unknown>; hint?: string }> {
  if (typeof content !== "string" || content.trim().length === 0) {
    throw new Error(
      "[invalid_request] memory: action=write needs a non-empty `content`. " +
        "Hint: write the full note (goal, decisions, files touched, next steps); it replaces the previous one.",
    );
  }
  if (ifVersion !== undefined && typeof ifVersion !== "string") {
    throw new Error(
      "[invalid_request] memory: `if_version` must be a string. Hint: copy `version` from the last read result (use the word new when no note exists).",
    );
  }
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MEMORY_MAX_BYTES) {
    throw new Error(
      `[invalid_request] memory: content is ${bytes} bytes, over the ${MEMORY_MAX_BYTES} byte cap. ` +
        "Hint: condense it and drop what is stale; write replaces the whole note, so nothing is lost by cutting.",
    );
  }
  const file = memoryFilePath();
  if (ifVersion !== undefined) {
    // Optimistic lock: refuse to overwrite a note that changed since the caller read it.
    const current = (await tryRead(file)) ?? (await tryRead(legacyMemoryFilePath()));
    const currentVersion = current ? current.version : NEW_NOTE_VERSION;
    const expected = ifVersion.trim() === "" ? NEW_NOTE_VERSION : ifVersion.trim();
    if (expected !== currentVersion) {
      throw new Error(
        `[conflict] memory: the note changed since you read it (if_version=${expected}, current version=${currentVersion}). ` +
          "Nothing was written. Hint: read the note again, merge your changes into it, then write with the new version.",
      );
    }
  }
  let previousBytes = 0;
  let replaced = false;
  try {
    previousBytes = (await fs.stat(file)).size;
    replaced = true;
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  // Atomic replace: a reader never sees a half-written note, and a crash leaves the old one intact.
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(tmp, content, "utf8");
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
  const stat = await fs.stat(file);
  return {
    data: {
      replaced,
      previous_bytes: previousBytes,
      bytes,
      version: versionOf(content),
      updated_at_ms: Math.round(stat.mtimeMs),
      path: file,
    },
    ...(replaced && ifVersion === undefined
      ? {
          hint:
            "Overwrote an existing note without `if_version`. Pass the `version` from your last read next time so a concurrent edit is refused instead of lost.",
        }
      : {}),
  };
}

type Section = { heading: string; title: string; level: number; line: number; start: number; end: number; bytes: number };
type Outcome = { data: Record<string, unknown>; hint?: string };

/** Markdown sections of a note: a heading line up to the next heading of the same or a higher level. Fenced code is skipped. */
function parseSections(content: string): Section[] {
  const heads: Array<Omit<Section, "end" | "bytes">> = [];
  let offset = 0;
  let fence = false;
  content.split("\n").forEach((raw, index) => {
    const text = raw.replace(/\r$/, "");
    if (/^\s*(\x60\x60\x60|~~~)/.test(text)) fence = !fence;
    else if (!fence) {
      const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(text);
      if (m) heads.push({ heading: text.trim(), title: m[2].trim(), level: m[1].length, line: index + 1, start: offset });
    }
    offset += raw.length + 1;
  });
  return heads.map((h, i) => {
    let end = content.length;
    for (let j = i + 1; j < heads.length; j++) {
      if (heads[j].level <= h.level) {
        end = heads[j].start;
        break;
      }
    }
    return { ...h, end, bytes: Buffer.byteLength(content.slice(h.start, end), "utf8") };
  });
}

/** One section by its heading text: an exact match wins, otherwise a unique case-insensitive prefix. */
function pickSection(sections: Section[], query: string): Section {
  const wanted = query.trim().replace(/^#{1,6}\s*/, "").trim().toLowerCase();
  if (!wanted) throw new Error("[invalid_request] memory: a section name is empty. Hint: run action=outline and copy a heading.");
  const exact = sections.filter((s) => s.title.toLowerCase() === wanted);
  const found = exact.length > 0 ? exact : sections.filter((s) => s.title.toLowerCase().startsWith(wanted));
  if (found.length === 1) return found[0];
  const names = (list: Section[]) => list.slice(0, 12).map((s) => s.heading).join(" | ");
  if (found.length === 0) {
    throw new Error('[invalid_request] memory: no section starts with "' + query + '". Hint: run action=outline and copy a heading. Sections: ' + names(sections));
  }
  throw new Error('[invalid_request] memory: "' + query + '" matches ' + found.length + " sections (" + names(found) + "). Hint: use a longer heading prefix, or pass each heading.");
}

async function currentNote(): Promise<Note | null> {
  return (await tryRead(memoryFilePath())) ?? (await tryRead(legacyMemoryFilePath()));
}

/** Optimistic lock shared by the partial actions: a note that changed since the caller read it is refused. */
function checkIfVersion(ifVersion: unknown, current: Note | null): void {
  if (ifVersion === undefined) return;
  if (typeof ifVersion !== "string") {
    throw new Error("[invalid_request] memory: `if_version` must be a string. Hint: copy `version` from the last read or outline (use the word new when no note exists).");
  }
  const currentVersion = current ? current.version : NEW_NOTE_VERSION;
  const expected = ifVersion.trim() === "" ? NEW_NOTE_VERSION : ifVersion.trim();
  if (expected !== currentVersion) {
    throw new Error(
      "[conflict] memory: the note changed since you read it (if_version=" + expected + ", current version=" + currentVersion + "). " +
        "Nothing was written. Hint: read the note again, merge your changes into it, then retry with the new version.",
    );
  }
}

function capCheck(next: string, hint: string): void {
  const bytes = Buffer.byteLength(next, "utf8");
  if (bytes > MEMORY_MAX_BYTES) {
    throw new Error("[invalid_request] memory: the note would be " + bytes + " bytes, over the " + MEMORY_MAX_BYTES + " byte cap. Hint: " + hint);
  }
}

const FREE_SPACE_HINT = "free space first: action=outline shows every section's bytes, action=drop removes stale ones.";

/** The section list with sizes, so the AI sees what is worth dropping without reading the whole note. */
async function outlineMemory(): Promise<Outcome> {
  const note = await currentNote();
  if (!note) {
    return {
      data: { exists: false, bytes: 0, free_bytes: MEMORY_MAX_BYTES, version: NEW_NOTE_VERSION, sections: [], path: memoryFilePath() },
      hint: "No saved context for this workspace yet.",
    };
  }
  const sections = parseSections(note.content);
  return {
    data: {
      exists: true,
      bytes: note.bytes,
      free_bytes: Math.max(0, MEMORY_MAX_BYTES - note.bytes),
      version: note.version,
      updated_at_ms: note.updated_at_ms,
      sections: sections.slice(0, 200).map((s) => ({ heading: s.heading, level: s.level, line: s.line, bytes: s.bytes })),
      ...(sections.length > 200 ? { sections_truncated: true } : {}),
      path: memoryFilePath(),
    },
  };
}

/** Add text at the end of the note. */
async function appendMemory(args: Args): Promise<Outcome> {
  const text = args.content;
  if (typeof text !== "string" || text.trim().length === 0) {
    throw new Error("[invalid_request] memory: action=append needs a non-empty `content`. Hint: pass the lines to add; the note keeps everything else.");
  }
  const current = await currentNote();
  checkIfVersion(args.if_version, current);
  const base = current ? current.content : "";
  const next = base + (base === "" || base.endsWith("\n") ? "" : "\n") + text + (text.endsWith("\n") ? "" : "\n");
  capCheck(next, FREE_SPACE_HINT);
  const out = await writeMemory(next, current ? current.version : NEW_NOTE_VERSION);
  return { data: { ...out.data, appended_bytes: Buffer.byteLength(text, "utf8") } };
}

/** Change one exact piece of text; an empty new_str deletes it. */
async function replaceInMemory(args: Args): Promise<Outcome> {
  const { old_str: oldStr, new_str: newStr } = args;
  if (typeof oldStr !== "string" || oldStr.length === 0 || typeof newStr !== "string") {
    throw new Error("[invalid_request] memory: action=replace needs old_str (non-empty) and new_str (empty deletes). Hint: copy old_str exactly from a read.");
  }
  const current = await currentNote();
  if (!current) throw new Error("[invalid_request] memory: there is no note to edit yet. Hint: use action=write or action=append to create it.");
  checkIfVersion(args.if_version, current);
  const first = current.content.indexOf(oldStr);
  if (first < 0) throw new Error("[invalid_request] memory: old_str was not found in the note. Hint: read it again and copy the text exactly (whitespace counts).");
  let count = 0;
  for (let at = first; at >= 0; at = current.content.indexOf(oldStr, at + oldStr.length)) count += 1;
  if (count > 1) throw new Error("[invalid_request] memory: old_str matches " + count + " places. Hint: widen it with surrounding text until it is unique.");
  const next = current.content.slice(0, first) + newStr + current.content.slice(first + oldStr.length);
  if (next.trim().length === 0) throw new Error("[invalid_request] memory: nothing would remain. Hint: use action=write to replace the whole note.");
  capCheck(next, FREE_SPACE_HINT);
  const out = await writeMemory(next, current.version);
  return { data: { ...out.data, removed_bytes: Buffer.byteLength(oldStr, "utf8"), added_bytes: Buffer.byteLength(newStr, "utf8") } };
}

/** Remove whole sections by heading (the heading line plus everything under it). */
async function dropFromMemory(args: Args): Promise<Outcome> {
  const raw = args.sections ?? args.section;
  const names = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  if (names.length === 0 || names.some((n) => typeof n !== "string")) {
    throw new Error("[invalid_request] memory: action=drop needs `sections` (heading texts or prefixes). Hint: run action=outline and copy headings.");
  }
  const current = await currentNote();
  if (!current) throw new Error("[invalid_request] memory: there is no note to trim yet. Hint: use action=write or action=append to create it.");
  checkIfVersion(args.if_version, current);
  const sections = parseSections(current.content);
  const picked = [...new Set((names as string[]).map((n) => pickSection(sections, n)))].sort((a, b) => a.start - b.start);
  // A section picked together with its own parent is already gone: keep only the outermost ranges.
  const ranges: Section[] = [];
  for (const s of picked) {
    const last = ranges[ranges.length - 1];
    if (!last || s.start >= last.end) ranges.push(s);
  }
  let next = "";
  let cursor = 0;
  const seams: number[] = [];
  for (const s of ranges) {
    next += current.content.slice(cursor, s.start);
    seams.push(next.length);
    cursor = s.end;
  }
  next += current.content.slice(cursor);
  // Close each seam: no stacked blank lines where a section used to be (later seams first, so earlier offsets stay valid).
  for (const at of seams.reverse()) {
    let from = at;
    while (from > 0 && next[from - 1] === "\n") from -= 1;
    let to = at;
    while (to < next.length && next[to] === "\n") to += 1;
    if (from === 0) next = next.slice(to);
    else if (to - from >= 3) next = next.slice(0, from) + "\n\n" + next.slice(to);
  }
  if (next.trim().length === 0) throw new Error("[invalid_request] memory: nothing would remain. Hint: use action=write to replace the whole note.");
  const out = await writeMemory(next, current.version);
  const freed = current.bytes - Buffer.byteLength(next, "utf8");
  return { data: { ...out.data, dropped: ranges.map((s) => ({ heading: s.heading, bytes: s.bytes })), freed_bytes: freed } };
}

export async function runMemory(args: Args): Promise<ToolResult> {
  const started = performance.now();
  const requestId = newRequestId();
  const elapsed = () => performance.now() - started;
  try {
    let outcome: { data: Record<string, unknown>; hint?: string };
    if (args.action === "read") outcome = await readMemory();
    else if (args.action === "write") outcome = await writeMemory(args.content, args.if_version);
    else if (args.action === "outline") outcome = await outlineMemory();
    else if (args.action === "append") outcome = await appendMemory(args);
    else if (args.action === "replace") outcome = await replaceInMemory(args);
    else if (args.action === "drop") outcome = await dropFromMemory(args);
    else {
      throw new Error(
        '[invalid_request] memory: action must be "read", "write", "outline", "append", "replace" or "drop". ' +
          "Hint: read at the start of a task, write (full overwrite) before you finish or run out of context; outline / drop trim stale sections in place.",
      );
    }
    const elapsedMs = elapsed();
    recordMetric("memory", elapsedMs, true);
    const response: RustResponse = {
      status: "completed",
      result: { kind: "memory", data: outcome.data },
      truncated: false,
      ...(outcome.hint ? { hint: outcome.hint } : {}),
    };
    return toolResult(
      buildEnvelope("memory", response, {
        requestId,
        elapsedMs,
        cached: false,
        ...(outcome.hint ? { hint: outcome.hint } : {}),
      }),
    );
  } catch (error) {
    const elapsedMs = elapsed();
    recordMetric("memory", elapsedMs, false);
    return toolResult(errorEnvelope("memory", error, { requestId, elapsedMs }), true);
  }
}
