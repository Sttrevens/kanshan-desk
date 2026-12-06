import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactText, type KanshanSession } from "../../../shared/src/index.ts";

export function collectAntigravitySessions(now = Date.now(), limit = 2): KanshanSession[] {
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

      for (const line of lines) {
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          tokensUsed +=
            (Number(obj.input_tokens) || 0) + (Number(obj.output_tokens) || 0);
          if (typeof obj.model === "string" && obj.model) model = redactText(obj.model, 32);
          if (typeof obj.type === "string") lastType = obj.type;
          if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) hasToolCalls = true;
          if (String(obj.status || "").toLowerCase().includes("error")) hasError = true;
        } catch {
          // ignore
        }
      }

      const ageMs = now - item.mtime;
      let state: KanshanSession["state"] = "idle";
      if (hasError && ageMs < 180_000) state = "error";
      else if (ageMs < 45_000) state = hasToolCalls ? "tool" : "working";
      else if (ageMs < 3 * 60_000) state = "thinking";

      out.push({
        sessionId: `agy:${item.convId.slice(0, 20)}`,
        source: "antigravity",
        sessionTitle: `Antigravity ${item.convId.slice(0, 6)}`,
        projectName: "antigravity-agent",
        state,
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
        isDemo: false,
      });
    } catch {
      // ignore
    }
  }

  return out;
}
