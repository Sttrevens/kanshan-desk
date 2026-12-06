import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ManagedPermissionMode,
  ManagedProviderId,
  SessionLifecycleState,
} from "../../../packages/shared/src/index.ts";

export const LOCAL_BRIDGE_URL = "http://127.0.0.1:47891";
const TOKEN_STORAGE_KEY = "kanshan_bridge_token";

export interface LocalBridgeTarget {
  sessionId: string;
  canOpenSessionUrl?: boolean;
  sessionUrlLabel?: string;
  canFocusApp?: boolean;
  canOpenFolder?: boolean;
  canResumeTerminal?: boolean;
  canAdopt?: boolean;
  managedProvider?: ManagedProviderId;
  appLabel?: string;
  editorLabel?: string;
  hasResumeCmd?: boolean;
  isManaged?: boolean;
}

export interface LocalProviderInfo {
  id: ManagedProviderId;
  label: string;
  shortLabel: string;
  binary: string;
  available: boolean;
  supportsApprovals: boolean;
  supportsResume: boolean;
  supportsDiff: boolean;
  reasonUnavailable?: string;
}

export interface ManagedMessage {
  id: string;
  role: "user" | "assistant" | "tool" | "reasoning" | "error" | "system";
  title?: string;
  text: string;
  toolName?: string;
  toolStatus?: "running" | "completed" | "failed" | "declined";
  timestamp: number;
  streaming?: boolean;
}

export interface ApprovalDecisionOption {
  id: string;
  label: string;
  style: "primary" | "secondary" | "danger";
}

export interface PendingApproval {
  id: string;
  sessionId: string;
  provider: ManagedProviderId;
  kind: "command" | "file_change" | "tool" | "question";
  title: string;
  detail: string;
  command?: string;
  cwd?: string;
  createdAt: number;
  options: ApprovalDecisionOption[];
}

export interface ManagedSessionSnapshot {
  sessionId: string;
  externalId?: string;
  provider: ManagedProviderId;
  title: string;
  cwd: string;
  projectName: string;
  gitBranch?: string;
  state: SessionLifecycleState;
  permissionMode: ManagedPermissionMode;
  model?: string;
  tokensUsed: number;
  completedTasks: number;
  startedAt: number;
  updatedAt: number;
  activeTurnId?: string;
  messages: ManagedMessage[];
  latestDiff?: string;
  pendingApprovals: PendingApproval[];
  canInterrupt: boolean;
  exited: boolean;
  exitError?: string;
}

export interface WorkspaceOption {
  path: string;
  name: string;
}

export interface LocalBridgeState {
  localOnline: boolean;
  authRequired: boolean;
  authenticated: boolean;
  controlCapable: boolean;
  bridgeToken: string;
  providers: LocalProviderInfo[];
  workspaces: WorkspaceOption[];
  localTargets: Record<string, LocalBridgeTarget>;
  managedSessions: Record<string, ManagedSessionSnapshot>;
  pendingApprovals: PendingApproval[];
  saveToken: (token: string) => void;
  clearToken: () => void;
  markOffline: () => void;
  refreshWorkspaces: () => Promise<void>;
  triggerLocalAction: (
    sessionId: string,
    action: "open_session_url" | "focus_app" | "open_folder" | "open_editor" | "resume_terminal",
  ) => Promise<{ ok: boolean; message: string }>;
  fetchResumeCmd: (sessionId: string) => Promise<string | null>;
  startManagedSession: (input: {
    provider: ManagedProviderId;
    cwd: string;
    prompt: string;
    permissionMode: ManagedPermissionMode;
    title?: string;
  }) => Promise<{ ok: boolean; session?: ManagedSessionSnapshot; message?: string }>;
  adoptSession: (input: {
    sessionId: string;
    prompt: string;
    permissionMode: ManagedPermissionMode;
  }) => Promise<{ ok: boolean; session?: ManagedSessionSnapshot; message?: string }>;
  sendManagedMessage: (
    sessionId: string,
    text: string,
  ) => Promise<{ ok: boolean; session?: ManagedSessionSnapshot; message?: string }>;
  respondApproval: (
    sessionId: string,
    approvalId: string,
    decisionId: string,
  ) => Promise<{ ok: boolean; message: string }>;
  interruptManagedSession: (sessionId: string) => Promise<{ ok: boolean; message?: string }>;
  closeManagedSession: (sessionId: string) => Promise<{ ok: boolean }>;
}

function readInitialToken(): string {
  if (typeof window === "undefined") return "";
  try {
    const hash = window.location.hash || "";
    const match = hash.match(/bridgeToken=([^&]+)/);
    if (match && match[1]) {
      const decoded = decodeURIComponent(match[1]).trim();
      if (decoded) {
        window.localStorage.setItem(TOKEN_STORAGE_KEY, decoded);
        // Strip sensitive pairing token from address bar immediately
        const cleanUrl = `${window.location.pathname}${window.location.search}`;
        window.history.replaceState({}, "", cleanUrl);
        return decoded;
      }
    }
    return window.localStorage.getItem(TOKEN_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

export function useLocalBridge(): LocalBridgeState {
  const [bridgeToken, setBridgeToken] = useState<string>(readInitialToken);
  const [localOnline, setLocalOnline] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [controlCapable, setControlCapable] = useState(false);
  const [providers, setProviders] = useState<LocalProviderInfo[]>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceOption[]>([]);
  const [localTargets, setLocalTargets] = useState<Record<string, LocalBridgeTarget>>({});
  const [managedSessions, setManagedSessions] = useState<Record<string, ManagedSessionSnapshot>>({});
  const [pendingApprovals, setPendingApprovals] = useState<PendingApproval[]>([]);

  const tokenRef = useRef(bridgeToken);
  tokenRef.current = bridgeToken;

  const buildHeaders = useCallback((json = false): Record<string, string> => {
    const h: Record<string, string> = {};
    if (json) h["Content-Type"] = "application/json";
    if (tokenRef.current) h["X-Bridge-Token"] = tokenRef.current;
    return h;
  }, []);

  const saveToken = useCallback((raw: string) => {
    const trimmed = raw.trim();
    setBridgeToken(trimmed);
    try {
      if (trimmed) window.localStorage.setItem(TOKEN_STORAGE_KEY, trimmed);
      else window.localStorage.removeItem(TOKEN_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
  }, []);

  const clearToken = useCallback(() => saveToken(""), [saveToken]);

  const refreshWorkspaces = useCallback(async () => {
    try {
      const resp = await fetch(`${LOCAL_BRIDGE_URL}/managed/workspaces`, {
        headers: buildHeaders(),
      });
      if (!resp.ok) return;
      const data = (await resp.json()) as { ok?: boolean; workspaces?: WorkspaceOption[] };
      if (data.ok && Array.isArray(data.workspaces)) {
        setWorkspaces(data.workspaces);
      }
    } catch {
      // ignore
    }
  }, [buildHeaders]);

  // 1. Periodic health probe (discovers local bridge + auth state + passive jump targets)
  useEffect(() => {
    let active = true;
    const probe = async () => {
      try {
        const controller = new AbortController();
        const t = window.setTimeout(() => controller.abort(), 4000);
        const resp = await fetch(`${LOCAL_BRIDGE_URL}/health`, {
          signal: controller.signal,
          headers: buildHeaders(),
        });
        window.clearTimeout(t);
        if (!resp.ok || !active) {
          if (active) setLocalOnline(false);
          return;
        }
        const data = (await resp.json()) as {
          ok?: boolean;
          authRequired?: boolean;
          authenticated?: boolean;
          controlCapable?: boolean;
          providers?: LocalProviderInfo[];
          targets?: LocalBridgeTarget[];
        };
        if (data.ok && active) {
          setLocalOnline(true);
          setAuthRequired(Boolean(data.authRequired));
          setAuthenticated(data.authRequired ? Boolean(data.authenticated) : true);
          setControlCapable(Boolean(data.controlCapable));
          if (Array.isArray(data.providers)) setProviders(data.providers);
          const map: Record<string, LocalBridgeTarget> = {};
          for (const item of data.targets ?? []) map[item.sessionId] = item;
          setLocalTargets(map);
        } else if (active) {
          setLocalOnline(false);
        }
      } catch {
        if (active) {
          setLocalOnline(false);
          setAuthenticated(false);
        }
      }
    };
    probe();
    const iv = window.setInterval(probe, 5000);
    return () => {
      active = false;
      window.clearInterval(iv);
    };
  }, [bridgeToken, buildHeaders]);

  // 2. Real-time SSE stream for managed sessions & interactive approvals (127.0.0.1 only)
  useEffect(() => {
    if (!localOnline || !authenticated || !controlCapable) {
      setManagedSessions({});
      setPendingApprovals([]);
      return;
    }

    refreshWorkspaces();

    const url = bridgeToken
      ? `${LOCAL_BRIDGE_URL}/managed/events?token=${encodeURIComponent(bridgeToken)}`
      : `${LOCAL_BRIDGE_URL}/managed/events`;
    const es = new EventSource(url);

    const recomputeApprovals = (map: Record<string, ManagedSessionSnapshot>) => {
      const list: PendingApproval[] = [];
      for (const s of Object.values(map)) {
        for (const ap of s.pendingApprovals ?? []) list.push(ap);
      }
      list.sort((a, b) => a.createdAt - b.createdAt);
      setPendingApprovals(list);
    };

    es.addEventListener("snapshot", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as {
          sessions?: ManagedSessionSnapshot[];
          providers?: LocalProviderInfo[];
        };
        const map: Record<string, ManagedSessionSnapshot> = {};
        for (const s of data.sessions ?? []) map[s.sessionId] = s;
        setManagedSessions(map);
        recomputeApprovals(map);
        if (Array.isArray(data.providers)) setProviders(data.providers);
      } catch {
        // ignore malformed event
      }
    });

    es.addEventListener("session_updated", (ev) => {
      try {
        const snap = JSON.parse((ev as MessageEvent).data) as ManagedSessionSnapshot;
        if (!snap?.sessionId) return;
        setManagedSessions((prev) => {
          const next = { ...prev, [snap.sessionId]: snap };
          recomputeApprovals(next);
          return next;
        });
      } catch {
        // ignore
      }
    });

    es.addEventListener("session_removed", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as { sessionId?: string };
        if (!data?.sessionId) return;
        setManagedSessions((prev) => {
          const next = { ...prev };
          delete next[data.sessionId!];
          recomputeApprovals(next);
          return next;
        });
      } catch {
        // ignore
      }
    });

    return () => {
      es.close();
    };
  }, [localOnline, authenticated, controlCapable, bridgeToken, refreshWorkspaces]);

  const triggerLocalAction = useCallback(
    async (
      sessionId: string,
      action: "open_session_url" | "focus_app" | "open_folder" | "open_editor" | "resume_terminal",
    ) => {
      try {
        const resp = await fetch(`${LOCAL_BRIDGE_URL}/action`, {
          method: "POST",
          headers: buildHeaders(true),
          body: JSON.stringify({ sessionId, action }),
        });
        const data = (await resp.json()) as { ok?: boolean; message?: string };
        return { ok: Boolean(data.ok), message: data.message || (resp.ok ? "已执行。" : "执行失败。") };
      } catch {
        setLocalOnline(false);
        return { ok: false, message: "未连上本机控制服务（127.0.0.1:47891）。" };
      }
    },
    [buildHeaders],
  );

  const fetchResumeCmd = useCallback(
    async (sessionId: string) => {
      try {
        const resp = await fetch(`${LOCAL_BRIDGE_URL}/session/${encodeURIComponent(sessionId)}`, {
          headers: buildHeaders(),
        });
        if (!resp.ok) return null;
        const data = (await resp.json()) as { resumeCmd?: string };
        return data.resumeCmd || null;
      } catch {
        return null;
      }
    },
    [buildHeaders],
  );

  const startManagedSession = useCallback(
    async (input: {
      provider: ManagedProviderId;
      cwd: string;
      prompt: string;
      permissionMode: ManagedPermissionMode;
      title?: string;
    }) => {
      try {
        const resp = await fetch(`${LOCAL_BRIDGE_URL}/managed/sessions`, {
          method: "POST",
          headers: buildHeaders(true),
          body: JSON.stringify(input),
        });
        const data = (await resp.json()) as {
          ok?: boolean;
          session?: ManagedSessionSnapshot;
          message?: string;
        };
        if (data.ok && data.session) {
          setManagedSessions((prev) => ({ ...prev, [data.session!.sessionId]: data.session! }));
        }
        return { ok: Boolean(data.ok), session: data.session, message: data.message };
      } catch {
        return { ok: false, message: "无法连接本机桥接，请确认最新版 bridge 正在运行。" };
      }
    },
    [buildHeaders],
  );

  const adoptSession = useCallback(
    async (input: {
      sessionId: string;
      prompt: string;
      permissionMode: ManagedPermissionMode;
    }) => {
      try {
        const resp = await fetch(`${LOCAL_BRIDGE_URL}/managed/adopt`, {
          method: "POST",
          headers: buildHeaders(true),
          body: JSON.stringify(input),
        });
        const data = (await resp.json()) as {
          ok?: boolean;
          session?: ManagedSessionSnapshot;
          message?: string;
        };
        if (data.ok && data.session) {
          setManagedSessions((prev) => ({ ...prev, [data.session!.sessionId]: data.session! }));
        }
        return { ok: Boolean(data.ok), session: data.session, message: data.message };
      } catch {
        return { ok: false, message: "接管外部会话失败，请确认本机 bridge 在线。" };
      }
    },
    [buildHeaders],
  );

  const sendManagedMessage = useCallback(
    async (sessionId: string, text: string) => {
      try {
        const resp = await fetch(
          `${LOCAL_BRIDGE_URL}/managed/sessions/${encodeURIComponent(sessionId)}/message`,
          {
            method: "POST",
            headers: buildHeaders(true),
            body: JSON.stringify({ text }),
          },
        );
        const data = (await resp.json()) as {
          ok?: boolean;
          session?: ManagedSessionSnapshot;
          message?: string;
        };
        if (data.ok && data.session) {
          setManagedSessions((prev) => ({ ...prev, [data.session!.sessionId]: data.session! }));
        }
        return { ok: Boolean(data.ok), session: data.session, message: data.message };
      } catch {
        return { ok: false, message: "发送指令失败，本机桥接不可达。" };
      }
    },
    [buildHeaders],
  );

  const respondApproval = useCallback(
    async (sessionId: string, approvalId: string, decisionId: string) => {
      try {
        const resp = await fetch(
          `${LOCAL_BRIDGE_URL}/managed/sessions/${encodeURIComponent(sessionId)}/approve`,
          {
            method: "POST",
            headers: buildHeaders(true),
            body: JSON.stringify({ approvalId, decisionId }),
          },
        );
        const data = (await resp.json()) as { ok?: boolean; message?: string };
        return { ok: Boolean(data.ok), message: data.message || (resp.ok ? "已提交审批。" : "审批失败。") };
      } catch {
        return { ok: false, message: "提交审批失败，请确认本机 bridge 在线。" };
      }
    },
    [buildHeaders],
  );

  const interruptManagedSession = useCallback(
    async (sessionId: string) => {
      try {
        const resp = await fetch(
          `${LOCAL_BRIDGE_URL}/managed/sessions/${encodeURIComponent(sessionId)}/interrupt`,
          {
            method: "POST",
            headers: buildHeaders(true),
          },
        );
        const data = (await resp.json()) as { ok?: boolean; message?: string };
        return { ok: Boolean(data.ok), message: data.message };
      } catch {
        return { ok: false, message: "中止失败。" };
      }
    },
    [buildHeaders],
  );

  const closeManagedSession = useCallback(
    async (sessionId: string) => {
      try {
        const resp = await fetch(
          `${LOCAL_BRIDGE_URL}/managed/sessions/${encodeURIComponent(sessionId)}/close`,
          {
            method: "POST",
            headers: buildHeaders(true),
          },
        );
        const data = (await resp.json()) as { ok?: boolean };
        if (data.ok) {
          setManagedSessions((prev) => {
            const next = { ...prev };
            delete next[sessionId];
            return next;
          });
        }
        return { ok: Boolean(data.ok) };
      } catch {
        return { ok: false };
      }
    },
    [buildHeaders],
  );

  return {
    localOnline,
    authRequired,
    authenticated,
    controlCapable,
    bridgeToken,
    providers,
    workspaces,
    localTargets,
    managedSessions,
    pendingApprovals,
    saveToken,
    clearToken,
    markOffline: () => setLocalOnline(false),
    refreshWorkspaces,
    triggerLocalAction,
    fetchResumeCmd,
    startManagedSession,
    adoptSession,
    sendManagedMessage,
    respondApproval,
    interruptManagedSession,
    closeManagedSession,
  };
}
