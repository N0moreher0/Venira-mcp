/**
 * corehost git ops that complete the local set: git_fetch, git_pull (fast-forward
 * only), git_show and git_restore. Same rules as git_push: configured remote NAMES
 * only, no history rewrite, credentials redacted, protected files never printed.
 */
import { statSync } from "node:fs";
import path from "node:path";
import { sanitizeReason } from "./snapshots.js";
import type { RustResponse } from "./corehost-common.js";
import { isProtectedPath } from "./workspace.js";
import { assertGitRef, assertWorkspaceRelativePaths, runGit } from "./git-local.js";
import { redactUrls, resolveWorkspaceRepo } from "./corehost-git.js";
import { redactSecretText, redactSecretsDeep } from "./secret-guard.js";

type Args = Record<string, unknown>;

const NETWORK_TIMEOUT_MS = 120_000;
const flag = (v: unknown): boolean => v === true || v === 1 || v === "1" || v === "true";
const sshEnv = () => (process.env.GIT_SSH_COMMAND ? {} : { env: { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" } });

const done = (kind: string, data: Record<string, unknown>): RustResponse => ({ status: "completed", result: { kind, data } });

async function redactGitDetail(text: string): Promise<string> {
  try {
    return (await redactSecretText(redactUrls(text))).text;
  } catch {
    return "[REDACTED]";
  }
}

async function run(args: string[], root: string, what: string): Promise<string> {
  const result = await runGit(args, root, { maxBuffer: 16 * 1024 * 1024, timeoutMs: NETWORK_TIMEOUT_MS, ...sshEnv() });
  if (result.exitCode !== 0) {
    const rawDetail = redactUrls(result.stderr.toString("utf8")).trim().split(/\r?\n/).slice(-3).join(" | ");
    const detail = await redactGitDetail(rawDetail);
    const code = result.exitCode === 124 ? "timeout" : /not possible to fast-forward|diverg|would be overwritten/i.test(detail) ? "conflict" : "invalid_request";
    throw new Error(`[${code}] git ${what} failed. ${detail || "git exited with " + result.exitCode}. Hint: run git action=status.`);
  }
  return result.stdout.toString("utf8");
}

async function remoteName(args: Args, root: string, branch: string): Promise<string> {
  const remotes = (await run(["remote"], root, "remote")).split(/\r?\n/).filter(Boolean);
  const asked = typeof args.remote === "string" ? args.remote.trim() : "";
  if (asked) {
    if (!remotes.includes(asked)) throw new Error(`[invalid_request] remote must be a configured remote name (${remotes.join(", ") || "none"}). Hint: pass remote: "origin".`);
    return asked;
  }
  const own = branch ? (await runGit(["config", "--get", `branch.${branch}.remote`], root)).stdout.toString("utf8").trim() : "";
  const picked = remotes.includes(own) ? own : remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : "";
  if (!picked) throw new Error("[invalid_request] No remote to use. Hint: add one with git remote add, or pass remote.");
  return picked;
}

const currentBranch = async (root: string): Promise<string> =>
  (await runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], root)).stdout.toString("utf8").trim();

export async function opGitFetch(args: Args, root: string): Promise<RustResponse> {
  await resolveWorkspaceRepo(root);
  const branch = await currentBranch(root);
  const remote = await remoteName(args, root, branch);
  await run(["fetch", "--no-recurse-submodules", remote], root, "fetch");
  const counts = await runGit(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], root);
  const [ahead, behind] = counts.exitCode === 0 ? counts.stdout.toString("utf8").trim().split(/\s+/).map(Number) : [null, null];
  return done("git_fetch", await redactSecretsDeep({ remote, branch, ahead, behind }));
}

export async function opGitPull(args: Args, root: string): Promise<RustResponse> {
  await resolveWorkspaceRepo(root);
  const branch = await currentBranch(root);
  if (!branch) throw new Error("[invalid_request] HEAD is detached. Hint: switch to a branch first.");
  const remote = await remoteName(args, root, branch);
  const head = async () => (await run(["rev-parse", "HEAD"], root, "rev-parse")).trim();
  const before = await head();
  await run(["pull", "--ff-only", "--no-rebase", "--no-recurse-submodules", remote, branch], root, "pull");
  const after = await head();
  return done("git_pull", await redactSecretsDeep({ remote, branch, before, after, updated: before !== after, reason: sanitizeReason(args.reason) }));
}

export async function opGitShow(args: Args, root: string): Promise<RustResponse> {
  await resolveWorkspaceRepo(root);
  const ref = typeof args.ref === "string" && args.ref.trim() ? assertGitRef(args.ref, "ref") : "HEAD";
  const meta = (await run(["show", "--no-patch", "--format=%H%x00%an%x00%aI%x00%B", `${ref}^{commit}`], root, "show")).split("\0");
  const names = (await run(["show", "--format=", "--name-status", "--no-renames", "-z", `${ref}^{commit}`], root, "show")).split("\0").filter(Boolean);
  const files: { status: string; path: string }[] = [];
  for (let i = 0; i + 1 < names.length; i += 2) files.push({ status: names[i]!.trim(), path: names[i + 1]! });
  const data: Record<string, unknown> = { sha: meta[0], author: meta[1], authored_at: meta[2], message: (meta[3] ?? "").trim(), files };
  if (flag(args.include_patch)) {
    const visible = files.map((f) => f.path).filter((p) => !isProtectedPath(path.resolve(root, p)));
    const max = Math.max(1024, Math.min(1_048_576, Number(args.max_bytes) || 65_536));
    const patch = visible.length ? await run(["--literal-pathspecs", "show", "--format=", "--no-renames", "--no-ext-diff", "--no-textconv", `${ref}^{commit}`, "--", ...visible], root, "show") : "";
    data.patch = patch.slice(0, max);
    data.truncated = patch.length > max;
  }
  return done("git_show", await redactSecretsDeep(data));
}

export async function opGitRestore(args: Args, root: string): Promise<RustResponse> {
  await resolveWorkspaceRepo(root);
  const raw = Array.isArray(args.paths) ? (args.paths as string[]) : [];
  const paths = assertWorkspaceRelativePaths(raw);
  if (paths.length === 0) throw new Error("[invalid_request] restore needs paths. Hint: pass the files to restore.");
  for (const rel of paths) {
    const abs = path.resolve(root, rel);
    let isDirectory = false;
    try { isDirectory = statSync(abs).isDirectory(); } catch { /* deleted file */ }
    if (isDirectory) throw new Error(`[invalid_request] restore takes files, not directories: ${rel}. Hint: list each file.`);
    if (isProtectedPath(abs)) throw new Error(`[sensitive_result] Path is protected by policy: ${rel}. Hint: leave it to the user.`);
  }
  const staged = flag(args.staged);
  await run(["--literal-pathspecs", "restore", ...(staged ? ["--staged"] : []), "--", ...paths], root, "restore");
  return done("git_restore", await redactSecretsDeep({ staged, paths, reason: sanitizeReason(args.reason) }));
}
