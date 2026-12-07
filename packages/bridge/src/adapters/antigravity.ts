import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clampRawText,
  type KanshanSession,
  type SessionTraceStep,
} from "../../../shared/src/index.ts";
import { registerLocalTarget } from "../local-actions.ts";
import { filterLiveSessions, type ProcessSnapshot } from "../runtime-liveness.ts";

const ANTIGRAVITY_LIVENESS_POLICY = {
  kind: "desktop_app" as const,
  match: { appBundles: ["Antigravity"] },
};

export function collectAntigravitySessions(
  now = Date.now(),
  limit = 2,
  snapshot: ProcessSnapshot | null = null,
  excludeExternalIds?: Set<string>,
): KanshanSession[] {
  if (snapshot && !snapshot.isRuntimeAlive(ANTIGRAVITY_LIVENESS_POLICY.match)) {
    return [];
  }
  const brainDir = path.join(os.homedir(), ".gemini", "antigravity", "brain");
  if (!fs.existsSync(brainDir)) return [];

  const candidates: Array<{ file: string; convId: string; mtime: number }> = [];
  try {
    for (const convId of fs.readdirSync(brainDir)) {
      const fp = path.join(brainDir, convId, ".system_generated", "logs", "transcript.jsonl");
      if (!fs.existsSync(fp)) continue;
      try {
        const st = fs.statSync(fp);
        candidates.push({ file: fp, convId, mtime: st.mtimeMs });
      } catch {
        // ignore
      }
    }
  } catch {
    return [];
  }

  candidates.sort((a, b) => b.mtime - a.mtime);
  // Exclude managed or retired conversations BEFORE applying the candidate limit so passive sessions remain visible (F11)
  const eligible = excludeExternalIds
    ? candidates.filter((item) => !excludeExternalIds.has(item.convId))
    : candidates;
  const out: KanshanSession[] = [];

  for (const item of eligible.slice(0, limit)) {
    try {
      const lines = fs
        .readFileSync(item.file, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-50);

      let tokensUsed = 0;
      let model = "antigravity";
      let lastType = "";
      let hasToolCalls = false;
      let hasError = false;
      const steps: SessionTraceStep[] = [];

      for (let i = 0; i < lines.length; i++) {
        try {
          const obj = JSON.parse(lines[i]) as Record<string, unknown>;
          const ts =
            typeof obj.created_at === "string"
              ? Date.parse(obj.created_at) || item.mtime
              : item.mtime;
          tokensUsed +=
            (Number(obj.input_tokens) || 0) + (Number(obj.output_tokens) || 0);
          if (typeof obj.model === "string" && obj.model) model = clampRawText(obj.model, 1024);
          const stepType = String(obj.type || "");
          if (stepType) lastType = stepType;

          // Strictly non-transcript structural telemetry (F1)
          if (stepType === "USER_INPUT") {
            steps.push({ id: `agy-${i}`, timestamp: ts, kind: "user", label: "指令", detail: "已发送本机指令" });
          } else if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
            hasToolCalls = true;
            const first = obj.tool_calls[0] as Record<string, unknown>;
            const tName = clampRawText(String(first?.name || "tool"), 1024);
            steps.push({ id: `agy-${i}`, timestamp: ts, kind: "tool", label: tName, detail: `调用工具 ${tName}` });
          } else if (stepType === "PLANNER_RESPONSE") {
            steps.push({ id: `agy-${i}`, timestamp: ts, kind: "assistant", label: "进展", detail: "已返回回复，全文仅留本机" });
          } else if (String(obj.status || "").toLowerCase().includes("error")) {
            hasError = true;
            steps.push({
              id: `agy-${i}`,
              timestamp: ts,
              kind: "error",
              label: "报错",
              detail: "工具调用返回异常，详情仅留本机",
            });
          }
        } catch {
          // ignore
        }
      }

      const ageMs = now - item.mtime;
      let state: KanshanSession["state"] = "idle";
      if (hasError && ageMs < 180_000) state = "error";
      else if (ageMs < 45_000) state = hasToolCalls ? "tool" : "working";
      else if (ageMs < 3 * 60_000) state = "thinking";

      if (excludeExternalIds?.has(item.convId)) continue;
      const sessionId = `agy:${item.convId.slice(0, 20)}`;
      const safeTitle = `Antigravity ${item.convId.slice(0, 6)}`;
      const localHints = registerLocalTarget({
        sessionId,
        source: "antigravity",
        appName: "Antigravity",
        appLabel: "Antigravity",
      });

      out.push({
        sessionId,
        source: "antigravity",
        sessionTitle: safeTitle,
        projectName: "antigravity-agent",
        state,
        controlMode: "observer",
        summary:
          state === "tool"
            ? "Antigravity 正在编排多工具调用"
            : state === "working"
              ? `Antigravity 正在生成执行结果（${lastType || "active"}）`
              : state === "thinking"
                ? "Antigravity 正在规划下一步"
                : "Antigravity 最近活跃会话，当前待命",
        tokensUsed: Math.max(tokensUsed, lines.length * 480),
        completedTasks: state === "idle" ? 1 : 0,
        rescuedErrors: 0,
        model,
        deskIndex: out.length,
        startedAt: item.mtime - 300_000,
        updatedAt: item.mtime,
        recentSteps: steps.slice(-7),
        localHints,
        isDemo: false,
      });
    } catch {
      // ignore
    }
  }

  return filterLiveSessions(out, ANTIGRAVITY_LIVENESS_POLICY, snapshot, now).slice(0, limit);
}
