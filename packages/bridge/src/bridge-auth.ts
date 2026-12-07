import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { resolveExecutable } from "./runtime/providers-probe.ts";

const DEFAULT_TOKEN_FILE = path.join(os.homedir(), ".kanshan-desk", "bridge-token");
const DEFAULT_RUNTIME_FILE = path.join(os.homedir(), ".kanshan-desk", "bridge-runtime.json");
export const BRIDGE_TOKEN_RE = /^[a-zA-Z0-9_-]{16,128}$/;

export const ALLOWED_BRIDGE_ORIGINS = new Set([
  "https://agentpet.4dgames.space",
  "https://kanshan-desk.quacleswoo.workers.dev",
  "http://localhost:5178",
  "http://127.0.0.1:5178",
]);

export function isValidBridgeToken(value: string | undefined | null): value is string {
  return typeof value === "string" && BRIDGE_TOKEN_RE.test(value.trim());
}

export function parseOriginFromUrl(raw: string | undefined): string | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function buildAllowedOrigins(extraUrlsOrOrigins: string[] = []): Set<string> {
  const allowed = new Set<string>(ALLOWED_BRIDGE_ORIGINS);
  for (const item of extraUrlsOrOrigins) {
    const origin = parseOriginFromUrl(item);
    if (origin) allowed.add(origin);
  }
  return allowed;
}

export function generateBridgeToken(): string {
  return crypto.randomBytes(18).toString("hex");
}

export function resolveTokenFilePath(tokenFile?: string): string {
  return tokenFile || process.env.KANSHAN_BRIDGE_TOKEN_FILE?.trim() || DEFAULT_TOKEN_FILE;
}

export function resolveRuntimeFilePath(runtimeFile?: string): string {
  return runtimeFile || process.env.KANSHAN_BRIDGE_RUNTIME_FILE?.trim() || DEFAULT_RUNTIME_FILE;
}

export function writeBridgeRuntimeInfo(
  port: number,
  options?: { pid?: number; runtimeFile?: string },
): void {
  const file = resolveRuntimeFilePath(options?.runtimeFile);
  const payload = {
    port,
    pid: options?.pid ?? process.pid,
    startedAt: Date.now(),
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  } catch {
    // Non-fatal if home dir is read-only
  }
}

export function removeBridgeRuntimeInfo(options?: { pid?: number; runtimeFile?: string }): void {
  const file = resolveRuntimeFilePath(options?.runtimeFile);
  const expectedPid = options?.pid ?? process.pid;
  try {
    if (!fs.existsSync(file)) return;
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { pid?: number };
    if (raw?.pid === expectedPid) {
      fs.unlinkSync(file);
    }
  } catch {
    // ignore cleanup errors
  }
}

export function persistBridgeToken(token: string, tokenFile?: string): void {
  if (!isValidBridgeToken(token)) {
    throw new Error("无效的本机配对口令格式（仅允许 16-128 位字母、数字、下划线或短横线）。");
  }
  const file = resolveTokenFilePath(tokenFile);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${token.trim()}\n`, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  } catch {
    // Non-fatal if home dir is read-only; token still lives in memory
  }
}

/**
 * Reads ALL configured pairing tokens (explicit `--token`, `KANSHAN_BRIDGE_TOKEN` env, AND on-disk token file)
 * WITHOUT creating or mutating disk. Ensures `--once` / `--dry-run` redacts both a rotated on-disk token
 * and any stale env token simultaneously (F2).
 */
export function readConfiguredBridgeTokens(options?: {
  explicitToken?: string;
  tokenFile?: string;
}): string[] {
  const tokens = new Set<string>();
  if (options?.explicitToken && isValidBridgeToken(options.explicitToken)) {
    tokens.add(options.explicitToken.trim());
  }
  const envToken = process.env.KANSHAN_BRIDGE_TOKEN?.trim();
  if (envToken && isValidBridgeToken(envToken)) {
    tokens.add(envToken);
  }
  const file = resolveTokenFilePath(options?.tokenFile);
  if (fs.existsSync(file)) {
    try {
      const existing = fs.readFileSync(file, "utf8").trim();
      if (isValidBridgeToken(existing)) {
        tokens.add(existing);
      }
    } catch {
      // ignore unreadable token file
    }
  }
  return Array.from(tokens);
}

export function readExistingBridgeToken(options?: {
  explicitToken?: string;
  tokenFile?: string;
}): string {
  return readConfiguredBridgeTokens(options)[0] ?? "";
}

/**
 * Replaces pairing tokens longest-first BEFORE any display truncation,
 * so a 36-128 char token embedded in a workspace name, branch, model, or tool label can never leak a prefix (F1/R2-1).
 * Pass `includeConfigured: true` ONLY at the authoritative outbound boundary where CLI/env/disk tokens are combined together.
 */
export function scrubPairingTokens(
  text: string,
  extraTokens?: string[],
  options?: { includeConfigured?: boolean },
): string {
  let out = String(text ?? "");
  if (!out) return out;
  const tokens = new Set<string>(options?.includeConfigured ? readConfiguredBridgeTokens() : []);
  for (const t of extraTokens ?? []) {
    const clean = t.trim();
    if (clean.length >= 8) tokens.add(clean);
  }
  if (tokens.size === 0) return out;
  const ordered = Array.from(tokens).sort((a, b) => b.length - a.length);
  for (const tok of ordered) {
    out = out.split(tok).join("[口令已脱敏]");
  }
  return out;
}

/**
 * Resolves the pairing token to use WITHOUT mutating disk yet,
 * so startup can bind the loopback port before committing the token file.
 */
export function resolveBridgeTokenCandidate(options?: {
  explicitToken?: string;
  rotate?: boolean;
  tokenFile?: string;
}): { token: string; shouldPersist: boolean } {
  const file = resolveTokenFilePath(options?.tokenFile);

  if (options?.explicitToken !== undefined && options.explicitToken !== "") {
    const clean = options.explicitToken.trim();
    if (!isValidBridgeToken(clean)) {
      throw new Error("传入的 --token 格式非法（仅允许 16-128 位字母、数字、下划线或短横线）。");
    }
    return { token: clean, shouldPersist: true };
  }

  const envToken = process.env.KANSHAN_BRIDGE_TOKEN?.trim();
  if (envToken && !options?.rotate) {
    if (!isValidBridgeToken(envToken)) {
      throw new Error("环境变量 KANSHAN_BRIDGE_TOKEN 格式非法（仅允许 16-128 位字母、数字、下划线或短横线）。");
    }
    return { token: envToken, shouldPersist: true };
  }

  if (!options?.rotate && fs.existsSync(file)) {
    try {
      const existing = fs.readFileSync(file, "utf8").trim();
      if (isValidBridgeToken(existing)) {
        return { token: existing, shouldPersist: false };
      }
    } catch {
      // fall through to regenerate
    }
  }

  return { token: generateBridgeToken(), shouldPersist: true };
}

export function loadOrCreateBridgeToken(options?: {
  explicitToken?: string;
  rotate?: boolean;
  tokenFile?: string;
}): string {
  const { token, shouldPersist } = resolveBridgeTokenCandidate(options);
  if (shouldPersist) {
    persistBridgeToken(token, options?.tokenFile);
  }
  return token;
}

export function timingSafeTokenEqual(provided: string | undefined | null, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided.trim(), "utf8");
  const b = Buffer.from(expected.trim(), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Strictly extracts the pairing credential from the X-Bridge-Token HTTP header only.
 * Query-string tokens are never accepted on control or SSE endpoints.
 */
export function extractBridgeToken(req: http.IncomingMessage): string {
  const header = req.headers["x-bridge-token"];
  if (typeof header === "string" && header.trim()) return header.trim();
  if (Array.isArray(header) && header[0]?.trim()) return header[0].trim();
  return "";
}

export function isAuthorizedBridgeRequest(
  req: http.IncomingMessage,
  expectedToken: string,
  allowedOrigins: Set<string> = ALLOWED_BRIDGE_ORIGINS,
): boolean {
  if (!expectedToken) return false;
  const origin = String(req.headers.origin || "");
  if (!origin || !allowedOrigins.has(origin)) return false;
  const provided = extractBridgeToken(req);
  return timingSafeTokenEqual(provided, expectedToken);
}

/**
 * Capability-based platform browser opener. Only permits http(s) URLs and verifies launcher presence.
 */
export function resolveBrowserOpenCommand(
  platform: NodeJS.Platform,
  urlStr: string,
  executableFinder: (bin: string) => string | undefined = resolveExecutable,
): { cmd: string; args: string[] } | null {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  const safeUrl = parsed.toString();
  if (platform === "darwin") {
    const bin = executableFinder("open");
    return bin ? { cmd: bin, args: [safeUrl] } : null;
  }
  if (platform === "linux") {
    const bin = executableFinder("xdg-open");
    return bin ? { cmd: bin, args: [safeUrl] } : null;
  }
  if (platform === "win32") {
    // Use rundll32 FileProtocolHandler instead of `cmd /c start` so `&` in pairing URLs is never shell-interpreted
    const bin = executableFinder("rundll32.exe") || executableFinder("rundll32");
    return bin ? { cmd: bin, args: ["url.dll,FileProtocolHandler", safeUrl] } : null;
  }
  return null;
}
