# Changelog

Release notes for venira-mcp. The npm package omits this file.

## Unreleased

- **Window capture by title (Windows):** `screen_inspect` with `window_title` now renders the matched window itself, so a covering window no longer shows up in the image.

- **Screen v4:** `screen_inspect` takes `crop: {x, y, w, h}` in a window's client area, rendered 1:1 as PNG with client coordinates; pass the same `hwnd` to `screen_act` to click them. Pictures gain a faint 100px grid (`grid: false` to hide) and a red cross at the last click. Default width is now 1440 (was 1280), and element badges sit outside their boxes.

- **`screen_inspect` returns just the picture by default:** `max_elements` is `0` (now accepted) and `ocr_fallback` is `off`, so no numbered boxes cover the image. Pass `max_elements` to get the element map back. Text-only calls, `diff_elements`, `ocr_fallback: "on"` and `screen_act` are unchanged.

- **Screen rulers:** `screen_inspect` / `screen_act` images now have rulers in a margin on all four sides, labelled in click coordinates, so points can be read correctly even when the image is shown downscaled. `ruler: false` turns them off.

- Repository cleanup: removed internal-only references, obsolete manual smoke-test notes/files and their test script; external OCR is enabled only through `VENIRA_OCR_CONFIG`.

## 8.0.2 - 2027-01-01

- **Shell calls no longer vanish on long waits:** one tool call now runs at most `VENIRA_MAX_CALL_S` (default 225) seconds, because MCP clients drop a call at about 240 s, run_id and output included. Longer `wait_s`, `wait_seconds` and `background: false` waits return `running: true` + `run_id` (`wait_capped: true` when `wait_s` was cut), waits inside `execute_js` end before the snippet deadline, and `timeout_s` of `execute_js` is capped by the same budget.
- **Shell output is the same shape everywhere:** cached hits carry `stdout_tail`/`stderr_tail` and `cached: true`. The 5 s read-only shell cache is now off by default (`VENIRA_SHELL_CACHE=1` enables it), since a hit could predate a file edit.
- **Shell hybrid wait:** `shell_run` (and `venira.shell()`) now accepts `wait_s: N`. It waits up to N seconds for the command to finish; if it finishes, the envelope carries the final output, otherwise it returns `running: true` + `run_id` to poll. This sits between the immediate `background` default and the blocking `background: false`.
- **Shell clarity:** background `shell_run` (and `venira.shell()`) is still the default but now returns promptly after spawn instead of waiting up to 2 s; `background: false` remains the way to block for final output. Shell responses always include `stdout`/`stderr` plus `stdout_tail`/`stderr_tail` (running/background values are the available tail). Top-level `status` is `running` for both `shell_run` and `shell_status` while a command is alive, and running results carry a polling `hint` + `next_actions`. Docs use the boolean `background: false` and explain polling inside a snippet vs the next turn.
- **Git and shell secret-leak guard:** local `git_commit` checks staged blobs (and explicit paths before staging) plus the commit message, and `git_push` checks outgoing commits/messages before contacting the remote. Shell commands are scanned for literal provider tokens or stored secret values, and shell-invoked `git add`/`commit`/`push` chains (including nested interpreters and wrapper commands) go through the same checks. Git results (`status`, `diff`, `log`, `show`, `branch`, `stash`, `commit`, `push`, `fetch`, `pull`, `restore`) and shell output/cache/failure tails are redacted through the shared Secretlint + configured-value scanner; blocked content reports `[secret_detected]` without echoing the secret.
- `snapshot`: skip reporting is now complete instead of silently capped. `create` returns `skipped_total`, `skipped_by_reason`, `skipped_truncated` and `warnings[]` (plus `truncated_reason: max_files | max_bytes`), and the manifest stores those counts so `list` can show them. Walk depth stays unlimited by default; optional `max_depth` reports deeper entries as `depth_limit`. Fixed schema defaults: `max_files` default 4000, `max_total_bytes` argument max 1024 MiB.
- `snapshot action=list` accepts `search` (case-insensitive substring or simple `*` / `?` glob) and optional `id` to find captured files without dumping manifests. Returns compact `matches[]` (`id`, `label`, `created_at_ms`, `path`, `size`), `total_matches`, `truncated` and a hint on limits/no match; checkpoints are searched newest first. Unreadable indexes are only counted (`unreadable_count`) in search results so one bad checkpoint cannot flood the output; list without search shows their details.
## 8.0.1 - 2026-12-27

- Fixed MCP tool annotations so clients ask before changes to existing state: `edit_file`, `copy_path` (`overwrite`), `git` (`restore`, `stash`) and `github_connect` (`replace_existing`) are now `destructiveHint: true`; `shell_status` in `minimal` mode, which can cancel a run, is no longer `readOnlyHint: true`.

## 8.0.0 - 2026-12-25

### Breaking changes

- Removed the `explain_error` tool: error envelopes already carry a hint. Expert mode has 42 tools.
- `git` adds `fetch`, `pull` (fast-forward only), `show` and `restore`.
- `cache_clear` is callable from the SDK (`venira.raw`), so it works in `minimal`.

### Other changes

- `switch_workspace` is now listed in `minimal` mode (4 tools). Snippets still cannot re-root; the security profile still limits the target.
- Local `npm run bench:mcp` on 2026-12-25, estimated surface+task tokens: 25,616 (default), 16,428 (core), 5,011 (minimal).

## 7.0.0 - 2026-12-24

### Breaking changes

- Removed the expert-only `plan_read_batch` tool. Use `recent_files`, `search`, and batched `read_file`; Expert mode now has 43 tools.

### JavaScript SDK and output

- Removed the duplicate `command_status` envelope field. `status` carries the operation outcome, reducing tool output.
- Kept the IPC channel referenced until every pending SDK call has settled, so concurrent calls such as `Promise.all` receive their replies.
- Wrapped bridged snippets that use top-level `await` in an async IIFE; static module imports and exports remain module snippets.
- Local `npm run bench:mcp` on 2026-12-24 completed the same task in all modes: estimated total surface+task tokens were 25,700 (default), 16,512 (core), and 4,529 (minimal).

## 6.3.1 - 2026-12-23

- Fixed: snapshot blob renames are retried on Windows `EPERM`/`EACCES`/`EBUSY` (a longer lock can still fail).
- Fixed: file-name search (and so `plan_read_batch`) no longer returns `.gitignore`d files when tracked files match.

- `memory`: new `outline`, `append`, `replace` and `drop` actions edit part of the handoff note without resending it.

## 6.3.0 - 2026-12-23

### Audit trail without install scripts

- Fixed: the audit trail no longer depends on the `better-sqlite3` install script (blocked by npm 12). Node >= 22.13 falls back to the built-in `node:sqlite`.

## 6.2.0 - 2026-12-23

### Minimal mode: CI and health, faster search (2026-12-23)

- New SDK calls `venira.ci(action)` (status, wait, logs, rerun, cancel, trigger; repo and branch auto-detected) and `venira.health()`.
- Fixed: `raw("health")`, `trace_status`, `read_audit` and `shell_cancel_session` answered `Unknown operation`.
- Content search honors `.gitignore`; ignored files are searched only when nothing else matches.

### `screen_inspect` external OCR (2026-12-23)

- Optional RapidOCR engine with a custom recognition model (`VENIRA_OCR_CONFIG`); falls back to Windows.Media.Ocr. Lone icon glyphs read as Han are dropped, and box coordinates are no longer offset twice.
- Unchanged frames reuse the last result, small changes re-read only the changed region, and `ocr_fallback=auto` skips OCR while the screen is changing a lot.

### Dependencies (2026-12-23)

- Lockfile: `cross-spawn` 7.1.2, `hono` 4.13.26, `semver` patched (Dependabot alerts).

### `screen_inspect` process target and OCR (2026-12-23)

- New `process` (resolve a window by process name; several matches are listed, never guessed) and `list_windows`. Windows only.
- OCR now also merges when accessibility returns fewer than 6 elements, and reads the captured frame instead of the desktop.
- Fixed: the OCR helper called a non-existent .NET API and never ran; rewritten on WinRT.

### `screen_inspect` Chromium / Electron wake (2026-12-23)

- First scan of a `Chrome_*` window now wakes its renderer accessibility tree and rescans until the element count stops growing (max 3 x 400 ms, once per window per worker). Before, Electron apps answered with only Minimize / Maximize / Close. Windows only.

### `screen_act` drag (2026-12-14)

- **New action `drag`**: press the real mouse at `element_id` or `x`/`y`, move in `steps` (default 20, 2-120) after a `hold_ms` pause (default 120, max 3000), release at `to_element_id` or `to_x`/`to_y`. `button` is `left` or `right`. Moves are real `SendInput` mouse-move events with the button held, so apps that need `WM_MOUSEMOVE` while pressed (sliders, canvases, drag and drop) see a normal drag. The button is released in a `finally`, and pressing Escape aborts the move.
- Needs `stealth: "off"`; in `auto` the chain stops with `[screen_stealth_unsupported]`. The stale-ID guard checks both the start and the end element. Windows only: other backends answer `[screen_unsupported]`.
- Approval binding already hashes the whole action list, so a drag chain gets its own approval subject.

### Screen v3 - background capture, stale-ID guard, stealth act (2026-12-05)

- **`screen_inspect` `hwnd`**: capture one window directly with `PrintWindow(PW_RENDERFULLCONTENT)`,
  so a window that is covered by another one still shows its own controls. A minimized window is
  restored with `SW_SHOWNOACTIVATE` (never focused) and minimized again right after the capture.
  Chromium / Electron surfaces come back blank; the engine detects that and falls back to the
  desktop region with a `window_capture_fallback` warning instead of returning a wrong picture.
- **`screen_act` `snap_id`**: every `screen_inspect` returns a `snap_id`. Quote it in the next
  `screen_act` and the guard checks, before each element-targeted action, that the control under
  the click point is still the same one (accessibility id, label, role). A mismatch stops the
  chain with `[screen_stale_element]` instead of clicking the wrong control. The guard fails
  **open** when there is nothing to compare - a false abort would strand the agent.
- **`screen_act` `stealth` (`auto` by default)**: the click path is the accessibility pattern
  only (invoke / toggle / select / value - no mouse, works in the background). A control without
  a pattern stops the chain with `[screen_stealth_unsupported]`, and the mouse is never
  touched in stealth mode. `stealth: "off"` uses the real mouse. The action report names the
  pattern that ran.
- The posted-message and cursor-restore fallbacks were dropped: the apps measured here ignore
  posted mouse messages (a click that does nothing while reporting success), and the
  cursor-restore path still jumps the pointer and takes the focus.
- The UIA automation id now travels with every element, but stays internal: it is never sent to
  the model, only used by the guard. The runtime id is still collected but not used - the
  automation id is the stable identity. New error codes: `screen_stale_element`,
  `screen_window_capture_unsupported`, `screen_act_failed`.
- The Windows worker gained the commands `capture_window`, `probe` and `invoke`. The tier-2 and
  tier-3 commands never shipped: there is no posted-message path and no cursor-restore
  path any more. No npm packages, no new environment variable.

### ASCII Vision v2 bug fixes (2026-12-05)

- **Colors block dedupe + cap**: group elements by their exact (bg, fg) pairing, sort, cap at
  12 pairings with a "…N more suppressed" trailer. A dark theme with 60 near-identical
  controls no longer floods the output.
- **Label span clearing**: framed and unframed element labels clear their grid span before
  writing, so a sibling's earlier text no longer shows through an overlapping box.


### ASCII Vision output format v2 - box-drawing, #ID labels, compact Colors block (2026-12-05)

- **Unicode box-drawing** `┌ ─ ┐ │ └ ┘` replaces ASCII `+ - |` for element frames, so border
  glyphs never collide with content characters. Small text-free boxes (< 8x4 cells) collapse
  to a single `[IMG]` token instead of a noisy edge cluster.
- **`#ID` labels embedded in-grid**, shape-coded by control role: button/link
  `[#1 text]`, input/textbox `(#2 text)`, checkbox/radio `[x] #3 text` / `[ ] #3 text`,
  other `#4 text`. Labels truncate by display width (CJK=2, Vietnamese/ASCII=1) so columns
  never shift.
- **Coordinate ruler** (0..9, top + left) is drawn only in the no-UIA fallback (OCR/canvas).
- **Compact `Colors` block** appended under the grid: a `Base:` line (dominant screen bg + fg)
  plus one line per element whose bg OR fg differs from Base by > 30 RGB distance
  (`#6: bg:#DC2626 fg:#FFFFFF`). Default-styled controls are omitted to save tokens.
  fg is sampled over the element's inner 50% (skips the bg-matching border ring).
- Verified against the spec example: red delete `#DC2626/#FFFFFF`, blue primary
  `#2563EB/#FFFFFF`, active tab `#1D4ED8` all surface correctly; a default search box is
  correctly filtered out.


### ASCII Vision for text-only models (2026-12-04)

- **screen_inspect `ascii: true`** (or `VENIRA_TEXT_ONLY_VISION=1`): render the frame as a
  structured character grid instead of the JPEG image block, so text-only models can "see"
  a UI or a game frame for ~1,300-2,000 tokens. Pure TypeScript, zero packages.
  - `ascii_art`: the multi-line grid. Colors are never inside it - every line has the same
    display width so columns stay aligned.
  - `grid_meta`: cols/rows, pixel scale, and `elements_map` (per-element click point +
    fg/bg #RRGGBB; bg sampled from a 2px ring inside the border, fg the max-contrast inner
    pixel).
  - `color_regions`: up to 8 dominant non-element color clusters (flood-fill, RGB distance
    < 35) for graphic/game areas, each with hex + grid bbox + percent.
- **New args**: `ascii` (flag01), `ascii_width` (60..160, default 100), `edge_threshold`
  (0..255, default 48), `include_colors` (flag01, default true), `image_path` (workspace-locked
  local image decode: PNG everywhere, JPG/BMP Windows-only via WIC, else
  [screen_unsupported_image]).
- **Pipeline** (tools/screenshot.ts `asciiRender`): area-averaged downsample (stride-sampled,
  O(cols*rows*64)) -> 3x3 Sobel edges with 4-orientation chars + 8-level shade fallback ->
  z-ordered element boxes/labels (display-width truncation, CJK-aware) -> hex color
  extraction + flood-fill color regions. 1080p render p50 < 5 ms.
- **env**: `VENIRA_TEXT_ONLY_VISION` registered in ENV_REGISTRY + README env table.
- Schema budget: minimal/default/expert ceilings raised for the new args.


### Screen tools: diff_elements, wait_for, ocr_fallback, hermetic js-executor tests (2026-12-04)

- **screen_inspect `diff_elements`: true** — returns only the added / changed / removed elements
  against the previous capture of the same target (per-target baseline, keyed by window title or
  monitor index; a moved box counts as "changed"). First call of a target is the baseline
  (`diff_baseline: true`, full `elements` list); later calls return the delta in `diff` and an
  empty `elements` array. Baselines are kept for at most 8 targets; the session is cleared by
  `resetScreenSession`.
- **screen_act `wait_for` macro action** — `{type: "wait_for", label, timeout_ms?, poll_ms?}` polls
  the accessibility tree until an element whose label contains the given text appears (default
  10 s, poll 500 ms, up to 60 s). Success reports the matched element; timeout returns
  `[screen_wait_timeout]` with the last-seen elements so the model can retry or fall back to an
  OCR / edge-detector capture.
- **screen_inspect `ocr_fallback` (auto | on | off)** — Windows.Media.Ocr text detection for
  UIA-blind screens (games, custom-rendered UIs, accessibility off). `auto` (default) runs OCR
  only when the accessibility tree found nothing; `on` always merges OCR lines; `off` disables.
  OCR runs in a short-lived helper process (reflection-only C# compiled at first use) so an
  unavailable host never hangs the persistent worker; the result degrades to an
  `ocr_unavailable` warning and the capture falls back to the accessibility / edge detector.
- **Fix** the Windows screen worker never settling its start-up promise (a lost `resolve()`
  call made every first `screen_inspect` / `screen_act` call hang forever); OCR gating now
  probes lazily and memoizes the answer instead of rejecting at worker start.
- **Fix** the `VENIRA_*` environment leak in `scripts/test-js-executor.ts` (the test now imports
  `./clean-env.js` first and builds a hermetic child environment).


### Added - screen tools

- `screen_inspect` / `screen_act`: zero-dependency screen capture and control (`tools/screenshot.ts`).
- `screen_act` approval follows the security profile (`lib/screen-policy.ts`), no new env variable. `npm run test:screen-policy`.
- `VENIRA_TOOL_MODE=minimal` now advertises **3** tools (`execute_js`, `shell_status`, `screen_inspect`): the model receives the screenshot as a real image block next to the JSON envelope and element map. Minimal budget ceiling 8 347 B -> 10 621 B (+2.3 KB). `raw("screen_inspect")` in `execute_js` still returns the JSON map only; `screen_act` stays behind `raw`.
- `screen_inspect` / `screen_act` take `include_image` (default `true`); `false` returns the text-only element map - no image block, no base64 in context. Minimal budget ceiling 10 621 B -> 11 019 B.

### Added - audit attribution (`parent_call_id`) + tool-mode benchmark (Phase 4/5)

- `project_tool_audit` gained `parent_call_id` (additive migration in `lib/audit-store.ts`): every op an `execute_js` snippet runs records the snippet's envelope `request_id`, so `read_audit { parent_call_id }` returns that script's command tree. The id is propagated with `AsyncLocalStorage` (`lib/audit-context.ts`) around the bridge dispatch and sent in the corehost envelope - never guessed by the corehost.
- Hash chain versioned in `lib/audit-hash.ts` (v3 payload hashes `parent_call_id`; prefixes `h2:`/`s2:`). Rows written before the migration keep verifying with their own v2 payload (`h1:`/`s1:`), so a mixed DB verifies end to end; tampering with `parent_call_id` breaks the chain.
- `read_audit` filters by `parent_call_id` and echoes it on each row; the schema descriptions were re-trimmed so the `default`/`expert` budget does not move (`read_audit` 1 767 B, totals 53 221 / 72 417 B under the unchanged ceilings).
- New `scripts/bench-modes.ts` (`npm run bench:modes`, also embedded in `npm run bench:mcp`): the same five-file read → edit → shell task in `default`, `core` and `minimal`, measured end to end. Result on 2026-11-24: **~22 632 / ~16 500 / ~2 893 estimated context tokens** (bytes / 4). Recorded in `benchmarks.md` section 7, `BENCHMARK-2026-11-24.md`/`.json` and the README mode section.
- Tests: `test:audit-verify` now pins v2/v3 coexistence and `parent_call_id` authentication; `test:sdk-integration` pins the script→row tree through the real `read_audit`.

### Added - tool mode `minimal` (one door)

- `VENIRA_TOOL_MODE=minimal` advertises exactly **2** tools: `execute_js` and `shell_status` (~2 737 B of schema, ~685 tokens) against 31 tools / 53 226 B for `default` - about 19x smaller on every prompt. Like `core` it is an allowlist (`MINIMAL_TOOLS` in `tools/project-tool-mode.ts`).
- The mode is read from the env **and** from `venira.config.json` (`"toolMode"`), env wins; the canonical list lives in `lib/tool-mode-names.ts` (dependency-free, so `lib/workspace.ts` and the tool layer agree without an import cycle).
- In this mode `shell_cancel` is not advertised: its action is folded into `shell_status` as `action="cancel"` + `kill_key` (the kill key still proves the caller started the run). The other modes keep the two tools apart, so their schema and budget do not move.
- `execute_js` gate: in `minimal` an operator who set nothing gets `semi-auto` (`ask` under the `strict` profile) instead of the server default `off` - otherwise the only door would be hidden. An explicit `VENIRA_JS_EXEC_MODE=off` is still respected.
- Budget: `scripts/schema-budget.json` gained a `minimal` row; `npm run test:minimal-mode` (12 checks) is part of `npm run verify`.

### Added - JS SDK + internal dispatcher (one-door mode, Phase 0/2/3 of ROADMAP_MINIMAL_MODE.md)

- **Bridge IPC, architecture (A)**: the `execute_js` child process gets a frozen `venira` global; every SDK call runs the REAL tool pipeline in the parent (tool policy, caches, corehost, SQLite audit) and answers with the same JSON envelope. Channel is the Node **stdio "ipc"** entry - an fd-3 pipe was measured to deadlock child exit on Windows (pending overlapped read survives `process.exit(0)`), so it was rejected.
- **Internal dispatcher** (`sdkDispatch` in `tools/project.ts`): op-level ops go through `runOne` (identical policy/audit), dedicated runners stay for `shell_run` (approval + elicitation), `memory`, `create`, `outline_symbol`, `diff_files`, `symbol_references`, `snapshot`; multi-file `read_file requests[]` / `edit_file edits[]` run the atomic batch runners. `execute_js` and `workspace_switch` are refused (`SDK_BRIDGE_OPS` allowlist).
- **`.d.ts` contract + example + `venira.help()` + minimal INSTRUCTIONS from ONE registry** (`lib/sdk-registry.ts`, no hand-maintained copy): the contract block is injected into the `execute_js` description ONLY in mode `minimal` (default/expert byte-identical, pinned by tests); `minimalInstructions()` replaces the per-tool decision tree there (R6).
- **Error contract**: `ok:false` envelopes are values (a failed item does not kill the batch); `approval_required`/`approval_invalid`/`command_denied` throw `VeniraPolicyError` carrying `e.envelope` (with `data.approval`); wrong argument types throw the exact expected signature; unknown/blocked ops throw `[invalid_request]`.
- Tests: `npm run test:sdk-bridge` (19 checks: registry pin, e2e bridge, normalization, policy stops, description injection) and `npm run test:sdk-integration` (real wiring through `registerProjectTools` + CoreHost + audit: one-turn chain `snapshot -> search -> read -> edit -> re-read`, `path_escape` as value, `command_denied` halt). Both are part of `npm run verify`. Budget: `minimal` 2 737 B -> 7 588 B (contract in description); `default`/`expert` unchanged.

## 6.1.0 - 2026-11-23

### Changed - snapshot retention + megabyte-based size variables

- `VENIRA_SNAPSHOT_KEEP` default 20 -> 100 checkpoints kept per project.
- `VENIRA_SNAPSHOT_MAX_FILE_BYTES` (raw bytes) is renamed to `VENIRA_SNAPSHOT_MAX_FILE_MB` (megabytes). Default 100 MB (was 32 MB = 33554432 bytes).
- `VENIRA_SNAPSHOT_MAX_BYTES` (raw bytes) is renamed to `VENIRA_SNAPSHOT_MAX_MB` (megabytes). Default 1024 MB = 1 GB (was 512 MB = 536870912 bytes).
- The old byte-unit names are removed, not aliased: a raw byte value silently read as MB would scale the cap by 1024^2. Setting one prints a startup warning (`removed_var`) with the exact replacement (env-registry.ts `removed()` entries).
- Parsing lives in `lib/snapshot-store.ts` (`envMb()`); the exported constants `MAX_FILE_BYTES` / `MAX_TOTAL_BYTES` stay byte-valued for the walk/compare code.
- Docs: README env table rows updated.

## 6.0.1 - 2026-11-23

### Fixed - CI on windows/macos runners

- JS search fallback ignored `whole_word` when `regex` was left at its default (on): `search { query: "parse", whole_word: 1 }` returned `parseThing` lines. The walker now word-bounds every regex match, matching `rg -w` semantics. This was the only failure on the `windows` matrix.
- The GNU grep backstop returned a silent empty result on macOS runners: BSD grep parsed to zero records while exiting 0 (e.g. literal `compute_stats(` found nothing next to `compute_stats()`). The backstop is now Linux-only; darwin falls through to ripgrep or the JS walker.
- Repro env for the fallback path: `VENIRA_USE_RIPGREP=0 VENIRA_USE_GREP=0 npm run verify` (554/554 pass).

### Added - README badges

- CI, Pages, npm version and license badges at the top of the README.

## 6.0.0 - 2026-11-23

### Breaking

- `VENIRA_WORKSPACE_ROOTS` is removed (no alias); use `VENIRA_WORKSPACE` (see below). This is why the release is a major bump.

### Fixed - unescaped quotes in the `workspace_switch_denied` message

- The error text in `lib/corehost.ts` and `lib/workspace.ts` contained `VENIRA_WORKSPACE="/path/one;/path/two"` with unescaped double quotes inside a double-quoted string. That ended the string early and Node refused to load `dist/lib/corehost.js` (`SyntaxError: Invalid regular expression flags`). The example now has no quotes.

### Changed - verify budget

- `TOOL_SCHEMA_MAX_BYTES` (`scripts/verify/core.ts`) 6200 -> 7116: the 5.1.0 `git action=push` options grew the `git` schema past the old ceiling; `schema-budget.json` was already re-based, this constant was not.

### Added - `memory` optimistic lock (`if_version`)

- `memory action=read` now returns a `version` (first 12 hex of the note's sha256; `"new"` while no note exists). `action=write` accepts an optional `if_version`: when it does not match the current note, nothing is written and the call fails with `conflict` (message names the current version; re-read, merge, write again). A successful write returns the new `version`, so consecutive writes need no re-read.
- Without `if_version` the old overwrite behaviour is kept (older clients, the Venira app); the result carries a hint to pass it when an existing note was replaced.
- Why: `write` replaces the whole note, so a session that wrote after another one silently erased its edits (happened on 2026-11-23). No `append`/`replace` actions on purpose (schema budget).
- Schema budget: `memory` 1125 -> 1359 B (expert 72188 -> 72422 B, default 52992 -> 53226 B), raised deliberately with `--update --allow-increase`.
- Docs: `TOOL_DOCS.memory`, README `memory` row, `ROADMAP_TOOLS.md` phase 13. Tests: `test:memory` 24 -> 37 checks.

### Changed - one workspace variable (`VENIRA_WORKSPACE`)

- The workspace axis has a single variable: `VENIRA_WORKSPACE`. It accepts absolute paths separated by `,` or `;`; the **first** entry is the workspace root (where every path resolves) and every entry is a root `switch_workspace` may reach under `strict`/`balanced`.
- `VENIRA_WORKSPACE_ROOTS` is removed (breaking, no alias): it is ignored and warns at startup with the exact replacement. Migration: `VENIRA_WORKSPACE_ROOTS="C:\\a;D:\\b"` -> `VENIRA_WORKSPACE="C:\\a;D:\\b"`.
- Behavior change: with `VENIRA_WORKSPACE` set, `switch_workspace` is enabled under `strict`/`balanced` and scoped to the listed roots; before, it was locked to the spawn workspace unless `VENIRA_WORKSPACE_ROOTS` was set. Unset `VENIRA_WORKSPACE` still locks switching to the spawn workspace.
- `lib/workspace.ts`: `SPAWN_WORKSPACE` = the first entry, `allowedWorkspaceRoots()` = the listed roots, `workspaceRootsConfigured()` = "is `VENIRA_WORKSPACE` set". `lib/snapshots.ts` compares a checkpoint's workspace against the resolved root instead of the raw env string. `bin/venira-mcp.js`: `--workspace`/`-w` replaces the root entry and keeps the other roots.
- Docs: README (env table + the `switch_workspace` paragraphs), `ROADMAP_ENV_SLIM.md` phase 2g.
- Tests: `test:workspace-switch` covers the merged list, the root entry, both separators and the removed variable; `test:env-registry` pins the registry kinds and the startup warning.

### Changed - `memory` note cap 6000 -> 10000 bytes

- `MEMORY_MAX_BYTES` (`tools/project-memory.ts`) is now 10 000 bytes, so several agents can share more context in `<workspace>/.venira/memory.md`. Writes over the cap are still refused with the same `invalid_request` and hint.
- `lib/output.ts`: the `memory` kind is never previewed in `VENIRA_OUTPUT_MODE=compact`. The old 6000-byte cap was chosen to stay under the 8 KiB compact threshold; at 10 KB a note would have been cut on `read`. The kind is bounded by the cap, so it cannot grow unchecked.
- Docs: the "max 6000 bytes" wording is now 10000 in the tool description (`tools/project-docs.ts`), the `content` parameter (`tools/project-register-ops.ts`, also dropped the word "new" to stay inside the schema budget) and the README `memory` row. The 5.1.0-era entries below keep the historical 6000.
- Schema budget: `memory` stays under its ceiling; ceilings ratcheted down with `--update`.
- Tests: `test:memory` now runs with `VENIRA_OUTPUT_MODE=compact` and +2 checks (cap is 10000; a note at the cap reads back whole and not `trimmed`).
- Note: a running MCP server keeps the old cap until it is rebuilt (`npm run build`) and restarted.

## 5.1.0 - 2026-11-22

### Added - `git action=push`

- `git` gains `action=push`: pushes ONE local branch (`ref`, default the checked-out branch) to a configured remote **name** (`remote`, default the branch's own remote, else `origin`, else the only remote). Options: `set_upstream` (`-u`), `tags` (`--tags`), `dry_run`. Corehost op `git_push` (`opGitPush` in `lib/corehost-git.ts`).
- Safety: remotes are names only (URLs and option-like values are refused); no force of any kind, no branch deletion, no `--all`/`--mirror` (those stay in `shell_run`, where the shell policy asks for approval); refused under `VENIRA_SECURITY_PROFILE=strict` (pushes need approval there); credentials only from the user's git config, never prompted (`GIT_TERMINAL_PROMPT=0`, ssh `BatchMode=yes` unless `GIT_SSH_COMMAND` is set); 120 s timeout; URL credentials are redacted from output. Audited `reason` like other mutations; tool annotation `openWorldHint: true`.
- Output: `{remote, branch, pushed, up_to_date, dry_run, set_upstream, tags, updates[] {flag, ref, status, summary}}` parsed from `git push --porcelain`. Errors: rejected/non-fast-forward -> `conflict`, missing credentials -> `invalid_request` with a hint, unreachable remote -> `network_error`, hang -> `timeout`.
- `lib/git-local.ts`: `runGit` gained `timeoutMs` (resolves exitCode 124) and `env`.
- Schema budget: the `git` schema grew 6154 -> 7189 B for the push options (expert 72190 B, default 52994 B); `scripts/schema-budget.json` raised deliberately (`--update --allow-increase`).
- Tests: `test:git-local` +10 checks against a local bare remote (dry run, `-u`, up-to-date, URL refusal, non-fast-forward, no force, strict refusal, detached HEAD, porcelain parser/redaction).

### Changed - `switch_workspace` joins the `core` allowlist

- `CORE_TOOLS` (`tools/project-tool-mode.ts`) now includes `switch_workspace`, so small-model / restricted-context clients that spawn the server once (Claude Desktop, Cowork) can follow the user to another project folder without a restart. Core is now **18** tools (17 with `VENIRA_JS_EXEC_MODE=off`); default 31 and expert 44 are unchanged because the tool was already registered there. Behaviour is unchanged and still scoped by `VENIRA_SECURITY_PROFILE` (`trusted`/`off`: any existing directory; `strict`/`balanced`: only `VENIRA_WORKSPACE_ROOTS`).
- Docs: README (intro, mode table, `VENIRA_TOOL_MODE` row — the stale 23/39/52 counts there are now 18/31/44), `AGENTS.md`, `GEMINI.md`, `ROADMAP_TOOLS.md` (the "no push" wording now points to `git action=push`), and the README `git` row/paragraph now document `action=push`.
- Tests: `test:tool-schema` pins `switch_workspace` in the core allowlist.

## 5.0.0 - 2026-11-22

### Changed - search batch validation and partial results

- `search` now rejects mixing `searches[]` with top-level `query`, `queries`, `files_hint`, or `kind`; the query schema explicitly says to use one mode.
- `core` omits advanced `queries[]` and `files_hint` from the search schema. Search batch steps expose `content`/`glob` (legacy `grep`/`rg` aliases remain accepted), isolate per-step arguments, reject `glob` on path-glob steps, and run at most four searches concurrently.
- Partial search and `read_file requests[]` results no longer set MCP `isError` unless every item fails, so clients can retain successful item content.

### Search regex and batch operations

- `search` now treats content patterns as regex by default; set `regex=false` for exact text. Engine selection stays automatic.
- Added optional `searches[]` for up to 8 independent `grep`, `rg`, or path `glob` operations, each with its own pattern and scope. Single-query calls remain available.
- Fixed directory-name searches and file-scoped file-name searches. The JS fallback now ranks a bounded set before applying `limit`; regex validation covers `files_only` and invalid-pattern hints recommend `regex=false`. GNU grep uses PCRE for common regex escapes and rejects non-clean exits (including code 2) so the JS walker can take over.

### Breaking - `change_impact` tool removed entirely

- **`change_impact` is gone** — the MCP surface now has `dependency_graph` (structure) and `symbol_references` (usages) only. Removed: tool registration (`tools/project-register-codeintel.ts`), handler (`opChangeImpact` in `lib/corehost.ts`), `buildChangeImpact` in `lib/dependency-graph.ts` (shared `buildDependencyGraph` untouched), `TOOL_DOCS.change_impact`, `corehost-search` comment reference, `project-request.ts` special-case, and all verify-suite checks (`consistency.ts` seed section, `dependency-impact.ts` impact checks; `shell-env-audit.ts` default-mode expectation).
- **Docs corrected against reality**: the README/check-docs/doctor pinned counts of default 39 / expert 52 that no longer matched the registered tools (actual with JS exec on is default **31**, expert **44**, core **17**; with `VENIRA_JS_EXEC_MODE=off`: 30/43/16 — every extra schema byte is on every prompt, so the stale numbers matter). Fixed README (intro + mode table), `scripts/check-docs.ts` (EXPECTED_DEFAULT_TOOLS=31/EXPECTED_EXPERT_TOOLS=44), `scripts/doctor.ts` (JS-off expectedTools=43), `scripts/schema-budget.json` (entry dropped) and the git-merge changelog bullet. Measured via a temporary stdio `listTools` probe per mode (deleted after use).
- **Verification:** `npm run build` passes; `npm run doctor` now passes `tools_count`; `npm run check:docs` passes.


### Breaking - six `git_*` tools merged into one `git` tool

- **One tool, `git`** (used by client plugins as `venira_git`), replacing `git_status`, `git_diff`, `git_log`, `git_branch`, `git_commit`, `git_stash`. Same scope as before: workspace-relative paths, LC_ALL=C porcelain parsing, no pushing ever, audit reason for mutations.
  - `action` (default `status`): `status` | `diff` | `log` | `branch` | `commit` | `stash`.
  - `action=branch` / `action=stash` take `sub` (default `list`): branch `sub` = `list|current|create|switch|delete`; stash `sub` = `push|list|apply|pop|drop|show`. All sibling flags stay as before (`name`, `from`, `include_remote`, `force` for branch; `selector`, `include_untracked` for stash).
  - `message` is now capped at **1000** chars (was 500) for both `git commit -m` and `git stash push -m`.
- The corehost ops (`git_status` … `git_stash`) are unchanged — the merge is schema-surface only.
- `CORE_TOOLS` allowlist: the six entries replaced by `git` (still 17 tools; default 31, expert 44 with JS exec on).
- Docs updated: README (tool table core 17 + single `git` row), AGENTS.md, GEMINI.md, TOOL_DOCS (six entries → one), decision tree in `server.ts`, `scripts/test-tool-schema.ts`, `scripts/schema-budget.json` regenerated with `--update` (ratchet down). CHANGELOG/ROADMAP notes deliberately kept as history.
- Verification: `npm run build`, `test:git-local`, `test:tool-schema`, `test:schema-budget`, `check:docs`.


### Changed - `search` engine chain rg → grep → JS walker + slimmer schema

- **New second engine link.** `opSearch` now runs ripgrep → GNU grep → JS walker: on machines without `rg` (mostly Linux/macOS boxes), a clean `grep` exit serves the `literal_content` path (both normal hits and `files_only`) with the same flag semantics as the rg fast path (IGNORED dirs, include_hidden, glob filters, ranking, `files_only` sorted output, `invert`). Any anomaly — grep missing, spawn error, exit code outside {0,1}, malformed record — falls back to the JS walker; grep can never invent an empty "no matches". Controlled by the new `VENIRA_USE_GREP=1` flag (default on; Windows never has grep on PATH, so it degenerates to rg → JS there).
- **Search schema descriptions slimmed down** (~550 B less, `scripts/schema-budget.json` search entry now 3611 B, ceiling unchanged at 4162 B). Names, defaults and the `invert`/`files_only`/`queries[]` advanced tier are unchanged; only the wording got tighter, plus the tool config speed_profile now names the chain (`rg → grep → JS walker`).
- Tests: `test:tool-schema` (29/29), `test:tool-envelopes`, `test:p2-clarity` (30/30), `test:schema-budget`, `test:env-registry` (56 checks incl. the new flag) all pass. `scripts/smoke.ts` reports `escape NOT blocked — bug!` — pre-existing (unmodified file, fails on HEAD too); the `rg → grep → JS` chain could not be exercised on Windows because no `grep` binary exists here — parity for grep is only guaranteed by code review, not run.


### Breaking - `read_batch` / `edit_batch` merged into `read_file` / `edit_file`; `write_file` create makes folders

- **`read_batch` is gone.** `read_file` is now single **and** multi: pass `requests[]` (max 8 items; each item takes read_file's own arguments: `relative_path`, `start_line`/`end_line`, `ranges[]`, `max_bytes`, `line_numbers`). Each item runs exactly like its own read_file call; a bad item fails only itself, and the envelope answers `status:"partial"` / `ok:false` with `data.responses[]`. `max_response_bytes_per_item` still accepted, range-checked by the handler. `read_file` is registered as a loose object so the hidden key reaches the handler (the SDK strips keys for raw shapes; without that, the per-item budget would be silently lost). Expert/default tool totals ratchet DOWN: expert 80918→76826 B (50 tools), default 61728→57630 B (37 tools); `scripts/schema-budget.json` updated.
- **`edit_batch` is gone.** `edit_file` is now single **and** multi-file: any `edits[]` item may carry its own `relative_path`; the whole call then edits every touched file all-or-nothing, like the former edit_batch (automatic checkpoint, rollback, `rollback_succeeded`). Mixed calls (some items with `relative_path`) are supported. Without per-item paths it is the old single-file behavior. `replace_all` is optional per item (was optional in edit_batch too). `fuzzy` options ride along as before (`VENIRA_EDIT_FUZZY=1`).
- **`write_file` mode=`create` now creates the parent folders too** (create implies `create_dirs=true`), e.g. `venira/file.txt` in one call. `create_dirs` remains as an explicit opt-in for `overwrite`/`append`.
- Envelope `kind` for multi-file edits is now `edit_file`; `read_file` multi-file answers with `status:"partial"` when any item fails.
- Core allowlist: `edit_batch` removed from `CORE_TOOLS` (core stays 22 tools; default 37, expert 50).
- Docs updated: README, AGENTS.md, GEMINI.md, TOOL_DOCS, decision tree in `server.ts`, `plan_read_batch` (returns a `read_file` `requests[]` call). CHANGELOG/ROADMAP notes deliberately kept as history.
- Tests updated: `test:tool-schema` (29), `test:tool-envelopes` (renamed/pointed at the multi-file mode), `test:file-info-missing-ok` (read_file multi-file item isolation), `test:p2-clarity`, `scripts/verify/{core,search,checkpoints-errors}.ts`, `verify` 582 checks expected green.

### Changed - `search` accepts grep -v / grep -l flags
- Two new boolean flags: `invert` (grep -v — lines WITHOUT the match; also applies to `file_name`/`directory_name` and `definition`) and `files_only` (grep -l — only files with at least one match; `hits` are file paths, line numbers/snippets omitted, `total_match_lines` is omitted too). `count_only` is implicitly redundant with `files_only`; `limit` still caps the list.
- Both ripgrep fast path and the JS scanner support both flags; backend parity is pinned by `scripts/verify/search.ts` (3 new checks).
- The JS scanner's phantom trailing empty line (the `""` element after a final `\n`) is no longer treated as a line — fixes over-counting for `invert` (and for file line counts generally).
- `case_sensitive` descriptions claimed "default false" while the code always defaulted to true; both tool `inputSchema` and the `read_batch` search args now document "default true". The 80% usage path is listed first in the schema (reordered: `query`, `relative_path`, `kind`, `glob`, ...; `queries`/`files_hint`/`hybrid` moved to the end, labelled "Advanced (rarely needed)"), `TOOL_DOCS.search.about` and decision-tree step 3 teach `search { query: "foo", kind: "literal_content", relative_path: "src" }`, and `kind`'s "Required unless ..." note was corrected (`literal_content` is the default).
- Commit: 11243d3 covered the edit output slim-down; this entry rides the next release together with it.

### Changed - edit output slimmed down (`edit_file` + `edit_batch`)

Every failed `edit_file` item and every per-item response in `edit_batch` is smaller:
- `mismatch` is numbers only (`line`, `edit_line`, `char_offset`, `chars_off`); `expected_line`, `actual_line` and `detail` (which echoed the agent's own edit text) are gone.
- `buildEditContext` drops `numbered` (duplicate of `context.text`); `header`, `text`, `first_line`, `last_line` remain. The hint keeps pointing at `context.text`.
- Success data is now `{relative_path, action, replacements, sha256_after, verified?, fuzzy_used?}` — `sha256_before` (you already hold read_file's whole-file hash), `verified_sha256` (exact duplicate of `sha256_after`), and the agent's `reason` echoed back are no longer returned. Roughly 142 B/item.
- Docs: `project-docs.ts` `TOOL_DOCS` + `README.md`; tests updated (`scripts/test-p2-clarity.ts`, `scripts/test-edit-verify.ts` asserts the slim contract); `npm run verify` 582 checks, `test:tool-schema` 29/29.

## 4.5.0 - 2026-11-18

### Changed - `core` tool mode is an allowlist of 23 tools
- `VENIRA_TOOL_MODE=core` no longer means "default minus code intelligence" (32 tools). It is now an allowlist (`CORE_TOOLS` in `tools/project-tool-mode.ts`) holding only the must-have tools: `shell_run`, `shell_status`, `shell_cancel`, `execute_js`, `read_file`, `search`, `list_files`, `edit_file`, `edit_batch`, `write_file`, `delete_path`, `snapshot`, `git_status`, `git_diff`, `git_log`, `git_branch`, `git_commit`, `git_stash`, plus the light helpers `recent_files`, `outline_symbol`, `create`, `move_path` and `memory` (about 5.5 KB of schema; core is roughly 36 KB against 61.7 KB for default). Everything else, including tools added later, stays out of `tools/list` until it is listed. `execute_js` is still gated by `VENIRA_JS_EXEC_MODE` (core with it off = 22 tools). `delete_path` stays because shell `rm -rf` / `rd /s` are hard-denied in every mode.
- The setup tools (`detect_harnesses`, `install_self`) live in their own `SETUP_TOOLS` group and join any mode, `core` included, only with `VENIRA_SETUP_TOOLS=1` (core + setup = 25). `default` and `expert` never block them.
- `plan_read_batch`: the `include_search` description was shortened so the `true`/`false` wording stays inside its schema byte budget (1262 B, ceiling 1265 B).
- Tests: `npm run test:tool-schema` (29 checks) asserts every allowlisted tool is a real registered tool, core blocks every other tool and stays inside the default surface, and setup tools join only with `VENIRA_SETUP_TOOLS=1`.
- Docs: README (intro, §4 mode table, env table) and the `check-docs.ts` comment now describe the allowlist.

### Added - `snapshot_unsafe_path` error code
- A checkpoint index that is valid but lists an absolute or `..` file path (written by an older build that allowed roots outside the workspace) is now reported as `snapshot_unsafe_path` instead of `snapshot_corrupt`. It is never restored. `snapshot action=list` shows it in `unreadable[]` with the offending path in `message`; `snapshot action=delete` removes it when its header names this workspace, like `snapshot_corrupt`. A malformed entry (bad sha256, size or mtime) stays `snapshot_corrupt`.
- `lib/output.ts` carries a hint and a next action for the new code.
- Tests: `npm run test:snapshot-lifecycle` (18 checks) covers `..` and absolute paths, restore refusal and delete.

### Changed - unreadable checkpoints can be cleared through the tool
- `snapshot action=list` returns `message` for every `unreadable[]` row, so the cause is visible; `snapshot action=delete` removes an unreadable `snapshot_corrupt` / `snapshot_unsafe_path` index owned by this workspace (`was_unreadable: true`) and resumes blob cleanup. It still refuses another workspace's index (`scope_denied`), unparseable bytes and `snapshot_version_unsupported`.
- `edit_batch` checkpoints are labelled `edit_batch: <paths>` instead of the bare `edit_batch`.

### Changed - boolean flags are advertised as booleans
- `flag01` and `backgroundFlag` advertise `type: boolean` in `tools/list`, and parameter descriptions, README and `AGENTS.md` say `true`/`false`. The parser is unchanged: `1`/`0` and the string spellings are still accepted, so existing clients and prompts keep working. Environment variables keep their `0`/`1` values.
- `scripts/test-tool-schema.ts` asserts the boolean schema (no integer range, no `anyOf`) and the accepted spellings.

## 4.4.0 - 2026-11-14

### Changed - `memory` note lives in the workspace, not the data dir
- The handoff note now lives at `<workspace>/.venira/memory.md` instead of `<data dir>/memory/<workspace name>-<hash of path>.md`. The note travels with the project (it follows `switch_workspace` to whatever the live workspace is), and two projects sharing one data dir no longer share a note.
- Reads fall back to the legacy data-dir note when no workspace note exists (flagged `legacy: true` in the result, with a hint saying the next write moves the note); writes always go to the workspace path and never delete the legacy one.
- `action=read` and `action=write` now report `path` (where the note actually lives).
- `.venira/` is git-ignored in this repo; add it to yours if you do not want the note committed.
- Tests: `npm run test:memory` covers the workspace path, the legacy fallback and the move-on-write (22 checks).

## 4.3.0 - 2026-11-14

### Breaking - workspace switching now follows `VENIRA_SECURITY_PROFILE`; `VENIRA_DYNAMIC_WORKSPACE` removed
- `switch_workspace` (and the core op `project_tool.workspace.switch`) is scoped by `VENIRA_SECURITY_PROFILE`: `trusted` and `off` (or an explicit `VENIRA_UNRESTRICTED=1`) switch to **any existing directory**; `strict`/`balanced` switch only inside `VENIRA_WORKSPACE_ROOTS`, which unset locks switching to the spawn workspace.
- `VENIRA_DYNAMIC_WORKSPACE` is removed from the code, the env registry, the docs and the plugin bundles. Setting it no longer has any effect. `VENIRA_WORKSPACE_ROOTS` keeps working but now narrows `strict`/`balanced` only; it is ignored under `trusted`/`off`.
- The spawn workspace is always a switch target, even after re-rooting away from it.
- `health` reports `server.workspace_switching` as `{ enabled, profile, allowed_roots, unrestricted }`.
- Tests: `npm run test:workspace-switch` covers all four profiles, unrestricted override, links/traversal, and the spawn workspace staying switchable (16 checks).

## 4.2.0 - 2026-11-14

### Added - `get_file_info` `missing_ok` flag (Phase 12 of ROADMAP_TOOLS.md)
- New optional `missing_ok` (0/1, default 0) on `get_file_info`. With `missing_ok=1`, a missing path answers `ok` with `data.exists:false` instead of `[not_found]`; an existing path answers as before plus `data.exists:true`. The flag also works inside `read_batch` items (`readBatchGetFileInfoArgs`), so an existence probe no longer turns the whole batch into `batch_partial_failure`.
- Implemented in the cached executor (`tools/project-executor.ts`): `missing_ok` is stripped before the backend/cache call (cache key unchanged) and only `[not_found]` errors are swallowed; other errors (outside workspace, protected path, ...) stay errors. Default behavior (`missing_ok=0`) is unchanged.
- Tests: `npm run test:file-info-missing-ok` (also part of `verify`). Schema budget ratcheted for the new flag.

## 4.1.0 - 2026-11-14

### Added - `memory` tool (handoff note between AI sessions)
- New tool `memory` (default, core and expert modes; 32/39/52 tools). `action=read` returns the saved note; `action=write` replaces it entirely (overwrite, never append; max 6000 bytes so a read always comes back whole, even in compact output mode).
- One note per workspace, stored as plain markdown at `<data dir>/memory/<workspace name>-<hash of path>.md`; it follows `switch_workspace`. Written atomically (temp file + rename); a refused write (empty or over the cap) keeps the old note.
- Not encrypted and not audit-logged: documented as "no secrets". Server instructions (decision tree item 17) tell the AI to read it after `recent_files` at the start of a task and to write it before finishing.
- Tests: `npm run test:memory` (also part of `verify`). Schema budget ratcheted for the new tool (1112 B).

### Added - `change_impact` `min_confidence` traversal filter
- `min_confidence` (`exact` | `likely` | `possible`, default `likely`) prunes impact edges below the chosen confidence; edges skipped for being name-matching guesses at or above `possible` are counted in `stats.filtered_possible` instead of silently widening the result.

### Changed - `search` reports why it stopped early
- Search results carry `limited_by` (`file_cap` | `match_cap` | `limit`) instead of a bare `complete=false`, and the count-only mode no longer claims `complete=true` when the file-cap truncation applied.

### Changed - `outline_symbol` ignores comments, strings and regex literals
- Symbols are now extracted after stripping comments, strings, template literals, regex literals and Rust lifetimes; brace-noise no longer skews symbol nesting or hides declarations. Depth drift at column-0 declarations is repaired by the next top-level scan, so a malformed earlier symbol cannot shift everything below it. `scripts/test-symbol-extract.ts` (12 checks) locks the Python/Rust/JS/TS rules in place.

### Fixed - `recent_files` index is checked against the disk
- The recent-files index only knows what Venira tools touched, so deleted or externally-edited files lingered with stale size/mtime. Every index candidate is now stat'ed against disk: missing rows are pruned from the index, surviving rows get the real size/mtime and are ranked by it, and the index only answers the request when at least `limit` rows survive the disk check (otherwise it falls through to the filesystem scan).

### Fixed - audit connection no longer fails on a concurrent writer
- The `better-sqlite3` connection used by the audit store now opens with `busy_timeout = 5000`, so a writer holding the lock can no longer make an audit insert fail immediately with `SQLITE_BUSY`.

## 4.0.0 - 2026-11-14

### Breaking - leaner tool envelopes (fewer tokens per call)
- Every envelope dropped elapsed_ms.
- shell_run / shell_status dropped: shell_id (duplicate of run_id), shell, background, foreground, timeout_ms, policy (status only). run_elapsed_ms stayed on shell_status (its only duration is what the P2 contract needs).
- Approval envelopes no longer echo the model's arguments: retry_with.arguments carries only approval_id.
- shell_run keeps: run_id, kill_key (required by shell_cancel), running, exit_code, stdout/stderr[_tail], truncated, dropped_bytes, timed_out, policy, shell_kind, secret_env/shell_path/shell_hint (when present).
- shell_status keeps: run_id, running, exit_code, cancelled, tails, truncated, dropped_bytes, timed_out, run_elapsed_ms.
- Kept deliberately: request_id (needed for read_audit correlation), sha256/text_sha256/sha256_scope (needed for edit_file), shell_kind, policy (14 contract tests).

### Breaking - leaner health output (easier for agents to read)
- health dropped the notice safety paragraph entirely.
- posture findings now carry only id + severity (+ level, summary, fail_closed). The per-finding summary text is gone; warnings stays as a flat list.
- metrics.operations[op] now reports only { count, errors, p95 } (was p50, p95, max, avg, last_ms).
- shells.policy snapshot now reports only { policy, stats } (dropped limits, tracked_runs).
- corehost reports only { running, pid, exe, exe_error, restarts, data_dir }.
- network.github reports only { provider, api, repo, branch, auth, token_origin, error_code }.
- approvals dropped: security_profile_explicit, shell_checks, shell_mode_decides, policy_source, pending_ttl_ms, max_wait_ms.
- secrets dropped the store path. audit dropped path/bytes/session. server dropped pretty.

## 3.0.0 — 2026-11-14

### Breaking — tool time parameters now use seconds
- Time inputs are unified to **seconds** (fractional ok), matching wait_seconds. Env vars (VENIRA_SHELL_MAX_TIMEOUT_MS, VENIRA_GIT_*) and internal/envelope fields keep their ms units.
- shell_status: wait_seconds now accepts up to **300** (was 30).
- shell_run: timeout_ms -> timeout_s (0/unset = 10 min, capped by VENIRA_SHELL_MAX_TIMEOUT_MS); approval_wait_ms -> approval_wait_s (max 45).
- execute_js: timeout_ms -> timeout_s (default 30, max 600); approval_wait_ms -> approval_wait_s (max 45).
- ci_wait: timeout_ms -> timeout_s (default 45, max 110); interval_ms -> interval_s (default 5, min 2, max 15).
- MCP clients sending the ms parameter names must switch to the _s names; no aliases.

## 2.0.0 — 2026-11-14

### Breaking — all tool names dropped the `project_` prefix
- **Every `project_*` tool is renamed to the bare name**: `read_file`, `write_file`, `edit_file`, `search`, `list_files`, `git_status`, `pr_create`, `ci_status`, `shell_run`, `snapshot`, `switch_workspace`, ... (53 tools).
- **No aliases are kept.** MCP clients that called e.g. `venira_project_read_file` (or `mcp__venira__project_read_file`) must switch to `venira_read_file` (`mcp__venira__read_file`).
- Unchanged: operation codes in `runOne` (`search`, `read_file`, ...), the audit table name `project_tool_audit`, the audit dispatch `project_tool.*`, module file names (`tools/project-*.ts`) and internal identifiers — only the exposed tool names (the registry's `tools/list`) changed.
- ~1 850 references updated across `tools/`, `lib/` (schema helpers), `scripts/verify/*` and the docs. Implementation and permissions are byte-for-byte identical.
- Example mappings: `project_read_batch` -> `read_batch`; `project_explain_error` -> `explain_error`; `project_shell_cancel_session` -> `shell_cancel_session`; `project_github_connect` -> `github_connect`.

## 1.24.0 — 2026-11-14

### Changed
- `VENIRA_DYNAMIC_WORKSPACE` now defaults to `"1"` (was `"0"`): `switch_workspace` is available out of the box. stdio clients that spawn the server once (Claude Desktop / Cowork) can follow the active project without any env in the client config. `VENIRA_WORKSPACE_ROOTS` still narrows switching to an allowlist; `VENIRA_DYNAMIC_WORKSPACE=0` opts back into the spawn-workspace lock. `VENIRA_UNRESTRICTED=1` behaviour is unchanged.
  - Docs updated (README env table + quick reference, `INSTRUCTIONS` step 16, `TOOL_DOCS`, env-registry). `test:workspace-switch` updated (13 checks).
  - `.mcp.json` bundles in the plugin explicitly set `VENIRA_DYNAMIC_WORKSPACE=1` — redundant but deliberate (self-documenting for end users).

## 1.23.0 — 2026-11-14

### Added
- `switch_workspace {root}`: re-roots the workspace at runtime. `root` is an absolute path to an existing directory. Refused with `[workspace_switch_denied]` unless `VENIRA_DYNAMIC_WORKSPACE=1`; when `VENIRA_WORKSPACE_ROOTS` is set the target must resolve inside it (realpath-checked), otherwise **any existing directory** may be chosen — the opt-in stdio clients that cannot respawn the server per project (e.g. Claude Desktop) need. `VENIRA_UNRESTRICTED=1` also permits any existing directory.
  - All file-tool path guards (`toHostPath` / `resolveWithin`) and the audit `workspace` column follow the new root; the read/list/search/recent/info/negative caches and the import graph cache are invalidated on a successful switch (the tools-layer LRU included). Shell runs keep their cwd and are not affected.
  - `health` already reported `server.workspace_switching` (`enabled`, `allowed_roots`); unchanged.
  - The gated core op `project_tool.workspace.switch` now delegates to the same implementation as the tool (one code path, one audit shape).
  - `INSTRUCTIONS` gained a pointer to the tool (step 16).
  - Tool counts: default 37 -> 38, expert 50 -> 51 (39 / 52 with `VENIRA_JS_EXEC_MODE` on). `tools/list`: expert 83661 -> 84794 B, default 63851 -> 64984 B (+1133 B each, `scripts/schema-budget.json` ceilings re-based on purpose).
  - Tests: `test:workspace-switch` gained 3 checks for the un-allowlisted dynamic mode (12 total); `test:tool-schema` and `test:schema-budget` register the new tool like the rest.

### Changed
- `VENIRA_DYNAMIC_WORKSPACE=1` with `VENIRA_WORKSPACE_ROOTS` unset now allows switching the workspace to **any existing directory** (previously: only the spawn workspace itself was allowed, which made dynamic switching useless without an allowlist). Set `VENIRA_WORKSPACE_ROOTS` to narrow it back to an allowlist; switching stays refused entirely while `VENIRA_DYNAMIC_WORKSPACE` is unset, exactly as before.

## 1.22.0 — 2026-11-13

### Added
- `move_path` and `copy_path` (`ROADMAP_TOOLS.md`, phase 1). Renaming, relocating and duplicating files no longer needs `shell_run`.
  - `move_path {from, to, overwrite?, create_dirs?}`: moves or renames a file or directory. `overwrite=1` replaces an existing target **file** (never a directory); `create_dirs` defaults to 1. A cross-volume move falls back to copy + remove. On Windows a change of letter case only (`Foo.ts` -> `foo.ts`) is allowed.
  - `copy_path {from, to, recursive?, overwrite?, create_dirs?}`: copies a file, or a directory with `recursive=1`. Symbolic links and protected files inside a directory are skipped and counted (`skipped_symlinks`, `skipped_protected`).
  - Both refuse the workspace root as source, a directory into itself, protected paths and paths outside the workspace; a missing source is `[not_found]`, an existing target without `overwrite` is `[conflict]`. Both need an audit `reason` (auto-generated unless `VENIRA_SECURITY_PROFILE=strict`) and invalidate the read/list/search caches for both paths.
  - Tool counts: default 27 -> 29, expert 40 -> 42 (30 / 43 with `VENIRA_JS_EXEC_MODE` on). `tools/list`: expert 69293 -> 72381 B, default 49483 -> 52571 B (+3088 B each, ceilings re-based on purpose).
  - Tests: new `test:move-copy` (15 checks), wired into `npm run verify`.
- `apply_patch` (`ROADMAP_TOOLS.md`, phase 2). A unified diff spanning multiple files now lands atomically instead of through many `edit_file` calls.
  - `apply_patch {patch, dry_run?, expected_sha256?, reason?}`: parses git-style unified diffs (`diff --git` sections or bare `---`/`+++` pairs, `/dev/null` for created/deleted files, pure renames and renames with hunks). Every file is validated in memory **before anything is written** (paths stay inside the workspace, regular files only, optional per-file `expected_sha256` check); then files are written, or on any failure rolled back from an automatic checkpoint plus manual cleanup of patch-created files (like `edit_batch`). CRLF files keep CRLF endings; a LF patch applies to a CRLF file.
  - The all-or-nothing guarantee has two layers: an in-memory veto (every hunk of every file is dry-applied first) aborts before a single byte is written, and a mid-apply I/O error restores all existing files from the checkpoint and deletes files the patch created. A failed rollback keeps the checkpoint and reports `rollback_succeeded: false` with the `snapshot_id`.
  - `dry_run=1` validates against the current files and reports `files[]` `{action, relative_path, hunks, bytes}` and `added/modified/deleted/renamed` counts; it writes nothing and is not audited (like `shell_status`), and needs no `reason`.
  - Results report per-file `action` (`added|modified|deleted|renamed`), `bytes`, `hunks`, `sha256_after`; a mismatching hunk fails with `[stale_content]` and `data.nearest_context` lines for the file and hunk that failed.
  - Tool counts: default 29 -> 30, expert 42 -> 43 (31 / 44 with `VENIRA_JS_EXEC_MODE` on). `tools/list`: expert 72381 -> 74404 B, default 52571 -> 54594 B (+2023 B each, ceilings re-based on purpose); `scripts/verify/core.ts` `DEFAULT_TOOL_LIST_MAX_BYTES` 50000 -> 53000 to match (its JS-off default measure is 52967 B).
  - Tests: new `test:apply-patch` (23 checks: create/modify/delete/rename, rename with hunks, CRLF/LF handling both ways, multi-file atomicity (nothing is written when one hunk fails), `expected_sha256` guard, malformed patch refusals, binary (non-UTF-8) file refusal, out-of-workspace and absolute paths, dry_run), wired into `npm run verify`.
- `git_status`, `git_diff`, `git_log` (blame via `blame=1`), `git_branch`, `git_commit`, `git_stash` (`ROADMAP_TOOLS.md`, phase 3). Local worktree git is parsed and locale-independent (`LC_ALL=C`, NUL-separated porcelain v2); push is never performed by these tools.
  - `git_status {paths?}`: branch/detached, upstream (+ `upstream_gone`), ahead/behind, per-file `{path, old_path?, staged, unstaged, untracked, unmerged, kind, status, index_status, worktree_status}` plus `counts` and a `clean` flag; `paths[]` limits the result.
  - `git_diff {staged?, paths?, context_lines?, include_patch?, max_bytes?}`: per-file `action` (`added|modified|deleted|renamed`) with parsed `hunks[]` (`old_start/old_lines`, `new_start/new_lines`, `section`), `counts`, `patch_bytes`; `include_patch=1` adds the unified text, byte-capped at `max_bytes` (`patch_truncated` when cut).
  - `git_log {ref?, limit?, paths?, author?, grep?}`: commits `{sha, short_sha, author, email, authored_at, committer, committed_at, subject, body}`; `blame=1` with `path` switches to per-line blame (`line, commit, author, authored_at, summary, prev_sha, prev_path`), capped by `max_lines`.
  - `git_branch {action=list|current|create|switch|delete, name?, from?, include_remote?, force?}`: `list` reports `current`, `branches[] {name, current, commit, short_sha, upstream, track, remote}`; `create`/`switch`/`delete` report `created`/`switched`/`deleted`; duplicate name gives `[conflict]`, missing branch gives `[not_found]`.
  - `git_commit {message, paths?, allow_empty?, amend?}`: stages `paths[]` first, otherwise commits what is already staged; refuses a commit with no staged changes (`invalid_request`, pass `allow_empty=1`); reports `sha`, `short_sha`, `files_changed`, `files`, `amend`.
  - `git_stash {action=push|list|apply|pop|drop|show, selector?, paths?, message?, include_untracked?}`: push stashes staged+unstaged tracked changes (`-u` with `include_untracked=1`); `list`/`show` are read-only; apply/pop/drop take `stash@{N}` (an invalid selector is `invalid_request`).
  - Read-only git runs without a `reason` (`status`, `diff`, `log`/blame, `git_branch` list/current, `git_stash` list/show); mutating calls require the audited `reason` path, and worktree-wide mutations invalidate the whole cache.
  - Local git runs only against the workspace **repository root** (`git rev-parse --show-toplevel`; compared by device/inode on Windows); paths stay workspace-relative and are passed after `--`; refs/branch names with a leading dash are rejected.
  - Tool counts: default 30 -> 36, expert 43 -> 49 (37 / 50 with `VENIRA_JS_EXEC_MODE` on). `tools/list`: expert 74404 -> 83661 B, default 54594 -> 63851 B; `scripts/schema-budget.json` ceilings re-based on purpose; `scripts/verify/core.ts` `DEFAULT_TOOL_LIST_MAX_BYTES` 53000 -> 63000 and `EXPERT_TOOL_LIST_MAX_BYTES` 72000 -> 85000 to match (JS-off measures ~62200 / ~82000 B).
  - Tests: new `test:git-local` (20 checks: init/clean/untracked/staged-rename-with-old_path status parsing, paths filter, staged+worktree diff hunks, log author+grep filters, blame mode, branch create/list/switch/delete round trip + duplicate-conflict and missing-branch, commit with explicit paths / nothing-to-commit refusal / allow_empty, stash push/list/show/pop round trip, no-op push, invalid selector, out-of-workspace path refusal), wired into `npm run verify`.

### Changed
- Tool-surface selection is consolidated into one variable: `VENIRA_TOOL_MODE` (breaking). `VENIRA_PROFILE` is removed; `VENIRA_TOOL_MODE` now accepts `core` | `default` | `expert`. `core` = the `default` set minus the code-intelligence tools (`execute_js`, `outline_symbol`, `diff_files`, `symbol_references`, `recent_files`, `dependency_graph`, `change_impact`) — the small-model/restricted-context preset; the README had documented only 5 of these 7. Setting `VENIRA_PROFILE` now logs a startup warning (`removed_var`) and is ignored. Tool counts: core **29**, default **36**, expert **49**.
- `VENIRA_SECURITY_PROFILE=open` is removed; it was merged into `off` (breaking-ish, with an escape hatch). `off` now means full trust: shell checks off (hard-deny included), `VENIRA_UNRESTRICTED=1` and `VENIRA_JS_EXEC_MODE=auto` as defaults for variables left unset (an explicit value always wins). Setting `open` prints a one-time note and behaves as `off`. The deliberate opt-ins (`VENIRA_SHELL_OVERRIDES`, `VENIRA_ALLOW_SELF_INSTALL`, `VENIRA_SECRET_KEYCHAIN`) are not implied.
- Routine git runs without an approval in `balanced`/`permissive`/`off` (`balanced`: routine git allow): `status`, `diff`, `log`, `show`, `add`, `rm`, `commit`, `fetch`, `pull`, `clone`, `init`, `merge`, `rebase`, `cherry-pick`, `revert`, `tag`, `branch` (local create/switch), `reset` without `--hard`/`--keep` (case-insensitive), `checkout`, `switch`, `stash push/apply/pop` and the read-only queries. `git push` is allowed only when it is a plain fast-forward publish: publish flags (`-u`/`--set-upstream`, `--follow-tags`, `--tags`, `--atomic`, `--dry-run`, `-v`/`-q`, `--progress`, `--porcelain`), a named remote and plain refs. Force (`-f`, `+ref`, `--force-with-lease`), delete (`:ref`, `--delete`), `--mirror`/`--prune`/`--no-verify`/`--exec`/`--repo`, URLs/`user@host:` remotes and any other push still require approval (`git_history_rewrite`).
- `VENIRA_SHELL_OVERRIDES=ALLOW_GIT_PUSH` is removed (breaking): only `ALLOW_ENV_READ` remains. Unknown names fail closed with `[config_invalid] VENIRA_SHELL_OVERRIDES accepts only: ALLOW_ENV_READ`. Update any client config that still sets it (the push path needs no override anymore).
- Registry: `VENIRA_SECURITY_PROFILE` choices narrowed to `strict|balanced|trusted|off`; the `open` alias still resolves to `off` (with a one-time stderr note) via `checkEnvironment`; `git_history_rewrite` narrowed to dangerous pushes and non-push history rewrites, `balanced.local_dev` covers routine git instead of just branch/stash.
- Security/behaviour flags consolidated around `VENIRA_SHELL_MODE` and `VENIRA_PERMISSION_MODE` (breaking). Removed, no alias, with registry `removed` warnings: `VENIRA_SHELL_EXIT_EARLY` (always on), `VENIRA_SHELL_TIMEOUT_POLICY` (always `hard` — kill the process tree; `soft` is gone), `VENIRA_SHELL_ENV_PASS_ALL` (full host env in `off`/`permissive` only), `VENIRA_SHELL_ELICIT` (elicitation = `balanced`: every ask-rule prompt; `strict` never prompts; `off` bypasses), `VENIRA_SECRET_ALLOW_REVEAL` (reveal only in `off`/`permissive`), `VENIRA_AUDIT_FAST` (always on), `VENIRA_CACHE_ALL` (alias of `VENIRA_CACHE`; gone, `VENIRA_CACHE` remains), `VENIRA_TRACE` (tracing always on; `VENIRA_TRACE_FILE` still opts into a rotating file). `VENIRA_JS_EXEC_APPROVAL`'s successor behaviour moved into `VENIRA_PERMISSION_MODE`: `allow_all` (the default) skips the `ask`-mode approval prompt; any other value keeps it. Network access is now always open in every mode, including contained JS exec; the egress guard was removed. Reality note added at release time: in `permissive`, elicitation is reserved for the always-ask `command_substitution`, hard-deny commands (`ask.deny.*`) and `secret_env`; ordinary ask-rule commands run without a prompt (see the 2f entries for the current routine-git behavior).
- Docs: the README environment reference now covers **every** supported `VENIRA_*` variable. The environment table lists the three shell caps (`VENIRA_SHELL_TAIL_MAX` — characters kept in a shell run's stdout/stderr tail; `VENIRA_SHELL_MAX_OUTPUT_BYTES`; `VENIRA_SHELL_MAX_TIMEOUT_MS`), and a new "Advanced tuning knobs (all optional)" table covers the remaining advanced variables (shell caching, ripgrep/cache TTLs, `VENIRA_AUDIT_STRICT` / `VENIRA_AUDIT_KEEP_DAYS`, snapshot size caps, git provider tuning and overrides, `VENIRA_SECRET_KEYCHAIN`, `VENIRA_TRACE_FILE`, workspace switching). The env-registry `documented` flags now match the README tables: every supported variable is `documented: true` (the registry contract — documented, or an explicit reason — is now met everywhere; `NOT_DOC` is gone). Tool/test behaviour is unchanged.
- CI: the `coverage:shell` gate now passes on Linux and macOS, not only on Windows. `lib/shell-invocation.ts` splits its win32 shell resolution into a pure `resolveOnWindows(binary, entries, exists)` with a filesystem-injectable `exists` probe (and a parameterized `pathEntries`), so `test:shell-invocation` covers the WSL / Git Bash / native / unknown classification cross-platform with a fake PATH (8 new checks; 21 total). The exported `resolveShellBinary` signature is unchanged (`platform` / `pathEnv` / `exists` are additive defaults); Windows behaviour is identical. `scripts/coverage-floors.json` is unchanged — the win32-only code is now covered, not exempted.
- CI (verify `consistency.ts`): the harness writes fixture files directly via `fs` (not through the MCP tools), so a dependency-graph cache entry built moments earlier by another verify section hid `.verify-tmp/impact/alpha.ts` from `change_impact` (the 5 s `INDEX_CACHE_TTL_MS` race; Node-24 runners on ubuntu-22/24, macos-24, windows-24 saw the unresolvable seed, Node-20/22 runners did not). The section now calls `cache_clear` with `type: "graph"` before seeding fixtures — deterministic regardless of runner speed.
- CI (Node 20): `test:js-executor` no longer hard-requires a global `WebSocket` (unflagged only in Node 22+); it asserts WebSocket availability when the runtime exposes it and its absence on Node < 22 ("JS executor tests FAILED (2 of 32)" on `ubuntu-latest, 20` and `macos-latest, 20`). Node 20 fails/passes the same elsewhere.

- Fewer variables in a client config (`ROADMAP_ENV_SLIM.md`, phases 1, 2a-2d). Nothing is removed: every old variable still works, an explicitly set variable always beats a preset, and a bad value still fails closed with `[config_invalid]`.
  - README: the examples keep only `VENIRA_WORKSPACE` and `VENIRA_TOOL_MODE`, a "Config recipes" section lists the minimal, trusted and full-trust setups, and no example restates a default (`VENIRA_OUTPUT_MODE=full`, `VENIRA_SECURITY_PROFILE=balanced`).
  - New security profile `open` (`lib/profile-env.ts`, imported first by `server.ts` and `native-adapter.ts`): shell policy off plus `VENIRA_UNRESTRICTED=1`, `VENIRA_PERMISSION_MODE=allow_all`, `VENIRA_JS_EXEC_MODE=auto`, `VENIRA_SHELL_ELICIT=0` and `VENIRA_SHELL_ENV_PASS_ALL=1`, for variables left unset. `VENIRA_SHELL_OVERRIDES`, `VENIRA_ALLOW_SELF_INSTALL`, `VENIRA_SECRET_ALLOW_REVEAL` and `VENIRA_SECRET_KEYCHAIN` are never implied. Posture and doctor report it as full trust.
  - New `VENIRA_CACHE=all|list|search|off` (`lib/cache-mode.ts`, default `all`). `VENIRA_CACHE_ALL`, `VENIRA_CACHE_LIST_ONLY` and `VENIRA_CACHE_SEARCH_ONLY` are aliases and win per variable when set; an unknown mode fails closed.
  - `VENIRA_GITHUB_ALLOW_HTTP` and `VENIRA_GITHUB_API_URL` are deprecated aliases of `VENIRA_GIT_ALLOW_HTTP` and `VENIRA_GIT_API_URL` (the `GIT_*` name already won). Using an old name prints a one-time stderr note (`lib/env-deprecation.ts`); behavior is unchanged.
  - Audit group reviewed and deliberately not merged: `VENIRA_AUDIT_STRICT` (failure policy), `VENIRA_AUDIT_DETAIL` (how much is stored) and `VENIRA_AUDIT_FAST` are different axes. `VENIRA_AUDIT_FAST` has no effect on audit writes (only `health` reports it); its registry text now says so, and it is a candidate for removal in a later breaking release.
  - Tests: `test:env-registry` +9 checks for `VENIRA_CACHE` and the alias notes (54 in total).
- `read_audit` now says what ran and how it ended, not only that it ran. Each job keeps a redacted one-line `args_summary` and `result_summary` (plus `result_bytes`) in a new table `project_tool_audit_detail`, keyed by `request_id`; the hash-chained audit rows are unchanged. `VENIRA_AUDIT_DETAIL` = `off` | `summary` (default) | `full` decides what is stored; `full` also keeps the redacted, size-capped (16 KiB) args and result JSON. Reads follow `VENIRA_OUTPUT_MODE`: compact returns the summaries (default `limit` 15 instead of 50, so it stays under the 8 KiB trim), full adds `args` and `result` per row within a 256 KiB total (`detail_omitted` marks rows left out; pass `request_id` for one job in full). New `request_id` filter. Bulk text (file contents, edit bodies, `value`, tokens) is stored as its length only. Also fixed: the `outcome` filter documented `success`/`failure` but the log stores `succeeded`/`failed`, so it never matched; both spellings are accepted now. Schema grew on purpose (`read_audit` 1549 -> ~1.9 KB), ceilings re-based. Tests: `audit_rows_carry_args_and_result_summary`, `audit_detail_never_holds_secret_value`, `audit_lookup_by_request_id`, `audit_outcome_accepts_documented_words`. Rows written before this change have no detail.
- Setup tools are opt-in (Phase 8 patch 2, `ROADMAP_TOOL_SCHEMA.md`). `detect_harnesses` and `install_self` are only advertised in `tools/list` with `VENIRA_SETUP_TOOLS=1` (default `0`, read at start-up, so restart the server after changing it). They are used once, when wiring Venira into a client, and `npx venira-mcp --install` / `--print-config` do the same from a terminal. `tools/list`: expert 70716 -> 68971 B, default 50906 -> 49161 B (-1745 B each); tool counts default 28 / expert 41 with `VENIRA_JS_EXEC_MODE` on (27 / 40 without). `secret` and `github_connect` stay listed: they have no CLI equivalent, and error hints point to them. **Migration:** a client that called these two tools must set `VENIRA_SETUP_TOOLS=1` or use the CLI. `VENIRA_ALLOW_SELF_INSTALL` still decides whether `install_self` may write other clients' config files.
- CI selectors are consistent (Phase 8 patch 1, `ROADMAP_TOOL_SCHEMA.md`). `ci_status` now rejects two or more of `run_id` / `ref` / `pr` / `branch` with `[invalid_request]` (0 selectors = recent runs, 1 = that run/ref/PR/branch; `workflow` only narrows). Before, it silently picked one by a hidden precedence (`ref > pr > run_id > branch`) and ignored the rest, so `run_id` + `ref` returned the `ref` check-runs without saying `run_id` was dropped. `ci_wait` already rejected this. Both tools now share one `selectorCount` (`lib/git-common.ts`), and `TOOL_DOCS` no longer mentions a precedence. **Migration:** a client that sent two selectors to `ci_status` must keep only the one it meant.
- Tool schema Phase 7 (the four items Phase 6 left open; `ROADMAP_TOOL_SCHEMA.md`), `tools/list` 71001 -> 70727 B (expert, -274 B) and 51180 -> 50906 B (default, -274 B):
  - `read_batch` and `edit_batch` no longer advertise `max_response_bytes_per_item`, but still accept it (default unchanged: 1 MiB for edit, the host budget for read). Both are registered as loose objects so the SDK keeps the key. Because zod no longer range-checks it, the handler does (`checkItemBytes`: 1024..2 MiB for read, 256..1 MiB for edit) and answers a bad value with `invalid_request` and a hint.
  - `read_file.start_line` and `ranges[].start_line` advertise `minimum: 1` (before, the schema showed a minimum of -9007199254740991). It is the JSON Schema only: the parser stays permissive, so `start_line=0` still reaches the handler, which refuses it with `[invalid_request]` and a hint, instead of a generic validation error.
  - `config()` is now `config(title, meta, annotations)` and `meta` is only `speed_profile` + `batch_safe`. The description text and the use/avoid/output strings it used to take were dead (`applyToolDocs` overwrote them from `TOOL_DOCS`, and they had drifted); 43 registrations lost them (129 strings). No effect on `tools/list`. README and CONTRIBUTING describe the new rule.
  - Left as is, on purpose: the `provider`/`repo` parameters of the 11 PR/CI tools. They are already shared constants with one-line descriptions; shortening them would drop the default-resolution rule the model needs.
  - Tests: `test:tool-schema` +4 checks (20), `test:p2-clarity` +1 check (30). `scripts/schema-budget.json` ceilings ratcheted down (expert 70727 B, default 50906 B).
- Tool schema Phase 6 (model-facing wording only, no behavior change; `ROADMAP_TOOL_SCHEMA.md`), `tools/list` 72869 -> 71001 B (expert, -1868 B) and 52826 -> 51180 B (default, -1646 B):
  - The shared `reason` description lost "Required only on ci_control.": it was repeated on 13 tools, and `ci_control` has its own `reason` text.
  - The checkpoint reminder is no longer repeated in the parameter text of `write_file.mode`, `edit_file.edits`, `edit_batch.edits`, `delete_path.relative_path` and `execute_js.code`. `snapshot` and `delete_path.recursive` still carry it (`delete_path_teaches_snapshot_first` pins the latter).
  - `execute_js` names only the active `VENIRA_JS_EXEC_MODE` (`aboutFor`), like the fuzzy note on `edit_file`; before, it described all three modes.
  - Duplicated or redundant wording trimmed in `read_file`, `edit_file`, `shell_run` (the list of "fast" commands), `read_audit` (timestamps stated twice), `detect_harnesses` (the client list duplicated the `install_self` enum), `create` and `symbol_references`.
  - `health` grew by 89 B on purpose (1156 -> 1245 B): `sections` now lists every report key and tells `caches`/`shells` (live state) from `cache`/`shell` (configuration).
- `scripts/schema-budget.json` ceilings re-based to the measured values (expert 71001 B, default 51180 B). They had drifted above the numbers recorded at Phase 5 (67975 / 50690 B).

### Fixed
- Model-facing text that did not match the code:
  - `search` with `queries`: scoring is per line, not per file; `must` is required per line, not per file; `weight` is added to the score (it is not a multiplier); there is no NOT (a negative weight only lowers the score and the line is still a hit).
  - `health.sections` was missing `notice`, `approvals`, `warnings` and `posture`, and its `out` line listed only some of the keys.

## 1.21.0 — 2026-11-10

### Breaking
- Tool schema Phase 5 removed the last three deprecated arguments (`ROADMAP_TOOL_SCHEMA.md`). None is silently ignored: a client that caches `tools/list` still gets its old arguments to the handler (the tools are registered as loose objects), and the handler refuses them with `[unsupported]` plus a `Hint:` naming the replacement.

  | Removed | Use instead | What the old call does now |
  |---|---|---|
  | `snapshot.scope` | `paths` (same list of workspace-relative paths; `paths` defaults to `["."]`) | refused; no checkpoint is created (before, it narrowed the capture) |
  | `edit_file.guard`, `edit_batch.edits[].guard` | `expected_sha256` (verification is implied by it) | `edit_file`: refused, file untouched; `edit_batch`: rejected as an unknown item key before any edit runs |
  | `create.kind="file"`, `content`, `mode`, `expected_sha256` | `write_file` (`mode` is `create|overwrite|append`) | refused; nothing is created (before, it wrote the file) |

  `create` creates directories only, so a call that used to write a file must move to `write_file`. `old_text_fuzzy` stays accepted: no handler ever read it, so it is harmless.

### Added
- `npm run check:docs` now also fails when `package.json`, `package-lock.json`, `server.json` and `lib/version.ts` carry different versions (the 1.20.0 mistake), and it runs as the first step of `npm run verify`, so CI and the Release workflow enforce it before anything is published.
- `npm run test:schema-budget` (in `verify`): measures what each tool adds to `tools/list` and fails when the expert or default total, or any single tool, grows past the ceilings in `scripts/schema-budget.json`. `-- --update` ratchets the ceilings down; `-- --table` only prints. Plan: `ROADMAP_TOOL_SCHEMA.md`.
- `npm run test:edit-verify` (in `verify`): pins the edit verification behavior below.
- `npm run test:edit-fuzzy-gate` (in `verify`): pins how `edit_file` / `edit_batch` items answer fuzzy options when `VENIRA_EDIT_FUZZY` is off or on (8 checks).

### Changed
- `edit_file` and `edit_batch` no longer advertise `guard` or `old_text_fuzzy` (about 0.5 KB less in `tools/list`). Verification is now implied by `expected_sha256`: when it is given, the file is checked first and re-read after the write, and the result reports `verified` and `verified_sha256`. `guard` was then removed entirely in Phase 5 (see Breaking); `old_text_fuzzy` stays accepted at runtime and was never read by any handler. `edit_file` is registered as a loose object (see the Phase 3 entry below), so both keys reach the handler there, as they do in `edit_batch` items.
- `snapshot` accepted `scope` as an alias for `paths` while the removal was announced; Phase 5 removed it (see Breaking).
- Hint texts that said `guard=sha256` (`safe_edit` removal, out-of-memory diagnosis, tool docs) now say `expected_sha256`.
- Tool schema Phase 2 (first part), `tools/list` 70247 -> 69580 B (expert) and 52983 -> 52316 B (default):
  - One shared `path_` description (`PATH_DESC`): workspace-relative, `.` is the root, absolute or `..` outside the workspace is rejected (unless `VENIRA_UNRESTRICTED=1`).
  - `flag01` no longer carries the generic "1=on, 0=off."; every flag says what `1` does (`edit_batch` items `replace_all` was the last bare one).
  - `snapshot` and `shell_run`: shorter model-facing docs (`TOOL_DOCS`) and shorter parameter descriptions; detail that the result already carries (`command_status`, `shell_unavailable` fix text) is not repeated.
  - Phase 2 second part, +368 B on purpose (clearer wording, expert 69580 -> 69948 B, default 52316 -> 52663 B): `search.limit` says default/max 200; `change_impact.depth` is hops from the seeds; `dependency_graph.max_edges` says excess sets `truncated`; `cache_clear.type` explains `negative` and `graph`; `pr_merge.commit_message` points to `commit_title`; the "Avoid when" lines of `search`, `outline_symbol`, `selective_search` and `plan_read_batch` now name the sibling tool to use instead.
- `test:schema-budget` now measures what `tools/list` serves (it applies `TOOL_DOCS` to the fake server like `registerProjectTools` does). Before, it measured the inline fallback descriptions, so `TOOL_DOCS` edits were invisible. Ceilings were re-based with `--update --allow-increase`; per-tool numbers moved both ways because of the measuring change.
- Tool schema Phase 3, `tools/list` 69948 -> 68929 B (expert) and 52663 -> 51644 B (default), -1019 B each: `fuzzy_distance`, `ignore_indentation` and `case_insensitive` are only advertised in `edit_file` and in every `edit_batch` item when `VENIRA_EDIT_FUZZY=1`, like `execute_js` and `VENIRA_JS_EXEC_MODE`. With the variable off (the default) they are gone from the schema, and the model-facing text drops the sentence about fuzzy matching (`TOOL_DOCS` appends it only when the variable is on).
  - A call that still sends one while fuzzy is off (a client with a cached tool list, an old script) is refused with `[unsupported] ... Set VENIRA_EDIT_FUZZY=1 on the host ...`, naming every offending option, and the file is not touched. Before, the options were silently ignored and the edit failed as `old_text_not_found`. An explicit `0`/`false` asks for nothing and is not refused. In `edit_batch` the refusal fails that item, so the batch rolls back like any other item error.
  - To make that reachable, `edit_file` is now registered as a loose object (unknown keys pass through, like `edit_batch` items). Before, the MCP SDK stripped keys the schema did not list, so the handler never saw a fuzzy option. Side effect: a legacy `guard` key also reaches the handler there, which is what let Phase 5 refuse it with a clear error instead of having the SDK drop it silently.
  - The schema now depends on the environment: a client that caches `tools/list` sees the fuzzy options appear or disappear only after the server restarts with a different `VENIRA_EDIT_FUZZY` and the client refetches the list. Documented in the README env table and in the env registry.
  - Internals: `editBatchItem` became `editBatchItemFor(fuzzy)`, `editFuzzyShape(enabled)` is shared by both tools, `EDIT_ITEM_FUZZY_KEYS` and `fuzzyEditArgsUsed()` live in `lib/arg-hints.ts`, `editFuzzyEnabled()` in `lib/env.ts` (read at call time). Ceilings in `scripts/schema-budget.json` ratcheted down.
- Tool schema Phase 4, `tools/list` 68929 -> 68154 B (expert) and 51644 -> 50869 B (default), -775 B each: `create` and `shell_run.background` now match the documented convention.
  - `create` stops advertising `kind`, `content`, `mode` and `expected_sha256`; `relative_path`, `create_dirs` and `reason` remain. Registering it as a loose object is what kept those arguments reachable for Phase 5, which turned the transitional `kind=file` alias into the refusal described in Breaking.
  - `shell_run.background` is advertised as the integer 0|1 like every other flag, instead of a `number | boolean | string` union. `.meta()` overrides only the JSON Schema, so the handler still normalises `true`/`false`, `"1"`/`"0"` and `"true"`/`"False"` from a cached client. `npm run verify` pins both the integer schema and the legacy inputs.
  - `TOOL_DOCS`, the README tool table, the `server.ts` decision tree and the snapshot-discipline line no longer describe `create` as a file writer.
  - Ceilings in `scripts/schema-budget.json` ratcheted down; `test:tool-schema` +2 checks (15), `test:tool-envelopes` +1 check (create defaults to a directory).
- Tool schema Phase 5, `tools/list` 68154 -> 67975 B (expert) and 50869 -> 50690 B (default), -179 B each: the deprecated arguments are gone from the schema and their handlers (Breaking above).
  - `snapshot` lost `scope`; both it and `create` keep `z.looseObject`, so a cached client's removed key reaches the handler and gets `[unsupported]` + a `Hint:` naming `paths` / `write_file` rather than being stripped (which would have captured the whole workspace, or created an empty directory).
  - `guard` left `EDIT_ITEM_KEYS` / `EDIT_ITEM_LEGACY_KEYS`: `edit_batch` now rejects it as an unknown item key before anything runs, and `edit_file` answers `[unsupported]`. Internally the boolean is `verifyMode`, derived from `expected_sha256` only.
  - The transitional `deprecated` field is gone from `snapshot` and `create` results, and `withCreateFileDeprecation` plus three now-unreachable hint mappings in `lib/output.ts` were deleted.
  - Pinned checks rewritten: `test:tool-schema` asserts `scope`/`guard` are absent from the schema but still reach the handlers, and `test:edit-verify` / `test:snapshot-lifecycle` / `test:tool-envelopes` / `verify` assert the refusals (and that the file, the checkpoint count and the backend call are untouched).

### Fixed
- `npm run verify` had been red since Phase 2, on two pins that no longer matched the repo: `snapshot_tool_teaches_safe_rollback` required the old snapshot wording ("path and size preview", "delete_extra=0") that the Phase 2a trim removed, so it now checks the behaviour the description does teach (`dry_run=1`, `verify=1`, `file_count`, `skipped`); and the per-tool schema ceiling (5000 B) was below `read_batch` (5071 B, kept typed on purpose), so it is 5100 B and the "Measured" comment carries the current numbers (expert 63803 B, default 47277 B).

## 1.20.1 — 2026-11-10

### Fixed
- 1.20.0 shipped with `lib/version.ts` still at `1.19.0`, so the server reported the wrong version at runtime and the `doctor` preflight (and therefore CI and the Release workflow) failed with "server version mismatch: 1.19.0 (expected 1.20.0)". npm cannot overwrite a published version, so the correction ships as 1.20.1; use 1.20.1 instead of 1.20.0.
- Read/info cache (`tools/project-cache.ts`), three review findings:
  - The shared byte budget now evicts from the cache that holds the bytes. It used to compare entry counts, so a few large `get_file_info` entries could survive while many small read entries were dropped.
  - The list/search/recent/references TTL caches now have a byte cap per cache (`VENIRA_TTL_CACHE_BYTES`, default 8 MB) on top of the 64-entry cap, which alone allowed ~64 MB per cache.
  - Stat-only validation could serve stale content when a file was rewritten with the same size inside one filesystem timestamp tick. Entries whose mtime is within `VENIRA_CACHE_RACY_MS` (default 30, `0` disables) of caching are now re-read on the next lookup, and a file is stat'ed before and after the read so a file changed mid-read is not cached. Writes made through Venira already invalidated their path; this covers edits by other programs.
- New `npm run test:cache-layer` (7 checks, in `verify`).
- `npm run coverage:shell` no longer fails on Node 20 with "bad option: --test-coverage-lines". Those flags need Node 22.8+, so on older Node the shell suites still run and must pass but the coverage floors are skipped (CI still enforces them on Node 22 and 24).
- Coverage floor margin raised from 4 to 6 points and `scripts/coverage-floors.json` regenerated: Node 22 reports some shell modules 4-5 points lower than Node 24 (e.g. `shell-cmd-switches.ts` 84.35% vs 89.12%), so floors derived on Node 24 failed the Node 22 CI jobs.
- `scripts/test-shell-session-cache.ts`: the Windows-path case now names the `powershell` dialect. It passed on Windows only, because the default dialect follows the host OS, and failed on Linux and macOS CI.
- `scripts/policy-corpus-extra.ts`: the five obfuscated `.env` cases (`.e{nv}`, `('.e'+'nv')`) now expect `ask.command_substitution`, the rule that fires first since the command-substitution hardening. The tier is unchanged (`ask`), so no policy behavior changed.

## 1.20.0 — 2026-11-10

### Breaking
- `execute_js` is now gated by a single setting, `VENIRA_JS_EXEC_MODE`: `off` (default, tool hidden) | `ask` | `semi-auto` | `auto`. The old flags `VENIRA_ALLOW_JS_EXEC` and `VENIRA_JS_EXEC_APPROVAL` are removed and no longer read.
- Migration: `ask` = per-call approval plus containment. `semi-auto` = no approval, containment kept (network blocked). `auto` = no approval and no containment, so a config that used `auto` before now runs uncontained; set `semi-auto` to keep the previous behavior.

### Added
- `semi-auto` mode and contained JS execution (`JS_EXEC_CONTAINED` in `lib/workspace.ts`, `contained` option in `lib/js-executor.ts`).
- `lib/config-posture.ts` and `lib/env-registry.ts` report the JS exec mode and warn on uncontained setups.
- New test `npm run test:js-executor` (24 checks), included in `npm run verify`.
- Short actionable hints and `next_actions` for every tool error code; fail-fast key validation with did-you-mean for `edit_batch` / `read_batch`.
- Shell policy: `ALLOW_GIT_PUSH` covers add/commit then push (never force, delete or hook bypass); `shell: "pwsh"` supported.
- Mirror status in `health`, per-module coverage floors in `verify`, hybrid symbol bench, PR/MR URL fuzz.
- Tool schema and description clarity pass (roadmap item 16).

### Changed
- Docs (README, SECURITY.md, shell-security.md) rewritten to match the real JS execution and containment behavior.

### Security
- Hardened `shell_run` policy against 4 HIGH pentest findings; command substitutions and PowerShell `( )` / `@( )` / `{ }` now require approval or are treated as uninspectable (`[shell_unavailable]`).

### Verification
- `tsc` clean, `npm run verify`: 520 checks passed.

## 1.19.0 — 2026-11-08

### Added
- Public catalog metadata: `glama.json` (Glama maintainer claim), `mcpName` in `package.json` and `server.json` for the official MCP registry (`io.github.N0moreher0/venira-mcp`).
- Optional snapshot mirror: set `VENIRA_SNAPSHOT_MIRROR_DIR` (absolute, existing folder) and the checkpoint store is copied there in its own layout, append-only (blobs, then indexes, then `project.json`; every copy verified before it gets its final name). Runs after `snapshot action=create` (reported as `mirror{}` in the result, never changes the checkpoint's status) and on demand with `action=mirror` (`verify=1` re-hashes and repairs the mirror). Time-bounded by `VENIRA_SNAPSHOT_MIRROR_TIMEOUT_MS`; a stopped run is `partial` and the next run resumes. Closes the 1.18.0 "Still open" item.
- The mirror folder is a protected root for file tools and shell commands, like the store.
- New test `npm run test:snapshot-mirror` (15 checks), included in `npm run verify`.

## 1.18.0 — 2026-11-08

### Added
- Checkpoint manifests are versioned. Older layouts are upgraded in memory through `MIGRATIONS` in `lib/snapshot-store.ts`; the file on disk is never rewritten.
- Unreadable checkpoints are reported instead of silently disappearing: `snapshot_version_unsupported` (written by a newer venira-mcp) and `snapshot_corrupt` (broken index file). `snapshot action=list` and `health` expose `unreadable[]` plus a hint.
- README: "Backing up the store" section (copy `index\` before `blobs\`, run outside the agent, verify with `action=list`).
- New test `npm run test:snapshot-lifecycle` (14 checks), included in `npm run verify`.

### Changed
- Blob gc is skipped (`gc_skipped: "unreadable_manifests"`) on delete and after retention pruning while any manifest is unreadable, because that manifest still owns blobs this build cannot enumerate. gc resumes once nothing is unreadable.
- The checkpoint store is a protected path for shell commands, not just for the file tools (`deny.protected_file_access` in balanced/strict, `ask` in permissive).

### Fixed
- CI on Linux/macOS: the Windows-path adversarial shell-policy cases (`C:\Users`, `Remove-Item`) now run in the PowerShell dialect instead of the host default (bash), so they no longer depend on the runner OS.
- Build: `lib/secrets.ts` imports the optional `keytar` package through a variable, so `tsc` no longer fails when npm drops it after a failed native install (hit ubuntu Node 20/24 and the `package` job).

### Verification
- `npm run verify`: 518 checks passed. `tsc --noEmit` and `npm run check:docs` clean.
- GitHub CI on `main` (commit 19e8251): 10 of 11 jobs green. `test (windows-latest, 22)` fails in `npm ci` because `better-sqlite3` prebuilt download timed out (infrastructure, not code).

### Still open
- Automated off-machine mirroring of the checkpoint store (only manual backup guidance exists).
