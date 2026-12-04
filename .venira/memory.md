## 2026-12-04 (chat 5): include_image param + E2E - XONG
- Van de: anh screenshot (base64) mo i lan goi screen_inspect/screen_act ngon token context; TUI OpenCode hien base64 trong transcript (chi la display - model chi trai image tokens ~5K).
- Da sua: them `include_image` (flag01, default true) vao screen_inspect + screen_act (tools/project-register-screen.ts). false -> chi co text part (JSON map), khong co image block. Runner: args.include_image !== false.
- Docs: tools/project-docs.ts (about/out cua 2 tool), README.md (sec Screen tools + so byte minimal 10 621 -> 11 019), screenshot_tool.md, CHANGELOG.md Unreleased.
- Budget: test:schema-budget --update -> minimal ceiling 10 621 -> 11 019 B (expert/default khong doi).
- E2E: npm run build + check:source-shape + test:tool-schema (35/35) + test:schema-budget xanh. Probe dist that: include_image=false -> content parts: text only, image_included=false. verify: js-executor #18/#19 chi fail khi chay trong shell cua server VENIRA (env leak, mat trong memory chat 3) - clear env:VENIRA_* thi 34/34.
- CAN LAM: commit + push; neu release thi bump version 4 noi (package.json, package-lock.json, server.json, lib/version.ts) + tag v6.2.0 (release.yml publish npm + zip + GHCR).

## 2026-12-04 (chat 4): minimal mode quang ba screen_inspect - XONG
- Van de: o VENIRA_TOOL_MODE=minimal model chi co execute_js + shell_status; raw("screen_inspect") trong execute_js tra JSON, image_included=false, nen model KHONG thay anh that.
- Da sua: MINIMAL_TOOLS them "screen_inspect" (tools/project-tool-mode.ts); screen_act van di qua raw. test-minimal-mode.ts cap nhat; test-schema-budget.ts do them screen_inspect o hang minimal; scripts/schema-budget.json minimal 8347 -> 10621 B (3 tool). README + CHANGELOG da cap nhat. tsc, test:minimal-mode, test:schema-budget, test:screen-policy, check:docs deu xanh.
- CAN LAM: restart MCP server (hoac client) de tools/list co screen_inspect; sau do goi tool screen_inspect truc tiep de xem anh.
- Con dirty khong phai cua chat nay: Update-venira-mcp.txt, Update-npcgame-map.txt (khong commit).

# venira-mcp - handoff note

## 2026-12-04: TOOL MOI screen_inspect / screen_act (zero-dependency) - XONG
- KET THUC (chat 3): gate = lib/screen-policy.ts theo VENIRA_SECURITY_PROFILE (strict: moi call; balanced: hotkey nguy hiem + go vao terminal; trusted/off: khong hoi). KHONG them env var. Da commit + push. test:js-executor fail 2 check chi do env VENIRA_* cua server lot vao shell (clear VENIRA_TOOL_MODE, VENIRA_JS_EXEC_MODE thi 34/34). Cac muc CON LAI ben duoi da cu.

- Nhiem vu: tools/screenshot.ts = engine 1 file KHONG npm package (capture + PNG/JPEG codec + detect + backend Win/macOS/Linux + input). Spec cu: screenshot_tool.md (ban cu dung node-screenshots/onnx/sharp/nut-js - da bo).
- Hien trang: ban zero-dep dang nam o .tmp-screen/p1.ts,p2.ts,p3.ts,p4a.ts,p4b.ts,p5.ts (noi theo thu tu = screenshot.ts moi, ~103 KB). tools/screenshot.ts tren dia (43 KB) la ban CU.
- Da sua (chua commit): lib/sdk-bridge.ts, lib/sdk-registry.ts, server.ts, tools/project-docs.ts, tools/project.ts, tools/project-register-screen.ts (file moi).
- TIEN DO 2026-12-04 (chat 2): (1) XONG tools/screenshot.ts 103 KB zero-dep; (2) XONG comment/import register-screen; (4) tsc sach, test:schema-budget + test:sdk-integration xanh, smoke Windows/a11y OK (20 elements, skip_if_unchanged OK). test:js-executor #18/#19 fail vi default mode la semi-auto (khong lien quan screen). Snapshot: snap-20261204-210717-113cee. CON LAI: (3) lib/screen-policy.ts CHUA TON TAI (header screenshot.ts da hua hotkey/terminal guard) - cho user chot thiet ke gate; (5) docs (screenshot_tool.md con spec cu node-screenshots/onnx/sharp/nut-js, README, CHANGELOG, AGENTS.md chua nhac screen_inspect); (6) xoa .tmp-screen/ + .tmp-probe/, commit + push.
- Viec con lai (ban dau): (1) noi p1..p5 -> tools/screenshot.ts, (2) sua comment/import trong project-register-screen.ts cho khop API moi (bo nhac native packages), (3) lib/screen-policy.ts neu header can (hotkey/terminal guard), (4) tsc + npm run verify (schema-budget, sdk-integration), (5) docs: screenshot_tool.md, README, CHANGELOG, AGENTS.md, (6) xoa .tmp-screen/, commit + push (KHONG add Update-*.txt, .venira/).
- Snapshot truoc khi noi: xem venira.snapshot("list").

## 2026-11-24 (buoi 4): PHASE 4 + PHASE 5 XONG - DA COMMIT (xem git log)

- Nhiem vu: dong Phase 4 (`parent_call_id` + hash chain) va Phase 5 (benchmark token) cua ROADMAP_MINIMAL_MODE.md. Roadmap local (gitignored) da cap nhat trang thai Phase 0-5 XONG.
- PHASE 4: cot additive `parent_call_id TEXT` trong project_tool_audit (lib/audit-store.ts; insert chi khi cot ton tai). ID truyen TUONG MINH: tools/project-jsexec.ts -> createSdkBridge(dispatch, { parentCallId: requestId }) -> bridge boc moi dispatch trong runWithAuditCallId (lib/audit-context.ts, AsyncLocalStorage) -> tools/project-backend.ts doc currentAuditCallId() dat vao envelope corehost -> lib/corehost.ts truyen vao auditStart. KHONG doc ngam trong corehost.
- HASH CHAIN VERSIONED (lib/audit-hash.ts): AUDIT_HASH_VERSION=3, payload v3 them parent_call_id; prefix h2:/s2: (v3) vs h1:/s1: (v2). verifyAuditRows doc version tu prefix va recompute bang dung payload cua row -> DB tron van verify. test-audit-verify co 11 case: chain tron v2+v3 verify, sua parent_call_id -> hash_mismatch, re-hash row v2 bang payload v3 -> broken_link o row ke tiep.
- read_audit (tools/project-audit.ts): loc `parent_call_id` (probe cot truoc; DB cu -> `0` = khong match, khong loi), select + tra field, dua vao danh sach field verify. Schema (tools/project-register-ops.ts) + docs (tools/project-docs.ts) + SDK help (lib/sdk-registry.ts) da cap nhat. LUU Y: phai TRIM mo ta cac field khac de read_audit 1767 B <= ceiling 1772 B (default 53221 / expert 72417 B, ceiling KHONG doi).
- Test: test:sdk-integration 6/6 (them check "sub-ops carry parent_call_id = execute_js request_id", dung file moi audit-seed.txt vi read cache khong tao audit row); test:audit-verify 11 case xanh; test:schema-budget xanh khong --update.
- PHASE 5: scripts/bench-modes.ts (npm run bench:modes; bench-mcp.ts import benchModes() -> key `modes`). Do 3 server MCP that tren cung fixture 5 file, task read -> edit -> shell: default ~22632 tok, core ~16500, minimal ~2893 (bytes/4; surface dominates: 84784 vs 60256 vs 10439 B; turns 3/3/1; ca 3 task_ok). Luu y shell_run phai `background: 0` moi co stdout.
- Docs: benchmarks.md §7 (+ lenh bench:modes), BENCHMARK-2026-11-24.md/.json (moi, da them package.json files[]), README §4 them so lieu, CHANGELOG Unreleased, AGENTS.md (dong open item + section Phase 4/5).
- VERIFY: `npm run verify` = 554 checks passed (2026-11-24). Temp debug scripts tmp-*.ts da xoa.
- Con lai (khong thuoc roadmap): publish npm (user tu chay, 2FA); README co the bo sung muc ve venira.* SDK; CHANGELOG ghi "khong push git" la ghi chu cu - thuc te van commit/push duoc.

## Bai hoc van hanh giu lai
- Server strip chuoi ANSI-pattern moi tang; file moi chua ESC chars se mat dau ngoac (TOML "[" "]" -> dung khoang trang).
- git tool: action=push chi 1 branch (khong force/delete/URL); repo venira-mcp la repo git rieng; `.venira/` + Update-venira-mcp.txt + Venira-mcp-upgrade.txt KHONG git add; ROADMAP_*.md bi gitignore.
- Shell may la cmd.exe (khong head/grep; dung findstr). TypeScript qua tsx; build = tsc. `npm run test:sdk-integration` can retry_failed=true neu da fail y het trong session.
- Shell policy: `sleep 30`, `git status`, `npm --version` = allow; `node -e`/`node <file>`, `ping` = ask; `rm -rf /` = deny. Child stdio la ["ignore","pipe","pipe"].
- read_file qua venira_read_file trong output mode compact hay tra preview rong voi ranges -> dung search/context hoac grep.
- Release cu: 6.1.0; site GitHub Pages song ngu EN/VI (node site/build.mjs, base /Venira-mcp); npm publish can 2FA -> user tu chay.

## Chat 6 — screen diff/wait/ocr + env leak (2026-12-04)

- Implemented 4 features in `tools/screenshot.ts` + `tools/project-register-screen.ts`:
  1. `diff_elements` (per-target baseline, delta-only response, `diff_baseline` flag)
  2. `wait_for` macro action in `screen_act` actions[] (poll a11y until label appears,
     timeout → `[screen_wait_timeout]` + last elements)
  3. `ocr_fallback` auto|on|off (Windows.Media.Ocr via reflection-only C# in a helper
     powershell process; graceful `ocr_unavailable` warning on hosts without WinRT/language packs)
  4. persistent worker + env leak: restored lost `resolve()` in `WindowsBackend.startWorker`
     (root cause of every first screen call hanging >300 s), lazy OCR probe with memoization,
     hermetic env in `scripts/test-js-executor.ts`
- Schema budget: minimal 11019 → 11654 B (`test:schema-budget --update --allow-increase`),
  README byte count updated. expert/default unchanged.
- E2E probes (G:/Sindra/.venira/probe3.mjs minimal, probe4.mjs expert, wf-test.mjs wait_for,
  dt3.mjs direct): diff baseline+delta ✓, wait_never → screen_wait_timeout ✓, wait_found →
  matched element ✓, ocr → ocr_unavailable warning + a11y fallback ✓ (this machine has no
  WinRT bridge — expected; standard Win10/11 will run OCR for real).
- `npm run verify`: 558 checks passed. Build clean.
- Commit: `feat(screen): diff_elements, wait_for, ocr_fallback; fix worker resolve + js-executor env`
  (files: tools/screenshot.ts, tools/project-register-screen.ts, tools/project-docs.ts,
  README.md, screenshot_tool.md, scripts/test-js-executor.ts, scripts/schema-budget.json,
  CHANGELOG.md is git-ignored → not committed)
- `Update-venira-mcp.txt` / `Update-npcgame-map.txt` are the user's local files — never commit them.

## Chat 7 - ASCII Vision spec (2026-12-04)
- Wrote structured spec into screenshot_tool.md "ASCII Vision" section, commit 1bc63e7.
- Replaced the raw Vietnamese draft (which had been committed by accident inside c294ae9) with
  an English spec carrying [REVIEW] markers where I deviated from the draft:
  1. ascii flag01 instead of render_mode enum (include_image already exists)
  2. 10ms Full-HD latency claim split: pipeline-only p50 < 5ms (1080p raster), capture latency is separate
  3. image_path formats: PNG everywhere, JPG/BMP Windows-only via worker WIC, named error otherwise
  4. edge_threshold default pinned to 48 (Sobel magnitude peak ~340)
  5. VENIRA_TEXT_ONLY_VISION needs ENV_REGISTRY + README env table if kept
  6. display-width truncation (Vietnamese diacritics narrow, CJK wide) - not .length
- 5 open questions at the end of the spec for user sign-off before implementation.

## Chat 8 - ASCII Vision implementation (2026-12-04)
- Implemented the locked spec (screenshot_tool.md "ASCII Vision", commit 1bc63e7).
- Engine: tools/screenshot.ts - asciiRender (integral/stride downsample -> Sobel -> z-order
  labels -> hex + flood-fill regions), decodeLocalImage (PNG all platforms, JPG/BMP via
  Windows WIC one-shot powershell), displayWidth/truncateDisplay (CJK-aware).
- Registration: tools/project-register-screen.ts - ascii/ascii_width/edge_threshold/
  include_colors/image_path args; image_path path-locked to WORKSPACE.
- env: VENIRA_TEXT_ONLY_VISION in lib/env-registry.ts + README + lib/env.js envFlag.
- Fixes found during testing: Sobel gx/gy were swapped (vertical edges mapped to '-');
  color sampling used coarsened grid cells (off by a cell) -> now uses el.box directly;
  truncateDisplay reserved only 1 col for "..." -> now 3; downsample was O(W*H*cellArea)
  -> stride-sampled O(cols*rows*64).
- Perf: 1080p asciiRender p50 = 3ms (spec target < 5ms). Verified: bg ring #DC2626,
  fg #FFFFFF exact; color_regions on 2-color frame; uniform display width; Vietnamese
  narrow + CJK wide truncation.
- E2E through MCP (dist server, expert mode): ascii=true returns ascii_art + grid_meta
  (elements_map with real fg/bg hex from the live OpenCode screen) + 8 color_regions.
  image_path PNG round-trips pixel-exact.
- Gates: tool-schema 35, env-registry 57 (now 84 vars), check:docs (84 vars), source-shape,
  schema-budget updated, full verify 558 checks - all green.
- Commit: feat(screen): ascii vision grid + image_path + VENIRA_TEXT_ONLY_VISION

## Chat 9 - ASCII Vision output format v2 (2026-12-05)
- Rewrote the ASCII grid rendering per the user's LLM-optimised spec:
  1. Unicode box-drawing ┌ ─ ┐ │ └ ┘ (no more + - |); small text-free boxes -> [IMG]
  2. #ID labels embedded in-grid, role-coded: [#id text] / (#id text) / [x] #id / #id text,
     display-width truncation (CJK=2)
  3. 0..9 ruler (top+left) only in the no-UIA fallback (ocr/canvas)
  4. compact "Colors (non-default, vs Screen Base):" block under the grid (Base line + only
     elements > 30 RGB distance from base)
- Bugs fixed: fg was scanned over the whole box (picked up the bg ring) -> now inner 50%;
  Colors block title now says "vs Screen Base".
- Verified vs the spec example (red #DC2626/#FFFFFF, blue #2563EB/#FFFFFF, active #1D4ED8);
  default search box correctly filtered. 1080p render still ~3ms. verify 558 green.
- Commit: feat(screen): ascii vision v2 - box-drawing frames, #ID role labels, compact colors

## Chat 10 - ASCII v2 bug fixes from live screen (2026-12-05)
- Live 66-element screen exposed 2 issues in the v2 format, both fixed:
  1. Colors block flooded (50 lines) on a dark theme where ~40 bookmarks share the same
     #343B4D bg. Fix: buildColorsBlock now groups by exact (bg,fg) pairing, sorts, caps at
     12 pairings, and appends "…N more pairing(s) suppressed". Default-styled controls
     (within 30 RGB of Base) are still dropped.
  2. Sibling label overlap in a dense tab strip: a later-drawn element's label did not clear
     the earlier sibling's text that spilled into its box. Fix: both the framed and the
     unframed label paths clear their span before writing.
- Tab-strip density (7 tabs squeezed into 1-2 grid rows at 100x28) is a physical limit of the
  grid, not a bug - left as-is.
- verify 558 green. Commit: fix(screen): ascii colors dedupe/cap + label span clearing
