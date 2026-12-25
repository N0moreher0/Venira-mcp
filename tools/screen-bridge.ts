// Client for the Sindra Studio automation bridge: one text command per line over a named pipe.
// Spec: Sindra docs/design/STUDIO_AUTOMATION_BRIDGE_SPEC.md. Routed from interactWithUI in screenshot.ts.
import { readFile, unlink } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { canonicalKey, type ActionCommand } from "./screenshot.js";

export type Point = [number, number];
export type BridgeContext = {
  /** Screen position of the window's client area, in physical pixels. */
  origin: Point;
  /** Client size reported by "hello". */
  size: Point;
  /** Last virtual cursor position (client pixels), used by scroll. */
  cursor: Point | null;
  /** Resolves an element id to a global point. */
  elementPoint: (id: number) => Point;
};
export type Hello = { size: Point; shotDir: string };

export function bridgePipePath(pid: number): string {
  return "\\\\.\\pipe\\sindra_studio_input_" + pid;
}

function fail(message: string): never {
  throw new Error("[screen_bridge_failed] " + message);
}

const NAMED_KEYS = new Set([
  "backspace", "delete", "enter", "space", "escape", "left", "right", "up", "down", "home", "end", "tab",
  "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f10",
]);
const APP_KEYS = new Set("abcdfhijklnoprstvxyz123");

function keyCommand(keys: string[]): string {
  const names = keys.map(canonicalKey);
  const mods = ["ctrl", "shift", "alt"].filter((m) => names.includes(m));
  const rest = names.filter((n) => !mods.includes(n));
  const key = rest[0] ?? "";
  const plainChar = key.length === 1 && !mods.includes("ctrl") && !mods.includes("alt");
  if (rest.length !== 1 || /\s/.test(key) || !(NAMED_KEYS.has(key) || APP_KEYS.has(key) || plainChar)) {
    fail("the app has no key binding for " + names.join("+"));
  }
  return "key " + [...mods, key].join("+");
}

/** Text lines become "text" commands; newlines become Enter, so text can never inject a second command. */
function textCommands(text: string): string[] {
  const out: string[] = [];
  text.split(/\r\n|\r|\n/).forEach((line, index) => {
    if (index > 0) out.push("key enter");
    const chars = Array.from(line.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ""));
    // 900 code points stay under the 4096-byte line limit even at 4 bytes each.
    for (let i = 0; i < chars.length; i += 900) out.push("text " + chars.slice(i, i + 900).join(""));
  });
  return out;
}

/** Maps one screen_act action to bridge lines. Never falls back to the real mouse: it throws instead. */
export function bridgeCommands(action: ActionCommand, ctx: BridgeContext): string[] {
  const local = (id: number | undefined, x: number | undefined, y: number | undefined): Point => {
    const global = id !== undefined ? ctx.elementPoint(id) : typeof x === "number" && typeof y === "number" ? ([x, y] as Point) : fail("give an elementId, or both x and y");
    const p: Point = [Math.round(global[0] - ctx.origin[0]), Math.round(global[1] - ctx.origin[1])];
    if (!(p[0] >= 0 && p[1] >= 0 && p[0] < ctx.size[0] && p[1] < ctx.size[1])) fail("point " + global.join(",") + " is outside the window");
    ctx.cursor = p;
    return p;
  };
  switch (action.type) {
    case "click":
    case "right_click":
    case "double_click": {
      const p = local(action.elementId, action.x, action.y);
      const line = "click " + p.join(" ") + (action.type === "right_click" ? " right" : "");
      return action.type === "double_click" ? [line, line] : [line];
    }
    case "drag": {
      const from = local(action.elementId, action.x, action.y);
      const to = local(action.toElementId, action.toX, action.toY);
      return ["drag " + from.join(" ") + " " + to.join(" ") + (action.button === "right" ? " right" : "")];
    }
    case "type": {
      const lines: string[] = [];
      if (action.elementId !== undefined) lines.push("click " + local(action.elementId, undefined, undefined).join(" "));
      if (action.clearBefore) lines.push("key ctrl+a", "key backspace");
      return lines.concat(textCommands(action.text));
    }
    case "hotkey":
      return [keyCommand(action.keys)];
    case "scroll": {
      if (action.direction === "left" || action.direction === "right") fail("horizontal scroll is not supported");
      const at = ctx.cursor ?? [Math.floor(ctx.size[0] / 2), Math.floor(ctx.size[1] / 2)];
      const amount = Math.min(50, Math.max(1, Math.round(action.amount ?? 3)));
      return ["wheel " + at.join(" ") + " " + (action.direction === "up" ? amount : -amount)];
    }
    default:
      return []; // wait / wait_for stay on the caller's side
  }
}

export type BridgeClient = { hello: Hello; send(line: string): Promise<string>; close(): void };

/** Connects and performs "hello 1". Resolves null when no pipe exists (caller keeps the normal path). */
export function openBridge(path: string, timeoutMs = 12000): Promise<BridgeClient | null> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(path);
    let buffer = "";
    let pending: { ok: (line: string) => void; no: (error: Error) => void } | null = null;
    let dead: Error | null = null;
    let connected = false;
    const die = (message: string) => {
      dead ??= new Error("[screen_bridge_failed] " + message);
      pending?.no(dead);
      pending = null;
      socket.destroy();
    };
    const send = (line: string) =>
      new Promise<string>((ok, no) => {
        if (dead) return no(dead);
        if (pending) return no(new Error("[screen_bridge_failed] commands must be sent one at a time"));
        if (/[\r\n]/.test(line)) return no(new Error("[screen_bridge_failed] a command cannot span lines"));
        const timer = setTimeout(() => die("no reply within " + timeoutMs + " ms"), timeoutMs);
        pending = {
          ok: (reply) => { clearTimeout(timer); reply === "ok" || reply.startsWith("ok ") ? ok(reply) : no(new Error("[screen_bridge_failed] " + reply)); },
          no: (error) => { clearTimeout(timer); no(error); },
        };
        socket.write(line + "\n");
      });
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 8192) return die("reply too long");
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      const line = buffer.slice(0, end).replace(/\r$/, "");
      buffer = buffer.slice(end + 1);
      const waiting = pending;
      pending = null;
      waiting?.ok(line);
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (!connected && error.code === "ENOENT") return resolve(null);
      die(error.message);
      if (!connected) reject(dead);
    });
    socket.on("close", () => die("the pipe closed"));
    socket.once("connect", () => {
      connected = true;
      send("hello 1").then((reply) => {
        const match = /^ok proto=1 size=(\d+)x(\d+) shot_dir=(.+)$/.exec(reply);
        if (!match) { die("unexpected hello reply"); return reject(dead); }
        resolve({ hello: { size: [Number(match[1]), Number(match[2])], shotDir: match[3] }, send, close: () => socket.destroy() });
      }, reject);
    });
  });
}

let shotSeq = 0;
/** Asks the app for a frame of its own window (works while covered) and removes the file after reading. */
export async function takeShot(client: BridgeClient): Promise<Buffer> {
  const name = "venira-" + process.pid + "-" + ++shotSeq + ".png";
  const file = path.join(client.hello.shotDir, name);
  try {
    await client.send("shot " + name);
    return await readFile(file);
  } catch (error) {
    throw new Error("[screen_bridge_failed] no screenshot: " + (error instanceof Error ? error.message : String(error)));
  } finally {
    await unlink(file).catch(() => undefined);
  }
}
