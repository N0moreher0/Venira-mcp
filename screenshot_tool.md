# screen_inspect / screen_act

Look at the host screen and control it. Zero npm packages; the engine is tools/screenshot.ts.

## Platforms
- Windows: a resident PowerShell worker.
- macOS: screencapture + osascript.
- Linux: grim/maim/scrot/import + xdotool/ydotool.
A missing OS helper returns [screen_unsupported].

## Tools
- screen_inspect: capture, then return numbered UI elements (a11y or edge detection) and a marked JPEG. include_image=false returns the map without the image (cheaper for repeated checks); crop_box / max_output_width / jpeg_quality keep the image small. skip_if_unchanged skips work on an unchanged screen. diff_elements=true returns only added/changed/removed against the previous capture of the same window_title (first call = baseline; the baseline is kept per target, max 8). ocr_fallback runs Windows.Media.Ocr (auto = only when UIA found nothing) for UIA-blind screens; OCR lines carry text_source=ocr.
- screen_act: up to 40 actions (click, double_click, right_click, type, hotkey, scroll, wait, wait_for), then a verify capture.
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


## ASCII Vision (spec - unreviewed draft, [REVIEW] markers need sign-off)

Turn a capture (or a local image file) into a structured 2D character-grid picture with
objects, shading, text/labels at exact coordinates and #RRGGBB color semantics, so
text-only models can "see" a UI or a game frame for ~1,300-2,000 tokens. Zero npm
packages; pure TypeScript on the raster the capture already produces.

### I/O contract

**Inputs** (screen_inspect)
- Source: the raw pixel buffer of the capture (worker .raw = 12-byte header w/h/stride +
  BGRA) OR a local file via `image_path` [REVIEW: formats - PNG in every backend;
  Windows additionally JPG/BMP via WIC through a new worker command `load_image`;
  unsupported format -> [screen_unsupported_image] instead of a partial answer].
- Optional semantics: the same `elements` the detector already produced (id, label,
  role, box in global physical pixels). No separate elements payload is accepted.
- Config args:
  - `ascii`: flag01, default false. true replaces the JPEG image block with the ASCII
    rendering (the grid is the picture; [REVIEW: chose a dedicated flag over a
    render_mode enum because include_image=false already exists for text-only maps]).
  - `ascii_width`: integer 60..160, default 100.
  - `edge_threshold`: integer 0..255, default 48 [REVIEW: fixed default; a Sobel
    magnitude over 8-bit grayscale peaks ~340, 48 keeps flat backgrounds clean].
  - `include_colors`: flag01, default true.
- `VENIRA_TEXT_ONLY_VISION=1` auto-enables ascii [REVIEW: if we keep this, it must be
  added to ENV_REGISTRY (lib/env-registry.ts) and the README env table, and tested by
  test:env-registry - or drop it and keep the flag explicit].

**Output** (added to the existing envelope data, only when ascii=true)
- `ascii_art`: the multi-line grid. Colors are NEVER inside it - every line has exactly
  the same display width (= ascii_width) so columns stay aligned for any model.
- `grid_meta`: { cols, rows, scale_x: px/col, scale_y: px/row, image_width, image_height,
  elements_map: { "<id>": { click_at: [gx, gy] global physical px, fg: "#RRGGBB",
  bg: "#RRGGBB" } } }.
- `color_regions`: at most 8 dominant non-element color clusters for graphic areas
  (games, charts, canvas): { id: "c1"..., hex, percent, grid_box: [col1, row1, col2, row2] }.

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
4. **Hex colors, outside the grid.** Per element: bg = most common pixel color just
   inside the border, fg = highest-contrast pixel in the center area vs bg. Regions:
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
- **Latency, split honestly:** the ASCII pipeline over an already-captured raster is
  p50 < 5 ms for 100x54 (1080p-derived) and < 10 ms at ascii_width 160 [REVIEW: this
  replaces your 10ms-full-HD figure, which is dominated by the ~2.5 s worker capture
  that predates this feature and is not measurable from the ASCII stage].
- **Layout invariants (pinned by tests):** every line of ascii_art has identical
  display width; elements_map.click_at matches the marked-JPEG click_at of the same
  element within 1 grid cell; color_regions grid_box maps back into the element's
  pixel box; a capture with 0 elements and include_colors=true still returns
  color_regions for the frame (the game-frame use case).
- **Graceful degradation:** PNG-only decoders refuse non-PNG with a named error;
  image_path outside the workspace -> path_escape; ascii on a < 8x8 image ->
  [screen_bad_image]; workers without System.Drawing -> ascii falls back to
  a11y/edge elements without color_regions (warning, not failure).

### Open questions for review
1. Dedicated `ascii` flag vs `render_mode` enum - pick one (spec assumes the flag).
2. Keep or drop VENIRA_TEXT_ONLY_VISION (env-registry cost vs convenience).
3. edge_threshold default 48 vs an adaptive Otsu step (adaptive is ~20 lines but less
   predictable across themes).
4. JPG support: Windows-only via WIC acceptable, or skip JPG entirely (PNG/BMP enough)?
5. elements_map fg/bg sampling: "most common inside border" (robust, cheap) vs
  "border ring only" (more accurate for padded buttons) - spec assumes most-common.

----------------------------
