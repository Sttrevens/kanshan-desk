import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clampRawText,
  sanitizeProjectName,
  type KanshanSession,
  type SessionTraceStep,
} from "../../../shared/src/index.ts";
import { registerLocalTarget } from "../local-actions.ts";
import { sanitizePublicProjectName } from "../runtime/manager.ts";
import { filterLiveSessions, type ProcessSnapshot } from "../runtime-liveness.ts";
import { extractJsonStringField, readBoundedHeadAndTailLines } from "./file-slice.ts";

const CLAUDE_LIVENESS_POLICY = {
  kind: "cli" as const,
  match: {
    // Strictly external CLI/TUI processes only — never ordinary Claude.app chat or our own managed stream-json children
    cliBins: ["claude"],
    scriptMarkers: ["claude-code"],
    excludeArgs: /--input-format\s+stream-json/i,
  },
};

function isExistingDirectory(dir: string | undefined): dir is string {
  if (!dir) return false;
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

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
  const sessionExternalIds = new Map<string, string>();
  const activeWindowMs = 30 * 60_000;
  const resumedTokens = snapshot
    ? snapshot.getExplicitResumedSessionTokens(CLAUDE_LIVENESS_POLICY.match)
    : null;
  const matchesResumedFile = (filePath: string): boolean => {
    if (!resumedTokens || resumedTokens.size === 0) return false;
    const base = path.basename(filePath, ".jsonl");
    for (const tok of resumedTokens) {
      if (base === tok || base.includes(tok) || filePath.endsWith(`/${tok}`)) return true;
    }
    return false;
  };

  for (const item of candidates.slice(0, Math.max(limit * 20, 60))) {
    try {
      // Pre-filter stale transcripts before touching disk (F12), unless explicitly named by a live `--resume` process (F6)
      if (snapshot && now - item.mtime > activeWindowMs && !matchesResumedFile(item.file)) continue;
      const { headLines, tailLines: lines, rawHeadSlice } = readBoundedHeadAndTailLines(item.file, {
        maxHeadLines: 8,
        maxTailLines: 60,
        headBytes: 64 * 1024,
        tailBytes: 128 * 1024,
      });
      let rawSessionId = path.basename(item.file, ".jsonl");
      let rawCwd: string | undefined;
      let gitBranch: string | undefined;
      // Preserve up to 1024 chars across head/fallback/tail extraction without premature pattern mutation so outbound token redaction sees full basenames (F1/F2)
      let projectName = sanitizeProjectName(item.dirName, 1024, { deferPatternRedaction: true });
      let tokensUsed = 0;
      let model = "claude-code";
      let lastType = "idle";
      let hasError = false;
      const steps: SessionTraceStep[] = [];

      for (const hLine of headLines) {
        try {
          const obj = JSON.parse(hLine) as Record<string, unknown>;
          if (typeof obj.sessionId === "string" && obj.sessionId.trim()) rawSessionId = obj.sessionId;
          if (typeof obj.cwd === "string" && obj.cwd.trim()) {
            rawCwd = obj.cwd;
            projectName = sanitizeProjectName(obj.cwd, 1024, { deferPatternRedaction: true });
          }
        } catch {
          // ignore
        }
      }
      if (!rawCwd && rawHeadSlice) {
        const fallbackCwd = extractJsonStringField(rawHeadSlice, "cwd");
        if (fallbackCwd) {
          rawCwd = fallbackCwd;
          projectName = sanitizeProjectName(fallbackCwd, 1024, { deferPatternRedaction: true });
        }
        const fallbackSid = extractJsonStringField(rawHeadSlice, "sessionId");
        if (fallbackSid) rawSessionId = fallbackSid;
      }

      for (let i = 0; i < lines.length; i++) {
        try {
          const obj = JSON.parse(lines[i]) as Record<string, unknown>;
          const ts =
            typeof obj.timestamp === "string"
              ? Date.parse(obj.timestamp) || item.mtime
              : item.mtime;
          if (typeof obj.sessionId === "string" && obj.sessionId.trim()) rawSessionId = obj.sessionId;
          if (typeof obj.cwd === "string" && obj.cwd.trim()) {
            rawCwd = obj.cwd;
            projectName = sanitizeProjectName(obj.cwd, 1024, { deferPatternRedaction: true });
          }
          if (typeof obj.gitBranch === "string" && obj.gitBranch.trim()) {
            // Preserve enough length without premature pattern mutation so outbound pairing-token scrubbing sees intact tokens first (F1/F2)
            gitBranch = clampRawText(obj.gitBranch, 1024);
          }
          if (typeof obj.requestedModel === "string") model = clampRawText(obj.requestedModel, 1024);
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
          // Emit strictly non-transcript structural telemetry (F1)
          if (obj.message && typeof obj.message === "object") {
            const msg = obj.message as Record<string, unknown>;
            const u = msg.usage as Record<string, number> | undefined;
            if (u) {
              tokensUsed += (u.input_tokens || 0) + (u.output_tokens || 0);
            }
            const role = String(msg.role || obj.type || "");
            const content = msg.content;
            if (typeof content === "string" && content.trim()) {
              steps.push({
                id: `cc-${i}`,
                timestamp: ts,
                kind: role === "user" ? "user" : "assistant",
                label: role === "user" ? "指令" : "回复",
                detail: role === "user" ? "已发送本机指令" : "已返回回复，全文仅留本机",
              });
            } else if (Array.isArray(content)) {
              for (const block of content) {
                if (!block || typeof block !== "object") continue;
                const b = block as Record<string, unknown>;
                if (b.type === "tool_use") {
                  const tName = clampRawText(String(b.name || "tool"), 1024);
                  steps.push({
                    id: `cc-${i}-t`,
                    timestamp: ts,
                    kind: "tool",
                    label: tName,
                    detail: `调用工具 ${tName}`,
                  });
                } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
                  steps.push({
                    id: `cc-${i}-x`,
                    timestamp: ts,
                    kind: role === "user" ? "user" : "assistant",
                    label: role === "user" ? "指令" : "回复",
                    detail: role === "user" ? "已发送本机指令" : "已返回回复，全文仅留本机",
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
              detail: "检测到工具或 Hook 异常，详情仅留本机",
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

      if (excludeExternalIds?.has(rawSessionId) || excludeExternalIds?.has(item.file)) continue;

      const sessionId = `cc:${rawSessionId.slice(0, 24)}`;
      const validCwd = isExistingDirectory(rawCwd) ? rawCwd : undefined;
      if (validCwd) sessionCwds.set(sessionId, validCwd);
      sessionExternalIds.set(sessionId, rawSessionId);
      const safeProject = sanitizePublicProjectName(rawCwd || "", projectName, {
        maxLength: 1024,
        deferUsernameScrub: true,
      });
      const safeTitle = `${safeProject} Claude 会话`;
      const localHints = registerLocalTarget({
        sessionId,
        source: "claude-code",
        cwd: validCwd,
        resumeCmd: `claude --resume ${rawSessionId}`,
        adoptSpec: validCwd
          ? {
              provider: "claude-code",
              externalId: rawSessionId,
              cwd: validCwd,
              title: safeTitle,
            }
          : undefined,
      });

      out.push({
        sessionId,
        source: "claude-code",
        sessionTitle: safeTitle,
        projectName: safeProject,
        gitBranch,
        state,
        controlMode: localHints.canAdopt ? "adoptable" : "observer",
        summary:
          state === "working"
            ? "Claude Code 正在编辑代码或输出回复"
            : state === "thinking"
              ? "Claude Code 正在规划实现步骤"
              : state === "error"
                ? "检测到工具或 Hook 报错，详情仅留本机"
                : "Claude Code 最近活跃会话，当前待命",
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
    { ...CLAUDE_LIVENESS_POLICY, sessionCwds, sessionExternalIds },
    snapshot,
    now,
  ).slice(0, limit);
}
