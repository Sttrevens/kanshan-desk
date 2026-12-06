import { execFile } from "node:child_process";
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
  ALLOWED_BRIDGE_ORIGINS,
  isAuthorizedBridgeRequest,
} from "./bridge-auth.ts";
import type { ManagedRuntimeManager } from "./runtime/manager.ts";
import { isProviderAvailable, probeManagedProviders } from "./runtime/providers-probe.ts";
import type { AdoptSessionSpec } from "./runtime/types.ts";

export interface LocalSessionTarget {
  sessionId: string;
  source: AgentSource;
  cwd?: string;
  /** Exact session-level GUI or Web deep link (e.g. codex://threads/<id>, cursor://file/<cwd>, http://127.0.0.1:30141/?session=<id>) */
  sessionUrl?: string;
  sessionUrlLabel?: string;
  /** Exact CLI resume command (e.g. codex resume <id>, claude --resume <id>) */
  resumeCmd?: string;
  /** App-level foreground focus fallback when no exact session deep link exists */
  appName?: string;
  appLabel?: string;
  openUrl?: string;
  /** Optional adoption spec enabling seamless upgrade from passive observer to live managed control */
  adoptSpec?: AdoptSessionSpec;
}

export interface LocalActionServerOptions {
  authToken?: string;
  manager?: ManagedRuntimeManager;
  onTriggerSync?: () => void;
}

const targetRegistry = new Map<string, LocalSessionTarget>();

let cachedSchemes: Set<string> | null = null;
let cachedApps: Set<string> | null = null;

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
  if (process.platform !== "darwin") return false;
  if (appName === "Terminal" || appName === "Finder") return true;
  const { apps } = scanMacApplications();
  return apps.has(appName);
}

export function isUrlSchemeSupported(urlStr: string | undefined): boolean {
  if (!urlStr) return false;
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return false;
  }
  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  if (scheme === "http" || scheme === "https") return true;
  if (process.platform !== "darwin") return false;
  const { schemes } = scanMacApplications();
  return schemes.has(scheme);
}

export function detectInstalledEditor(): { appName: string; label: string } | null {
  if (isMacAppInstalled("Cursor")) return { appName: "Cursor", label: "Cursor" };
  if (isMacAppInstalled("Visual Studio Code")) return { appName: "Visual Studio Code", label: "VS Code" };
  return null;
}

export function registerLocalTarget(target: LocalSessionTarget): SessionLocalHints {
  targetRegistry.set(target.sessionId, target);
  const canOpenSessionUrl = isUrlSchemeSupported(target.sessionUrl);
  const canFocusApp = Boolean(
    (target.openUrl && isUrlSchemeSupported(target.openUrl)) || isMacAppInstalled(target.appName),
  );
  const canOpenFolder = Boolean(target.cwd && fs.existsSync(target.cwd));
  const editor = canOpenFolder ? detectInstalledEditor() : null;
  const canAdopt = Boolean(target.adoptSpec && isProviderAvailable(target.adoptSpec.provider));
  return {
    canOpenSessionUrl,
    sessionUrlLabel: canOpenSessionUrl ? target.sessionUrlLabel || target.appLabel || "客户端" : undefined,
    canFocusApp,
    canOpenFolder,
    canResumeTerminal: Boolean(target.resumeCmd),
    canAdopt,
    managedProvider: canAdopt ? target.adoptSpec?.provider : undefined,
    appLabel: target.appLabel || target.appName,
    editorLabel: editor?.label,
  };
}

export function clearLocalTargets(): void {
  targetRegistry.clear();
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

async function readJsonBody<T>(req: http.IncomingMessage, maxBytes = 64 * 1024): Promise<T | null> {
  let rawBody = "";
  for await (const chunk of req) {
    rawBody += String(chunk);
    if (rawBody.length > maxBytes) break;
  }
  try {
    return JSON.parse(rawBody) as T;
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

  if (process.platform !== "darwin") {
    return {
      ok: false,
      message: "当前系统暂仅支持复制恢复命令，macOS 支持直接跳转。",
      resumeCmd: target.resumeCmd,
    };
  }

  if (action === "open_session_url") {
    if (!target.sessionUrl || !isUrlSchemeSupported(target.sessionUrl)) {
      return { ok: false, message: "本机未注册该会话的直达协议。" };
    }
    const r = await runCommand("open", [target.sessionUrl]);
    return r.ok
      ? { ok: true, message: `已在 ${target.sessionUrlLabel || "客户端"} 中打开该会话。` }
      : { ok: false, message: `打开会话深链失败：${r.error}` };
  }

  if (action === "focus_app") {
    if (target.openUrl && isUrlSchemeSupported(target.openUrl)) {
      const r = await runCommand("open", [target.openUrl]);
      return r.ok
        ? { ok: true, message: `已打开 ${target.appLabel || target.openUrl}` }
        : { ok: false, message: `打开页面失败：${r.error}` };
    }
    if (!target.appName || !isMacAppInstalled(target.appName)) {
      return { ok: false, message: `本机未检测到 ${target.appName || "对应桌面端"}。` };
    }
    const r = await runCommand("open", ["-a", target.appName]);
    return r.ok
      ? { ok: true, message: `已唤起 ${target.appLabel || target.appName}` }
      : { ok: false, message: `唤起 ${target.appName} 失败。` };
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
  return v === "codex" || v === "claude-code" || v === "pi-durable" || v === "antigravity";
}

function isValidPermissionMode(v: unknown): v is ManagedPermissionMode {
  return v === "ask" || v === "workspace-write" || v === "read-only";
}

export function startLocalActionServer(
  port = 47891,
  options?: LocalActionServerOptions,
): http.Server | null {
  const authToken = options?.authToken?.trim() || "";
  const manager = options?.manager;

  const checkAuth = (req: http.IncomingMessage, url: URL): boolean => {
    if (!authToken) return true;
    return isAuthorizedBridgeRequest(req, url, authToken);
  };

  const server = http.createServer(async (req, res) => {
    const origin = String(req.headers.origin || "");
    const allowOrigin = ALLOWED_BRIDGE_ORIGINS.has(origin) ? origin : "https://agentpet.4dgames.space";
    const headers: Record<string, string> = {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": allowOrigin,
      "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Bridge-Token",
      "Access-Control-Allow-Private-Network": "true",
      Vary: "Origin",
    };

    if (req.method === "OPTIONS") {
      res.writeHead(204, headers);
      res.end();
      return;
    }

    if (origin && !ALLOWED_BRIDGE_ORIGINS.has(origin)) {
      res.writeHead(403, headers);
      res.end(JSON.stringify({ ok: false, message: "Origin not allowed" }));
      return;
    }

    const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    const authed = checkAuth(req, url);

    if (req.method === "GET" && url.pathname === "/health") {
      const editor = detectInstalledEditor();
      const providers = manager ? manager.getProviders() : probeManagedProviders();
      const targets = authed
        ? Array.from(targetRegistry.values()).map((t) => {
            const canOpenSessionUrl = isUrlSchemeSupported(t.sessionUrl);
            const canFocusApp = Boolean(
              (t.openUrl && isUrlSchemeSupported(t.openUrl)) || isMacAppInstalled(t.appName),
            );
            const canOpenFolder = Boolean(t.cwd && fs.existsSync(t.cwd));
            const canAdopt = Boolean(t.adoptSpec && isProviderAvailable(t.adoptSpec.provider));
            return {
              sessionId: t.sessionId,
              canOpenSessionUrl,
              sessionUrlLabel: canOpenSessionUrl ? t.sessionUrlLabel || t.appLabel || "客户端" : undefined,
              canFocusApp,
              canOpenFolder,
              canResumeTerminal: Boolean(t.resumeCmd),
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
              const canOpenFolder = Boolean(s.cwd && fs.existsSync(s.cwd));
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
          authRequired: Boolean(authToken),
          authenticated: authed,
          controlCapable: Boolean(manager),
          providers: providers.map((p) => ({
            id: p.id,
            label: p.label,
            shortLabel: p.shortLabel,
            binary: p.binary,
            available: p.available,
            supportsApprovals: p.supportsApprovals,
            supportsResume: p.supportsResume,
            supportsDiff: p.supportsDiff,
            reasonUnavailable: p.reasonUnavailable,
          })),
          managedCount: authed && manager ? manager.listSnapshots().length : 0,
          pendingApprovalCount: authed && manager ? manager.listPendingApprovals().length : 0,
          targets: [...managedTargets, ...targets],
        }),
      );
      return;
    }

    // All routes below require valid pairing token when authToken is configured
    if (!authed) {
      res.writeHead(401, headers);
      res.end(
        JSON.stringify({
          ok: false,
          authRequired: true,
          message: "本机桥接未配对，请输入终端中显示的配对口令。",
        }),
      );
      return;
    }

    // --- Managed Control Plane Endpoints (127.0.0.1 only) ---
    if (req.method === "GET" && url.pathname === "/managed/providers") {
      const providers = manager ? manager.getProviders(true) : probeManagedProviders(true);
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
      const sendEvent = (event: string, data: unknown) => {
        if (res.writableEnded) return;
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      sendEvent("snapshot", {
        sessions: manager.listSnapshots(),
        pendingApprovals: manager.listPendingApprovals(),
        providers: manager.getProviders(),
      });
      const unsub = manager.subscribe((ev) => {
        sendEvent(ev.type, ev.payload);
      });
      const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(": ping\n\n");
      }, 15_000);
      req.on("close", () => {
        clearInterval(heartbeat);
        unsub();
      });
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
      try {
        const session = await manager.startSession({
          provider: body.provider,
          cwd: String(body.cwd || process.cwd()).trim(),
          prompt: String(body.prompt).trim(),
          permissionMode: isValidPermissionMode(body.permissionMode) ? body.permissionMode : "ask",
          title: body.title ? String(body.title).trim() : undefined,
        });
        options?.onTriggerSync?.();
        res.writeHead(200, headers);
        res.end(JSON.stringify({ ok: true, session }));
      } catch (err) {
        res.writeHead(400, headers);
        res.end(
          JSON.stringify({
            ok: false,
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
      try {
        const session = await manager.adoptSession(
          target.adoptSpec,
          prompt,
          isValidPermissionMode(body?.permissionMode) ? body.permissionMode : "ask",
        );
        options?.onTriggerSync?.();
        res.writeHead(200, headers);
        res.end(JSON.stringify({ ok: true, session }));
      } catch (err) {
        res.writeHead(400, headers);
        res.end(
          JSON.stringify({
            ok: false,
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
      const body = await readJsonBody<{ approvalId?: string; decisionId?: string }>(req);
      const approvalId = String(body?.approvalId || "").trim();
      const decisionId = String(body?.decisionId || "").trim();
      if (!approvalId || !decisionId) {
        res.writeHead(400, headers);
        res.end(JSON.stringify({ ok: false, message: "缺少审批参数。" }));
        return;
      }
      const result = await manager.respondApproval(sid, approvalId, decisionId);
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
      res.writeHead(result.ok ? 200 : 404, headers);
      res.end(JSON.stringify(result));
      return;
    }

    // --- Existing Local Jump / Resume Endpoints ---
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
          hasFolder: Boolean(t.cwd && fs.existsSync(t.cwd)),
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
  });

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.warn(`[kanshan-bridge] local action port ${port} already in use (another bridge instance may be running).`);
    }
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`[kanshan-bridge] local control server listening on http://127.0.0.1:${port}`);
  });
  return server;
}
