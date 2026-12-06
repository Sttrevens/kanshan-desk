import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface LocalDurableJob {
  id: string;
  title: string;
  cwd: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  summary: string;
  tokensUsed: number;
  createdAt: number;
  updatedAt: number;
}

const DEFAULT_STATE_DIR = path.join(os.homedir(), ".kanshan-desk", "durable");

function openJobDb(stateDir = DEFAULT_STATE_DIR): DatabaseSync {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const dbPath = path.join(stateDir, "jobs.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS durable_jobs (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      cwd TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT NOT NULL,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      owner_pid INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  return db;
}

/**
 * Lightweight standalone durable job ledger modeled on @earendil-works/pi-durable's
 * crash-safe SQLite ownership & terminal receipt contract (zero company-private coupling).
 */
export function submitDurableJob(
  input: { title: string; cwd?: string; summary?: string },
  stateDir = DEFAULT_STATE_DIR,
): LocalDurableJob {
  const db = openJobDb(stateDir);
  try {
    const now = Date.now();
    const id = crypto.randomUUID();
    const job: LocalDurableJob = {
      id,
      title: input.title.trim().slice(0, 80) || "后台研究任务",
      cwd: input.cwd || process.cwd(),
      status: "running",
      summary: input.summary || "持久化任务已接纳并运行中",
      tokensUsed: 0,
      createdAt: now,
      updatedAt: now,
    };
    db.prepare(
      `INSERT INTO durable_jobs (id, title, cwd, status, summary, tokens_used, owner_pid, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(job.id, job.title, job.cwd, job.status, job.summary, 0, process.pid, now, now);
    return job;
  } finally {
    db.close();
  }
}

export function updateDurableJob(
  id: string,
  patch: Partial<Pick<LocalDurableJob, "status" | "summary" | "tokensUsed">>,
  stateDir = DEFAULT_STATE_DIR,
): void {
  const db = openJobDb(stateDir);
  try {
    const cur = db
      .prepare("SELECT status, summary, tokens_used FROM durable_jobs WHERE id = ?")
      .get(id) as { status: string; summary: string; tokens_used: number } | undefined;
    if (!cur) return;
    db.prepare(
      `UPDATE durable_jobs SET status = ?, summary = ?, tokens_used = ?, updated_at = ? WHERE id = ?`,
    ).run(
      patch.status ?? cur.status,
      patch.summary ?? cur.summary,
      patch.tokensUsed ?? cur.tokens_used,
      Date.now(),
      id,
    );
  } finally {
    db.close();
  }
}

export function listDurableJobs(stateDir = DEFAULT_STATE_DIR): LocalDurableJob[] {
  const dbPath = path.join(stateDir, "jobs.sqlite");
  if (!fs.existsSync(dbPath)) return [];
  const db = openJobDb(stateDir);
  try {
    const rows = db
      .prepare(
        `SELECT id, title, cwd, status, summary, tokens_used, created_at, updated_at
         FROM durable_jobs
         ORDER BY updated_at DESC
         LIMIT 20`,
      )
      .all() as Array<{
      id: string;
      title: string;
      cwd: string;
      status: LocalDurableJob["status"];
      summary: string;
      tokens_used: number;
      created_at: number;
      updated_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      cwd: r.cwd,
      status: r.status,
      summary: r.summary,
      tokensUsed: r.tokens_used,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  } finally {
    db.close();
  }
}
