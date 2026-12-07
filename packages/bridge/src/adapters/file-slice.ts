import fs from "node:fs";

export interface BoundedReadResult {
  headLines: string[];
  tailLines: string[];
  /** Leading raw UTF-8 slice for metadata fallback when the first JSONL record exceeds the byte cap. */
  rawHeadSlice: string;
}

const MAX_STEP_UP_BYTES = 512 * 1024;

function readSlice(fd: number, offset: number, length: number): { text: string; bytesRead: number } {
  if (length <= 0) return { text: "", bytesRead: 0 };
  const buf = Buffer.allocUnsafe(length);
  const bytesRead = fs.readSync(fd, buf, 0, length, offset);
  return { text: buf.subarray(0, bytesRead).toString("utf8"), bytesRead };
}

function extractTopLevelFieldFromObject(rawObj: string, fieldName: string): string | undefined {
  const start = rawObj.indexOf("{");
  if (start < 0) return undefined;

  let i = start;
  const len = rawObj.length;
  let depth = 0;

  const readJsonString = (): { value: string; end: number } | null => {
    if (i >= len || rawObj[i] !== '"') return null;
    let j = i + 1;
    let escaped = false;
    while (j < len) {
      const ch = rawObj[j];
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        const rawLiteral = rawObj.slice(i, j + 1);
        try {
          const decoded = JSON.parse(rawLiteral) as unknown;
          if (typeof decoded === "string") {
            return { value: decoded, end: j + 1 };
          }
        } catch {
          return null;
        }
        return null;
      }
      j += 1;
    }
    return null;
  };

  while (i < len) {
    const ch = rawObj[i];
    if (ch === "{") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      i += 1;
      if (depth <= 0) break;
      continue;
    }
    if (ch === "[") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === "]") {
      depth -= 1;
      i += 1;
      continue;
    }
    if (ch === '"') {
      const str = readJsonString();
      if (!str) break;
      i = str.end;
      if (depth === 1) {
        let k = i;
        while (k < len && /\s/.test(rawObj[k])) k += 1;
        if (k < len && rawObj[k] === ":") {
          k += 1;
          while (k < len && /\s/.test(rawObj[k])) k += 1;
          if (str.value === fieldName) {
            i = k;
            const val = readJsonString();
            if (val && val.value.trim()) return val.value;
            return undefined;
          }
          i = k;
          continue;
        }
      }
      continue;
    }
    i += 1;
  }
  return undefined;
}

/**
 * Extracts a STRICTLY top-level (depth === 1) JSON string field (e.g. "cwd" or "sessionId") across
 * all leading JSONL records in a potentially truncated slice, so small preceding metadata lines
 * never block recovery from a subsequent oversized record and nested message payloads never shadow top-level keys (F7/R2-2).
 */
export function extractJsonStringField(rawSlice: string, fieldName: string): string | undefined {
  if (!rawSlice) return undefined;
  for (const line of rawSlice.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    const found = extractTopLevelFieldFromObject(trimmed, fieldName);
    if (found) return found;
  }
  return undefined;
}

/**
 * Reads only the leading header slice and trailing byte window of a JSONL transcript file
 * so periodic polling never reads/splits multi-megabyte historical logs on the event loop (F12).
 * Automatically steps up within a 512 KiB bound when a single large record exceeds the initial window (R2-4).
 */
export function readBoundedHeadAndTailLines(
  filePath: string,
  options?: { maxHeadLines?: number; maxTailLines?: number; headBytes?: number; tailBytes?: number },
): BoundedReadResult {
  const maxHeadLines = options?.maxHeadLines ?? 5;
  const maxTailLines = options?.maxTailLines ?? 50;
  const initialHeadBytes = options?.headBytes ?? 64 * 1024;
  const initialTailBytes = options?.tailBytes ?? 128 * 1024;

  let fd: number | null = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) {
      return { headLines: [], tailLines: [], rawHeadSlice: "" };
    }
    fd = fs.openSync(filePath, "r");

    // Small file: single bounded read covers both head and tail completely
    if (stat.size <= Math.max(initialHeadBytes + initialTailBytes, 192 * 1024)) {
      const { text } = readSlice(fd, 0, stat.size);
      const lines = text.split(/\r?\n/).filter(Boolean);
      return {
        headLines: maxHeadLines > 0 ? lines.slice(0, maxHeadLines) : [],
        tailLines: maxTailLines > 0 ? lines.slice(-maxTailLines) : [],
        rawHeadSlice: text,
      };
    }

    const extractHead = (bytes: number): { lines: string[]; raw: string } => {
      if (maxHeadLines <= 0 || bytes <= 0) return { lines: [], raw: "" };
      const cap = Math.min(bytes, stat.size);
      const { text, bytesRead } = readSlice(fd!, 0, cap);
      const raw = text.split(/\r?\n/);
      // Only drop trailing line when the slice truncated mid-file without ending on newline
      if (bytesRead < stat.size && !text.endsWith("\n")) {
        raw.pop();
      }
      // Return the full bounded head slice (up to MAX_STEP_UP_BYTES) so metadata fallback finds `cwd` past 64 KiB (F10)
      return { lines: raw.filter(Boolean).slice(0, maxHeadLines), raw: text };
    };

    const extractTail = (bytes: number): string[] => {
      if (maxTailLines <= 0 || bytes <= 0) return [];
      const tailStart = Math.max(0, stat.size - bytes);
      const { text } = readSlice(fd!, tailStart, stat.size - tailStart);
      const raw = text.split(/\r?\n/);
      // Only drop leading partial line when we started mid-file
      if (tailStart > 0) {
        raw.shift();
      }
      return raw.filter(Boolean).slice(-maxTailLines);
    };

    let head = extractHead(initialHeadBytes);
    if (
      maxHeadLines > 0 &&
      head.lines.length < maxHeadLines &&
      stat.size > initialHeadBytes &&
      initialHeadBytes < MAX_STEP_UP_BYTES
    ) {
      head = extractHead(MAX_STEP_UP_BYTES);
    }

    let tailLines = extractTail(initialTailBytes);
    if (
      maxTailLines > 0 &&
      tailLines.length < maxTailLines &&
      stat.size > initialTailBytes &&
      initialTailBytes < MAX_STEP_UP_BYTES
    ) {
      tailLines = extractTail(MAX_STEP_UP_BYTES);
    }

    return { headLines: head.lines, tailLines, rawHeadSlice: head.raw };
  } catch {
    return { headLines: [], tailLines: [], rawHeadSlice: "" };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}
