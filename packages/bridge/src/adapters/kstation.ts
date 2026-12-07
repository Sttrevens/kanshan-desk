import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isOpaqueId,
  redactText,
  sanitizeProjectName,
  type KanshanSession,
  type SessionTraceStep,
} from "../../../shared/src/index.ts";
import { registerLocalTarget } from "../local-actions.ts";
import { sanitizePublicProjectName } from "../runtime/manager.ts";
import { filterLiveSessions, type ProcessSnapshot } from "../runtime-liveness.ts";

const KSTATION_LIVENESS_POLICY = {
  kind: "desktop_app" as const,
  match: { appBundles: ["看山工作台"] },
};

function findRecentFiles(rootDir: string, exts: string[], maxDepth = 4, limit = 16): string[] {
  const results: Array<{ file: string; mtime: number }> = [];
  if (!fs.existsSync(rootDir)) return [];

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (
        entry.name === "node_modules" ||
        entry.name === "Cache" ||
        entry.name === "Code Cache" ||
        entry.name === "GPUCache"
      ) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (exts.some((ext) => entry.name.endsWith(ext))) {
        try {
          const st = fs.statSync(full);
          results.push({ file: full, mtime: st.mtimeMs });
        } catch {
          // ignore
        }
      }
    }
  };

  walk(rootDir, 0);
  results.sort((a, b) => b.mtime - a.mtime);
  return results.slice(0, limit).map((r) => r.file);
}

/**
 * Native adapter for Zhihu 看山工作台 (K-Station / raccoon-enterprise-zhihu / box-agent-kanshan).
 * Reads sanitized session activity from local K-Station workspace/log directories without touching auth.json.
 */
function isExistingDirectory(dir: string | undefined): dir is string {
  if (!dir) return false;
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function collectKStationSessions(
  now = Date.now(),
  snapshot: ProcessSnapshot | null = null,
): KanshanSession[] {
  if (snapshot && !snapshot.isRuntimeAlive(KSTATION_LIVENESS_POLICY.match)) {
    return [];
  }
  const home = os.homedir();
  const roots = [
    process.env.KSTATION_HOME,
    path.join(home, ".box-agent-kanshan"),
    path.join(home, "Library", "Application Support", "raccoon-enterprise-zhihu"),
    path.join(home, ".kstation"),
  ].filter((p): p is string => Boolean(p && fs.existsSync(p)));

  if (roots.length === 0) return [];

  const sessions: KanshanSession[] = [];
  const seenIds = new Set<string>();

  for (const root of roots) {
    // 1. Inspect JSONL session transcripts if present under agent/ or sessions/
    const jsonlFiles = findRecentFiles(root, [".jsonl"], 4, 6);
    for (const fp of jsonlFiles) {
      if (fp.includes("auth")) continue;
      try {
        const stat = fs.statSync(fp);
        if (now - stat.mtimeMs > 48 * 3600_000) continue;
        const lines = fs
          .readFileSync(fp, "utf8")
          .split(/\r?\n/)
          .filter(Boolean)
          .slice(-40);

        let tokensUsed = 0;
        let lastSummary = "知乎看山工作台会话运行中";
        let state: KanshanSession["state"] = now - stat.mtimeMs < 90_000 ? "working" : "idle";
        let rawCwd: string | undefined;
        let currentTask: string | undefined;
        let project = sanitizeProjectName(path.basename(path.dirname(fp)), 1024, {
          deferPatternRedaction: true,
        });
        const fileBase = path.basename(fp, ".jsonl");
        let title = isOpaqueId(fileBase) ? "" : sanitizeProjectName(fileBase, 1024);
        const steps: SessionTraceStep[] = [];

        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          try {
            const obj = JSON.parse(line) as Record<string, unknown>;
            if (typeof obj.cwd === "string") {
              rawCwd = obj.cwd;
              project = sanitizeProjectName(obj.cwd, 1024, { deferPatternRedaction: true });
            }
            if (typeof obj.title === "string" && obj.title.trim() && !isOpaqueId(obj.title.trim())) {
              title = redactText(obj.title, 1024);
            }
            const usage = (obj.usage ?? obj.tokenUsage) as Record<string, number> | undefined;
            if (usage && typeof usage === "object") {
              tokensUsed += (usage.input_tokens || 0) + (usage.output_tokens || 0) + (usage.total_tokens || 0);
            }
            const t = String(obj.type || obj.role || "");
            if (t.includes("error")) {
              state = "error";
              lastSummary = "知乎看山工作台遇到异常，详情仅留本机";
              steps.push({ id: `ks-${i}`, timestamp: stat.mtimeMs, kind: "error", label: "报错", detail: lastSummary });
            } else if (t.includes("user")) {
              steps.push({ id: `ks-${i}`, timestamp: stat.mtimeMs, kind: "user", label: "指令", detail: "已发送本机指令" });
            } else if (t.includes("tool")) {
              state = now - stat.mtimeMs < 120_000 ? "tool" : "idle";
              lastSummary = "正在调用工具处理任务";
              steps.push({ id: `ks-${i}`, timestamp: stat.mtimeMs, kind: "tool", label: "工具", detail: lastSummary });
            } else if (t.includes("assistant")) {
              state = now - stat.mtimeMs < 120_000 ? "working" : "idle";
              lastSummary = "正在生成方案与代码修改";
              steps.push({ id: `ks-${i}`, timestamp: stat.mtimeMs, kind: "assistant", label: "回复", detail: "已返回回复，全文仅留本机" });
            }
          } catch {
            // skip malformed lines
          }
        }

        let canonicalPath = path.resolve(fp);
        try {
          canonicalPath = fs.realpathSync(fp);
        } catch {
          // keep resolved path
        }
        const sidToken = isOpaqueId(fileBase)
          ? fileBase.slice(0, 28)
          : crypto.createHash("sha256").update(canonicalPath).digest("hex").slice(0, 16);
        const sid = `kstation:${sidToken}`;
        // For non-opaque filenames whose ID changed from `kstation:<fileBase.slice(0,28)>` to a path hash,
        // emit a one-way SHA-256 digest of the pre-upgrade stored ID so the Worker carries forward rescue notes & coffee boosts (F7)
        const legacySessionIdHash = !isOpaqueId(fileBase)
          ? crypto
              .createHash("sha256")
              .update(redactText(`kstation:${fileBase.slice(0, 28)}`, 64))
              .digest("hex")
              .slice(0, 24)
          : undefined;
        if (seenIds.has(sid)) continue;
        seenIds.add(sid);
        const safeProject = sanitizePublicProjectName(rawCwd || "", project, {
          maxLength: 1024,
          deferUsernameScrub: true,
        });
        const validCwd = isExistingDirectory(rawCwd) ? rawCwd : undefined;
        const localHints = registerLocalTarget({
          sessionId: sid,
          source: "kstation",
          cwd: validCwd,
          appName: "看山工作台",
          appLabel: "看山工作台",
        });
        sessions.push({
          sessionId: sid,
          legacySessionIdHash,
          source: "kstation",
          // Emit strictly structural non-transcript titles for public room telemetry (F1)
          sessionTitle: safeProject ? `${safeProject} 看山会话` : "知乎看山工作台会话",
          projectName: safeProject,
          state,
          summary: lastSummary,
          tokensUsed: Math.max(tokensUsed, lines.length * 420),
          completedTasks: state === "idle" ? 1 : 0,
          rescuedErrors: 0,
          model: "kstation",
          deskIndex: 0,
          startedAt: stat.birthtimeMs || stat.mtimeMs,
          updatedAt: stat.mtimeMs,
          recentSteps: steps.slice(-7),
          localHints,
          isDemo: false,
        });
      } catch {
        // ignore unreadable file
      }
    }
  }

  // If multiple distinct transcripts share the exact same pre-upgrade filename prefix across roots,
  // suppress their ambiguous legacySessionIdHash so migration never mis-attaches a rescue note to the wrong session (R2-1)
  const legacyHashCounts = new Map<string, number>();
  for (const s of sessions) {
    if (s.legacySessionIdHash) {
      legacyHashCounts.set(s.legacySessionIdHash, (legacyHashCounts.get(s.legacySessionIdHash) ?? 0) + 1);
    }
  }
  for (const s of sessions) {
    if (s.legacySessionIdHash && (legacyHashCounts.get(s.legacySessionIdHash) ?? 0) > 1) {
      delete s.legacySessionIdHash;
    }
  }

  // 2. If K-Station is installed & active recently (raccoon.log / runtime-provision.log) but no JSONL session yet, surface its live app session cleanly!
  if (sessions.length === 0) {
    const appLog = path.join(
      home,
      "Library",
      "Application Support",
      "raccoon-enterprise-zhihu",
      "logs",
      "raccoon.log",
    );
    const provLog = path.join(
      home,
      "Library",
      "Application Support",
      "raccoon-enterprise-zhihu",
      "logs",
      "runtime-provision.log",
    );
    const targetLog = fs.existsSync(appLog) ? appLog : fs.existsSync(provLog) ? provLog : null;
    if (targetLog) {
      try {
        const st = fs.statSync(targetLog);
        const recent = now - st.mtimeMs < 30 * 60_000;
        const tail = fs.readFileSync(targetLog, "utf8").split(/\r?\n/).slice(-12).join(" ");
        const provisioning = fs.existsSync(
          path.join(home, ".box-agent-kanshan", "box-agent-runtime", ".provision-incomplete"),
        );
        const hasErr = /\berror\b|\bfailed\b/i.test(tail);
        const localHints = registerLocalTarget({
          sessionId: "kstation:desktop-main",
          source: "kstation",
          appName: "看山工作台",
          appLabel: "知乎看山工作台",
        });
        sessions.push({
          sessionId: "kstation:desktop-main",
          source: "kstation",
          sessionTitle: "知乎看山工作台桌面会话",
          projectName: "K-Station",
          currentTask: provisioning
            ? "后台准备本地 Python 与 Node 运行时环境"
            : "Mac 版知乎看山工作台常驻运行中",
          state: provisioning ? "tool" : hasErr ? "error" : recent ? "working" : "idle",
          summary: provisioning
            ? "正在后台准备看山工作台本地 Python 与 Node 运行时"
            : recent
              ? "已检测到 Mac 版知乎看山工作台在线，可通过 MCP 推送实时任务"
              : "已检测到 Mac 版知乎看山工作台，等待下一轮对话",
          tokensUsed: 1200,
          completedTasks: 0,
          rescuedErrors: 0,
          model: "kstation",
          deskIndex: 0,
          startedAt: st.birthtimeMs || st.mtimeMs,
          updatedAt: st.mtimeMs,
          recentSteps: [
            {
              id: "ks-desk-1",
              timestamp: st.mtimeMs,
              kind: hasErr ? "error" : "info",
              label: provisioning ? "环境" : "桌面端",
              detail: hasErr ? "桌面客户端日志检测到异常，详情仅留本机" : "桌面客户端日志已更新",
            },
          ],
          localHints,
          isDemo: false,
        });
      } catch {
        // ignore
      }
    }
  }

  return filterLiveSessions(sessions, KSTATION_LIVENESS_POLICY, snapshot, now).slice(0, 3);
}
