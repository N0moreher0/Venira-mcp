#!/usr/bin/env node
/**
 * npx entry point.
 *
 *   npx venira-mcp                 # run the MCP server in stdio mode
 *   npx venira-mcp --doctor        # run the doctor preflight
 *   npx venira-mcp --verify        # run the behavioural suite
 *   npx venira-mcp --setup-github  # save a GitHub token in the shared user vault
 *   (also aliased as `venira` via the package.json `bin` entry)
 *
 * Resolves the compiled dist/ relative to this file so `npx` (which
 * installs the package to a temp dir) still works.
 *
 * Native module safety: better-sqlite3 ships a prebuilt .node binary for
 * most platforms. If it's missing or built for a different Node ABI, this
 * entry point runs `npm rebuild better-sqlite3` once before launching so
 * that `npx` users on unusual platforms (musl, ARM, a new Node major)
 * don't hit "NODE_MODULE_VERSION mismatch" errors. The rebuild is
 * idempotent and only touches the better-sqlite3 package.
 */
import { createRequire } from "node:module";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, "..", "dist", "server.js");
const rawArgs = process.argv.slice(2);
const env = { ...process.env };
const restArgs = [];

// --workspace/-w sets the ROOT entry of VENIRA_WORKSPACE (the first entry); any further
// roots the operator configured are kept, so the switch allowlist survives an override.
const setWorkspaceRoot = (current, value) => {
  const root = String(value ?? "").trim();
  if (!root) return current;
  const rest = String(current ?? "")
    .split(/[,;]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .slice(1);
  return [root, ...rest].join(";");
};

for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i];
  if (arg === "--workspace" || arg === "-w") {
    env.VENIRA_WORKSPACE = setWorkspaceRoot(env.VENIRA_WORKSPACE, rawArgs[++i]);
  } else if (arg.startsWith("--workspace=")) {
    env.VENIRA_WORKSPACE = setWorkspaceRoot(env.VENIRA_WORKSPACE, arg.slice("--workspace=".length));
  } else if (arg === "--data-dir") {
    env.VENIRA_DATA_DIR = rawArgs[++i] || env.VENIRA_DATA_DIR;
  } else if (arg.startsWith("--data-dir=")) {
    env.VENIRA_DATA_DIR = arg.slice("--data-dir=".length);
  } else if (arg === "--env") {
    // e.g. --env VENIRA_TOOL_POLICY_JSON='{...}' ; simple variant
    const [k, v] = (rawArgs[++i] || "").split("=");
    if (k) env[k] = v;
  } else {
    restArgs.push(arg);
  }
}

// Positional shorthand: `npx venira-mcp <project-path>`
if (!env.VENIRA_WORKSPACE && restArgs.length && !restArgs[0].startsWith("--")) {
  // Only treat as workspace if it isn't a CLI flag and a real directory exists
  const candidate = restArgs[0];
  if (candidate && existsSync(candidate)) {
    env.VENIRA_WORKSPACE = candidate;
    restArgs.shift();
  }
}
const args = restArgs;

const USAGE = `venira-mcp — MCP server for coding agents

Usage:
  npx venira-mcp                 Start the MCP server (stdio transport)
  npx venira-mcp --doctor        Run the preflight diagnostics
  npx venira-mcp --verify        Run the behavioural test suite
  npx venira-mcp --install [client]
                                 Merge Venira into a client config (auto = detected clients).
                                 Naming a client creates its config when missing.
  npx venira-mcp --print-config [client]
                                 Print a ready-to-paste config without writing anything.
  npx venira-mcp --setup-github  Store a GitHub token once for local Venira clients
  npx venira-mcp --approve <id> [--session] [--yes]
                                 Approve a pending shell command (interactive terminal only)
  npx venira-mcp --version, -v   Print the version
  npx venira-mcp --help, -h      Show this help

Environment:
  VENIRA_WORKSPACE    Project root the tools are locked to (default: cwd). Accepts a
                      list (";" separated): the first entry is the root, every entry
                      is a root switch_workspace may reach.
  VENIRA_DATA_DIR     Audit DB, approvals + keys (default: per-user data dir,
                      e.g. ~/.local/share/venira; the server and --approve must agree)
  VENIRA_UNRESTRICTED 1 to allow paths outside the workspace (default: 0)

  --workspace, -w <path>  Project root instead of editing env (keeps other roots)
  --data-dir <path>       Audit DB + data dir

Docs: https://github.com/N0moreher0/Venira-mcp`;

// `--version` / `--help` are CLI-level flags: handle them here instead of
// handing them to the server (which would just start and wait on stdio).
if (args[0] === "--version" || args[0] === "-v") {
  const pkg = JSON.parse(readFileSync(path.join(here, "..", "package.json"), "utf8"));
  process.stdout.write(`venira-mcp ${pkg.version}\n`);
  process.exit(0);
}
if (args[0] === "--help" || args[0] === "-h") {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}

const target = (() => {
  if (args[0] === "--setup-github") {
    if (args.length > 1) {
      console.error("--setup-github does not accept a token argument; enter it at the hidden terminal prompt.");
      process.exit(2);
    }
    return { file: path.join(here, "..", "dist", "scripts", "setup-github.js"), rest: [] };
  }
  if (args[0] === "--approve") {
    const id = args[1];
    if (!id) { console.error("missing approval_id"); process.exit(2); }
    return { file: path.join(here, "..", "dist", "scripts", "approve.js"), rest: args.slice(1) };
  }
  if (args[0] === "--doctor") return { file: path.join(here, "..", "dist", "scripts", "doctor.js"), rest: args.slice(1) };
  if (args[0] === "--verify") return { file: path.join(here, "..", "dist", "scripts", "verify.js"), rest: args.slice(1) };
  if (args.length > 0 && (
      args[0] === "--install" || args[0].startsWith("--install=") ||
      args[0] === "--print-config" || args[0].startsWith("--print-config="))) {
    return { file: path.join(here, "..", "dist", "scripts", "setup.js"), rest: args };
  }
  return { file: dist, rest: args };
})();

// The server falls back to the built-in node:sqlite (Node >= 22.13), so only
// older Node needs the native binding rebuilt. resolve() also finds a hoisted copy.
const require = createRequire(import.meta.url);
const hasNodeSqlite = Boolean(process.getBuiltinModule?.("node:sqlite"));
let pkgDir;
try { pkgDir = path.dirname(require.resolve("better-sqlite3/package.json")); } catch { pkgDir = undefined; }
if (!hasNodeSqlite && pkgDir && !existsSync(path.join(pkgDir, "build", "Release", "better_sqlite3.node"))) {
  process.stderr.write("[venira-mcp] native binding missing; running `npm rebuild better-sqlite3`...\n");
  try {
    const shell = process.platform === "win32" ? "cmd" : "sh";
    const flag = process.platform === "win32" ? "/c" : "-c";
    execFileSync(shell, [flag, "npm rebuild better-sqlite3"], {
      cwd: path.join(here, ".."),
      // stdout carries the MCP protocol.
      stdio: ["ignore", 2, 2],
    });
  } catch (error) {
    process.stderr.write(
      `[venira-mcp] rebuild failed (${error instanceof Error ? error.message : String(error)}). ` +
        "Continuing without the audit trail.\n",
    );
  }
}

const child = spawn(process.execPath, [target.file, ...target.rest], {
  stdio: "inherit",
  env,
});

child.on("close", (code) => process.exit(code ?? 0));
