import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type {
  AgentSource,
  ManagedPermissionMode,
  ManagedProviderId,
  SessionLocalHints,
} from "../../shared/src/index.ts";
import {
  buildAllowedOrigins,
  extractBridgeToken,
  generateBridgeToken,
  isAuthorizedBridgeRequest,
  resolveBrowserOpenCommand,
  timingSafeTokenEqual,
} from "./bridge-auth.ts";
import {
  getHooksStatus,
  installHooks,
  uninstallHooks,
  type HookToolId,
  type HookToolStatus,
} from "./hook-installer.ts";
import type { HookPresenceStore } from "./hook-presence.ts";
import type { ManagedRuntimeManager } from "./runtime/manager.ts";
import {
  getProviderDescriptor,
  isProviderAvailable,
  probeManagedProviders,
  probeManagedProvidersAsync,
} from "./runtime/providers-probe.ts";
import type { AdoptSessionSpec, ManagedSessionSnapshot } from "./runtime/types.ts";

export interface LocalSessionTarget {
  sessionId: string;
  source: AgentSource;
  cwd?: string;
  sessionUrl?: string;
  sessionUrlLabel?: string;
  resumeCmd?: string;
  appName?: string;
  appLabel?: string;
  openUrl?: string;
  adoptSpec?: AdoptSessionSpec;
}

export interface LocalActionServerOptions {
  authToken?: string;
  manager?: ManagedRuntimeManager;
  hookPresence?: HookPresenceStore;
  /** Overrides the home directory used by /hooks/status|install|uninstall (tests use a temp dir for full isolation). */
  hooksHomeDir?: string;
  onTriggerSync?: () => void;
  extraAllowedOrigins?: string[];
  onListening?: () => void;
  onListenError?: (err: NodeJS.ErrnoException) => void;
}

const HOOK_TOOL_IDS: readonly HookToolId[] = ["claude-code", "codex", "pi-durable"];

export interface LocalHookToolStatus extends HookToolStatus {
  /** Home-relative path (for example ~/.claude/settings.json) so the browser never shows an OS username. */
  displayPath: string;
}

function toDisplayPath(target: string, homeDir: string): string {
  const rel = path.relative(homeDir, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return target;
  return `~/${rel.split(path.sep).join("/")}`;
}

function listHookStatus(hooksHomeDir?: string): LocalHookToolStatus[] {
  const homeDir = hooksHomeDir || os.homedir();
  return getHooksStatus({ homeDir: hooksHomeDir }).map((s) => ({
    ...s,
    displayPath: toDisplayPath(s.configPath, homeDir),
  }));
}

function parseHookToolsFilter(raw: unknown): { ok: true; tools?: HookToolId[] } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, tools: undefined };
  if (!Array.isArray(raw)) return { ok: false };
  const tools: HookToolId[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !HOOK_TOOL_IDS.includes(item as HookToolId)) {
      return { ok: false };
    }
    tools.push(item as HookToolId);
  }
  return { ok: true, tools: tools.length > 0 ? tools : undefined };
}

let targetRegistry = new Map<string, LocalSessionTarget>();
let stagingTargetRegistry: Map<string, LocalSessionTarget> | null = null;

let cachedSchemes: Set<string> | null = null;
let cachedApps: Set<string> | null = null;

function isDesktopOpenSupported(): boolean {
  return process.platform === "darwin";
}

function isExistingDirectory(dir: string | undefined): dir is string {
  if (!dir) return false;
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function scanMacApplications(): { schemes: Set<string>; apps: Set<string> } {
  if (cachedSchemes && cachedApps) {
    return { schemes: cachedSchemes, apps: cachedApps };
  }
  const schemes = new Set<string>();
  const apps = new Set<string>();
  const roots = ["/Applications", path.join(os.homedir(), "Applications")];

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    let entries: string[];
    try {
      entries = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.endsWith(".app")) continue;
      apps.add(ent.slice(0, -4));
      const plist = path.join(root, ent, "Contents", "Info.plist");
      try {
        if (!fs.existsSync(plist)) continue;
        const txt = fs.readFileSync(plist, "utf8");
        const matches = txt.matchAll(/<key>CFBundleURLSchemes<\/key>\s*<array>([\s\S]*?)<\/array>/g);
        for (const m of matches) {
          for (const sMatch of m[1].matchAll(/<string>([^<]+)<\/string>/g)) {
            const scheme = sMatch[1].trim().toLowerCase();
            if (scheme) schemes.add(scheme);
          }
        }
      } catch {
        // Ignore binary/unreadable plists
      }
    }
  }

  cachedSchemes = schemes;
  cachedApps = apps;
  return { schemes, apps };
}

export function isMacAppInstalled(appName: string | undefined): boolean {
  if (!appName) return false;
  if (!isDesktopOpenSupported()) return false;
  if (appName === "Terminal" || appName === "Finder") return true;
  const { apps } = scanMacApplications();
  return apps.has(appName);
}

export function isUrlSchemeSupported(
  urlStr: string | undefined,
  platform: NodeJS.Platform = process.platform,
  executableFinder?: (bin: string) => string | undefined,
): boolean {
  if (!urlStr) return false;
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return false;
  }
  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  // Cross-platform capability check for http(s) links (macOS open, Linux xdg-open, Windows rundll32)
  if (scheme === "http" || scheme === "https") {
    return Boolean(resolveBrowserOpenCommand(platform, parsed.toString(), executableFinder));
  }
  if (platform !== "darwin") return false;
  const { schemes } = scanMacApplications();
  return schemes.has(scheme);
}

export function detectInstalledEditor(): { appName: string; label: string } | null {
  if (!isDesktopOpenSupported()) return null;
  if (isMacAppInstalled("Cursor")) return { appName: "Cursor", label: "Cursor" };
  if (isMacAppInstalled("Visual Studio Code")) return { appName: "Visual Studio Code", label: "VS Code" };
  return null;
}

export function registerLocalTarget(target: LocalSessionTarget): SessionLocalHints {
  (stagingTargetRegistry ?? targetRegistry).set(target.sessionId, target);
  const canOpenSessionUrl = isUrlSchemeSupported(target.sessionUrl);
  const canFocusApp = Boolean(
    (target.openUrl && isUrlSchemeSupported(target.openUrl)) || isMacAppInstalled(target.appName),
  );
  const canOpenFolder = isDesktopOpenSupported() && isExistingDirectory(target.cwd);
  const editor = canOpenFolder ? detectInstalledEditor() : null;
  const adoptDesc = target.adoptSpec ? getProviderDescriptor(target.adoptSpec.provider) : undefined;
  const canAdopt = Boolean(
    target.adoptSpec && adoptDesc?.available && adoptDesc.supportsResume,
  );
  return {
    canOpenSessionUrl,
    sessionUrlLabel: canOpenSessionUrl ? target.sessionUrlLabel || target.appLabel || "客户端" : undefined,
    canFocusApp,
    canOpenFolder,
    canResumeTerminal: isDesktopOpenSupported() && Boolean(target.resumeCmd),
    canAdopt,
    managedProvider: canAdopt ? target.adoptSpec?.provider : undefined,
    appLabel: target.appLabel || target.appName,
    editorLabel: editor?.label,
  };
}

/**
 * Stages local targets into an off-line map during async discovery so `/health`, `/action`, and `/managed/adopt`
 * keep serving the complete previous registry until discovery finishes and swaps atomically (F6).
 */
export function beginLocalTargetCollection(): void {
  stagingTargetRegistry = new Map<string, LocalSessionTarget>();
}

export function commitLocalTargetCollection(): void {
  if (stagingTargetRegistry) {
    targetRegistry = stagingTargetRegistry;
    stagingTargetRegistry = null;
  }
}

export function abortLocalTargetCollection(): void {
  stagingTargetRegistry = null;
}

/**
 * Rekeys a staged (or active) local target when outbound sessionId sanitization rewrites a passive ID,
 * keeping `/health` target maps aligned with synced public sessionIds without ever overwriting another
 * session's existing target on collision (F10/R2-2).
 */
export function rekeyLocalTarget(fromSessionId: string, toSessionId: string): string {
  if (!fromSessionId || !toSessionId || fromSessionId === toSessionId) return toSessionId;
  const registry = stagingTargetRegistry ?? targetRegistry;
  const existing = registry.get(fromSessionId);
  if (!existing) return toSessionId;
  let finalId = toSessionId;
  if (registry.has(finalId)) {
    const nsMatch = finalId.match(
      /^(managed:(?:codex|claude-code|pi-durable|pi|antigravity):|(?:codex|cc|claude|pi-job|pi|kstation|agy|antigravity):|custom-)/,
    );
    const nsPrefix = nsMatch ? nsMatch[0] : "";
    const disambig = crypto
      .createHash("sha256")
      .update(`${fromSessionId}\0${existing.cwd ?? ""}\0${finalId}`)
      .digest("hex")
      .slice(0, 16);
    finalId = `${nsPrefix}${disambig}`;
  }
  registry.delete(fromSessionId);
  registry.set(finalId, { ...existing, sessionId: finalId });
  return finalId;
}

export function clearLocalTargets(): void {
  targetRegistry.clear();
  stagingTargetRegistry = null;
}

export function getLocalTarget(sessionId: string): LocalSessionTarget | undefined {
  return targetRegistry.get(sessionId);
}

export function listRegisteredTargetCwds(): string[] {
  const dirs: string[] = [];
  for (const t of targetRegistry.values()) {
    if (t.cwd && fs.existsSync(t.cwd)) dirs.push(t.cwd);
  }
  return dirs;
}

function runCommand(cmd: string, args: string[]): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 6000 }, (err) => {
      if (err) resolve({ ok: false, error: err.message });
      else resolve({ ok: true });
    });
  });
}

function escapeAppleScriptString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function escapeSingleQuotedShell(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Decodes request JSON body using intact UTF-8 Buffer concatenation (F16) and catches
 * client-disconnect / aborted stream errors so they never escape as unhandled rejections (F11).
 */
export async function readJsonBody<T>(req: http.IncomingMessage, maxBytes = 64 * 1024): Promise<T | null> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let exceeded = false;
  // Drain bounded excess bytes instead of breaking early (which destroys the socket and causes ECONNRESET before HTTP 400/413 can be read) (F10)
  const hardDrainLimit = Math.max(maxBytes * 16, 1024 * 1024);
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        exceeded = true;
        chunks.length = 0;
        if (totalBytes > hardDrainLimit) {
          return null;
        }
        continue;
      }
      if (!exceeded) {
        chunks.push(buf);
      }
    }
  } catch {
    return null;
  }
  if (exceeded) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
  } catch {
    return null;
  }
}

export type LocalActionKind =
  | "open_session_url"
  | "focus_app"
  | "open_folder"
  | "open_editor"
  | "resume_terminal";

export async function executeLocalAction(
  sessionId: string,
  action: LocalActionKind,
  manager?: ManagedRuntimeManager,
): Promise<{ ok: boolean; message: string; resumeCmd?: string }> {
  const managedSnap = manager?.getSnapshot(sessionId);
  const target: LocalSessionTarget | undefined =
    targetRegistry.get(sessionId) ??
    (managedSnap
      ? {
          sessionId: managedSnap.sessionId,
          source: managedSnap.provider,
          cwd: managedSnap.cwd,
        }
      : undefined);

  if (!target) {
    return { ok: false, message: "本机桥接未找到该会话，请等待同步刷新。" };
  }

  if (action === "open_session_url") {
    if (!target.sessionUrl || !isUrlSchemeSupported(target.sessionUrl)) {
      return { ok: false, message: "本机未注册该会话的直达协议或浏览器打开命令。" };
    }
    const browserCmd = resolveBrowserOpenCommand(process.platform, target.sessionUrl);
    if (browserCmd) {
      const r = await runCommand(browserCmd.cmd, browserCmd.args);
      return r.ok
        ? { ok: true, message: `已在 ${target.sessionUrlLabel || "浏览器"} 中打开该会话。` }
        : { ok: false, message: `打开会话链接失败：${r.error}` };
    }
    const r = await runCommand("open", [target.sessionUrl]);
    return r.ok
      ? { ok: true, message: `已在 ${target.sessionUrlLabel || "客户端"} 中打开该会话。` }
      : { ok: false, message: `打开会话深链失败：${r.error}` };
  }

  if (action === "focus_app") {
    if (target.openUrl && isUrlSchemeSupported(target.openUrl)) {
      const browserCmd = resolveBrowserOpenCommand(process.platform, target.openUrl);
      const r = browserCmd
        ? await runCommand(browserCmd.cmd, browserCmd.args)
        : await runCommand("open", [target.openUrl]);
      return r.ok
        ? { ok: true, message: `已打开 ${target.appLabel || target.openUrl}` }
        : { ok: false, message: `打开页面失败：${r.error}` };
    }
    if (!isDesktopOpenSupported()) {
      return {
        ok: false,
        message: "当前系统暂不支持唤起原生桌面窗口，请使用浏览器链接或恢复命令。",
        resumeCmd: target.resumeCmd,
      };
    }
    if (!target.appName || !isMacAppInstalled(target.appName)) {
      return { ok: false, message: `本机未检测到 ${target.appName || "对应桌面端"}。` };
    }
    const r = await runCommand("open", ["-a", target.appName]);
    return r.ok
      ? { ok: true, message: `已唤起 ${target.appLabel || target.appName}` }
      : { ok: false, message: `唤起 ${target.appName} 失败。` };
  }

  if (!isDesktopOpenSupported()) {
    return {
      ok: false,
      message: "当前系统暂仅支持复制恢复命令，macOS 支持直接跳转。",
      resumeCmd: target.resumeCmd,
    };
  }

  if (action === "open_folder") {
    if (!target.cwd || !fs.existsSync(target.cwd)) {
      return { ok: false, message: "该会话没有可用的本机项目目录。" };
    }
    const r = await runCommand("open", [target.cwd]);
    return r.ok
      ? { ok: true, message: "已在 Finder 中打开该项目目录。" }
      : { ok: false, message: `打开目录失败：${r.error}` };
  }

  if (action === "open_editor") {
    if (!target.cwd || !fs.existsSync(target.cwd)) {
      return { ok: false, message: "该会话没有可用的本机项目目录。" };
    }
    const editor = detectInstalledEditor();
    if (!editor) {
      return { ok: false, message: "本机未检测到 Cursor 或 VS Code。" };
    }
    const r = await runCommand("open", ["-a", editor.appName, target.cwd]);
    return r.ok
      ? { ok: true, message: `已在 ${editor.label} 中打开项目目录。` }
      : { ok: false, message: `打开 ${editor.label} 失败：${r.error}` };
  }

  if (action === "resume_terminal") {
    if (!target.resumeCmd) {
      return { ok: false, message: "该会话没有终端恢复命令。" };
    }
    if (!/^[a-zA-Z0-9 _.:/=-]+$/.test(target.resumeCmd)) {
      return { ok: false, message: "恢复命令包含非法字符，已阻止执行。" };
    }
    const shellLine =
      target.cwd && fs.existsSync(target.cwd)
        ? `cd ${escapeSingleQuotedShell(target.cwd)} && ${target.resumeCmd}`
        : target.resumeCmd;
    const script = `tell application "Terminal"\nactivate\ndo script "${escapeAppleScriptString(shellLine)}"\nend tell`;
    const r = await runCommand("osascript", ["-e", script]);
    return r.ok
      ? { ok: true, message: "已在 Terminal 中继续该会话。", resumeCmd: target.resumeCmd }
      : { ok: false, message: "未能唤起 Terminal，可先复制恢复命令手动运行。", resumeCmd: target.resumeCmd };
  }

  return { ok: false, message: "不支持的操作类型。" };
}

function isValidProvider(v: unknown): v is ManagedProviderId {
  return typeof v === "string" && Boolean(getProviderDescriptor(v as ManagedProviderId));
}

function isValidPermissionMode(v: unknown): v is ManagedPermissionMode {
  return v === "ask" || v === "workspace-write" || v === "host-write" || v === "read-only";
}

/**
 * Backpressure-aware SSE writer that pauses streaming whenever `res.write()` returns `false`
 * and coalesces all updates occurring while paused into a single fresh `snapshot` emitted on `drain` (F2).
 */
export interface SseWritableResponse {
  writableEnded?: boolean;
  destroyed?: boolean;
  write(chunk: string): boolean;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export function createSseClientWriter(
  res: SseWritableResponse,
  getSnapshotPayload: () => Record<string, unknown>,
): {
  sendEvent: (event: string, data: unknown) => void;
  sendHeartbeat: () => void;
  close: () => void;
} {
  let closed = false;
  let paused = false;
  let dirtyWhilePaused = false;
  // Track bounded session removals observed while backpressured so the recovery snapshot tells the browser
  // not to reinsert a session that started and closed during the pause (R2-4)
  const removedWhilePaused = new Set<string>();
  const MAX_TRACKED_REMOVALS = 64;

  const isWritable = () => !closed && !res.writableEnded && !res.destroyed;

  const writeRaw = (frame: string): boolean => {
    if (!isWritable()) return false;
    try {
      const ok = res.write(frame);
      if (!ok) {
        paused = true;
        res.once("drain", onDrain);
      }
      return ok;
    } catch {
      closed = true;
      return false;
    }
  };

  const onDrain = () => {
    if (!isWritable()) return;
    paused = false;
    if (dirtyWhilePaused) {
      dirtyWhilePaused = false;
      const basePayload = getSnapshotPayload();
      const removedIds = Array.from(removedWhilePaused);
      removedWhilePaused.clear();
      const recoveryPayload =
        removedIds.length > 0 ? { ...basePayload, removedSessionIds: removedIds } : basePayload;
      writeRaw(`event: snapshot\ndata: ${JSON.stringify(recoveryPayload)}\n\n`);
    }
  };

  return {
    sendEvent: (event: string, data: unknown) => {
      if (!isWritable()) return;
      if (paused) {
        // Coalesce all intermediate snapshots/updates into a single fresh snapshot upon drain (O(1) memory, F2/R2-4)
        dirtyWhilePaused = true;
        if (event === "session_removed" && data && typeof data === "object") {
          const sid = (data as { sessionId?: unknown }).sessionId;
          if (typeof sid === "string" && sid) {
            if (removedWhilePaused.size >= MAX_TRACKED_REMOVALS) {
              const oldest = removedWhilePaused.values().next().value;
              if (oldest) removedWhilePaused.delete(oldest);
            }
            removedWhilePaused.add(sid);
          }
        } else if (event === "session_updated" && data && typeof data === "object") {
          const sid = (data as { sessionId?: unknown }).sessionId;
          if (typeof sid === "string" && sid) removedWhilePaused.delete(sid);
        }
        return;
      }
      writeRaw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    sendHeartbeat: () => {
      if (!isWritable() || paused) return;
      writeRaw(": ping\n\n");
    },
    close: () => {
      closed = true;
      dirtyWhilePaused = false;
      removedWhilePaused.clear();
      if (typeof res.off === "function") res.off("drain", onDrain);
      else if (typeof res.removeListener === "function") res.removeListener("drain", onDrain);
    },
  };
}

export function startLocalActionServer(
  port = 47891,
  options?: LocalActionServerOptions,
): http.Server | null {
  // Always require a non-empty pairing token on private control routes (never allow unauthenticated execution)
  const authToken = options?.authToken?.trim() || generateBridgeToken();
  const manager = options?.manager;
  const hookPresence = options?.hookPresence;
  const allowedOrigins = buildAllowedOrigins(options?.extraAllowedOrigins);
  const fallbackOrigin = Array.from(allowedOrigins)[0] || "https://agentpet.4dgames.space";

  const checkAuth = (req: http.IncomingMessage): boolean => {
    return isAuthorizedBridgeRequest(req, authToken, allowedOrigins);
  };

  const server = http.createServer(async (req, res) => {
    const origin = String(req.headers.origin || "");
    const allowOrigin = allowedOrigins.has(origin) ? origin : fallbackOrigin;
    const headers: Record<string, string> = {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": allowOrigin,
      "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Bridge-Token",
      "Access-Control-Allow-Private-Network": "true",
      Vary: "Origin",
    };

    try {

    if (req.method === "OPTIONS") {
      if (!origin || !allowedOrigins.has(origin)) {
        res.writeHead(403, headers);
        res.end();
        return;
      }
      res.writeHead(204, headers);
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);

    // Local non-browser lifecycle hook ingestion (`POST /hooks/event`) authenticates via `X-Bridge-Token`
    // on 127.0.0.1; if a browser `Origin` header is present it must still be in `allowedOrigins`.
    if (req.method === "POST" && url.pathname === "/hooks/event") {
      if (origin && !allowedOrigins.has(origin)) {
        res.writeHead(403, headers);
        res.end(JSON.stringify({ ok: false, message: "Origin not allowed" }));
        return;
      }
      if (!timingSafeTokenEqual(extractBridgeToken(req), authToken)) {
        res.writeHead(401, headers);
        res.end(JSON.stringify({ ok: false, message: "Unauthorized hook event" }));
        return;
      }
      if (!hookPresence) {
        res.writeHead(503, headers);
        res.end(JSON.stringify({ ok: false, message: "Hook presence store not enabled" }));
        return;
      }
      const body = await readJsonBody<Record<string, unknown>>(req);
      if (!body) {
        res.writeHead(400, headers);
        res.end(JSON.stringify({ ok: false, message: "Invalid JSON body" }));
        return;
      }
      const recorded = hookPresence.recordEvent(body);
      if (!recorded.ok) {
        res.writeHead(400, headers);
        res.end(JSON.stringify({ ok: false, message: "Invalid hook payload" }));
        return;
      }
      options?.onTriggerSync?.();
      res.writeHead(200, headers);
      res.end(
        JSON.stringify({
          ok: true,
          sessionId: recorded.sessionId,
          ended: Boolean(recorded.ended),
        }),
      );
      return;
    }

    if (!origin || !allowedOrigins.has(origin)) {
      res.writeHead(403, headers);
      res.end(JSON.stringify({ ok: false, message: "Origin not allowed" }));
      return;
    }

    const authed = checkAuth(req);

    if (req.method === "GET" && url.pathname === "/health") {
      const editor = detectInstalledEditor();
      const providers = manager ? manager.getProviders() : probeManagedProviders();
      const desktopOpen = isDesktopOpenSupported();
      const targets = authed
        ? Array.from(targetRegistry.values()).map((t) => {
            const canOpenSessionUrl = isUrlSchemeSupported(t.sessionUrl);
            const canFocusApp = Boolean(
              (t.openUrl && isUrlSchemeSupported(t.openUrl)) || isMacAppInstalled(t.appName),
            );
            const canOpenFolder = desktopOpen && isExistingDirectory(t.cwd);
            const tAdoptDesc = t.adoptSpec ? getProviderDescriptor(t.adoptSpec.provider) : undefined;
            const canAdopt = Boolean(t.adoptSpec && tAdoptDesc?.available && tAdoptDesc.supportsResume);
            return {
              sessionId: t.sessionId,
              canOpenSessionUrl,
              sessionUrlLabel: canOpenSessionUrl ? t.sessionUrlLabel || t.appLabel || "客户端" : undefined,
              canFocusApp,
              canOpenFolder,
              canResumeTerminal: desktopOpen && Boolean(t.resumeCmd),
              canAdopt,
              managedProvider: canAdopt ? t.adoptSpec?.provider : undefined,
              appLabel: t.appLabel || t.appName,
              editorLabel: canOpenFolder ? editor?.label : undefined,
              hasResumeCmd: Boolean(t.resumeCmd),
            };
          })
        : [];
      const managedTargets =
        authed && manager
          ? manager.listSnapshots().map((s) => {
              const canOpenFolder = desktopOpen && isExistingDirectory(s.cwd);
              return {
                sessionId: s.sessionId,
                canOpenFolder,
                canAdopt: false,
                managedProvider: s.provider,
                editorLabel: canOpenFolder ? editor?.label : undefined,
                isManaged: true,
              };
            })
          : [];
      res.writeHead(200, headers);
      res.end(
        JSON.stringify({
          ok: true,
          port,
          authRequired: true,
          authenticated: authed,
          controlCapable: Boolean(manager),
          providers: providers.map((p) => ({
            id: p.id,
            label: p.label,
            shortLabel: p.shortLabel,
            binary: p.binary,
            available: p.available,
            supportsApprovals: p.supportsApprovals,
            supportedPermissionModes: p.supportedPermissionModes,
            supportsResume: p.supportsResume,
            supportsDiff: p.supportsDiff,
            // Only expose diagnostic text after pairing so unauthenticated /health never leaks local runtime diagnostics (R2-1)
            reasonUnavailable: authed ? p.reasonUnavailable : undefined,
          })),
          managedCount: authed && manager ? manager.listSnapshots().length : 0,
          hookCount: authed && hookPresence ? hookPresence.getActiveCount() : 0,
          pendingApprovalCount: authed && manager ? manager.listPendingApprovals().length : 0,
          targets: [...managedTargets, ...targets],
        }),
      );
      return;
    }

    // All routes below strictly require valid X-Bridge-Token header + allowed Origin
    if (!authed) {
      res.writeHead(401, headers);
      res.end(
        JSON.stringify({
          ok: false,
          authRequired: true,
          message: "本机桥接未配对，请在 X-Bridge-Token 请求头中携带配对口令。",
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/hooks/status") {
      res.writeHead(200, headers);
      res.end(JSON.stringify({ ok: true, hooks: listHookStatus(options?.hooksHomeDir) }));
      return;
    }

    if (
      req.method === "POST" &&
      (url.pathname === "/hooks/install" || url.pathname === "/hooks/uninstall")
    ) {
      const body = await readJsonBody<{ tools?: unknown }>(req, 8192);
      if (!body) {
        res.writeHead(400, headers);
        res.end(JSON.stringify({ ok: false, message: "无效的 JSON 请求体。" }));
        return;
      }
      const parsedTools = parseHookToolsFilter(body.tools);
      if (!parsedTools.ok) {
        res.writeHead(400, headers);
        res.end(JSON.stringify({ ok: false, message: "无效的 Hook 工具标识。" }));
        return;
      }
      const run = url.pathname === "/hooks/install" ? installHooks : uninstallHooks;
      const results = run({
        homeDir: options?.hooksHomeDir,
        tools: parsedTools.tools,
      });
      res.writeHead(200, headers);
      res.end(
        JSON.stringify({
          ok: true,
          results,
          hooks: listHookStatus(options?.hooksHomeDir),
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/managed/providers") {
      const providers = manager
        ? await manager.refreshProviders(true)
        : await probeManagedProvidersAsync(true);
      res.writeHead(200, headers);
      res.end(JSON.stringify({ ok: true, providers }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/managed/workspaces") {
      const workspaces = manager ? manager.listWorkspaces(listRegisteredTargetCwds()) : [];
      res.writeHead(200, headers);
      res.end(JSON.stringify({ ok: true, workspaces }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/managed/sessions") {
      res.writeHead(200, headers);
      res.end(
        JSON.stringify({
          ok: true,
          sessions: manager ? manager.listSnapshots() : [],
          pendingApprovals: manager ? manager.listPendingApprovals() : [],
          providers: manager ? manager.getProviders() : probeManagedProviders(),
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/managed/events") {
      if (!manager) {
        res.writeHead(501, headers);
        res.end(JSON.stringify({ ok: false, message: "托管引擎未启用。" }));
        return;
      }
      res.writeHead(200, {
        ...headers,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      const getSnapshotPayload = () => ({
        sessions: manager.listSnapshots(),
        pendingApprovals: manager.listPendingApprovals(),
        providers: manager.getProviders(),
      });
      const sseWriter = createSseClientWriter(res, getSnapshotPayload);
      sseWriter.sendEvent("snapshot", getSnapshotPayload());
      const unsub = manager.subscribe((ev) => {
        sseWriter.sendEvent(ev.type, ev.payload);
      });
      const heartbeat = setInterval(() => {
        sseWriter.sendHeartbeat();
      }, 15_000);
      const cleanup = () => {
        clearInterval(heartbeat);
        unsub();
        sseWriter.close();
      };
      req.on("close", cleanup);
      res.on("close", cleanup);
      res.on("error", cleanup);
      return;
    }

    if (req.method === "POST" && url.pathname === "/managed/sessions") {
      if (!manager) {
        res.writeHead(501, headers);
        res.end(JSON.stringify({ ok: false, message: "托管引擎未启用。" }));
        return;
      }
      const body = await readJsonBody<{
        provider?: unknown;
        cwd?: string;
        prompt?: string;
        permissionMode?: unknown;
        title?: string;
      }>(req);
      if (!body || !isValidProvider(body.provider) || !String(body.prompt || "").trim()) {
        res.writeHead(400, headers);
        res.end(JSON.stringify({ ok: false, message: "请选择 Agent 并输入任务指令。" }));
        return;
      }
      if (body.permissionMode !== undefined && !isValidPermissionMode(body.permissionMode)) {
        res.writeHead(400, headers);
        res.end(JSON.stringify({ ok: false, message: "无效的执行权限模式。" }));
        return;
      }
      try {
        const session = await manager.startSession({
          provider: body.provider,
          cwd: String(body.cwd || process.cwd()).trim(),
          prompt: String(body.prompt).trim(),
          permissionMode: body.permissionMode,
          title: body.title ? String(body.title).trim() : undefined,
        });
        options?.onTriggerSync?.();
        res.writeHead(200, headers);
        res.end(JSON.stringify({ ok: true, session }));
      } catch (err) {
        options?.onTriggerSync?.();
        const liveSession =
          err && typeof err === "object" && "liveSession" in err
            ? (err as { liveSession?: ManagedSessionSnapshot }).liveSession
            : undefined;
        res.writeHead(liveSession ? 202 : 400, headers);
        res.end(
          JSON.stringify({
            ok: false,
            session: liveSession,
            message: err instanceof Error ? err.message : "启动托管会话失败。",
          }),
        );
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/managed/adopt") {
      if (!manager) {
        res.writeHead(501, headers);
        res.end(JSON.stringify({ ok: false, message: "托管引擎未启用。" }));
        return;
      }
      const body = await readJsonBody<{
        sessionId?: string;
        prompt?: string;
        permissionMode?: unknown;
      }>(req);
      const sid = String(body?.sessionId || "").trim();
      const prompt = String(body?.prompt || "").trim();
      const target = targetRegistry.get(sid);
      if (!sid || !target?.adoptSpec || !prompt) {
        res.writeHead(400, headers);
        res.end(JSON.stringify({ ok: false, message: "该会话不支持原地接管，或指令为空。" }));
        return;
      }
      if (body?.permissionMode !== undefined && !isValidPermissionMode(body.permissionMode)) {
        res.writeHead(400, headers);
        res.end(JSON.stringify({ ok: false, message: "无效的执行权限模式。" }));
        return;
      }
      try {
        const session = await manager.adoptSession(
          target.adoptSpec,
          prompt,
          body?.permissionMode,
        );
        options?.onTriggerSync?.();
        res.writeHead(200, headers);
        res.end(JSON.stringify({ ok: true, session }));
      } catch (err) {
        options?.onTriggerSync?.();
        const liveSession =
          err && typeof err === "object" && "liveSession" in err
            ? (err as { liveSession?: ManagedSessionSnapshot }).liveSession
            : undefined;
        res.writeHead(liveSession ? 202 : 400, headers);
        res.end(
          JSON.stringify({
            ok: false,
            session: liveSession,
            message: err instanceof Error ? err.message : "接管外部会话失败。",
          }),
        );
      }
      return;
    }

    const msgMatch =
      req.method === "POST" && url.pathname.match(/^\/managed\/sessions\/([^/]+)\/message$/);
    if (msgMatch && manager) {
      const sid = decodeURIComponent(msgMatch[1]);
      const body = await readJsonBody<{ text?: string }>(req);
      const text = String(body?.text || "").trim();
      if (!text) {
        res.writeHead(400, headers);
        res.end(JSON.stringify({ ok: false, message: "请输入要发送的指令。" }));
        return;
      }
      try {
        const session = await manager.sendMessage(sid, text);
        options?.onTriggerSync?.();
        res.writeHead(200, headers);
        res.end(JSON.stringify({ ok: true, session }));
      } catch (err) {
        res.writeHead(400, headers);
        res.end(
          JSON.stringify({
            ok: false,
            message: err instanceof Error ? err.message : "发送指令失败。",
          }),
        );
      }
      return;
    }

    const approveMatch =
      req.method === "POST" && url.pathname.match(/^\/managed\/sessions\/([^/]+)\/approve$/);
    if (approveMatch && manager) {
      const sid = decodeURIComponent(approveMatch[1]);
      const body = await readJsonBody<{
        approvalId?: string;
        decisionId?: string;
        inputValue?: unknown;
      }>(req);
      const approvalId = String(body?.approvalId || "").trim();
      const decisionId = String(body?.decisionId || "").trim();
      const inputValue = typeof body?.inputValue === "string" ? body.inputValue : undefined;
      if (!approvalId || !decisionId) {
        res.writeHead(400, headers);
        res.end(JSON.stringify({ ok: false, message: "缺少审批参数。" }));
        return;
      }
      const result = await manager.respondApproval(sid, approvalId, decisionId, inputValue);
      options?.onTriggerSync?.();
      res.writeHead(result.ok ? 200 : 400, headers);
      res.end(JSON.stringify(result));
      return;
    }

    const interruptMatch =
      req.method === "POST" && url.pathname.match(/^\/managed\/sessions\/([^/]+)\/interrupt$/);
    if (interruptMatch && manager) {
      const sid = decodeURIComponent(interruptMatch[1]);
      try {
        const session = await manager.interruptSession(sid);
        options?.onTriggerSync?.();
        res.writeHead(200, headers);
        res.end(JSON.stringify({ ok: true, session }));
      } catch (err) {
        res.writeHead(400, headers);
        res.end(
          JSON.stringify({
            ok: false,
            message: err instanceof Error ? err.message : "中止失败。",
          }),
        );
      }
      return;
    }

    const closeMatch =
      req.method === "POST" && url.pathname.match(/^\/managed\/sessions\/([^/]+)\/close$/);
    if (closeMatch && manager) {
      const sid = decodeURIComponent(closeMatch[1]);
      const result = await manager.closeSession(sid);
      options?.onTriggerSync?.();
      res.writeHead(result.ok ? 200 : result.notFound ? 404 : 400, headers);
      res.end(JSON.stringify({ ok: result.ok, message: result.message }));
      return;
    }

    const sessionMatch = req.method === "GET" && url.pathname.match(/^\/session\/(.+)$/);
    if (sessionMatch) {
      const sid = decodeURIComponent(sessionMatch[1]);
      const t = targetRegistry.get(sid);
      if (!t) {
        res.writeHead(404, headers);
        res.end(JSON.stringify({ ok: false, message: "Session not found" }));
        return;
      }
      res.writeHead(200, headers);
      res.end(
        JSON.stringify({
          ok: true,
          sessionId: t.sessionId,
          appLabel: t.appLabel || t.appName,
          resumeCmd: t.resumeCmd,
          hasFolder: isDesktopOpenSupported() && isExistingDirectory(t.cwd),
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/action") {
      const parsed = await readJsonBody<{ sessionId?: string; action?: string }>(req, 8192);
      const sid = String(parsed?.sessionId || "").trim();
      const action = parsed?.action;
      if (
        !sid ||
        (action !== "open_session_url" &&
          action !== "focus_app" &&
          action !== "open_folder" &&
          action !== "open_editor" &&
          action !== "resume_terminal")
      ) {
        res.writeHead(400, headers);
        res.end(JSON.stringify({ ok: false, message: "无效的跳转参数。" }));
        return;
      }
      const result = await executeLocalAction(sid, action, manager);
      res.writeHead(result.ok ? 200 : 400, headers);
      res.end(JSON.stringify(result));
      return;
    }

    res.writeHead(404, headers);
    res.end(JSON.stringify({ ok: false, message: "Not found" }));
    } catch (err) {
      // Never let an unexpected async error or client disconnect crash the loopback HTTP bridge (F11)
      if (!res.writableEnded) {
        try {
          if (!res.headersSent) res.writeHead(500, headers);
          res.end(
            JSON.stringify({
              ok: false,
              message: err instanceof Error ? err.message : "本机控制服务处理异常。",
            }),
          );
        } catch {
          // ignore broken socket
        }
      }
    }
  });

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (options?.onListenError) {
      options.onListenError(err);
      return;
    }
    if (err.code === "EADDRINUSE") {
      console.warn(`[kanshan-bridge] local action port ${port} already in use.`);
    }
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`[kanshan-bridge] local control server listening on http://127.0.0.1:${port}`);
    options?.onListening?.();
  });
  return server;
}

export function bindLocalActionServer(
  port = 47891,
  options?: Omit<LocalActionServerOptions, "onListening" | "onListenError">,
): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const srv = startLocalActionServer(port, {
      ...options,
      onListening: () => {
        if (settled) return;
        settled = true;
        resolve(srv!);
      },
      onListenError: (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      },
    });
    if (!srv) {
      settled = true;
      reject(new Error("无法创建本机监听服务。"));
    }
  });
}
