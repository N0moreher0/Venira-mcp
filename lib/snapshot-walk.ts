/**
 * Snapshots — duyệt workspace + lưu blob.
 * Tách khỏi snapshots.ts (re-export ở đó nên API công khai không đổi); hành vi giữ nguyên.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { MAX_FILE_BYTES, SNAPSHOT_FILE_EXCLUDE_PATTERNS, ensureStoreMeta, blobPath, protectedPrefixes, isProtected, isAuditDbFile, hashBuffer, normalizeRel } from "./snapshot-store.js";

export type WalkTruncationReason = "max_files" | "max_bytes";

export type WalkResult = {
  files: string[];
  dirs: string[];
  skipped: Array<{ path: string; reason: string }>;
  /** Total skipped entries, including ones beyond the detailed list cap. */
  skipped_total: number;
  /** Counts per stable reason key (e.g. too_large, excluded, depth_limit). */
  skipped_by_reason: Record<string, number>;
  /** True when the detailed `skipped` list hit its cap and stopped recording entries. */
  skipped_truncated: boolean;
  truncated: boolean;
  truncated_reason?: WalkTruncationReason;
};

/** Cap on detailed skip entries in one walk; totals are still counted past it. */
export const WALK_SKIP_DETAIL_LIMIT = 200;

export async function walkForSnapshot(options: {
  root: string;
  roots: string[];
  excludes: Set<string>;
  maxFiles: number;
  maxTotalBytes: number;
  protectedPrefixes: string[];
  /** Max directory depth below each root (root = depth 0). Omit for unlimited. */
  maxDepth?: number;
}): Promise<WalkResult> {
  const { root, roots, excludes, maxFiles, maxTotalBytes, protectedPrefixes, maxDepth } = options;
  const result: WalkResult = {
    files: [],
    dirs: [],
    skipped: [],
    skipped_total: 0,
    skipped_by_reason: {},
    skipped_truncated: false,
    truncated: false,
  };
  let totalBytes = 0;
  const seen = new Set<string>();
  const queue = roots.map((abs) => ({ abs, depth: 0 }));
  const depthLimited = typeof maxDepth === "number" && Number.isFinite(maxDepth);

  const pushSkip = (rel: string, reason: string) => {
    result.skipped_total += 1;
    const key = reason.startsWith("too_large:") ? "too_large" : reason;
    result.skipped_by_reason[key] = (result.skipped_by_reason[key] ?? 0) + 1;
    if (result.skipped.length < WALK_SKIP_DETAIL_LIMIT) result.skipped.push({ path: rel, reason });
    else result.skipped_truncated = true;
  };

  while (queue.length > 0) {
    if (result.files.length >= maxFiles || totalBytes >= maxTotalBytes) {
      result.truncated = true;
      result.truncated_reason = result.files.length >= maxFiles ? "max_files" : "max_bytes";
      break;
    }
    const queued = queue.shift() as { abs: string; depth: number };
    const abs = queued.abs;
    const depth = queued.depth;
    const rel = normalizeRel(root, abs) || ".";
    if (seen.has(abs)) continue;
    seen.add(abs);

    // The checkpoint store + audit DB: never snapshot them.
    if (isProtected(abs, protectedPrefixes)) {
      pushSkip(rel, "excluded:data_dir");
      continue;
    }

    let stat;
    try {
      stat = await fs.lstat(abs);
    } catch {
      pushSkip(rel, "missing");
      continue;
    }
    if (stat.isSymbolicLink()) {
      pushSkip(rel, "symlink_skipped");
      continue;
    }

    if (stat.isDirectory()) {
      if (rel !== ".") result.dirs.push(rel);
      let entries;
      try {
        entries = await fs.readdir(abs, { withFileTypes: true });
      } catch {
        pushSkip(rel, "unreadable_dir");
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const childRel = rel === "." ? entry.name : `${rel}/${entry.name}`;
        if (entry.isSymbolicLink()) {
          pushSkip(childRel, "symlink_skipped");
          continue;
        }
        const segments = childRel.split("/");
        if (segments.some((segment) => excludes.has(segment.toLowerCase()))) {
          pushSkip(childRel, "excluded");
          continue;
        }
        if (depthLimited && depth + 1 > (maxDepth as number)) {
          pushSkip(childRel, "depth_limit");
          continue;
        }
        queue.push({ abs: path.join(abs, entry.name), depth: depth + 1 });
      }
      continue;
    }

    if (!stat.isFile()) {
      pushSkip(rel, "not_a_regular_file");
      continue;
    }
    if (isAuditDbFile(rel)) {
      pushSkip(rel, "excluded:audit_db");
      continue;
    }
    const fileExclude = SNAPSHOT_FILE_EXCLUDE_PATTERNS.find((entry) => entry.re.test(rel));
    if (fileExclude) {
      pushSkip(rel, fileExclude.reason);
      continue;
    }
    if (stat.size > MAX_FILE_BYTES) {
      pushSkip(rel, `too_large:${stat.size}`);
      continue;
    }
    if (totalBytes + stat.size > maxTotalBytes) {
      result.truncated = true;
      result.truncated_reason = "max_bytes";
      break;
    }
    totalBytes += stat.size;
    result.files.push(rel);
  }

  return result;
}

export async function storeBlob(absPath: string): Promise<{ sha256: string; size: number; newBytes: number } | null> {
  let buffer: Buffer;
  try {
    buffer = await fs.readFile(absPath);
  } catch {
    return null;
  }
  const sha256 = hashBuffer(buffer);
  const dest = blobPath(sha256);
  try {
    await fs.access(dest);
    return { sha256, size: buffer.length, newBytes: 0 };
  } catch {
    /* blob not stored yet */
  }
  ensureStoreMeta();
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${crypto.randomBytes(3).toString("hex")}`;
  await fs.writeFile(tmp, buffer);
  // Windows answers EPERM/EACCES/EBUSY when the target exists and is open, or a scanner holds the temp file.
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(tmp, dest);
      break;
    } catch (error) {
      // Blobs are content-addressed: an identical one already in place is success.
      const stored = await fs.readFile(dest).catch(() => null);
      if (stored && hashBuffer(stored) === sha256) {
        await fs.rm(tmp, { force: true }).catch(() => undefined);
        return { sha256, size: buffer.length, newBytes: 0 };
      }
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (attempt >= 4 || !["EPERM", "EACCES", "EBUSY"].includes(code)) {
        await fs.rm(tmp, { force: true }).catch(() => undefined);
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
  return { sha256, size: buffer.length, newBytes: buffer.length };
}
