# screen_inspect / screen_act

Look at the host screen and control it. Zero npm packages; the engine is tools/screenshot.ts.

## Platforms
- Windows: a resident PowerShell worker.
- macOS: screencapture + osascript.
- Linux: grim/maim/scrot/import + xdotool/ydotool.
A missing OS helper returns [screen_unsupported].

## Tools
- screen_inspect: capture, then return numbered UI elements (a11y or edge detection) and a marked JPEG. include_image=false returns the map without the image (cheaper for repeated checks); crop_box / max_output_width / jpeg_quality keep the image small. skip_if_unchanged skips work on an unchanged screen. diff_elements=true returns only added/changed/removed against the previous capture of the same window_title (first call = baseline; the baseline is kept per target, max 8). ocr_fallback runs Windows.Media.Ocr (auto = only when UIA found nothing) for UIA-blind screens; OCR lines carry text_source=ocr.
- screen_act: up to 40 actions (click, double_click, right_click, drag, type, hotkey, scroll, wait, wait_for), then a verify capture.
- drag: presses the real mouse at the start (`element_id` or `x`/`y`), moves in `steps` (default 20, max 120) with a short `hold_ms` pause (default 120) and releases at the end (`to_element_id` or `to_x`/`to_y`). `button` is `left` (default) or `right`. It needs `stealth: "off"` (no accessibility pattern can drag), the button is always released even if the move fails, and the user's Escape key aborts the move. Windows only for now; macOS / Linux answer `[screen_unsupported]`.
- wait_for polls a capture until an element label containing `label` appears: one call replaces the inspect -> wait -> inspect round trips. On timeout it fails with [screen_wait_timeout] and the last element map, so the chain state is visible.

## Approval (lib/screen-policy.ts)
Follows VENIRA_SECURITY_PROFILE only; no action is blocked outright.

| profile | screen_act |
|---|---|
| strict | every call needs approval |
| balanced (default) | approval for risky hotkeys and keyboard input into a terminal window |
| trusted, off | no approval |

screen_inspect never asks. Retry an approved call with the same actions plus approval_id.
If a terminal gains focus mid-chain, the chain stops: send only the remaining actions.
Terminal detection reads the foreground window title, so it is best-effort.


## ASCII Vision (spec - decisions locked 2026-12-04)

Turn a capture (or a local image file) into a structured 2D character-grid picture with
objects, shading, text/labels at exact coordinates and #RRGGBB color semantics, so
text-only models can "see" a UI or a game frame for ~1,300-2,000 tokens. Zero npm
packages; pure TypeScript on the raster the capture already produces.

### I/O contract

**Inputs** (screen_inspect)
- Source: the raw pixel buffer of the capture (worker .raw = 12-byte header w/h/stride +
  BGRA) OR a local file via `image_path`. Formats: PNG in every backend; JPG/BMP
  Windows-only via a new worker command `load_image` (WIC/System.Drawing). Any other
  format returns [screen_unsupported_image], never a partial answer.
- Optional semantics: the same `elements` the detector already produced (id, label,
  role, box in global physical pixels). No separate elements payload is accepted.
- Config args:
  - `ascii`: flag01, default false. true replaces the JPEG image block with the ASCII
    rendering (the grid is the picture). Chosen over a render_mode enum because
    include_image=false already exists for text-only element maps.
  - `ascii_width`: integer 60..160, default 100.
  - `edge_threshold`: integer 0..255, default 48 (fixed, overridable per call). A Sobel
    magnitude over 8-bit grayscale peaks ~340; 48 keeps flat backgrounds clean. Fixed
    default keeps the pipeline fast and the tests deterministic.
  - `include_colors`: flag01, default true.
- `VENIRA_TEXT_ONLY_VISION=1` auto-enables ascii. Registered in ENV_REGISTRY
  (lib/env-registry.ts), documented in the README env table, and covered by
  test:env-registry.

**Output** (added to the existing envelope data, only when ascii=true)
- `ascii_art`: the multi-line grid plus the compact `Colors` block directly below it. The
  grid uses Unicode box-drawing (┌ ─ ┐ │ └ ┘) for detected frames, never ASCII `+ - |`, so the
  border glyphs never collide with content. Every grid row has the same display width.
  - `#ID` labels are embedded at their coordinates, shape-coded by control role:
    button/link `[#1 text]`, input/textbox `(#2 text)`, checkbox/radio `[x] #3 text` / `[ ] #3 text`,
    other `#4 text`. Labels truncate by display width (CJK=2, Vietnamese/ASCII=1).
  - Small text-free dense boxes (< 8x4 cells) collapse to a single `[IMG]` token.
  - A 0..9 coordinate ruler (top + left) is drawn only in the no-UIA fallback (OCR/canvas).
- `grid_meta`: { cols, rows, scale_x: px/col, scale_y: px/row, image_width, image_height,
  elements_map: { "<id>": { click_at: [gx, gy] global physical px, fg: "#RRGGBB", bg: "#RRGGBB" } } }.
- `color_regions`: at most 8 dominant non-element color clusters for graphic areas
  (games, charts, canvas): { id: "c1"..., hex, percent, grid_box: [col1, row1, col2, row2] }.
- `Colors` block (inside ascii_art, after a blank line): a `Base:` line with the dominant
  screen bg + its fg, then one line per element whose bg OR fg differs from Base by more than
  30 RGB distance (`#6: bg:#DC2626 fg:#FFFFFF`). Default-styled controls are omitted.

### 5-step pipeline

1. **Normalize + aspect-ratio grid.** rows = round(cols * (h / w) * 0.5) (a monospace
   cell is ~2:1 tall). Downscale by area averaging per channel (keeps RGB for step 4)
   and compute luminance L = 0.299R + 0.587G + 0.114B for steps 2-3.
2. **Layer 1 (edges) + Layer 2 (shading).** 3x3 Sobel per cell; magnitude M.
   M >= edge_threshold -> orientation char: vertical |, horizontal -, right diagonal /,
   left diagonal \\ (theta = atan2(Gy, Gx) mapped to 45-degree buckets).
   M < threshold -> 8-level shade @ # % * + : . space (dark -> light).
3. **Layer 3 (labels + boxes), z-order largest-area first.** Convert each element box to
   grid coords via cols/w and rows/h (already global physical px, so crop_box and DPI
   scale are already folded in - the same invariant the marked JPEG uses). Elements
   wide >= 4 cols and tall >= 3 rows get a + - | frame and their interior shading is
   cleared; small elements clear only their label area. Label renders as
   [`id`: label] (or bare label), truncated with "..." to fit the cell budget -
   truncation by **display width** (wide chars count 2; Vietnamese diacritics are
   narrow, CJK wide), never by .length.
4. **Hex colors, outside the grid.** Per element: bg = the ring of pixels just inside the border (most common color in that
   ring, so small buttons do not pick up their own label color), fg = the pixel of maximum
   luminance contrast to bg in the inner area. Regions:
   flood-fill 4-neighborhood on the downscaled RGB grid, merge neighbors with
   Euclidean distance < 35, skip cells covered by elements and the single largest
   (background) cluster, keep the top 8 by area, drop 1-2 cell speckle.
5. **Pack + integrate.** ascii=true skips the base64 JPEG entirely; the response carries
   ascii_art + grid_meta + color_regions (+ the normal text-only element map when
   include_image=false semantics apply). image_path goes through the same workspace
   path lock as every file tool (path_escape outside the allowed roots).

### Constraints & acceptance

- **Zero external dependencies.** TS only on the Node side; Windows image-file loading
  reuses the resident PowerShell worker (System.Drawing/WIC, already loaded for
  capture/OCR). No sharp/jimp/opencv.
- **Latency:** the ASCII pipeline over an already-captured raster is p50 < 5 ms for
  100x54 (1080p-derived) and < 10 ms at ascii_width 160. (The ~2.5 s worker capture
  that feeds the raster is pre-existing and not part of this budget.)
- **Layout invariants (pinned by tests):** every line of ascii_art has identical
  display width; elements_map.click_at matches the marked-JPEG click_at of the same
  element within 1 grid cell; color_regions grid_box maps back into the element's
  pixel box; a capture with 0 elements and include_colors=true still returns
  color_regions for the frame (the game-frame use case).
- **Graceful degradation:** PNG-only decoders refuse non-PNG with a named error;
  image_path outside the workspace -> path_escape; ascii on a < 8x8 image ->
  [screen_bad_image]; workers without System.Drawing -> ascii falls back to
  a11y/edge elements without color_regions (warning, not failure).

### Locked decisions (2026-12-04)
1. Dedicated `ascii` boolean flag (flag01 style), not a render_mode enum.
2. Keep VENIRA_TEXT_ONLY_VISION; register in ENV_REGISTRY + README env table + test:env-registry.
3. edge_threshold fixed default 48, overridable per call (fast, deterministic tests).
4. JPG/BMP Windows-only via WIC; other OS: PNG only; anything else -> [screen_unsupported_image].
5. bg = ring of pixels just inside the border (avoids label color on small buttons);
   fg = max-contrast pixel in the inner 50% vs bg.

### Output-format v2 (locked 2026-12-05)
1. Unicode box-drawing `┌ ─ ┐ │ └ ┘` for frames (never `+ - |`); small text-free boxes
   (< 8x4) collapse to `[IMG]`.
2. `#ID` labels embedded in-grid, role-coded: `[#id text]` button, `(#id text)` input,
   `[x]/[ ] #id text` checkbox, `#id text` other. Truncate by display width.
3. 0..9 coordinate ruler (top + left) only in the no-UIA fallback (OCR/canvas).
4. Compact `Colors (non-default, vs Screen Base):` block under the grid: a Base line plus
   only the elements whose bg/fg differ from Base by > 30 RGB distance.
   fg is scanned over the element's inner 50% (skips the bg-matching border ring).


## Screen pipeline v3 — background capture, stale-ID guard, stealth act (2026-12-05)

Status: **implemented on 2026-12-05.** The code lives in `tools/screenshot.ts` (engine + the
resident PowerShell worker), `tools/project-register-screen.ts` (the tool schema),
`lib/error-codes.ts` (the new codes) and `scripts/test-screen-v3.ts` (the tests);
`npm run verify` is green. This section replaces the earlier three-point proposal and is the
design of record - the numbers below are the ones the code uses.

### 0. Where each piece lives (the anchors this spec binds to)

| Concern | Home | Notes |
|---|---|---|
| Capture / input engine | `tools/screenshot.ts` (149 kB, zero npm packages) | `CaptureOptions`, `ActionCommand`, `UIElement`, `VisionScanResult`, `inspectScreenUI`, `interactWithUI` |
| Windows helper process | `WIN_WORKER_SOURCE` in the same file (a 23 kB PowerShell + C# source string) | resident, JSON lines on stdin/stdout, `switch ($req.cmd)`, C# class `W` holds every Win32 P/Invoke |
| Worker commands today | `ping`, `capture`, `capture_window`, `a11y`, `probe`, `invoke`, `ocr`, `click`, `move`, `type`, `keys`, `wheel`, `focus`, `foreground`, `cursor` | one JSON object per line: `{ id, cmd, ...payload }` - there is no posted-message or cursor-restore command |
| Tool schema + arg mapping + approval flow | `tools/project-register-screen.ts` | zod schemas, `captureOptionsFrom`, `actionsFrom`, `runScreenInspect`, `runScreenAct` |
| Approval policy | `lib/screen-policy.ts` | derived from `VENIRA_SECURITY_PROFILE` only — **AGENTS.md forbids a new screen env var** |
| Model-facing descriptions | `tools/project-docs.ts` (`TOOL_DOCS`) | `about` / `use` / `avoid` / `out` per tool |
| Schema budget | `scripts/schema-budget.json` + `scripts/test-schema-budget.ts` | minimal = 3 tools / 12 732 B; `screen_inspect` alone is ~10 kB of that |
| Error codes | `[screen_*]` bracket codes inside the error message; hints live in `lib/error-codes.ts` | the `screen_*` codes are in that table, hints and next actions included |
| Session cache | `sessionState` in `tools/screenshot.ts` | `lastElements`, `lastGray`, `diffBaselines`, `snaps` (LRU 8, key = `windowTitle \|\| "monitor:N"`) |
| Docs | `screenshot_tool.md` (this file), `README.md`, `CHANGELOG.md`, `AGENTS.md` | `check:docs` validates README / version / env only, not this file |

### 1. `screen_inspect` — background capture of a specific window (HWND)

**New argument (1):** `hwnd` — integer, optional. When present, capture that window
directly instead of the screen region. `window_title` stays as the friendly way to name a
window and now resolves to an `hwnd` first.

**Worker command (1):** `capture_window` — `{ id, cmd: "capture_window", hwnd, path }`.
The C# side, in order:

1. `IsIconic(hwnd)` → **restore without activating**: `ShowWindow(hwnd, SW_SHOWNOACTIVATE = 4)`
   plus `SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE|SWP_NOSIZE|SWP_NOACTIVATE|SWP_NOOWNERZORDER)`,
   wait ~120 ms for DWM to produce a frame, and remember `wasMinimized` so the window can be
   minimized again right after the capture. Never `SW_RESTORE` (it activates) and never
   `SetForegroundWindow` here.
2. `PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT = 2)` into a `Format32bppArgb` DIB, sized to
   the **DWM extended frame rect** (`DwmGetWindowAttribute(DWMWA_EXTENDED_FRAME_BOUNDS = 9)`)
   — the same rect the current screen-region capture uses, so the global-pixel invariant holds.
3. Write the frame in the **existing** `.raw` layout (12-byte header `w|h|stride` + BGRA rows),
   so the TypeScript side needs no second decoder.
4. Reply `{ ok, x, y, width, height, scale, title, hwnd, was_minimized, restored, method }`.
5. If `wasMinimized` → `ShowWindow(hwnd, SW_MINIMIZE = 6)` again. The window ends up exactly as
   the user left it: minimized, never focused, pushed to the bottom only for the duration of
   the capture.

**Fallback.** Chromium / Electron / WebView2 windows often hand `PrintWindow` a blank or
single-colour surface. The worker measures the frame: when one colour covers ≥ 98 % of the
pixels it replies `ok:false, error:"[screen_window_capture_unsupported]"`, and the engine
falls back to the current screen-region capture, adding the warning
`window_capture_fallback: the window surface could not be rendered; the desktop was captured
instead (it may be covered)`. A partially covered window therefore never yields a silent
wrong picture.

**WGC is out of scope.** `Windows.Graphics.Capture` needs an async WinRT session and a frame
pool; it does not fit the synchronous JSON-line worker. `PrintWindow` is the primary path;
WGC stays a future item.

**Everything downstream is unchanged.** The captured raster flows into the same ASCII pipeline
(`ascii_art`, `grid_meta`, `color_regions`), the same UIA query (`a11y` already takes an
`hwnd` → the subtree of that window), the same marked JPEG and the same element numbering.

**Acceptance**

- a window fully covered by another → the ASCII grid and the element map describe the
  *covered* window;
- a minimized window → `restored:true` in the reply, the capture is correct, and the window is
  minimized again afterwards;
- a Chrome window → `[screen_window_capture_unsupported]` plus the fallback warning;
- the `a11y` tree of the capture is the subtree of that `hwnd`.

### 2. Stale ID Guard — the agent never clicks a stale element

**`snap_id`.** Every `screen_inspect` mints a short id (`"s1"`, `"s2"`, …, per session) and
returns it in the envelope. Each capture is stored in `sessionState.snaps` (LRU 8, the same
key formula as `diffBaselines`: `windowTitle || "monitor:N" || "hwnd:<n>"`) together with the
per-element metadata the guard needs:

```ts
{ id, box, click_at: [x, y], label?, role?, automation_id?: string, hwnd? }
```

`automation_id` is the UIA `AutomationId` (`AddButton`, `SaveButton`, ...). It is **internal**:
it never appears in the default element map (no token cost) and is returned only inside the
stale-element error.

> The UIA `RuntimeId` was the first choice and it does not work here: `AutomationElement.FromRuntimeId`
> throws on the controls of every app measured on this host, so the round-trip can never succeed.
> The automation id is the stable identity and resolves with a `FindFirst` over the window's subtree.

**Worker command (1):** `probe` — `{ id, cmd: "probe", x, y, aid?, hwnd? }` → resolves the
control with that automation id inside the window (falling back to the foreground window), and
otherwise whatever sits under the click point (`AutomationElement.FromPoint`); replies
`{ ok, name, role, aid, hwnd }`. `Get-Controls` gains one field (`aid`), and the cache request
asks for `AutomationIdProperty` so the cached element can carry it.

**New argument (1):** `screen_act` takes an optional `snap_id`; empty → the newest snapshot of
the current target.

**Guard (TypeScript side, before the action is dispatched):**

1. only for actions that address an element (`element_id` present) — waits, scrolls and free
   hotkeys are not guarded;
2. resolve the element in the snapshot; if the snapshot is gone → `[screen_stale_element]`
   with `snap_id: null` ("inspect again");
3. `probe` the element by its **automation id** inside the same window — that is the exact
   control — and compare **role** and **normalised label** (trim + collapse whitespace +
   case-insensitive);
4. when the automation id no longer resolves, the control is gone: probe the click point. Only
   a *different interactive control* there proves staleness; a child, a container or an unnamed
   element proves nothing, so the guard fails open with a warning;
5. mismatch → **abort the whole chain**, error `[screen_stale_element]`, payload
   `{ stale_element: { id, snap_id, expected: { label, role, runtime_id }, actual: { label, role, runtime_id } } }`
   plus the instruction to re-inspect. The remaining actions do not run;
6. **fail-open when there is nothing to compare** (edge/OCR detector, UIA unavailable, the
   probe could not resolve the point): do not abort, add the warning `stale_guard_unverified`.
   A false abort would strand the agent; a false pass is exactly today's behaviour;
7. budget: one probe per element-targeted action, ~5-15 ms each (a UIA call — the original
   proposal's "< 2 ms" was wrong), ≤ 300 ms added per `screen_act` call.

`resetScreenSession()` clears `snaps` as well.

### 3. Stealth Act — one path only: the accessibility pattern

**New argument (1):** `screen_act` takes `stealth: "auto" | "off"` (default `auto`).
`auto` = act through the accessibility pattern, so the mouse never moves; `off` = today's
behaviour (the real mouse). The original proposal's separate `physical_mouse: boolean` is
dropped: `stealth: "off"` is exactly that flag, and one argument keeps the schema budget intact.

**The only path — UIA pattern (no mouse at all, works on a background window).**
Worker command `invoke` — `{ id, cmd: "invoke", aid, hwnd, pattern, valueB64? }`: the control
is resolved by its **automation id** inside the target window, then `InvokePattern` (button,
hyperlink), `TogglePattern` (checkbox, radio), `SelectionItemPattern` (list item, tab),
`ValuePattern.SetValue` (edit, textbox). Reply `{ ok, applied, pattern }`. The engine maps an
action to a pattern: click on Button/Hyperlink → `invoke`; checkbox/radio → `toggle`;
list/tab item → `select`; `type` into an Edit → `value` with the text. The action report names
the pattern that ran (`stealth invoke`).

**Why there is no second path.** Two fallbacks were built and measured on this host, and both
were dropped:

- *posted messages* (`PostMessage` to the window) — Chromium, Electron and WinUI (Notepad)
  ignore posted mouse messages, so the click silently did nothing while the tool reported
  success. A click that quietly does nothing is worse than a click that did not happen.
- *cursor-restore* (move the real mouse, click, move it back) — the pointer still jumps for
  ~40-120 ms and the target window has to be brought to the front, so it takes the focus.
  "Stealth" in name only.

So `stealth: "auto"` has exactly one path. When the control exposes no accessibility pattern
(a canvas, a game surface, a custom-drawn control) the chain stops with
`[screen_stealth_unsupported]`, and the message tells the agent to retry with
`stealth: "off"`. **The mouse is never touched in stealth mode — not even for a moment.**

**What still works in stealth mode:** hotkeys, `wait`, `wait_for`, and typing into a control
that exposes the value pattern. What needs the mouse: `scroll` (the wheel is real input),
`right_click`, `double_click` and `drag` (no accessibility pattern exists for them), and every click
on a control without a pattern.

**macOS / Linux:** no accessibility patterns → `stealth: "auto"` cannot act on a control and
answers `[screen_stealth_unsupported]`; use `stealth: "off"` there.

**Approval is untouched.** Every `screen_act` call still goes through `lib/screen-policy.ts`
(preflight + the mid-chain guard); the risk classification of an action does not depend on how
it is executed, and stealth never bypasses an approval.

### 4. Cross-cutting rules

- **No new env var.** AGENTS.md: the screen policy derives from `VENIRA_SECURITY_PROFILE`
  only. All three upgrades are tool arguments, not environment variables — so no
  `ENV_REGISTRY` / README env-table / `test:env-registry` work is needed.
- **Schema budget.** `minimal` advertises 3 tools in 12 732 B and `screen_inspect` alone is
  ~10 kB of that. Three new optional arguments cost ≈ 300-400 B → after the change run
  `npm run test:schema-budget -- --update --allow-increase` and refresh the numbers in
  `README.md` / `benchmarks.md`. No other tool grows.
- **New error codes** (bracket style, like the existing ones): `screen_window_capture_unsupported`,
  `screen_stale_element`, `screen_act_failed`. Their one-line hints go into
  `lib/error-codes.ts` (`ERROR_CODE_HINTS` + `ERROR_CODE_NEXT_ACTIONS`).
- **Approval subject.** `screenSubject()` hashes the action chain + target into the approval
  binding; the new arguments (`snap_id`, `stealth`, `hwnd`) must be part of that hash, or an
  approval would not cover what actually runs.
- **Auditing.** Everything runs through the same envelope / audit path as today; the tier
  ladder adds no new tool and no new permission mode.

### 5. Implementation plan (phases, each one shippable)

| Phase | Change | Files |
|---|---|---|
| 0 | snapshot the workspace before touching anything | `venira.snapshot("create")` |
| 1 | worker: `capture_window` + `PrintWindow` + minimized restore + blank-surface detection | `tools/screenshot.ts` (`WIN_WORKER_SOURCE`) |
| 2 | engine: the `hwnd` argument, `CaptureTarget.hwnd`, the fallback + warnings | `tools/screenshot.ts`, `tools/project-register-screen.ts` |
| 3 | worker: `a11y` gains `rt`; engine: the internal `UIElement.runtime_id` | `tools/screenshot.ts` |
| 4 | engine: `snap_id` + `sessionState.snaps` + the `probe` worker cmd + the guard | `tools/screenshot.ts`, `tools/project-register-screen.ts` |
| 5 | worker: `invoke`; engine: the single stealth path + the strict failure | `tools/screenshot.ts` |
| 6 | schema, docs, budget, changelog | `tools/project-register-screen.ts`, `tools/project-docs.ts`, `scripts/schema-budget.json`, `README.md`, `CHANGELOG.md`, `AGENTS.md` |
| 7 | tests | new `scripts/test-screen-v3.ts`; run `npm run verify` on the Windows host |

**Tests to add** (`scripts/test-screen-v3.ts`; the logic-level parts need no Windows):

- the snapshot cache honours the LRU cap of 8 and the target key formula;
- the guard aborts on a label change, on a role change and on a `runtime_id` change, and
  **does not** abort when the probe cannot resolve the point (fail-open);
- the stealth path uses the accessibility pattern, and a control without one stops the chain
  with `[screen_stealth_unsupported]` instead of reaching for the mouse;
- the ASCII grid invariants still hold for a window capture (equal display width,
  `elements_map.click_at` within 1 cell);
- `npm run test:schema-budget` passes after the ratchet, and `test:minimal-mode` still
  advertises exactly 3 tools.

### 6. Locked decisions (v3)

1. `hwnd` (screen_inspect) + `snap_id` and `stealth` (screen_act) — three new optional
   arguments, no env var.
2. `stealth` defaults to `auto`; `stealth: "off"` replaces the proposal's `physical_mouse`
   flag. `auto` has **one** path only - the accessibility pattern.
3. `PrintWindow(PW_RENDERFULLCONTENT)` is the capture path; WGC is out of scope; a blank
   surface falls back to the desktop capture with a warning.
4. A minimized window is restored with `SW_SHOWNOACTIVATE` and minimized again afterwards;
   focus is never taken during a capture.
5. The stale guard fails **open** when it has nothing to compare, and aborts the whole chain
   (not just the action) on a real mismatch.
6. `automation_id` stays internal; it is returned only inside the stale-element error. The
   runtime id is not used at all — `FromRuntimeId` throws on this host.
7. One probe per element-targeted action (≤ 300 ms per call); the original "< 2 ms" was wrong
   — a UIA call costs 5-15 ms.
8. There is no tier 2 and no tier 3. The posted-message path was dropped because the apps
   measured on this host ignore it (a click that does nothing while reporting success), and
   the cursor-restore path was dropped because it still jumps the pointer and takes the focus.
9. A control without an accessibility pattern stops the chain with
   `[screen_stealth_unsupported]`; the mouse is never moved in stealth mode.
10. Approval, envelope, audit and the error-code style stay exactly as they are.
