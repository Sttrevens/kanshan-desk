const UUID_PATTERN =
  /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._\-]{8,}/gi, "Bearer [已脱敏]"],
  [/\b(sk|gho|ghp|ghu|xoxb|xoxp)[-_][A-Za-z0-9_\-]{10,}\b/g, "[密钥已脱敏]"],
  [/\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b/g, "[邮箱已脱敏]"],
  // Encoded home paths from agent session dirs, e.g. "-Users-alice-src-foo"
  // or "--Users-alice-src-foo--" (Claude Code / Pi style). Must run before
  // the plain-path rules so the username never survives.
  [/(?<![\w-])-{1,2}(?:Users|home)-[^\s"'`]+/g, "[本地路径已脱敏]"],
  [/\/Users\/[^/\s"'`]+/g, "~"],
  [/\/home\/[^/\s"'`]+/g, "~"],
  [/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, "~"],
  [/\bUsers[\\/][^\\/\s"'`]+/g, "~"],
  [UUID_PATTERN, "[标识已脱敏]"],
];

/** True for UUIDs and long opaque hex ids that should never become a display title. */
export function isOpaqueId(value: string): boolean {
  const v = String(value ?? "").trim();
  if (!v) return false;
  return (
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(v) ||
    /^[0-9a-fA-F]{16,}$/.test(v)
  );
}

/** Collapse whitespace and clamp length without mutating interior substrings (used pre-boundary so full pairing tokens stay matchable). */
export function clampRawText(input: string, maxLength = 1024): string {
  const out = String(input ?? "").replace(/\s+/g, " ").trim();
  if (out.length > maxLength) {
    return `${out.slice(0, maxLength - 1)}…`;
  }
  return out;
}

export function redactText(input: string, maxLength = 140): string {
  let out = String(input ?? "").replace(/\s+/g, " ").trim();
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  if (out.length > maxLength) {
    out = `${out.slice(0, maxLength - 1)}…`;
  }
  return out;
}

/**
 * Keep the readable tail of a dash-encoded path remainder within `max` chars,
 * preserving whole dash-separated segments so names like "kanshan-desk" survive.
 */
function tailSegments(value: string, max: number): string {
  if (value.length <= max) return value;
  const tokens = value.split("-");
  let out = "";
  for (let i = tokens.length - 1; i >= 0; i--) {
    const next = out ? `${tokens[i]}-${out}` : tokens[i];
    if (next.length > max) break;
    out = next;
  }
  return out || value.slice(-max);
}

export function sanitizeProjectName(
  cwdOrName: string,
  maxLength = 36,
  options?: { deferPatternRedaction?: boolean },
): string {
  const cleaned = String(cwdOrName ?? "").trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "本地项目";
  const finalize = (val: string) =>
    options?.deferPatternRedaction ? clampRawText(val, maxLength) : redactText(val, maxLength);

  // Encoded home dirs: "-Users-<name>-rest" / "--Users-<name>-rest--".
  // Strip the OS username segment entirely; keep only the project remainder.
  const encoded = cleaned.match(/^-{1,2}(?:Users|home)-(.*)$/);
  if (encoded) {
    const afterUser = encoded[1].match(/^[^-]+-(.*)$/);
    const rest = afterUser ? afterUser[1].replace(/-+$/, "") : "";
    if (!rest) return "本地项目";
    return finalize(tailSegments(rest, maxLength));
  }

  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  const base = parts[parts.length - 1] || cleaned;
  // The path points at a home container or a user home itself: no project name exists.
  if (base === "Users" || base === "home") return "本地项目";
  if (parts.length >= 2 && (parts[parts.length - 2] === "Users" || parts[parts.length - 2] === "home")) {
    return "本地项目";
  }
  return finalize(base);
}
