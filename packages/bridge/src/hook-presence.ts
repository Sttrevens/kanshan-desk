import crypto from "node:crypto";
import fs from "node:fs";
import {
  clampRawText,
  sanitizeProjectName,
  type AgentSource,
  type KanshanSession,
  type ManagedProviderId,
  type SessionLifecycleState,
  type SessionTraceStep,
} from "../../shared/src/index.ts";
import { registerLocalTarget } from "./local-actions.ts";
import { sanitizePublicProjectName } from "./runtime/manager.ts";

export type HookEventKind =
  | "session_start"
  | "working"
  | "tool_start"
  | "tool_end"
  | "idle"
  | "error"
  | "session_end";

export interface NormalizedHookEvent {
  source: AgentSource;
  sourceKey: string;
  sourceLabel: string;
  sessionId: string;
  event: HookEventKind;
  cwd?: string;
  model?: string;
  toolName?: string;
  pid?: number;
  transcriptPath?: string;
  timestamp: number;
}

interface ActiveHookSession {
  key: string;
  publicSessionId: string;
  source: AgentSource;
  sourceKey: string;
  sourceLabel: string;
  externalId: string;
  transcriptPath?: string;
  cwd?: string;
  model?: string;
  pid?: number;
  state: SessionLifecycleState;
  summary: string;
  startedAt: number;
  updatedAt: number;
  completedTasks: number;
  steps: SessionTraceStep[];
}

const BUILTIN_SOURCES = new Set<AgentSource>([
  "kstation",
  "claude-code",
  "codex",
  "antigravity",
  "pi-durable",
  "zhihu-task",
  "mcp-custom",
]);

const DEFAULT_SOURCE_LABELS: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  "pi-durable": "Pi",
  antigravity: "Antigravity",
  kstation: "看山工作台",
};

const SOURCE_ALIASES: Record<string, AgentSource> = {
  claude: "claude-code",
  "claude-code": "claude-code",
  claudecode: "claude-code",
  codex: "codex",
  pi: "pi-durable",
  "pi-durable": "pi-durable",
  antigravity: "antigravity",
  agy: "antigravity",
  kstation: "kstation",
};

const EVENT_ALIASES: Record<string, HookEventKind> = {
  session_start: "session_start",
  sessionstart: "session_start",
  start: "session_start",
  working: "working",
  user_prompt_submit: "working",
  userpromptsubmit: "working",
  agent_start: "working",
  before_agent_start: "working",
  turn_start: "working",
  tool_start: "tool_start",
  pre_tool_use: "tool_start",
  pretooluse: "tool_start",
  tool_execution_start: "tool_start",
  tool_call: "tool_start",
  tool_end: "tool_end",
  post_tool_use: "tool_end",
  posttooluse: "tool_end",
  tool_execution_end: "tool_end",
  tool_result: "tool_end",
  idle: "idle",
  stop: "idle",
  interrupt: "idle",
  agent_end: "idle",
  turn_end: "idle",
  complete: "idle",
  error: "error",
  session_end: "session_end",
  sessionend: "session_end",
  session_shutdown: "session_end",
  shutdown: "session_end",
  exit: "session_end",
  end: "session_end",
};

const MAX_ACTIVE_SESSIONS = 64;
const MAX_ENDED_TOMBSTONES = 256;
const ENDED_TTL_MS = 12 * 60 * 60_000;
const NO_PID_IDLE_TTL_MS = 20 * 60_000;
const ALIVE_PID_IDLE_TTL_MS = 4 * 60 * 60_000;

function isExistingDirectory(dir: string | undefined): dir is string {
  if (!dir) return false;
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function isExistingFile(fp: string | undefined): fp is string {
  if (!fp) return false;
  try {
    return fs.statSync(fp).isFile();
  } catch {
    return false;
  }
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function cleanShortIdentifier(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return clampRawText(trimmed, maxLen);
}

export function normalizeHookEventKind(raw: unknown): HookEventKind | null {
  if (typeof raw !== "string") return null;
  const compact = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!compact) return null;
  return EVENT_ALIASES[compact] ?? EVENT_ALIASES[compact.replace(/_/g, "")] ?? null;
}

export function normalizeHookPayload(
  raw: unknown,
  now = Date.now(),
): NormalizedHookEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const rawSource = cleanShortIdentifier(obj.source ?? obj.provider ?? obj.agent, 48);
  if (!rawSource) return null;
  const rawSourceLower = rawSource.toLowerCase();
  const aliased = SOURCE_ALIASES[rawSourceLower];
  const source: AgentSource = aliased
    ? aliased
    : BUILTIN_SOURCES.has(rawSourceLower as AgentSource)
      ? (rawSourceLower as AgentSource)
      : "mcp-custom";
  const sourceKey =
    aliased ??
    (rawSourceLower.replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "custom");
  const sourceLabel = DEFAULT_SOURCE_LABELS[sourceKey] ?? rawSource.slice(0, 24);

  const event = normalizeHookEventKind(
    obj.event ?? obj.hook_event_name ?? obj.hookEventName ?? obj.type,
  );
  if (!event) return null;

  const sessionId = cleanShortIdentifier(
    obj.sessionId ?? obj.session_id ?? obj.threadId ?? obj.thread_id ?? obj.conversation_id,
    180,
  );
  const transcriptPath = cleanShortIdentifier(
    obj.transcriptPath ?? obj.transcript_path ?? obj.sessionFile ?? obj.session_file,
    512,
  );
  const resolvedSessionId = sessionId || transcriptPath;
  if (!resolvedSessionId) return null;

  const cwd = cleanShortIdentifier(obj.cwd ?? obj.working_directory, 512);
  const model = cleanShortIdentifier(obj.model ?? obj.modelId ?? obj.model_id, 128);
  const toolName = cleanShortIdentifier(obj.toolName ?? obj.tool_name, 64);

  const rawPid = Number(obj.pid);
  const pid = Number.isInteger(rawPid) && rawPid > 1 && rawPid < 4_194_304 ? rawPid : undefined;

  return {
    source,
    sourceKey,
    sourceLabel,
    sessionId: resolvedSessionId,
    event,
    cwd,
    model,
    toolName,
    pid,
    transcriptPath,
    timestamp: now,
  };
}

function makePublicHookSessionId(sourceKey: string, externalId: string): string {
  const safeSlug = sourceKey.replace(/[^a-z0-9-]+/g, "").slice(0, 14) || "agent";
  const digest = crypto
    .createHash("sha256")
    .update(`${sourceKey}\0${externalId}`)
    .digest("hex")
    .slice(0, 16);
  return `hook:${safeSlug}:${digest}`;
}

function buildHookAdoptSpec(
  rec: ActiveHookSession,
  validCwd: string | undefined,
  title: string,
): { provider: ManagedProviderId; externalId: string; cwd: string; title?: string } | undefined {
  if (!validCwd) return undefined;
  if (rec.source === "codex" && rec.externalId) {
    return { provider: "codex", externalId: rec.externalId, cwd: validCwd, title };
  }
  if (rec.source === "claude-code" && rec.externalId) {
    return { provider: "claude-code", externalId: rec.externalId, cwd: validCwd, title };
  }
  if (rec.source === "pi-durable") {
    const fileCandidate = rec.transcriptPath || (rec.externalId.endsWith(".jsonl") ? rec.externalId : undefined);
    if (isExistingFile(fileCandidate)) {
      return { provider: "pi-durable", externalId: fileCandidate, cwd: validCwd, title };
    }
  }
  return undefined;
}

function buildHookResumeCmd(rec: ActiveHookSession): string | undefined {
  const safeId = /^[a-zA-Z0-9._:-]{4,120}$/.test(rec.externalId) ? rec.externalId : undefined;
  if (!safeId) return undefined;
  if (rec.source === "codex") return `codex resume ${safeId}`;
  if (rec.source === "claude-code") return `claude --resume ${safeId}`;
  if (rec.source === "pi-durable") return `pi --session ${safeId}`;
  return undefined;
}

/**
 * Authoritative local presence store fed by native agent lifecycle hooks (`SessionStart` / `Stop` / `SessionEnd`).
 * Eliminates heuristic `ps` ghost sessions by tracking explicit start/end transitions and reaping dead PIDs.
 */
export class HookPresenceStore {
  private readonly active = new Map<string, ActiveHookSession>();
  private readonly ended = new Map<string, number>();

  private addTombstone(id: string | undefined, now: number): void {
    if (!id) return;
    this.ended.set(id, now);
    if (this.ended.size > MAX_ENDED_TOMBSTONES) {
      const oldest = this.ended.keys().next().value;
      if (oldest) this.ended.delete(oldest);
    }
  }

  private clearTombstone(id: string | undefined): void {
    if (!id) return;
    this.ended.delete(id);
  }

  recordEvent(raw: unknown, now = Date.now()): { ok: boolean; sessionId?: string; ended?: boolean } {
    const evt = normalizeHookPayload(raw, now);
    if (!evt) return { ok: false };

    const key = `${evt.sourceKey}\0${evt.sessionId}`;
    const publicSessionId = makePublicHookSessionId(evt.sourceKey, evt.sessionId);

    if (evt.event === "session_end") {
      const existing = this.active.get(key);
      this.active.delete(key);
      this.addTombstone(evt.sessionId, now);
      this.addTombstone(evt.transcriptPath ?? existing?.transcriptPath, now);
      return { ok: true, sessionId: publicSessionId, ended: true };
    }

    // Clear any earlier tombstone when a user explicitly resumes the same session ID
    this.clearTombstone(evt.sessionId);
    this.clearTombstone(evt.transcriptPath);

    let rec = this.active.get(key);
    if (!rec) {
      if (this.active.size >= MAX_ACTIVE_SESSIONS) {
        let oldestKey: string | undefined;
        let oldestTs = Infinity;
        for (const [k, v] of this.active.entries()) {
          if (v.updatedAt < oldestTs) {
            oldestTs = v.updatedAt;
            oldestKey = k;
          }
        }
        if (oldestKey) this.active.delete(oldestKey);
      }
      rec = {
        key,
        publicSessionId,
        source: evt.source,
        sourceKey: evt.sourceKey,
        sourceLabel: evt.sourceLabel,
        externalId: evt.sessionId,
        transcriptPath: evt.transcriptPath,
        cwd: evt.cwd,
        model: evt.model,
        pid: evt.pid,
        state: "idle",
        summary: `${evt.sourceLabel} 已报到待命`,
        startedAt: now,
        updatedAt: now,
        completedTasks: 0,
        steps: [],
      };
      this.active.set(key, rec);
    }

    if (evt.cwd) rec.cwd = evt.cwd;
    if (evt.model) rec.model = evt.model;
    if (evt.pid) rec.pid = evt.pid;
    if (evt.transcriptPath) rec.transcriptPath = evt.transcriptPath;
    rec.updatedAt = now;

    const pushStep = (kind: SessionTraceStep["kind"], label: string, detail: string) => {
      rec!.steps.push({
        id: `hk-${now.toString(36)}-${rec!.steps.length}`,
        timestamp: now,
        kind,
        label,
        detail,
      });
      if (rec!.steps.length > 7) {
        rec!.steps = rec!.steps.slice(-7);
      }
    };

    switch (evt.event) {
      case "session_start":
        rec.state = "idle";
        rec.summary = `${rec.sourceLabel} 会话已报到`;
        pushStep("info", "报到", `${rec.sourceLabel} 通过 Hook 接入工位`);
        break;
      case "working":
        rec.state = "working";
        rec.summary = `${rec.sourceLabel} 正在处理本机任务`;
        pushStep("user", "指令", "已收到新任务，全文仅留本机");
        break;
      case "tool_start": {
        const toolLabel = evt.toolName || "tool";
        rec.state = "tool";
        rec.summary = `正在调用工具 ${toolLabel}`;
        pushStep("tool", toolLabel, `开始执行 ${toolLabel}`);
        break;
      }
      case "tool_end": {
        const toolLabel = evt.toolName || "tool";
        rec.state = "working";
        rec.summary = `工具 ${toolLabel} 已返回`;
        pushStep("tool", toolLabel, `工具 ${toolLabel} 执行完成`);
        break;
      }
      case "idle":
        rec.state = "idle";
        rec.completedTasks += 1;
        rec.summary = `${rec.sourceLabel} 本轮已完成，待命中`;
        pushStep("assistant", "完成", "本轮已结束，回复仅留本机");
        break;
      case "error":
        rec.state = "error";
        rec.summary = `${rec.sourceLabel} 执行遇到异常，详情仅留本机`;
        pushStep("error", "异常", "本机任务出现异常");
        break;
    }

    return { ok: true, sessionId: publicSessionId, ended: false };
  }

  pruneDead(
    now = Date.now(),
    isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
  ): number {
    let removed = 0;
    for (const [key, rec] of this.active.entries()) {
      if (rec.pid !== undefined) {
        if (!isPidAlive(rec.pid)) {
          this.active.delete(key);
          this.addTombstone(rec.externalId, now);
          this.addTombstone(rec.transcriptPath, now);
          removed += 1;
          continue;
        }
        if (now - rec.updatedAt > ALIVE_PID_IDLE_TTL_MS) {
          this.active.delete(key);
          removed += 1;
        }
      } else if (now - rec.updatedAt > NO_PID_IDLE_TTL_MS) {
        this.active.delete(key);
        removed += 1;
      }
    }

    for (const [id, endedAt] of this.ended.entries()) {
      if (now - endedAt > ENDED_TTL_MS) {
        this.ended.delete(id);
      }
    }
    return removed;
  }

  getActiveCount(): number {
    return this.active.size;
  }

  /**
   * Returns ALL external IDs and transcript paths currently owned by active hooks OR explicitly ended
   * via `session_end` / dead PID reaping, so passive log scanners never duplicate or resurrect them.
   */
  getExcludedExternalIds(now = Date.now()): Set<string> {
    const out = new Set<string>();
    for (const rec of this.active.values()) {
      if (rec.externalId) out.add(rec.externalId);
      if (rec.transcriptPath) out.add(rec.transcriptPath);
    }
    for (const [id, endedAt] of this.ended.entries()) {
      if (now - endedAt <= ENDED_TTL_MS) {
        out.add(id);
      }
    }
    return out;
  }

  /**
   * Projects active hook-reported sessions into public-safe KanshanSessions while registering
   * their local targets (`cwd`, `resumeCmd`, `adoptSpec`) strictly in loopback memory.
   */
  toKanshanSessions(
    now = Date.now(),
    excludeManagedExternalIds?: Set<string>,
    isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
  ): KanshanSession[] {
    this.pruneDead(now, isPidAlive);
    const sessions: KanshanSession[] = [];
    for (const rec of this.active.values()) {
      if (
        excludeManagedExternalIds?.has(rec.externalId) ||
        (rec.transcriptPath && excludeManagedExternalIds?.has(rec.transcriptPath))
      ) {
        continue;
      }
      const validCwd = isExistingDirectory(rec.cwd) ? rec.cwd : undefined;
      const projectName = sanitizePublicProjectName(
        rec.cwd || "",
        sanitizeProjectName(rec.cwd || rec.sourceLabel, 1024, { deferPatternRedaction: true }),
        { maxLength: 1024, deferUsernameScrub: true },
      );
      const sessionTitle = `${projectName} ${rec.sourceLabel} 会话`;
      const adoptSpec = buildHookAdoptSpec(rec, validCwd, sessionTitle);
      const localHints = registerLocalTarget({
        sessionId: rec.publicSessionId,
        source: rec.source,
        cwd: validCwd,
        resumeCmd: buildHookResumeCmd(rec),
        adoptSpec,
      });

      sessions.push({
        sessionId: rec.publicSessionId,
        source: rec.source,
        sessionTitle,
        projectName,
        state: rec.state,
        controlMode: localHints.canAdopt ? "adoptable" : "observer",
        summary: rec.summary,
        tokensUsed: 0,
        completedTasks: rec.completedTasks,
        rescuedErrors: 0,
        model: rec.model,
        deskIndex: 0,
        startedAt: rec.startedAt,
        updatedAt: rec.updatedAt,
        recentSteps: rec.steps.slice(-7),
        localHints,
        isDemo: false,
      });
    }
    return sessions;
  }
}
