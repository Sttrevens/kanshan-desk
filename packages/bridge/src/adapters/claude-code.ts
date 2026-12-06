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
import { filterLiveSessions, type ProcessSnapshot } from "../runtime-liveness.ts";

const CLAUDE_LIVENESS_POLICY = {
  kind: "cli" as const,
  match: {
    // Strictly external CLI/TUI processes only — never ordinary Claude.app chat or our own managed stream-json children
    cliBins: ["claude"],
    scriptMarkers: ["claude-code"],
    excludeArgs: /--input-format\s+stream-json/i,
  },
};

export function collectClaudeCodeSessions(
  now = Date.now(),
  limit = 2,
  snapshot: ProcessSnapshot | null = null,
  excludeExternalIds?: Set<string>,
): KanshanSession[] {
  if (snapshot && !snapshot.isRuntimeAlive(CLAUDE_LIVENESS_POLICY.match)) {
    return [];
  }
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
  const sessionCwds = new Map<string, string>();

  for (const item of candidates.slice(0, Math.max(limit * 3, 6))) {
    try {
      const raw = fs.readFileSync(item.file, "utf8");
      const lines = raw.split(/\r?\n/).filter(Boolean).slice(-60);
      let rawSessionId = path.basename(item.file, ".jsonl");
      let rawCwd: string | undefined;
      let gitBranch: string | undefined;
      let projectName = sanitizeProjectName(item.dirName);
      let title = projectName;
      let currentTask: string | undefined;
      let lastSummary: string | undefined;
      let tokensUsed = 0;
      let model = "claude-code";
      let lastType = "idle";
      let hasError = false;
      const steps: SessionTraceStep[] = [];

      for (let i = 0; i < lines.length; i++) {
        try {
          const obj = JSON.parse(lines[i]) as Record<string, unknown>;
          const ts =
            typeof obj.timestamp === "string"
              ? Date.parse(obj.timestamp) || item.mtime
              : item.mtime;
          if (typeof obj.sessionId === "string") rawSessionId = obj.sessionId;
          if (typeof obj.cwd === "string") {
            rawCwd = obj.cwd;
            projectName = sanitizeProjectName(obj.cwd);
          }
          if (typeof obj.gitBranch === "string" && obj.gitBranch.trim()) {
            gitBranch = redactText(obj.gitBranch, 36);
          }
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
            const role = String(msg.role || obj.type || "");
            const content = msg.content;
            if (typeof content === "string" && content.trim()) {
              const clean = redactText(content, 100);
              if (role === "user") currentTask = clean;
              if (role === "assistant") lastSummary = clean;
              steps.push({
                id: `cc-${i}`,
                timestamp: ts,
                kind: role === "user" ? "user" : "assistant",
                label: role === "user" ? "指令" : "回复",
                detail: clean,
              });
            } else if (Array.isArray(content)) {
              for (const block of content) {
                if (!block || typeof block !== "object") continue;
                const b = block as Record<string, unknown>;
                if (b.type === "tool_use") {
                  const tName = redactText(String(b.name || "tool"), 20);
                  const inp = (b.input ?? {}) as Record<string, unknown>;
                  const arg = inp.file_path || inp.path || inp.command || inp.pattern;
                  const detail = typeof arg === "string" ? `${tName}: ${redactText(arg, 76)}` : `调用 ${tName}`;
                  steps.push({ id: `cc-${i}-t`, timestamp: ts, kind: "tool", label: tName, detail });
                  lastSummary = detail;
                } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
                  const clean = redactText(b.text, 100);
                  if (role === "user") currentTask = clean;
                  if (role === "assistant") lastSummary = clean;
                  steps.push({
                    id: `cc-${i}-x`,
                    timestamp: ts,
                    kind: role === "user" ? "user" : "assistant",
                    label: role === "user" ? "指令" : "回复",
                    detail: clean,
                  });
                }
              }
            }
          }
          if (typeof obj.type === "string") lastType = obj.type;
          if (Array.isArray(obj.hookErrors) && obj.hookErrors.length > 0) {
            hasError = true;
            steps.push({
              id: `cc-${i}-err`,
              timestamp: ts,
              kind: "error",
              label: "Hook 报错",
              detail: redactText(String(obj.hookErrors[0]), 100),
            });
          }
        } catch {
          // skip
        }
      }

      const ageMs = now - item.mtime;
      let state: KanshanSession["state"] = "idle";
      if (hasError && ageMs < 300_000) state = "error";
      else if (ageMs < 60_000) state = lastType === "user" ? "thinking" : "working";
      else if (ageMs < 5 * 60_000) state = "tool";

      if (excludeExternalIds?.has(rawSessionId)) continue;

      const sessionId = `cc:${rawSessionId.slice(0, 24)}`;
      const validCwd = rawCwd && fs.existsSync(rawCwd) ? rawCwd : undefined;
      if (validCwd) sessionCwds.set(sessionId, validCwd);
      const localHints = registerLocalTarget({
        sessionId,
        source: "claude-code",
        cwd: validCwd,
        resumeCmd: `claude --resume ${rawSessionId}`,
        adoptSpec: {
          provider: "claude-code",
          externalId: rawSessionId,
          cwd: validCwd,
          title: title || `${projectName} 会话`,
        },
      });

      out.push({
        sessionId,
        source: "claude-code",
        sessionTitle: title || `${projectName} 会话`,
        projectName,
        gitBranch,
        currentTask: currentTask || title,
        state,
        controlMode: localHints.canAdopt ? "adoptable" : "observer",
        summary:
          lastSummary ||
          (state === "working"
            ? "Claude Code 正在编辑代码或输出回复"
            : state === "thinking"
              ? "Claude Code 正在规划实现步骤"
              : state === "error"
                ? "检测到工具或 Hook 报错"
                : "Claude Code 最近活跃会话，当前待命"),
        tokensUsed: Math.max(tokensUsed, lines.length * 350),
        completedTasks: state === "idle" ? 1 : 0,
        rescuedErrors: 0,
        model,
        deskIndex: out.length,
        startedAt: item.mtime - 600_000,
        updatedAt: item.mtime,
        recentSteps: steps.slice(-7),
        localHints,
        isDemo: false,
      });
    } catch {
      // ignore
    }
  }

  return filterLiveSessions(
    out,
    { ...CLAUDE_LIVENESS_POLICY, sessionCwds },
    snapshot,
    now,
  ).slice(0, limit);
}
