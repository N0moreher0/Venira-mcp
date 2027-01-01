/**
 * Git secret-leak guard regression tests.
 *
 * Covers local git tools (commit, push, diff, show, log) and shell_run
 * arbitrary commands + shell-invoked git commit/push, using a temporary repo
 * and local bare remote.
 *
 * Run with: npm run test:git-secret-guard
 */
import "./clean-env.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempBase = process.platform === "win32" ? fs.realpathSync(os.tmpdir()) : os.tmpdir();
const tempDir = fs.mkdtempSync(path.join(tempBase, "venira-git-secret-"));
const dataDir = path.join(tempDir, "data");
process.env.VENIRA_DATA_DIR = dataDir;
process.env.VENIRA_SNAPSHOT_DIR = path.join(tempDir, "snapshots");
// Shell output tests run a harmless read inside a temp repo outside the workspace.
process.env.VENIRA_SHELL_MODE = "off";
const customSecret = "local-git-secret-value-123456";
const originalCustomSecret = process.env.VENIRA_LEAK_TEST_SECRET;
process.env.VENIRA_LEAK_TEST_SECRET = customSecret;

const { opGitCommit, opGitDiff, opGitLog, opGitPush } = (await import(pathToFileURL(path.join(repoRoot, "lib", "corehost-git.ts")).href)) as typeof import("../lib/corehost-git.js");
const { opGitShow } = (await import(pathToFileURL(path.join(repoRoot, "lib", "corehost-git-sync.ts")).href)) as typeof import("../lib/corehost-git-sync.js");
const { opShellRun, opShellStatus } = (await import(pathToFileURL(path.join(repoRoot, "lib", "corehost-shell.ts")).href)) as typeof import("../lib/corehost-shell.js");

const root = path.join(tempDir, "repo");
const remote = path.join(tempDir, "remote.git");
fs.mkdirSync(root, { recursive: true });
const at = (rel: string) => path.join(root, rel);
const write = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
  fs.writeFileSync(at(rel), text);
};
const git = (args: string[]): string => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
const remoteGit = (args: string[]): string => execFileSync("git", ["-C", remote, ...args], { encoding: "utf8" });
const data = (res: unknown) => (res as { result: { data: Record<string, any> } }).result.data;
const githubToken = ["ghp_", "A".repeat(36)].join("");
const gitlabToken = ["glpat-", "abcdefghijklmnopqrstuvwxyz"].join("");
const encodedCustomSecret = Buffer.from(customSecret, "utf8").toString("base64");

let checks = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  checks += 1;
  console.log(`ok - ${name}`);
}

function assertNoSecret(text: string, secrets: string[], label: string): void {
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, `${label} leaked a secret value`);
  }
}

function assertBlocked(error: unknown, secrets: string[]): boolean {
  return (
    error instanceof Error &&
    error.message.includes("[secret_detected]") &&
    secrets.every((secret) => !error.message.includes(secret))
  );
}

try {
  fs.mkdirSync(root, { recursive: true });
  execFileSync("git", ["init", "--bare", "-q", "-b", "main", remote]);
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "Tester"]);
  git(["config", "user.email", "tester@example.com"]);
  write("base.txt", "base\n");
  git(["add", "base.txt"]);
  git(["commit", "-qm", "base commit"]);
  git(["remote", "add", "origin", remote]);
  git(["push", "-q", "-u", "origin", "main"]);

  await check("git_commit blocks a staged provider token and creates no commit", async () => {
    write("staged-secret.txt", `token=${githubToken}\n`);
    git(["add", "staged-secret.txt"]);
    const before = git(["rev-parse", "HEAD"]).trim();
    await assert.rejects(
      () => opGitCommit({ message: "add config" }, root),
      (error) => assertBlocked(error, [githubToken]),
    );
    assert.equal(git(["rev-parse", "HEAD"]).trim(), before);
    git(["reset", "-q", "HEAD", "--", "staged-secret.txt"]);
    fs.rmSync(at("staged-secret.txt"));
  });

  await check("git_commit blocks a token in the commit message", async () => {
    const before = git(["rev-parse", "HEAD"]).trim();
    await assert.rejects(
      () => opGitCommit({ message: `leak ${gitlabToken}`, allow_empty: 1 }, root),
      (error) => assertBlocked(error, [gitlabToken]),
    );
    assert.equal(git(["rev-parse", "HEAD"]).trim(), before);
  });

  await check("git_commit blocks an explicit path secret before staging it", async () => {
    write("path-secret.txt", `secret=${githubToken}\n`);
    const before = git(["rev-parse", "HEAD"]).trim();
    await assert.rejects(
      () => opGitCommit({ message: "add path secret", paths: ["path-secret.txt"] }, root),
      (error) => assertBlocked(error, [githubToken]),
    );
    assert.equal(git(["rev-parse", "HEAD"]).trim(), before);
    assert.equal(git(["diff", "--cached", "--name-only"]).includes("path-secret.txt"), false);
    fs.rmSync(at("path-secret.txt"));
  });

  await check("git_commit blocks configured secret-store values in staged files", async () => {
    write("configured-secret.txt", `value=${customSecret}\n`);
    git(["add", "configured-secret.txt"]);
    const before = git(["rev-parse", "HEAD"]).trim();
    await assert.rejects(
      () => opGitCommit({ message: "add configured value" }, root),
      (error) => assertBlocked(error, [customSecret]),
    );
    assert.equal(git(["rev-parse", "HEAD"]).trim(), before);
    git(["reset", "-q", "HEAD", "--", "configured-secret.txt"]);
    fs.rmSync(at("configured-secret.txt"));
  });

  await check("git_diff patch output redacts provider and configured secrets", async () => {
    fs.appendFileSync(at("base.txt"), `token=${githubToken}\nconfigured=${customSecret}\nencoded=${encodedCustomSecret}\n`);
    const d = data(await opGitDiff({ include_patch: 1 }, root));
    const rendered = JSON.stringify(d);
    assertNoSecret(rendered, [githubToken, customSecret, encodedCustomSecret], "git_diff");
    assert.ok(String(d.patch).includes("[REDACTED]"));
    git(["checkout", "--", "base.txt"]);
  });

  await check("git_show and git_log redact secrets in commit messages and patches", async () => {
    write("history-secret.txt", `token=${githubToken}\n`);
    git(["add", "history-secret.txt"]);
    git(["commit", "-m", `history ${gitlabToken}`]);
    const shown = data(await opGitShow({ include_patch: 1 }, root));
    assertNoSecret(JSON.stringify(shown), [githubToken, gitlabToken], "git_show");
    assert.ok(String(shown.message).includes("[REDACTED]"));
    assert.ok(String(shown.patch).includes("[REDACTED]"));
    const log = data(await opGitLog({ limit: 5 }, root));
    assertNoSecret(JSON.stringify(log), [githubToken, gitlabToken], "git_log");
  });

  await check("git_push blocks an outgoing commit containing a secret", async () => {
    const remoteBefore = remoteGit(["rev-parse", "refs/heads/main"]).trim();
    await assert.rejects(
      () => opGitPush({}, root),
      (error) => assertBlocked(error, [githubToken, gitlabToken]),
    );
    await assert.rejects(
      () => opGitPush({ dry_run: 1 }, root),
      (error) => assertBlocked(error, [githubToken, gitlabToken]),
    );
    assert.equal(remoteGit(["rev-parse", "refs/heads/main"]).trim(), remoteBefore);
  });

  await check("shell_run blocks a literal token in the command before execution", async () => {
    try { fs.rmSync(at("shell-marker.txt")); } catch { /* absent */ }
    await assert.rejects(
      () => opShellRun({ command: `echo ${githubToken} > shell-marker.txt`, timeout_s: 5 }, root, "secret-session"),
      (error) => assertBlocked(error, [githubToken]),
    );
    assert.equal(fs.existsSync(at("shell-marker.txt")), false);
  });

  await check("shell git commit blocks staged and unstaged secret content", async () => {
    const before = git(["rev-parse", "HEAD"]).trim();
    write("shell-staged.txt", `token=${githubToken}\n`);
    git(["add", "shell-staged.txt"]);
    await assert.rejects(
      () => opShellRun({ command: 'git commit -m "shell staged"', timeout_s: 10 }, root, "secret-session"),
      (error) => assertBlocked(error, [githubToken]),
    );
    assert.equal(git(["rev-parse", "HEAD"]).trim(), before);
    git(["reset", "-q", "HEAD", "--", "shell-staged.txt"]);
    fs.rmSync(at("shell-staged.txt"));

    fs.appendFileSync(at("base.txt"), `token=${githubToken}\n`);
    await assert.rejects(
      () => opShellRun({ command: 'git commit -am "shell all"', timeout_s: 10 }, root, "secret-session"),
      (error) => assertBlocked(error, [githubToken]),
    );
    assert.equal(git(["rev-parse", "HEAD"]).trim(), before);
    git(["checkout", "--", "base.txt"]);
  });

  await check("shell git add followed by commit blocks a newly added secret", async () => {
    const before = git(["rev-parse", "HEAD"]).trim();
    write("shell-inline.txt", `token=${githubToken}\n`);
    await assert.rejects(
      () => opShellRun({ command: 'git add shell-inline.txt && git commit -m "inline add"', timeout_s: 10 }, root, "secret-session"),
      (error) => assertBlocked(error, [githubToken]),
    );
    assert.equal(git(["rev-parse", "HEAD"]).trim(), before);
    git(["reset", "-q", "HEAD", "--", "shell-inline.txt"]);
    fs.rmSync(at("shell-inline.txt"));
  });

  await check("shell nested interpreter git commit is also guarded", async () => {
    const before = git(["rev-parse", "HEAD"]).trim();
    write("nested-secret.txt", `token=${githubToken}\n`);
    git(["add", "nested-secret.txt"]);
    await assert.rejects(
      () => opShellRun({ command: 'bash -c "git commit -m nested"', timeout_s: 10 }, root, "secret-session"),
      (error) => assertBlocked(error, [githubToken]),
    );
    assert.equal(git(["rev-parse", "HEAD"]).trim(), before);
    git(["reset", "-q", "HEAD", "--", "nested-secret.txt"]);
    fs.rmSync(at("nested-secret.txt"));
  });

  await check("shell git push blocks outgoing secret commits", async () => {
    const remoteBefore = remoteGit(["rev-parse", "refs/heads/main"]).trim();
    await assert.rejects(
      () => opShellRun({ command: "git push origin main", timeout_s: 10 }, root, "secret-session"),
      (error) => assertBlocked(error, [githubToken, gitlabToken]),
    );
    assert.equal(remoteGit(["rev-parse", "refs/heads/main"]).trim(), remoteBefore);
  });

  await check("shell output redacts provider, configured and base64 secrets", async () => {
    write("leak.txt", `provider=${githubToken}\nconfigured=${customSecret}\nencoded=${encodedCustomSecret}\n`);
    const command = process.platform === "win32" ? "type leak.txt" : "cat leak.txt";
    const res = await opShellRun({ command, timeout_s: 10 }, root, "secret-session");
    const d = data(res);
    const out = String(d.stdout ?? d.stdout_tail ?? "");
    assert.ok(out.includes("[REDACTED]"), `expected redacted output, got: ${out}`);
    assertNoSecret(JSON.stringify(d), [githubToken, customSecret, encodedCustomSecret], "shell_run");
    const again = await opShellRun({ command, timeout_s: 10 }, root, "secret-session");
    assertNoSecret(JSON.stringify(data(again)), [githubToken, customSecret, encodedCustomSecret], "shell_run cache");
  });

  await check("background shell output and status redact secrets", async () => {
    const command = process.platform === "win32" ? "type leak.txt" : "cat leak.txt";
    const res = await opShellRun({ command, timeout_s: 10, background: true }, root, "secret-session");
    const d = data(res);
    assertNoSecret(JSON.stringify(d), [githubToken, customSecret, encodedCustomSecret], "shell_run background");
    if (d.run_id) {
      const status = data(await opShellStatus({ run_id: d.run_id, wait_seconds: 2 }));
      assertNoSecret(JSON.stringify(status), [githubToken, customSecret, encodedCustomSecret], "shell_status");
    }
  });

  console.log(`Git secret guard tests passed (${checks} checks).`);
} finally {
  if (originalCustomSecret === undefined) delete process.env.VENIRA_LEAK_TEST_SECRET;
  else process.env.VENIRA_LEAK_TEST_SECRET = originalCustomSecret;
  fs.rmSync(tempDir, { recursive: true, force: true });
}
