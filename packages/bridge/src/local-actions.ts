import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AgentSource, SessionLocalHints } from "../../shared/src/index.ts";

export interface LocalSessionTarget {
  sessionId: string;
  source: AgentSource;
  cwd?: string;
  appName?: string;
  appLabel?: string;
  resumeCmd?: string;
  openUrl?: string;
}

const ALLOWED_ORIGINS = new Set([
  "https://agentpet.4dgames.space",
  "https://kanshan-desk.quacleswoo.workers.dev",
  "http://localhost:5178",
  "http://127.0.0.1:5178",
]);

const targetRegistry = new Map<string, LocalSessionTarget>();

export function registerLocalTarget(target: LocalSessionTarget): SessionLocalHints {
  targetRegistry.set(target.sessionId, target);
  return {
    canFocusApp: Boolean(target.appName || target.openUrl),
    canOpenFolder: Boolean(target.cwd && fs.existsSync(target.cwd)),
    canResumeTerminal: Boolean(target.resumeCmd),
    appLabel: target.appLabel || target.appName,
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

export async function executeLocalAction(
  sessionId: string,
  action: "focus_app" | "open_folder" | "open_editor" | "resume_terminal",
): Promise<{ ok: boolean; message: string; resumeCmd?: string }> {
  const target = targetRegistry.get(sessionId);
  if (!target) {
    return { ok: false, message: "本机桥接未找到该会话的本地目标，请等待同步刷新。" };
  }

  if (process.platform !== "darwin") {
    return {
      ok: false,
      message: "当前系统暂只支持复制恢复命令，macOS 支持直接唤起窗口与目录。",
      resumeCmd: target.resumeCmd,
    };
  }

  if (action === "focus_app") {
    if (target.openUrl) {
      const r = await runCommand("open", [target.openUrl]);
      return r.ok
        ? { ok: true, message: `已打开 ${target.appLabel || target.openUrl}` }
        : { ok: false, message: `打开页面失败：${r.error}` };
    }
    if (!target.appName) {
      return { ok: false, message: "该会话未绑定桌面应用窗口。" };
    }
    const r = await runCommand("open", ["-a", target.appName]);
    return r.ok
      ? { ok: true, message: `已切到 ${target.appLabel || target.appName}` }
      : { ok: false, message: `未能唤起 ${target.appName}（可能未安装或名称不同）。` };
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
    const editor = fs.existsSync("/Applications/Cursor.app")
      ? "Cursor"
      : fs.existsSync("/Applications/Visual Studio Code.app")
        ? "Visual Studio Code"
        : null;
    if (!editor) {
      const r = await runCommand("open", [target.cwd]);
      return r.ok
        ? { ok: true, message: "未检测到 Cursor/VS Code，已在 Finder 打开目录。" }
        : { ok: false, message: `打开目录失败：${r.error}` };
    }
    const r = await runCommand("open", ["-a", editor, target.cwd]);
    return r.ok
      ? { ok: true, message: `已在 ${editor} 中打开项目目录。` }
      : { ok: false, message: `打开编辑器失败：${r.error}` };
  }

  if (action === "resume_terminal") {
    if (!target.resumeCmd) {
      return { ok: false, message: "该类型会话暂不支持终端命令行恢复，请直接切到应用窗口。" };
    }
    // Validate resumeCmd strictly (alphanumeric, spaces, dashes, colons, underscores, dots, slashes)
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
      ? { ok: true, message: "已在 Terminal 中恢复该会话。", resumeCmd: target.resumeCmd }
      : { ok: false, message: `未能唤起 Terminal（可先复制恢复命令手动运行）。`, resumeCmd: target.resumeCmd };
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
      const targets = Array.from(targetRegistry.values()).map((t) => ({
        sessionId: t.sessionId,
        canFocusApp: Boolean(t.appName || t.openUrl),
        canOpenFolder: Boolean(t.cwd && fs.existsSync(t.cwd)),
        canResumeTerminal: Boolean(t.resumeCmd),
        appLabel: t.appLabel || t.appName,
        hasResumeCmd: Boolean(t.resumeCmd),
      }));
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
        (action !== "focus_app" &&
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

  server.on("error", () => {
    // Port already bound by another bridge instance; skip cleanly
  });
  server.listen(port, "127.0.0.1");
  return server;
}
