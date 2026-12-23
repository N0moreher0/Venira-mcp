/**
 * Deterministic error diagnosis for `explain_error`.
 *
 * Why rules instead of a model?
 * ----------------------------
 * The MCP server must stay predictable, offline-capable and fast: the agent
 * already has the model. What it lacks is a *stable* map from "this familiar
 * failure" to "the next tool call". This module is that map: a small table of
 * well-known failure signatures (POSIX/Node errno, TypeScript, Python/pytest,
 * git, npm, GitHub provider codes, venira's own error codes) with the cause and
 * the concrete next action.
 *
 * Contract: pure function, no I/O, no network, no timers. The tool wrapper adds
 * the envelope. `matched: false` is a normal result (unknown error), never an
 * error: the caller gets a generic triage checklist instead.
 */
import { ERROR_CODE_GUIDES, ERROR_CODE_NEXT_ACTIONS, ALL_ERROR_CODES } from "./error-codes.js";

export type NextAction = {
  tool: string;
  arguments: Record<string, unknown>;
  why: string;
};

export type Diagnosis = {
  rule_id: string;
  title: string;
  confidence: "high" | "medium" | "low";
  matched_line: string;
  likely_cause: string;
  suggested_fix: string[];
  retry_hint?: string;
  next_actions: NextAction[];
};

export type ExplainResult = {
  matched: boolean;
  summary: string;
  error_line: string | null;
  language: string | null;
  diagnoses: Diagnosis[];
  next_actions: NextAction[];
  notes: string;
};

const MAX_INPUT = 32 * 1024;
const MAX_LINE = 300;

/** `src/app.ts:42`, `C:\work\app.py:12`, `app.py:12:5`. */
const FILE_LINE_RE = /((?:[A-Za-z]:)?[A-Za-z0-9_./\\-]+\.(?:[A-Za-z0-9]{1,8})):(\d+)(?::\d+)?/;

const EXT_LANG: Array<[RegExp, string]> = [
  [/\.(ts|tsx|mts|cts)$/i, "typescript"],
  [/\.(js|jsx|mjs|cjs)$/i, "javascript"],
  [/\.py$/i, "python"],
  [/\.(rs)$/i, "rust"],
  [/\.go$/i, "go"],
  [/\.(java|kt)$/i, "jvm"],
  [/\.(rb)$/i, "ruby"],
  [/\.(cs)$/i, "csharp"],
  [/\.(sql)$/i, "sql"],
];

type RuleContext = { text: string; errorLine: string; file: string | null; line: number | null; language: string | null };

type Rule = {
  id: string;
  title: string;
  confidence: Diagnosis["confidence"];
  pattern: RegExp;
  cause: string;
  fix: string[];
  retry?: string;
  actions?: (ctx: RuleContext) => NextAction[];
  /** The Venira error codes this rule explains (empty for the language/ecosystem rules). */
  codes?: string[];
};

/** Read the failing frame (`file:line`) as a ready-to-send read_ranges call. */
function readFailingFrame(ctx: RuleContext, why = "read the failing frame with context"): NextAction[] {
  if (!ctx.file || !ctx.line) return [];
  const start = Math.max(1, ctx.line - 8);
  return [
    {
      tool: "read_file",
      arguments: { relative_path: ctx.file, ranges: [{ start_line: start, end_line: ctx.line + 20 }] },
      why,
    },
  ];
}

function searchTerm(ctx: RuleContext, term: string, why: string): NextAction[] {
  const value = term.trim().slice(0, 80);
  if (!value) return [];
  return [{ tool: "search", arguments: { query: value, kind: "literal_content", limit: 20 }, why }];
}

/**
 * Rules for Venira's own error codes.
 *
 * Two gaps made these necessary.
 *
 * 1. A code the envelope can return but no hand-written rule described used to
 *    answer "No known signature matched" - the agent pasted Venira's own
 *    failure and got no diagnosis and no next action.
 * 2. The envelope strips the "[code]" prefix from the message and reports the
 *    code as its own field, so a pasted envelope reads "code": "not_found",
 *    never "[not_found]". A rule that only matched the bracketed spelling
 *    missed the text agents actually paste.
 *
 * So every code gets a rule that matches the JSON spelling, and the codes
 * without a dedicated rule also match the bracketed one. The table in
 * lib/error-codes.ts is the same one the envelope reads, so a new code is
 * covered the moment it is added there.
 */
const RULES_WITH_CODES: Rule[] = [
  {
    id: "venira.secret_expired",
    codes: ["secret_expired"],
    title: "Stored secret expired",
    confidence: "high",
    pattern: /\[secret_expired\]/,
    cause: "The secret's `expires_at` is in the past; injection and provider tokens are refused until it is rotated.",
    fix: [
      "Rotate it: secret action=set name=<NAME> value=<new value> expires_in_days=<days>.",
      "Check what is due with secret action=list (each entry reports expires_at / days_left).",
    ],
    retry: "Retry the original call after rotating.",
  },
  {
    id: "venira.secret_missing",
    codes: ["secret_missing"],
    title: "Secret not found in the store",
    confidence: "high",
    pattern: /\[secret_missing\]|\[rogue_secret\]/,
    cause: "`secret_env` / provider auth named a secret that was never stored (or was deleted).",
    fix: [
      "List names: secret action=list.",
      "Store it once: secret action=set name=<NAME> value_env=<HOST_ENV_VAR> keeps the value out of the transcript.",
    ],
  },
  {
    id: "venira.approval_required",
    codes: ["approval_required"],
    title: "Shell policy requires approval",
    confidence: "high",
    pattern: /\[approval_required\]|approval_required|requires_approval/,
    cause: "The command matched an `ask` rule in the shell policy (cd outside workspace, pipe-to-shell, sudo, ...).",
    fix: [
      "Prefer a workspace-relative command (omit `cd ..`, use relative_cwd).",
      "If the command is intended, stop and give the user the approval_id from the response plus the exact `data.approval.approve_command`; after they confirm, retry the same call once with approval_id (never loop).",
      "A session grant is chosen by the human at approval time (`--approve <id> --session`) and only covers rules in VENIRA_SESSION_GRANT_RULES.",
    ],
  },
  {
    id: "venira.path_escape",
    codes: ["path_escape", "scope_denied"],
    title: "Path is outside the workspace",
    confidence: "high",
    pattern: /\[path_escape\]|\[scope_denied\]/i,
    cause: "Venira refused a path that escapes the configured workspace or capability scope.",
    fix: [
      "Use a workspace-relative path and confirm it with list_files.",
      "For a deliberate external path, configure an explicit project grant or enable the documented unrestricted mode only when appropriate.",
    ],
  },
  {
    id: "venira.sensitive_result",
    codes: ["sensitive_result"],
    title: "Path or result is protected by policy",
    confidence: "high",
    pattern: /\[sensitive_result\]|\[sensitive_path\]/i,
    cause: "Venira blocked access to a protected secret, credential, or internal data path.",
    fix: [
      "Choose a non-sensitive workspace file; do not try to read secret stores through project tools.",
      "Use the dedicated secret tool for managed credentials; it does not return stored values by default.",
    ],
  },
  {
    id: "venira.audit_unavailable",
    codes: ["audit_unavailable"],
    title: "Audit storage is unavailable",
    confidence: "high",
    pattern: /\[audit_unavailable\]|audit.{0,30}(unavailable|failed)/i,
    cause: "Venira could not persist or read the audit trail, so operations that require audit evidence may fail closed.",
    fix: [
      "Check health for the audit store status and inspect the reported data directory permissions/free space.",
      "After restoring the store, retry the original operation once and verify it appears in read_audit.",
    ],
  },
  {
    id: "venira.invalid_request",
    codes: ["invalid_request"],
    title: "Venira rejected invalid tool arguments",
    confidence: "high",
    pattern: /\[invalid_request\]/i,
    cause: "A required argument is missing, has the wrong type, or violates a tool limit.",
    fix: [
      "Read the tool's argument schema and the error hint, then correct the arguments before retrying.",
      "For paths and search, pass the canonical parameter names and the values in their documented types.",
    ],
  },
  {
    id: "venira.repeated_failure",
    codes: ["repeated_failure"],
    title: "The identical shell invocation already failed",
    confidence: "high",
    pattern: /\[repeated_failure\]/i,
    cause:
      "This exact command, shell, cwd and inputs already failed in this session, so Venira did not run it again. " +
      "The previous exit code and stderr tail are in the error payload (data.previous).",
    fix: [
      "Read data.previous.stderr_tail: it is the failure you would have reproduced.",
      "Fix the cause, then change the command or its inputs - a different command, shell, cwd or input is a different invocation and runs normally.",
      "Pass retry_failed=true only when you deliberately want the identical command to run again after reading the previous error.",
    ],
    retry: "Do not rerun the identical command unchanged.",
  },
  {
    id: "venira.stale_content",
    codes: ["stale_content"],
    title: "The file changed after you read it",
    confidence: "high",
    pattern: /\[stale_content\]/i,
    cause:
      "The expected_sha256 guard refused the write because the file changed since the read. The file was left untouched.",
    fix: [
      "Read the file again with read_file; its sha256 is the whole-file hash and is safe to send back as expected_sha256.",
      "Rebuild the patch against the current content - never replay the same edit unchanged.",
      "Drop expected_sha256 only when you deliberately want to edit whatever is on disk right now.",
    ],
    retry: "Re-read the file first, then retry the rebuilt patch with the new hash.",
  },
  {
    id: "venira.command_denied",
    codes: ["command_denied"],
    title: "Shell policy refuses this command",
    confidence: "high",
    pattern: /\[command_denied\]/i,
    cause: "The command matched a hard-deny rule of the shell policy and was not run in any mode.",
    fix: [
      "Do not retry and do not rephrase it to slip past the policy.",
      "If the command is genuinely needed, ask the user to run it manually.",
    ],
  },
  {
    id: "venira.shell_unavailable",
    codes: ["shell_unavailable"],
    title: "The shell binary is not installed",
    confidence: "high",
    pattern: /\[shell_unavailable\]/i,
    cause: "The requested shell (powershell, pwsh, cmd, bash) could not be started, so the command never ran.",
    fix: [
      "Install the shell the response names (the error carries the install hint) and restart the MCP client so it is on the server's PATH.",
      "Or pick another shell: shell_run accepts shell=powershell|pwsh|cmd|bash.",
    ],
    retry: "Do not retry unchanged: the binary is still missing.",
  },
  {
    id: "venira.old_text_not_found",
    codes: ["old_text_not_found"],
    title: "old_text was not found in the file",
    confidence: "high",
    pattern: /\[old_text_not_found\]|old_text not found/i,
    cause: "The text to replace is not in the file any more - it moved, it changed, or the read was stale.",
    fix: [
      "Re-read the file and copy the exact text (watch the line endings and the indentation).",
      "Extend old_text with surrounding context so it matches one place only.",
    ],
    retry: "Re-read the file; do not replay the same old_text.",
  },
];

type GeneratedRule = {
  id: string;
  title: string;
  confidence: "high";
  pattern: RegExp;
  cause: string;
  fix: string[];
  codes: string[];
  nextActions: NextAction[] | null;
};

const veniraCodeRules: GeneratedRule[] = ALL_ERROR_CODES.map((code) => {
  const dedicatedRule = RULES_WITH_CODES.find((rule) => rule.codes?.includes(code));
  const dedicatedGuide = dedicatedRule
    ? { title: dedicatedRule.title, cause: dedicatedRule.cause, fix: dedicatedRule.fix }
    : null;
  const guide = dedicatedGuide ?? { title: ERROR_CODE_GUIDES[code]?.title ?? `Venira ${code}`, cause: ERROR_CODE_GUIDES[code]?.cause ?? `Venira ${code}`, fix: [] };
  // The JSON spelling the envelope produces, e.g. "code": "not_found".
  const jsonSpelling = `"code"\\s*:\\s*"${code}"`;
  // A dedicated rule already matches the bracketed spelling for its codes, so
  // this rule only adds the JSON spelling there - no duplicate diagnosis.
  const pattern = dedicatedRule
    ? new RegExp(jsonSpelling, "i")
    : new RegExp(`\\[${code}\\]|${jsonSpelling}`, "i");
  return {
    id: `venira.code.${code}`,
    title: guide.title,
    confidence: "high" as const,
    pattern,
    cause: guide.cause,
    fix: guide.fix,
    codes: [code],
    nextActions: (ERROR_CODE_NEXT_ACTIONS[code] as NextAction[] | undefined) ?? null,
  };
});

const RULES_GENERIC: Rule[] = [
  {
    id: "fs.enoent",
    title: "File or directory does not exist (ENOENT)",
    confidence: "high",
    pattern: /ENOENT|no such file or directory/i,
    cause: "The path does not exist in the current workspace/cwd — often a stale guess, a wrong root, or a filename typo.",
    fix: [
      "Locate it first: search (literal_content) or list_files; then pass the exact workspace-relative path.",
      "Paths are workspace-relative; absolute paths outside the workspace are rejected unless VENIRA_UNRESTRICTED=1.",
    ],
    actions: (ctx) => searchTerm(ctx, basename(ctx.file ?? ""), "find the real path of the missing file"),
  },
  {
    id: "fs.eacces",
    title: "Permission denied (EACCES/EPERM)",
    confidence: "high",
    pattern: /EACCES|EPERM|permission denied/i,
    cause: "The current user cannot read/write that path (or the file is locked by another process).",
    fix: [
      "Check whether the file is inside the workspace (outside paths are policy-scoped).",
      "On Windows, a file open in another process cannot be replaced: close the editor/test runner, or write a new file.",
      "Never chmod/chown through the shell unless the user asked for it.",
    ],
  },
  {
    id: "net.eaddrinuse",
    title: "Port already in use (EADDRINUSE)",
    confidence: "high",
    pattern: /EADDRINUSE|address already in use/i,
    cause: "Another process (often a dev server started earlier) already listens on that port.",
    fix: [
      "Inspect running shells: shell_status for your run_id, or health for the queue.",
      "Stop the previous run (shell_cancel / shell_cancel_session) or start on another port.",
    ],
  },
  {
    id: "net.econnrefused",
    title: "Connection refused (ECONNREFUSED)",
    confidence: "high",
    pattern: /ECONNREFUSED|connection refused/i,
    cause: "Nothing is listening on the target host:port — the service was not started, or it crashed.",
    fix: [
      "Start the dependency (database/dev server) in the background, then poll it with shell_status.",
      "Confirm the port matches the config (often .env vs docker-compose).",
    ],
  },
  {
    id: "net.timeout",
    title: "Timeout (ETIMEDOUT / timed out)",
    confidence: "medium",
    pattern: /ETIMEDOUT|timed out|timeout of \d+ms exceeded|TimeoutError/i,
    cause: "The operation exceeded its budget: slow dependency, blocked network, or a command that needs longer.",
    fix: [
      "Raise the budget where it is supported (shell_run timeout_s, or the tool's own timeout).",
      "Poll instead of blocking: shell_run returns a run_id; shell_status(wait_seconds=5..300) observes it.",
      "Commands are killed at their timeout; raise VENIRA_SHELL_MAX_TIMEOUT_MS for long builds.",
    ],
  },
  {
    id: "mem.enomem",
    title: "Out of memory (ENOMEM / heap)",
    confidence: "medium",
    pattern: /ENOMEM|JavaScript heap out of memory|heap limit Allocation failed|MemoryError/i,
    cause: "The process needed more memory than the runtime allows (large file, big test matrix, unbounded loop).",
    fix: [
      "Process in chunks (read_file with ranges, batch reads) instead of loading everything at once. For safe edits, use edit_file with expected_sha256 to refuse stale content and verify the write.",
      "For Node builds/tests, raise the heap via the command env, e.g. NODE_OPTIONS=--max-old-space-size=4096.",
      "Keep checkpoint/restore scope narrow (paths[]) to avoid hashing huge trees.",
    ],
  },
  {
    id: "fs.enospc",
    title: "No space left on device (ENOSPC)",
    confidence: "high",
    pattern: /ENOSPC|no space left on device/i,
    cause: "The disk (or the tmp volume) is full.",
    fix: [
      "Free build output (dist/, node_modules/.cache, temp checkpoint stores).",
      "Keep checkpoints bounded: VENIRA_SNAPSHOT_KEEP (default 100) prunes old ones.",
    ],
  },
  {
    id: "node.module_not_found",
    title: "Module not found",
    confidence: "high",
    pattern: /Cannot find module|MODULE_NOT_FOUND|module not found/i,
    cause: "A dependency is not installed, or the import path/extension is wrong (ESM needs the file extension).",
    fix: [
      "Install dependencies in the workspace: npm ci (or npm install for a new package).",
      "Check the specifier: relative ESM imports need the .js extension after compilation.",
      "If a workspace package is linked, verify the package name in package.json.",
    ],
  },
  {
    id: "python.module_not_found",
    title: "Python module missing",
    confidence: "high",
    pattern: /ModuleNotFoundError: No module named|ImportError: cannot import name/i,
    cause: "The package is not installed in the active interpreter, or the import path is wrong.",
    fix: [
      "Confirm the interpreter: `python -c \"import sys; print(sys.executable)\"` via shell_run.",
      "Install it (pip install <pkg>) or point PYTHONPATH at the source directory.",
      "Prefer running tests through the project's own entry point (pytest, tox, poetry run).",
    ],
  },
  {
    id: "python.traceback",
    title: "Python exception (traceback)",
    confidence: "high",
    pattern: /Traceback \(most recent call last\)/,
    cause: "An unhandled exception; the last frame points at the failing line.",
    fix: [
      "Read the last frame shown in the traceback (file + line) before changing anything.",
      "Reproduce with the narrowest test first, then widen.",
    ],
    actions: (ctx) => readFailingFrame(ctx, "read the raising frame and the code that supplied its inputs"),
  },
  {
    id: "python.indentation",
    title: "Python indentation/syntax error",
    confidence: "high",
    pattern: /IndentationError|TabError|unexpected indent|expected an indented block/i,
    cause: "Mixed tabs/spaces or a broken block after an edit.",
    fix: [
      "Open the reported file around the line: indentation must be uniform (4 spaces typical).",
      "Use edit_file instead of retyping whole blocks; keep the surrounding indentation when pasting.",
    ],
    actions: (ctx) => readFailingFrame(ctx, "inspect the indentation around the reported line"),
  },
  {
    id: "ts.type_error",
    title: "TypeScript type error",
    confidence: "high",
    pattern: /\bTS\d{3,5}\b|error TS\d+/,
    cause: "The compiler rejected a type. Fix the type at the source, not with `as any`.",
    fix: [
      "Read the reported file:line; the error often comes from a widened/narrowed type one call away.",
      "Check the symbol's declaration with outline_symbol or symbol_references.",
      "Re-run the project's type-check (npm run build / tsc --noEmit) after the fix.",
    ],
    actions: (ctx) => [
      ...readFailingFrame(ctx, "read the type error site"),
      ...searchTerm(ctx, (/\bTS\d{3,5}\b/.exec(ctx.text)?.[0] ?? ""), "find other places that hit the same diagnostic"),
    ],
  },
  {
    id: "js.syntax_error",
    title: "JavaScript syntax error",
    confidence: "medium",
    pattern: /SyntaxError:|Unexpected token|Unexpected end of JSON input/i,
    cause: "Malformed source (or malformed JSON payload parsed at runtime).",
    fix: [
      "Read the reported line; an unbalanced brace/bracket usually starts a few lines earlier.",
      "If it is JSON, validate the file (node -e \"JSON.parse(require('fs').readFileSync('<file>','utf8'))\").",
    ],
    actions: (ctx) => readFailingFrame(ctx, "inspect the syntax error site"),
  },
  {
    id: "test.assertion",
    title: "Test assertion failed",
    confidence: "high",
    pattern: /AssertionError|expect\(.+\).to(Be|Equal|Match|Throw)|assert.*failed|FAILED .* - /i,
    cause: "Behaviour and expectation disagree: either the code changed or the test encodes an outdated assumption.",
    fix: [
      "Read both sides: the failing test and the implementation it exercises.",
      "Run only that test (e.g. `npm test -- <pattern>` / `pytest <file>::<test>`) to shorten the loop.",
      "Do not weaken the assertion unless the user agrees the new behaviour is intended.",
    ],
    actions: (ctx) => [
      ...readFailingFrame(ctx, "read the failing assertion"),
      ...searchTerm(ctx, basename(ctx.file ?? ""), "find the test that owns this failure"),
    ],
  },
  {
    id: "git.not_repo",
    title: "Not a git repository",
    confidence: "high",
    pattern: /fatal: not a git repository/i,
    cause: "The command ran in a directory that has no .git (wrong cwd, or a nested folder).",
    fix: [
      "Run git from the workspace root (shell_run relative_cwd=\".\").",
      "Check the layout with list_files depth=1 before assuming the repo root.",
    ],
  },
  {
    id: "git.conflict",
    title: "Merge/rebase conflict",
    confidence: "high",
    pattern: /CONFLICT \(content\)|Automatic merge failed|fix conflicts and then commit|both modified/i,
    cause: "Two branches changed the same lines; git stopped and left conflict markers.",
    fix: [
      "List conflicted files: `git status --short` via shell_run.",
      "Resolve each file with read_file + edit_file (remove <<<<<<< / ======= / >>>>>>> markers).",
      "Then `git add <file>` and continue the merge/rebase; run the tests before committing.",
    ],
  },
  {
    id: "git.push_rejected",
    title: "Push rejected (non-fast-forward)",
    confidence: "high",
    pattern: /! \[rejected\]|failed to push some refs|non-fast-forward|fetch first/i,
    cause: "The remote branch moved ahead of your local branch.",
    fix: [
      "Fetch and rebase: `git pull --rebase origin <branch>`, resolve conflicts, then push again.",
      "Never force-push a shared branch unless the user explicitly asks.",
    ],
  },
  {
    id: "git.auth",
    title: "Git authentication failed",
    confidence: "high",
    pattern: /Authentication failed|Permission denied \(publickey\)|could not read Username|terminal prompts disabled/i,
    cause: "No usable credential for the remote (expired token, missing SSH key, non-interactive terminal).",
    fix: [
      "For HTTPS remotes, make sure the credential helper has a token (or use the GitHub tools with a stored token).",
      "For SSH, verify the key is loaded (ssh -T git@github.com).",
      "Do not paste tokens into a shell command: store them with secret and inject via secret_env.",
    ],
  },
  {
    id: "npm.eresolve",
    title: "npm dependency conflict (ERESOLVE)",
    confidence: "high",
    pattern: /ERESOLVE|peer dep|peerDependencies/i,
    cause: "Two packages require incompatible versions of a third one.",
    fix: [
      "Prefer aligning versions in package.json over --legacy-peer-deps.",
      "Check whether a lockfile update is enough (npm install, then commit package-lock.json).",
    ],
  },
  {
    id: "github.auth",
    codes: ["auth_missing"],
    title: "GitHub token rejected or missing",
    confidence: "high",
    pattern: /Bad credentials|Requires authentication|\b401\b|\[auth_missing\]/,
    cause: "No token, or the token is invalid/expired/revoked.",
    fix: [
      "Check the stored token metadata: secret action=get name=GITHUB_TOKEN (never prints the value).",
      "Rotate it: secret action=set name=GITHUB_TOKEN value=<new PAT>.",
    ],
  },
  {
    id: "github.scope",
    codes: ["forbidden"],
    title: "GitHub token lacks permission",
    confidence: "high",
    pattern: /Resource not accessible by (integration|personal access token)|\b403\b|\[forbidden\]/,
    cause: "The token is valid but lacks the scope the call needs (repo, workflow, ...).",
    fix: [
      "Read the provider error code: forbidden / auth_failed carry the required scope in the hint.",
      "Re-issue the PAT with the scope (repo for PRs, workflow for workflow_dispatch).",
    ],
  },
  {
    id: "github.rate_limit",
    codes: ["rate_limited"],
    title: "GitHub rate limit",
    confidence: "high",
    pattern: /API rate limit|rate_limited|\b429\b|secondary rate limit/i,
    cause: "Too many requests in a short window (unauthenticated calls are limited hardest).",
    fix: [
      "Wait for the reset window (the provider error carries x-ratelimit-reset when available).",
      "Batch reads instead of one call per item; authenticated calls have a much larger budget.",
    ],
  },
  {
    id: "shell.command_not_found",
    title: "Command not found",
    confidence: "high",
    pattern: /command not found|is not recognized as an internal or external command/i,
    cause: "The binary is not on PATH for the shell the server uses (often a different shell than the user's terminal).",
    fix: [
      "Use the project's own runner (npm run <script>, npx <bin>, python -m <module>) instead of a global binary.",
      "Check the shell in use (health -> shell section) and the PATH it inherits.",
    ],
  },
  {
    id: "db.locked",
    title: "Database locked / busy",
    confidence: "medium",
    pattern: /database is locked|SQLITE_BUSY|deadlock detected/i,
    cause: "Another connection holds the write lock (a dev server, a test run, or a second MCP session).",
    fix: [
      "Stop the competing process (shell_cancel_session) or point the tool at a scratch DB.",
      "Write in WAL mode where the project allows it; retry with a short backoff.",
    ],
  },];

const veniraCodeRulesAsRules: Rule[] = veniraCodeRules.map((codeRule) => {
  const actions = codeRule.nextActions ? (): NextAction[] => codeRule.nextActions as NextAction[] : undefined;
  return {
    ...codeRule,
    actions,
  };
});

const RULES: Rule[] = [...RULES_WITH_CODES, ...RULES_GENERIC, ...veniraCodeRulesAsRules];

function shortLine(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, MAX_LINE);
}

/** Pick the most informative line: an explicit error marker, else the first non-empty one. */
function pickErrorLine(lines: string[]): string | null {
  const markers = /(error|exception|failed|failure|fatal|panic|traceback|cannot|denied|not found|refused|timeout)/i;
  const first = lines.find((line) => markers.test(line));
  if (first) return shortLine(first);
  const fallback = lines.find((line) => line.trim());
  return fallback ? shortLine(fallback) : null;
}

function guessLanguage(text: string): string | null {
  for (const [re, lang] of EXT_LANG) {
    if (re.test(text)) return lang;
  }
  if (/Traceback \(most recent call last\)/.test(text)) return "python";
  if (/error TS\d+/.test(text)) return "typescript";
  return null;
}

function basename(value: string): string {
  const parts = value.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "";
}

function dedupeActions(actions: NextAction[]): NextAction[] {
  const seen = new Set<string>();
  const out: NextAction[] = [];
  for (const action of actions) {
    const key = `${action.tool}:${JSON.stringify(action.arguments)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(action);
  }
  return out.slice(0, 6);
}

export function explainErrorText(input: { error_text: string; log_tail?: string }): ExplainResult {
  const raw = `${input.error_text ?? ""}\n${input.log_tail ?? ""}`.slice(0, MAX_INPUT);
  const lines = raw.split(/\r?\n/).filter((line) => line.trim());
  const errorLine = pickErrorLine(lines);

  const fileMatch = FILE_LINE_RE.exec(raw);
  const file = fileMatch ? fileMatch[1] : null;
  const line = fileMatch ? Number(fileMatch[2]) : null;
  const language = guessLanguage(raw);
  const ctx: RuleContext = { text: raw, errorLine: errorLine ?? "", file, line, language };

  const diagnoses: Diagnosis[] = [];
  for (const rule of RULES) {
    if (!rule.pattern.test(raw)) continue;
    diagnoses.push({
      rule_id: rule.id,
      title: rule.title,
      confidence: rule.confidence,
      matched_line: errorLine ?? shortLine(raw),
      likely_cause: rule.cause,
      suggested_fix: rule.fix,
      ...(rule.retry ? { retry_hint: rule.retry } : {}),
      next_actions: rule.actions ? dedupeActions(rule.actions(ctx)) : [],
    });
    if (diagnoses.length >= 3) break; // three is enough to act on; more is noise
  }

  const actions = dedupeActions(diagnoses.flatMap((d) => d.next_actions));
  const summary = diagnoses.length
    ? diagnoses.map((d) => d.title).join("; ")
    : "No known signature matched — triage manually.";

  return {
    matched: diagnoses.length > 0,
    summary,
    error_line: errorLine,
    language,
    diagnoses,
    next_actions: actions,
    notes:
      "Deterministic rules (no model call). The first diagnosis is the best match; next_actions are ready-to-send tool calls.",
  };
}
