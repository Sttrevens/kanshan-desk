import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  isOpaqueId,
  redactText,
  sanitizeProjectName,
  type KanshanSession,
  type SessionTraceStep,
} from "../../../shared/src/index.ts";
import { registerLocalTarget } from "../local-actions.ts";
import { filterLiveSessions, type ProcessSnapshot } from "../runtime-liveness.ts";

const CODEX_DESKTOP_POLICY = {
  kind: "desktop_app" as const,
  match: { appBundles: ["ChatGPT", "Codex"] },
};

const CODEX_CLI_POLICY = {
  kind: "cli" as const,
  match: {
    cliBins: ["codex"],
    excludeArgs: /ChatGPT\.app|app-server|codex-code-mode-host/i,
  },
};

function extractCodexSteps(rolloutPath: string | undefined, fallbackTs: number): {
  steps: SessionTraceStep[];
  lastSummary?: string;
  hasError: boolean;
} {
  if (!rolloutPath || !fs.existsSync(rolloutPath)) return { steps: [], hasError: false };
  const steps: SessionTraceStep[] = [];
  let hasError = false;
  let lastSummary: string | undefined;

  try {
    const raw = fs.readFileSync(rolloutPath, "utf8");
    const lines = raw.split(/\r?\n/).filter(Boolean).slice(-60);
    for (let i = 0; i < lines.length; i++) {
      try {
        const obj = JSON.parse(lines[i]) as {
          timestamp?: string;
          type?: string;
          payload?: Record<string, unknown>;
        };
        const ts = obj.timestamp ? Date.parse(obj.timestamp) || fallbackTs : fallbackTs;
        const p = obj.payload ?? {};
        const pType = String(p.type || "");

        if (obj.type === "response_item" && pType === "function_call") {
          const toolName = redactText(String(p.name || "tool"), 22);
          let argSnippet = "";
          if (typeof p.arguments === "string") {
            try {
              const parsedArgs = JSON.parse(p.arguments) as Record<string, unknown>;
              const cmd = parsedArgs.cmd || parsedArgs.command || parsedArgs.path || parsedArgs.file_path;
              if (typeof cmd === "string") argSnippet = redactText(cmd, 80);
            } catch {
              argSnippet = redactText(p.arguments, 70);
            }
          }
          const detail = argSnippet ? `${toolName}: ${argSnippet}` : `调用工具 ${toolName}`;
          steps.push({ id: `cx-${i}`, timestamp: ts, kind: "tool", label: toolName, detail });
          lastSummary = detail;
        } else if (obj.type === "response_item" && pType === "message") {
          const role = String(p.role || "");
          if (role !== "user" && role !== "assistant") continue;
          const content = Array.isArray(p.content) ? p.content : [];
          const textPart = content
            .map((c: unknown) => (c && typeof c === "object" ? String((c as Record<string, unknown>).text || "") : ""))
            .filter(Boolean)
            .join(" ")
            .trim();
          if (!textPart || textPart.startsWith("<")) continue;
          const clean = redactText(textPart, 100);
          steps.push({
            id: `cx-${i}`,
            timestamp: ts,
            kind: role === "user" ? "user" : "assistant",
            label: role === "user" ? "指令" : "回复",
            detail: clean,
          });
          if (role === "assistant") lastSummary = clean;
        } else if (obj.type === "event_msg" && pType === "turn_aborted") {
          hasError = true;
          steps.push({
            id: `cx-${i}`,
            timestamp: ts,
            kind: "error",
            label: "中断",
            detail: "上一轮执行被中断或异常结束",
          });
        }
      } catch {
        // skip malformed line
      }
    }
  } catch {
    // ignore unreadable rollout
  }

  return { steps: steps.slice(-7), lastSummary, hasError };
}

export function collectCodexSessions(
  now = Date.now(),
  limit = 2,
  snapshot: ProcessSnapshot | null = null,
  excludeExternalIds?: Set<string>,
): KanshanSession[] {
  const desktopAlive = !snapshot || snapshot.isRuntimeAlive(CODEX_DESKTOP_POLICY.match);
  const cliAlive = !snapshot || snapshot.isRuntimeAlive(CODEX_CLI_POLICY.match);
  if (!desktopAlive && !cliAlive) return [];

  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const dbPath = path.join(codexHome, "state_5.sqlite");
  if (!fs.existsSync(dbPath)) return [];

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    const cols = new Set(
      (db.prepare("PRAGMA table_info(threads)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    const selectParts = [
      "id",
      "title",
      "cwd",
      "tokens_used",
      "updated_at_ms",
      "created_at_ms",
      "model",
      cols.has("rollout_path") ? "rollout_path" : "NULL AS rollout_path",
      cols.has("git_branch") ? "git_branch" : "NULL AS git_branch",
      cols.has("first_user_message") ? "first_user_message" : "NULL AS first_user_message",
      cols.has("originator") ? "originator" : "NULL AS originator",
      cols.has("thread_source") ? "thread_source" : "NULL AS thread_source",
      cols.has("source") ? "source" : "NULL AS source",
    ];
    const whereSubagent = [
      cols.has("thread_source") ? "AND COALESCE(thread_source, 'user') != 'subagent'" : "",
      cols.has("source") ? "AND COALESCE(source, '') NOT LIKE '%subagent%'" : "",
    ]
      .filter(Boolean)
      .join(" ");
    const rows = db
      .prepare(
        `SELECT ${selectParts.join(", ")}
         FROM threads
         WHERE COALESCE(archived, 0) = 0 ${whereSubagent}
         ORDER BY COALESCE(updated_at_ms, updated_at * 1000) DESC
         LIMIT ?`,
      )
      .all(Math.max(limit * 3, 6)) as Array<{
      id: string;
      title?: string;
      cwd?: string;
      tokens_used?: number;
      updated_at_ms?: number;
      created_at_ms?: number;
      model?: string;
      rollout_path?: string;
      git_branch?: string;
      first_user_message?: string;
      originator?: string;
      thread_source?: string;
      source?: string;
    }>;

    const desktopSessions: KanshanSession[] = [];
    const cliSessions: KanshanSession[] = [];
    const cliCwds = new Map<string, string>();

    for (let idx = 0; idx < rows.length; idx++) {
      const row = rows[idx];
      const rawId = String(row.id).trim();
      if (excludeExternalIds?.has(rawId)) continue;
      const updatedAt = Number(row.updated_at_ms) || now;
      const ageMs = now - updatedAt;
      const projectName = sanitizeProjectName(row.cwd || "codex-workspace");
      const rawTitle = String(row.title ?? "").trim();
      const sessionTitle =
        !rawTitle || isOpaqueId(rawTitle) ? `${projectName} 会话` : redactText(rawTitle, 36);
      const sessionId = `codex:${String(row.id).slice(0, 24)}`;

      const src = String(row.source || "").toLowerCase();
      const orig = String(row.originator || "").toLowerCase();
      // Threads originated by kanshan-desk's own managed app-server are owned by ManagedRuntimeManager, never passive ghosts
      if (orig === "kanshan-desk") continue;
      const isCliOrExec = src === "cli" || src === "exec" || orig === "codex_exec" || orig === "codex_cli_rs";
      const isDesktopOrigin = !isCliOrExec && (orig.includes("desktop") || src === "vscode");

      if (isDesktopOrigin && !desktopAlive) continue;
      if (!isDesktopOrigin && !cliAlive) continue;

      const rollout = extractCodexSteps(row.rollout_path || undefined, updatedAt);
      let state: KanshanSession["state"] =
        ageMs < 45_000 ? "working" : ageMs < 5 * 60_000 ? "thinking" : "idle";
      if (rollout.hasError && ageMs < 120_000) state = "error";

      const currentTask = row.first_user_message
        ? redactText(String(row.first_user_message), 110)
        : sessionTitle;

      const validCwd = row.cwd && fs.existsSync(row.cwd) ? row.cwd : undefined;
      if (!isDesktopOrigin && validCwd) cliCwds.set(sessionId, validCwd);

      const localHints = registerLocalTarget({
        sessionId,
        source: "codex",
        cwd: validCwd,
        // Verified Codex Desktop deep link: codex://threads/<thread_id> (validated against installed Info.plist schemes at runtime!)
        // CLI/TUI sessions (source === 'cli' | 'exec') keep sessionUrl undefined so Terminal resume stays primary.
        sessionUrl: isDesktopOrigin ? `codex://threads/${encodeURIComponent(rawId)}` : undefined,
        sessionUrlLabel: "Codex GUI",
        resumeCmd: `codex resume ${rawId}`,
        adoptSpec: {
          provider: "codex",
          externalId: rawId,
          cwd: validCwd,
          title: sessionTitle,
        },
      });

      const recentSteps =
        rollout.steps.length > 0
          ? rollout.steps
          : [
              {
                id: "cx-init",
                timestamp: updatedAt,
                kind: "user" as const,
                label: "任务",
                detail: currentTask,
              },
            ];

      const session: KanshanSession = {
        sessionId,
        source: "codex",
        sessionTitle,
        projectName,
        gitBranch: row.git_branch ? redactText(row.git_branch, 36) : undefined,
        currentTask,
        state,
        controlMode: localHints.canAdopt ? "adoptable" : "observer",
        summary:
          rollout.lastSummary ||
          (state === "working"
            ? "Codex 正在执行命令或修改代码"
            : state === "thinking"
              ? "Codex 刚更新了一轮推演"
              : "Codex 最近活跃会话，当前待命"),
        tokensUsed: Math.max(0, Number(row.tokens_used) || 0),
        completedTasks: ageMs > 120_000 ? 1 : 0,
        rescuedErrors: 0,
        model: row.model ? redactText(row.model, 32) : "codex",
        deskIndex: idx,
        startedAt: Number(row.created_at_ms) || updatedAt,
        updatedAt,
        recentSteps,
        localHints,
        isDemo: false,
      };
      if (isDesktopOrigin) desktopSessions.push(session);
      else cliSessions.push(session);
    }

    const liveDesktop = filterLiveSessions(desktopSessions, CODEX_DESKTOP_POLICY, snapshot, now);
    const liveCli = filterLiveSessions(
      cliSessions,
      { ...CODEX_CLI_POLICY, sessionCwds: cliCwds },
      snapshot,
      now,
    );
    return [...liveDesktop, ...liveCli]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}
