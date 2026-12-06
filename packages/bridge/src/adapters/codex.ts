import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  isOpaqueId,
  redactText,
  sanitizeProjectName,
  type KanshanSession,
} from "../../../shared/src/index.ts";

export function collectCodexSessions(now = Date.now(), limit = 2): KanshanSession[] {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const dbPath = path.join(codexHome, "state_5.sqlite");
  if (!fs.existsSync(dbPath)) return [];

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    const rows = db
      .prepare(
        `SELECT id, title, cwd, tokens_used, updated_at_ms, created_at_ms, model
         FROM threads
         WHERE COALESCE(archived, 0) = 0
         ORDER BY COALESCE(updated_at_ms, updated_at * 1000) DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{
      id: string;
      title?: string;
      cwd?: string;
      tokens_used?: number;
      updated_at_ms?: number;
      created_at_ms?: number;
      model?: string;
    }>;

    return rows.map((row, idx) => {
      const updatedAt = Number(row.updated_at_ms) || now;
      const ageMs = now - updatedAt;
      const state: KanshanSession["state"] =
        ageMs < 45_000 ? "working" : ageMs < 5 * 60_000 ? "thinking" : "idle";
      const projectName = sanitizeProjectName(row.cwd || "codex-workspace");
      const rawTitle = String(row.title ?? "").trim();
      const sessionTitle =
        !rawTitle || isOpaqueId(rawTitle)
          ? `${projectName} 会话`
          : redactText(rawTitle, 36);
      return {
        sessionId: `codex:${String(row.id).slice(0, 24)}`,
        source: "codex",
        sessionTitle,
        projectName,
        state,
        summary:
          state === "working"
            ? "Codex 正在执行命令或修改代码"
            : state === "thinking"
              ? "Codex 刚更新了一轮推演"
              : "Codex 最近活跃会话，当前待命",
        tokensUsed: Math.max(0, Number(row.tokens_used) || 0),
        completedTasks: ageMs > 120_000 ? 1 : 0,
        rescuedErrors: 0,
        model: row.model ? redactText(row.model, 32) : "codex",
        deskIndex: idx,
        startedAt: Number(row.created_at_ms) || updatedAt,
        updatedAt,
        isDemo: false,
      };
    });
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
