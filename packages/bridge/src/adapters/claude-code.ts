import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isOpaqueId,
  redactText,
  sanitizeProjectName,
  type KanshanSession,
} from "../../../shared/src/index.ts";

export function collectClaudeCodeSessions(now = Date.now(), limit = 2): KanshanSession[] {
  const projectsDir = path.join(os.homedir(), ".claude", "projects");
  if (!fs.existsSync(projectsDir)) return [];

  const candidates: Array<{ file: string; mtime: number; dirName: string }> = [];
  try {
    for (const proj of fs.readdirSync(projectsDir)) {
      const pDir = path.join(projectsDir, proj);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(pDir);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) continue;
      for (const fn of fs.readdirSync(pDir)) {
        if (!fn.endsWith(".jsonl")) continue;
        const fp = path.join(pDir, fn);
        try {
          const fst = fs.statSync(fp);
          candidates.push({ file: fp, mtime: fst.mtimeMs, dirName: proj });
        } catch {
          // ignore
        }
      }
    }
  } catch {
    return [];
  }

  candidates.sort((a, b) => b.mtime - a.mtime);
  const out: KanshanSession[] = [];

  for (const item of candidates.slice(0, limit)) {
    try {
      const raw = fs.readFileSync(item.file, "utf8");
      const lines = raw.split(/\r?\n/).filter(Boolean).slice(-60);
      let sessionId = path.basename(item.file, ".jsonl");
      let projectName = sanitizeProjectName(item.dirName);
      let title = projectName;
      let tokensUsed = 0;
      let model = "claude-code";
      let lastType = "idle";
      let hasError = false;

      for (const line of lines) {
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          if (typeof obj.sessionId === "string") sessionId = obj.sessionId;
          if (typeof obj.cwd === "string") projectName = sanitizeProjectName(obj.cwd);
          if (
            typeof obj.customTitle === "string" &&
            obj.customTitle.trim() &&
            !isOpaqueId(obj.customTitle.trim())
          ) {
            title = redactText(obj.customTitle, 36);
          }
          if (typeof obj.requestedModel === "string") model = redactText(obj.requestedModel, 32);
          if (obj.modelUsage && typeof obj.modelUsage === "object") {
            for (const val of Object.values(obj.modelUsage as Record<string, Record<string, number>>)) {
              if (val && typeof val === "object") {
                tokensUsed = Math.max(
                  tokensUsed,
                  (val.inputTokens || 0) + (val.outputTokens || 0) + (val.cacheReadInputTokens || 0),
                );
              }
            }
          }
          if (obj.message && typeof obj.message === "object") {
            const msg = obj.message as Record<string, unknown>;
            const u = msg.usage as Record<string, number> | undefined;
            if (u) {
              tokensUsed += (u.input_tokens || 0) + (u.output_tokens || 0);
            }
          }
          if (typeof obj.type === "string") lastType = obj.type;
          if (Array.isArray(obj.hookErrors) && obj.hookErrors.length > 0) hasError = true;
        } catch {
          // skip
        }
      }

      const ageMs = now - item.mtime;
      let state: KanshanSession["state"] = "idle";
      if (hasError && ageMs < 300_000) state = "error";
      else if (ageMs < 60_000) state = lastType === "user" ? "thinking" : "working";
      else if (ageMs < 5 * 60_000) state = "tool";

      out.push({
        sessionId: `cc:${sessionId.slice(0, 24)}`,
        source: "claude-code",
        sessionTitle: title || `${projectName} 会话`,
        projectName,
        state,
        summary:
          state === "working"
            ? "Claude Code 正在编辑代码或输出回复"
            : state === "thinking"
              ? "Claude Code 正在规划实现步骤"
              : state === "error"
                ? "检测到工具或 Hook 报错"
                : "Claude Code 最近活跃会话，当前待命",
        tokensUsed: Math.max(tokensUsed, lines.length * 350),
        completedTasks: state === "idle" ? 1 : 0,
        rescuedErrors: 0,
        model,
        deskIndex: out.length,
        startedAt: item.mtime - 600_000,
        updatedAt: item.mtime,
        isDemo: false,
      });
    } catch {
      // ignore
    }
  }

  return out;
}
