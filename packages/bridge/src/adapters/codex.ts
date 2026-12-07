import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  clampRawText,
  isOpaqueId,
  sanitizeProjectName,
  type KanshanSession,
  type SessionTraceStep,
} from "../../../shared/src/index.ts";
import { registerLocalTarget } from "../local-actions.ts";
import { sanitizePublicProjectName } from "../runtime/manager.ts";
import { filterLiveSessions, type ProcessSnapshot } from "../runtime-liveness.ts";
import { readBoundedHeadAndTailLines } from "./file-slice.ts";

const CODEX_DESKTOP_POLICY = {
  kind: "desktop_app" as const,
  match: { appBundles: ["ChatGPT", "Codex"] },
};

const CODEX_CLI_POLICY = {
  kind: "cli" as const,
  match: {
    cliBins: ["codex"],
    excludeArgs: /ChatGPT\.app|app-server|exec-server|codex-code-mode-host/i,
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
    const { tailLines: lines } = readBoundedHeadAndTailLines(rolloutPath, {
      maxHeadLines: 0,
      maxTailLines: 60,
      headBytes: 0,
      tailBytes: 128 * 1024,
    });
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
          // Preserve up to 1024 chars without premature pattern mutation so outbound sanitizer scrubs full pairing tokens first (F1/F2)
          const toolName = clampRawText(String(p.name || "tool"), 1024);
          steps.push({ id: `cx-${i}`, timestamp: ts, kind: "tool", label: toolName, detail: `调用工具 ${toolName}` });
        } else if (obj.type === "response_item" && pType === "message") {
          const role = String(p.role || "");
          if (role !== "user" && role !== "assistant") continue;
          steps.push({
            id: `cx-${i}`,
            timestamp: ts,
            kind: role === "user" ? "user" : "assistant",
            label: role === "user" ? "指令" : "回复",
            detail: role === "user" ? "已发送本机指令" : "已返回回复，全文仅留本机",
          });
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
      .all(Math.max(limit * 20, 60)) as Array<{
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
    const cliExternalIds = new Map<string, string>();
    const liveCliCount = snapshot && cliAlive ? snapshot.countMatchingProcesses(CODEX_CLI_POLICY.match) : 0;
    const liveCliCwdCounts = snapshot && cliAlive ? snapshot.getMatchingCwdCounts(CODEX_CLI_POLICY.match) : null;
    const resolvedCliCwdCount = liveCliCwdCounts
      ? Array.from(liveCliCwdCounts.values()).reduce((sum, count) => sum + count, 0)
      : 0;
    // Only apply strict CWD prefiltering before rollout reads when EVERY live CLI process has a resolved CWD;
    // partial CWD snapshots must leave other projects' fresh sessions eligible for the unresolved process slots (F7).
    const hasExhaustiveCliCwds = Boolean(
      liveCliCwdCounts && liveCliCwdCounts.size > 0 && liveCliCount > 0 && resolvedCliCwdCount >= liveCliCount,
    );
    const explicitResumedTokens =
      snapshot && cliAlive ? snapshot.getExplicitResumedSessionTokens(CODEX_CLI_POLICY.match) : null;
    const isRowExplicitlyResumed = (threadId: string): boolean => {
      if (!explicitResumedTokens || explicitResumedTokens.size === 0) return false;
      for (const tok of explicitResumedTokens) {
        if (threadId === tok || threadId.includes(tok)) return true;
      }
      return false;
    };
    if (explicitResumedTokens && explicitResumedTokens.size > 0) {
      const seenRowIds = new Set(rows.map((r) => String(r.id).trim()));
      const byIdStmt = db.prepare(
        `SELECT ${selectParts.join(", ")}
         FROM threads
         WHERE id = ? AND COALESCE(archived, 0) = 0 ${whereSubagent}
         LIMIT 1`,
      );
      for (const tok of explicitResumedTokens) {
        if (seenRowIds.has(tok)) continue;
        const hit = byIdStmt.get(tok) as (typeof rows)[number] | undefined;
        if (hit && hit.id && !seenRowIds.has(String(hit.id).trim())) {
          rows.push(hit);
          seenRowIds.add(String(hit.id).trim());
        }
      }
    }
    const cliActiveWindowMs = 30 * 60_000;
    const desktopStandbyWindowMs = 12 * 60 * 60_000;

    for (let idx = 0; idx < rows.length; idx++) {
      const row = rows[idx];
      const rawId = String(row.id).trim();
      if (
        excludeExternalIds?.has(rawId) ||
        (row.rollout_path && excludeExternalIds?.has(row.rollout_path))
      ) {
        continue;
      }
      const updatedAt = Number(row.updated_at_ms) || now;
      const ageMs = now - updatedAt;

      const src = String(row.source || "").toLowerCase();
      const orig = String(row.originator || "").toLowerCase();
      // Threads originated by kanshan-desk's own managed app-server are owned by ManagedRuntimeManager, never passive ghosts
      if (orig === "kanshan-desk") continue;
      const isCliOrExec = src === "cli" || src === "exec" || orig === "codex_exec" || orig === "codex_cli_rs";
      // Third-party `codex app-server` clients (e.g. one-shot probes/scripts) also record `source = "vscode"`.
      // Only classify a thread as Desktop/IDE-owned when originator is Desktop/VSCode/Codex (or legacy null originator).
      const isDesktopOrigin =
        !isCliOrExec &&
        (orig.includes("desktop") ||
          (src === "vscode" && (!orig || orig.includes("vscode") || orig.includes("codex"))));
      // If a live CLI `codex resume <id>` process explicitly names this thread, route it into CLI liveness
      // even when the thread originally started in Desktop and the Desktop app is now closed (F6).
      const explicitlyResumedByCli = isRowExplicitlyResumed(rawId);
      const routeAsDesktop = isDesktopOrigin && !explicitlyResumedByCli;

      if (routeAsDesktop && !desktopAlive) continue;
      if (!routeAsDesktop && !cliAlive) continue;

      // Pre-filter stale or non-matching-cwd rows BEFORE reading rollout files from disk (F12),
      // while NEVER dropping threads explicitly named by a live `codex resume <id>` process (F6).
      const validCwd = isExistingDirectory(row.cwd) ? row.cwd : undefined;
      if (!routeAsDesktop && snapshot && !explicitlyResumedByCli) {
        if (ageMs > cliActiveWindowMs) continue;
        if (hasExhaustiveCliCwds && liveCliCwdCounts) {
          let norm = "";
          if (validCwd) {
            try {
              norm = fs.realpathSync(validCwd);
            } catch {
              norm = path.resolve(validCwd);
            }
          }
          if (!norm || !liveCliCwdCounts.has(norm)) continue;
        }
      } else if (routeAsDesktop && snapshot && ageMs > desktopStandbyWindowMs) {
        continue;
      }

      const projectName = sanitizePublicProjectName(
        row.cwd || "",
        sanitizeProjectName(row.cwd || "codex-workspace", 1024, { deferPatternRedaction: true }),
        { maxLength: 1024, deferUsernameScrub: true },
      );
      // Never export raw threads.title (which Codex populates from the first user prompt) into public room telemetry (F1)
      const sessionTitle = `${projectName} Codex 会话`;
      const sessionId = `codex:${String(row.id).slice(0, 24)}`;

      const rollout = extractCodexSteps(row.rollout_path || undefined, updatedAt);
      let state: KanshanSession["state"] =
        ageMs < 45_000 ? "working" : ageMs < 5 * 60_000 ? "thinking" : "idle";
      if (rollout.hasError && ageMs < 120_000) state = "error";

      if (!routeAsDesktop && validCwd) cliCwds.set(sessionId, validCwd);
      if (!routeAsDesktop) cliExternalIds.set(sessionId, rawId);

      const localHints = registerLocalTarget({
        sessionId,
        source: "codex",
        cwd: validCwd,
        // Verified Codex Desktop deep link: codex://threads/<thread_id> (validated against installed Info.plist schemes at runtime!)
        // CLI/TUI sessions (source === 'cli' | 'exec') keep sessionUrl undefined so Terminal resume stays primary.
        sessionUrl: isDesktopOrigin ? `codex://threads/${encodeURIComponent(rawId)}` : undefined,
        sessionUrlLabel: "Codex GUI",
        resumeCmd: `codex resume ${rawId}`,
        adoptSpec: validCwd
          ? {
              provider: "codex",
              externalId: rawId,
              cwd: validCwd,
              title: sessionTitle,
            }
          : undefined,
      });

      const recentSteps =
        rollout.steps.length > 0
          ? rollout.steps
          : [
              {
                id: "cx-init",
                timestamp: updatedAt,
                kind: "info" as const,
                label: "会话",
                detail: "本机 Codex 会话已连接，对话全文仅留本机",
              },
            ];

      const session: KanshanSession = {
        sessionId,
        source: "codex",
        sessionTitle,
        projectName,
        // Preserve enough length without premature pattern mutation so outbound pairing-token scrubbing sees intact tokens first (F1/F2)
        gitBranch: row.git_branch ? clampRawText(row.git_branch, 1024) : undefined,
        state,
        controlMode: localHints.canAdopt ? "adoptable" : "observer",
        summary:
          state === "working"
            ? "Codex 正在执行命令或修改代码"
            : state === "thinking"
              ? "Codex 刚更新了一轮推演"
              : state === "error"
                ? "Codex 上一轮执行异常，详情仅留本机"
                : "Codex 最近活跃会话，当前待命",
        tokensUsed: Math.max(0, Number(row.tokens_used) || 0),
        completedTasks: ageMs > 120_000 ? 1 : 0,
        rescuedErrors: 0,
        model: row.model ? clampRawText(row.model, 1024) : "codex",
        deskIndex: idx,
        startedAt: Number(row.created_at_ms) || updatedAt,
        updatedAt,
        recentSteps,
        localHints,
        isDemo: false,
      };
      if (routeAsDesktop) desktopSessions.push(session);
      else cliSessions.push(session);
    }

    const liveDesktop = filterLiveSessions(desktopSessions, CODEX_DESKTOP_POLICY, snapshot, now);
    const liveCli = filterLiveSessions(
      cliSessions,
      { ...CODEX_CLI_POLICY, sessionCwds: cliCwds, sessionExternalIds: cliExternalIds },
      snapshot,
      now,
    );
    const isExplicitlyResumedSession = (s: KanshanSession): boolean => {
      const ext = cliExternalIds.get(s.sessionId);
      return Boolean(ext && isRowExplicitlyResumed(ext));
    };
    const isConfirmedLiveCwdSession = (s: KanshanSession): boolean => {
      if (!liveCliCwdCounts || liveCliCwdCounts.size === 0) return true;
      const rawDir = cliCwds.get(s.sessionId);
      if (!rawDir) return false;
      let norm = "";
      try {
        norm = fs.realpathSync(rawDir);
      } catch {
        norm = path.resolve(rawDir);
      }
      return Boolean(norm && liveCliCwdCounts.has(norm));
    };
    const desktopIdSet = new Set(liveDesktop.map((s) => s.sessionId));
    // Prioritize explicitly resumed CLI threads (0), then Desktop & confirmed live-CWD CLI sessions (1),
    // before unresolved-process recency fallbacks (2) so an unresolved fallback never displaces a confirmed CWD match (R2-4)
    const sessionRank = (s: KanshanSession): number => {
      if (isExplicitlyResumedSession(s)) return 0;
      if (desktopIdSet.has(s.sessionId) || isConfirmedLiveCwdSession(s)) return 1;
      return 2;
    };
    return [...liveDesktop, ...liveCli]
      .sort((a, b) => {
        const ra = sessionRank(a);
        const rb = sessionRank(b);
        return ra - rb || b.updatedAt - a.updatedAt;
      })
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
