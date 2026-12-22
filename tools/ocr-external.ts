/**
 * Optional external OCR engine for screen_inspect: a RapidOCR (ONNX) worker in the
 * user's own Python, with a custom recognition model. Off unless configured.
 *
 * Config file (VENIRA_OCR_CONFIG, default ~/.venira/ocr.json):
 *   { "python": "<python with rapidocr + onnxruntime>", "model": "<rec .onnx with a 'character' metadata entry>" }
 */
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

export type ExternalOcrLine = { x: number; y: number; w: number; h: number; t: string; c: number };

const TIMEOUT_MS = 45_000;
const IDLE_MS = 5 * 60_000;
const WORKER = "import sys, json, logging, contextlib\nsys.stdin.reconfigure(encoding=\"utf-8\"); sys.stdout.reconfigure(encoding=\"utf-8\")\nwith contextlib.redirect_stdout(sys.stderr):\n    from rapidocr import RapidOCR, OCRVersion, ModelType\n    ocr = RapidOCR(params={\"Global.log_level\": \"error\", \"Global.use_cls\": False,\n        \"Det.ocr_version\": OCRVersion.PPOCRV6, \"Det.model_type\": ModelType.SMALL,\n        \"Det.limit_type\": \"max\", \"Det.limit_side_len\": 1920,\n        \"Rec.ocr_version\": OCRVersion.PPOCRV6, \"Rec.model_type\": ModelType.SMALL,\n        \"Rec.model_path\": sys.argv[1]})\nfor line in sys.stdin:\n    try:\n        req = json.loads(line)\n        with contextlib.redirect_stdout(sys.stderr):\n            r = ocr(req[\"path\"])\n        out = []\n        if r.boxes is not None:\n            for b, t, s in zip(r.boxes, r.txts, r.scores):\n                xs = [float(p[0]) for p in b]; ys = [float(p[1]) for p in b]\n                out.append({\"x\": min(xs), \"y\": min(ys), \"w\": max(xs) - min(xs), \"h\": max(ys) - min(ys), \"t\": t, \"c\": float(s)})\n        print(json.dumps({\"id\": req[\"id\"], \"lines\": out[: req[\"max\"]]}, ensure_ascii=False), flush=True)\n    except Exception as e:\n        print(json.dumps({\"id\": req.get(\"id\"), \"error\": str(e)[:200]}), flush=True)\n";

export function externalOcrConfig(): { python: string; model: string } | null {
  const file = process.env.VENIRA_OCR_CONFIG || path.join(os.homedir(), ".venira", "ocr.json");
  try {
    const cfg = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as { python?: unknown; model?: unknown };
    if (typeof cfg.python !== "string" || typeof cfg.model !== "string") return null;
    return existsSync(cfg.python) && existsSync(cfg.model) ? { python: cfg.python, model: cfg.model } : null;
  } catch {
    return null;
  }
}

// EN/VI are the supported languages: the recognizer turns icons into Han or enclosed
// glyphs, so drop those when they stand alone. Runs of two or more Han characters are kept.
const LONE_HAN = /(?<!\p{Script=Han})\p{Script=Han}(?!\p{Script=Han})/gu;
const LEADING_ICON = /^\s*[\u2460-\u24ff\u2600-\u27bf]\s*(?=[\p{Script=Latin}\p{N}]|$)/u;

export function cleanOcrText(text: string): string {
  const out = text.replace(LONE_HAN, "").replace(LEADING_ICON, "");
  return out === text ? text : out.replace(/\s{2,}/g, " ").trim();
}

type Pending = { resolve: (lines: ExternalOcrLine[]) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
let child: ChildProcessWithoutNullStreams | null = null;
let idle: NodeJS.Timeout | null = null;
let nextId = 0;
const pending = new Map<number, Pending>();

function stop(reason: string): void {
  const proc = child;
  child = null;
  if (idle) clearTimeout(idle);
  for (const p of pending.values()) {
    clearTimeout(p.timer);
    p.reject(new Error("external OCR " + reason));
  }
  pending.clear();
  proc?.kill();
}

function start(cfg: { python: string; model: string }): ChildProcessWithoutNullStreams {
  const proc = spawn(cfg.python, ["-u", "-c", WORKER, cfg.model], { windowsHide: true });
  let stderr = "";
  proc.stderr.on("data", (d) => { stderr = (stderr + String(d)).slice(-200); });
  proc.stdin.on("error", () => undefined);
  proc.on("error", (error) => { if (child === proc) stop("failed to start: " + error.message); });
  proc.on("exit", () => { if (child === proc) stop("worker exited: " + stderr.trim()); });
  createInterface({ input: proc.stdout }).on("line", (line) => {
    let msg: { id?: number; lines?: ExternalOcrLine[]; error?: string };
    try { msg = JSON.parse(line); } catch { return; }
    const p = pending.get(msg.id ?? -1);
    if (!p) return;
    pending.delete(msg.id as number);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error("external OCR: " + msg.error));
    else p.resolve((msg.lines ?? []).map((l) => ({ ...l, t: cleanOcrText(l.t) })).filter((l) => l.t));
  });
  // The worker must never keep the server alive; a pending request's timer does that.
  proc.unref();
  for (const stream of [proc.stdin, proc.stdout, proc.stderr]) (stream as unknown as { unref?: () => void }).unref?.();
  return proc;
}

export function externalOcr(cfg: { python: string; model: string }, imagePath: string, max: number): Promise<ExternalOcrLine[]> {
  child ??= start(cfg);
  if (idle) clearTimeout(idle);
  idle = setTimeout(() => stop("idle"), IDLE_MS);
  idle.unref();
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => stop("timed out"), TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    child!.stdin.write(JSON.stringify({ id, path: imagePath, max }) + "\n");
  });
}
