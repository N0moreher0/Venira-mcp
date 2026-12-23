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
const WORKER = "import sys, json, logging, contextlib\nsys.stdin.reconfigure(encoding=\"utf-8\"); sys.stdout.reconfigure(encoding=\"utf-8\")\nwith contextlib.redirect_stdout(sys.stderr):\n    from rapidocr import RapidOCR, OCRVersion, ModelType\n    ocr = RapidOCR(params={\"Global.log_level\": \"error\", \"Global.use_cls\": False,\n        \"Det.ocr_version\": OCRVersion.PPOCRV6, \"Det.model_type\": ModelType.SMALL,\n        \"Det.limit_type\": \"max\", \"Det.limit_side_len\": 1920,\n        \"Rec.ocr_version\": OCRVersion.PPOCRV6, \"Rec.model_type\": ModelType.SMALL,\n        \"Rec.model_path\": sys.argv[1]})\n    import hashlib\n    import numpy as np\n    from rapidocr.ch_ppocr_rec import TextRecOutput\n    # Line cache: a crop with identical pixels keeps its text, so only changed lines are recognized.\n    cache, plain = {}, ocr.recognize_txt\n    def ink_key(i):\n        # Hash only the inked area: detector boxes move by a few pixels between frames.\n        g = i.mean(axis=2); m = np.abs(g - np.median(g)) > 24\n        ys, xs = np.flatnonzero(m.any(1)), np.flatnonzero(m.any(0))\n        if len(ys):\n            i = i[ys[0]:ys[-1] + 1, xs[0]:xs[-1] + 1]\n        return hashlib.sha1(repr(i.shape).encode() + i.tobytes()).digest()\n    def cached(imgs):\n        keys = [ink_key(i) for i in imgs]\n        miss = [n for n, k in enumerate(keys) if k not in cache]\n        if len(cache) + len(miss) > 4000:\n            cache.clear()\n            miss = list(range(len(keys)))\n        if miss:\n            res = plain([imgs[n] for n in miss])\n            for n, t, s in zip(miss, res.txts, res.scores):\n                cache[keys[n]] = (t, s)\n        return TextRecOutput(imgs=imgs, txts=tuple(cache[k][0] for k in keys), scores=tuple(cache[k][1] for k in keys), word_results=tuple((\"\", 1.0, None) for _ in keys))\n    ocr.recognize_txt = cached\nimport math\nimport cv2\ndef run(img):\n    with contextlib.redirect_stdout(sys.stderr):\n        r = ocr(img)\n    out = []\n    if r.boxes is not None:\n        for b, t, s in zip(r.boxes, r.txts, r.scores):\n            xs = [float(p[0]) for p in b]; ys = [float(p[1]) for p in b]\n            out.append({\"x\": min(xs), \"y\": min(ys), \"w\": max(xs) - min(xs), \"h\": max(ys) - min(ys), \"t\": t, \"c\": float(s)})\n    return out\ndef touches(r, l):\n    return min(r[2], l[\"x\"] + l[\"w\"]) - max(r[0], l[\"x\"]) > 3 and min(r[3], l[\"y\"] + l[\"h\"]) - max(r[1], l[\"y\"]) > 3\ndef span(lo, hi, size, limit):\n    size = min(max(hi - lo, size), limit)\n    lo = max(0, min(lo - (size - (hi - lo)) // 2, limit - size))\n    return lo, lo + size\ndef regions(old, new, lines):\n    # Changed areas, grown until no previous line is cut. None means read the whole frame.\n    H, W = new.shape[:2]\n    mask = (cv2.absdiff(old, new).max(axis=2) > 16).astype(np.uint8)\n    if not mask.any():\n        return []\n    n, _, stats, _ = cv2.connectedComponentsWithStats(cv2.dilate(mask, np.ones((9, 31), np.uint8)))\n    if n > 60:\n        return None\n    rects = [[x, y, x + w, y + h] for x, y, w, h, _ in stats[1:].tolist()]\n    while True:\n        before = [list(r) for r in rects]\n        merged = []\n        for r in rects:\n            for l in lines:\n                if touches(r, l):\n                    r = [max(0, min(r[0], math.floor(l[\"x\"]))), max(0, min(r[1], math.floor(l[\"y\"]))),\n                         min(W, max(r[2], math.ceil(l[\"x\"] + l[\"w\"]))), min(H, max(r[3], math.ceil(l[\"y\"] + l[\"h\"])))]\n            # RapidOCR skips detection on very flat or tiny images.\n            x0, x1 = span(r[0], r[2], 320, W)\n            y0, y1 = span(r[1], r[3], max(160, (x1 - x0) // 6), H)\n            r = [x0, y0, x1, y1]\n            i = 0\n            while i < len(merged):\n                m = merged[i]\n                if r[0] < m[2] and m[0] < r[2] and r[1] < m[3] and m[1] < r[3]:\n                    r = [min(r[0], m[0]), min(r[1], m[1]), max(r[2], m[2]), max(r[3], m[3])]\n                    merged.pop(i)\n                    i = 0\n                else:\n                    i += 1\n            merged.append(r)\n        rects = merged\n        if sum((r[2] - r[0]) * (r[3] - r[1]) for r in rects) > 0.4 * W * H:\n            return None\n        if rects == before:\n            return rects if len(rects) <= 6 else None\ndef read_frame(data, prev_img, prev_lines, skip_busy=False):\n    img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)\n    rects = None\n    if prev_img is not None and img is not None and prev_img.shape == img.shape:\n        rects = regions(prev_img, img, prev_lines or [])\n        # Changing a lot: no lines now; the next calm frame is read in full.\n        if rects is None and skip_busy:\n            return img, None\n        if prev_lines is None:\n            rects = None\n    if rects is None:\n        return img, run(data)\n    out = [l for l in prev_lines if not any(touches(r, l) for r in rects)]\n    for x0, y0, x1, y1 in rects:\n        for l in run(img[y0:y1, x0:x1]):\n            l[\"x\"] += x0; l[\"y\"] += y0\n            out.append(l)\n    out.sort(key=lambda l: (l[\"y\"], l[\"x\"]))\n    return img, out\nlast = (None, None, None)\nfor line in sys.stdin:\n    try:\n        req = json.loads(line)\n        # An identical frame returns the previous lines without detection or recognition.\n        frame = open(req[\"path\"], \"rb\").read()\n        if frame == last[0] and last[2] is not None:\n            print(json.dumps({\"id\": req[\"id\"], \"lines\": last[2][: req[\"max\"]]}, ensure_ascii=False), flush=True)\n            continue\n        img, out = read_frame(frame, last[1], last[2], req.get(\"skip\", False))\n        last = (frame, img, out)\n        print(json.dumps({\"id\": req[\"id\"], \"lines\": out[: req[\"max\"]]} if out is not None else {\"id\": req[\"id\"], \"busy\": True}, ensure_ascii=False), flush=True)\n    except Exception as e:\n        print(json.dumps({\"id\": req.get(\"id\"), \"error\": str(e)[:200]}), flush=True)\n";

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

type Pending = { resolve: (lines: ExternalOcrLine[] | null) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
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
    let msg: { id?: number; lines?: ExternalOcrLine[]; busy?: boolean; error?: string };
    try { msg = JSON.parse(line); } catch { return; }
    const p = pending.get(msg.id ?? -1);
    if (!p) return;
    pending.delete(msg.id as number);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error("external OCR: " + msg.error));
    else if (msg.busy) p.resolve(null);
    else p.resolve((msg.lines ?? []).map((l) => ({ ...l, t: cleanOcrText(l.t) })).filter((l) => l.t));
  });
  // The worker must never keep the server alive; a pending request's timer does that.
  proc.unref();
  for (const stream of [proc.stdin, proc.stdout, proc.stderr]) (stream as unknown as { unref?: () => void }).unref?.();
  return proc;
}

export function externalOcr(cfg: { python: string; model: string }, imagePath: string, max: number, skipBusy = false): Promise<ExternalOcrLine[] | null> {
  child ??= start(cfg);
  if (idle) clearTimeout(idle);
  idle = setTimeout(() => stop("idle"), IDLE_MS);
  idle.unref();
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => stop("timed out"), TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    child!.stdin.write(JSON.stringify({ id, path: imagePath, max, skip: skipBusy }) + "\n");
  });
}
