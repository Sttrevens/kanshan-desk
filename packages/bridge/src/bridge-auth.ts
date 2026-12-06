import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";

const DEFAULT_TOKEN_FILE = path.join(os.homedir(), ".kanshan-desk", "bridge-token");

export const ALLOWED_BRIDGE_ORIGINS = new Set([
  "https://agentpet.4dgames.space",
  "https://kanshan-desk.quacleswoo.workers.dev",
  "http://localhost:5178",
  "http://127.0.0.1:5178",
]);

export function generateBridgeToken(): string {
  return crypto.randomBytes(18).toString("hex");
}

export function loadOrCreateBridgeToken(options?: {
  explicitToken?: string;
  rotate?: boolean;
  tokenFile?: string;
}): string {
  if (options?.explicitToken && options.explicitToken.trim().length >= 8) {
    return options.explicitToken.trim();
  }
  const envToken = process.env.KANSHAN_BRIDGE_TOKEN?.trim();
  if (envToken && envToken.length >= 8 && !options?.rotate) {
    return envToken;
  }

  const file = options?.tokenFile || DEFAULT_TOKEN_FILE;
  if (!options?.rotate && fs.existsSync(file)) {
    try {
      const existing = fs.readFileSync(file, "utf8").trim();
      if (existing.length >= 16) return existing;
    } catch {
      // fall through to regenerate
    }
  }

  const next = generateBridgeToken();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${next}\n`, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  } catch {
    // Non-fatal if home dir is read-only; token still lives in memory
  }
  return next;
}

export function timingSafeTokenEqual(provided: string | undefined | null, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided.trim(), "utf8");
  const b = Buffer.from(expected.trim(), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function extractBridgeToken(req: http.IncomingMessage, url: URL): string {
  const header = req.headers["x-bridge-token"];
  if (typeof header === "string" && header.trim()) return header.trim();
  if (Array.isArray(header) && header[0]?.trim()) return header[0].trim();
  const query = url.searchParams.get("token");
  if (query && query.trim()) return query.trim();
  return "";
}

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  return ALLOWED_BRIDGE_ORIGINS.has(origin);
}

export function isAuthorizedBridgeRequest(
  req: http.IncomingMessage,
  url: URL,
  expectedToken: string,
): boolean {
  const origin = String(req.headers.origin || "");
  if (origin && !ALLOWED_BRIDGE_ORIGINS.has(origin)) return false;
  const provided = extractBridgeToken(req, url);
  return timingSafeTokenEqual(provided, expectedToken);
}
