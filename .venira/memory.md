# venira-mcp - handoff note

## 2026-12-24: v7.0.0 release prepared
- Bumped package.json, package-lock.json, server.json and lib/version.ts together to 7.0.0.
- Release notes, README and CONTRIBUTING updated. The expert-only plan_read_batch removal is treated as a major-version break.
- SDK fixes documented: status-only envelope, pending IPC requests stay referenced, top-level await uses an async IIFE when no static module syntax is present.
- Build, check:docs, check:source-shape, npm run verify (546 checks), bench:mcp and diff checks passed. test:apply-patch logged a temp cleanup EPERM after passing its assertions.
- Skill repo ../Venira-mcp-skills updated to plugin 3.1.0; client generation, packed skill verification and check-skills passed.
- Completed: server release commit fed2b6c and skill commit 7877134 are pushed; tags v7.0.0 and v3.1.0 are on origin. The v7.0.0 GitHub release workflow succeeded and npm exposes https://registry.npmjs.org/venira-mcp/-/venira-mcp-7.0.0.tgz.

## Recent SDK notes
- SDK contract is registry-driven in lib/sdk-registry.ts; read/edit/shell batch forms and Promise.all chaining are supported.
- IPC ref state must remain active while any request is pending; settle one request without unrefing the channel for other requests.
- Keep static import/export snippets in module mode; async IIFE wrapping applies to bridged snippets that contain await without static module syntax.

## 2026-12-25: Studio automation bridge B2 (part 1 done)
- tools/screen-bridge.ts + scripts/test-screen-bridge.ts (fake pipe). Not routed yet.
- Remaining: route in interactWithUI; worker must return pid/client origin and check GetNamedPipeServerProcessId; guard/stale checks; then B3 capture via shot. Spec lives in G:\\sindra docs/design/STUDIO_AUTOMATION_BRIDGE_SPEC.md.
- B2 routed and live-checked (ctrl+p, type, enter added a cube). Next B3: capture via bridge shot, element ids, covered-window and 150% DPI manual check.
- B3 done and live-checked with Studio covered (OCR elements, click by element id, shot files removed). Not tested: 150% DPI, drag and scroll on a live window.

## 2026-12-25: Studio bridge live check (release, DPI 125%, Studio covered)
- npm run build + npm run verify: 546 passed.
- Drag on X gizmo moved Cube -4 -> -2 (console Grab Cube +2.00); wheel works (viewport wheel = camera speed label, not zoom). Drag undone with ctrl+z.
- First drag missed only because the user was using the mouse and moved the window mid-test; user decided no extra guard is needed (the Studio bridge UI input API is enough).
- Still untested: 150% DPI.
- switch_workspace added to minimal mode (4 tools, budget 14166); verify 546 passed. plan_read_batch was already removed in 7.0.0.
- Removed explain_error (expert 42 tools); git gained fetch/pull(ff-only)/show/restore (lib/corehost-git-sync.ts); cache_clear callable via venira.raw. build, check:docs, test:git-local, test:minimal-mode, verify (533) passed.
- Skills repo checked after explain_error removal: no explain_error/plan_read_batch references; README now says venira.raw("cache_clear").

## 2026-12-25: v8.0.0 released
- Commits 6175376 (release), 576e9d1 (doctor expects 43 tools). Tag v8.0.0 -> 576e9d1 (first run cancelled before publish). CI and Release green; npm shows 8.0.0.
- Release checklist: also update scripts/doctor.ts expectedTools when tool count changes (check:docs does not cover it).
- Still open: Glama/catalog refresh; reinstall the venira-coding-workflow plugin in Claude (installed copy is old).

## 2026-12-27: MCP annotation fix
- External report: edit_file said destructiveHint:false. Fixed it plus copy_path, git, github_connect, and minimal shell_status (cancel) annotations.
- test-tool-schema now allowlists tools that may say destructiveHint:false. Not released yet (CHANGELOG Unreleased).
- minimal schema budget has ~15 B headroom. Full verify takes ~4.5 min: run it in background.
