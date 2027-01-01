/**
 * Local git secret guard.
 *
 * Scans what a local git operation is about to commit or push (staged files,
 * commit messages, tracked changes, outgoing commits) and blocks with
 * [secret_detected] before anything leaves the machine. Shell-invoked git
 * commit/push commands go through the same checks, including nested sh -c
 * wrappers. Output redaction for git/shell results lives in secret-guard.ts.
 */
import { promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import { runGit } from "./git-local.js";
import { assertNoSecretsInText, configuredSecretValues } from "./secret-guard.js";
import { parseShellCommand, type ParsedCommand } from "./shell-parser.js";

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_SCAN_FILES = 2_000;
const GIT_OUTPUT_MAX = 32 * 1024 * 1024;

type ScanEntry = { field: string; text: string };

export type ShellGitAddTarget = {
  paths: string[];
  all: boolean;
  updateOnly: boolean;
};

export type GitCommitGuardOptions = {
  messages?: Array<{ field: string; text: string }>;
  includeTrackedChanges?: boolean;
  commitPaths?: string[];
  addTargets?: ShellGitAddTarget[];
  staged?: boolean;
};

export type GitPushGuardOptions = {
  refs?: string[];
  all?: boolean;
  tags?: boolean;
};

const toPosix = (value: string): string => value.replace(/\\/g, "/");

/** Resolve Windows 8.3/symlink aliases so paths compare equal to `git rev-parse` output. */
function canonicalPath(value: string): string {
  const resolved = path.resolve(value);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function isBinary(buffer: Buffer): boolean {
  return buffer.includes(0);
}

function isLimitError(error: unknown): boolean {
  return error instanceof Error && (error.message.startsWith("[secret_scan_limit]") || error.message.startsWith("[secret_detected]") || error.message.startsWith("[secret_scan_failed]"));
}

async function readTextFile(abs: string, label: string): Promise<string | null> {
  try {
    const st = await fs.stat(abs);
    if (!st.isFile()) return null;
    if (st.size > MAX_FILE_BYTES) {
      throw new Error(`[secret_scan_limit] Cannot scan ${label}: file exceeds the ${MAX_FILE_BYTES}-byte secret-scan limit.`);
    }
    const buffer = await fs.readFile(abs);
    if (isBinary(buffer)) return null;
    return buffer.toString("utf8");
  } catch (error) {
    if (isLimitError(error)) throw error;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw new Error(`[secret_scan_failed] Cannot read ${label} for secret scanning; it was not committed. Hint: fix the file permissions or remove the file from the change.`);
  }
}

async function readWorkspaceText(root: string, rel: string): Promise<string | null> {
  const normalized = rel.replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("-")) return null;
  const abs = path.isAbsolute(normalized) ? path.resolve(normalized) : path.resolve(root, normalized);
  const relative = path.relative(root, abs);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return readTextFile(abs, normalized);
}

function dedupeEntries(entries: ScanEntry[]): ScanEntry[] {
  const seen = new Set<string>();
  const out: ScanEntry[] = [];
  for (const entry of entries) {
    if (!entry.text) continue;
    const key = `${entry.field}\u0000${entry.text.length}\u0000${entry.text.slice(0, 200)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

export async function assertNoSecretsInEntries(entries: ScanEntry[], operation: string): Promise<void> {
  const values = configuredSecretValues();
  for (const entry of dedupeEntries(entries)) {
    await assertNoSecretsInText(entry.text, { operation, field: entry.field, values });
  }
}

async function stagedEntries(root: string): Promise<ScanEntry[]> {
  const res = await runGit(["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"], root, { maxBuffer: GIT_OUTPUT_MAX });
  if (res.exitCode !== 0) return [];
  const paths = res.stdout.toString("utf8").split("\0").filter(Boolean);
  if (paths.length > MAX_SCAN_FILES) {
    throw new Error(`[secret_scan_limit] Too many staged files to scan safely (${paths.length} > ${MAX_SCAN_FILES}).`);
  }
  const entries: ScanEntry[] = [];
  for (const rel of paths) {
    const blob = await runGit(["show", `:${rel}`], root, { maxBuffer: MAX_FILE_BYTES + 1024 * 1024 });
    if (blob.exitCode !== 0) continue;
    if (blob.stdout.length > MAX_FILE_BYTES) {
      throw new Error(`[secret_scan_limit] Cannot scan staged file "${rel}": file exceeds the ${MAX_FILE_BYTES}-byte secret-scan limit.`);
    }
    if (isBinary(blob.stdout)) continue;
    entries.push({ field: `staged file "${rel}"`, text: blob.stdout.toString("utf8") });
  }
  return entries;
}

type StatusEntry = { code: string; path: string };

async function statusEntries(root: string, paths: string[] = []): Promise<StatusEntry[]> {
  const args = ["status", "--porcelain=v1", "-z", "--untracked-files=all", ...(paths.length > 0 ? ["--", ...paths] : [])];
  const res = await runGit(args, root, { maxBuffer: GIT_OUTPUT_MAX });
  if (res.exitCode !== 0) return [];
  const tokens = res.stdout.toString("utf8").split("\0");
  const entries: StatusEntry[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const code = token.slice(0, 2);
    const filePath = token.slice(3);
    entries.push({ code, path: filePath });
    if (code.includes("R") || code.includes("C")) i += 1;
  }
  return entries;
}

async function entriesFromStatus(root: string, statuses: StatusEntry[], label: string, excludeUntracked = false): Promise<ScanEntry[]> {
  const selected = statuses.filter((entry) => !(excludeUntracked && entry.code === "??")).slice(0, MAX_SCAN_FILES);
  if (statuses.length > MAX_SCAN_FILES) {
    throw new Error(`[secret_scan_limit] Too many changed files to scan safely (${statuses.length} > ${MAX_SCAN_FILES}).`);
  }
  const entries: ScanEntry[] = [];
  for (const entry of selected) {
    const text = await readWorkspaceText(root, entry.path);
    if (text !== null) entries.push({ field: `${label} "${entry.path}"`, text });
  }
  return entries;
}

async function addTargetEntries(root: string, target: ShellGitAddTarget): Promise<ScanEntry[]> {
  if (target.all) {
    const statuses = await statusEntries(root);
    return entriesFromStatus(root, statuses, "file to be added", target.updateOnly);
  }
  if (target.paths.length > 0) {
    const statuses = await statusEntries(root, target.paths);
    return entriesFromStatus(root, statuses, "file to be added", target.updateOnly);
  }
  if (target.updateOnly) {
    const statuses = await statusEntries(root);
    return entriesFromStatus(root, statuses, "tracked change to be added", true);
  }
  return [];
}

/** Scan staged content and commit messages before a git commit is created. */
export async function assertGitCommitSafe(root: string, operation: string, options: GitCommitGuardOptions = {}): Promise<void> {
  for (const message of options.messages ?? []) {
    if (!message.text) continue;
    await assertNoSecretsInText(message.text, { operation, field: message.field });
  }
  const entries: ScanEntry[] = [];
  if (options.staged !== false) entries.push(...(await stagedEntries(root)));
  if (options.includeTrackedChanges) {
    const statuses = await statusEntries(root);
    entries.push(...(await entriesFromStatus(root, statuses, "tracked change to be committed", true)));
  }
  if (options.commitPaths && options.commitPaths.length > 0) {
    const statuses = await statusEntries(root, options.commitPaths);
    entries.push(...(await entriesFromStatus(root, statuses, "path to be committed")));
  }
  for (const target of options.addTargets ?? []) {
    entries.push(...(await addTargetEntries(root, target)));
  }
  await assertNoSecretsInEntries(entries, operation);
}

async function remoteTrackingRefs(root: string): Promise<string[]> {
  const res = await runGit(["for-each-ref", "--format=%(refname)", "refs/remotes"], root, { maxBuffer: 4 * 1024 * 1024 });
  if (res.exitCode !== 0) return [];
  return res.stdout.toString("utf8").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

async function allLocalBranches(root: string): Promise<string[]> {
  const res = await runGit(["for-each-ref", "--format=%(refname)", "refs/heads"], root, { maxBuffer: 4 * 1024 * 1024 });
  if (res.exitCode !== 0) return [];
  return res.stdout.toString("utf8").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/** Scan commits reachable from the push targets but not from any remote-tracking ref. */
export async function assertGitPushSafe(root: string, operation: string, options: GitPushGuardOptions = {}): Promise<void> {
  const refs = [...new Set((options.refs ?? []).filter(Boolean))];
  if (options.all) refs.push(...(await allLocalBranches(root)));
  if (refs.length === 0 && !options.tags) refs.push("HEAD");
  const revArgs = ["rev-list", ...(options.tags ? ["--tags"] : []), ...refs];
  const remotes = await remoteTrackingRefs(root);
  if (remotes.length > 0) revArgs.push("--not", ...remotes);
  const res = await runGit(revArgs, root, { maxBuffer: GIT_OUTPUT_MAX });
  if (res.exitCode !== 0) return;
  const commits = res.stdout.toString("utf8").split(/\s+/).filter(Boolean);
  for (const sha of commits) {
    const short = sha.slice(0, 12);
    const message = await runGit(["log", "-1", "--format=%B", sha], root, { maxBuffer: 1024 * 1024 });
    if (message.exitCode === 0) {
      const text = message.stdout.toString("utf8");
      if (text.trim()) await assertNoSecretsInText(text, { operation, field: `outgoing commit ${short} message` });
    }
    const diff = await runGit(["show", "--format=", "--root", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--unified=0", sha], root, { maxBuffer: GIT_OUTPUT_MAX });
    if (diff.exitCode !== 0) continue;
    const added = diff.stdout
      .toString("utf8")
      .split(/\r?\n/)
      .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
      .map((line) => line.slice(1))
      .join("\n");
    if (added.trim()) await assertNoSecretsInText(added, { operation, field: `outgoing commit ${short} diff` });
  }
}

// ---------------------------------------------------------------------------
// Shell git-command preflight
// ---------------------------------------------------------------------------

const GIT_OPTIONS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix"]);
const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);

type GitInvocation = { argv: string[]; cwd: string };

function shellBaseName(command: string): string {
  const base = command.replace(/^["']|["']$/g, "").split(/[\\/]/).pop() ?? command;
  return base.toLowerCase().replace(/\.(exe|cmd|bat|com)$/i, "");
}

const WRAPPER_OPTIONS_WITH_VALUE: Record<string, Set<string>> = {
  env: new Set(["-u", "--unset", "-C", "--chdir", "--split-string"]),
  sudo: new Set(["-u", "-g", "-h", "-p", "-C", "-T", "-R", "-t", "-U"]),
  doas: new Set(["-u", "-C"]),
  timeout: new Set(["-k", "-s", "--kill-after", "--signal"]),
};

function unwrapCommand(argv: string[]): string[] {
  let out = argv.slice();
  for (let depth = 0; depth < 4 && out.length > 0; depth += 1) {
    const command = shellBaseName(out[0] ?? "");
    if (command === "call") {
      out = out.slice(1);
      continue;
    }
    if (command === "env") {
      let i = 1;
      while (i < out.length) {
        const arg = out[i] ?? "";
        if (arg === "--") {
          i += 1;
          break;
        }
        if (WRAPPER_OPTIONS_WITH_VALUE.env.has(arg)) {
          i += 2;
          continue;
        }
        if (arg.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
          i += 1;
          continue;
        }
        break;
      }
      out = out.slice(i);
      continue;
    }
    if (command === "command" || command === "exec" || command === "nohup" || command === "time" || command === "sudo" || command === "doas" || command === "timeout") {
      const withValue = WRAPPER_OPTIONS_WITH_VALUE[command];
      let i = 1;
      let sawDoubleDash = false;
      while (i < out.length) {
        const arg = out[i] ?? "";
        if (arg === "--") {
          i += 1;
          sawDoubleDash = true;
          break;
        }
        if (arg.startsWith("-")) {
          i += withValue?.has(arg) ? 2 : 1;
          continue;
        }
        break;
      }
      if (command === "timeout" && !sawDoubleDash && i < out.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(out[i] ?? "")) i += 1;
      out = out.slice(i);
      continue;
    }
    break;
  }
  return out;
}

function extractNestedScript(command: string, argv: string[]): { script: string; shell: string } | null {
  if (SHELL_INTERPRETERS.has(command)) {
    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i] ?? "";
      if (arg === "--command" && argv[i + 1]) return { script: argv.slice(i + 1).join(" "), shell: command };
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg) && argv[i + 1]) return { script: argv[i + 1] ?? "", shell: command };
    }
    return null;
  }
  if (command === "powershell" || command === "pwsh" || command === "pwsh-preview") {
    for (let i = 1; i < argv.length; i += 1) {
      const lower = (argv[i] ?? "").toLowerCase();
      if ((lower === "-command" || lower === "-c" || lower === "/c") && argv[i + 1]) {
        return { script: argv.slice(i + 1).join(" "), shell: "powershell" };
      }
    }
  }
  if (command === "cmd") {
    const flag = (argv[1] ?? "").toLowerCase();
    if ((flag === "/c" || flag === "/k") && argv.length > 2) return { script: argv.slice(2).join(" "), shell: "cmd" };
  }
  return null;
}

function walkShellGitInvocations(parsed: ParsedCommand, startCwd: string, out: GitInvocation[], depth: number): void {
  let currentCwd = startCwd;
  for (const segment of parsed.segments) {
    const effectiveArgv = unwrapCommand(segment.argv);
    const command = shellBaseName(effectiveArgv[0] ?? segment.command);
    if (command === "cd" || command === "chdir" || command === "sl" || command === "set-location") {
      const target = effectiveArgv[1];
      if (target && !target.startsWith("-")) currentCwd = path.resolve(currentCwd, target);
      continue;
    }
    if (command === "git") {
      out.push({ argv: effectiveArgv, cwd: currentCwd });
      continue;
    }
    if (depth < 3) {
      const nested = extractNestedScript(command, effectiveArgv);
      if (nested) {
        try {
          const inner = parseShellCommand(nested.script, { shell: nested.shell });
          walkShellGitInvocations(inner, currentCwd, out, depth + 1);
        } catch {
          /* an unparseable nested shell string is still scanned as literal command text */
        }
      }
    }
  }
}

function parseGitInvocation(argv: string[], baseCwd: string): { subcommand: string; args: string[]; cwd: string } | null {
  let cwd = baseCwd;
  let index = -1;
  let subcommand = "";
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "-C") {
      const next = argv[i + 1];
      if (next) cwd = path.resolve(cwd, next);
      i += 1;
      continue;
    }
    if (arg.startsWith("-C") && arg.length > 2) {
      cwd = path.resolve(cwd, arg.slice(2));
      continue;
    }
    if (GIT_OPTIONS_WITH_VALUE.has(arg)) {
      i += 1;
      continue;
    }
    if (
      arg.startsWith("--git-dir=") ||
      arg.startsWith("--work-tree=") ||
      arg.startsWith("--namespace=") ||
      arg.startsWith("--config-env=") ||
      arg.startsWith("--super-prefix=") ||
      arg.startsWith("--exec-path=")
    ) {
      continue;
    }
    if (arg.startsWith("-")) continue;
    subcommand = arg.toLowerCase();
    index = i;
    break;
  }
  if (!subcommand || index < 0) return null;
  return { subcommand, args: argv.slice(index + 1), cwd };
}

function toRepoRelative(cwd: string, repoRoot: string, input: string): string {
  if (!input || input === "." || input === "./") {
    const rel = path.relative(repoRoot, cwd).replace(/\\/g, "/");
    return rel || ".";
  }
  const abs = path.isAbsolute(input) ? path.resolve(input) : path.resolve(cwd, input);
  const rel = path.relative(repoRoot, abs).replace(/\\/g, "/");
  return rel || ".";
}

function parseGitAddArgs(args: string[], invCwd: string, repoRoot: string): ShellGitAddTarget {
  let all = false;
  let updateOnly = false;
  let afterDash = false;
  const paths: string[] = [];
  for (const arg of args) {
    if (afterDash) {
      paths.push(toRepoRelative(invCwd, repoRoot, arg));
      continue;
    }
    if (arg === "--") {
      afterDash = true;
      continue;
    }
    if (arg === "-A" || arg === "--all" || arg === "--no-ignore-removal") {
      all = true;
      continue;
    }
    if (arg === "-u" || arg === "--update") {
      updateOnly = true;
      continue;
    }
    if (arg.startsWith("--")) continue;
    if (arg.startsWith("-") && arg.length > 1) {
      if (/^-[^-]*A/.test(arg)) all = true;
      if (/^-[^-]*u/.test(arg)) updateOnly = true;
      continue;
    }
    paths.push(toRepoRelative(invCwd, repoRoot, arg));
  }
  return { paths, all, updateOnly };
}

function parseGitCommitArgs(args: string[], invCwd: string, repoRoot: string): { messages: string[]; messageFiles: string[]; all: boolean; paths: string[] } {
  const messages: string[] = [];
  const messageFiles: string[] = [];
  const paths: string[] = [];
  let all = false;
  let afterDash = false;
  const valueOptions = new Set(["--author", "-C", "-c", "--reuse-message", "--reedit-message", "--fixup", "--squash", "--date", "--template", "--cleanup", "--trailer"]);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (afterDash) {
      paths.push(toRepoRelative(invCwd, repoRoot, arg));
      continue;
    }
    if (arg === "--") {
      afterDash = true;
      continue;
    }
    if (arg === "--all") {
      all = true;
      continue;
    }
    if (arg === "--message" || arg === "-m") {
      const value = args[i + 1];
      if (value !== undefined) messages.push(value);
      i += 1;
      continue;
    }
    if (arg.startsWith("--message=")) {
      messages.push(arg.slice("--message=".length));
      continue;
    }
    if (arg.startsWith("-m") && arg.length > 2) {
      messages.push(arg.slice(2));
      continue;
    }
    if (arg === "--file" || arg === "-F") {
      const value = args[i + 1];
      if (value !== undefined) messageFiles.push(value);
      i += 1;
      continue;
    }
    if (arg.startsWith("--file=")) {
      messageFiles.push(arg.slice("--file=".length));
      continue;
    }
    if (arg.startsWith("-F") && arg.length > 2) {
      messageFiles.push(arg.slice(2));
      continue;
    }
    if (valueOptions.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) continue;
    if (arg.startsWith("-") && arg.length > 1) {
      const chars = arg.slice(1).split("");
      for (let j = 0; j < chars.length; j += 1) {
        const ch = chars[j];
        if (ch === "a") all = true;
        else if (ch === "m") {
          const rest = chars.slice(j + 1).join("");
          if (rest) messages.push(rest);
          else {
            const value = args[i + 1];
            if (value !== undefined) messages.push(value);
            i += 1;
          }
          break;
        } else if (ch === "F") {
          const rest = chars.slice(j + 1).join("");
          if (rest) messageFiles.push(rest);
          else {
            const value = args[i + 1];
            if (value !== undefined) messageFiles.push(value);
            i += 1;
          }
          break;
        }
      }
      continue;
    }
    paths.push(toRepoRelative(invCwd, repoRoot, arg));
  }
  return { messages, messageFiles, all, paths };
}

function parseGitPushArgs(args: string[]): { refs: string[]; all: boolean; tags: boolean; remove: boolean } {
  const refs: string[] = [];
  let all = false;
  let tags = false;
  let remove = false;
  let remoteSeen = false;
  const valueOptions = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--all") {
      all = true;
      continue;
    }
    if (arg === "--mirror") {
      all = true;
      tags = true;
      continue;
    }
    if (arg === "--tags") {
      tags = true;
      continue;
    }
    if (arg === "--delete" || arg === "-d") {
      remove = true;
      continue;
    }
    if (valueOptions.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("--push-option=") || arg.startsWith("--repo=") || arg.startsWith("--receive-pack=") || arg.startsWith("--exec=")) continue;
    if (arg.startsWith("-o") && arg.length > 2 && !arg.startsWith("--")) continue;
    if (arg.startsWith("-")) continue;
    if (!remoteSeen) {
      remoteSeen = true;
      continue;
    }
    const cleaned = arg.replace(/^\+/, "");
    if (cleaned.startsWith(":")) continue;
    const src = cleaned.includes(":") ? cleaned.split(":")[0] ?? "" : cleaned;
    if (src) refs.push(src);
  }
  return { refs, all, tags, remove };
}

/**
 * Preflight a shell command: block literal secrets in the command text, then
 * apply the commit/push content scans for every git invocation in the chain.
 */
export async function preflightShellCommandSecrets(options: {
  command: string;
  parsed: ParsedCommand;
  cwd: string;
  root: string;
  shell?: string;
}): Promise<void> {
  await assertNoSecretsInText(options.command, { operation: "shell_run", field: "command" });

  const invocations: GitInvocation[] = [];
  walkShellGitInvocations(options.parsed, options.cwd, invocations, 0);
  if (invocations.length === 0) return;

  const pendingAdds = new Map<string, ShellGitAddTarget[]>();
  for (const invocation of invocations) {
    const parsedGit = parseGitInvocation(invocation.argv, invocation.cwd);
    if (!parsedGit) continue;
    if (parsedGit.subcommand !== "commit" && parsedGit.subcommand !== "push" && parsedGit.subcommand !== "add") continue;
    const invocationCwd = canonicalPath(parsedGit.cwd);
    const top = await runGit(["rev-parse", "--show-toplevel"], invocationCwd, { maxBuffer: 64 * 1024 });
    if (top.exitCode !== 0) continue;
    const repoRoot = canonicalPath(top.stdout.toString("utf8").trim());
    if (!repoRoot) continue;

    if (parsedGit.subcommand === "add") {
      const target = parseGitAddArgs(parsedGit.args, invocationCwd, repoRoot);
      const list = pendingAdds.get(repoRoot) ?? [];
      list.push(target);
      pendingAdds.set(repoRoot, list);
      continue;
    }

    if (parsedGit.subcommand === "commit") {
      const commit = parseGitCommitArgs(parsedGit.args, invocationCwd, repoRoot);
      const messageEntries: Array<{ field: string; text: string }> = commit.messages.map((text, index) => ({
        field: index === 0 ? "commit message" : `commit message ${index + 1}`,
        text,
      }));
      for (const file of commit.messageFiles) {
        const abs = path.isAbsolute(file) ? path.resolve(file) : path.resolve(invocationCwd, file);
        const text = await readTextFile(abs, file);
        if (text !== null) messageEntries.push({ field: `commit message file "${file}"`, text });
      }
      await assertGitCommitSafe(repoRoot, "shell_run", {
        messages: messageEntries,
        includeTrackedChanges: commit.all,
        commitPaths: commit.paths,
        addTargets: pendingAdds.get(repoRoot) ?? [],
      });
      pendingAdds.set(repoRoot, []);
      continue;
    }

    const push = parseGitPushArgs(parsedGit.args);
    if (push.remove) continue;
    await assertGitPushSafe(repoRoot, "shell_run", { refs: push.refs, all: push.all, tags: push.tags });
  }
}
