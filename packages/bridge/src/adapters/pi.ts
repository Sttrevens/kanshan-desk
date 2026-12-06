import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  redactText,
  sanitizeProjectName,
  type KanshanSession,
  type SessionTraceStep,
} from "../../../shared/src/index.ts";
import { listDurableJobs } from "../durable-runner.ts";
import { registerLocalTarget } from "../local-actions.ts";
import { filterLiveSessions, type ProcessSnapshot } from "../runtime-liveness.ts";

const PI_CLI_MATCH = {
  cliBins: ["pi"],
  scriptMarkers: ["pi-coding-agent", "@mariozechner/pi"],
  excludeArgs: /--mode\s+rpc/i,
};

async function fetchPiWorkbenchStatus(baseUrl: string): Promise<{ online: boolean; runningIds: Set<string> }> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 900);
    const resp = await fetch(`${baseUrl}/api/agent/running`, { signal: controller.signal });
    clearTimeout(timer);
    if (!resp.ok) return { online: false, runningIds: new Set() };
    const data = (await resp.json()) as { running?: string[]; sessionIds?: string[] } | string[];
    const list = Array.isArray(data) ? data : data.running ?? data.sessionIds ?? [];
    return { online: true, runningIds: new Set(list.map(String)) };
  } catch {
    return { online: false, runningIds: new Set() };
  }
}

export async function collectPiDurableSessions(
  now = Date.now(),
  limit = 2,
  maxIdleAgeMs = 15 * 60_000,
  snapshot: ProcessSnapshot | null = null,
  excludeExternalIds?: Set<string>,
): Promise<KanshanSession[]> {
  const out: KanshanSession[] = [];

  // 1. Standalone KanShan Pi Durable SQLite jobs (only running/queued or very recent)
  for (const job of listDurableJobs().slice(0, 2)) {
    const isActiveJob = job.status === "running" || job.status === "queued";
    if (!isActiveJob && now - job.updatedAt > maxIdleAgeMs) continue;
    out.push({
      sessionId: `pi-job:${job.id.slice(0, 16)}`,
      source: "pi-durable",
      sessionTitle: redactText(job.title || "Pi Durable 后台任务", 36),
      projectName: sanitizeProjectName(job.cwd || "kanshan-durable"),
      state: isActiveJob
        ? "working"
        : job.status === "failed"
          ? "error"
          : job.status === "completed"
            ? "complete"
            : "idle",
      summary: redactText(job.summary || `持久化任务状态：${job.status}`, 100),
      tokensUsed: job.tokensUsed,
      completedTasks: job.status === "completed" ? 1 : 0,
      rescuedErrors: 0,
      model: "pi-durable",
      deskIndex: out.length,
      startedAt: job.createdAt,
      updatedAt: job.updatedAt,
      isDemo: false,
    });
  }

  // 2. Local Pi Agent / 4D Games Work sessions (only active/online sessions — never ghost offline ones!)
  const piWebUrl = process.env.PI_WORKBENCH_URL || "http://127.0.0.1:30141";
  const { online: piWebOnline, runningIds } = await fetchPiWorkbenchStatus(piWebUrl);
  const piCliRunning = !snapshot || snapshot.isRuntimeAlive(PI_CLI_MATCH);
  if (!piWebOnline && !piCliRunning) return out.slice(0, limit);
  const piRoot = path.join(os.homedir(), ".pi", "agent", "sessions");
  if (!fs.existsSync(piRoot)) return out.slice(0, limit);

  const candidates: Array<{ file: string; mtime: number }> = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 2) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) walk(fp, depth + 1);
      else if (e.name.endsWith(".jsonl")) {
        try {
          candidates.push({ file: fp, mtime: fs.statSync(fp).mtimeMs });
        } catch {
          // ignore
        }
      }
    }
  };
  walk(piRoot, 0);
  candidates.sort((a, b) => b.mtime - a.mtime);

  const fileSessions: KanshanSession[] = [];
  const fileSessionCwds = new Map<string, string>();
  const alwaysKeepIds = new Set<string>();

  for (const c of candidates.slice(0, Math.max(limit * 3, 6))) {
    try {
      const sid = path.basename(c.file, ".jsonl");
      const uuidTail = sid.split("_").pop() || sid;
      if (excludeExternalIds?.has(c.file) || excludeExternalIds?.has(sid) || excludeExternalIds?.has(uuidTail)) {
        continue;
      }
      const isRunning = runningIds.has(sid);
      const isFresh = now - c.mtime <= maxIdleAgeMs;
      // Only include a Pi session if Workbench reports it running OR a live `pi` CLI process is running with recent activity
      if (!isRunning && !(piCliRunning && isFresh)) continue;
      const lines = fs.readFileSync(c.file, "utf8").split(/\r?\n/).filter(Boolean).slice(-40);
      let cwd = path.basename(path.dirname(c.file));
      let rawCwd: string | undefined;
      let model = "pi-durable";
      let tokens = 0;
      let currentTask: string | undefined;
      let lastSummary: string | undefined;
      const steps: SessionTraceStep[] = [];

      for (let i = 0; i < lines.length; i++) {
        try {
          const obj = JSON.parse(lines[i]) as Record<string, unknown>;
          const ts = typeof obj.timestamp === "string" ? Date.parse(obj.timestamp) || c.mtime : c.mtime;
          if (typeof obj.cwd === "string") {
            cwd = obj.cwd;
            rawCwd = obj.cwd;
          }
          if (typeof obj.modelId === "string") model = redactText(obj.modelId, 32);
          const msg = obj.message as Record<string, unknown> | undefined;
          const usage = (msg?.usage ?? obj.usage) as Record<string, number> | undefined;
          if (usage) {
            tokens += (usage.input || usage.input_tokens || 0) + (usage.output || usage.output_tokens || 0);
          }
          if (msg && typeof msg.role === "string") {
            const role = msg.role;
            const content = msg.content;
            const textStr =
              typeof content === "string"
                ? content
                : Array.isArray(content)
                  ? content
                      .map((b: unknown) =>
                        b && typeof b === "object"
                          ? String(
                              (b as Record<string, unknown>).text ||
                                (b as Record<string, unknown>).name ||
                                "",
                            )
                          : "",
                      )
                      .filter(Boolean)
                      .join(" ")
                  : "";
            if (textStr.trim()) {
              const clean = redactText(textStr, 100);
              if (role === "user") currentTask = clean;
              if (role === "assistant") lastSummary = clean;
              steps.push({
                id: `pi-${i}`,
                timestamp: ts,
                kind:
                  role === "user"
                    ? "user"
                    : role === "toolResult"
                      ? "tool"
                      : "assistant",
                label:
                  role === "user"
                    ? "指令"
                    : role === "toolResult"
                      ? redactText(String(msg.toolName || "tool"), 18)
                      : "回复",
                detail: clean,
              });
            }
          }
        } catch {
          // ignore
        }
      }

      const isLive = isRunning || now - c.mtime < 45_000;
      const sessionId = `pi:${sid.slice(0, 24)}`;
      const validCwd = rawCwd && fs.existsSync(rawCwd) ? rawCwd : undefined;
      if (validCwd) fileSessionCwds.set(sessionId, validCwd);
      if (isRunning) alwaysKeepIds.add(sessionId);
      const localHints = registerLocalTarget({
        sessionId,
        source: "pi-durable",
        cwd: validCwd,
        openUrl: piWebOnline ? piWebUrl : undefined,
        appLabel: piWebOnline ? "Pi 工作台" : undefined,
        resumeCmd: `pi --session ${uuidTail}`,
        adoptSpec: {
          provider: "pi-durable",
          externalId: c.file,
          cwd: validCwd,
          title: `${sanitizeProjectName(cwd)} 会话`,
        },
      });
      fileSessions.push({
        sessionId,
        source: "pi-durable",
        sessionTitle: `${sanitizeProjectName(cwd)} 会话`,
        projectName: sanitizeProjectName(cwd),
        currentTask,
        state: isLive ? "working" : "idle",
        controlMode: localHints.canAdopt ? "adoptable" : "observer",
        summary:
          lastSummary ||
          (isLive
            ? "Pi Durable 持久化会话正在运行"
            : "Pi Durable 会话已落盘，随时可恢复"),
        tokensUsed: Math.max(tokens, lines.length * 320),
        completedTasks: isLive ? 0 : 1,
        rescuedErrors: 0,
        model,
        deskIndex: out.length + fileSessions.length,
        startedAt: c.mtime - 300_000,
        updatedAt: c.mtime,
        recentSteps: steps.slice(-7),
        localHints,
        isDemo: false,
      });
    } catch {
      // ignore
    }
  }

  const liveFiles = filterLiveSessions(
    fileSessions,
    {
      kind: "cli",
      match: PI_CLI_MATCH,
      activeWindowMs: maxIdleAgeMs,
      extraLive: piWebOnline,
      alwaysKeepIds,
      sessionCwds: fileSessionCwds,
    },
    snapshot,
    now,
  );
  return [...out, ...liveFiles].slice(0, limit);
}
