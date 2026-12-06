import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AgentSource, SessionLocalHints } from "../../shared/src/index.ts";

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
}

const ALLOWED_ORIGINS = new Set([
  "https://agentpet.4dgames.space",
  "https://kanshan-desk.quacleswoo.workers.dev",
  "http://localhost:5178",
  "http://127.0.0.1:5178",
]);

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
  return {
    canOpenSessionUrl,
    sessionUrlLabel: canOpenSessionUrl ? target.sessionUrlLabel || target.appLabel || "客户端" : undefined,
    canFocusApp,
    canOpenFolder,
    canResumeTerminal: Boolean(target.resumeCmd),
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

export type LocalActionKind =
  | "open_session_url"
  | "focus_app"
  | "open_folder"
  | "open_editor"
  | "resume_terminal";

export async function executeLocalAction(
  sessionId: string,
  action: LocalActionKind,
): Promise<{ ok: boolean; message: string; resumeCmd?: string }> {
  const target = targetRegistry.get(sessionId);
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

export function startLocalActionServer(port = 47891): http.Server | null {
  const server = http.createServer(async (req, res) => {
    const origin = String(req.headers.origin || "");
    const allowOrigin = ALLOWED_ORIGINS.has(origin) ? origin : "https://agentpet.4dgames.space";
    const headers: Record<string, string> = {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": allowOrigin,
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Private-Network": "true",
      Vary: "Origin",
    };

    if (req.method === "OPTIONS") {
      res.writeHead(204, headers);
      res.end();
      return;
    }

    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      res.writeHead(403, headers);
      res.end(JSON.stringify({ ok: false, message: "Origin not allowed" }));
      return;
    }

    const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);

    if (req.method === "GET" && url.pathname === "/health") {
      const editor = detectInstalledEditor();
      const targets = Array.from(targetRegistry.values()).map((t) => {
        const canOpenSessionUrl = isUrlSchemeSupported(t.sessionUrl);
        const canFocusApp = Boolean(
          (t.openUrl && isUrlSchemeSupported(t.openUrl)) || isMacAppInstalled(t.appName),
        );
        const canOpenFolder = Boolean(t.cwd && fs.existsSync(t.cwd));
        return {
          sessionId: t.sessionId,
          canOpenSessionUrl,
          sessionUrlLabel: canOpenSessionUrl ? t.sessionUrlLabel || t.appLabel || "客户端" : undefined,
          canFocusApp,
          canOpenFolder,
          canResumeTerminal: Boolean(t.resumeCmd),
          appLabel: t.appLabel || t.appName,
          editorLabel: canOpenFolder ? editor?.label : undefined,
          hasResumeCmd: Boolean(t.resumeCmd),
        };
      });
      res.writeHead(200, headers);
      res.end(JSON.stringify({ ok: true, port, targets }));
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
          hasFolder: Boolean(t.cwd && fs.existsSync(t.cwd)),
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/action") {
      let rawBody = "";
      for await (const chunk of req) {
        rawBody += String(chunk);
        if (rawBody.length > 8192) break;
      }
      let parsed: { sessionId?: string; action?: string } | null = null;
      try {
        parsed = JSON.parse(rawBody) as { sessionId?: string; action?: string };
      } catch {
        parsed = null;
      }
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
      const result = await executeLocalAction(sid, action);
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
    console.log(`[kanshan-bridge] local action server listening on http://127.0.0.1:${port}`);
  });
  return server;
}
