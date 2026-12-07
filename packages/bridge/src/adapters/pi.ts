import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clampRawText,
  sanitizeProjectName,
  type KanshanSession,
  type SessionTraceStep,
} from "../../../shared/src/index.ts";
import { listDurableJobs } from "../durable-runner.ts";
import { registerLocalTarget } from "../local-actions.ts";
import { sanitizePublicProjectName } from "../runtime/manager.ts";
import { filterLiveSessions, type ProcessSnapshot } from "../runtime-liveness.ts";
import { extractJsonStringField, readBoundedHeadAndTailLines } from "./file-slice.ts";

const PI_CLI_MATCH = {
  cliBins: ["pi"],
  scriptMarkers: ["pi-coding-agent", "@mariozechner/pi"],
  excludeArgs: /--mode\s+rpc/i,
};

export async function fetchPiWorkbenchStatus(
  baseUrl: string,
  timeoutMs = 900,
): Promise<{ online: boolean; runningIds: Set<string> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // Keep the AbortController deadline active through full JSON body consumption so a stalled body never holds the collector lock (F7)
    const resp = await fetch(`${baseUrl}/api/agent/running`, { signal: controller.signal });
    if (!resp.ok) return { online: false, runningIds: new Set() };
    const data = (await resp.json()) as { running?: string[]; sessionIds?: string[] } | string[];
    const list = Array.isArray(data) ? data : data.running ?? data.sessionIds ?? [];
    return { online: true, runningIds: new Set(list.map(String)) };
  } catch {
    return { online: false, runningIds: new Set() };
  } finally {
    clearTimeout(timer);
  }
}

function isExistingDirectory(dir: string | undefined): dir is string {
  if (!dir) return false;
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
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

  // 1. Standalone KanShan Pi Durable SQLite jobs (only running/queued or very recent; structural telemetry only)
  for (const job of listDurableJobs().slice(0, 2)) {
    const isActiveJob = job.status === "running" || job.status === "queued";
    if (!isActiveJob && now - job.updatedAt > maxIdleAgeMs) continue;
    const safeProj = sanitizePublicProjectName(
      job.cwd || "",
      sanitizeProjectName(job.cwd || "kanshan-durable", 1024, { deferPatternRedaction: true }),
      { maxLength: 1024, deferUsernameScrub: true },
    );
    out.push({
      sessionId: `pi-job:${job.id.slice(0, 16)}`,
      source: "pi-durable",
      sessionTitle: `${safeProj} 后台任务`,
      projectName: safeProj,
      state: isActiveJob
        ? "working"
        : job.status === "failed"
          ? "error"
          : job.status === "completed"
            ? "complete"
            : "idle",
      summary: `持久化任务状态：${job.status}`,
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
  const fileSessionExternalIds = new Map<string, string>();
  const alwaysKeepIds = new Set<string>();
  const explicitResumedTokens =
    snapshot && piCliRunning ? snapshot.getExplicitResumedSessionTokens(PI_CLI_MATCH) : null;
  const isExplicitlyResumed = (filePath: string, sidVal: string, uuidVal: string): boolean => {
    if (!explicitResumedTokens || explicitResumedTokens.size === 0) return false;
    let realFilePath = filePath;
    try {
      realFilePath = fs.realpathSync(filePath);
    } catch {
      // keep original path
    }
    for (const tok of explicitResumedTokens) {
      if (
        filePath === tok ||
        realFilePath === tok ||
        sidVal === tok ||
        uuidVal === tok ||
        filePath.includes(tok) ||
        sidVal.includes(tok)
      ) {
        return true;
      }
    }
    return false;
  };

  // Always include transcripts explicitly targeted by a live `pi --session <id>` process even if older than maxIdleAgeMs or beyond the recent slice (F8)
  const scanCap = Math.max(limit * 20, 60);
  const selectedCandidates = candidates.slice(0, scanCap);
  if (explicitResumedTokens && explicitResumedTokens.size > 0 && candidates.length > scanCap) {
    const includedFiles = new Set(selectedCandidates.map((c) => c.file));
    for (const c of candidates.slice(scanCap)) {
      const sid = path.basename(c.file, ".jsonl");
      const uuidTail = sid.split("_").pop() || sid;
      if (!includedFiles.has(c.file) && isExplicitlyResumed(c.file, sid, uuidTail)) {
        selectedCandidates.push(c);
        includedFiles.add(c.file);
      }
    }
  }

  for (const c of selectedCandidates) {
    try {
      const sid = path.basename(c.file, ".jsonl");
      const uuidTail = sid.split("_").pop() || sid;
      if (excludeExternalIds?.has(c.file) || excludeExternalIds?.has(sid) || excludeExternalIds?.has(uuidTail)) {
        continue;
      }
      const isRunning = runningIds.has(sid);
      const isFresh = now - c.mtime <= maxIdleAgeMs;
      const explicitlyResumed = isExplicitlyResumed(c.file, sid, uuidTail);
      // Include a Pi session if Workbench reports it running, a live `pi --session` explicitly targets it,
      // OR a live `pi` CLI process is running with recent activity (F8)
      if (!isRunning && !explicitlyResumed && !(piCliRunning && isFresh)) continue;
      const { headLines: headerLines, tailLines, rawHeadSlice } = readBoundedHeadAndTailLines(c.file, {
        maxHeadLines: 8,
        maxTailLines: 40,
        headBytes: 64 * 1024,
        tailBytes: 128 * 1024,
      });
      let cwd = path.basename(path.dirname(c.file));
      let rawCwd: string | undefined;
      let model = "pi-durable";
      let tokens = 0;
      const steps: SessionTraceStep[] = [];

      // Inspect session header lines first so cwd is recovered even when transcripts exceed 40 lines (F5/R2-4)
      for (const hLine of headerLines) {
        try {
          const obj = JSON.parse(hLine) as Record<string, unknown>;
          if (typeof obj.cwd === "string" && obj.cwd.trim()) {
            cwd = obj.cwd;
            rawCwd = obj.cwd;
          }
          if (typeof obj.modelId === "string" && obj.modelId.trim()) {
            model = clampRawText(obj.modelId, 1024);
          }
        } catch {
          // ignore
        }
      }
      if (!rawCwd && rawHeadSlice) {
        const fallbackCwd = extractJsonStringField(rawHeadSlice, "cwd");
        if (fallbackCwd) {
          cwd = fallbackCwd;
          rawCwd = fallbackCwd;
        }
      }

      for (let i = 0; i < tailLines.length; i++) {
        try {
          const obj = JSON.parse(tailLines[i]) as Record<string, unknown>;
          const ts = typeof obj.timestamp === "string" ? Date.parse(obj.timestamp) || c.mtime : c.mtime;
          if (typeof obj.cwd === "string" && obj.cwd.trim()) {
            cwd = obj.cwd;
            rawCwd = obj.cwd;
          }
          if (typeof obj.modelId === "string" && obj.modelId.trim()) {
            model = clampRawText(obj.modelId, 1024);
          }
          const msg = obj.message as Record<string, unknown> | undefined;
          const usage = (msg?.usage ?? obj.usage) as Record<string, number> | undefined;
          if (usage) {
            tokens += (usage.input || usage.input_tokens || 0) + (usage.output || usage.output_tokens || 0);
          }
          // Emit strictly structural non-transcript telemetry for public cloud sync (F1)
          if (msg && typeof msg.role === "string") {
            const role = msg.role;
            if (role === "user") {
              steps.push({
                id: `pi-${i}`,
                timestamp: ts,
                kind: "user",
                label: "指令",
                detail: "已发送本机指令",
              });
            } else if (role === "toolResult") {
              const tName = clampRawText(String(msg.toolName || "tool"), 1024);
              steps.push({
                id: `pi-${i}`,
                timestamp: ts,
                kind: "tool",
                label: tName,
                detail: `工具 ${tName} 已返回`,
              });
            } else if (role === "assistant") {
              steps.push({
                id: `pi-${i}`,
                timestamp: ts,
                kind: "assistant",
                label: "回复",
                detail: "已返回回复，全文仅留本机",
              });
            }
          }
        } catch {
          // ignore
        }
      }

      const isLive = isRunning || now - c.mtime < 45_000;
      const sessionId = `pi:${sid.slice(0, 24)}`;
      const validCwd = isExistingDirectory(rawCwd) ? rawCwd : undefined;
      if (validCwd) fileSessionCwds.set(sessionId, validCwd);
      fileSessionExternalIds.set(sessionId, `${c.file} ${uuidTail}`);
      if (isRunning) alwaysKeepIds.add(sessionId);
      const safeProject = sanitizePublicProjectName(
        rawCwd || "",
        sanitizeProjectName(cwd, 1024, { deferPatternRedaction: true }),
        {
          maxLength: 1024,
          deferUsernameScrub: true,
        },
      );
      const localHints = registerLocalTarget({
        sessionId,
        source: "pi-durable",
        cwd: validCwd,
        openUrl: piWebOnline ? piWebUrl : undefined,
        appLabel: piWebOnline ? "Pi 工作台" : undefined,
        resumeCmd: `pi --session ${uuidTail}`,
        // Only advertise adoption when a valid local cwd was verified from the session file (F5)
        adoptSpec: validCwd
          ? {
              provider: "pi-durable",
              externalId: c.file,
              cwd: validCwd,
              title: `${safeProject} 会话`,
            }
          : undefined,
      });
      fileSessions.push({
        sessionId,
        source: "pi-durable",
        sessionTitle: `${safeProject} 会话`,
        projectName: safeProject,
        state: isLive ? "working" : "idle",
        controlMode: localHints.canAdopt ? "adoptable" : "observer",
        summary: isLive
          ? "Pi Durable 持久化会话正在运行"
          : "Pi Durable 会话已落盘，随时可恢复",
        tokensUsed: Math.max(tokens, tailLines.length * 320),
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
      sessionExternalIds: fileSessionExternalIds,
    },
    snapshot,
    now,
  );
  return [...out, ...liveFiles].slice(0, limit);
}
