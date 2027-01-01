/**
 * Shared credential scanner/redactor for outbound git payloads and AI-facing
 * git/shell output.
 *
 * Secretlint's recommended rules (plus GitLab) detect provider tokens; values
 * from the encrypted secret store and sensitive environment variables are checked
 * verbatim and in base64 / URL-encoded forms. Redaction uses [REDACTED] and the
 * returned findings never contain the matched value.
 */
import { lintSource } from "@secretlint/core";
import { creator as gitlabRule } from "@secretlint/secretlint-rule-gitlab";
import { creator as recommendedRules } from "@secretlint/secretlint-rule-preset-recommend";
import { getSecretValueSync, listSecrets } from "./secrets.js";

export const MAX_SECRET_SCAN_BYTES = 4 * 1024 * 1024;
export const MAX_SECRET_SCAN_TOTAL_BYTES = 16 * 1024 * 1024;
const SCAN_BATCH_CHARS = 256 * 1024;
const SCAN_CHUNK_CHARS = 512 * 1024;
const SCAN_CHUNK_OVERLAP = 4 * 1024;

export const SENSITIVE_ENV_NAME =
  /(?:TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL|AUTHORIZATION|ACCESS[_-]?KEY|(?:DATABASE|DB|REDIS|MONGO|MYSQL|POSTGRES(?:QL)?)[_-]?(?:URL|URI|DSN|CONNECTION[_-]?STRING)|CONNECTION[_-]?(?:STRING|URI)|\bDSN\b)/i;

const URL_CREDENTIAL_RE = /([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^@\s]+@/gi;
const URL_CREDENTIAL_TEST = /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^@\s]+@/i;
const SECRET_PREFILTER =
  /(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{30,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:sk|rk)-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^@\s]+@)/;

export type SecretFinding = { rule: string; start: number; end: number; line: number };

export type SecretScanResult = {
  masked: string;
  findings: SecretFinding[];
};

export function configuredSecretValues(): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(process.env)) {
    if (SENSITIVE_ENV_NAME.test(name) && typeof value === "string" && value.length >= 8) {
      values.add(value);
    }
  }
  for (const entry of listSecrets()) {
    try {
      const value = getSecretValueSync(entry.name);
      if (value && value.length >= 8) values.add(value);
    } catch {
      /* a corrupt entry must not disable scanning of the remaining secrets */
    }
  }
  return [...values];
}

export function secretVariants(secret: string): string[] {
  const variants = [secret];
  if (secret.length >= 8) {
    try {
      variants.push(Buffer.from(secret, "utf8").toString("base64"));
    } catch {
      /* ignore */
    }
    try {
      variants.push(encodeURIComponent(secret));
    } catch {
      /* ignore */
    }
  }
  return variants;
}

/** Replace known credential values (raw / base64 / URL-encoded) in text. */
export function redactConfiguredSecrets(
  text: string,
  values: string[] = configuredSecretValues(),
): { text: string; matched: boolean } {
  if (!text || values.length === 0) return { text, matched: false };
  const variants = [...new Set(values.flatMap(secretVariants))].filter((value) => value.length >= 4).sort((a, b) => b.length - a.length);
  let out = text;
  let matched = false;
  for (const value of variants) {
    if (!value || !out.includes(value)) continue;
    out = out.split(value).join("[REDACTED]");
    matched = true;
  }
  return { text: out, matched };
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

/** Run Secretlint + URL-credential detection, returning masked text and safe findings. */
export async function lintSecretText(text: string, filePath = "content.txt"): Promise<SecretScanResult> {
  if (!text) return { masked: text, findings: [] };
  const result = await lintSource({
    source: { content: text, filePath, contentType: "text" },
    options: {
      config: {
        rules: [
          {
            id: recommendedRules.meta.id,
            rule: recommendedRules,
            rules: [{ id: "@secretlint/secretlint-rule-filter-comments", disabled: true }],
          },
          { id: "@secretlint/secretlint-rule-gitlab", rule: gitlabRule },
        ],
      },
      noPhysicFilePath: true,
      maskSecrets: true,
    },
  });
  const findings: SecretFinding[] = [];
  const ranges: Array<{ start: number; end: number }> = [];
  for (const message of result.messages) {
    const range = Array.isArray(message.range) ? message.range : null;
    const start = range ? range[0] : 0;
    const end = range ? range[1] : 0;
    findings.push({
      rule: message.ruleId,
      start,
      end,
      line: message.loc?.start?.line ?? 1,
    });
    if (end > start) ranges.push({ start, end });
  }
  const urlRe = new RegExp(URL_CREDENTIAL_RE.source, "gi");
  let match: RegExpExecArray | null;
  while ((match = urlRe.exec(text)) !== null) {
    findings.push({ rule: "url-credentials", start: match.index, end: match.index + match[0].length, line: lineAt(text, match.index) });
  }
  let masked = text;
  if (ranges.length > 0) {
    ranges.sort((a, b) => a.start - b.start || a.end - b.end);
    const merged: Array<{ start: number; end: number }> = [];
    for (const range of ranges) {
      const last = merged[merged.length - 1];
      if (last && range.start <= last.end) {
        last.end = Math.max(last.end, range.end);
      } else {
        merged.push({ ...range });
      }
    }
    for (let i = merged.length - 1; i >= 0; i -= 1) {
      const range = merged[i]!;
      const start = Math.max(0, Math.min(text.length, range.start));
      const end = Math.max(start, Math.min(text.length, range.end));
      masked = masked.slice(0, start) + "[REDACTED]" + masked.slice(end);
    }
  }
  if (findings.some((finding) => finding.rule === "url-credentials")) {
    masked = masked.replace(new RegExp(URL_CREDENTIAL_RE.source, "gi"), "$1[REDACTED]@");
  }
  return { masked, findings };
}

function textChunks(text: string): string[] {
  if (text.length <= SCAN_CHUNK_CHARS) return [text];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + SCAN_CHUNK_CHARS);
    if (end < text.length) {
      const newline = text.lastIndexOf("\n", end);
      if (newline > start + SCAN_CHUNK_CHARS / 2) end = newline + 1;
    }
    chunks.push(text.slice(start, end));
    if (end >= text.length) break;
    start = Math.max(start + 1, end - SCAN_CHUNK_OVERLAP);
  }
  return chunks;
}

/** Find secret rules in text (chunked for large diffs/logs). Returns rule names only. */
export async function findSecretRules(text: string, values: string[] = configuredSecretValues()): Promise<string[]> {
  if (!text) return [];
  if (Buffer.byteLength(text, "utf8") > MAX_SECRET_SCAN_TOTAL_BYTES) {
    throw new Error(
      `[secret_scan_limit] Content is larger than the ${MAX_SECRET_SCAN_TOTAL_BYTES}-byte secret-scan limit; it was not allowed to continue. Hint: split the operation into smaller parts.`,
    );
  }
  const rules = new Set<string>();
  const known = redactConfiguredSecrets(text, values);
  if (known.matched) rules.add("configured credential value");
  for (const chunk of textChunks(known.text)) {
    const scanned = await lintSecretText(chunk, "content.txt");
    for (const finding of scanned.findings) rules.add(finding.rule);
  }
  return [...rules];
}

export async function assertNoSecretsInText(
  text: string,
  options: { operation: string; field: string; values?: string[] },
): Promise<void> {
  if (!text) return;
  try {
    const rules = await findSecretRules(text, options.values);
    if (rules.length > 0) {
      const summary = rules.slice(0, 8).join(", ");
      throw new Error(
        `[secret_detected] Blocked ${options.operation}: credential-like content found in ${options.field} (${summary}). ` +
          "Nothing was sent, committed or pushed. Remove the credential from the content and rotate it if it is real; never paste it into chat.",
      );
    }
  } catch (error) {
    if (error instanceof Error && (error.message.startsWith("[secret_detected]") || error.message.startsWith("[secret_scan_limit]"))) {
      throw error;
    }
    throw new Error(
      `[secret_scan_failed] Blocked ${options.operation}: the local secret scanner failed, so the content was not allowed to continue.`,
    );
  }
}

export async function redactSecretText(
  text: string,
  options: { values?: string[]; force?: boolean } = {},
): Promise<{ text: string; redacted: boolean; rules: string[] }> {
  if (!text) return { text, redacted: false, rules: [] };
  const values = options.values ?? configuredSecretValues();
  const known = redactConfiguredSecrets(text, values);
  let out = known.text;
  let redacted = known.matched;
  const rules = new Set<string>();
  if (known.matched) rules.add("configured credential value");
  if (URL_CREDENTIAL_TEST.test(out)) {
    out = out.replace(new RegExp(URL_CREDENTIAL_RE.source, "gi"), "$1[REDACTED]@");
    redacted = true;
    rules.add("url-credentials");
  }
  if (Buffer.byteLength(out, "utf8") > MAX_SECRET_SCAN_BYTES) {
    // Outputs are capped below this limit in practice; if one is not, block it rather than
    // returning unscanned credential-like content.
    throw new Error("[secret_scan_limit] Output exceeds the secret-scan limit and was withheld.");
  }
  const scanned = await lintSecretText(out, "output.txt");
  if (scanned.findings.length > 0) {
    out = scanned.masked;
    redacted = true;
    for (const finding of scanned.findings) rules.add(finding.rule);
  }
  return { text: out, redacted, rules: [...rules] };
}

/** Redact an array of strings, batching Secretlint calls while preserving per-string mapping. */
export async function redactSecretTexts(
  texts: string[],
  options: { values?: string[]; force?: boolean } = {},
): Promise<{ texts: string[]; changed: boolean; rules: string[] }> {
  if (texts.length === 0) return { texts, changed: false, rules: [] };
  const values = options.values ?? configuredSecretValues();
  const rules = new Set<string>();
  let changed = false;
  const prepared = texts.map((text) => {
    if (!text) return "";
    const known = redactConfiguredSecrets(text, values);
    let out = known.text;
    if (known.matched) {
      changed = true;
      rules.add("configured credential value");
    }
    if (URL_CREDENTIAL_TEST.test(out)) {
      out = out.replace(new RegExp(URL_CREDENTIAL_RE.source, "gi"), "$1[REDACTED]@");
      changed = true;
      rules.add("url-credentials");
    }
    return out;
  });
  const output = prepared.slice();
  let batch: number[] = [];
  let batchChars = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    const combined = batch.map((index) => output[index]).join("\n");
    if (Buffer.byteLength(combined, "utf8") > 0) {
      if (Buffer.byteLength(combined, "utf8") > MAX_SECRET_SCAN_BYTES) {
        // Scan over-sized fields individually (rare; e.g. a large patch split by callers).
        for (const index of batch) {
          const one = await redactSecretText(output[index], { values, force: options.force });
          if (one.redacted) {
            output[index] = one.text;
            changed = true;
            for (const rule of one.rules) rules.add(rule);
          }
        }
      } else {
        const scanned = await lintSecretText(combined, "output.txt");
        if (scanned.findings.length > 0) {
          const starts: number[] = [];
          let offset = 0;
          for (const index of batch) {
            starts.push(offset);
            offset += output[index].length + 1;
          }
          const rangesByIndex = new Map<number, Array<{ start: number; end: number }>>();
          for (const finding of scanned.findings) {
            if (finding.end <= finding.start) continue;
            let lo = 0;
            let hi = starts.length - 1;
            while (lo < hi) {
              const mid = Math.ceil((lo + hi) / 2);
              if (starts[mid] <= finding.start) lo = mid;
              else hi = mid - 1;
            }
            const localStart = finding.start - starts[lo];
            const localEnd = Math.min(output[batch[lo]].length, finding.end - starts[lo]);
            if (localStart < 0 || localStart >= output[batch[lo]].length) continue;
            const list = rangesByIndex.get(batch[lo]) ?? [];
            list.push({ start: localStart, end: Math.max(localStart, localEnd) });
            rangesByIndex.set(batch[lo], list);
            rules.add(finding.rule);
          }
          for (const [index, ranges] of rangesByIndex) {
            let text = output[index];
            ranges.sort((a, b) => b.start - a.start);
            for (const range of ranges) {
              text = text.slice(0, range.start) + "[REDACTED]" + text.slice(range.end);
            }
            output[index] = text;
            changed = true;
          }
        }
      }
    }
    batch = [];
    batchChars = 0;
  };
  for (let i = 0; i < output.length; i += 1) {
    const len = output[i].length + 1;
    if (batch.length > 0 && batchChars + len > SCAN_BATCH_CHARS) await flush();
    batch.push(i);
    batchChars += len;
  }
  await flush();
  return { texts: output, changed, rules: [...rules] };
}

/** Recursively redact every string in a JSON-like value (response data, logs, diffs). */
export async function redactSecretsDeep<T>(
  value: T,
  options: { values?: string[]; force?: boolean } = {},
): Promise<T> {
  const strings: string[] = [];
  const collect = (item: unknown): void => {
    if (typeof item === "string") {
      strings.push(item);
      return;
    }
    if (Array.isArray(item)) {
      for (const child of item) collect(child);
      return;
    }
    if (item && typeof item === "object") {
      for (const child of Object.values(item as Record<string, unknown>)) collect(child);
    }
  };
  collect(value);
  if (strings.length === 0) return value;
  const redacted = await redactSecretTexts(strings, options);
  let index = 0;
  const replace = (item: unknown): unknown => {
    if (typeof item === "string") return redacted.texts[index++] ?? item;
    if (Array.isArray(item)) return item.map(replace);
    if (item && typeof item === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(item as Record<string, unknown>)) out[key] = replace(child);
      return out;
    }
    return item;
  };
  return replace(value) as T;
}
