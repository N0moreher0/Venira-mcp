/**
 * screenshot.ts - zero-dependency UI vision and set-of-mark engine for the Venira MCP server.
 *
 * One file, seven blocks, no side files, NO npm packages: only node:* built-ins plus the
 * tools every desktop already has.
 *
 *   capture  : Windows  a resident PowerShell worker (.NET GDI + UI Automation + SendInput)
 *              macOS    screencapture + osascript (JXA / System Events)
 *              Linux    grim / maim / scrot / import / gnome-screenshot + xdotool / ydotool
 *   imaging  : PNG decode/encode (zlib), box/bilinear scaling, a baseline JPEG encoder,
 *              a 5x7 digit font for the set-of-mark labels - all written here in plain TypeScript
 *   detect   : tier 1 the OS accessibility tree (Windows UI Automation: exact, named controls)
 *              tier 2 a pure-JS edge / connected-component detector for canvas, games, GPU UIs
 *   hands    : mouse + keyboard through the same backend, with a user-interrupt failsafe
 *
 * Coordinates: every box and centre this file returns is in GLOBAL PHYSICAL pixels (the pixel
 * space of the captured image). The Windows worker is per-monitor DPI aware, so it drives the
 * mouse in the same physical pixels; macOS converts points <-> pixels with the Retina factor.
 *
 * Security (what may run, approvals, hotkey / terminal guards) lives in lib/screen-policy.ts and
 * tools/project-register-screen.ts; this file only exposes an optional per-action guard hook.
 */

import { execFile, spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import zlib from "node:zlib";
import { envFlag } from "../lib/env.js";
import { externalOcr, externalOcrConfig } from "./ocr-external.js";

// ---------------------------------------------------------------------------
// Block 1 - types and the module-scope session cache
// ---------------------------------------------------------------------------

/** Which detector produced the elements. "none" = image only. */
export type DetectorName = "a11y" | "edges" | "ocr" | "none";

/** How to grab the screen. Every field has a default; windowTitle picks the target. */
export type WindowInfo = { hwnd: number; pid: number; process: string; title: string; minimized: boolean };

export async function listScreenWindows(processName?: string, title?: string): Promise<WindowInfo[]> {
  const backend = getBackend();
  if (!backend.listWindows) throw new Error("[screen_unsupported] listing windows is only available on Windows.");
  const want = processName?.trim().toLowerCase().replace(/\.exe$/, "");
  const sub = title?.trim().toLowerCase();
  return (await backend.listWindows()).filter(
    (w) => (!want || w.process.toLowerCase() === want) && (!sub || w.title.toLowerCase().includes(sub)),
  );
}

/** The single window of a process; several candidates are returned to the caller, never guessed. */
export async function resolveProcessWindow(processName: string, title?: string): Promise<number> {
  const all = await listScreenWindows(processName, title);
  const shown = all.filter((w) => !w.minimized);
  const pool = shown.length > 0 ? shown : all;
  if (pool.length === 1) return pool[0].hwnd;
  if (pool.length === 0) throw new Error("[screen_target] no visible window belongs to process " + processName);
  const list = pool.slice(0, 10).map((w) => "hwnd=" + w.hwnd + " " + JSON.stringify(w.title.slice(0, 60)));
  throw new Error("[screen_target] several windows match, pass hwnd: " + list.join("; "));
}

export type CaptureOptions = {
  /** Process name (chrome, Code.exe); resolved to an hwnd before capture. */
  process?: string;
  /** Substring of the window title (case-insensitive). Empty = the whole monitor. */
  windowTitle?: string;
  /** Which monitor to capture (default 0 = the primary one). */
  monitorIndex?: number;
  /** Region to keep, in GLOBAL physical pixels: [x1, y1, x2, y2]. */
  cropBox?: [number, number, number, number];
  /** Zoom into the element found by this id in the previous capture (padding ~150px). */
  zoomElementId?: number;
  /** Minimum detection score for the edge detector (default 0.30). */
  confidenceThreshold?: number;
  /** IoU above which overlapping boxes are merged (default 0.45). */
  iouThreshold?: number;
  /** Hard cap on returned elements (default 75) - the token guard. */
  maxElements?: number;
  /** true = skip detection and the image when the screen did not change (default false). */
  skipIfUnchanged?: boolean;
  /** Width of the returned JPEG (default 1280). */
  maxOutputWidth?: number;
  /** JPEG quality (default 80). */
  jpegQuality?: number;
  /** auto (default) = accessibility tree first, edge detector as the fallback; none = image only. */
  detector?: "auto" | DetectorName;
  /** Faint dashed grid every 100 ruler units (default true). */
  grid?: boolean;
  /** Region of the window's client area, rendered 1:1; the whole result is then in client coordinates. */
  crop?: { x: number; y: number; w: number; h: number };
  /** Report in the window's client coordinates without cropping (screen_act's verify capture). */
  clientSpace?: boolean;
  /** Coordinate rulers in a margin around the image (default true). */
  ruler?: boolean;
  /** Compare against the previous capture of the same target and return only the delta. */
  diffElements?: boolean;
  /** OCR fallback for UIA-blind screens: auto = only when a11y found nothing, on = always merge, off = never. */
  ocrFallback?: "auto" | "on" | "off";
  /** Internal: skip the marked image render (used by wait_for polling). */
  noImage?: boolean;
  /** Render the frame as a character grid instead of a JPEG image block. */
  ascii?: boolean;
  /** Grid width in columns when ascii=true (60..160, default 100). */
  asciiWidth?: number;
  /** Sobel magnitude threshold for edge cells when ascii=true (0..255, default 48). */
  edgeThreshold?: number;
  /** Extract #RRGGBB color semantics with the ascii grid (default true). */
  includeColors?: boolean;
  /** Decode a local image file instead of capturing the screen. */
  imagePath?: string;
  /** Native window handle (Windows): capture that window directly, even when it is covered or minimized. */
  hwnd?: number;
};

/** One step of an interaction chain. */
export type ActionCommand =
  | { type: "click" | "double_click" | "right_click"; elementId?: number; x?: number; y?: number }
  | { type: "drag"; elementId?: number; x?: number; y?: number; toElementId?: number; toX?: number; toY?: number; button?: "left" | "right"; steps?: number; holdMs?: number }
  | { type: "type"; text: string; elementId?: number; clearBefore?: boolean }
  | { type: "hotkey"; keys: string[] }
  | { type: "scroll"; direction: "up" | "down" | "left" | "right"; amount?: number }
  | { type: "wait"; ms: number }
  | { type: "wait_for"; label: string; timeout_ms?: number; poll_ms?: number };

/**
 * Per-action hook run right before the action executes (never for waits). It may throw to refuse
 * the action; foregroundTitle is the focused window's title when the backend can tell.
 */
export type ActionGuard = (action: ActionCommand, index: number, foregroundTitle: string) => void;

/** A chain of actions to run against the host screen. */
export type InteractOptions = {
  /** The chain, executed in order. */
  actions: ActionCommand[];
  /** Which screen the chain targets (focus + the verify step). */
  windowTitle?: string;
  /** Target window: x/y are then pixels of its client area (Windows). */
  hwnd?: number;
  /** Which monitor to verify against (default 0). */
  monitorIndex?: number;
  /** true (default) = capture again afterwards and report the change. */
  verifyAfter?: boolean;
  /** Security hook; see ActionGuard. */
  guard?: ActionGuard;
  /** The snapshot id the chain refers to (stale-ID guard). Empty = the newest snapshot. */
  snapId?: string;
  /** "auto" (default) prefers a no-mouse path; "off" uses the real mouse only. */
  stealth?: "auto" | "off";
};

/** One detected UI element, in GLOBAL physical pixels. */
export type UIElement = {
  /** 1-based id, stable within one capture, in reading order. */
  id: number;
  /** [x1, y1, x2, y2] in global physical pixels. */
  box: [number, number, number, number];
  /** [cx, cy] in global physical pixels - the point to click. */
  center: [number, number];
  /** Detection score (0-1); accessibility elements are 1. */
  score: number;
  /** Accessible name of the control (accessibility detector only). */
  label?: string;
  /** Control role such as Button or Edit (accessibility detector only). */
  role?: string;
  /** Which detector found it. */
  source: DetectorName;
  /** UIA runtime id (Windows): the handle that finds this control again. Internal - never sent to the model. */
  runtimeId?: number[];
  /** UIA automation id (Windows): the stable identity of a control. Internal - never sent to the model. */
  automationId?: string;
};

/** One executed action, for the report. */
export type ActionReport = { type: string; detail: string };

/** What a capture or an interaction returned. */
export type VisionScanResult = {
  /** false when the capture or the detection failed; error says why. */
  ok: boolean;
  /** What was captured. */
  source: "monitor" | "window";
  /** The matched window title (window captures only). */
  title?: string;
  /** Size of the captured region in physical pixels. */
  width: number;
  height: number;
  /** Origin of the captured region in global physical pixels. */
  offsetX: number;
  offsetY: number;
  /** The monitor scale factor (1 = 100%, 1.25 = 125%, 2 = Retina). */
  scaleFactor: number;
  /** How much the screen changed since the previous capture (0-100). */
  diffPercent: number;
  /** true when the screen was identical to the previous capture. */
  unchanged: boolean;
  /** The detected elements, numbered. */
  elements: UIElement[];
  /** The marked-up screenshot, base64 JPEG (absent when unchanged or on failure). */
  imageBase64?: string;
  /** MIME type of imageBase64 (image/jpeg, or image/png if the JPEG encoder failed). */
  imageMimeType?: string;
  /** Pixel size of the returned image (it may be scaled; elements stay in global physical pixels). */
  imageWidth?: number;
  imageHeight?: number;
  /** The detector that produced elements. */
  detector: DetectorName;
  /** The capture/input backend that ran. */
  backend: string;
  /** Wall-clock duration of the call. */
  elapsedMs: number;
  /** What the action chain actually did (interaction calls only). */
  actions?: ActionReport[];
  /** Non-fatal notes (a11y fell back, etc). */
  warnings?: string[];
  /** Why the call failed (empty on success). */
  error?: string;
  /** Delta against the previous capture of the same target (diff_elements only). */
  diff?: { total: number; added: UIElement[]; changed: UIElement[]; removed: UIElement[] };
  /** true when diff_elements ran but no baseline existed yet (the full map is the baseline). */
  diff_baseline?: boolean;
  /** The id of this capture's snapshot (the stale-ID guard quotes it). */
  snap_id?: string;
  /** "client" when every coordinate is relative to hwnd's client area. */
  coordSpace?: "client";
  hwnd?: number;
  /** The character-grid rendering of the frame (ascii mode only). */
  ascii_art?: string;
  /** Grid geometry + element click points + fg/bg hex (ascii mode only). */
  grid_meta?: {
    cols: number;
    rows: number;
    scale_x: number;
    scale_y: number;
    image_width: number;
    image_height: number;
    elements_map: Record<string, { click_at: [number, number]; fg: string; bg: string }>;
  };
  /** Dominant non-element color clusters for graphic areas (ascii mode only). */
  color_regions?: Array<{ id: string; hex: string; percent: number; grid_box: [number, number, number, number] }>;
};

/** The session cache: last thumbnail (visual diff), last element map (zoom/click by id), last scale. */
const sessionState: {
  lastGray: Uint8Array | null;
  lastElements: Map<number, UIElement>;
  lastScaleFactor: number;
  diffBaselines: Map<string, UIElement[]>;
  /** One snapshot per capture target (LRU 8) - what the stale-ID guard compares against. */
  snaps: Map<string, SnapSnapshot>;
  snapSeq: number;
  /** The window handle of the last capture, for the stale guard and the accessibility patterns. */
  lastTargetHwnd?: number;
  /** Where the last click landed: client offset when hwnd is known, else global. */
  lastClick?: { x: number; y: number; hwnd?: number };
} = {
  lastGray: null,
  lastElements: new Map<number, UIElement>(),
  lastScaleFactor: 1,
  diffBaselines: new Map<string, UIElement[]>(),
  snaps: new Map<string, SnapSnapshot>(),
  snapSeq: 1,
  lastTargetHwnd: undefined,
};

/** One captured screen, kept so the stale-ID guard can tell an old control from a new one. */
type SnapSnapshot = {
  snapId: string;
  targetKey: string;
  hwnd?: number;
  space?: "client";
  elements: Array<{ id: number; label?: string; role?: string; automationId?: string }>;
};

/** The cache key of one capture target (the same formula the diff baselines use). */
export function targetKeyOf(options: { windowTitle?: string; monitorIndex?: number; hwnd?: number }): string {
  if (options.hwnd) return "hwnd:" + options.hwnd;
  return options.windowTitle || "monitor:" + (options.monitorIndex ?? 0);
}

// ---------------------------------------------------------------------------
// Block 2 - raster toolbox: scaling, cropping, thumbnails, drawing, digit font
// ---------------------------------------------------------------------------

/** RGBA, 8 bits per channel, row-major. */
export type Raster = { width: number; height: number; data: Uint8Array };

/**
 * True when one colour covers almost the whole frame - the signature of a window surface
 * that did not render (Chromium, Electron, WebView2 answer PrintWindow with a blank bitmap).
 */
function isBlankSurface(raster: Raster): boolean {
  if (raster.width < 64 || raster.height < 64) return false;
  const counts = new Map<number, number>();
  const pixels = raster.width * raster.height;
  const step = Math.max(1, Math.floor(pixels / 40000));
  let total = 0;
  for (let i = 0; i < pixels; i += step) {
    const o = i * 4;
    const key = (raster.data[o] << 16) | (raster.data[o + 1] << 8) | raster.data[o + 2];
    counts.set(key, (counts.get(key) ?? 0) + 1);
    total++;
  }
  let max = 0;
  for (const count of counts.values()) if (count > max) max = count;
  return total > 0 && max / total >= 0.98;
}

export function newRaster(width: number, height: number): Raster {
  return { width, height, data: new Uint8Array(width * height * 4) };
}
// ---------------------------------------------------------------------------
// ASCII Vision: render a raster as a character grid with objects, shading,
// labels at exact coordinates and #RRGGBB color semantics. Pure TypeScript;
// zero packages.
// ---------------------------------------------------------------------------

/** The 8-level shade scale, dark -> light. */
const SHADES = ["@", "#", "%", "*", "+", ":", ".", " "];

/**
 * Box-drawing cells. The grid is addressed by (row, col) where col is the CHARACTER index;
 * every box glyph is a single display column, so the width invariant holds. T-junctions are
 * approximated with the corner/line glyphs (still a connected frame, zero collisions with
 * content characters).
 */
const BOX = { tl: "┌", tr: "┐", bl: "└", br: "┘", h: "─", v: "│" };

/** Classify a UIA/OCR role into its compact label shape. */
function roleKind(role?: string): "button" | "input" | "check" | "other" {
  const r = (role ?? "").toLowerCase();
  if (r.includes("button") || r.includes("link")) return "button";
  if (r.includes("edit") || r.includes("text") || r.includes("combo") || r.includes("list")) return "input";
  if (r.includes("check") || r.includes("radio")) return "check";
  return "other";
}

/** Wide characters (CJK, fullwidth) count as two display columns. */
function charWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0x303e) ||
    (code >= 0x3041 && code <= 0x33ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xa000 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x1f300 && code <= 0x1f65f) ||
    (code >= 0x20000 && code <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Display width of a string (what a monospace grid actually consumes). */
export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += charWidth(ch);
  return w;
}

/** Truncate a label to a display-width budget, adding "..." when cut. */
export function truncateDisplay(s: string, budget: number): string {
  if (budget < 1) return "";
  if (displayWidth(s) <= budget) return s;
  if (budget < 4) return s.slice(0, budget); // no room for the ellipsis: hard cut
  const out: string[] = [];
  let w = 0;
  for (const ch of s) {
    const cw = charWidth(ch);
    if (w + cw > budget - 3) break; // reserve 3 columns for "..."
    out.push(ch);
    w += cw;
  }
  out.push("...");
  return out.join("");
}

/** Downsample an RGBA raster to cols x rows, averaging each channel. */
function downsampleRgb(src: Raster, cols: number, rows: number): Uint8Array {
  // Area-average each grid cell. When a cell covers many source pixels, sample on a stride
  // grid (max ~64 samples per cell) - visually identical averages, O(cols*rows*64) total.
  const w = src.width;
  const h = src.height;
  const out = new Uint8Array(cols * rows * 3);
  for (let r = 0; r < rows; r++) {
    const y0 = Math.floor((r / rows) * h);
    const y1 = Math.max(y0 + 1, Math.floor(((r + 1) / rows) * h));
    const cellH = y1 - y0;
    const yStep = Math.max(1, Math.floor(cellH / 8));
    for (let c = 0; c < cols; c++) {
      const x0 = Math.floor((c / cols) * w);
      const x1 = Math.max(x0 + 1, Math.floor(((c + 1) / cols) * w));
      const cellW = x1 - x0;
      const xStep = Math.max(1, Math.floor(cellW / 8));
      let rr = 0, gg = 0, bb = 0, n = 0;
      for (let y = y0; y < y1; y += yStep) {
        const rowOff = (y * w) * 4;
        for (let x = x0; x < x1; x += xStep) {
          const p = rowOff + x * 4;
          rr += src.data[p];
          gg += src.data[p + 1];
          bb += src.data[p + 2];
          n++;
        }
      }
      if (n === 0) {
        const p = (y0 * w + x0) * 4;
        rr = src.data[p]; gg = src.data[p + 1]; bb = src.data[p + 2]; n = 1;
      }
      const o = (r * cols + c) * 3;
      out[o] = Math.round(rr / n);
      out[o + 1] = Math.round(gg / n);
      out[o + 2] = Math.round(bb / n);
    }
  }
  return out;
}
function toHex(r: number, g: number, b: number): string {
  const h = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0").toUpperCase();
  return "#" + h(r) + h(g) + h(b);
}

export type AsciiColorRegion = { id: string; hex: string; percent: number; grid_box: [number, number, number, number] };
export type AsciiGridMeta = {
  cols: number;
  rows: number;
  scale_x: number;
  scale_y: number;
  image_width: number;
  image_height: number;
  elements_map: Record<string, { click_at: [number, number]; fg: string; bg: string }>;
};
export type AsciiRender = {
  ascii_art: string;
  grid_meta: AsciiGridMeta;
  color_regions: AsciiColorRegion[];
};

/**
 * Render a raster (with detected elements) as a structured ASCII grid.
 * Elements carry GLOBAL physical-pixel boxes; regionX/regionY shift them
 * into region-local pixels before the grid mapping.
 */
function luminance(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/**
 * Build the compact "Colors" block: a Base line (dominant screen bg + its fg) plus one line
 * per DISTINCT (bg, fg) pairing that differs from Base by more than a small RGB distance.
 * Elements sharing the same pairing are grouped onto one line ("#4, #32, #42"), and the list
 * is capped so a dark theme with 60 near-identical controls does not flood the output.
 */
function buildColorsBlock(
  baseBg: [number, number, number],
  baseFg: [number, number, number],
  elementColors: Array<{ id: string; fg: string; bg: string; fgRgb: [number, number, number]; bgRgb: [number, number, number] }>,
): string {
  const dist = (a: [number, number, number], b: [number, number, number]) => {
    const dr = a[0] - b[0], dg = a[1] - b[1], db = a[2] - b[2];
    return Math.sqrt(dr * dr + dg * dg + db * db);
  };
  // Group by the exact (bg, fg) hex pair; keep the ids for each.
  const groups = new Map<string, { bg: string; fg: string; ids: string[] }>();
  for (const ec of elementColors) {
    if (dist(ec.bgRgb, baseBg) <= 30 && dist(ec.fgRgb, baseFg) <= 30) continue; // default-styled
    const key = ec.bg + "|" + ec.fg;
    const g = groups.get(key) ?? { bg: ec.bg, fg: ec.fg, ids: [] };
    g.ids.push(ec.id);
    groups.set(key, g);
  }
  const lines: string[] = [];
  lines.push("Colors (non-default, vs Screen Base):");
  lines.push("- Base: bg:" + toHex(...baseBg) + " fg:" + toHex(...baseFg));
  const sorted = [...groups.values()].sort((a, b) => a.ids.length - b.ids.length);
  for (const g of sorted.slice(0, 12)) {
    lines.push("- #" + g.ids.join(", #") + ": bg:" + g.bg + " fg:" + g.fg);
  }
  if (groups.size > 12) lines.push("- …" + (groups.size - 12) + " more pairing(s) suppressed");
  return lines.join("\n");
}

/** Most common (bg) color + its highest-contrast fg over the whole raster (coarse sampling). */
function screenBaseColors(raster: Raster): { bg: [number, number, number]; fg: [number, number, number] } {
  const count = new Map<string, { n: number; r: number; g: number; b: number }>();
  const stepX = Math.max(1, Math.floor(raster.width / 60));
  const stepY = Math.max(1, Math.floor(raster.height / 34));
  for (let y = 0; y < raster.height; y += stepY) {
    for (let x = 0; x < raster.width; x += stepX) {
      const p = (y * raster.width + x) * 4;
      const r = raster.data[p], g = raster.data[p + 1], b = raster.data[p + 2];
      // bucket to /16 to tolerate anti-aliasing
      const key = (r >> 4) + "-" + (g >> 4) + "-" + (b >> 4);
      const e = count.get(key) ?? { n: 0, r: 0, g: 0, b: 0 };
      e.n++; e.r += r; e.g += g; e.b += b;
      count.set(key, e);
    }
  }
  let bg: [number, number, number] = [0, 0, 0];
  let best = 0;
  for (const e of count.values()) {
    if (e.n > best) { best = e.n; bg = [Math.round(e.r / e.n), Math.round(e.g / e.n), Math.round(e.b / e.n)]; }
  }
  // fg = the coarse sample with the highest luminance contrast to bg.
  let fg: [number, number, number] = [255, 255, 255];
  let b2 = -1;
  for (let y = 0; y < raster.height; y += stepY) {
    for (let x = 0; x < raster.width; x += stepX) {
      const p = (y * raster.width + x) * 4;
      const r = raster.data[p], g = raster.data[p + 1], b = raster.data[p + 2];
      const c = Math.abs(luminance(r, g, b) - luminance(bg[0], bg[1], bg[2]));
      if (c > b2) { b2 = c; fg = [r, g, b]; }
    }
  }
  if (b2 <= 0) fg = [255 - bg[0], 255 - bg[1], 255 - bg[2]];
  return { bg, fg };
}

export function asciiRender(
  raster: Raster,
  elements: UIElement[],
  regionX: number,
  regionY: number,
  opts: { asciiWidth?: number; edgeThreshold?: number; includeColors?: boolean } = {},
): AsciiRender {
  const cols = clampInt(opts.asciiWidth ?? 100, 60, 160);
  const edgeThreshold = clampInt(opts.edgeThreshold ?? 48, 0, 255);
  const includeColors = opts.includeColors !== false;
  const rows = Math.max(4, Math.round(cols * (raster.height / raster.width) * 0.5));
  const rgb = downsampleRgb(raster, cols, rows);
  const lum = new Float32Array(cols * rows);
  for (let i = 0; i < lum.length; i++) lum[i] = luminance(rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]);

  // Layer 1+2: Sobel edges with a shade fallback.
  const cells = new Array<string>(rows * cols).fill(" ");
  for (let r = 1; r < rows - 1; r++) {
    for (let c = 1; c < cols - 1; c++) {
      const i = r * cols + c;
      // Sobel: gx = horizontal derivative (left vs right -> large at vertical edges),
      // gy = vertical derivative (top vs bottom -> large at horizontal edges).
      const gx =
        -lum[i - cols - 1] - 2 * lum[i - 1] - lum[i + cols - 1] +
        lum[i - cols + 1] + 2 * lum[i + 1] + lum[i + cols + 1];
      const gy =
        -lum[i - cols - 1] - 2 * lum[i - cols] - lum[i - cols + 1] +
        lum[i + cols - 1] + 2 * lum[i + cols] + lum[i + cols + 1];
      const m = Math.sqrt(gx * gx + gy * gy);
      if (m >= edgeThreshold) {
        const a = ((Math.atan2(gy, gx) * (180 / Math.PI)) % 180 + 180) % 180;
        cells[i] = a < 22.5 || a >= 157.5 ? "|" : a < 67.5 ? "\\" : a < 112.5 ? "-" : "/";
      } else {
        const shade = Math.min(7, Math.max(0, Math.round((lum[i] / 255) * 7)));
        cells[i] = SHADES[7 - shade];
      }
    }
  }

  // Layer 3: element boxes + role-aware #ID labels, largest-area first (children over parents).
  const sx = cols / raster.width;
  const sy = rows / raster.height;
  const mapped = elements
    .map((el) => {
      const x1 = clampInt(Math.floor((el.box[0] - regionX) * sx), 0, cols - 1);
      const y1 = clampInt(Math.floor((el.box[1] - regionY) * sy), 0, rows - 1);
      const x2 = clampInt(Math.ceil((el.box[2] - regionX) * sx), 1, cols);
      const y2 = clampInt(Math.ceil((el.box[3] - regionY) * sy), 1, rows);
      return { el, x1, y1, x2, y2 };
    })
    .filter((o) => o.x2 - o.x1 >= 1 && o.y2 - o.y1 >= 1)
    .sort((p, q) => (q.x2 - q.x1) * (q.y2 - q.y1) - (p.x2 - p.x1) * (p.y2 - p.y1));
  const hasUia = elements.some((e) => e.source === "a11y");
  for (const o of mapped) {
    const w = o.x2 - o.x1;
    const h = o.y2 - o.y1;
    for (let r = o.y1; r < o.y2; r++) {
      for (let c = o.x1; c < o.x2; c++) cells[r * cols + c] = " ";
    }
    const kind = roleKind(o.el.role);
    const rawLabel = o.el.label ?? o.el.role ?? "?";
    // Compact, role-distinguished label shapes:
    //   button/other: [#id text]   input: (#id text)   checkbox: [x] #id text / [ ] #id text
    let body = "#" + o.el.id + " " + rawLabel;
    let label: string;
    if (kind === "input") label = "(" + body + ")";
    else if (kind === "check") label = (o.el.label?.includes("checked") ? "[x] " : "[ ] ") + body;
    else label = "[" + body + "]";
    // Small, dense, text-free boxes (icons/thumbnails) collapse to a single token.
    if (w <= 8 && h <= 4 && rawLabel.length <= 2) {
      cells[o.y1 * cols + o.x1] = "[IMG]";
    } else if (w >= 4 && h >= 3) {
      for (let c = o.x1; c < o.x2; c++) {
        cells[o.y1 * cols + c] = c === o.x1 || c === o.x2 - 1 ? BOX.tl : BOX.h;
        cells[(o.y2 - 1) * cols + c] = c === o.x1 || c === o.x2 - 1 ? BOX.bl : BOX.h;
      }
      for (let r = o.y1 + 1; r < o.y2 - 1; r++) {
        cells[r * cols + o.x1] = BOX.v;
        cells[r * cols + o.x2 - 1] = BOX.v;
      }
      // The id+label sits on the top border line (inside the frame). Clear the span first so
      // a sibling's earlier label text does not show through.
      for (let c = o.x1 + 1; c < o.x2 - 1; c++) cells[o.y1 * cols + c] = " ";
      const text = truncateDisplay(label, w - 2);
      let tw = 0;
      for (const ch of text) {
        const cw = charWidth(ch);
        if (tw + cw > w - 2) break;
        cells[o.y1 * cols + o.x1 + 1 + tw] = ch;
        tw += cw;
      }
    } else {
      // Too small to frame: write the label starting at the box's left edge (clear its span).
      const text = truncateDisplay(label, Math.max(2, cols - o.x1));
      const clearTo = Math.min(cols, o.x1 + text.length + 1);
      for (let c = o.x1; c < clearTo; c++) cells[o.y1 * cols + c] = " ";
      let tw = 0;
      for (const ch of text) {
        const cw = charWidth(ch);
        if (tw + cw > cols - o.x1) break;
        cells[o.y1 * cols + o.x1 + tw] = ch;
        tw += cw;
      }
    }
  }
  // Ruler: only in the no-UIA fallback (OCR / canvas) so coordinates are readable.
  const showRuler = !hasUia;
  if (showRuler) {
    for (let c = 0; c < cols; c += 10) {
      cells[0 * cols + c] = String(Math.floor(c / 10) % 10).slice(0, 1);
    }
  }

  // Assemble lines with the display-width guarantee (every line fills exactly cols).
  const lines: string[] = [];
  if (showRuler) {
    let rl = "";
    for (let c = 0; c < cols; c++) rl += c % 10 === 0 ? String(c / 10) : " ";
    lines.push(rl);
  }
  for (let r = 0; r < rows; r++) {
    let line = "";
    let w = 0;
    for (let c = 0; c < cols; c++) {
      const ch = cells[r * cols + c] ?? " ";
      line += ch;
      w += charWidth(ch);
      if (w >= cols) break;
    }
    if (w < cols) line += " ".repeat(cols - w);
    lines.push(line);
  }
  const ascii_art = lines.join("\n");

  // Layer 4: hex colors, kept outside the grid.
  const elements_map: AsciiGridMeta["elements_map"] = {};
  const elementColors: Array<{ id: string; fg: string; bg: string; fgRgb: [number, number, number]; bgRgb: [number, number, number] }> = [];
  const covered = new Uint8Array(cols * rows);
  const color_regions: AsciiColorRegion[] = [];
  if (includeColors) {
    for (const o of mapped) {
      const el = o.el;
      // Color-sample in the element's own pixel box (global px shifted into the region), not the
      // coarsened grid cells - that keeps the ring inside the control.
      const px1 = clampInt(el.box[0] - regionX, 0, raster.width - 1);
      const py1 = clampInt(el.box[1] - regionY, 0, raster.height - 1);
      const px2 = clampInt(el.box[2] - regionX, 1, raster.width);
      const py2 = clampInt(el.box[3] - regionY, 1, raster.height);
      // bg: a ring 2px inside the border (skips the outer edge and label pixels on small buttons).
      let br = 0, bg = 0, bb = 0, bn = 0;
      const ring: Array<[number, number]> = [];
      const rx1 = clampInt(px1 + 2, 0, raster.width - 1);
      const ry1 = clampInt(py1 + 2, 0, raster.height - 1);
      const rx2 = clampInt(px2 - 2, 1, raster.width);
      const ry2 = clampInt(py2 - 2, 1, raster.height);
      if (rx2 - rx1 >= 2 && ry2 - ry1 >= 2) {
        for (let x = rx1; x < rx2; x += Math.max(1, Math.floor((rx2 - rx1) / 20))) ring.push([x, ry1], [x, ry2 - 1]);
        for (let y = ry1; y < ry2; y += Math.max(1, Math.floor((ry2 - ry1) / 20))) ring.push([rx1, y], [rx2 - 1, y]);
      } else {
        for (let y = py1; y < py2; y++) for (let x = px1; x < px2; x++) ring.push([x, y]);
      }
      for (const [x, y] of ring) {
        if (x < 0 || y < 0 || x >= raster.width || y >= raster.height) continue;
        const p = (y * raster.width + x) * 4;
        br += raster.data[p]; bg += raster.data[p + 1]; bb += raster.data[p + 2]; bn++;
      }
      if (bn > 0) { br = Math.round(br / bn); bg = Math.round(bg / bn); bb = Math.round(bb / bn); }
      // fg: the pixel with the highest luminance contrast to bg, scanned over the inner 50%
      // (skipping the border ring that matches bg, so the text/icon color wins, not the bg).
      let fr = 255, fg2 = 255, fb = 255, best = -1;
      const ix1 = clampInt(px1 + (px2 - px1) / 4, 0, raster.width - 1);
      const ix2 = clampInt(px2 - (px2 - px1) / 4, 1, raster.width);
      const iy1 = clampInt(py1 + (py2 - py1) / 4, 0, raster.height - 1);
      const iy2 = clampInt(py2 - (py2 - py1) / 4, 1, raster.height);
      const step = Math.max(1, Math.floor(Math.max(ix2 - ix1, iy2 - iy1) / 24));
      for (let y = iy1; y < iy2; y += step) {
        for (let x = ix1; x < ix2; x += step) {
          const p = (y * raster.width + x) * 4;
          const cr = raster.data[p], cg = raster.data[p + 1], cb = raster.data[p + 2];
          const contrast = Math.abs(luminance(cr, cg, cb) - luminance(br, bg, bb));
          if (contrast > best) { best = contrast; fr = cr; fg2 = cg; fb = cb; }
        }
      }
      if (best <= 0) { fr = 255 - br; fg2 = 255 - bg; fb = 255 - bb; }
      elements_map[String(el.id)] = {
        click_at: [el.center[0], el.center[1]],
        fg: toHex(fr, fg2, fb),
        bg: toHex(br, bg, bb),
      };
      elementColors.push({
        id: String(el.id),
        fg: toHex(fr, fg2, fb),
        bg: toHex(br, bg, bb),
        fgRgb: [fr, fg2, fb],
        bgRgb: [br, bg, bb],
      });
      for (let r = o.y1; r < o.y2; r++) for (let c = o.x1; c < o.x2; c++) covered[r * cols + c] = 1;
    }
    // color_regions: flood-fill, Euclidean RGB distance < 35, drop the largest
    // (background) cluster, keep the top 8, ignore 1-2 cell speckle.
    const visited = new Uint8Array(cols * rows);
    const clusters: Array<{ cells: number[]; sum: [number, number, number] }> = [];
    for (let i = 0; i < cols * rows; i++) {
      if (visited[i] || covered[i]) continue;
      const stack = [i];
      visited[i] = 1;
      const cells: number[] = [i];
      const sum: [number, number, number] = [rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]];
      const avg: [number, number, number] = [sum[0], sum[1], sum[2]];
      while (stack.length > 0) {
        const p = stack.pop() as number;
        const pr = Math.floor(p / cols);
        const pc = p % cols;
        const nbs: Array<[number, number]> = [[pr, pc - 1], [pr, pc + 1], [pr - 1, pc], [pr + 1, pc]];
        for (const [nr, nc] of nbs) {
          if (nr < 0 || nc < 0 || nr >= rows || nc >= cols) continue;
          const ni = nr * cols + nc;
          if (visited[ni] || covered[ni]) continue;
          const dr = rgb[ni * 3] - avg[0];
          const dg = rgb[ni * 3 + 1] - avg[1];
          const db = rgb[ni * 3 + 2] - avg[2];
          if (dr * dr + dg * dg + db * db < 1225) {
            sum[0] += rgb[ni * 3]; sum[1] += rgb[ni * 3 + 1]; sum[2] += rgb[ni * 3 + 2];
            visited[ni] = 1;
            stack.push(ni);
            cells.push(ni);
            avg[0] = sum[0] / cells.length; avg[1] = sum[1] / cells.length; avg[2] = sum[2] / cells.length;
          }
        }
      }
      clusters.push({ cells, sum });
    }
    clusters.sort((p, q) => q.cells.length - p.cells.length);
    const keep = clusters.slice(1).filter((cl) => cl.cells.length >= 3).slice(0, 8);
    const total = cols * rows;
    for (let k = 0; k < keep.length; k++) {
      const cl = keep[k];
      const n = cl.cells.length;
      let minC = cols, minR = rows, maxC = -1, maxR = -1;
      for (const cell of cl.cells) {
        const r = Math.floor(cell / cols);
        const c = cell % cols;
        minC = Math.min(minC, c); minR = Math.min(minR, r);
        maxC = Math.max(maxC, c); maxR = Math.max(maxR, r);
      }
      color_regions.push({
        id: "c" + (k + 1),
        hex: toHex(cl.sum[0] / n, cl.sum[1] / n, cl.sum[2] / n),
        percent: Math.round((n / total) * 1000) / 10,
        grid_box: [minC, minR, maxC, maxR],
      });
    }
  }
  // Compact Colors block (below the grid): Base + only the notable elements.
  const base = screenBaseColors(raster);
  const colorsBlock = includeColors
    ? buildColorsBlock(base.bg, base.fg, elementColors)
    : "";
  const grid_meta: AsciiGridMeta = {
    cols,
    rows,
    scale_x: raster.width / cols,
    scale_y: raster.height / rows,
    image_width: raster.width,
    image_height: raster.height,
    elements_map,
  };
  const fullArt = colorsBlock ? ascii_art + "\n" + colorsBlock : ascii_art;
  return { ascii_art: fullArt, grid_meta, color_regions };
}

function clampInt(value: number, low: number, high: number): number {
  return value < low ? low : value > high ? high : value;
}

/** Cut a w x h region whose top-left is (x, y); the caller clamps to the bounds. */
export function cropRaster(src: Raster, x: number, y: number, w: number, h: number): Raster {
  const out = newRaster(w, h);
  for (let row = 0; row < h; row++) {
    const from = ((y + row) * src.width + x) * 4;
    out.data.set(src.data.subarray(from, from + w * 4), row * w * 4);
  }
  return out;
}

function boxScale(src: Raster, ow: number, oh: number): Raster {
  const out = newRaster(ow, oh);
  const sw = src.width;
  const sh = src.height;
  const s = src.data;
  const d = out.data;
  const xs = new Int32Array(ow + 1);
  for (let ox = 0; ox <= ow; ox++) xs[ox] = Math.min(sw, Math.floor((ox * sw) / ow));
  for (let oy = 0; oy < oh; oy++) {
    const y0 = Math.floor((oy * sh) / oh);
    const y1 = Math.max(y0 + 1, Math.min(sh, Math.floor(((oy + 1) * sh) / oh)));
    for (let ox = 0; ox < ow; ox++) {
      const x0 = xs[ox];
      const x1 = Math.max(x0 + 1, xs[ox + 1]);
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let y = y0; y < y1; y++) {
        let p = (y * sw + x0) * 4;
        for (let x = x0; x < x1; x++, p += 4) {
          r += s[p];
          g += s[p + 1];
          b += s[p + 2];
          n++;
        }
      }
      const o = (oy * ow + ox) * 4;
      d[o] = (r / n) | 0;
      d[o + 1] = (g / n) | 0;
      d[o + 2] = (b / n) | 0;
      d[o + 3] = 255;
    }
  }
  return out;
}

function bilinearScale(src: Raster, ow: number, oh: number): Raster {
  const out = newRaster(ow, oh);
  const sw = src.width;
  const sh = src.height;
  const s = src.data;
  const d = out.data;
  for (let oy = 0; oy < oh; oy++) {
    const fy = Math.max(0, ((oy + 0.5) * sh) / oh - 0.5);
    const y0 = Math.min(sh - 1, Math.floor(fy));
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = fy - y0;
    for (let ox = 0; ox < ow; ox++) {
      const fx = Math.max(0, ((ox + 0.5) * sw) / ow - 0.5);
      const x0 = Math.min(sw - 1, Math.floor(fx));
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = fx - x0;
      const o = (oy * ow + ox) * 4;
      for (let c = 0; c < 3; c++) {
        const a = s[(y0 * sw + x0) * 4 + c] * (1 - wx) + s[(y0 * sw + x1) * 4 + c] * wx;
        const b = s[(y1 * sw + x0) * 4 + c] * (1 - wx) + s[(y1 * sw + x1) * 4 + c] * wx;
        d[o + c] = (a * (1 - wy) + b * wy + 0.5) | 0;
      }
      d[o + 3] = 255;
    }
  }
  return out;
}

/** Resize: area-average when shrinking, bilinear when enlarging. */
export function scaleRaster(src: Raster, ow: number, oh: number): Raster {
  const w = Math.max(1, Math.round(ow));
  const h = Math.max(1, Math.round(oh));
  if (w === src.width && h === src.height) return src;
  if (w <= src.width && h <= src.height) return boxScale(src, w, h);
  return bilinearScale(src, w, h);
}

const THUMB = 64;

/** 64x64 grayscale thumbnail used by the visual diff. */
export function grayThumb(src: Raster): Uint8Array {
  const out = new Uint8Array(THUMB * THUMB);
  const cw = src.width / THUMB;
  const ch = src.height / THUMB;
  const stepX = Math.max(1, Math.floor(cw / 6));
  const stepY = Math.max(1, Math.floor(ch / 6));
  const s = src.data;
  for (let ty = 0; ty < THUMB; ty++) {
    const y0 = Math.floor(ty * ch);
    const y1 = Math.max(y0 + 1, Math.min(src.height, Math.floor((ty + 1) * ch)));
    for (let tx = 0; tx < THUMB; tx++) {
      const x0 = Math.floor(tx * cw);
      const x1 = Math.max(x0 + 1, Math.min(src.width, Math.floor((tx + 1) * cw)));
      let sum = 0;
      let n = 0;
      for (let y = y0; y < y1; y += stepY) {
        for (let x = x0; x < x1; x += stepX) {
          const p = (y * src.width + x) * 4;
          sum += (s[p] * 77 + s[p + 1] * 150 + s[p + 2] * 29) >> 8;
          n++;
        }
      }
      out[ty * THUMB + tx] = n > 0 ? (sum / n) | 0 : 0;
    }
  }
  return out;
}

/** Percent (0-100) of the 64x64 cells whose brightness changed noticeably. */
export function thumbDiffPercent(a: Uint8Array, b: Uint8Array): number {
  let changed = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 6) changed++;
  return (changed * 100) / a.length;
}

type Rgb = [number, number, number];

function blendPixel(r: Raster, x: number, y: number, color: Rgb, alpha: number): void {
  if (x < 0 || y < 0 || x >= r.width || y >= r.height) return;
  const p = (y * r.width + x) * 4;
  const d = r.data;
  d[p] = (d[p] * (1 - alpha) + color[0] * alpha) | 0;
  d[p + 1] = (d[p + 1] * (1 - alpha) + color[1] * alpha) | 0;
  d[p + 2] = (d[p + 2] * (1 - alpha) + color[2] * alpha) | 0;
}

function fillRect(r: Raster, x1: number, y1: number, x2: number, y2: number, color: Rgb): void {
  const xa = clampInt(Math.round(x1), 0, r.width);
  const xb = clampInt(Math.round(x2), 0, r.width);
  const ya = clampInt(Math.round(y1), 0, r.height);
  const yb = clampInt(Math.round(y2), 0, r.height);
  for (let y = ya; y < yb; y++) {
    for (let x = xa; x < xb; x++) {
      const p = (y * r.width + x) * 4;
      r.data[p] = color[0];
      r.data[p + 1] = color[1];
      r.data[p + 2] = color[2];
    }
  }
}

function strokeRect(r: Raster, x1: number, y1: number, x2: number, y2: number, color: Rgb, thick: number): void {
  fillRect(r, x1, y1, x2, y1 + thick, color);
  fillRect(r, x1, y2 - thick, x2, y2, color);
  fillRect(r, x1, y1, x1 + thick, y2, color);
  fillRect(r, x2 - thick, y1, x2, y2, color);
}

const DIGIT_FONT: Record<string, string[]> = {
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
};

/** Pixel size of a digit string at the given scale (5x7 glyphs, 1px gap, 1px padding). */
function textSize(text: string, scale: number): { w: number; h: number } {
  return { w: text.length * 6 * scale + scale, h: 7 * scale + 2 * scale };
}

function drawDigits(r: Raster, text: string, x: number, y: number, scale: number, fg: Rgb, bg: Rgb | null): void {
  const size = textSize(text, scale);
  if (bg) fillRect(r, x, y, x + size.w, y + size.h, bg);
  let cx = x + scale;
  for (const ch of text) {
    const glyph = DIGIT_FONT[ch];
    if (glyph) {
      for (let gy = 0; gy < 7; gy++) {
        for (let gx = 0; gx < 5; gx++) {
          if (glyph[gy][gx] === "1") fillRect(r, cx + gx * scale, y + scale + gy * scale, cx + (gx + 1) * scale, y + scale + (gy + 1) * scale, fg);
        }
      }
    }
    cx += 6 * scale;
  }
}

// ---------------------------------------------------------------------------
// Block 3 - codecs: PNG decode/encode (zlib) and a baseline JPEG encoder
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Decode a non-interlaced 8/16-bit PNG (gray, gray+alpha, RGB, RGBA, 8-bit palette) to RGBA. */
export function pngDecode(buf: Buffer): Raster {
  if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error("[screenshot] the capture is not a PNG image.");
  let pos = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let ctype = 0;
  let interlace = 0;
  let palette: Buffer | null = null;
  const idat: Buffer[] = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8];
      ctype = data[9];
      interlace = data[12];
    } else if (type === "PLTE") palette = data;
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  const channels = ctype === 0 ? 1 : ctype === 2 ? 3 : ctype === 3 ? 1 : ctype === 4 ? 2 : ctype === 6 ? 4 : 0;
  if (!width || !height || !channels || (depth !== 8 && depth !== 16) || interlace !== 0 || (ctype === 3 && depth !== 8)) {
    throw new Error("[screenshot] unsupported PNG variant (color type " + ctype + ", depth " + depth + ", interlace " + interlace + ").");
  }
  const bpp = channels * (depth / 8);
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  if (raw.length < (stride + 1) * height) throw new Error("[screenshot] truncated PNG data.");
  const cur = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const base = y * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[src + i];
      const a = i >= bpp ? cur[base + i - bpp] : 0;
      const b = y > 0 ? cur[base - stride + i] : 0;
      const c = y > 0 && i >= bpp ? cur[base - stride + i - bpp] : 0;
      let v: number;
      switch (ft) {
        case 0:
          v = x;
          break;
        case 1:
          v = x + a;
          break;
        case 2:
          v = x + b;
          break;
        case 3:
          v = x + ((a + b) >> 1);
          break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default:
          throw new Error("[screenshot] bad PNG filter " + ft + ".");
      }
      cur[base + i] = v & 255;
    }
  }
  const out = newRaster(width, height);
  const d = out.data;
  const step = depth / 8;
  for (let i = 0, n = width * height; i < n; i++) {
    const p = i * bpp;
    const o = i * 4;
    if (ctype === 6) {
      d[o] = cur[p];
      d[o + 1] = cur[p + step];
      d[o + 2] = cur[p + 2 * step];
    } else if (ctype === 2) {
      d[o] = cur[p];
      d[o + 1] = cur[p + step];
      d[o + 2] = cur[p + 2 * step];
    } else if (ctype === 0 || ctype === 4) {
      d[o] = d[o + 1] = d[o + 2] = cur[p];
    } else {
      const idx = cur[p] * 3;
      d[o] = palette ? palette[idx] : 0;
      d[o + 1] = palette ? palette[idx + 1] : 0;
      d[o + 2] = palette ? palette[idx + 2] : 0;
    }
    d[o + 3] = 255;
  }
  return out;
}

/**
 * Decode a local image file (already resolved to an absolute path by the caller) into an RGBA
 * raster. PNG is decoded in pure TypeScript on every platform; on Windows, JPG/BMP go through
 * a one-shot PowerShell System.Drawing decode into the .raw layout the worker capture uses.
 * Anything else is a named [screen_unsupported_image] error.
 */
export async function decodeLocalImage(absPath: string): Promise<Raster> {
  const buf = await fs.readFile(absPath);
  if (buf.length < 8) throw new Error("[screen_unsupported_image] the image file is empty or truncated.");
  if (buf[0] === 0x89 && buf[1] === 0x50) {
    return pngDecode(buf);
  }
  if (process.platform === "win32") {
    return decodeWindowsImage(absPath);
  }
  throw new Error("[screen_unsupported_image] " + path.extname(absPath).toLowerCase() + " images are only decoded on Windows (PNG works everywhere).");
}

/** Windows-only: decode a JPG/BMP via System.Drawing in a short-lived powershell, into a .raw file. */
async function decodeWindowsImage(absPath: string): Promise<Raster> {
  const rawOut = path.join(os.tmpdir(), "venira-imgdecode-" + process.pid + ".raw");
  const q = (s: string) => "'" + s.replace(/'/g, "''") + "'";
  const script = [
    "Add-Type -AssemblyName System.Drawing",
    "$img = [System.Drawing.Image]::FromFile(" + q(absPath) + ")",
    "$w = $img.Width; $h = $img.Height",
    "$bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)",
    "$g = [System.Drawing.Graphics]::FromImage($bmp)",
    "$g.DrawImage($img, 0, 0, $w, $h)",
    "$g.Dispose()",
    "$rect = New-Object System.Drawing.Rectangle(0, 0, $w, $h)",
    "$data = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)",
    "$stride = [Math]::Abs($data.Stride)",
    "$bytes = New-Object byte[] ($stride * $h)",
    "[System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $bytes, 0, $bytes.Length) | Out-Null",
    "$bmp.UnlockBits($data)",
    "$fs2 = [System.IO.File]::Create(" + q(rawOut) + ")",
    "$fs2.Write([BitConverter]::GetBytes($w), 0, 4)",
    "$fs2.Write([BitConverter]::GetBytes($h), 0, 4)",
    "$fs2.Write([BitConverter]::GetBytes($stride), 0, 4)",
    "$fs2.Write($bytes, 0, $bytes.Length)",
    "$fs2.Close()",
    "$img.Dispose()",
  ].join("\n");
  const child = spawn(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] },
  );
  const errTail: string[] = [];
  child.stderr.on("data", (d: Buffer) => errTail.push(d.toString("utf8")));
  const code = await new Promise<number>((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      resolve(1);
    }, 30000);
    child.on("exit", (c) => { clearTimeout(timer); resolve(c ?? 1); });
  });
  let rawFileOk = false;
  try { await fs.access(rawOut); rawFileOk = true; } catch { rawFileOk = false; }
  if (code !== 0 || !rawFileOk) {
    // existsSync on the promises fs is sync-safe here (we used the same handle for read).
    throw new Error("[screen_unsupported_image] the Windows image decode failed: " + errTail.join(" ").slice(-200));
  }
  const raw = await fs.readFile(rawOut);
  await fs.unlink(rawOut).catch(() => {});
  if (raw.length < 12) throw new Error("[screen_unsupported_image] the Windows image decode returned no pixels.");
  const width = raw.readInt32LE(0);
  const height = raw.readInt32LE(4);
  const stride = raw.readInt32LE(8);
  const raster = newRaster(width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = 12 + y * stride + x * 4;
      const o = (y * width + x) * 4;
      raster.data[o] = raw[p + 2];
      raster.data[o + 1] = raw[p + 1];
      raster.data[o + 2] = raw[p];
      raster.data[o + 3] = 255;
    }
  }
  return raster;
}
function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** Encode RGBA as an opaque 8-bit RGB PNG (the fallback when the JPEG encoder fails). */
export function pngEncode(src: Raster): Buffer {
  const { width, height } = src;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let o = 0;
  for (let y = 0; y < height; y++) {
    raw[o++] = 0;
    let p = y * width * 4;
    for (let x = 0; x < width; x++, p += 4) {
      raw[o++] = src.data[p];
      raw[o++] = src.data[p + 1];
      raw[o++] = src.data[p + 2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 3 })),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50,
  43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];

const BASE_QY = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56,
  68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];

const BASE_QC = (() => {
  const q = new Array<number>(64).fill(99);
  const head = [
    [17, 18, 24, 47],
    [18, 21, 26, 66],
    [24, 26, 56, 99],
    [47, 66, 99, 99],
  ];
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) q[y * 8 + x] = head[y][x];
  return q;
})();

/** Orthonormal 8-point DCT-II matrix: M[u*8 + x]. */
const DCT_M = (() => {
  const m = new Float64Array(64);
  for (let u = 0; u < 8; u++) {
    for (let x = 0; x < 8; x++) m[u * 8 + x] = (u === 0 ? Math.sqrt(1 / 8) : 0.5) * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
  }
  return m;
})();

function fdct8(block: Float64Array, tmp: Float64Array): void {
  for (let y = 0; y < 8; y++) {
    for (let u = 0; u < 8; u++) {
      let s = 0;
      for (let x = 0; x < 8; x++) s += DCT_M[u * 8 + x] * block[y * 8 + x];
      tmp[y * 8 + u] = s;
    }
  }
  for (let u = 0; u < 8; u++) {
    for (let v = 0; v < 8; v++) {
      let s = 0;
      for (let y = 0; y < 8; y++) s += DCT_M[v * 8 + y] * tmp[y * 8 + u];
      block[v * 8 + u] = s;
    }
  }
}

function category(value: number): number {
  let v = Math.abs(value);
  let n = 0;
  while (v) {
    n++;
    v >>= 1;
  }
  return n;
}

type HuffmanTable = { bits: number[]; vals: number[]; code: Int32Array; size: Uint8Array };

/** Optimal length-limited (16) Huffman table, JPEG Annex K.2 (index 256 is the reserved symbol). */
function buildHuffman(freqIn: number[]): HuffmanTable {
  const freq = new Array<number>(257).fill(0);
  for (let i = 0; i < 256; i++) freq[i] = freqIn[i] ?? 0;
  freq[256] = 1;
  const codesize = new Array<number>(257).fill(0);
  const others = new Array<number>(257).fill(-1);
  for (;;) {
    let c1 = -1;
    let v = 1e18;
    for (let i = 0; i <= 256; i++) {
      if (freq[i] && freq[i] <= v) {
        v = freq[i];
        c1 = i;
      }
    }
    let c2 = -1;
    v = 1e18;
    for (let i = 0; i <= 256; i++) {
      if (freq[i] && freq[i] <= v && i !== c1) {
        v = freq[i];
        c2 = i;
      }
    }
    if (c2 < 0) break;
    freq[c1] += freq[c2];
    freq[c2] = 0;
    codesize[c1]++;
    while (others[c1] >= 0) {
      c1 = others[c1];
      codesize[c1]++;
    }
    others[c1] = c2;
    codesize[c2]++;
    while (others[c2] >= 0) {
      c2 = others[c2];
      codesize[c2]++;
    }
  }
  const counts = new Array<number>(33).fill(0);
  for (let i = 0; i <= 256; i++) if (codesize[i]) counts[Math.min(32, codesize[i])]++;
  for (let i = 32; i > 16; i--) {
    while (counts[i] > 0) {
      let j = i - 2;
      while (counts[j] === 0) j--;
      counts[i] -= 2;
      counts[i - 1]++;
      counts[j + 1] += 2;
      counts[j]--;
    }
  }
  let top = 16;
  while (top > 0 && counts[top] === 0) top--;
  counts[top]--;
  const bits = counts.slice(1, 17);
  const symbols: number[] = [];
  for (let len = 1; len <= 32; len++) {
    for (let s = 0; s < 256; s++) if (codesize[s] === len) symbols.push(s);
  }
  const code = new Int32Array(256).fill(-1);
  const size = new Uint8Array(256);
  let next = 0;
  let k = 0;
  for (let len = 1; len <= 16; len++) {
    for (let n = 0; n < bits[len - 1]; n++) {
      const sym = symbols[k++];
      code[sym] = next++;
      size[sym] = len;
    }
    next <<= 1;
  }
  return { bits, vals: symbols.slice(0, k), code, size };
}

/** Baseline JPEG, 4:4:4, per-image optimal Huffman tables. quality 1-100. */
export function encodeJpeg(src: Raster, quality = 80): Buffer {
  const w = src.width;
  const h = src.height;
  const q = clampInt(Math.round(quality), 1, 100);
  const qscale = q < 50 ? 5000 / q : 200 - q * 2;
  const qY = new Int32Array(64);
  const qC = new Int32Array(64);
  for (let i = 0; i < 64; i++) {
    qY[i] = clampInt(Math.floor((BASE_QY[i] * qscale + 50) / 100), 1, 255);
    qC[i] = clampInt(Math.floor((BASE_QC[i] * qscale + 50) / 100), 1, 255);
  }
  const mw = Math.ceil(w / 8);
  const mh = Math.ceil(h / 8);
  const coefs = new Int16Array(mw * mh * 3 * 64);
  const blocks = [new Float64Array(64), new Float64Array(64), new Float64Array(64)];
  const tmp = new Float64Array(64);
  const s = src.data;
  for (let by = 0; by < mh; by++) {
    for (let bx = 0; bx < mw; bx++) {
      for (let y = 0; y < 8; y++) {
        const sy = Math.min(h - 1, by * 8 + y);
        for (let x = 0; x < 8; x++) {
          const sx = Math.min(w - 1, bx * 8 + x);
          const p = (sy * w + sx) * 4;
          const r = s[p];
          const g = s[p + 1];
          const b = s[p + 2];
          const i = y * 8 + x;
          blocks[0][i] = 0.299 * r + 0.587 * g + 0.114 * b - 128;
          blocks[1][i] = -0.168736 * r - 0.331264 * g + 0.5 * b;
          blocks[2][i] = 0.5 * r - 0.418688 * g - 0.081312 * b;
        }
      }
      const base = (by * mw + bx) * 192;
      for (let c = 0; c < 3; c++) {
        fdct8(blocks[c], tmp);
        const qt = c === 0 ? qY : qC;
        const o = base + c * 64;
        for (let k = 0; k < 64; k++) {
          const nat = ZIGZAG[k];
          coefs[o + k] = Math.round(blocks[c][nat] / qt[nat]);
        }
      }
    }
  }
  const dcFreq = [new Array<number>(256).fill(0), new Array<number>(256).fill(0)];
  const acFreq = [new Array<number>(256).fill(0), new Array<number>(256).fill(0)];
  const pred = [0, 0, 0];
  const nBlocks = mw * mh;
  for (let m = 0; m < nBlocks; m++) {
    for (let c = 0; c < 3; c++) {
      const t = c === 0 ? 0 : 1;
      const o = m * 192 + c * 64;
      const diff = coefs[o] - pred[c];
      pred[c] = coefs[o];
      dcFreq[t][category(diff)]++;
      let run = 0;
      for (let k = 1; k < 64; k++) {
        const v = coefs[o + k];
        if (v === 0) {
          run++;
          continue;
        }
        while (run > 15) {
          acFreq[t][0xf0]++;
          run -= 16;
        }
        acFreq[t][(run << 4) | category(v)]++;
        run = 0;
      }
      if (run > 0) acFreq[t][0]++;
    }
  }
  const dcT = [buildHuffman(dcFreq[0]), buildHuffman(dcFreq[1])];
  const acT = [buildHuffman(acFreq[0]), buildHuffman(acFreq[1])];

  let cap = Math.max(4096, w * h) + 2048;
  let out = new Uint8Array(cap);
  let len = 0;
  const put = (b: number): void => {
    if (len >= cap) {
      cap *= 2;
      const bigger = new Uint8Array(cap);
      bigger.set(out);
      out = bigger;
    }
    out[len++] = b;
  };
  const put16 = (v: number): void => {
    put((v >> 8) & 255);
    put(v & 255);
  };
  const marker = (m: number): void => {
    put(0xff);
    put(m);
  };
  marker(0xd8);
  marker(0xe0);
  put16(16);
  for (const b of [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]) put(b);
  for (let t = 0; t < 2; t++) {
    marker(0xdb);
    put16(67);
    put(t);
    const qt = t === 0 ? qY : qC;
    for (let k = 0; k < 64; k++) put(qt[ZIGZAG[k]]);
  }
  marker(0xc0);
  put16(17);
  put(8);
  put16(h);
  put16(w);
  put(3);
  put(1);
  put(0x11);
  put(0);
  put(2);
  put(0x11);
  put(1);
  put(3);
  put(0x11);
  put(1);
  const writeTable = (cls: number, id: number, tbl: HuffmanTable): void => {
    marker(0xc4);
    put16(2 + 1 + 16 + tbl.vals.length);
    put((cls << 4) | id);
    for (const b of tbl.bits) put(b);
    for (const v of tbl.vals) put(v);
  };
  writeTable(0, 0, dcT[0]);
  writeTable(1, 0, acT[0]);
  writeTable(0, 1, dcT[1]);
  writeTable(1, 1, acT[1]);
  marker(0xda);
  put16(12);
  put(3);
  put(1);
  put(0x00);
  put(2);
  put(0x11);
  put(3);
  put(0x11);
  put(0);
  put(63);
  put(0);

  let bitBuf = 0;
  let bitCnt = 0;
  const bits = (code: number, n: number): void => {
    if (n === 0) return;
    bitBuf = (bitBuf << n) | (code & ((1 << n) - 1));
    bitCnt += n;
    while (bitCnt >= 8) {
      const byte = (bitBuf >> (bitCnt - 8)) & 255;
      put(byte);
      if (byte === 255) put(0);
      bitCnt -= 8;
    }
    bitBuf &= (1 << bitCnt) - 1;
  };
  const emit = (tbl: HuffmanTable, sym: number): void => bits(tbl.code[sym], tbl.size[sym]);
  pred[0] = pred[1] = pred[2] = 0;
  for (let m = 0; m < nBlocks; m++) {
    for (let c = 0; c < 3; c++) {
      const t = c === 0 ? 0 : 1;
      const o = m * 192 + c * 64;
      const diff = coefs[o] - pred[c];
      pred[c] = coefs[o];
      const cat = category(diff);
      emit(dcT[t], cat);
      bits(diff < 0 ? diff - 1 : diff, cat);
      let run = 0;
      for (let k = 1; k < 64; k++) {
        const v = coefs[o + k];
        if (v === 0) {
          run++;
          continue;
        }
        while (run > 15) {
          emit(acT[t], 0xf0);
          run -= 16;
        }
        const vc = category(v);
        emit(acT[t], (run << 4) | vc);
        bits(v < 0 ? v - 1 : v, vc);
        run = 0;
      }
      if (run > 0) emit(acT[t], 0);
    }
  }
  if (bitCnt > 0) bits((1 << (8 - bitCnt)) - 1, 8 - bitCnt);
  marker(0xd9);
  return Buffer.from(out.buffer, 0, len);
}

// ---------------------------------------------------------------------------
// Block 4 - detection: pure-JS edge detector, reading order, key names
// ---------------------------------------------------------------------------

/** A raw detection in the pixel space of the raster that was scanned. */
export type Detection = {
  box: [number, number, number, number];
  score: number;
  label?: string;
  role?: string;
  source: DetectorName;
  /** UIA runtime id (Windows): finds this control again later. Internal - never sent to the model. */
  runtimeId?: number[];
  /** UIA automation id (Windows): the stable identity of a control. Internal - never sent to the model. */
  automationId?: string;
};

/** One OCR line: a text span with its bounding box, in GLOBAL physical pixels. */
export type OcrLine = {
  box: [number, number, number, number];
  text: string;
  /** 0-1 recognition confidence (0 when the engine does not report one). */
  confidence: number;
};

function boxIou(a: [number, number, number, number], b: [number, number, number, number]): number {
  const ix = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const iy = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const inter = ix * iy;
  if (inter <= 0) return 0;
  const areaA = (a[2] - a[0]) * (a[3] - a[1]);
  const areaB = (b[2] - b[0]) * (b[3] - b[1]);
  return inter / (areaA + areaB - inter);
}

/** Greedy non-maximum suppression: highest score first, drop boxes overlapping a kept one. */
export function suppressOverlaps(detections: Detection[], threshold: number): Detection[] {
  const sorted = detections.slice().sort((a, b) => b.score - a.score);
  const kept: Detection[] = [];
  for (const candidate of sorted) {
    if (kept.every((other) => boxIou(candidate.box, other.box) <= threshold)) kept.push(candidate);
  }
  return kept;
}

/**
 * Tier-2 detector, no model: Sobel-ish edges -> close small gaps (letters merge into words,
 * borders into buttons) -> connected components -> size/aspect/fill filters -> container
 * suppression -> NMS. Works on any pixels (canvas, games, GPU UIs); less precise than the
 * accessibility tree, so the caller prefers a11y when the backend has it.
 */
export function detectEdgeElements(
  src: Raster,
  options: { confidence?: number; iou?: number; max?: number } = {},
): Detection[] {
  const confidence = options.confidence ?? 0.3;
  const iouLimit = options.iou ?? 0.45;
  const maxOut = options.max ?? 75;
  const work = Math.min(1, 800 / src.width);
  const small = work < 1 ? scaleRaster(src, src.width * work, src.height * work) : src;
  const w = small.width;
  const h = small.height;
  if (w < 16 || h < 16) return [];
  const gray = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = (small.data[p] * 77 + small.data[p + 1] * 150 + small.data[p + 2] * 29) >> 8;
  }
  const mask = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const mag = Math.abs(gray[i + 1] - gray[i - 1]) + Math.abs(gray[i + w] - gray[i - w]);
      if (mag > 28) mask[i] = 1;
    }
  }
  const gapH = 5;
  const gapV = 2;
  for (let y = 0; y < h; y++) {
    let last = -1000;
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      if (x - last > 1 && x - last <= gapH + 1) for (let k = last + 1; k < x; k++) mask[y * w + k] = 1;
      last = x;
    }
  }
  for (let x = 0; x < w; x++) {
    let last = -1000;
    for (let y = 0; y < h; y++) {
      if (!mask[y * w + x]) continue;
      if (y - last > 1 && y - last <= gapV + 1) for (let k = last + 1; k < y; k++) mask[k * w + x] = 1;
      last = y;
    }
  }
  const seen = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  const found: Detection[] = [];
  const maxArea = w * h * 0.4;
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || seen[start]) continue;
    let sp = 0;
    stack[sp++] = start;
    seen[start] = 1;
    let minX = w;
    let maxX = 0;
    let minY = h;
    let maxY = 0;
    let count = 0;
    while (sp > 0) {
      const i = stack[--sp];
      const x = i % w;
      const y = (i - x) / w;
      count++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x > 0 && mask[i - 1] && !seen[i - 1]) {
        seen[i - 1] = 1;
        stack[sp++] = i - 1;
      }
      if (x < w - 1 && mask[i + 1] && !seen[i + 1]) {
        seen[i + 1] = 1;
        stack[sp++] = i + 1;
      }
      if (y > 0 && mask[i - w] && !seen[i - w]) {
        seen[i - w] = 1;
        stack[sp++] = i - w;
      }
      if (y < h - 1 && mask[i + w] && !seen[i + w]) {
        seen[i + w] = 1;
        stack[sp++] = i + w;
      }
    }
    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    const area = bw * bh;
    if (bw < 6 || bh < 6 || area > maxArea || (bw > w * 0.9 && bh > h * 0.9)) continue;
    if (Math.max(bw, bh) / Math.min(bw, bh) > 25) continue;
    const fill = count / area;
    if (fill < 0.08) continue;
    const score = Math.min(1, 0.25 + fill * 0.9);
    if (score < confidence) continue;
    found.push({
      box: [
        Math.max(0, Math.floor((minX - 1) / work)),
        Math.max(0, Math.floor((minY - 1) / work)),
        Math.min(src.width, Math.ceil((maxX + 2) / work)),
        Math.min(src.height, Math.ceil((maxY + 2) / work)),
      ],
      score,
      source: "edges",
    });
  }
  const capped = found.sort((a, b) => b.score - a.score).slice(0, 600);
  const bySize = capped.slice().sort((a, b) => area2(b.box) - area2(a.box));
  const drop = new Set<Detection>();
  for (const big of bySize) {
    let inside = 0;
    for (const other of capped) {
      if (other === big || area2(other.box) >= area2(big.box) * 0.6) continue;
      if (other.box[0] >= big.box[0] - 2 && other.box[1] >= big.box[1] - 2 && other.box[2] <= big.box[2] + 2 && other.box[3] <= big.box[3] + 2) inside++;
      if (inside >= 2) break;
    }
    if (inside >= 2) drop.add(big);
  }
  const survivors = capped.filter((d) => !drop.has(d));
  return suppressOverlaps(survivors, iouLimit).slice(0, maxOut);
}

function area2(box: [number, number, number, number]): number {
  return (box[2] - box[0]) * (box[3] - box[1]);
}

/**
 * Reading order (top to bottom, left to right in 16px bands), keep the best maxOut, then number
 * the survivors from 1. Boxes are translated by (offsetX, offsetY) into global coordinates.
 */
export function numberElements(detections: Detection[], maxOut: number, offsetX: number, offsetY: number): UIElement[] {
  const best = detections
    .slice()
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, maxOut));
  best.sort((a, b) => {
    const ba = Math.floor((a.box[1] + a.box[3]) / 2 / 16);
    const bb = Math.floor((b.box[1] + b.box[3]) / 2 / 16);
    return ba !== bb ? ba - bb : a.box[0] - b.box[0];
  });
  return best.map((d, index) => {
    const box: [number, number, number, number] = [d.box[0] + offsetX, d.box[1] + offsetY, d.box[2] + offsetX, d.box[3] + offsetY];
    return {
      id: index + 1,
      box,
      center: [Math.round((box[0] + box[2]) / 2), Math.round((box[1] + box[3]) / 2)],
      score: d.score,
      source: d.source,
      ...(d.label ? { label: d.label } : {}),
      ...(d.role ? { role: d.role } : {}),
      ...(d.runtimeId ? { runtimeId: d.runtimeId } : {}),
      ...(d.automationId ? { automationId: d.automationId } : {}),
    };
  });
}

const KEY_ALIASES: Record<string, string> = {
  control: "ctrl", leftcontrol: "ctrl", rightcontrol: "ctrl", lctrl: "ctrl", rctrl: "ctrl", leftctrl: "ctrl", rightctrl: "ctrl", lcontrol: "ctrl", rcontrol: "ctrl",
  leftshift: "shift", rightshift: "shift", lshift: "shift", rshift: "shift",
  option: "alt", opt: "alt", menu: "alt", leftalt: "alt", rightalt: "alt", lalt: "alt", ralt: "alt", altgr: "alt",
  win: "meta", windows: "meta", super: "meta", cmd: "meta", command: "meta", lwin: "meta", rwin: "meta", leftwin: "meta", rightwin: "meta",
  leftmeta: "meta", rightmeta: "meta", leftsuper: "meta", rightsuper: "meta", leftcommand: "meta", rightcommand: "meta", leftcmd: "meta", rightcmd: "meta",
  esc: "escape", return: "enter", del: "delete", bksp: "backspace", ins: "insert",
  pgup: "pageup", prior: "pageup", pgdn: "pagedown", pgdown: "pagedown", next: "pagedown",
  spacebar: "space", leftarrow: "left", rightarrow: "right", uparrow: "up", downarrow: "down",
  prtsc: "printscreen", prtscr: "printscreen", caps: "capslock",
};

/** One lower-case spelling per key so every backend and the policy agree (ctrl, meta, enter...). */
export function canonicalKey(name: string): string {
  const k = String(name).trim().toLowerCase().replace(/[\s_-]+/g, "");
  return KEY_ALIASES[k] ?? k;
}

// ---------------------------------------------------------------------------
// Block 5 - set-of-mark rendering
// ---------------------------------------------------------------------------

const MARK_COLORS: Rgb[] = [
  [255, 59, 48],
  [52, 199, 89],
  [10, 132, 255],
  [255, 149, 0],
  [175, 82, 222],
];

/**
 * Rulers in a margin OUTSIDE the picture (nothing gets covered). Labels are GLOBAL physical pixels, the
 * same space clicks use, so they stay right however much a viewer downscales the image.
 */
export function addRulers(image: Raster, k: number, originX: number, originY: number): Raster {
  const step = [50, 100, 200, 250, 500, 1000, 2000].find((s) => s * k >= 90) ?? 5000;
  const spanX = Math.round(image.width / k);
  const spanY = Math.round(image.height / k);
  const side = Math.max(textSize(String(originY), 2).w, textSize(String(originY + spanY), 2).w) + 8;
  const band = textSize("0", 2).h + 8;
  const out = newRaster(image.width + side * 2, image.height + band * 2);
  const ink: Rgb = [255, 255, 255];
  fillRect(out, 0, 0, out.width, out.height, [32, 32, 32]);
  for (let y = 0; y < image.height; y++) {
    const row = y * image.width * 4;
    out.data.set(image.data.subarray(row, row + image.width * 4), ((y + band) * out.width + side) * 4);
  }
  // Both ends are always labelled; a round value too close to an end is dropped.
  const marks = (from: number, span: number, gap: number): number[] => {
    const to = from + span;
    const list = [from];
    for (let v = Math.ceil(from / step) * step; v < to; v += step) {
      if ((v - from) * k >= gap && (to - v) * k >= gap) list.push(v);
    }
    list.push(to);
    return list;
  };
  for (const v of marks(originX, spanX, textSize(String(originX + spanX), 2).w + 6)) {
    const x = side + Math.min(image.width - 1, Math.round((v - originX) * k));
    const text = String(v);
    const lx = clampInt(x - textSize(text, 2).w / 2, 0, out.width - textSize(text, 2).w);
    fillRect(out, x - 1, band - 6, x + 1, band, ink);
    fillRect(out, x - 1, out.height - band, x + 1, out.height - band + 6, ink);
    drawDigits(out, text, lx, 0, 2, ink, null);
    drawDigits(out, text, lx, out.height - band + 6, 2, ink, null);
  }
  for (const v of marks(originY, spanY, band)) {
    const y = band + Math.min(image.height - 1, Math.round((v - originY) * k));
    const text = String(v);
    const size = textSize(text, 2);
    const ly = clampInt(y - size.h / 2, 0, out.height - size.h);
    fillRect(out, side - 6, y - 1, side, y + 1, ink);
    fillRect(out, out.width - side, y - 1, out.width - side + 6, y + 1, ink);
    drawDigits(out, text, side - size.w - 6, ly, 2, ink, null);
    drawDigits(out, text, out.width - side + 6, ly, 2, ink, null);
  }
  return out;
}

const GRID_STEP = 100;
const GRID_ALPHA = 0.15;

/** The last-click mark: a red cross with an open centre, so the target stays visible. */
export function drawCross(image: Raster, cx: number, cy: number): void {
  const red: Rgb = [255, 40, 40];
  const put = (x: number, y: number) => {
    if (x >= 0 && y >= 0 && x < image.width && y < image.height) blendPixel(image, x, y, red, 1);
  };
  for (let d = 4; d <= 14; d++) {
    for (let w = 0; w < 2; w++) {
      put(cx + d, cy + w);
      put(cx - d, cy + w);
      put(cx + w, cy + d);
      put(cx + w, cy - d);
    }
  }
}

/** Move elements into another origin (global -> client). */
function shiftElements(list: UIElement[], dx: number, dy: number): UIElement[] {
  if (!dx && !dy) return list;
  return list.map((e) => ({
    ...e,
    box: [e.box[0] - dx, e.box[1] - dy, e.box[2] - dx, e.box[3] - dy] as Box,
    center: [e.center[0] - dx, e.center[1] - dy] as [number, number],
  }));
}

async function rememberClick(backend: ScreenBackend, hwnd: number | undefined, point: [number, number]): Promise<void> {
  sessionState.lastClick = { x: point[0], y: point[1] };
  if (!hwnd || !backend.clientRect) return;
  try {
    const r = await backend.clientRect(hwnd, false);
    const x = point[0] - r.x;
    const y = point[1] - r.y;
    if (x >= 0 && y >= 0 && x < r.width && y < r.height) sessionState.lastClick = { x, y, hwnd };
  } catch {
    // The click may have closed the window: the global point is still right.
  }
}

/** The last click in global pixels; null when none, or its window is gone or minimized. */
async function lastClickPoint(backend: ScreenBackend): Promise<[number, number] | null> {
  const click = sessionState.lastClick;
  if (!click) return null;
  if (!click.hwnd || !backend.clientRect) return [click.x, click.y];
  try {
    const r = await backend.clientRect(click.hwnd, false);
    return [r.x + click.x, r.y + click.y];
  } catch {
    return null;
  }
}

/**
 * Scale the region to outW, draw the optional coordinate grid and the numbered boxes, encode.
 * localElements are in the region's own pixels; originX/Y are the region's GLOBAL origin (for the
 * grid labels).
 */
export function renderMarked(
  region: Raster,
  localElements: UIElement[],
  settings: { outW: number; quality: number; grid?: boolean; originX: number; originY: number; ruler?: boolean; png?: boolean; mark?: [number, number] },
): { data: Buffer; mime: string; width: number; height: number } {
  const k = settings.outW / region.width;
  const canvas = scaleRaster(region, settings.outW, Math.round(region.height * k));
  const copy = canvas === region ? { width: canvas.width, height: canvas.height, data: canvas.data.slice() } : canvas;
  if (settings.grid) {
    const white: Rgb = [255, 255, 255];
    const first = (origin: number) => Math.ceil(origin / GRID_STEP) * GRID_STEP;
    for (let gx = first(settings.originX); (gx - settings.originX) * k < copy.width; gx += GRID_STEP) {
      const lx = Math.round((gx - settings.originX) * k);
      if (lx >= copy.width) break;
      for (let y = 0; y < copy.height; y++) if (y % 8 < 4) blendPixel(copy, lx, y, white, GRID_ALPHA);
    }
    for (let gy = first(settings.originY); (gy - settings.originY) * k < copy.height; gy += GRID_STEP) {
      const ly = Math.round((gy - settings.originY) * k);
      if (ly >= copy.height) break;
      for (let x = 0; x < copy.width; x++) if (x % 8 < 4) blendPixel(copy, x, ly, white, GRID_ALPHA);
    }
  }
  for (const el of localElements) {
    const color = MARK_COLORS[(el.id - 1) % MARK_COLORS.length];
    const x1 = el.box[0] * k;
    const y1 = el.box[1] * k;
    const x2 = el.box[2] * k;
    const y2 = el.box[3] * k;
    strokeRect(copy, x1, y1, x2, y2, color, 2);
    const text = String(el.id);
    const size = textSize(text, 2);
    // The badge stays outside the box so it never hides the control's own text.
    let lx = x1;
    let ly = y1 - size.h;
    if (ly < 0) {
      if (y2 + size.h <= copy.height) ly = y2;
      else {
        ly = Math.max(0, y1);
        lx = x1 >= size.w ? x1 - size.w : x2;
      }
    }
    drawDigits(copy, text, lx, ly, 2, [255, 255, 255], color);
  }
  if (settings.mark) drawCross(copy, Math.round(settings.mark[0] * k), Math.round(settings.mark[1] * k));
  const final = settings.ruler ? addRulers(copy, k, settings.originX, settings.originY) : copy;
  const size = { width: final.width, height: final.height };
  if (settings.png) return { data: pngEncode(final), mime: "image/png", ...size };
  try {
    return { data: encodeJpeg(final, settings.quality), mime: "image/jpeg", ...size };
  } catch {
    return { data: pngEncode(final), mime: "image/png", ...size };
  }
}

// ---------------------------------------------------------------------------
// Block 6 - capture / input backends
// ---------------------------------------------------------------------------

/** What a backend captured; raster is RGBA in the target's own pixels. */
type CaptureTarget = {
  raster: Raster;
  /** Global physical origin of the raster. */
  offsetX: number;
  offsetY: number;
  scaleFactor: number;
  source: "monitor" | "window";
  title?: string;
  /** Native window handle (Windows window captures) for the accessibility query. */
  hwnd?: number;
  /** Non-fatal notes from the backend (a window capture that had to fall back, ...). */
  warnings?: string[];
};

type MouseKind = "click" | "double_click" | "right_click" | "move";

/** Where and what a control is, for the controls that have no automation id. */
type InvokeLocator = { x: number; y: number; name?: string; role?: string };

interface ScreenBackend {
  readonly name: string;
  /** Windows: the client area of a window in global pixels; activate brings it to the front. */
  clientRect?(hwnd: number, activate: boolean): Promise<{ x: number; y: number; width: number; height: number }>;
  capture(o: { windowTitle?: string; monitorIndex: number; hwnd?: number }): Promise<CaptureTarget>;
  /** Accessibility-tree controls in GLOBAL physical pixels (tier 1), when the OS offers them. */
  a11y?(target: CaptureTarget, budgetMs: number, max: number): Promise<Detection[]>;
  /** Windows.Media.Ocr text lines in GLOBAL physical pixels (Windows hosts that expose WinRT). */
  ocr?(x: number, y: number, w: number, h: number, maxLines: number, image?: Raster, skipBusy?: boolean): Promise<OcrLine[] & { busy?: boolean }>;
  listWindows?(): Promise<WindowInfo[]>;
  mouse(kind: MouseKind, x: number, y: number): Promise<void>;
  /** Press at the start, move in steps, release at the end - the real mouse (Windows only for now). */
  drag?(x1: number, y1: number, x2: number, y2: number, o: { button: 1 | 2; steps: number; holdMs: number }): Promise<void>;
  /** Windows: read the element at a point, or the one with this automation id - the stale-ID guard. */
  probe?(
    x: number,
    y: number,
    options?: { automationId?: string; hwnd?: number },
  ): Promise<{ name?: string; role?: string; automationId?: string; by?: string } | null>;
  /**
   * Windows: run a UIA pattern on an element (invoke / toggle / select / set value) - no mouse at all.
   * The element is found by its automation id; when it has none (Chromium, WinUI) the locator finds
   * it by position and only accepts a control with the same role and name.
   */
  invoke?(
    automationId: string,
    pattern: "invoke" | "toggle" | "select" | "value",
    value?: string,
    locator?: InvokeLocator,
  ): Promise<boolean>;
  typeText(text: string): Promise<void>;
  /** keys are already canonical (see canonicalKey). */
  hotkey(keys: string[]): Promise<void>;
  scroll(direction: "up" | "down" | "left" | "right", amount: number): Promise<void>;
  focus?(title: string): Promise<boolean>;
  foreground?(): Promise<string>;
  /** Failsafe: why the chain must stop (user moved the mouse / pressed Escape), or null. */
  interrupted?(expected: [number, number] | null): Promise<string | null>;
  dispose(): void;
}

const WIN_WORKER_SOURCE = "$ErrorActionPreference = 'Stop'\n$utf8 = New-Object System.Text.UTF8Encoding($false)\n[Console]::OutputEncoding = $utf8\n[Console]::InputEncoding = $utf8\n$csharp = @'\nusing System;\nusing System.Collections.Generic;\nusing System.Drawing;\nusing System.Drawing.Imaging;\nusing System.IO;\nusing System.Runtime.InteropServices;\nusing System.Text;\nusing System.Threading;\n\npublic static class W {\n  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }\n  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }\n  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }\n  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }\n  [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }\n  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }\n  delegate bool EnumProc(IntPtr h, IntPtr l);\n\n  [DllImport(\"user32.dll\")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);\n  [DllImport(\"user32.dll\")] static extern bool SetProcessDPIAware();\n  [DllImport(\"user32.dll\")] static extern uint GetDpiForSystem();\n  [DllImport(\"user32.dll\")] static extern bool EnumWindows(EnumProc p, IntPtr l);\n  [DllImport(\"user32.dll\")] static extern bool IsWindowVisible(IntPtr h);\n  [DllImport(\"user32.dll\")] static extern bool IsIconic(IntPtr h);\n  [DllImport(\"user32.dll\")] static extern bool GetWindowRect(IntPtr h, out RECT r);\n  [DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);\n  [DllImport(\"user32.dll\")] static extern IntPtr GetForegroundWindow();\n  [DllImport(\"user32.dll\")] static extern bool SetForegroundWindow(IntPtr h);\n  [DllImport(\"user32.dll\")] static extern bool ShowWindow(IntPtr h, int c);\n  [DllImport(\"user32.dll\")] static extern bool SetCursorPos(int x, int y);\n  [DllImport(\"user32.dll\")] static extern bool GetCursorPos(out POINT p);\n  [DllImport(\"user32.dll\")] static extern short GetAsyncKeyState(int vk);\n  [DllImport(\"user32.dll\")] static extern uint SendInput(uint n, INPUT[] i, int size);\n  [DllImport(\"dwmapi.dll\")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int size);\n  [DllImport(\"user32.dll\")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);\n  [DllImport(\"user32.dll\")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);\n\n  static string needle;\n  static IntPtr found;\n  static string foundTitle;\n  static EnumProc cb = new EnumProc(Collect);\n\n  public static void Init() {\n    try {\n      if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware();\n    } catch (Exception) {\n      try { SetProcessDPIAware(); } catch (Exception) { }\n    }\n  }\n\n  public static double Scale() {\n    try { return GetDpiForSystem() / 96.0; } catch (Exception) { return 1.0; }\n  }\n\n  static string TitleOf(IntPtr h) {\n    StringBuilder sb = new StringBuilder(512);\n    GetWindowText(h, sb, 512);\n    return sb.ToString();\n  }\n\n  static bool Usable(IntPtr h, string sub, out string title) {\n    title = null;\n    if (!IsWindowVisible(h) || IsIconic(h)) return false;\n    string t = TitleOf(h);\n    if (t.Length == 0) return false;\n    if (t.IndexOf(sub, StringComparison.OrdinalIgnoreCase) < 0) return false;\n    RECT r;\n    if (!GetWindowRect(h, out r) || r.Right - r.Left < 2 || r.Bottom - r.Top < 2) return false;\n    title = t;\n    return true;\n  }\n\n  static bool Collect(IntPtr h, IntPtr l) {\n    string t;\n    if (Usable(h, needle, out t)) { found = h; foundTitle = t; return false; }\n    return true;\n  }\n\n  [DllImport(\"user32.dll\")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);\n  [DllImport(\"dwmapi.dll\", EntryPoint = \"DwmGetWindowAttribute\")] static extern int DwmGetInt(IntPtr h, int a, out int v, int size);\n  public static string[] ListWindows() {\n    System.Collections.Generic.List<string> list = new System.Collections.Generic.List<string>();\n    EnumProc p = delegate(IntPtr h, IntPtr l) {\n      if (!IsWindowVisible(h)) return true;\n      string t = TitleOf(h);\n      if (t.Length == 0) return true;\n      int cloaked = 0;\n      if (DwmGetInt(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;\n      uint pid; GetWindowThreadProcessId(h, out pid);\n      list.Add(h.ToInt64() + \"\\t\" + pid + \"\\t\" + (IsIconic(h) ? 1 : 0) + \"\\t\" + t.Replace('\\t', ' '));\n      return true;\n    };\n    EnumWindows(p, IntPtr.Zero);\n    return list.ToArray();\n  }\n\n  public static string FindWindow(string sub, out IntPtr hwnd) {\n    needle = sub; found = IntPtr.Zero; foundTitle = null;\n    string t;\n    IntPtr fg = GetForegroundWindow();\n    if (fg != IntPtr.Zero && Usable(fg, sub, out t)) { hwnd = fg; return t; }\n    EnumWindows(cb, IntPtr.Zero);\n    hwnd = found;\n    return foundTitle;\n  }\n\n  public static bool FrameRect(IntPtr h, out int l, out int t, out int r, out int b) {\n    RECT rc = new RECT();\n    int hr = -1;\n    try { hr = DwmGetWindowAttribute(h, 9, out rc, Marshal.SizeOf(typeof(RECT))); } catch (Exception) { hr = -1; }\n    if (hr != 0) {\n      if (!GetWindowRect(h, out rc)) { l = 0; t = 0; r = 0; b = 0; return false; }\n    }\n    l = rc.Left; t = rc.Top; r = rc.Right; b = rc.Bottom;\n    return true;\n  }\n\n  [DllImport(\"user32.dll\")] static extern bool EnumChildWindows(IntPtr h, EnumProc p, IntPtr l);\n  [DllImport(\"user32.dll\", CharSet=CharSet.Unicode, EntryPoint=\"GetClassNameW\")] static extern int ClassNameRaw(IntPtr h, System.Text.StringBuilder s, int n);\n  [DllImport(\"oleacc.dll\")] static extern int AccessibleObjectFromWindow(IntPtr h, uint id, ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object o);\n\n  static string ClassOf(IntPtr h) { var s = new System.Text.StringBuilder(128); ClassNameRaw(h, s, 128); return s.ToString(); }\n\n  // Chromium and Electron build their accessibility tree only once a client asks\n  // for it: ask every renderer child window. Returns false for other toolkits.\n  public static bool WakeChromium(long top) {\n    IntPtr h = new IntPtr(top);\n    if (!ClassOf(h).StartsWith(\"Chrome_\")) return false;\n    EnumChildWindows(h, delegate(IntPtr c, IntPtr x) {\n      if (ClassOf(c) == \"Chrome_RenderWidgetHostHWND\") {\n        object o; Guid iid = new Guid(\"618736e0-3c3d-11cf-810c-00aa00389b71\");\n        try { AccessibleObjectFromWindow(c, 0xFFFFFFFC, ref iid, out o); } catch (Exception) { }\n      }\n      return true;\n    }, IntPtr.Zero);\n    return true;\n  }\n\n  public static long ForegroundHandle() { return GetForegroundWindow().ToInt64(); }\n\n  public static string ForegroundTitle() {\n    IntPtr h = GetForegroundWindow();\n    return h == IntPtr.Zero ? \"\" : TitleOf(h);\n  }\n\n  public static bool Focus(IntPtr h) {\n    if (IsIconic(h)) ShowWindow(h, 9);\n    return SetForegroundWindow(h);\n  }\n\n  public static void Capture(int x, int y, int w, int h, string path) {\n    using (Bitmap bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {\n      using (Graphics g = Graphics.FromImage(bmp)) {\n        g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);\n      }\n      WriteRaw(bmp, path);\n    }\n  }\n\n  public static void WriteRaw(Bitmap bmp, string path) {\n    int w = bmp.Width;\n    int hh = bmp.Height;\n    BitmapData d = bmp.LockBits(new Rectangle(0, 0, w, hh), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);\n    try {\n      int stride = Math.Abs(d.Stride);\n      byte[] buf = new byte[stride * hh];\n      Marshal.Copy(d.Scan0, buf, 0, buf.Length);\n      using (FileStream fs = new FileStream(path, FileMode.Create, FileAccess.Write)) {\n        fs.Write(BitConverter.GetBytes(w), 0, 4);\n        fs.Write(BitConverter.GetBytes(hh), 0, 4);\n        fs.Write(BitConverter.GetBytes(stride), 0, 4);\n        fs.Write(buf, 0, buf.Length);\n      }\n    } finally { bmp.UnlockBits(d); }\n  }\n\n  public static string CaptureWindow(IntPtr h, string path, out bool wasMinimized, out bool restored) {\n    // PrintWindow renders the window surface even when another window covers it. A minimized\n    // window is restored WITHOUT activating it (SW_SHOWNOACTIVATE) and minimized again right\n    // after the capture, so the user never sees it pop up.\n    wasMinimized = IsIconic(h);\n    restored = false;\n    if (wasMinimized) {\n      ShowWindow(h, 4);\n      SetWindowPos(h, new IntPtr(1), 0, 0, 0, 0, 0x0043);\n      Thread.Sleep(120);\n      restored = true;\n    }\n    int l = 0, t = 0, r = 0, b = 0;\n    if (!FrameRect(h, out l, out t, out r, out b)) {\n      if (wasMinimized) ShowWindow(h, 6);\n      return \"no_frame\";\n    }\n    int w = r - l;\n    int hh = b - t;\n    if (w < 2 || hh < 2) {\n      if (wasMinimized) ShowWindow(h, 6);\n      return \"empty\";\n    }\n    // PrintWindow draws from the GetWindowRect origin, which includes invisible resize borders;\n    // render that whole rect and keep the visible (DWM) part, so pixel (0,0) is really at (l,t).\n    RECT wr;\n    if (!GetWindowRect(h, out wr)) { wr.Left = l; wr.Top = t; wr.Right = r; wr.Bottom = b; }\n    string err = \"\";\n    using (Bitmap full = new Bitmap(Math.Max(w, wr.Right - wr.Left), Math.Max(hh, wr.Bottom - wr.Top), PixelFormat.Format32bppArgb)) {\n      using (Graphics g = Graphics.FromImage(full)) {\n        IntPtr hdc = g.GetHdc();\n        try {\n          if (!PrintWindow(h, hdc, 2)) err = \"print_failed\";\n        } finally {\n          g.ReleaseHdc(hdc);\n        }\n      }\n      Rectangle keep = new Rectangle(Math.Max(0, l - wr.Left), Math.Max(0, t - wr.Top), w, hh);\n      keep.Intersect(new Rectangle(0, 0, full.Width, full.Height));\n      using (Bitmap bmp = full.Clone(keep, full.PixelFormat)) WriteRaw(bmp, path);\n    }\n    if (wasMinimized) ShowWindow(h, 6);\n    return err;\n  }\n\n  [DllImport(\"user32.dll\")] static extern bool GetClientRect(IntPtr h, out RECT r);\n  [DllImport(\"user32.dll\")] static extern bool ClientToScreen(IntPtr h, ref POINT p);\n  // Client area in screen pixels - the origin of crop and of screen_act x/y with an hwnd.\n  public static string ClientBox(IntPtr h, bool activate, out int x, out int y, out int w, out int hh) {\n    x = 0; y = 0; w = 0; hh = 0;\n    if (IsIconic(h)) return \"the window is minimized; restore it first\";\n    if (activate) SetForegroundWindow(h);\n    RECT r; POINT p = new POINT();\n    if (!GetClientRect(h, out r) || !ClientToScreen(h, ref p)) return \"no window has this hwnd\";\n    x = p.X; y = p.Y; w = r.Right - r.Left; hh = r.Bottom - r.Top;\n    return \"\";\n  }\n\n  public static string WindowTitle(IntPtr h) {\n    return TitleOf(h);\n  }\n\n  static void Send(INPUT[] a) { SendInput((uint)a.Length, a, Marshal.SizeOf(typeof(INPUT))); }\n\n  static INPUT Mouse(uint flags, uint data) {\n    INPUT i = new INPUT();\n    i.type = 0;\n    i.u.mi.dwFlags = flags;\n    i.u.mi.mouseData = data;\n    return i;\n  }\n\n  static INPUT Key(ushort vk, ushort scan, uint flags) {\n    INPUT i = new INPUT();\n    i.type = 1;\n    i.u.ki.wVk = vk;\n    i.u.ki.wScan = scan;\n    i.u.ki.dwFlags = flags;\n    return i;\n  }\n\n  static bool Extended(int vk) {\n    return vk == 0x21 || vk == 0x22 || vk == 0x23 || vk == 0x24 || (vk >= 0x25 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C;\n  }\n\n  public static void MoveTo(int x, int y) { SetCursorPos(x, y); }\n\n  public static void Drag(int x1, int y1, int x2, int y2, int button, int steps, int hold) {\n    uint down = button == 2 ? 0x0008u : 0x0002u;\n    uint up = button == 2 ? 0x0010u : 0x0004u;\n    if (steps < 2) steps = 2;\n    SetCursorPos(x1, y1);\n    Thread.Sleep(60);\n    Send(new INPUT[] { Mouse(0x0001u, 0), Mouse(down, 0) });\n    try {\n      Thread.Sleep(hold);\n      for (int i = 1; i <= steps; i++) {\n        int cx; int cy; bool esc;\n        Cursor(out cx, out cy, out esc);\n        if (esc) break;\n        SetCursorPos(x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps);\n        Send(new INPUT[] { Mouse(0x0001u, 0) });\n        Thread.Sleep(16);\n      }\n      Thread.Sleep(60);\n    } finally {\n      Send(new INPUT[] { Mouse(up, 0) });\n    }\n  }\n\n  public static void Click(int x, int y, int button, int count) {\n    SetCursorPos(x, y);\n    Thread.Sleep(30);\n    uint down = button == 2 ? 0x0008u : 0x0002u;\n    uint up = button == 2 ? 0x0010u : 0x0004u;\n    for (int i = 0; i < count; i++) {\n      Send(new INPUT[] { Mouse(down, 0), Mouse(up, 0) });\n      if (i + 1 < count) Thread.Sleep(40);\n    }\n  }\n\n  public static void Wheel(int dx, int dy) {\n    if (dy != 0) Send(new INPUT[] { Mouse(0x0800u, unchecked((uint)dy)) });\n    if (dx != 0) Send(new INPUT[] { Mouse(0x1000u, unchecked((uint)dx)) });\n  }\n\n  public static void KeyChord(int[] vks) {\n    List<INPUT> list = new List<INPUT>();\n    for (int i = 0; i < vks.Length; i++) list.Add(Key((ushort)vks[i], 0, Extended(vks[i]) ? 1u : 0u));\n    for (int i = vks.Length - 1; i >= 0; i--) list.Add(Key((ushort)vks[i], 0, Extended(vks[i]) ? 3u : 2u));\n    Send(list.ToArray());\n  }\n\n  public static void TypeText(string s) {\n    int n = 0;\n    foreach (char c in s) {\n      if (c == '\\r') continue;\n      if (c == '\\n') { KeyChord(new int[] { 0x0D }); continue; }\n      if (c == '\\t') { KeyChord(new int[] { 0x09 }); continue; }\n      Send(new INPUT[] { Key(0, c, 4u), Key(0, c, 6u) });\n      n++;\n      if ((n & 31) == 0) Thread.Sleep(5);\n    }\n  }\n\n  public static void Cursor(out int x, out int y, out bool esc) {\n    POINT p;\n    GetCursorPos(out p);\n    x = p.X; y = p.Y;\n    esc = (GetAsyncKeyState(0x1B) & 0x8000) != 0;\n  }\n}\n'@\nAdd-Type -ReferencedAssemblies 'System.Drawing' -TypeDefinition $csharp\n$ocr = $true\n$ocrError = ''\n$ocrHelper = @'\nparam([string]$x, [string]$y, [string]$w, [string]$h, [string]$max, [string]$img)\n$ErrorActionPreference = \"Stop\"\n[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)\ntry {\n  Add-Type -AssemblyName System.Runtime.WindowsRuntime\n  $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]\n  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]\n  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]\n  $asTask = @([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation?1' })[0]\n  function Await($op, [type]$type) { $task = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $null = $task.Wait(-1); $task.Result }\n  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()\n  if ($null -eq $engine) { throw \"no OCR language pack is installed\" }\n  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($img)) ([Windows.Storage.StorageFile])\n  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])\n  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])\n  $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])\n  $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])\n  $stream.Dispose()\n  $lines = @($result.Lines | Select-Object -First ([int]$max) | ForEach-Object {\n    $rects = @($_.Words | ForEach-Object { $_.BoundingRect })\n    $l = ($rects | ForEach-Object { $_.X } | Measure-Object -Minimum).Minimum\n    $t = ($rects | ForEach-Object { $_.Y } | Measure-Object -Minimum).Minimum\n    $r = ($rects | ForEach-Object { $_.X + $_.Width } | Measure-Object -Maximum).Maximum\n    $bt = ($rects | ForEach-Object { $_.Y + $_.Height } | Measure-Object -Maximum).Maximum\n    @{ x = [int]$l + [int]$x; y = [int]$t + [int]$y; w = [int]($r - $l); h = [int]($bt - $t); c = 80; t = $_.Text }\n  })\n  Write-Output (\"available \" + (ConvertTo-Json -InputObject $lines -Compress))\n} catch {\n  Write-Output (\"unavailable \" + $_.Exception.Message)\n}\n'@\nfunction Run-Ocr {\n  param([int]$x, [int]$y, [int]$w, [int]$h, [int]$max, [string]$img)\n  $script = Join-Path $env:TEMP ('venira-ocr-' + [guid]::NewGuid().ToString('N') + '.ps1')\n  $result = Join-Path $env:TEMP ('venira-ocr-' + [guid]::NewGuid().ToString('N') + '.txt')\n  Set-Content -Path $script -Value $ocrHelper -Encoding ASCII\n  $proc = Start-Process -FilePath powershell.exe -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',$script,$x,$y,$w,$h,$max,('\"' + $img + '\"')) -PassThru -WindowStyle Hidden -RedirectStandardOutput $result\n  $sw = [Diagnostics.Stopwatch]::StartNew()\n  while (-not $proc.HasExited -and $sw.ElapsedMilliseconds -lt 25000) { Start-Sleep -Milliseconds 300 }\n  if (-not $proc.HasExited) { try { $proc.Kill() } catch { } }\n  $out = ''\n  if (Test-Path $result) { $out = (Get-Content $result -Raw -Encoding UTF8).Trim() }\n  Remove-Item $script, $result -ErrorAction SilentlyContinue\n  return $out\n}\n[W]::Init()\nAdd-Type -AssemblyName System.Windows.Forms\nAdd-Type -AssemblyName System.Drawing\n$uia = $true\ntry { Add-Type -AssemblyName UIAutomationClient; Add-Type -AssemblyName UIAutomationTypes } catch { $uia = $false }\ntry { Add-Type -AssemblyName WindowsBase } catch { }\n\nfunction Send($obj) {\n  [Console]::Out.WriteLine((ConvertTo-Json -InputObject $obj -Compress -Depth 5))\n  [Console]::Out.Flush()\n}\nfunction B64([string]$s) {\n  if ([string]::IsNullOrEmpty($s)) { return '' }\n  return $utf8.GetString([Convert]::FromBase64String($s))\n}\nfunction Get-Monitors {\n  $all = @([System.Windows.Forms.Screen]::AllScreens)\n  $ordered = @($all | Where-Object { $_.Primary }) + @($all | Where-Object { -not $_.Primary })\n  $list = @()\n  $i = 0\n  foreach ($s in $ordered) {\n    $list += ,@{ index = $i; x = $s.Bounds.X; y = $s.Bounds.Y; width = $s.Bounds.Width; height = $s.Bounds.Height; primary = [bool]$s.Primary }\n    $i++\n  }\n  return ,$list\n}\nfunction Get-Element([double]$x, [double]$y, $aid, [int64]$hwnd) {\n  if (-not $uia) { return $null }\n  $el = $null\n  $by = ''\n  # 1) the exact control: the same automation id inside the same window. FromRuntimeId is not\n  # usable here (it throws on most controls), the automation id is the stable identity.\n  if ($aid -and $aid.Length -gt 0) {\n    if ($hwnd -eq 0) { $hwnd = [W]::ForegroundHandle() }\n    if ($hwnd -ne 0) {\n      try {\n        $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd)\n        $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, [string]$aid)\n        $el = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)\n        if ($null -ne $el) { $by = 'aid' }\n      } catch { $el = $null }\n    }\n  }\n  # 2) whatever sits under the click point\n  if ($null -eq $el) {\n    try { $el = [System.Windows.Automation.AutomationElement]::FromPoint([System.Windows.Point]::new($x, $y)) } catch { $el = $null }\n    if ($null -ne $el) { $by = 'point' }\n  }\n  if ($null -eq $el) { return $null }\n  try {\n    $name = [string]$el.Current.Name\n    $role = ([string]$el.Current.ControlType.ProgrammaticName).Replace('ControlType.', '')\n    $id = ''\n    try { $id = [string]$el.Current.AutomationId } catch { $id = '' }\n    $hw = 0\n    try { $hw = [int64]$el.Current.NativeWindowHandle } catch { $hw = 0 }\n    return @{ name = $name; role = $role; aid = $id; hwnd = $hw; by = $by; el = $el }\n  } catch { return $null }\n}\nfunction Same-Label([string]$a, [string]$b) {\n  $sep = [char[]]@(' ', [char]9, [char]10, [char]13)\n  $x = [string]::Join(' ', $a.Split($sep, [StringSplitOptions]::RemoveEmptyEntries)).ToLower()\n  $y = [string]::Join(' ', $b.Split($sep, [StringSplitOptions]::RemoveEmptyEntries)).ToLower()\n  if ($x.Length -gt 40) { $x = $x.Substring(0, 40).Trim() }\n  if ($y.Length -gt 40) { $y = $y.Substring(0, 40).Trim() }\n  return ($x -eq $y)\n}\nfunction Resolve-ByPoint($hit, [string]$role, [string]$name) {\n  # the control under the point must be the one the agent saw: same role and same name, the deepest element or an ancestor up to 3 levels (a Button wraps its Text)\n  $cur = $hit.el\n  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker\n  for ($i = 0; $i -lt 4 -and $null -ne $cur; $i++) {\n    try {\n      $r = ([string]$cur.Current.ControlType.ProgrammaticName).Replace('ControlType.', '')\n      $n = [string]$cur.Current.Name\n      $okName = if ($name.Length -eq 0) { $i -eq 0 } else { Same-Label $n $name }\n      if ($r -eq $role -and $okName) { return @{ name = $n; role = $r; aid = ''; hwnd = 0; by = 'point'; el = $cur } }\n      $cur = $walker.GetParent($cur)\n    } catch { return $null }\n  }\n  return $null\n}\nfunction Get-Controls([int64]$hwnd, [int]$budget, [int]$max) {\n  if (-not $uia) { throw '[screen_unsupported] UI Automation is not available on this host' }\n  $sw = [Diagnostics.Stopwatch]::StartNew()\n  if ($hwnd -eq 0) { $hwnd = [W]::ForegroundHandle() }\n  if ($hwnd -eq 0) { return @() }\n  $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd)\n  $ct = [System.Windows.Automation.ControlType]\n  $prop = [System.Windows.Automation.AutomationElement]::ControlTypeProperty\n  $types = @($ct::Button, $ct::CheckBox, $ct::ComboBox, $ct::Edit, $ct::Hyperlink, $ct::ListItem, $ct::MenuItem, $ct::RadioButton, $ct::Slider, $ct::Spinner, $ct::SplitButton, $ct::TabItem, $ct::TreeItem, $ct::DataItem)\n  $conds = @()\n  foreach ($t in $types) { $conds += New-Object System.Windows.Automation.PropertyCondition($prop, $t) }\n  $anyType = [System.Windows.Automation.OrCondition]::new([System.Windows.Automation.Condition[]]$conds)\n  $visible = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::IsOffscreenProperty, $false)\n  $enabled = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::IsEnabledProperty, $true)\n  $cond = [System.Windows.Automation.AndCondition]::new([System.Windows.Automation.Condition[]]@($anyType, $visible, $enabled))\n  $cr = New-Object System.Windows.Automation.CacheRequest\n  $cr.Add([System.Windows.Automation.AutomationElement]::BoundingRectangleProperty)\n  $cr.Add([System.Windows.Automation.AutomationElement]::NameProperty)\n  $cr.Add([System.Windows.Automation.AutomationElement]::AutomationIdProperty)\n  $cr.Add([System.Windows.Automation.AutomationElement]::ControlTypeProperty)\n  $scope = $cr.Activate()\n  try { $nodes = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond) } finally { $scope.Dispose() }\n  $out = New-Object System.Collections.ArrayList\n  foreach ($e in $nodes) {\n    if ($sw.ElapsedMilliseconds -gt $budget) { break }\n    try {\n      $r = $e.Cached.BoundingRectangle\n      if ($r.IsEmpty -or $r.Width -lt 4 -or $r.Height -lt 4) { continue }\n      $role = ([string]$e.Cached.ControlType.ProgrammaticName).Replace('ControlType.', '')\n      $rt = @()\n      try { $rt = @($e.GetRuntimeId()) } catch { $rt = @() }\n      [void]$out.Add(@{ x1 = [int]$r.Left; y1 = [int]$r.Top; x2 = [int]$r.Right; y2 = [int]$r.Bottom; name = [string]$e.Cached.Name; role = $role; rt = $rt; aid = [string]$e.Cached.AutomationId })\n    } catch { continue }\n    if ($out.Count -ge $max) { break }\n  }\n  return ,$out\n}\n\n# First scan of a Chromium window only triggers its accessibility tree, so wait\n# and rescan until the element count stops growing. Once per window.\n$woken = @{}\nfunction Get-ControlsAwake([int64]$hwnd, [int]$budget, [int]$max) {\n  if ($hwnd -eq 0) { $hwnd = [W]::ForegroundHandle() }\n  $chromium = $false\n  if ($hwnd -ne 0 -and -not $woken.ContainsKey($hwnd)) { $chromium = [W]::WakeChromium($hwnd) }\n  $els = Get-Controls $hwnd $budget $max\n  if (-not $chromium) { return ,$els }\n  for ($i = 0; $i -lt 3 -and $els.Count -lt $max; $i++) {\n    Start-Sleep -Milliseconds 400\n    $next = Get-Controls $hwnd $budget $max\n    if ($next.Count -le $els.Count) { break }\n    $els = $next\n  }\n  $woken[$hwnd] = $true\n  return ,$els\n}\n\nSend @{ ready = $true; scale = [W]::Scale(); uia = $uia; ocr = $ocr; ocr_error = $ocrError }\nwhile ($true) {\n  $line = [Console]::In.ReadLine()\n  if ($null -eq $line) { break }\n  if ($line.Trim().Length -eq 0) { continue }\n  $id = 0\n  try {\n    $req = $line | ConvertFrom-Json\n    $id = [int]$req.id\n    switch ($req.cmd) {\n      'ping' { Send @{ id = $id; ok = $true; scale = [W]::Scale(); monitors = (Get-Monitors) } }\n      'capture' {\n        $title = B64 $req.titleB64\n        $hwnd = [IntPtr]::Zero\n        $matched = $null\n        $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen\n        if ($title.Length -gt 0) {\n          $matched = [W]::FindWindow($title, [ref]$hwnd)\n          if ([string]::IsNullOrEmpty($matched)) { throw '[screen_target] no visible window has a title containing that text' }\n          [int]$l = 0; [int]$t = 0; [int]$r = 0; [int]$b = 0\n          [void][W]::FrameRect($hwnd, [ref]$l, [ref]$t, [ref]$r, [ref]$b)\n          $x = [Math]::Max($l, $vs.Left); $y = [Math]::Max($t, $vs.Top)\n          $w = [Math]::Min($r, $vs.Right) - $x; $h = [Math]::Min($b, $vs.Bottom) - $y\n        } else {\n          $mons = Get-Monitors\n          $idx = [int]$req.monitor\n          if ($idx -lt 0 -or $idx -ge $mons.Count) { throw \"[screen_target] monitor index $idx does not exist (found $($mons.Count))\" }\n          $m = $mons[$idx]\n          $x = $m.x; $y = $m.y; $w = $m.width; $h = $m.height\n        }\n        if ($w -lt 2 -or $h -lt 2) { throw '[screen_target] the target area is empty' }\n        [W]::Capture([int]$x, [int]$y, [int]$w, [int]$h, [string]$req.path)\n        Send @{ id = $id; ok = $true; x = $x; y = $y; width = $w; height = $h; scale = [W]::Scale(); title = $matched; hwnd = [int64]$hwnd }\n      }\n      'capture_window' {\n        [IntPtr]$hw = [IntPtr]([int64]$req.hwnd)\n        if ($hw -eq [IntPtr]::Zero) { throw '[screen_target] capture_window needs an hwnd' }\n        [bool]$wm = $false\n        [bool]$rs = $false\n        $err = [W]::CaptureWindow($hw, [string]$req.path, [ref]$wm, [ref]$rs)\n        if ($err -ne '') { throw \"[screen_window_capture_unsupported] the window surface could not be rendered ($err)\" }\n        [int]$l = 0; [int]$t = 0; [int]$r = 0; [int]$b = 0\n        [void][W]::FrameRect($hw, [ref]$l, [ref]$t, [ref]$r, [ref]$b)\n        Send @{ id = $id; ok = $true; x = $l; y = $t; width = ($r - $l); height = ($b - $t); scale = [W]::Scale(); title = [W]::WindowTitle($hw); hwnd = [int64]$req.hwnd; was_minimized = $wm; restored = $rs }\n      }\n      'windows' {\n        $names = @{}\n        Get-Process | ForEach-Object { $names[[int]$_.Id] = $_.ProcessName }\n        $wins = @([W]::ListWindows() | ForEach-Object {\n          $p = $_.Split([char]9)\n          @{ hwnd = [int64]$p[0]; pid = [int]$p[1]; process = [string]$names[[int]$p[1]]; minimized = ($p[2] -eq '1'); title = $p[3] }\n        })\n        Send @{ id = $id; ok = $true; windows = $wins }\n      }\n      'a11y' {\n        $els = Get-ControlsAwake ([int64]$req.hwnd) ([int]$req.budget) ([int]$req.max)\n        Send @{ id = $id; ok = $true; elements = @($els) }\n      }\n      'ocr' {\n        $out = Run-Ocr ([int]$req.x) ([int]$req.y) ([int]$req.w) ([int]$req.h) ([int]$req.max) $(if ($req.path) { [string]$req.path } else { '-' })\n        if ($out.StartsWith('available ')) {\n          $json = $out.Substring(10)\n          $lines = $json | ConvertFrom-Json\n          Send @{ id = $id; ok = $true; lines = @($lines) }\n        } else {\n          Send @{ id = $id; ok = $false; error = ('ocr_unavailable: ' + ($out -replace '^unavailable ', '')) }\n        }\n      }\n      'probe' {\n        $el = Get-Element ([double]$req.x) ([double]$req.y) ([string]$req.aid) ([int64]$req.hwnd)\n        if ($null -eq $el) { Send @{ id = $id; ok = $false; error = 'probe_unresolved' } }\n        else { Send @{ id = $id; ok = $true; name = $el.name; role = $el.role; aid = $el.aid; hwnd = $el.hwnd; by = $el.by } }\n      }\n      'invoke' {\n        $el = Get-Element ([double]$req.x) ([double]$req.y) ([string]$req.aid) ([int64]$req.hwnd)\n        if ($null -ne $el -and $el.by -eq 'point') { $el = Resolve-ByPoint $el ([string]$req.role) (B64 ([string]$req.nameB64)) }\n        if ($null -eq $el) { Send @{ id = $id; ok = $false; error = 'element_unresolved' } }\n        else {\n          $applied = $false\n          $pattern = [string]$req.pattern\n          try {\n            $ae = $el.el\n            if ($pattern -eq 'invoke') {\n              $p = $ae.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)\n              $p.Invoke()\n              $applied = $true\n            } elseif ($pattern -eq 'toggle') {\n              $p = $ae.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)\n              $p.Toggle()\n              $applied = $true\n            } elseif ($pattern -eq 'select') {\n              $p = $ae.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)\n              $p.Select()\n              $applied = $true\n            } elseif ($pattern -eq 'value') {\n              $p = $ae.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)\n              $p.SetValue((B64 ([string]$req.valueB64)))\n              $applied = $true\n            }\n          } catch { $applied = $false }\n          Send @{ id = $id; ok = $true; applied = $applied; pattern = $pattern; by = $el.by }\n        }\n      }\n      'click' { [W]::Click([int]$req.x, [int]$req.y, [int]$req.button, [int]$req.count); Send @{ id = $id; ok = $true } }\n      'move' { [W]::MoveTo([int]$req.x, [int]$req.y); Send @{ id = $id; ok = $true } }\n      'drag' { [W]::Drag([int]$req.x, [int]$req.y, [int]$req.x2, [int]$req.y2, [int]$req.button, [int]$req.steps, [int]$req.hold); Send @{ id = $id; ok = $true } }\n      'type' { [W]::TypeText((B64 $req.textB64)); Send @{ id = $id; ok = $true } }\n      'keys' { $vks = [int[]]@($req.vks); [W]::KeyChord($vks); Send @{ id = $id; ok = $true } }\n      'wheel' { [W]::Wheel([int]$req.dx, [int]$req.dy); Send @{ id = $id; ok = $true } }\n      'focus' {\n        $ft = B64 $req.titleB64\n        $fh = [IntPtr]::Zero\n        $fm = [W]::FindWindow($ft, [ref]$fh)\n        $did = $false\n        if (-not [string]::IsNullOrEmpty($fm)) { $did = [W]::Focus($fh) }\n        Send @{ id = $id; ok = $true; focused = $did; title = $fm }\n      }\n      'foreground' { Send @{ id = $id; ok = $true; title = [W]::ForegroundTitle() } }\n      'cursor' {\n        [int]$cx = 0; [int]$cy = 0; [bool]$esc = $false\n        [W]::Cursor([ref]$cx, [ref]$cy, [ref]$esc)\n        Send @{ id = $id; ok = $true; x = $cx; y = $cy; esc = $esc }\n      }\n      'client_rect' {\n        [IntPtr]$hw = [IntPtr]([int64]$req.hwnd)\n        [int]$cx = 0; [int]$cy = 0; [int]$cw = 0; [int]$ch = 0\n        $err = [W]::ClientBox($hw, [bool]$req.activate, [ref]$cx, [ref]$cy, [ref]$cw, [ref]$ch)\n        if ($err -ne '') { throw \"[screen_target] $err\" }\n        Send @{ id = $id; ok = $true; x = $cx; y = $cy; width = $cw; height = $ch }\n      }\n      default { throw \"unknown worker command\" }\n    }\n  } catch {\n    Send @{ id = $id; ok = $false; error = [string]$_.Exception.Message }\n  }\n}";



const WIN_VK: Record<string, number> = {
  ctrl: 0x11, shift: 0x10, alt: 0x12, meta: 0x5b, enter: 0x0d, escape: 0x1b, tab: 0x09, space: 0x20, backspace: 0x08, delete: 0x2e, insert: 0x2d,
  home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22, left: 0x25, up: 0x26, right: 0x27, down: 0x28, capslock: 0x14, printscreen: 0x2c,
  minus: 0xbd, equal: 0xbb, comma: 0xbc, period: 0xbe, slash: 0xbf, semicolon: 0xba, quote: 0xde, leftbracket: 0xdb, rightbracket: 0xdd,
  backslash: 0xdc, grave: 0xc0,
  "-": 0xbd, "=": 0xbb, ",": 0xbc, ".": 0xbe, "/": 0xbf, ";": 0xba, "'": 0xde, "[": 0xdb, "]": 0xdd, "\\": 0xdc, "\u0060": 0xc0,
};

function winVirtualKey(name: string): number {
  const k = canonicalKey(name);
  if (WIN_VK[k] !== undefined) return WIN_VK[k];
  if (/^[a-z]$/.test(k)) return k.toUpperCase().charCodeAt(0);
  if (/^[0-9]$/.test(k)) return k.charCodeAt(0);
  const f = /^f([1-9]|1[0-9]|2[0-4])$/.exec(k);
  if (f) return 0x6f + Number(f[1]);
  throw new Error("[screen_key] unknown key name: " + String(name).slice(0, 30));
}

type WorkerReply = { id?: number; ok?: boolean; ready?: boolean; error?: string } & Record<string, unknown>;

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

/** Windows: one resident PowerShell process; JSON lines in, JSON lines out; raw pixels via a temp file. */
class WindowsBackend implements ScreenBackend {
  readonly name = "windows";
  private proc: ChildProcessWithoutNullStreams | null = null;
  private starting: Promise<void> | null = null;
  private ready = false;
  private nextId = 1;
  private pending = new Map<number, { resolve: (reply: WorkerReply) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private queue: Promise<unknown> = Promise.resolve();
  private idle: NodeJS.Timeout | null = null;
  private errTail = "";
  private readonly scriptFile = path.join(os.tmpdir(), "venira-screen-" + process.pid + ".ps1");
  private readonly rawFile = path.join(os.tmpdir(), "venira-screen-" + process.pid + ".raw");
  private ocrReady = false;
  private ocrError = "";

  private startWorker(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      fs.writeFile(this.scriptFile, WIN_WORKER_SOURCE, "utf8")
        .then(() => {
          const command = "Get-Content -Raw -LiteralPath '" + this.scriptFile.replace(/'/g, "''") + "' | Invoke-Expression";
          const child = spawn(
            "powershell.exe",
            ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
            { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
          );
          this.proc = child;
          this.ready = false;
          const decoder = new StringDecoder("utf8");
          let buffer = "";
          const readyTimer = setTimeout(() => {
            this.killWorker();
            reject(new Error("[screen_unsupported] the Windows screen worker did not start in 40s. " + this.errTail.slice(-300)));
          }, 40000);
          child.on("error", (error) => {
            clearTimeout(readyTimer);
            this.proc = null;
            reject(new Error("[screen_unsupported] powershell.exe could not start: " + error.message));
          });
          child.stderr.on("data", (chunk: Buffer) => {
            this.errTail = (this.errTail + chunk.toString("utf8")).slice(-2000);
          });
          child.stdout.on("data", (chunk: Buffer) => {
            buffer += decoder.write(chunk);
            let nl = buffer.indexOf("\n");
            while (nl >= 0) {
              const line = buffer.slice(0, nl).trim();
              buffer = buffer.slice(nl + 1);
              nl = buffer.indexOf("\n");
              if (!line) continue;
              let msg: WorkerReply;
              try {
                msg = JSON.parse(line) as WorkerReply;
              } catch {
                continue;
              }
              if (msg.ready) {
                clearTimeout(readyTimer);
                this.ready = true;
                this.ocrReady = msg.ocr === true;
                this.ocrError = typeof msg.ocr_error === "string" ? msg.ocr_error : "";
                resolve();
              } else if (typeof msg.id === "number") {
                const waiter = this.pending.get(msg.id);
                if (waiter) {
                  this.pending.delete(msg.id);
                  clearTimeout(waiter.timer);
                  waiter.resolve(msg);
                }
              }
            }
          });
          child.on("exit", () => {
            clearTimeout(readyTimer);
            this.proc = null;
            this.ready = false;
            for (const [id, waiter] of this.pending) {
              clearTimeout(waiter.timer);
              waiter.reject(new Error("[screen_backend] the Windows screen worker exited. " + this.errTail.slice(-300)));
              this.pending.delete(id);
            }
            reject(new Error("[screen_unsupported] the Windows screen worker exited during start-up. " + this.errTail.slice(-400)));
          });
        })
        .catch((error: unknown) => reject(error instanceof Error ? error : new Error(String(error))));
    });
  }

  private async ensureStarted(): Promise<void> {
    if (this.proc && this.ready) return;
    if (!this.starting) this.starting = this.startWorker().finally(() => { this.starting = null; });
    await this.starting;
  }

  private killWorker(): void {
    const proc = this.proc;
    this.proc = null;
    this.ready = false;
    if (proc) {
      try {
        proc.kill();
      } catch {
        /* already gone */
      }
    }
  }

  private sendRaw(cmd: string, payload: Record<string, unknown>, timeoutMs: number): Promise<WorkerReply> {
    return new Promise<WorkerReply>((resolve, reject) => {
      const proc = this.proc;
      if (!proc) {
        reject(new Error("[screen_backend] the Windows screen worker is not running."));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.killWorker();
        reject(new Error("[screen_timeout] the screen worker did not answer " + cmd + " in " + timeoutMs + "ms and was restarted."));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      proc.stdin.write(JSON.stringify({ id, cmd, ...payload }) + "\n");
    });
  }

  private request(cmd: string, payload: Record<string, unknown>, timeoutMs = 15000): Promise<WorkerReply> {
    const run = async (): Promise<WorkerReply> => {
      await this.ensureStarted();
      if (this.idle) clearTimeout(this.idle);
      try {
        const reply = await this.sendRaw(cmd, payload, timeoutMs);
        if (reply.ok === false) throw new Error(String(reply.error ?? "the screen worker failed"));
        return reply;
      } finally {
        this.idle = setTimeout(() => this.killWorker(), 5 * 60_000);
        this.idle.unref();
      }
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  async capture(o: { windowTitle?: string; monitorIndex: number; hwnd?: number }): Promise<CaptureTarget> {
    if (o.hwnd && o.hwnd > 0) return this.captureWindow(o.hwnd);
    const reply = await this.request("capture", {
      titleB64: o.windowTitle ? b64(o.windowTitle) : "",
      monitor: o.monitorIndex,
      path: this.rawFile,
    });
    // A title match renders that window's own surface, so windows on top of it stay out of the image.
    if (o.windowTitle && reply.hwnd) return this.captureWindow(Number(reply.hwnd));
    return this.readFrame(reply, false);
  }

  /**
   * Capture a native window by handle. PrintWindow renders the window surface even when
   * another window covers it. Chromium / Electron surfaces often come back blank, in which
   * case the desktop region is captured instead and the caller gets a warning.
   */
  private async captureWindow(hwnd: number): Promise<CaptureTarget> {
    const reply = await this.request("capture_window", { hwnd: Math.round(hwnd), path: this.rawFile }, 20000);
    const target = await this.readFrame(reply, true);
    target.hwnd ??= Math.round(hwnd);
    if (!isBlankSurface(target.raster)) return target;
    const title = typeof reply.title === "string" ? reply.title : "";
    if (!title) {
      throw new Error("[screen_window_capture_unsupported] the window surface came back blank and the window has no title to capture instead.");
    }
    const fallback = await this.request("capture", { titleB64: b64(title), monitor: 0, path: this.rawFile });
    const region = await this.readFrame(fallback, false);
    return {
      ...region,
      warnings: [
        "window_capture_fallback: the window surface could not be rendered; the desktop region was captured instead (it may be covered).",
      ],
    };
  }

  /** Read the .raw frame the worker wrote and turn it into a capture target. */
  private async readFrame(reply: WorkerReply, window: boolean): Promise<CaptureTarget> {
    const file = await fs.readFile(this.rawFile);
    const width = file.readInt32LE(0);
    const height = file.readInt32LE(4);
    const stride = file.readInt32LE(8);
    if (width < 1 || height < 1 || file.length < 12 + stride * height) throw new Error("[screen_capture_failed] the worker returned a damaged frame.");
    const raster = newRaster(width, height);
    const out = raster.data;
    for (let y = 0; y < height; y++) {
      let p = 12 + y * stride;
      let o4 = y * width * 4;
      for (let x = 0; x < width; x++, p += 4, o4 += 4) {
        out[o4] = file[p + 2];
        out[o4 + 1] = file[p + 1];
        out[o4 + 2] = file[p];
        out[o4 + 3] = 255;
      }
    }
    const scale = typeof reply.scale === "number" && reply.scale >= 1 ? reply.scale : 1;
    const matched = typeof reply.title === "string" && reply.title ? reply.title : undefined;
    const isWindow = window || Boolean(matched);
    return {
      raster,
      offsetX: Number(reply.x ?? 0),
      offsetY: Number(reply.y ?? 0),
      scaleFactor: scale,
      source: isWindow ? "window" : "monitor",
      title: matched,
      hwnd: reply.hwnd ? Number(reply.hwnd) : undefined,
    };
  }

  async a11y(target: CaptureTarget, budgetMs: number, max: number): Promise<Detection[]> {
    const reply = await this.request("a11y", { hwnd: target.hwnd ?? 0, budget: budgetMs, max }, budgetMs + 4000);
    const list = Array.isArray(reply.elements) ? (reply.elements as Array<Record<string, unknown>>) : [];
    return list.map((e) => ({
      box: [Number(e.x1), Number(e.y1), Number(e.x2), Number(e.y2)] as [number, number, number, number],
      score: 1,
      label: typeof e.name === "string" && e.name.trim() ? e.name.replace(/\s+/g, " ").trim().slice(0, 40) : undefined,
      role: typeof e.role === "string" ? e.role : undefined,
      ...(Array.isArray(e.rt) && e.rt.length > 0 ? { runtimeId: (e.rt as unknown[]).map((v) => Number(v)) } : {}),
      ...(typeof e.aid === "string" && e.aid ? { automationId: e.aid } : {}),
      source: "a11y" as const,
    }));
  }
  private ocrUnavailable = false;
  async clientRect(hwnd: number, activate: boolean): Promise<{ x: number; y: number; width: number; height: number }> {
    const r = await this.request("client_rect", { hwnd: Math.round(hwnd), activate }, 10000);
    return { x: Number(r.x), y: Number(r.y), width: Number(r.width), height: Number(r.height) };
  }

  async listWindows(): Promise<WindowInfo[]> {
    const reply = await this.request("windows", {}, 15000);
    return Array.isArray(reply.windows) ? (reply.windows as WindowInfo[]) : [];
  }
  async ocr(x: number, y: number, w: number, h: number, maxLines: number, image?: Raster, skipBusy = false): Promise<OcrLine[] & { busy?: boolean }> {
    const external = image ? externalOcrConfig() : null;
    if (image && external) {
      const png = tempPng();
      try {
        await fs.writeFile(png, pngEncode(image));
        const found = await externalOcr(external, png, maxLines, skipBusy);
        if (found === null) return Object.assign([] as OcrLine[], { busy: true });
        return found.map((l) => ({
          box: [x + Math.round(l.x), y + Math.round(l.y), x + Math.round(l.x + l.w), y + Math.round(l.y + l.h)] as [number, number, number, number],
          text: l.t,
          confidence: l.c,
        }));
      } catch {
        // Broken or slow external engine: fall through to Windows.Media.Ocr.
      } finally {
        await fs.rm(png, { force: true });
      }
    }
    // The worker probes the host on the first call and memoizes the answer, so hosts without a
    // WinRT bridge (or without OCR language packs) fail fast after the first attempt.
    if (this.ocrUnavailable) {
      throw new Error("[screen_ocr_unavailable] Windows.Media.Ocr is not available on this host: " + (this.ocrError || "already probed"));
    }
    const file = image ? tempPng() : "";
    if (image) await fs.writeFile(file, pngEncode(image));
    const reply = await this.request("ocr", { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h), max: maxLines, path: file }, 30000).catch((error) => {
      const message = String((error as Error).message || error);
      if (message.includes("ocr_unavailable")) {
        this.ocrUnavailable = true;
        this.ocrError = message.replace("ocr_unavailable: ", "").slice(0, 120);
      }
      throw error;
    }).finally(() => (file ? fs.rm(file, { force: true }) : undefined));
    const list = Array.isArray(reply.lines) ? (reply.lines as Array<Record<string, unknown>>) : [];
    return list.map((l) => ({
      box: [Number(l.x), Number(l.y), Number(l.x) + Number(l.w), Number(l.y) + Number(l.h)] as [number, number, number, number],
      text: String(l.t ?? ""),
      confidence: typeof l.c === "number" ? l.c / 100 : 0,
    }));
  }

  async mouse(kind: MouseKind, x: number, y: number): Promise<void> {
    if (kind === "move") await this.request("move", { x: Math.round(x), y: Math.round(y) });
    else {
      await this.request("click", {
        x: Math.round(x),
        y: Math.round(y),
        button: kind === "right_click" ? 2 : 1,
        count: kind === "double_click" ? 2 : 1,
      });
    }
  }

  async drag(x1: number, y1: number, x2: number, y2: number, o: { button: 1 | 2; steps: number; holdMs: number }): Promise<void> {
    await this.request(
      "drag",
      { x: Math.round(x1), y: Math.round(y1), x2: Math.round(x2), y2: Math.round(y2), button: o.button, steps: o.steps, hold: o.holdMs },
      15000 + o.steps * 40 + o.holdMs,
    );
  }

  async probe(
    x: number,
    y: number,
    options?: { automationId?: string; hwnd?: number },
  ): Promise<{ name?: string; role?: string; automationId?: string; by?: string } | null> {
    try {
      const reply = await this.request("probe", {
        x: Math.round(x),
        y: Math.round(y),
        aid: options?.automationId ?? "",
        hwnd: options?.hwnd ?? 0,
      }, 5000);
      const name = typeof reply.name === "string" ? reply.name : undefined;
      const role = typeof reply.role === "string" ? reply.role : undefined;
      const aid = typeof reply.aid === "string" && reply.aid ? reply.aid : undefined;
      const by = typeof reply.by === "string" ? reply.by : undefined;
      return { name, role, automationId: aid, by };
    } catch {
      // The element could not be resolved - the caller decides whether that is fatal.
      return null;
    }
  }

  async invoke(
    automationId: string,
    pattern: "invoke" | "toggle" | "select" | "value",
    value?: string,
    locator?: InvokeLocator,
  ): Promise<boolean> {
    // Without an automation id the position is the only handle; with neither there is nothing to act on.
    if (!automationId && !locator) return false;
    const reply = await this.request(
      "invoke",
      {
        aid: automationId,
        hwnd: sessionState.lastTargetHwnd ?? 0,
        pattern,
        valueB64: value ? b64(value) : "",
        x: Math.round(locator?.x ?? 0),
        y: Math.round(locator?.y ?? 0),
        role: locator?.role ?? "",
        nameB64: locator?.name ? b64(locator.name) : "",
      },
      8000,
    );
    return reply.applied === true;
  }

  async typeText(text: string): Promise<void> {
    await this.request("type", { textB64: b64(text) }, 15000 + text.length * 8);
  }

  async hotkey(keys: string[]): Promise<void> {
    await this.request("keys", { vks: keys.map(winVirtualKey) });
  }

  async scroll(direction: "up" | "down" | "left" | "right", amount: number): Promise<void> {
    const notches = 120 * amount;
    const dx = direction === "right" ? notches : direction === "left" ? -notches : 0;
    const dy = direction === "up" ? notches : direction === "down" ? -notches : 0;
    await this.request("wheel", { dx, dy });
  }

  async focus(title: string): Promise<boolean> {
    const reply = await this.request("focus", { titleB64: b64(title) });
    return reply.focused === true;
  }

  async foreground(): Promise<string> {
    const reply = await this.request("foreground", {});
    return typeof reply.title === "string" ? reply.title : "";
  }

  async interrupted(expected: [number, number] | null): Promise<string | null> {
    const reply = await this.request("cursor", {});
    if (reply.esc === true) return "the Escape key was pressed";
    if (expected && Math.hypot(Number(reply.x) - expected[0], Number(reply.y) - expected[1]) > 8) return "the mouse was moved by the user";
    return null;
  }

  dispose(): void {
    if (this.idle) clearTimeout(this.idle);
    this.killWorker();
    fs.unlink(this.scriptFile).catch(() => undefined);
    fs.unlink(this.rawFile).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Block 6b - macOS and Linux backends, and the backend picker
// ---------------------------------------------------------------------------

type RunResult = { stdout: string; stderr: string };

/** Run a program (no shell). Errors carry a [code] prefix so callers can report them cleanly. */
function runCommand(cmd: string, args: string[], timeoutMs = 15000): Promise<RunResult> {
  return new Promise<RunResult>((resolve, reject) => {
    execFile(
      cmd,
      args,
      { encoding: "utf8", timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          const failure = error as NodeJS.ErrnoException & { killed?: boolean };
          if (failure.code === "ENOENT") {
            reject(new Error("[screen_unsupported] the command " + cmd + " is not installed."));
            return;
          }
          if (failure.killed) {
            reject(new Error("[screen_timeout] " + cmd + " did not finish in " + timeoutMs + "ms."));
            return;
          }
          const text = String(stderr || stdout || failure.message).trim().slice(0, 400);
          reject(new Error("[screen_backend] " + cmd + " failed: " + text));
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

const commandCache = new Map<string, boolean>();

/** true when a program is on PATH (POSIX only; names come from fixed lists, never from callers). */
async function commandExists(cmd: string): Promise<boolean> {
  const cached = commandCache.get(cmd);
  if (cached !== undefined) return cached;
  let found = false;
  try {
    await runCommand("sh", ["-c", "command -v " + cmd], 4000);
    found = true;
  } catch {
    found = false;
  }
  commandCache.set(cmd, found);
  return found;
}

function tempPng(): string {
  return path.join(os.tmpdir(), "venira-screen-" + process.pid + "-" + Date.now() + "-" + Math.floor(Math.random() * 1e6) + ".png");
}

// ----- macOS ---------------------------------------------------------------

type MacScreen = { x: number; y: number; w: number; h: number; scale: number };

const MAC_SCREENS_JXA = [
  'ObjC.import("AppKit");',
  "function run() {",
  "  var s = $.NSScreen.screens;",
  "  var mainH = s.objectAtIndex(0).frame.size.height;",
  "  var out = [];",
  "  for (var i = 0; i < s.count; i++) {",
  "    var sc = s.objectAtIndex(i);",
  "    var f = sc.frame;",
  "    out.push({ x: f.origin.x, y: mainH - (f.origin.y + f.size.height), w: f.size.width, h: f.size.height, scale: sc.backingScaleFactor });",
  "  }",
  "  return JSON.stringify(out);",
  "}",
].join("\n");

const MAC_FIND_WINDOW_JXA = [
  "function run(a) {",
  "  var q = a[0].toLowerCase();",
  '  var se = Application("System Events");',
  "  var ps = se.processes.whose({ backgroundOnly: false })();",
  "  for (var i = 0; i < ps.length; i++) {",
  "    var ws;",
  "    try { ws = ps[i].windows(); } catch (e) { continue; }",
  "    for (var j = 0; j < ws.length; j++) {",
  '      var n = "";',
  '      try { n = ws[j].name() || ""; } catch (e) {}',
  "      if (n.toLowerCase().indexOf(q) >= 0) {",
  "        try {",
  "          var pos = ws[j].position(); var sz = ws[j].size();",
  "          if (sz[0] > 0 && sz[1] > 0) return JSON.stringify({ title: n, x: pos[0], y: pos[1], w: sz[0], h: sz[1] });",
  "        } catch (e) {}",
  "      }",
  "    }",
  "  }",
  "  return JSON.stringify(null);",
  "}",
].join("\n");

const MAC_MOUSE_JXA = [
  'ObjC.import("ApplicationServices"); ObjC.import("Foundation");',
  "function run(a) {",
  "  var pt = $.CGPointMake(Number(a[0]), Number(a[1]));",
  '  var btn = a[2]; var count = Number(a[3]); var right = btn === "right";',
  "  $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, 0));",
  '  if (btn === "move") return "ok";',
  "  $.NSThread.sleepForTimeInterval(0.04);",
  "  for (var i = 1; i <= count; i++) {",
  "    var down = $.CGEventCreateMouseEvent(null, right ? $.kCGEventRightMouseDown : $.kCGEventLeftMouseDown, pt, right ? 1 : 0);",
  "    $.CGEventSetIntegerValueField(down, $.kCGMouseEventClickState, i);",
  "    $.CGEventPost($.kCGHIDEventTap, down);",
  "    var up = $.CGEventCreateMouseEvent(null, right ? $.kCGEventRightMouseUp : $.kCGEventLeftMouseUp, pt, right ? 1 : 0);",
  "    $.CGEventSetIntegerValueField(up, $.kCGMouseEventClickState, i);",
  "    $.CGEventPost($.kCGHIDEventTap, up);",
  "    $.NSThread.sleepForTimeInterval(0.05);",
  "  }",
  '  return "ok";',
  "}",
].join("\n");

const MAC_TYPE_JXA = [
  "function run(a) {",
  '  var se = Application("System Events");',
  '  var lines = a[0].split("\\n");',
  "  for (var i = 0; i < lines.length; i++) {",
  "    if (lines[i].length) se.keystroke(lines[i]);",
  "    if (i < lines.length - 1) se.keyCode(36);",
  "  }",
  '  return "ok";',
  "}",
].join("\n");

const MAC_KEY_JXA = [
  "function run(a) {",
  '  var se = Application("System Events");',
  '  var using = a[0] ? a[0].split(",") : [];',
  "  var opts = using.length ? { using: using } : {};",
  '  if (a[1] === "code") se.keyCode(Number(a[2]), opts); else se.keystroke(a[2], opts);',
  '  return "ok";',
  "}",
].join("\n");

const MAC_SCROLL_JXA = [
  'ObjC.import("ApplicationServices");',
  "function run(a) {",
  "  var e = $.CGEventCreateScrollWheelEvent2(null, $.kCGScrollEventUnitLine, 2, Number(a[0]), Number(a[1]), 0);",
  "  $.CGEventPost($.kCGHIDEventTap, e);",
  '  return "ok";',
  "}",
].join("\n");

const MAC_FOCUS_JXA = [
  "function run(a) {",
  "  var q = a[0].toLowerCase();",
  '  var se = Application("System Events");',
  "  var ps = se.processes.whose({ backgroundOnly: false })();",
  "  for (var i = 0; i < ps.length; i++) {",
  "    var ws;",
  "    try { ws = ps[i].windows(); } catch (e) { continue; }",
  "    for (var j = 0; j < ws.length; j++) {",
  '      var n = "";',
  '      try { n = ws[j].name() || ""; } catch (e) {}',
  "      if (n.toLowerCase().indexOf(q) >= 0) {",
  "        ps[i].frontmost = true;",
  '        try { ws[j].actions.byName("AXRaise").perform(); } catch (e) {}',
  '        return "yes";',
  "      }",
  "    }",
  "  }",
  '  return "no";',
  "}",
].join("\n");

const MAC_FOREGROUND_JXA = [
  "function run() {",
  '  var se = Application("System Events");',
  "  var ps = se.processes.whose({ frontmost: true })();",
  '  if (!ps.length) return "";',
  '  var n = "";',
  '  try { n = ps[0].windows[0].name() || ""; } catch (e) {}',
  "  return n || ps[0].name();",
  "}",
].join("\n");

const MAC_CURSOR_JXA = [
  'ObjC.import("ApplicationServices");',
  "function run() {",
  "  var p = $.CGEventGetLocation($.CGEventCreate(null));",
  '  return p.x + "," + p.y;',
  "}",
].join("\n");

/** System Events key codes for the canonical key names that are not single characters. */
const MAC_KEY_CODES: Record<string, number> = {
  enter: 36, tab: 48, space: 49, backspace: 51, escape: 53, delete: 117, home: 115, end: 119,
  pageup: 116, pagedown: 121, left: 123, right: 124, down: 125, up: 126, capslock: 57,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
};

const MAC_MODIFIERS: Record<string, string> = {
  ctrl: "control down", shift: "shift down", alt: "option down", meta: "command down",
};

/** macOS: screencapture for pixels, osascript (JXA + System Events + CoreGraphics) for input. No a11y tier. */
class MacBackend implements ScreenBackend {
  readonly name = "macos";
  private scale = 1;

  private async jxa(script: string, args: string[] = [], timeoutMs = 15000): Promise<string> {
    try {
      const result = await runCommand("osascript", ["-l", "JavaScript", "-e", script, ...args], timeoutMs);
      return result.stdout.trim();
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (/-1743|-25211|-1719|not allowed|not authorized|assistive/i.test(text)) {
        throw new Error(
          "[screen_permission] macOS blocked the call: allow Accessibility (and Screen Recording) for the app that runs this server in System Settings > Privacy and Security.",
        );
      }
      throw error;
    }
  }

  private async monitors(): Promise<MacScreen[]> {
    const raw = await this.jxa(MAC_SCREENS_JXA);
    const list = JSON.parse(raw) as MacScreen[];
    if (!Array.isArray(list) || list.length === 0) throw new Error("[screen_capture_failed] macOS reported no displays.");
    return list;
  }

  async capture(o: { windowTitle?: string; monitorIndex: number }): Promise<CaptureTarget> {
    const screens = await this.monitors();
    const index = clampInt(o.monitorIndex, 0, screens.length - 1);
    const mon = screens[index];
    const scale = mon.scale >= 1 ? mon.scale : 1;
    this.scale = scale;
    type MacWindow = { title: string; x: number; y: number; w: number; h: number };
    let win: MacWindow | null = null;
    if (o.windowTitle) {
      win = JSON.parse(await this.jxa(MAC_FIND_WINDOW_JXA, [o.windowTitle])) as MacWindow;
    }
    const region = win ?? mon;
    const file = tempPng();
    try {
      const args = ["-x", "-t", "png"];
      if (win) args.push("-R", [win.x, win.y, win.w, win.h].map((v) => Math.round(v)).join(","));
      else args.push("-D", String(index + 1));
      args.push(file);
      await runCommand("screencapture", args, 20000);
      const raster = pngDecode(await fs.readFile(file));
      return {
        raster,
        offsetX: Math.round(region.x * scale),
        offsetY: Math.round(region.y * scale),
        scaleFactor: scale,
        source: win ? "window" : "monitor",
        title: win?.title,
      };
    } finally {
      fs.unlink(file).catch(() => undefined);
    }
  }

  async mouse(kind: MouseKind, x: number, y: number): Promise<void> {
    const button = kind === "right_click" ? "right" : kind === "move" ? "move" : "left";
    const count = kind === "double_click" ? 2 : 1;
    await this.jxa(MAC_MOUSE_JXA, [String(x / this.scale), String(y / this.scale), button, String(count)]);
  }

  async typeText(text: string): Promise<void> {
    await this.jxa(MAC_TYPE_JXA, [text.replace(/\r\n/g, "\n")], 15000 + text.length * 20);
  }

  async hotkey(keys: string[]): Promise<void> {
    const mods: string[] = [];
    let main = "";
    for (const key of keys) {
      if (MAC_MODIFIERS[key]) {
        if (!mods.includes(MAC_MODIFIERS[key])) mods.push(MAC_MODIFIERS[key]);
      } else main = key;
    }
    if (!main) throw new Error("[screen_bad_keys] a hotkey needs one non-modifier key.");
    const code = MAC_KEY_CODES[main];
    if (code !== undefined) await this.jxa(MAC_KEY_JXA, [mods.join(","), "code", String(code)]);
    else if (main.length === 1) await this.jxa(MAC_KEY_JXA, [mods.join(","), "char", main]);
    else throw new Error("[screen_bad_keys] unknown key name: " + main);
  }

  async scroll(direction: "up" | "down" | "left" | "right", amount: number): Promise<void> {
    const lines = Math.max(1, Math.round(amount)) * 3;
    const dy = direction === "up" ? lines : direction === "down" ? -lines : 0;
    const dx = direction === "left" ? lines : direction === "right" ? -lines : 0;
    await this.jxa(MAC_SCROLL_JXA, [String(dy), String(dx)]);
  }

  async focus(title: string): Promise<boolean> {
    return (await this.jxa(MAC_FOCUS_JXA, [title])) === "yes";
  }

  async foreground(): Promise<string> {
    return this.jxa(MAC_FOREGROUND_JXA);
  }

  async interrupted(expected: [number, number] | null): Promise<string | null> {
    if (!expected) return null;
    const [px, py] = (await this.jxa(MAC_CURSOR_JXA)).split(",").map(Number);
    if (Math.hypot(px * this.scale - expected[0], py * this.scale - expected[1]) > 8) return "the mouse was moved by the user";
    return null;
  }

  dispose(): void {
    /* nothing resident: every call is a short-lived process */
  }
}

// ----- Linux ---------------------------------------------------------------

/** xdotool key names for the canonical key names that differ. */
const XDO_KEYS: Record<string, string> = {
  ctrl: "ctrl", shift: "shift", alt: "alt", meta: "super", enter: "Return", escape: "Escape", backspace: "BackSpace",
  delete: "Delete", tab: "Tab", space: "space", left: "Left", right: "Right", up: "Up", down: "Down",
  pageup: "Prior", pagedown: "Next", home: "Home", end: "End", insert: "Insert", capslock: "Caps_Lock", printscreen: "Print",
};

/** Linux input-event codes for ydotool (US layout). */
const EVDEV_KEYS: Record<string, number> = (() => {
  const map: Record<string, number> = {
    ctrl: 29, shift: 42, alt: 56, meta: 125, enter: 28, escape: 1, backspace: 14, tab: 15, space: 57, delete: 111,
    home: 102, end: 107, pageup: 104, pagedown: 109, left: 105, right: 106, up: 103, down: 108, insert: 110, capslock: 58,
  };
  "qwertyuiop".split("").forEach((c, i) => { map[c] = 16 + i; });
  "asdfghjkl".split("").forEach((c, i) => { map[c] = 30 + i; });
  "zxcvbnm".split("").forEach((c, i) => { map[c] = 44 + i; });
  "1234567890".split("").forEach((c, i) => { map[c] = 2 + i; });
  for (let n = 1; n <= 10; n++) map["f" + n] = 58 + n;
  map.f11 = 87;
  map.f12 = 88;
  return map;
})();

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^$(){}|\\[\]]/g, "\\$&");
}

/** Linux: X11 (xdotool) or Wayland (grim + ydotool); capture tool is the first one installed. */
class LinuxBackend implements ScreenBackend {
  readonly name = "linux";
  private readonly wayland = Boolean(process.env.WAYLAND_DISPLAY);

  private async grab(file: string): Promise<void> {
    const options: Array<[string, string[]]> = this.wayland
      ? [["grim", [file]], ["gnome-screenshot", ["-f", file]], ["spectacle", ["-b", "-n", "-f", "-o", file]]]
      : [["maim", [file]], ["scrot", ["-o", "-z", file]], ["import", ["-window", "root", file]], ["gnome-screenshot", ["-f", file]], ["grim", [file]]];
    let lastError = "";
    for (const [cmd, args] of options) {
      if (!(await commandExists(cmd))) continue;
      try {
        await runCommand(cmd, args, 20000);
        return;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
    throw new Error(
      "[screen_unsupported] no screenshot tool worked. Install " + (this.wayland ? "grim" : "maim (or scrot / imagemagick)") + "." + (lastError ? " Last error: " + lastError : ""),
    );
  }

  private async monitorRects(): Promise<Array<[number, number, number, number]>> {
    try {
      const out = (await runCommand("xrandr", ["--listmonitors"], 5000)).stdout.split("\n");
      const rects: Array<{ primary: boolean; box: [number, number, number, number] }> = [];
      for (const line of out) {
        const m = /(\d+)\/\d+x(\d+)\/\d+\+(-?\d+)\+(-?\d+)/.exec(line);
        if (m) rects.push({ primary: line.includes("*"), box: [Number(m[3]), Number(m[4]), Number(m[1]), Number(m[2])] });
      }
      rects.sort((a, b) => Number(b.primary) - Number(a.primary));
      return rects.map((r) => r.box);
    } catch {
      return [];
    }
  }

  private async findWindow(title: string): Promise<{ title: string; box: [number, number, number, number] } | null> {
    if (!(await commandExists("xdotool"))) return null;
    let ids: string[] = [];
    try {
      ids = (await runCommand("xdotool", ["search", "--onlyvisible", "--name", escapeRegex(title)], 6000)).stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    } catch {
      return null;
    }
    for (const id of ids) {
      try {
        const geo = (await runCommand("xdotool", ["getwindowgeometry", "--shell", id], 5000)).stdout;
        const pick = (key: string): number => Number(new RegExp("^" + key + "=(-?\\d+)", "m").exec(geo)?.[1] ?? NaN);
        const box: [number, number, number, number] = [pick("X"), pick("Y"), pick("WIDTH"), pick("HEIGHT")];
        if (box.some((v) => !Number.isFinite(v)) || box[2] < 2 || box[3] < 2) continue;
        const name = (await runCommand("xdotool", ["getwindowname", id], 5000)).stdout.trim();
        return { title: name || title, box };
      } catch {
        continue;
      }
    }
    return null;
  }

  async capture(o: { windowTitle?: string; monitorIndex: number }): Promise<CaptureTarget> {
    const file = tempPng();
    try {
      await this.grab(file);
      const full = pngDecode(await fs.readFile(file));
      const win = o.windowTitle ? await this.findWindow(o.windowTitle) : null;
      if (win) {
        const [x, y, w, h] = win.box;
        const left = clampInt(x, 0, full.width - 1);
        const top = clampInt(y, 0, full.height - 1);
        const raster = cropRaster(full, left, top, Math.min(w, full.width - left), Math.min(h, full.height - top));
        return { raster, offsetX: left, offsetY: top, scaleFactor: 1, source: "window", title: win.title };
      }
      const rects = await this.monitorRects();
      if (rects.length > 1 || o.monitorIndex > 0) {
        const [x, y, w, h] = rects[clampInt(o.monitorIndex, 0, Math.max(0, rects.length - 1))] ?? [0, 0, full.width, full.height];
        const left = clampInt(x, 0, full.width - 1);
        const top = clampInt(y, 0, full.height - 1);
        return {
          raster: cropRaster(full, left, top, Math.min(w, full.width - left), Math.min(h, full.height - top)),
          offsetX: left, offsetY: top, scaleFactor: 1, source: "monitor",
        };
      }
      return { raster: full, offsetX: 0, offsetY: 0, scaleFactor: 1, source: "monitor" };
    } finally {
      fs.unlink(file).catch(() => undefined);
    }
  }

  private async needInput(): Promise<"xdotool" | "ydotool"> {
    if (!this.wayland && (await commandExists("xdotool"))) return "xdotool";
    if (await commandExists("ydotool")) return "ydotool";
    if (await commandExists("xdotool")) return "xdotool";
    throw new Error("[screen_unsupported] input needs xdotool (X11) or ydotool (Wayland); install one of them.");
  }

  async mouse(kind: MouseKind, x: number, y: number): Promise<void> {
    const tool = await this.needInput();
    const px = String(Math.round(x));
    const py = String(Math.round(y));
    if (tool === "xdotool") {
      if (kind === "move") await runCommand("xdotool", ["mousemove", px, py]);
      else {
        const args = ["mousemove", px, py, "click"];
        if (kind === "double_click") args.push("--repeat", "2", "--delay", "70");
        args.push(kind === "right_click" ? "3" : "1");
        await runCommand("xdotool", args);
      }
      return;
    }
    await runCommand("ydotool", ["mousemove", "--absolute", "-x", px, "-y", py]);
    if (kind === "move") return;
    const code = kind === "right_click" ? "0xC1" : "0xC0";
    await runCommand("ydotool", ["click", code]);
    if (kind === "double_click") await runCommand("ydotool", ["click", code]);
  }

  async typeText(text: string): Promise<void> {
    const tool = await this.needInput();
    const timeout = 15000 + text.length * 30;
    if (tool === "xdotool") await runCommand("xdotool", ["type", "--delay", "12", "--clearmodifiers", "--", text], timeout);
    else await runCommand("ydotool", ["type", "--", text], timeout);
  }

  async hotkey(keys: string[]): Promise<void> {
    const tool = await this.needInput();
    if (tool === "xdotool") {
      const combo = keys.map((k) => XDO_KEYS[k] ?? (/^f\d{1,2}$/.test(k) ? k.toUpperCase() : k)).join("+");
      await runCommand("xdotool", ["key", "--clearmodifiers", combo]);
      return;
    }
    const codes = keys.map((k) => EVDEV_KEYS[k]);
    if (codes.some((c) => c === undefined)) throw new Error("[screen_bad_keys] unknown key name in: " + keys.join("+"));
    const seq = [...codes.map((c) => c + ":1"), ...codes.slice().reverse().map((c) => c + ":0")];
    await runCommand("ydotool", ["key", ...seq]);
  }

  async scroll(direction: "up" | "down" | "left" | "right", amount: number): Promise<void> {
    const tool = await this.needInput();
    const n = Math.max(1, Math.round(amount));
    if (tool === "xdotool") {
      const button = direction === "up" ? "4" : direction === "down" ? "5" : direction === "left" ? "6" : "7";
      await runCommand("xdotool", ["click", "--repeat", String(n), "--delay", "30", button]);
      return;
    }
    const dy = direction === "up" ? n : direction === "down" ? -n : 0;
    const dx = direction === "right" ? n : direction === "left" ? -n : 0;
    await runCommand("ydotool", ["mousemove", "--wheel", "-x", String(dx), "-y", String(dy)]);
  }

  async focus(title: string): Promise<boolean> {
    if (!(await commandExists("xdotool"))) return false;
    try {
      await runCommand("xdotool", ["search", "--onlyvisible", "--name", escapeRegex(title), "windowactivate", "--sync"], 6000);
      return true;
    } catch {
      return false;
    }
  }

  async foreground(): Promise<string> {
    if (!(await commandExists("xdotool"))) return "";
    try {
      return (await runCommand("xdotool", ["getactivewindow", "getwindowname"], 4000)).stdout.trim();
    } catch {
      return "";
    }
  }

  async interrupted(expected: [number, number] | null): Promise<string | null> {
    if (!expected || this.wayland || !(await commandExists("xdotool"))) return null;
    try {
      const out = (await runCommand("xdotool", ["getmouselocation", "--shell"], 4000)).stdout;
      const px = Number(/^X=(-?\d+)/m.exec(out)?.[1] ?? NaN);
      const py = Number(/^Y=(-?\d+)/m.exec(out)?.[1] ?? NaN);
      if (Number.isFinite(px) && Number.isFinite(py) && Math.hypot(px - expected[0], py - expected[1]) > 8) return "the mouse was moved by the user";
    } catch {
      /* no cursor reading: skip the failsafe */
    }
    return null;
  }

  dispose(): void {
    /* nothing resident */
  }
}

// ----- picker --------------------------------------------------------------

let backendInstance: ScreenBackend | null = null;

function getBackend(): ScreenBackend {
  if (backendInstance) return backendInstance;
  if (process.platform === "win32") backendInstance = new WindowsBackend();
  else if (process.platform === "darwin") backendInstance = new MacBackend();
  else if (process.platform === "linux") backendInstance = new LinuxBackend();
  else throw new Error("[screen_unsupported] screen tools support Windows, macOS and Linux, not " + process.platform + ".");
  return backendInstance;
}

/** Stop the resident worker (called on server shutdown). */
export function disposeScreenBackend(): void {
  backendInstance?.dispose();
  backendInstance = null;
}

// ---------------------------------------------------------------------------
// Block 7 - orchestration and the public API
// ---------------------------------------------------------------------------

type Box = [number, number, number, number];

const DEFAULTS = { confidence: 0.3, iou: 0.45, maxElements: 75, outW: 1920, quality: 80 };
const A11Y_BUDGET_MS = 2500;
const UNCHANGED_BELOW_PERCENT = 0.2;
const SPARSE_A11Y = 6;
const ZOOM_PADDING = 150;

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failedScan(message: string, started: number, extra: Partial<VisionScanResult> = {}): VisionScanResult {
  return {
    ok: false,
    source: "monitor",
    width: 0,
    height: 0,
    offsetX: 0,
    offsetY: 0,
    scaleFactor: sessionState.lastScaleFactor,
    diffPercent: 0,
    unchanged: false,
    elements: [],
    detector: "none",
    backend: backendInstance?.name ?? process.platform,
    elapsedMs: Date.now() - started,
    error: message,
    ...extra,
  };
}

/** Clip boxes to the region, drop specks and the window-sized background frame. */
/** Stable identity of an element across captures: label+role when named, geometry otherwise. */
export function elementKey(el: UIElement): string {
  return el.label ? (el.role ?? "") + " " + el.label : "box:" + el.box.join(",").slice(0, 80);
}

/**
 * Delta between two element lists of the same target: added / changed / removed.
 * "changed" = same identity, moved or resized more than 2px (progress bars, scrolling rows).
 */
export function computeElementDiff(prev: UIElement[], curr: UIElement[]): { added: UIElement[]; changed: UIElement[]; removed: UIElement[] } {
  const prevKeys = new Map<string, UIElement>();
  for (const el of prev) prevKeys.set(elementKey(el), el);
  const currKeys = new Set<string>();
  const added: UIElement[] = [];
  const changed: UIElement[] = [];
  for (const el of curr) {
    const key = elementKey(el);
    currKeys.add(key);
    const old = prevKeys.get(key);
    if (!old) {
      added.push(el);
      continue;
    }
    const moved =
      Math.abs(old.box[0] - el.box[0]) > 2 ||
      Math.abs(old.box[1] - el.box[1]) > 2 ||
      Math.abs(old.box[2] - el.box[2]) > 2 ||
      Math.abs(old.box[3] - el.box[3]) > 2;
    if (moved) changed.push(el);
  }
  const removed: UIElement[] = [];
  for (const [key, el] of prevKeys) if (!currKeys.has(key)) removed.push(el);
  return { added, changed, removed };
}
function tidyBoxes(list: Detection[], width: number, height: number): Detection[] {
  const out: Detection[] = [];
  for (const d of list) {
    const x1 = Math.max(0, d.box[0]);
    const y1 = Math.max(0, d.box[1]);
    const x2 = Math.min(width, d.box[2]);
    const y2 = Math.min(height, d.box[3]);
    const w = x2 - x1;
    const h = y2 - y1;
    if (!(w >= 8 && h >= 8)) continue;
    if (w > width * 0.9 && h > height * 0.9) continue;
    out.push({ ...d, box: [x1, y1, x2, y2] });
  }
  return out;
}

/** Capture, optionally zoom/crop, diff against the last capture, detect, number, mark up. */
export async function inspectScreenUI(options: CaptureOptions = {}): Promise<VisionScanResult> {
  const started = Date.now();
  const warnings: string[] = [];
  try {
    const backend = getBackend();
    const maxElements = clampInt(options.maxElements ?? DEFAULTS.maxElements, 0, 400);
    let target;
    if (options.imagePath) {
      const raster = await decodeLocalImage(options.imagePath);
      target = {
        raster,
        offsetX: 0,
        offsetY: 0,
        scaleFactor: 1,
        source: "monitor" as const,
      };
    } else {
      target = await backend.capture({
        windowTitle: options.windowTitle,
        monitorIndex: options.monitorIndex ?? 0,
        hwnd: options.hwnd,
      });
    }
    sessionState.lastScaleFactor = target.scaleFactor;
    if (target.warnings?.length) warnings.push(...target.warnings);
    if (options.windowTitle && target.source !== "window") {
      warnings.push("no window matched \"" + options.windowTitle + "\"; the whole monitor was captured instead.");
    }

    // 1) region: the whole capture, or a crop / zoom in GLOBAL physical pixels
    let box: Box | null = null;
    // Client space: every reported coordinate is relative to this window's client origin.
    let client: { hwnd: number; x: number; y: number } | null = null;
    if (options.crop || options.clientSpace) {
      if (options.crop && (options.cropBox || options.zoomElementId !== undefined || options.imagePath)) {
        return failedScan("[screen_bad_region] crop cannot be combined with crop_box, zoom_element_id or image_path.", started);
      }
      const hwnd = options.hwnd ?? target.hwnd;
      if (!hwnd || !backend.clientRect) return failedScan("[screen_target] crop needs a window (hwnd, process or window_title) on Windows.", started);
      const r = await backend.clientRect(hwnd, false);
      client = { hwnd, x: r.x, y: r.y };
      const c = options.crop ?? { x: 0, y: 0, w: r.width, h: r.height };
      const x1 = clampInt(c.x, 0, r.width);
      const y1 = clampInt(c.y, 0, r.height);
      const x2 = clampInt(c.x + c.w, 0, r.width);
      const y2 = clampInt(c.y + c.h, 0, r.height);
      if (x2 - x1 < 4 || y2 - y1 < 4) return failedScan("[screen_bad_region] the crop area is outside the window's client area (" + r.width + "x" + r.height + ").", started);
      box = [r.x + x1, r.y + y1, r.x + x2, r.y + y2];
    } else if (options.zoomElementId !== undefined) {
      const el = sessionState.lastElements.get(options.zoomElementId);
      if (!el) return failedScan("[screen_unknown_element] element " + options.zoomElementId + " is not in the last capture; run screen_inspect first.", started);
      box = [el.box[0] - ZOOM_PADDING, el.box[1] - ZOOM_PADDING, el.box[2] + ZOOM_PADDING, el.box[3] + ZOOM_PADDING];
    } else if (options.cropBox) {
      box = options.cropBox;
    }
    let region = target.raster;
    let regionX = target.offsetX;
    let regionY = target.offsetY;
    if (box) {
      const lx1 = clampInt(Math.round(box[0] - target.offsetX), 0, target.raster.width - 1);
      const ly1 = clampInt(Math.round(box[1] - target.offsetY), 0, target.raster.height - 1);
      const lx2 = clampInt(Math.round(box[2] - target.offsetX), lx1 + 1, target.raster.width);
      const ly2 = clampInt(Math.round(box[3] - target.offsetY), ly1 + 1, target.raster.height);
      if (lx2 - lx1 < 4 || ly2 - ly1 < 4) return failedScan("[screen_bad_region] the crop area is outside the captured screen.", started);
      region = cropRaster(target.raster, lx1, ly1, lx2 - lx1, ly2 - ly1);
      regionX = target.offsetX + lx1;
      regionY = target.offsetY + ly1;
    }

    // 2) visual diff against the previous capture
    const shiftX = client?.x ?? 0;
    const shiftY = client?.y ?? 0;
    const thumb = grayThumb(region);
    const previous = sessionState.lastGray;
    const diffPercent = previous ? thumbDiffPercent(previous, thumb) : 100;
    const unchanged = previous !== null && diffPercent < UNCHANGED_BELOW_PERCENT;
    sessionState.lastGray = thumb;
    const base = {
      source: target.source,
      title: target.title,
      width: region.width,
      height: region.height,
      offsetX: regionX - shiftX,
      offsetY: regionY - shiftY,
      ...(client ? { coordSpace: "client" as const, hwnd: client.hwnd } : {}),
      scaleFactor: target.scaleFactor,
      diffPercent: Math.round(diffPercent * 10) / 10,
      unchanged,
      backend: backend.name,
    };
    if (options.skipIfUnchanged && unchanged) {
      const cached = Array.from(sessionState.lastElements.values());
      return {
        ok: true,
        ...base,
        elements: options.diffElements ? [] : shiftElements(cached, shiftX, shiftY),
        ...(options.diffElements ? { diff: { total: cached.length, added: [], changed: [], removed: [] } } : {}),
        detector: "none",
        elapsedMs: Date.now() - started,
        warnings: warnings.length ? warnings : undefined,
      };
    }

    // 3) detection: accessibility tree first, OCR fallback, edge detector last
    const wanted = options.detector ?? "auto";
    let detections: Detection[] = [];
    let detector: DetectorName = "none";
    if (maxElements > 0 && (wanted === "auto" || wanted === "a11y") && backend.a11y) {
      try {
        const raw = await backend.a11y(target, A11Y_BUDGET_MS, maxElements * 4);
        const local = raw.map((d) => ({ ...d, box: [d.box[0] - regionX, d.box[1] - regionY, d.box[2] - regionX, d.box[3] - regionY] as Box }));
        detections = suppressOverlaps(tidyBoxes(local, region.width, region.height), options.iouThreshold ?? DEFAULTS.iou);
        if (detections.length > 0) detector = "a11y";
        else warnings.push("the accessibility tree returned no usable controls");
      } catch (error) {
        warnings.push("accessibility query failed (" + messageOf(error).slice(0, 160) + ")");
      }
    }
    // OCR tier: UIA-blind screens (DirectX/Vulkan/games, or accessibility off) still yield text lines.
    const ocrMode = options.ocrFallback ?? "auto";
    if (maxElements > 0 && ocrMode !== "off" && backend.ocr && (ocrMode === "on" || detections.length < SPARSE_A11Y)) {
      try {
        const lines = await backend.ocr(regionX, regionY, region.width, region.height, Math.min(maxElements, 100), region, ocrMode === "auto");
        if (lines.busy) warnings.push("ocr skipped: the screen is changing a lot; capture again once it settles, or pass ocr_fallback=on");
        const ocrDets: Detection[] = lines
          .filter((l) => l.text.length > 0 && l.box[2] - l.box[0] >= 4 && l.box[3] - l.box[1] >= 4)
          // OCR boxes are global; detections are region-local until numberElements adds the origin.
          .map((l) => ({ box: [l.box[0] - regionX, l.box[1] - regionY, l.box[2] - regionX, l.box[3] - regionY] as Box, score: Math.max(0.5, l.confidence), label: l.text, role: "Text", source: "ocr" as const }))
          // Drop text already covered by a real control (a button's own caption).
          .filter((o) => {
            const cx = (o.box[0] + o.box[2]) / 2, cy = (o.box[1] + o.box[3]) / 2;
            return !detections.some((d) => (d.box[2] - d.box[0]) * (d.box[3] - d.box[1]) < region.width * region.height * 0.25 && cx >= d.box[0] && cx <= d.box[2] && cy >= d.box[1] && cy <= d.box[3]);
          });
        if (ocrDets.length > 0) {
          detections = detections.length === 0 ? ocrDets : suppressOverlaps([...detections, ...ocrDets], options.iouThreshold ?? DEFAULTS.iou);
          detector = "ocr";
        }
      } catch (error) {
        warnings.push("ocr fallback failed (" + messageOf(error).slice(0, 120) + ")");
      }
    }
    if (maxElements > 0 && detections.length === 0 && (wanted === "auto" || wanted === "edges")) {
      detections = tidyBoxes(
        detectEdgeElements(region, {
          confidence: options.confidenceThreshold ?? DEFAULTS.confidence,
          iou: options.iouThreshold ?? DEFAULTS.iou,
          max: maxElements,
        }),
        region.width,
        region.height,
      );
      if (detections.length > 0) detector = "edges";
      else if (detector === "none") warnings.push(wanted === "auto" ? "no controls, ocr text or edges were found on this screen" : "the detector found nothing");
    }

    const elements = numberElements(detections, maxElements, regionX, regionY);
    sessionState.lastElements = new Map(elements.map((e) => [e.id, e]));
    sessionState.lastTargetHwnd = target.hwnd;

    // 3a) the snapshot of this capture: every screen_inspect mints an id the next
    // screen_act can quote, and the stale-ID guard compares the control against it.
    const snapId = "s" + sessionState.snapSeq++;
    const snapKey = targetKeyOf({ windowTitle: options.windowTitle, monitorIndex: options.monitorIndex, hwnd: options.hwnd });
    sessionState.snaps.set(snapKey, {
      snapId,
      targetKey: snapKey,
      hwnd: target.hwnd,
      ...(client ? { space: "client" as const } : {}),
      elements: elements.map((e) => ({ id: e.id, label: e.label, role: e.role, automationId: e.automationId })),
    });
    while (sessionState.snaps.size > 8) {
      const oldest = sessionState.snaps.keys().next().value;
      if (oldest === undefined) break;
      sessionState.snaps.delete(oldest);
    }

    // 3b) element diff against the previous capture of this target
    let diff:
      | { total: number; added: UIElement[]; changed: UIElement[]; removed: UIElement[] }
      | undefined = undefined;
    let diffBaseline = false;
    const diffKey = options.windowTitle || "monitor:" + (options.monitorIndex ?? 0);
    if (options.diffElements) {
      const baseline = sessionState.diffBaselines.get(diffKey);
      if (baseline && baseline.length > 0) {
        const delta = computeElementDiff(baseline, elements);
        diff = { total: elements.length, added: delta.added, changed: delta.changed, removed: delta.removed };
      } else {
        diffBaseline = true;
      }
      sessionState.diffBaselines.set(diffKey, elements);
      if (sessionState.diffBaselines.size > 8) {
        // evict the oldest (Maps preserve insertion order)
        const oldest = sessionState.diffBaselines.keys().next().value;
        if (oldest !== undefined) sessionState.diffBaselines.delete(oldest);
      }
    }

    // 4) marked-up image (skipped for internal no-image polls)
    const local = elements.map((e) => ({ ...e, box: [e.box[0] - regionX, e.box[1] - regionY, e.box[2] - regionX, e.box[3] - regionY] as Box }));
    const maxW = clampInt(options.maxOutputWidth ?? DEFAULTS.outW, 160, 4096);
    // A client crop is 1:1: no resampling, and PNG keeps small text exact.
    const outW = options.crop ? region.width : box && !client ? Math.min(maxW, region.width * 2) : Math.min(maxW, region.width);
    const click = options.noImage ? null : await lastClickPoint(backend);
    let rendered = options.noImage ? null : renderMarked(region, local, {
      outW,
      quality: clampInt(options.jpegQuality ?? DEFAULTS.quality, 10, 100),
      grid: options.grid !== false,
      originX: regionX - shiftX,
      originY: regionY - shiftY,
      png: Boolean(options.crop),
      mark: click ? [click[0] - regionX, click[1] - regionY] : undefined,
      ruler: options.ruler !== false,
    });
    // ASCII Vision: when requested (explicit flag or VENIRA_TEXT_ONLY_VISION=1) render the
    // character grid + hex color semantics instead of the JPEG image block.
    const asciiWanted = options.ascii === true || envFlag("VENIRA_TEXT_ONLY_VISION", false);
    let ascii: ReturnType<typeof asciiRender> | null = null;
    if (asciiWanted) {
      ascii = asciiRender(region, shiftElements(elements, shiftX, shiftY), regionX - shiftX, regionY - shiftY, {
        asciiWidth: options.asciiWidth,
        edgeThreshold: options.edgeThreshold,
        includeColors: options.includeColors,
      });
      // The grid replaces the image; do not also ship the JPEG.
      rendered = null;
    }
    return {
      ok: true,
      ...base,
      snap_id: snapId,
      elements: diff ? [] : shiftElements(elements, shiftX, shiftY),
      ...(diff
        ? {
            diff: {
              total: diff.total,
              added: shiftElements(diff.added, shiftX, shiftY),
              changed: shiftElements(diff.changed, shiftX, shiftY),
              removed: shiftElements(diff.removed, shiftX, shiftY),
            },
          }
        : {}),
      ...(diffBaseline ? { diff_baseline: true } : {}),
      detector,
      ...(rendered
        ? {
            imageBase64: rendered.data.toString("base64"),
            imageMimeType: rendered.mime,
            imageWidth: rendered.width,
            imageHeight: rendered.height,
          }
        : {}),
      ...(ascii
        ? {
            ascii_art: ascii.ascii_art,
            grid_meta: ascii.grid_meta,
            color_regions: ascii.color_regions,
          }
        : {}),
      elapsedMs: Date.now() - started,
      warnings: warnings.length ? warnings : undefined,
    };
  } catch (error) {
    return failedScan(messageOf(error), started, warnings.length ? { warnings } : {});
  }
}

/** The UIA pattern that replaces a click on a control of this role. */
export function patternForRole(role?: string): "invoke" | "toggle" | "select" | undefined {
  if (!role) return undefined;
  switch (role) {
    case "Button":
    case "Hyperlink":
    case "MenuItem":
    case "SplitButton":
      return "invoke";
    case "CheckBox":
    case "RadioButton":
      return "toggle";
    case "ListItem":
    case "TabItem":
    case "TreeItem":
    case "DataItem":
      return "select";
    default:
      return undefined;
  }
}

/** The roles a stale-ID mismatch may be judged by: a child or a container proves nothing. */
const INTERACTIVE_ROLES = new Set([
  "Button",
  "CheckBox",
  "RadioButton",
  "ComboBox",
  "Edit",
  "Hyperlink",
  "MenuItem",
  "ListItem",
  "TabItem",
  "Slider",
  "Spinner",
  "SplitButton",
  "TreeItem",
  "DataItem",
]);

/** Labels are compared the way the detector stores them: collapsed spaces, lower case, 40 chars. */
export const normalizeLabel = (value?: string): string => (value ?? "").slice(0, 40).replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The stale-ID guard. The probe resolves the recorded accessibility id, so a control that was
 * swapped under the same label is caught too. Without accessibility data there is nothing to
 * compare - then the guard fails open, because a false abort would strand the agent.
 */
export async function checkStaleElement(
  backend: ScreenBackend,
  elementId: number,
  warnings: string[],
  recorded?: { label?: string; role?: string; automationId?: string },
): Promise<string | null> {
  if (!backend.probe) {
    warnings.push("stale_guard_unverified: this host cannot probe elements; the action ran unchecked.");
    return null;
  }
  const el = sessionState.lastElements.get(elementId);
  if (!el) return "[screen_unknown_element] element " + elementId + " is not in the last capture; run screen_inspect first.";
  const label = recorded?.label ?? el.label;
  const role = recorded?.role ?? el.role;
  const automationId = recorded?.automationId ?? el.automationId;
  // 1) the exact control: the same automation id inside the same window.
  if (automationId) {
    const exact = await backend
      .probe(el.center[0], el.center[1], { automationId, hwnd: sessionState.lastTargetHwnd })
      .catch(() => null);
    // Found by its automation id: that is the very control, so a changed name or role is proof.
    if (exact && exact.by === "aid") {
      const expected = normalizeLabel(label);
      const actual = normalizeLabel(exact.name);
      if (expected && actual && expected !== actual) {
        return "[screen_stale_element] element " + elementId + " now reads \"" + actual + "\" instead of \"" + expected + "\". Inspect the screen again before acting.";
      }
      if (role && exact.role && role !== exact.role) {
        return "[screen_stale_element] element " + elementId + " is a " + exact.role + " now, not a " + role + ". Inspect the screen again before acting.";
      }
      return null;
    }
  }
  // 2) no automation id, or it does not resolve any more: look at what is under the click point.
  const under = await backend.probe(el.center[0], el.center[1]).catch(() => null);
  if (!under) {
    warnings.push("stale_guard_unverified: element " + elementId + " could not be probed; the action ran unchecked.");
    return null;
  }
  const actual = normalizeLabel(under.name);
  if (!actual) {
    warnings.push("stale_guard_unverified: element " + elementId + " has no readable name; the action ran unchecked.");
    return null;
  }
  const expected = normalizeLabel(label);
  if (expected && actual === expected) return null;
  // A child or a container proves nothing - only a different interactive control does.
  if (!INTERACTIVE_ROLES.has(under.role ?? "")) {
    warnings.push(
      "stale_guard_unverified: the click point holds a " + (under.role ?? "control") + ", not a control the guard can compare; the action ran unchecked.",
    );
    return null;
  }
  return "[screen_stale_element] element " + elementId + " is not there any more (the click point holds \"" + actual + "\"). Inspect the screen again before acting.";
}

/** The snapshot a chain refers to: the named one, or the newest one. */
function resolveSnapshot(snapId?: string): SnapSnapshot | undefined {
  const snaps = Array.from(sessionState.snaps.values());
  if (snapId) {
    for (const snap of snaps) if (snap.snapId === snapId) return snap;
    return undefined;
  }
  return snaps[snaps.length - 1];
}

/** A short description of what an action aimed at, for the error message. */
function describeTarget(target: UIElement | undefined, action: { type: string }): string {
  const what = target ? (target.label ? "\"" + target.label + "\"" : "the control") : "the click point";
  return action.type + " on " + what;
}

/** The handle a control without an automation id is found by: its centre, role and name. */
function locatorOf(target: UIElement): InvokeLocator {
  return { x: target.center[0], y: target.center[1], name: target.label, role: target.role };
}

/** Why a stealth action could not run, so the agent knows which fix to try. */
function stealthReason(target: UIElement | undefined, action: { type: string }, kind: "click" | "type", pattern?: string): string {
  let why: string;
  if (!target) why = "has no element id, and stealth only acts on a control from screen_inspect";
  else if (kind === "click" && action.type !== "click") why = "needs the mouse (only a plain click has an accessibility pattern)";
  else if (kind === "type" && target.role !== "Edit") why = "is a " + (target.role ?? "control of unknown role") + ", not a text field";
  else if (kind === "click" && !pattern) why = "is a " + (target.role ?? "control of unknown role") + ", which exposes no click pattern";
  else if (target.automationId) why = "did not accept the " + pattern + " pattern";
  else why = "has no AutomationId (Chromium and WinUI often leave it empty) and the lookup by position found no control with the same role and name that takes the " + pattern + " pattern";
  return (
    "[screen_stealth_unsupported] " + describeTarget(target, action) + " " + why + ". Retry with stealth:\"off\" to use the " +
    (kind === "click" ? "real mouse" : "keyboard") + "."
  );
}

/**
 * One click. In stealth mode the only path is the accessibility pattern, so the mouse never
 * moves. A control without a pattern cannot be clicked that way: the chain stops with
 * [screen_stealth_unsupported] instead of quietly grabbing the user's mouse. A control without an
 * automation id is still reached - by position, but only when role and name match what was seen.
 */
export async function runClick(
  backend: ScreenBackend,
  action: { type: string },
  point: [number, number],
  target: UIElement | undefined,
  stealth: boolean,
): Promise<string> {
  if (stealth) {
    const pattern = target && action.type === "click" ? patternForRole(target.role) : undefined;
    if (target && pattern && backend.invoke) {
      const applied = await backend.invoke(target.automationId ?? "", pattern, undefined, locatorOf(target)).catch(() => false);
      if (applied) return "stealth " + pattern + (target.automationId ? "" : " by position");
    }
    throw new Error(stealthReason(target, action, "click", pattern));
  }
  await backend.mouse(action.type as "click" | "double_click" | "right_click", point[0], point[1]);
  return "mouse";
}

/** Typing into a control. In stealth mode the only path is the accessibility value pattern. */
export async function runType(
  backend: ScreenBackend,
  action: { type: "type"; text: string },
  target: UIElement | undefined,
  stealth: boolean,
): Promise<string | null> {
  if (!stealth) return null;
  if (target && backend.invoke && target.role === "Edit") {
    const applied = await backend.invoke(target.automationId ?? "", "value", action.text, locatorOf(target)).catch(() => false);
    if (applied) return "stealth value" + (target.automationId ? "" : " by position");
  }
  throw new Error(stealthReason(target, action, "type", "value"));
}

/** Run an action chain against the host screen, then (by default) look again and report the change. */
export async function interactWithUI(options: InteractOptions): Promise<VisionScanResult> {
  const started = Date.now();
  const reports: ActionReport[] = [];
  const warnings: string[] = [];
  const fail = (message: string): VisionScanResult => failedScan(message, started, { actions: reports, warnings: warnings.length ? warnings : undefined });
  if (!Array.isArray(options.actions) || options.actions.length === 0) return fail("[screen_no_actions] give at least one action.");
  if (options.actions.length > 40) return fail("[screen_too_many_actions] at most 40 actions per call.");
  let backend: ScreenBackend;
  try {
    backend = getBackend();
  } catch (error) {
    return fail(messageOf(error));
  }
  try {
    const hasPoint = options.actions.some((a) =>
      a.type === "drag"
        ? (a.elementId === undefined && a.x !== undefined) || (a.toElementId === undefined && a.toX !== undefined)
        : (a.type === "click" || a.type === "double_click" || a.type === "right_click") && a.elementId === undefined && a.x !== undefined);
    if (!options.hwnd && hasPoint && resolveSnapshot(options.snapId)?.space === "client") {
      return fail("[screen_coord_space] that snapshot is in window client coordinates: pass its hwnd with x/y.");
    }
    let origin: { x: number; y: number } | undefined;
    if (options.hwnd) {
      if (!backend.clientRect) return fail("[screen_unsupported] hwnd needs the Windows backend.");
      origin = await backend.clientRect(options.hwnd, true);
      await sleep(150);
    } else if (options.windowTitle && backend.focus) {
      const focused = await backend.focus(options.windowTitle);
      if (!focused) warnings.push("could not focus a window titled \"" + options.windowTitle + "\"; actions go to whatever is in front.");
      await sleep(150);
    }
    let cursor: [number, number] | null = null;
    const control = process.platform === "darwin" ? "meta" : "ctrl";
    for (let i = 0; i < options.actions.length; i++) {
      const action = options.actions[i];
      if (action.type === "wait") {
        const ms = clampInt(Number(action.ms) || 0, 0, 10000);
        await sleep(ms);
        reports.push({ type: "wait", detail: ms + " ms" });
        continue;
      }
      if (action.type === "wait_for") {
        const needle = String(action.label ?? "").trim().toLowerCase();
        if (needle.length === 0) return fail("[screen_bad_wait] wait_for needs a non-empty label.");
        const timeout = clampInt(Number(action.timeout_ms) || 10000, 500, 60000);
        const pollMs = clampInt(Number(action.poll_ms) || 500, 100, 5000);
        const deadline = Date.now() + timeout;
        let lastScan: VisionScanResult | null = null;
        let matched: number | null = null;
        for (;;) {
          lastScan = await inspectScreenUI({
            windowTitle: options.windowTitle,
            hwnd: options.hwnd,
            monitorIndex: options.monitorIndex,
            maxElements: 400,
            noImage: true,
            diffElements: false,
            ocrFallback: "auto",
          });
          if (lastScan.ok) {
            for (const el of lastScan.elements) {
              if (el.label && el.label.toLowerCase().includes(needle)) { matched = el.id; break; }
            }
          }
          if (matched !== null) break;
          const now = Date.now();
          if (now >= deadline) break;
          if (backend.interrupted) {
            const reason = await backend.interrupted(null).catch(() => null);
            if (reason) return fail("[screen_interrupted] wait_for stopped: " + reason + ".");
          }
          await sleep(Math.min(pollMs, Math.max(50, deadline - now)));
        }
        if (matched !== null) {
          reports.push({ type: "wait_for", detail: "matched element " + matched + " (" + needle + ")" });

          continue;
        }
        const last = lastScan && lastScan.ok ? lastScan : null;
        return {
          ...failedScan('[screen_wait_timeout] no element whose label contains "' + action.label + '" appeared within ' + timeout + ' ms', started, { actions: reports, warnings: warnings.length ? warnings : undefined }),

          ...(last ? { elements: last.elements, detector: last.detector, backend: last.backend, diffPercent: last.diffPercent } : {}),
        };
      }
      if (i > 0 && backend.interrupted) {
        const reason = await backend.interrupted(cursor);
        if (reason) return fail("[screen_interrupted] stopped before action " + (i + 1) + ": " + reason + ".");
      }
      if (options.guard) {
        const front = backend.foreground ? await backend.foreground().catch(() => "") : "";
        options.guard(action, i, front);
      }
      // The stale-ID guard: the control the model saw must still be the control that is there.
      const elementId = "elementId" in action ? action.elementId : undefined;
      if (elementId !== undefined) {
        const snap = resolveSnapshot(options.snapId);
        if (options.snapId && !snap) {
          return fail("[screen_stale_element] the snapshot " + options.snapId + " is gone; inspect the screen again before acting.");
        }
        const recorded = snap?.elements.find((e) => e.id === elementId);
        const stale = await checkStaleElement(backend, elementId, warnings, recorded);
        if (stale) return fail(stale);
      }
      const stealth = options.stealth !== "off";
      if (action.type === "click" || action.type === "double_click" || action.type === "right_click") {
        const point = pointFor(action.elementId, action.x, action.y, origin);
        const target = action.elementId !== undefined ? sessionState.lastElements.get(action.elementId) : undefined;
        const how = await runClick(backend, action, point, target, stealth);
        cursor = point;
        await rememberClick(backend, options.hwnd ?? sessionState.lastTargetHwnd, point);
        reports.push({ type: action.type, detail: (action.elementId !== undefined ? "element " + action.elementId + " " : "") + "at " + point[0] + "," + point[1] + " (" + how + ")" });
        await sleep(160);
      } else if (action.type === "drag") {
        if (stealth) return fail('[screen_stealth_unsupported] drag needs the real mouse (no accessibility pattern can drag). Retry with stealth:"off".');
        if (!backend.drag) return fail("[screen_unsupported] drag is not implemented for the " + backend.name + " backend yet (Windows only).");
        if (action.toElementId !== undefined) {
          const snapTo = resolveSnapshot(options.snapId);
          const staleTo = await checkStaleElement(backend, action.toElementId, warnings, snapTo?.elements.find((e) => e.id === action.toElementId));
          if (staleTo) return fail(staleTo);
        }
        const from = pointFor(action.elementId, action.x, action.y, origin);
        const to = pointFor(action.toElementId, action.toX, action.toY, origin);
        const steps = clampInt(action.steps ?? 20, 2, 120);
        const holdMs = clampInt(action.holdMs ?? 120, 0, 3000);
        await backend.drag(from[0], from[1], to[0], to[1], { button: action.button === "right" ? 2 : 1, steps, holdMs });
        cursor = to;
        await rememberClick(backend, options.hwnd ?? sessionState.lastTargetHwnd, to);
        reports.push({ type: "drag", detail: from[0] + "," + from[1] + " -> " + to[0] + "," + to[1] + " (" + steps + " steps, mouse)" });
        await sleep(200);
      } else if (action.type === "type") {
        const target = action.elementId !== undefined ? sessionState.lastElements.get(action.elementId) : undefined;
        const how = await runType(backend, action, target, stealth);
        if (how) {
          reports.push({ type: "type", detail: action.text.length + " characters" + (action.elementId !== undefined ? " into element " + action.elementId : "") + " (" + how + ")" });
        } else {
          if (action.elementId !== undefined) {
            const point = pointFor(action.elementId, undefined, undefined);
            await backend.mouse("click", point[0], point[1]);
            cursor = point;
            await sleep(120);
            // That click may have moved focus (into a terminal, say): check again.
            if (options.guard) {
              const front = backend.foreground ? await backend.foreground().catch(() => "") : "";
              options.guard(action, i, front);
            }
          }
          if (action.clearBefore) {
            await backend.hotkey([control, "a"]);
            await sleep(60);
            await backend.hotkey(["backspace"]);
            await sleep(60);
          }
          await backend.typeText(action.text);
          reports.push({ type: "type", detail: action.text.length + " characters" + (action.elementId !== undefined ? " into element " + action.elementId : "") + " (keyboard)" });
        }
        await sleep(120);
      } else if (action.type === "hotkey") {
        const keys = (Array.isArray(action.keys) ? action.keys : []).map(canonicalKey).filter(Boolean);
        if (keys.length === 0 || keys.length > 5) return fail("[screen_bad_keys] a hotkey needs 1 to 5 keys.");
        await backend.hotkey(keys);
        reports.push({ type: "hotkey", detail: keys.join("+") });
        await sleep(160);
      } else if (action.type === "scroll") {
        const amount = clampInt(action.amount ?? 3, 1, 50);
        await backend.scroll(action.direction, amount);
        reports.push({ type: "scroll", detail: action.direction + " x" + amount });
        await sleep(120);
      }
    }
  } catch (error) {
    return fail(messageOf(error));
  }
  if (options.verifyAfter === false) {
    return {
      ok: true,
      source: "monitor",
      width: 0,
      height: 0,
      offsetX: 0,
      offsetY: 0,
      scaleFactor: sessionState.lastScaleFactor,
      diffPercent: 0,
      unchanged: false,
      elements: [],
      detector: "none",
      backend: backend.name,
      elapsedMs: Date.now() - started,
      actions: reports,
      warnings: warnings.length ? warnings : undefined,
    };
  }
  await sleep(300);
  const after = await inspectScreenUI({
    windowTitle: options.windowTitle,
    monitorIndex: options.monitorIndex,
    hwnd: options.hwnd,
    clientSpace: Boolean(options.hwnd),
  });
  return {
    ...after,
    actions: reports,
    elapsedMs: Date.now() - started,
    warnings: [...warnings, ...(after.warnings ?? [])].length ? [...warnings, ...(after.warnings ?? [])] : undefined,
  };
}

/** Resolve an element id (from the last capture) or explicit x,y into a global physical point. */
function pointFor(elementId: number | undefined, x: number | undefined, y: number | undefined, origin?: { x: number; y: number }): [number, number] {
  if (elementId !== undefined) {
    const el = sessionState.lastElements.get(elementId);
    if (!el) throw new Error("[screen_unknown_element] element " + elementId + " is not in the last capture; run screen_inspect first.");
    return el.center;
  }
  if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) return [Math.round(x + (origin?.x ?? 0)), Math.round(y + (origin?.y ?? 0))];
  throw new Error("[screen_bad_target] give an elementId, or both x and y.");
}

/** One element in agent-facing JSON: id, click point, box, optional label/role. */
function visionItem(e: UIElement): Record<string, unknown> {
  return {
    id: e.id,
    click_at: e.center,
    box: e.box,
    ...(e.label ? { label: e.label } : {}),
    ...(e.role ? { role: e.role } : {}),
    ...(e.source === "ocr" ? { text_source: "ocr" } : {}),
  };
}

/** A removed element: no live id, only what the model can still use to describe it. */
function visionRemovedItem(e: UIElement): Record<string, unknown> {
  return {
    box: e.box,
    ...(e.label ? { label: e.label } : {}),
    ...(e.role ? { role: e.role } : {}),
  };
}

/** The compact JSON the agent reads: ids, click points and boxes, never the pixels. */
export function toVisionMap(result: VisionScanResult): Record<string, unknown> {
  return {
    ok: result.ok,
    source: result.source,
    ...(result.title ? { title: result.title } : {}),
    region: { x: result.offsetX, y: result.offsetY, width: result.width, height: result.height },
    ...(result.imageWidth ? { image_size: [result.imageWidth, result.imageHeight ?? 0] } : {}),
    scale_factor: result.scaleFactor,
    diff_percent: result.diffPercent,
    unchanged: result.unchanged,
    detector: result.detector,
    backend: result.backend,
    ...(result.diff
      ? {
          diff: {
            total: result.diff.total,
            added: result.diff.added.map((e) => ({ ...visionItem(e), status: "added" })),
            changed: result.diff.changed.map((e) => ({ ...visionItem(e), status: "changed" })),
            removed: result.diff.removed.map((e) => ({ ...visionRemovedItem(e) })),
          },
        }
      : {}),
    ...(result.diff_baseline ? { diff_baseline: true } : {}),
    ...(result.snap_id ? { snap_id: result.snap_id } : {}),
    ...(result.coordSpace ? { coord_space: result.coordSpace, hwnd: result.hwnd } : {}),
    elements: result.elements.map((e) => visionItem(e)),
    ...(result.ascii_art ? { ascii_art: result.ascii_art } : {}),
    ...(result.grid_meta ? { grid_meta: result.grid_meta } : {}),
    ...(result.color_regions ? { color_regions: result.color_regions } : {}),
    ...(result.warnings?.length ? { warnings: result.warnings } : {}),
  };
}

/**
 * Test seam: put elements in the session cache, so the stale-ID guard can be driven without a
 * screen. The tests use it; the tools never call it.
 */
export function seedScreenElements(elements: UIElement[]): void {
  sessionState.lastElements = new Map(elements.map((e) => [e.id, e]));
}

/** Forget the cached thumbnail and element map (tests, or after the user changes the layout). */
export function resetScreenSession(): void {
  sessionState.lastGray = null;
  sessionState.lastElements = new Map<number, UIElement>();
  sessionState.lastScaleFactor = 1;
  sessionState.diffBaselines.clear();
  sessionState.snaps.clear();
  sessionState.snapSeq = 1;
  sessionState.lastTargetHwnd = undefined;
  sessionState.lastClick = undefined;
}
