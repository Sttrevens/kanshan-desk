import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  redactText,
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
  const out: KanshanSession[] = [];

  for (const item of candidates.slice(0, limit)) {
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
      let currentTask: string | undefined;
      let lastSummary: string | undefined;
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
          if (typeof obj.model === "string" && obj.model) model = redactText(obj.model, 32);
          const stepType = String(obj.type || "");
          if (stepType) lastType = stepType;
          const content =
            typeof obj.content === "string"
              ? obj.content.trim()
              : obj.content && typeof obj.content === "object"
                ? JSON.stringify(obj.content)
                : "";

          if (stepType === "USER_INPUT" && content) {
            const stripped = content
              .replace(/<\/?USER_REQUEST>/gi, " ")
              .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ")
              .replace(/@\[[^\]]+\]/g, " ")
              .replace(/\s+/g, " ")
              .trim();
            if (!stripped) continue;
            const clean = redactText(stripped, 100);
            currentTask = clean;
            steps.push({ id: `agy-${i}`, timestamp: ts, kind: "user", label: "指令", detail: clean });
          } else if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
            hasToolCalls = true;
            const first = obj.tool_calls[0] as Record<string, unknown>;
            const tName = redactText(String(first?.name || "tool"), 22);
            const detail = `调用 ${tName}`;
            steps.push({ id: `agy-${i}`, timestamp: ts, kind: "tool", label: tName, detail });
            lastSummary = detail;
          } else if (stepType === "PLANNER_RESPONSE" && content) {
            const clean = redactText(content, 100);
            steps.push({ id: `agy-${i}`, timestamp: ts, kind: "assistant", label: "进展", detail: clean });
            lastSummary = clean;
          } else if (String(obj.status || "").toLowerCase().includes("error")) {
            hasError = true;
            steps.push({
              id: `agy-${i}`,
              timestamp: ts,
              kind: "error",
              label: "报错",
              detail: redactText(content || "工具调用返回错误", 100),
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
      const localHints = registerLocalTarget({
        sessionId,
        source: "antigravity",
        appName: "Antigravity",
        appLabel: "Antigravity",
        adoptSpec: {
          provider: "antigravity",
          externalId: item.convId,
          title: currentTask ? redactText(currentTask, 28) : `Antigravity ${item.convId.slice(0, 6)}`,
        },
      });

      out.push({
        sessionId,
        source: "antigravity",
        sessionTitle: currentTask ? redactText(currentTask, 28) : `Antigravity ${item.convId.slice(0, 6)}`,
        projectName: "antigravity-agent",
        currentTask,
        state,
        controlMode: localHints.canAdopt ? "adoptable" : "observer",
        summary:
          lastSummary ||
          (state === "tool"
            ? "Antigravity 正在编排多工具调用"
            : state === "working"
              ? `Antigravity 正在生成执行结果（${lastType || "active"}）`
              : state === "thinking"
                ? "Antigravity 正在规划下一步"
                : "Antigravity 最近活跃会话，当前待命"),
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
