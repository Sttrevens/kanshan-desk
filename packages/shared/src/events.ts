export type AgentSource =
  | "kstation"
  | "claude-code"
  | "codex"
  | "antigravity"
  | "pi-durable"
  | "zhihu-task"
  | "mcp-custom";

export type ManagedProviderId = "codex" | "claude-code" | "pi-durable" | "antigravity";

export type SessionControlMode = "managed" | "adoptable" | "observer";

export type ManagedPermissionMode = "ask" | "workspace-write" | "host-write" | "read-only";

export type SessionLifecycleState =
  | "idle"
  | "working"
  | "thinking"
  | "tool"
  | "needs_action"
  | "error"
  | "complete";

export type AgentEventType =
  | "session_seen"
  | "task_started"
  | "thinking"
  | "tool_started"
  | "tool_completed"
  | "patch_applied"
  | "token_usage"
  | "needs_action"
  | "error"
  | "task_completed"
  | "task_stopped"
  | "coffee_fed"
  | "poked";

export interface ZhihuReferenceItem {
  title: string;
  url: string;
  excerpt: string;
  author?: string;
  voteUpCount?: number;
  commentCount?: number;
  source: "zhihu_open_api" | "zhihu_hot_live" | "fallback";
}

export interface ZhihuRescueNote {
  query: string;
  createdAt: number;
  answer: string;
  mode: "zhida_api" | "zhihu_search" | "hot_grounded" | "unconfigured";
  references: ZhihuReferenceItem[];
}

export interface AgentEvent {
  id: string;
  source: AgentSource;
  sessionId: string;
  sessionTitle: string;
  projectName: string;
  timestamp: number;
  type: AgentEventType;
  status: SessionLifecycleState;
  summary: string;
  tokensDelta?: number;
  tokensTotal?: number;
  errorHint?: string;
  model?: string;
}

export interface SessionTraceStep {
  id: string;
  timestamp: number;
  kind: "user" | "tool" | "assistant" | "error" | "info";
  label: string;
  detail: string;
}

export interface SessionLocalHints {
  canOpenSessionUrl?: boolean;
  sessionUrlLabel?: string;
  canFocusApp?: boolean;
  canOpenFolder?: boolean;
  canResumeTerminal?: boolean;
  canAdopt?: boolean;
  managedProvider?: ManagedProviderId;
  appLabel?: string;
  editorLabel?: string;
}

export interface KanshanSession {
  sessionId: string;
  /** Optional transient SHA-256 hex digest of a legacy pre-upgrade sessionId for Worker carry-forward matching (never persisted or exposed). */
  legacySessionIdHash?: string;
  source: AgentSource;
  sessionTitle: string;
  projectName: string;
  gitBranch?: string;
  currentTask?: string;
  state: SessionLifecycleState;
  controlMode?: SessionControlMode;
  pendingApprovalCount?: number;
  summary: string;
  tokensUsed: number;
  completedTasks: number;
  rescuedErrors: number;
  model?: string;
  deskIndex: number;
  startedAt: number;
  updatedAt: number;
  coffeeBoostUntil?: number;
  lastPokeAt?: number;
  lastErrorHint?: string;
  rescueNote?: ZhihuRescueNote;
  recentSteps?: SessionTraceStep[];
  localHints?: SessionLocalHints;
  isDemo?: boolean;
}

export interface JournalEntry {
  id: string;
  timestamp: number;
  kind: "task_completed" | "error_rescued" | "hot_read" | "theme_changed" | "coffee";
  sessionId?: string;
  source?: AgentSource;
  headline: string;
  detail: string;
  tokensDelta?: number;
  linkUrl?: string;
}

export interface OfficeRoomState {
  roomId: string;
  activeThemeId: string;
  sessions: KanshanSession[];
  customThemes: ThemePack[];
  journal: JournalEntry[];
  coffeeSpent: number;
  bridgeConnectedAt: number | null;
  bridgeSources: AgentSource[];
  updatedAt: number;
}

export interface ZhihuHotItem {
  id: string;
  rank: number;
  title: string;
  url: string;
  summary: string;
  heatText: string;
  answerCount?: number;
  thumbnailUrl?: string;
  source: "zhihu_open_api" | "zhihu_hot_live" | "fallback";
}

import type { ThemePack } from "./themes.ts";

export const SOURCE_META: Record<
  AgentSource,
  { label: string; shortLabel: string; badgeColor: string }
> = {
  kstation: { label: "知乎看山工作台", shortLabel: "K-Station", badgeColor: "#0066FF" },
  "claude-code": { label: "Claude Code", shortLabel: "CC", badgeColor: "#D97757" },
  codex: { label: "Codex", shortLabel: "Codex", badgeColor: "#10A37F" },
  antigravity: { label: "Antigravity", shortLabel: "AGY", badgeColor: "#4285F4" },
  "pi-durable": { label: "Pi Durable", shortLabel: "Pi", badgeColor: "#7C5CFF" },
  "zhihu-task": { label: "知乎看山任务", shortLabel: "直答", badgeColor: "#0284C7" },
  "mcp-custom": { label: "MCP 接入", shortLabel: "MCP", badgeColor: "#0EA5E9" },
};

export function mapEventToState(type: AgentEventType): SessionLifecycleState {
  switch (type) {
    case "task_started":
    case "patch_applied":
    case "token_usage":
      return "working";
    case "thinking":
      return "thinking";
    case "tool_started":
    case "tool_completed":
      return "tool";
    case "needs_action":
      return "needs_action";
    case "error":
      return "error";
    case "task_completed":
      return "complete";
    case "task_stopped":
    case "session_seen":
    case "coffee_fed":
    case "poked":
    default:
      return "idle";
  }
}

export const MAX_SESSIONS = 12;
/** Cap for dispatched Zhihu task desks while preset demo desks are present, so presets never get evicted. */
export const MAX_ZHIHU_TASK_SESSIONS_WITH_DEMO = 4;

function findOldestSessionIndex(
  sessions: KanshanSession[],
  predicate: (s: KanshanSession) => boolean,
): number {
  let idx = -1;
  for (let i = 0; i < sessions.length; i++) {
    if (!predicate(sessions[i])) continue;
    if (idx < 0 || sessions[i].startedAt < sessions[idx].startedAt) idx = i;
  }
  return idx;
}

function isDispatchedZhihuTask(s: KanshanSession): boolean {
  return s.source === "zhihu-task" && !s.isDemo;
}

/**
 * Trims sessions to the desk budget while protecting every `isDemo: true` preset desk:
 * the oldest dispatched Zhihu task goes first, then the oldest non-demo session.
 * The session created by the current event is never evicted.
 */
function trimSessions(next: KanshanSession[], currentSessionId: string): KanshanSession[] {
  let result = next;
  const evictOldest = (predicate: (s: KanshanSession) => boolean): boolean => {
    const idx = findOldestSessionIndex(
      result,
      (s) => s.sessionId !== currentSessionId && predicate(s),
    );
    if (idx < 0) return false;
    result = [...result.slice(0, idx), ...result.slice(idx + 1)];
    return true;
  };

  const hasDemoPresets = result.some((s) => s.isDemo);
  while (hasDemoPresets && result.filter(isDispatchedZhihuTask).length > MAX_ZHIHU_TASK_SESSIONS_WITH_DEMO) {
    if (!evictOldest(isDispatchedZhihuTask)) break;
  }
  while (result.length > MAX_SESSIONS) {
    if (!evictOldest(isDispatchedZhihuTask) && !evictOldest((s) => !s.isDemo)) break;
  }
  // Hard budget fallback: only reachable when every remaining session is a protected preset
  if (result.length > MAX_SESSIONS) {
    result = result.slice(result.length - MAX_SESSIONS);
  }
  return result;
}

export function reduceEventIntoSessions(
  sessions: KanshanSession[],
  event: AgentEvent,
  maxDesks = 5,
): KanshanSession[] {
  const next = sessions.map((s) => ({ ...s }));
  const existingIdx = next.findIndex((s) => s.sessionId === event.sessionId);

  if (existingIdx >= 0) {
    const cur = next[existingIdx];
    const nextTokens =
      typeof event.tokensTotal === "number"
        ? Math.max(cur.tokensUsed, event.tokensTotal)
        : cur.tokensUsed + Math.max(0, event.tokensDelta ?? 0);

    const nextState =
      event.type === "coffee_fed" || event.type === "poked"
        ? cur.state
        : event.status || mapEventToState(event.type);

    next[existingIdx] = {
      ...cur,
      source: event.source,
      sessionTitle: event.sessionTitle || cur.sessionTitle,
      projectName: event.projectName || cur.projectName,
      state: nextState,
      summary: event.summary || cur.summary,
      tokensUsed: nextTokens,
      model: event.model || cur.model,
      completedTasks:
        cur.completedTasks + (event.type === "task_completed" ? 1 : 0),
      updatedAt: Math.max(cur.updatedAt, event.timestamp),
      lastErrorHint:
        event.type === "error" || event.type === "needs_action"
          ? event.errorHint || event.summary
          : event.type === "task_completed"
            ? undefined
            : cur.lastErrorHint,
      coffeeBoostUntil:
        event.type === "coffee_fed"
          ? event.timestamp + 45_000
          : cur.coffeeBoostUntil,
      lastPokeAt: event.type === "poked" ? event.timestamp : cur.lastPokeAt,
    };
    return next;
  }

  const usedDesks = new Set(next.map((s) => s.deskIndex));
  let deskIndex = 0;
  for (let i = 0; i < maxDesks; i++) {
    if (!usedDesks.has(i)) {
      deskIndex = i;
      break;
    }
  }
  if (usedDesks.size >= maxDesks) {
    deskIndex = next.length % maxDesks;
  }

  next.push({
    sessionId: event.sessionId,
    source: event.source,
    sessionTitle: event.sessionTitle || "未命名会话",
    projectName: event.projectName || "本地工作区",
    state: event.status || mapEventToState(event.type),
    summary: event.summary || "等待新指令",
    tokensUsed: Math.max(0, event.tokensTotal ?? event.tokensDelta ?? 0),
    completedTasks: event.type === "task_completed" ? 1 : 0,
    rescuedErrors: 0,
    model: event.model,
    deskIndex,
    startedAt: event.timestamp,
    updatedAt: event.timestamp,
    lastErrorHint:
      event.type === "error" || event.type === "needs_action"
        ? event.errorHint || event.summary
        : undefined,
  });

  return trimSessions(next, event.sessionId);
}
