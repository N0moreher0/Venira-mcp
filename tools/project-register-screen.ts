import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import path from "node:path";
import { buildEnvelope, errorEnvelope, newRequestId, stringify } from "../lib/output.js";
import type { ToolResult } from "../lib/output.js";
import { config, flag01, reason_ } from "./project-schema.js";
import { envFlag } from "../lib/env.js";
import {
  inspectScreenUI,
  listScreenWindows,
  resolveProcessWindow,
  interactWithUI,
  toVisionMap,
} from "./screenshot.js";
import type { ActionCommand, CaptureOptions } from "./screenshot.js";
import * as approvals from "../lib/approvals.js";
import {
  awaitApprovalGrant,
  buildApprovalPayload,
  parseApprovalWaitSeconds,
  redeemApproval,
  requestApproval,
} from "../lib/approval-gate.js";
import { preflightReason, riskOfAction, screenApprovalLevel } from "../lib/screen-policy.js";
import { resolveSecurityProfile } from "../lib/security-profile.js";
import { SESSION_ID } from "../lib/session.js";
import { redactSecrets } from "../lib/shell-policy.js";
import { WORKSPACE } from "../lib/workspace.js";

// Screen tools: the "eyes" (screen_inspect) and the "hands" (screen_act).
//
// The engine lives in tools/screenshot.ts (one file, zero npm packages): Windows uses a
// resident PowerShell worker, macOS uses screencapture + osascript, Linux uses
// grim/maim/scrot/import + xdotool/ydotool. A missing OS helper yields a clear
// [screen_unsupported] error; it never takes the server down.

const clickAction = z.object({
  type: z.enum(["click", "double_click", "right_click"]).describe("What to click."),
  element_id: z
    .number()
    .int()
    .min(1)
    .max(10000)
    .optional()
    .describe("Element id from the last screen_inspect (preferred over x/y)."),
  x: z
    .number()
    .int()
    .min(0)
    .max(100000)
    .optional()
    .describe("Global physical x, when no element id is given."),
  y: z
    .number()
    .int()
    .min(0)
    .max(100000)
    .optional()
    .describe("Global physical y, when no element id is given."),
});

const typeAction = z.object({
  type: z.literal("type").describe("Type text."),
  text: z.string().min(1).max(4000).describe("The text to type."),
  element_id: z
    .number()
    .int()
    .min(1)
    .max(10000)
    .optional()
    .describe("Element id to click and focus before typing."),
  clear_before: flag01.optional().describe("true clears the focused field first (Ctrl+A, Backspace)."),
});

const hotkeyAction = z.object({
  type: z.literal("hotkey").describe("Press a key combination."),
  keys: z
    .array(z.string().min(1).max(30))
    .min(1)
    .max(8)
    .describe("Key names, e.g. [\"LeftControl\",\"S\"]."),
});

const scrollAction = z.object({
  type: z.literal("scroll").describe("Scroll the surface under the cursor."),
  direction: z.enum(["up", "down", "left", "right"]).describe("Scroll direction."),
  amount: z.number().int().min(1).max(50).optional().describe("Scroll steps (default 3)."),
});

const coord = (max: number) => z.number().int().min(0).max(max);

const dragAction = z.object({
  type: z.literal("drag").describe("Press, move in steps, release with the real mouse (needs stealth \"off\")."),
  element_id: z.number().int().min(1).max(10000).optional().describe("Start element id (or give x/y)."),
  x: coord(100000).optional().describe("Start x, global physical."),
  y: coord(100000).optional().describe("Start y."),
  to_element_id: z.number().int().min(1).max(10000).optional().describe("End element id (or give to_x/to_y)."),
  to_x: coord(100000).optional().describe("End x."),
  to_y: coord(100000).optional().describe("End y."),
  button: z.enum(["left", "right"]).optional().describe("Mouse button (default left)."),
  steps: z.number().int().min(2).max(120).optional().describe("Move steps (default 20)."),
  hold_ms: z.number().int().min(0).max(3000).optional().describe("Pause after pressing (default 120)."),
});

const waitAction = z.object({
  type: z.literal("wait").describe("Wait for the UI to react."),
  ms: z.number().int().min(0).max(60000).describe("How long to wait, in milliseconds."),
});

const waitForAction = z.object({
  type: z.literal("wait_for").describe("Poll until an element with this label text appears."),
  label: z.string().min(1).max(200).describe("Case-insensitive substring of the element label, e.g. the dialog title you are waiting for."),
  timeout_ms: z.number().int().min(500).max(60000).optional().describe("Give up after this long (default 10000)."),
  poll_ms: z.number().int().min(100).max(5000).optional().describe("Capture interval while waiting (default 500)."),
});

const actionSchema = z.discriminatedUnion("type", [
  clickAction,
  typeAction,
  hotkeyAction,
  scrollAction,
  dragAction,
  waitAction,
  waitForAction,
]);

/** Read one optional number out of the raw tool arguments. */
function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Map the snake_case tool arguments onto the engine options. */
function captureOptionsFrom(args: Record<string, unknown>): CaptureOptions {
  const options: CaptureOptions = {};
  if (typeof args.window_title === "string") options.windowTitle = args.window_title;
  if (typeof args.process === "string" && args.process) options.process = args.process;
  if (typeof args.monitor_index === "number") options.monitorIndex = args.monitor_index;
  if (Array.isArray(args.crop_box) && args.crop_box.length === 4) {
    const [x1, y1, x2, y2] = args.crop_box as number[];
    options.cropBox = [x1, y1, x2, y2];
  }
  if (typeof args.zoom_element_id === "number") options.zoomElementId = args.zoom_element_id;
  if (typeof args.confidence_threshold === "number") options.confidenceThreshold = args.confidence_threshold;
  if (typeof args.iou_threshold === "number") options.iouThreshold = args.iou_threshold;
  if (typeof args.max_elements === "number") options.maxElements = args.max_elements;
  if (typeof args.skip_if_unchanged === "boolean") options.skipIfUnchanged = args.skip_if_unchanged;
  if (typeof args.max_output_width === "number") options.maxOutputWidth = args.max_output_width;
  if (typeof args.jpeg_quality === "number") options.jpegQuality = args.jpeg_quality;
  if (args.ruler === false) options.ruler = false;
  if (args.grid === false) options.grid = false;
  if (args.crop && typeof args.crop === "object") options.crop = args.crop as CaptureOptions["crop"];
  if (args.diff_elements === true) options.diffElements = true;
  const ocr = args.ocr_fallback;
  if (ocr === "auto" || ocr === "on" || ocr === "off") options.ocrFallback = ocr;
  if (args.ascii === true) options.ascii = true;
  const aw = args.ascii_width;
  if (typeof aw === "number") options.asciiWidth = aw;
  const et = args.edge_threshold;
  if (typeof et === "number") options.edgeThreshold = et;
  if (args.include_colors === false) options.includeColors = false;
  if (typeof args.hwnd === "number" && args.hwnd > 0) options.hwnd = Math.round(args.hwnd);
  const ip = args.image_path;
  if (typeof ip === "string" && ip.length > 0) {
    const abs = path.isAbsolute(ip) ? ip : path.resolve(WORKSPACE, ip);
    if (!abs.startsWith(WORKSPACE + path.sep) && abs !== WORKSPACE) {
      throw new Error("[path_escape] image_path resolves outside the workspace: " + abs);
    }
    options.imagePath = abs;
  }
  return options;
}

/** Map the raw action list onto the engine commands. */
function actionsFrom(args: Record<string, unknown>): ActionCommand[] {
  const raw = Array.isArray(args.actions) ? args.actions : [];
  return raw.map((entry) => {
    const item = (entry ?? {}) as Record<string, unknown>;
    const type = String(item.type ?? "");
    switch (type) {
      case "click":
      case "double_click":
      case "right_click":
        return {
          type,
          elementId: optionalNumber(item.element_id),
          x: optionalNumber(item.x),
          y: optionalNumber(item.y),
        };
      case "type":
        return {
          type: "type",
          text: String(item.text ?? ""),
          elementId: optionalNumber(item.element_id),
          clearBefore: item.clear_before === true,
        };
      case "hotkey":
        return {
          type: "hotkey",
          keys: (Array.isArray(item.keys) ? item.keys : []).map((key) => String(key)),
        };
      case "scroll":
        return {
          type: "scroll",
          direction: String(item.direction ?? "down") as "up" | "down" | "left" | "right",
          amount: optionalNumber(item.amount),
        };
      case "drag":
        return {
          type: "drag",
          elementId: optionalNumber(item.element_id),
          x: optionalNumber(item.x),
          y: optionalNumber(item.y),
          toElementId: optionalNumber(item.to_element_id),
          toX: optionalNumber(item.to_x),
          toY: optionalNumber(item.to_y),
          button: item.button === "right" ? "right" : "left",
          steps: optionalNumber(item.steps),
          holdMs: optionalNumber(item.hold_ms),
        };
      case "wait_for":
        return {
          type: "wait_for",
          label: String(item.label ?? ""),
          timeout_ms: optionalNumber(item.timeout_ms),
          poll_ms: optionalNumber(item.poll_ms),
        };
      default:
        return { type: "wait", ms: optionalNumber(item.ms) ?? 0 };
    }
  });
}

/** One content block of a screen result: the map as text, plus the marked image. */
export type ScreenContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

/** The MCP result of a screen tool. */
export type ScreenToolResult = { content: ScreenContent[]; isError?: boolean };

/**
 * The shared runner. `includeImage` is false for the JS SDK path: an inline image
 * would bloat the IPC message for no benefit, because a snippet reads the map.
 */
export async function runScreenInspect(
  args: Record<string, unknown>,
  includeImage = true,
): Promise<ScreenToolResult> {
  const requestId = newRequestId();
  const started = Date.now();
  const options = captureOptionsFrom(args);
  // A plain picture needs no element map or OCR. Calls that read the map (text-only, diff, ocr "on") keep both.
  const readsMap = !includeImage || options.ascii === true || envFlag("VENIRA_TEXT_ONLY_VISION", false) ||
    options.diffElements === true || options.ocrFallback === "on";
  if (!readsMap) {
    options.maxElements ??= 0;
    options.ocrFallback ??= "off";
  }
  try {
    if (args.list_windows === true) {
      const windows = await listScreenWindows(options.process, options.windowTitle);
      const listed = buildEnvelope(
        "screen_inspect",
        { status: "completed", result: { kind: "screen_inspect", data: { windows } } },
        { requestId, elapsedMs: Date.now() - started },
      );
      return { content: [{ type: "text", text: stringify(listed) }] };
    }
    if (options.process && !options.hwnd) options.hwnd = await resolveProcessWindow(options.process, options.windowTitle);
  } catch (error) {
    return screenError(error as Error, requestId, started);
  }
  const result = await inspectScreenUI(options);
  const map = toVisionMap(result);
  const data = {
    ...map,
    elapsed_ms: result.elapsedMs,
    image_included: Boolean(result.imageBase64) && includeImage,
    ...(result.error ? { error: result.error } : {}),
  };
  if (!result.ok) {
    const envelope = errorEnvelope(
      "screen_inspect",
      new Error(result.error ?? "the screen capture failed"),
      { requestId, elapsedMs: Date.now() - started, data },
    );
    return { content: [{ type: "text", text: stringify(envelope) }], isError: true };
  }
  const envelope = buildEnvelope(
    "screen_inspect",
    { status: "completed", result: { kind: "screen_inspect", data } },
    { requestId, elapsedMs: Date.now() - started },
  );
  const content: ScreenContent[] = [{ type: "text", text: stringify(envelope) }];
  if (includeImage && result.imageBase64) {
    content.push({
      type: "image",
      data: result.imageBase64,
      mimeType: result.imageMimeType ?? "image/jpeg",
    });
  }
  return { content };
}

const SCREEN_RULE = "ask.screen_act";

/** What an approval covers (and what the human reads): the exact chain and target. */
function screenSubject(args: Record<string, unknown>) {
  const command = JSON.stringify({
    actions: actionsFrom(args),
    window_title: args.window_title ?? null,
    hwnd: args.hwnd ?? null,
    monitor_index: args.monitor_index ?? null,
    snap_id: args.snap_id ?? null,
    stealth: args.stealth ?? null,
  });
  const binding = approvals.bindingHash({ command, shell: "screen", cwd: WORKSPACE, secret_env: [], rule: SCREEN_RULE });
  return { command, binding };
}

function screenError(error: Error, requestId: string, started: number, data?: Record<string, unknown>): ScreenToolResult {
  const envelope = errorEnvelope("screen_act", error, { requestId, elapsedMs: Date.now() - started, data });
  return { content: [{ type: "text", text: stringify(envelope) }], isError: true };
}

/** Create a pending approval; wait for it when approval_wait_s asks to. */
async function askScreenApproval(
  args: Record<string, unknown>,
  reason: string,
  includeImage: boolean,
  requestId: string,
  started: number,
  done: unknown[],
): Promise<ScreenToolResult> {
  const { command, binding } = screenSubject(args);
  const subject = { tool: "screen_act", rule: SCREEN_RULE, reason };
  const pending = requestApproval("screen", SESSION_ID, {
    ...subject,
    command,
    shell: "screen",
    cwd: WORKSPACE,
    secretEnv: [],
    binding,
  });
  const waitMs = parseApprovalWaitSeconds(args.approval_wait_s);
  // Waiting and re-running is only safe when nothing has happened yet.
  if (done.length === 0 && waitMs > 0 && (await awaitApprovalGrant(SESSION_ID, pending.approval_id, binding, waitMs))) {
    return runScreenAct({ ...args, approval_id: pending.approval_id, approval_wait_s: 0 }, includeImage);
  }
  const partial = done.length > 0
    ? ` ${done.length} earlier action(s) already ran: send only the remaining ones, which gets its own approval_id.`
    : "";
  return screenError(new Error(`[approval_required] ${reason} (rule: ${SCREEN_RULE})${partial}`), requestId, started, {
    approval_required: true,
    approval_id: pending.approval_id,
    rule: SCREEN_RULE,
    reason,
    actions: done,
    approval: buildApprovalPayload("screen", pending, subject, redactSecrets(command)),
    expires_at: pending.expires_at,
  });
}

/** The action chain runner; same shape as `runScreenInspect`. */
export async function runScreenAct(
  args: Record<string, unknown>,
  includeImage = true,
): Promise<ScreenToolResult> {
  const requestId = newRequestId();
  const started = Date.now();
  const actions = actionsFrom(args);
  let level = screenApprovalLevel(resolveSecurityProfile());
  const approvalId = typeof args.approval_id === "string" ? args.approval_id.trim() : "";
  if (approvalId && level !== "never") {
    const verdict = redeemApproval("screen", SESSION_ID, approvalId, screenSubject(args).binding, "screen_act");
    if (!verdict.ok) {
      return screenError(
        new Error(`[approval_invalid] Approval ${approvalId} ${verdict.reason}. Hint: ${verdict.hint}`),
        requestId,
        started,
      );
    }
    level = "never";
  }
  const upfront = preflightReason(level, actions);
  if (upfront) return askScreenApproval(args, upfront, includeImage, requestId, started, []);
  let held = "";
  const result = await interactWithUI({
    guard: level === "risky"
      ? (action, _index, foregroundTitle) => {
          const risk = riskOfAction(action, foregroundTitle);
          if (risk) {
            held = risk + ".";
            throw new Error(`[approval_required] ${held}`);
          }
        }
      : undefined,
    actions,
    windowTitle: typeof args.window_title === "string" ? args.window_title : undefined,
    hwnd: typeof args.hwnd === "number" && args.hwnd > 0 ? Math.round(args.hwnd) : undefined,
    monitorIndex: typeof args.monitor_index === "number" ? args.monitor_index : undefined,
    verifyAfter: args.verify_after !== false,
    snapId: typeof args.snap_id === "string" && args.snap_id.trim() ? args.snap_id.trim() : undefined,
    stealth: args.stealth === "off" ? "off" : "auto",
  });
  // The guard fired mid-chain: ask for the part that has not run yet.
  if (held) return askScreenApproval(args, held, includeImage, requestId, started, result.actions ?? []);
  const map = toVisionMap(result);
  const data = {
    ...map,
    actions: result.actions ?? [],
    elapsed_ms: result.elapsedMs,
    image_included: Boolean(result.imageBase64) && includeImage,
    ...(result.error ? { error: result.error } : {}),
  };
  if (!result.ok) {
    const envelope = errorEnvelope(
      "screen_act",
      new Error(result.error ?? "the action chain failed"),
      { requestId, elapsedMs: Date.now() - started, data },
    );
    return { content: [{ type: "text", text: stringify(envelope) }], isError: true };
  }
  const envelope = buildEnvelope(
    "screen_act",
    { status: "completed", result: { kind: "screen_act", data } },
    { requestId, elapsedMs: Date.now() - started },
  );
  const content: ScreenContent[] = [{ type: "text", text: stringify(envelope) }];
  if (includeImage && result.imageBase64) {
    content.push({
      type: "image",
      data: result.imageBase64,
      mimeType: result.imageMimeType ?? "image/jpeg",
    });
  }
  return { content };
}

/** The JS SDK path (minimal mode): the envelope text only, no inline image. */
export async function runScreenInspectText(args: Record<string, unknown>): Promise<ToolResult> {
  const result = await runScreenInspect(args, false);
  return { content: result.content.filter((block) => block.type === "text") as { type: "text"; text: string }[] };
}

/** The JS SDK path (minimal mode): the envelope text only, no inline image. */
export async function runScreenActText(args: Record<string, unknown>): Promise<ToolResult> {
  const result = await runScreenAct(args, false);
  return { content: result.content.filter((block) => block.type === "text") as { type: "text"; text: string }[] };
}

/** Registers `screen_inspect` and `screen_act`. */
export function registerScreenTools(server: McpServer): void {
  server.registerTool(
    "screen_inspect",
    {
      ...config(
        "Inspect the screen",
        {
          speed_profile: "medium; one screen capture plus accessibility or edge detection.",
          batch_safe: false,
        },
        { readOnlyHint: true, openWorldHint: false },
      ),
      inputSchema: {
        window_title: z
          .string()
          .max(200)
          .optional()
          .describe("Substring of the window title to capture; empty captures the whole monitor."),
        process: z.string().max(80).optional().describe("Process name, e.g. chrome."),
        list_windows: flag01.optional().describe("List windows only."),
        monitor_index: z
          .number()
          .int()
          .min(0)
          .max(7)
          .optional()
          .describe("Which monitor to capture (default 0)."),
        crop_box: z
          .array(z.number().int().min(0))
          .length(4)
          .optional()
          .describe("Region to keep, in global physical pixels: [x1, y1, x2, y2]."),
        crop: z
          .object({ x: z.number().int().min(0), y: z.number().int().min(0), w: z.number().int().min(4), h: z.number().int().min(4) })
          .optional()
          .describe("Window client region at 1:1 (needs hwnd, process or window_title); coords come back client-relative."),
        zoom_element_id: z
          .number()
          .int()
          .min(1)
          .max(10000)
          .optional()
          .describe("Zoom into an element id found by the previous capture."),
        confidence_threshold: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe("Minimum detection score (default 0.30)."),
        iou_threshold: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe("IoU above which overlapping boxes are merged (default 0.45)."),
        max_elements: z
          .number()
          .int()
          .min(0)
          .max(200)
          .optional()
          .describe("Element cap. Default 0 = picture only (75 if text-only/diff/ocr on)."),
        skip_if_unchanged: flag01
          .optional()
          .describe("true skips the detection and the image when the screen did not change."),
        max_output_width: z
          .number()
          .int()
          .min(320)
          .max(3840)
          .optional()
          .describe("Max image width (default 1440)."),
        jpeg_quality: z
          .number()
          .int()
          .min(30)
          .max(95)
          .optional()
          .describe("JPEG quality (default 80)."),
        ruler: flag01
          .optional()
          .describe("Coordinate rulers, default on."),
        grid: flag01
          .optional()
          .describe("Faint 100px grid, default on."),
        include_image: flag01
          .optional()
          .describe("Attach the marked screenshot as an image block (default true). Set false for a text-only element map when you do not need to see the screen - far cheaper on repeated checks."),
        diff_elements: flag01
          .optional()
          .describe("Return only changes since the previous capture."),
        ocr_fallback: z
          .enum(["auto", "on", "off"])
          .optional()
          .describe("OCR: off (default), auto, on."),
        ascii: flag01
          .optional()
          .describe("Render the frame as a character grid (ascii_art + grid_meta + color_regions) instead of the JPEG image block, for text-only models. Also on when VENIRA_TEXT_ONLY_VISION=1."),
        ascii_width: z
          .number()
          .int()
          .min(60)
          .max(160)
          .optional()
          .describe("Grid width in columns when ascii=true (default 100)."),
        edge_threshold: z
          .number()
          .int()
          .min(0)
          .max(255)
          .optional()
          .describe("Sobel edge threshold for the ascii grid (default 48)."),
        include_colors: flag01
          .optional()
          .describe("Extract #RRGGBB fg/bg and color_regions with the ascii grid (default true)."),
        image_path: z
          .string()
          .max(400)
          .optional()
          .describe("Decode a local image file (workspace-locked) instead of capturing the screen. PNG everywhere; JPG/BMP on Windows only."),
        hwnd: z
          .number()
          .int()
          .min(1)
          .max(2147483647)
          .optional()
          .describe("Window handle to capture (Windows)."),
        reason: reason_,
      },
    },
    (args) => runScreenInspect(args as Record<string, unknown>, args.include_image !== false),
  );

  server.registerTool(
    "screen_act",
    {
      ...config(
        "Act on the screen",
        {
          speed_profile: "medium; one mouse or keyboard step per action, then an optional verify capture.",
          batch_safe: false,
        },
        { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      ),
      inputSchema: {
        actions: z
          .array(actionSchema)
          .min(1)
          .max(40)
          .describe("The chain to run, in order (click, type, hotkey, scroll, wait)."),
        window_title: z
          .string()
          .max(200)
          .optional()
          .describe("Which screen the verify capture looks at."),
        hwnd: z
          .number()
          .int()
          .min(1)
          .max(2147483647)
          .optional()
          .describe("Target window: x/y are its client pixels."),
        monitor_index: z
          .number()
          .int()
          .min(0)
          .max(7)
          .optional()
          .describe("Which monitor the verify capture looks at (default 0)."),
        verify_after: flag01
          .optional()
          .describe("true (default) captures again afterwards and reports the change."),
        snap_id: z
          .string()
          .max(20)
          .optional()
          .describe("The snap_id of the screen_inspect this chain refers to. The guard checks that the element is still the same control before it acts; empty = the newest snapshot."),
        stealth: z
          .enum(["auto", "off"])
          .optional()
          .describe("auto (default) acts through the accessibility pattern only, so the mouse never moves; a control without a pattern fails with [screen_stealth_unsupported]. off always uses the real mouse."),
        approval_id: z.string().max(100).optional().describe("Id of a granted approval, to retry."),
        approval_wait_s: z.number().min(0).max(45).optional().describe("Seconds to wait for the grant."),
        include_image: flag01
          .optional()
          .describe("Attach the verify screenshot as an image block (default true). Set false for a text-only result when you do not need to see the screen."),
        reason: reason_,
      },
    },
    (args) => runScreenAct(args as Record<string, unknown>, args.include_image !== false),
  );
}
