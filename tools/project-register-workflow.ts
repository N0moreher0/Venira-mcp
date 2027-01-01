import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ToolResult } from "../lib/output.js";
import type { Args } from "./project-cache.js";
import { setupToolsEnabled } from "../lib/env.js";
import { config, flag01, reason_ } from "./project-schema.js";

// Self-install (detect_harnesses, install_self), and checkpoint (snapshot) tool registrations. Extracted from registerProjectTools in
// tools/project.ts (roadmap item 6, step 5n). Schemas, descriptions and registration order are unchanged;
// the handlers stay in project.ts and arrive through WorkflowToolsDeps.

type Handler = (args: Args) => Promise<ToolResult>;

export type WorkflowToolsDeps = {
  runDetectHarnesses: Handler;
  runInstallSelf: Handler;
  runSnapshot: Handler;
};

export function registerWorkflowTools(server: McpServer, deps: WorkflowToolsDeps): void {
  const { runDetectHarnesses, runInstallSelf, runSnapshot } = deps;
  // -------------------------------------------------------------------------
  // P2.5: Self-install (detect harnesses + install venira MCP config)
  // -------------------------------------------------------------------------

  // Only advertised with VENIRA_SETUP_TOOLS=1: setup-time tools, and `venira-mcp --install` covers them.
  if (setupToolsEnabled()) {
  server.registerTool(
    "detect_harnesses",
    {
      ...config(
        "Detect MCP harnesses",
        {
          speed_profile: "fast; filesystem checks, no writes.",
          batch_safe: true,
        },
        { readOnlyHint: true, openWorldHint: false },
      ),
      inputSchema: {},
    },
    (args) => runDetectHarnesses(args as Args),
  );

  server.registerTool(
    "install_self",
    {
      ...config(
        "Self-install venira MCP",
        {
          speed_profile: "fast; one atomic write per config. Always backs up the original to <file>.venira-bak.",
          batch_safe: false,
        },
        { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      ),
      inputSchema: {
        harness: z.enum([
          "opencode",
          "claude_desktop",
          "cursor",
          "codex",
          "kimi",
          "deepseek",
          "antigravity",
        ]).describe("Which client's config to update (see detect_harnesses)."),
        workspace: z.string().optional().describe("VENIRA_WORKSPACE value to write (default: process.cwd())."),
        data_dir: z.string().optional().describe("VENIRA_DATA_DIR value to write (default: the per-user Venira data directory)."),
        dry_run: flag01.optional().describe("true reports what would happen without writing; false performs the action."),
      },
    },
    (args) => runInstallSelf(args as Args),
  );
  }

  // -------------------------------------------------------------------------
  // Checkpoints: snapshot + rollback without git
  // -------------------------------------------------------------------------

  server.registerTool(
    "snapshot",
    {
      ...config(
        "Workspace checkpoint",
        {
          speed_profile:
            "create walks/hashes the captured files (skips .git/node_modules/dist, symlinks, huge files); repeats only store new blobs. restore is atomic per file, concurrency 4, SHA-256 verified by default; dry_run previews path/size only, not same-size content changes.",
          batch_safe: false,
        },
        { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      ),
      // Loose on purpose: `scope` is the removed alias for `paths` (ROADMAP_TOOL_SCHEMA.md, phase 5).
      // A plain object would strip it, and a cached client that sent only `scope` would silently capture
      // the whole workspace. Loose lets the handler refuse it with `[unsupported]` instead.
      inputSchema: z.looseObject({
        action: z.enum(["create", "list", "restore", "delete", "mirror"]).default("create").describe("create (default) captures paths; list (with search, finds captured file paths); restore rolls back an id; delete removes an id; mirror copies the store to VENIRA_SNAPSHOT_MIRROR_DIR."),
        id: z.string().optional().describe("Checkpoint id (required for restore/delete; optional for list to scope one checkpoint; returned by create/list)."),
        search: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe("list only: case-insensitive substring or simple * / ? glob matched against captured file paths across readable checkpoints (newest first). Returns matches[] {id,label,created_at_ms,path,size}, total_matches and truncated."),
        label: z
          .string()
          .max(400)
          .optional()
          .describe("Human label for the checkpoint, e.g. \"before refactor auth\"."),
        paths: z
          .array(z.string())
          .max(64)
          .optional()
          .describe("Workspace-relative paths to capture (default ['.'] = whole workspace; scope narrowly). For restore: subset to restore."),
        max_depth: z
          .number()
          .int()
          .min(1)
          .max(256)
          .optional()
          .describe("Create only: max directory depth below each paths[] entry (root = 0). Default unlimited; deeper entries are reported as skipped depth_limit."),
        exclude: z.array(z.string()).max(64).optional().describe("Extra directory/file names to skip."),
        respect_default_excludes: flag01
          .optional()
          .describe("true (default) skips standard generated/cache directories; false disables those exclusions."),
        max_files: z.number().int().min(1).max(20000).optional().describe("Max files captured (default 4000, or workspace venira.config.json snapshot.maxFiles, max 20000)."),
        max_total_bytes: z.number().int().min(1).max(1024 * 1024 * 1024).optional().describe("Max total bytes captured (argument max 1024 MiB; default VENIRA_SNAPSHOT_MAX_MB or 1024 MiB)."),
        dry_run: flag01.optional().describe("restore only: true previews path/size changes without writing."),
        verify: flag01
          .optional()
          .describe("restore: true (default) verifies each blob before writing. mirror: true re-hashes blobs already at the mirror and re-copies bad ones (default false)."),
        delete_extra: flag01
          .optional()
          .describe("restore only: true also deletes files in captured dirs that are not in the checkpoint (max 500). Default false; use only when intended."),
        limit: z.number().int().min(1).max(100).optional().describe("list only: max checkpoints to return (default 20)."),
        reason: reason_,
      }),
    },
    (args) => runSnapshot(args as Args),
  );
}
