import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ManagedPermissionMode,
  ManagedProviderId,
  SessionLifecycleState,
} from "../../../packages/shared/src/index.ts";
import { getCopy, type Lang } from "../copy.ts";

export const DEFAULT_BRIDGE_PORT = 47891;
const TOKEN_STORAGE_KEY = "kanshan_bridge_token";
const PORT_STORAGE_KEY = "kanshan_bridge_port";
export const BRIDGE_TOKEN_RE = /^[a-zA-Z0-9_-]{16,128}$/;

export function isValidBridgeToken(value: string | undefined | null): value is string {
  return typeof value === "string" && BRIDGE_TOKEN_RE.test(value.trim());
}

export function normalizeBridgePort(raw: unknown): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : DEFAULT_BRIDGE_PORT;
}

/**
 * Enforces strict loopback-only non-redirecting fetch semantics for all private bridge calls (F1).
 * Never follows HTTP 3xx redirects off 127.0.0.1 with `X-Bridge-Token` or private request bodies.
 */
export function buildLoopbackFetchInit(init?: RequestInit): RequestInit {
  return {
    ...init,
    redirect: "error",
    credentials: "omit",
  };
}

export function loopbackFetch(
  url: string,
  init?: RequestInit,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") {
    return Promise.reject(new Error("Blocked non-loopback bridge request"));
  }
  return fetchImpl(parsed.toString(), buildLoopbackFetchInit(init));
}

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

export function computeLocalTargetActions(target?: LocalBridgeTarget): {
  canSessionUrl: boolean;
  canFocus: boolean;
  canFolder: boolean;
  canResume: boolean;
  canCopyResume: boolean;
} {
  return {
    canSessionUrl: Boolean(target?.canOpenSessionUrl),
    canFocus: Boolean(target?.canFocusApp),
    canFolder: Boolean(target?.canOpenFolder),
    canResume: Boolean(target?.canResumeTerminal),
    // Copy resume command depends strictly on hasResumeCmd so Linux/Windows keep the copy fallback without macOS Terminal launch (F9)
    canCopyResume: Boolean(target?.hasResumeCmd),
  };
}

/**
 * Decides the return value and local cache commit for a managed start/adopt/send POST (F7).
 * Separates pairing identity (`authEpoch`) from transient `/health` blips (`privateEpoch`) so a successful
 * start or adoption on the same pairing is never reported as failed (which would invite duplicate retries),
 * while cross-pairing responses still fail closed without polluting the new pairing's state.
 */
/** Safe own-property lookup preventing prototype keys (`toString`, `constructor`, etc.) in public sessionIds from crashing renderers (F1). */
export function ownGet<T>(
  record: Record<string, T> | undefined,
  key: string | null | undefined,
): T | undefined {
  if (!record || !key) return undefined;
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

export function resolveMutationOutcome<T>(params: {
  dataOk: boolean;
  session?: T;
  message?: string;
  reqAuthEpoch: number;
  currentAuthEpoch: number;
  hasValidToken: boolean;
  canCommitPrivate: boolean;
}): { ok: boolean; session?: T; message?: string; shouldCommit: boolean } {
  const samePairing = params.reqAuthEpoch === params.currentAuthEpoch && params.hasValidToken;
  if (!samePairing) {
    return { ok: false, session: undefined, message: params.message, shouldCommit: false };
  }
  return {
    ok: params.dataOk,
    // Even on an ambiguous initial-turn timeout (dataOk=false), if the bridge retained a live running session
    // and returned `session`, expose and commit it so the UI opens the live drawer instead of inviting duplicate retries (F4)
    session: params.session,
    message: params.message,
    shouldCommit: Boolean(params.session && params.canCommitPrivate),
  };
}

export interface LocalProviderInfo {
  id: ManagedProviderId;
  label: string;
  shortLabel: string;
  binary: string;
  available: boolean;
  supportsApprovals: boolean;
  supportedPermissionModes: ManagedPermissionMode[];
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
  kind: "command" | "file_change" | "tool" | "question" | "input";
  title: string;
  detail: string;
  command?: string;
  cwd?: string;
  inputPlaceholder?: string;
  inputMultiline?: boolean;
  inputSecret?: boolean;
  defaultValue?: string;
  createdAt: number;
  options: ApprovalDecisionOption[];
}

export interface ManagedSessionSnapshot {
  sessionId: string;
  externalId?: string;
  adoptedFromExternalId?: string;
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

/** Runtime-reported hook tool status from the local bridge (`GET /hooks/status`). */
export interface LocalHookToolStatus {
  tool: string;
  label: string;
  configPath: string;
  displayPath: string;
  detected: boolean;
  installed: boolean;
  events?: string[];
}

export interface LocalBridgeState {
  localOnline: boolean;
  authRequired: boolean;
  authenticated: boolean;
  controlCapable: boolean;
  startBusy: boolean;
  bridgePort: number;
  bridgeUrl: string;
  bridgeToken: string;
  providers: LocalProviderInfo[];
  workspaces: WorkspaceOption[];
  localTargets: Record<string, LocalBridgeTarget>;
  managedSessions: Record<string, ManagedSessionSnapshot>;
  pendingApprovals: PendingApproval[];
  hooksStatus: LocalHookToolStatus[];
  hooksBusy: boolean;
  hooksFeedback: string | null;
  refreshHooksStatus: () => Promise<void>;
  installLocalHooks: (tools?: string[]) => Promise<boolean>;
  uninstallLocalHooks: (tools?: string[]) => Promise<boolean>;
  ensureLocalToken: () => string;
  saveToken: (token: string) => boolean;
  savePort: (port: number) => void;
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
    inputValue?: string,
  ) => Promise<{ ok: boolean; message: string }>;
  interruptManagedSession: (sessionId: string) => Promise<{ ok: boolean; message?: string }>;
  closeManagedSession: (sessionId: string) => Promise<{ ok: boolean; message?: string }>;
}

function generateBrowserToken(): string {
  const bytes = new Uint8Array(18);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function mergeManagedSnapshot(
  prev: Record<string, ManagedSessionSnapshot>,
  incoming: ManagedSessionSnapshot,
  removedIds: Set<string>,
  options: { allowInsert?: boolean } = {},
): Record<string, ManagedSessionSnapshot> {
  // Never reinsert a session already removed by SSE/close, and never let an HTTP mutation response
  // overwrite an existing SSE snapshot of the same or newer millisecond timestamp (F4)
  if (removedIds.has(incoming.sessionId)) return prev;
  const existing = ownGet(prev, incoming.sessionId);
  if (!existing && options.allowInsert === false) return prev;
  if (existing && existing.updatedAt >= incoming.updatedAt) return prev;
  return { ...prev, [incoming.sessionId]: incoming };
}

export function pickLatestRescueNote<T extends { createdAt: number }>(
  roomNote: T | undefined,
  localNote: T | undefined,
): T | undefined {
  // Prefer whichever rescue note has the newer timestamp so delayed room polls never revert a newer rescue (F15)
  if (!roomNote) return localNote;
  if (!localNote) return roomNote;
  return localNote.createdAt >= roomNote.createdAt ? localNote : roomNote;
}

export function reconcileNewTaskSelection(
  currentProvider: ManagedProviderId | null,
  currentMode: ManagedPermissionMode,
  providers: LocalProviderInfo[],
): {
  provider: ManagedProviderId | null;
  permissionMode: ManagedPermissionMode;
  selectedProvider: LocalProviderInfo | undefined;
  selectedAvailable: boolean;
  selectedModeSupported: boolean;
  supportedModes: ManagedPermissionMode[];
} {
  // Only auto-pick an available provider once when nothing is selected yet;
  // never silently swap an already-shown provider or auto-widen a selected permission mode on refresh (F5)
  let provider = currentProvider;
  let permissionMode = currentMode;
  if (provider === null) {
    const firstAvail = providers.find((p) => p.available);
    if (firstAvail) {
      provider = firstAvail.id;
      if (firstAvail.supportedPermissionModes.length > 0) {
        permissionMode = firstAvail.supportedPermissionModes[0];
      }
    }
  }
  const selectedProvider = providers.find((p) => p.id === provider);
  const selectedAvailable = Boolean(selectedProvider?.available);
  const supportedModes: ManagedPermissionMode[] =
    selectedProvider?.supportedPermissionModes && selectedProvider.supportedPermissionModes.length > 0
      ? selectedProvider.supportedPermissionModes
      : ["read-only"];
  const selectedModeSupported = supportedModes.includes(permissionMode);
  return {
    provider,
    permissionMode,
    selectedProvider,
    selectedAvailable,
    selectedModeSupported,
    supportedModes,
  };
}

export function selectProviderInForm(
  currentProvider: ManagedProviderId | null,
  currentMode: ManagedPermissionMode,
  target: LocalProviderInfo,
): { provider: ManagedProviderId; permissionMode: ManagedPermissionMode } {
  // Clicking the already-selected provider is a no-op so explicit mode choices (e.g. read-only) never reset (R2-3)
  if (currentProvider === target.id) {
    return { provider: target.id, permissionMode: currentMode };
  }
  if (target.supportedPermissionModes.includes(currentMode)) {
    return { provider: target.id, permissionMode: currentMode };
  }
  const fallback = target.supportedPermissionModes.includes("read-only")
    ? "read-only"
    : target.supportedPermissionModes[0] ?? "read-only";
  return { provider: target.id, permissionMode: fallback };
}

export function resolveAdoptPermissionMode(
  savedMode: ManagedPermissionMode | undefined,
  supportedModes: ManagedPermissionMode[],
): { mode: ManagedPermissionMode; supported: boolean } {
  // Preserve explicit per-session adoption permission across desk switches and capability refreshes; never auto-widen (F4)
  if (savedMode) {
    return {
      mode: savedMode,
      supported: supportedModes.length === 0 || supportedModes.includes(savedMode),
    };
  }
  const initial = supportedModes[0] ?? "read-only";
  return { mode: initial, supported: true };
}

export function resolvePairConfigFromInputs(
  rawHash: string,
  storedToken: string | null,
  storedPort: string | null,
): {
  token: string;
  port: number;
  changedHash: boolean;
  shouldPersistToken: boolean;
  shouldPersistPort: boolean;
} {
  const params = new URLSearchParams(rawHash.replace(/^#/, ""));
  const hashToken = params.get("bridgeToken")?.trim() || "";
  const hashPort = params.get("bridgePort")?.trim() || "";
  let changedHash = false;
  let shouldPersistToken = false;
  let shouldPersistPort = false;

  let token = "";
  let acceptedHashToken = false;
  if (hashToken) {
    changedHash = true;
    if (isValidBridgeToken(hashToken)) {
      token = hashToken;
      acceptedHashToken = true;
      shouldPersistToken = true;
    }
  }
  if (!token) {
    const cleanStored = storedToken || "";
    token = isValidBridgeToken(cleanStored) ? cleanStored.trim() : "";
  }

  let port = normalizeBridgePort(storedPort);
  if (hashPort) {
    changedHash = true;
    // Never redirect an existing stored pairing token to a different loopback port without a valid new bridgeToken (F3)
    const candidatePort = normalizeBridgePort(hashPort);
    if (acceptedHashToken || !token || candidatePort === port) {
      port = candidatePort;
      shouldPersistPort = true;
    }
  } else if (acceptedHashToken) {
    // Pairing link without bridgePort explicitly targets the default bridge port, clearing stale custom ports
    port = DEFAULT_BRIDGE_PORT;
    shouldPersistPort = true;
  }

  return { token, port, changedHash, shouldPersistToken, shouldPersistPort };
}

function readInitialPairConfig(): { token: string; port: number } {
  if (typeof window === "undefined") {
    return { token: "", port: DEFAULT_BRIDGE_PORT };
  }
  try {
    const resolved = resolvePairConfigFromInputs(
      window.location.hash,
      window.localStorage.getItem(TOKEN_STORAGE_KEY),
      window.localStorage.getItem(PORT_STORAGE_KEY),
    );
    if (resolved.shouldPersistToken) {
      window.localStorage.setItem(TOKEN_STORAGE_KEY, resolved.token);
    }
    if (resolved.shouldPersistPort) {
      window.localStorage.setItem(PORT_STORAGE_KEY, String(resolved.port));
    }
    if (resolved.changedHash) {
      const cleanUrl = `${window.location.pathname}${window.location.search}`;
      window.history.replaceState({}, "", cleanUrl);
    }
    return { token: resolved.token, port: resolved.port };
  } catch {
    return { token: "", port: DEFAULT_BRIDGE_PORT };
  }
}

export function useLocalBridge(lang: Lang = "zh"): LocalBridgeState {
  const copyRef = useRef(getCopy(lang));
  copyRef.current = getCopy(lang);
  const initialRef = useRef<{ token: string; port: number } | null>(null);
  if (!initialRef.current) initialRef.current = readInitialPairConfig();

  const [bridgeToken, setBridgeToken] = useState<string>(initialRef.current.token);
  const [bridgePort, setBridgePort] = useState<number>(initialRef.current.port);
  const [localOnline, setLocalOnline] = useState(false);
  const [authRequired, setAuthRequired] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [controlCapable, setControlCapable] = useState(false);
  const [startBusy, setStartBusy] = useState(false);
  const startBusyRef = useRef(false);
  const [providers, setProviders] = useState<LocalProviderInfo[]>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceOption[]>([]);
  const [localTargets, setLocalTargets] = useState<Record<string, LocalBridgeTarget>>({});
  const [managedSessions, setManagedSessions] = useState<Record<string, ManagedSessionSnapshot>>({});
  const [hooksStatus, setHooksStatus] = useState<LocalHookToolStatus[]>([]);
  const [hooksBusy, setHooksBusy] = useState(false);
  const [hooksFeedback, setHooksFeedback] = useState<string | null>(null);
  const pendingApprovals = useMemo<PendingApproval[]>(() => {
    const list: PendingApproval[] = [];
    for (const s of Object.values(managedSessions)) {
      for (const ap of s.pendingApprovals ?? []) list.push(ap);
    }
    list.sort((a, b) => a.createdAt - b.createdAt);
    return list;
  }, [managedSessions]);

  const bridgeUrl = `http://127.0.0.1:${bridgePort}`;
  const tokenRef = useRef(bridgeToken);
  tokenRef.current = bridgeToken;
  const urlRef = useRef(bridgeUrl);
  urlRef.current = bridgeUrl;
  const authedRef = useRef(authenticated);
  authedRef.current = authenticated;
  // Separate monotonic epochs: authEpoch guards /health across token/port changes;
  // privateEpoch also advances whenever /health loses auth or SSE tears down so late HTTP/SSE frames never restore private state (F10).
  const authEpochRef = useRef(0);
  const privateEpochRef = useRef(0);
  const removedSessionIdsRef = useRef<Set<string>>(new Set());
  const canCommitForEpoch = useCallback((reqPrivateEpoch: number): boolean => {
    return (
      reqPrivateEpoch === privateEpochRef.current &&
      authedRef.current &&
      isValidBridgeToken(tokenRef.current)
    );
  }, []);

  const buildHeaders = useCallback((json = false): Record<string, string> => {
    const h: Record<string, string> = {};
    if (json) h["Content-Type"] = "application/json";
    if (isValidBridgeToken(tokenRef.current)) h["X-Bridge-Token"] = tokenRef.current.trim();
    return h;
  }, []);

  const saveToken = useCallback((raw: string): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) {
      authEpochRef.current += 1;
      privateEpochRef.current += 1;
      authedRef.current = false;
      startBusyRef.current = false;
      setStartBusy(false);
      tokenRef.current = "";
      setBridgeToken("");
      setAuthenticated(false);
      removedSessionIdsRef.current.clear();
      setManagedSessions({});
      setWorkspaces([]);
      setLocalTargets({});
      setHooksStatus([]);
      setHooksFeedback(null);
      try {
        window.localStorage.removeItem(TOKEN_STORAGE_KEY);
      } catch {
        // ignore
      }
      return true;
    }
    if (!isValidBridgeToken(trimmed)) {
      return false;
    }
    if (trimmed !== tokenRef.current) {
      authEpochRef.current += 1;
      privateEpochRef.current += 1;
      authedRef.current = false;
      startBusyRef.current = false;
      setStartBusy(false);
      removedSessionIdsRef.current.clear();
      // Immediately clear previous pairing auth/targets on token-only change while re-verifying (R2-6)
      setAuthenticated(false);
      setLocalTargets({});
      setManagedSessions({});
      setWorkspaces([]);
      setHooksStatus([]);
      setHooksFeedback(null);
    }
    tokenRef.current = trimmed;
    setBridgeToken(trimmed);
    try {
      window.localStorage.setItem(TOKEN_STORAGE_KEY, trimmed);
    } catch {
      // ignore
    }
    return true;
  }, []);

  const savePort = useCallback((rawPort: number) => {
    const valid = normalizeBridgePort(rawPort);
    authEpochRef.current += 1;
    privateEpochRef.current += 1;
    authedRef.current = false;
    startBusyRef.current = false;
    setStartBusy(false);
    urlRef.current = `http://127.0.0.1:${valid}`;
    setBridgePort(valid);
    setAuthenticated(false);
    removedSessionIdsRef.current.clear();
    setManagedSessions({});
    setWorkspaces([]);
    setLocalTargets({});
    setHooksStatus([]);
    setHooksFeedback(null);
    try {
      window.localStorage.setItem(PORT_STORAGE_KEY, String(valid));
    } catch {
      // ignore
    }
  }, []);

  const clearToken = useCallback(() => {
    saveToken("");
  }, [saveToken]);

  // Consume replacement pairing URL fragments even when navigated in-place in an already-mounted tab (F9)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onHashChange = () => {
      try {
        const resolved = resolvePairConfigFromInputs(
          window.location.hash,
          tokenRef.current,
          String(bridgePort),
        );
        if (!resolved.changedHash) return;
        if (resolved.shouldPersistToken && resolved.token !== tokenRef.current) {
          saveToken(resolved.token);
        }
        if (resolved.shouldPersistPort && resolved.port !== bridgePort) {
          savePort(resolved.port);
        }
        const cleanUrl = `${window.location.pathname}${window.location.search}`;
        window.history.replaceState({}, "", cleanUrl);
      } catch {
        // ignore
      }
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [bridgePort, saveToken, savePort]);

  const ensureLocalToken = useCallback(() => {
    if (isValidBridgeToken(tokenRef.current)) return tokenRef.current.trim();
    const generated = generateBrowserToken();
    saveToken(generated);
    return generated;
  }, [saveToken]);

  const refreshWorkspaces = useCallback(async () => {
    const reqEpoch = privateEpochRef.current;
    try {
      const resp = await loopbackFetch(`${urlRef.current}/managed/workspaces`, {
        headers: buildHeaders(),
      });
      if (!resp.ok || !canCommitForEpoch(reqEpoch)) return;
      const data = (await resp.json()) as { ok?: boolean; workspaces?: WorkspaceOption[] };
      if (data.ok && Array.isArray(data.workspaces) && canCommitForEpoch(reqEpoch)) {
        setWorkspaces(data.workspaces);
      }
    } catch {
      // ignore
    }
  }, [buildHeaders, canCommitForEpoch]);

  // 1. Periodic /health probe (2s while waiting to pair, 5s once paired)
  useEffect(() => {
    let active = true;
    const probe = async () => {
      const reqEpoch = authEpochRef.current;
      try {
        const controller = new AbortController();
        const t = window.setTimeout(() => controller.abort(), 4000);
        const resp = await loopbackFetch(`${urlRef.current}/health`, {
          signal: controller.signal,
          headers: buildHeaders(),
        });
        window.clearTimeout(t);
        if (!active || reqEpoch !== authEpochRef.current) return;
        if (!resp.ok) {
          if (authedRef.current) {
            privateEpochRef.current += 1;
            authedRef.current = false;
            setAuthenticated(false);
          }
          setLocalOnline(false);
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
        if (!active || reqEpoch !== authEpochRef.current) return;
        if (data.ok) {
          const nextAuthed = Boolean(data.authenticated);
          if (authedRef.current && !nextAuthed) {
            privateEpochRef.current += 1;
          }
          authedRef.current = nextAuthed;
          setLocalOnline(true);
          setAuthRequired(Boolean(data.authRequired));
          setAuthenticated(nextAuthed);
          setControlCapable(Boolean(data.controlCapable));
          if (Array.isArray(data.providers)) setProviders(data.providers);
          const map: Record<string, LocalBridgeTarget> = {};
          for (const item of data.targets ?? []) map[item.sessionId] = item;
          setLocalTargets(map);
        } else {
          if (authedRef.current) {
            privateEpochRef.current += 1;
            authedRef.current = false;
            setAuthenticated(false);
          }
          setLocalOnline(false);
        }
      } catch {
        if (active && reqEpoch === authEpochRef.current) {
          if (authedRef.current) {
            privateEpochRef.current += 1;
            authedRef.current = false;
          }
          setLocalOnline(false);
          setAuthenticated(false);
        }
      }
    };
    probe();
    const pollMs = authenticated ? 5000 : 2000;
    const iv = window.setInterval(probe, pollMs);
    return () => {
      active = false;
      window.clearInterval(iv);
    };
  }, [bridgeToken, bridgePort, authenticated, buildHeaders]);

  // 2. Real-time SSE stream over fetch() with strict X-Bridge-Token HTTP header (zero query-string credentials)
  useEffect(() => {
    if (!localOnline || !authenticated || !controlCapable || !isValidBridgeToken(bridgeToken)) {
      privateEpochRef.current += 1;
      removedSessionIdsRef.current.clear();
      setManagedSessions({});
      return;
    }

    const streamEpoch = privateEpochRef.current;
    refreshWorkspaces();

    const controller = new AbortController();
    let cancelled = false;
    let reconnectTimer: number | null = null;

    const dispatchSse = (eventName: string, rawData: string) => {
      if (cancelled || !canCommitForEpoch(streamEpoch)) return;
      try {
        const parsed = JSON.parse(rawData);
        if (eventName === "snapshot") {
          const data = parsed as {
            sessions?: ManagedSessionSnapshot[];
            providers?: LocalProviderInfo[];
            removedSessionIds?: string[];
          };
          // Record any removals that happened while SSE was backpressured so a delayed Start response cannot reinsert them (R2-4)
          for (const remId of data.removedSessionIds ?? []) {
            if (typeof remId === "string" && remId) removedSessionIdsRef.current.add(remId);
          }
          const map: Record<string, ManagedSessionSnapshot> = {};
          for (const s of data.sessions ?? []) {
            map[s.sessionId] = s;
            removedSessionIdsRef.current.delete(s.sessionId);
          }
          setManagedSessions((prev) => {
            for (const oldId of Object.keys(prev)) {
              if (!ownGet(map, oldId)) removedSessionIdsRef.current.add(oldId);
            }
            return map;
          });
          if (Array.isArray(data.providers)) setProviders(data.providers);
        } else if (eventName === "session_updated") {
          const snap = parsed as ManagedSessionSnapshot;
          if (!snap?.sessionId) return;
          removedSessionIdsRef.current.delete(snap.sessionId);
          setManagedSessions((prev) => {
            if (!canCommitForEpoch(streamEpoch)) return prev;
            return { ...prev, [snap.sessionId]: snap };
          });
        } else if (eventName === "session_removed") {
          const data = parsed as { sessionId?: string };
          if (!data?.sessionId) return;
          removedSessionIdsRef.current.add(data.sessionId);
          setManagedSessions((prev) => {
            if (!canCommitForEpoch(streamEpoch)) return prev;
            const next = { ...prev };
            delete next[data.sessionId!];
            return next;
          });
        }
      } catch {
        // ignore malformed frame
      }
    };

    const connect = async () => {
      try {
        const resp = await loopbackFetch(`${urlRef.current}/managed/events`, {
          headers: {
            Accept: "text/event-stream",
            "X-Bridge-Token": tokenRef.current.trim(),
          },
          signal: controller.signal,
        });
        if (!resp.ok || !resp.body) {
          throw new Error(`SSE HTTP ${resp.status}`);
        }
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (!cancelled && canCommitForEpoch(streamEpoch)) {
          const { done, value } = await reader.read();
          if (done || cancelled || !canCommitForEpoch(streamEpoch)) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            let evName = "message";
            const dataLines: string[] = [];
            for (const line of frame.split("\n")) {
              if (line.startsWith("event:")) evName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length > 0) {
              dispatchSse(evName, dataLines.join("\n"));
            }
          }
        }
      } catch {
        // Reconnect below if still active
      }
      if (!cancelled && canCommitForEpoch(streamEpoch)) {
        reconnectTimer = window.setTimeout(() => {
          if (!cancelled && canCommitForEpoch(streamEpoch)) connect();
        }, 2500);
      }
    };

    connect();
    return () => {
      cancelled = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      controller.abort();
    };
  }, [localOnline, authenticated, controlCapable, bridgeToken, bridgePort, refreshWorkspaces, canCommitForEpoch]);

  const refreshHooksStatus = useCallback(async () => {
    const reqEpoch = privateEpochRef.current;
    try {
      const resp = await loopbackFetch(`${urlRef.current}/hooks/status`, {
        headers: buildHeaders(),
      });
      if (!resp.ok || !canCommitForEpoch(reqEpoch)) return;
      const data = (await resp.json()) as { ok?: boolean; hooks?: LocalHookToolStatus[] };
      if (data.ok && Array.isArray(data.hooks) && canCommitForEpoch(reqEpoch)) {
        setHooksStatus(data.hooks);
      }
    } catch {
      // ignore
    }
  }, [buildHeaders, canCommitForEpoch]);

  const runHooksMutation = useCallback(
    async (path: "/hooks/install" | "/hooks/uninstall", tools?: string[]) => {
      if (!authedRef.current || !isValidBridgeToken(tokenRef.current)) {
        setHooksFeedback(copyRef.current.bridgePairNeeded);
        return false;
      }
      const reqEpoch = privateEpochRef.current;
      setHooksBusy(true);
      setHooksFeedback(null);
      try {
        const resp = await loopbackFetch(`${urlRef.current}${path}`, {
          method: "POST",
          headers: buildHeaders(true),
          body: JSON.stringify(tools && tools.length > 0 ? { tools } : {}),
        });
        const data = (await resp.json().catch(() => null)) as {
          ok?: boolean;
          hooks?: LocalHookToolStatus[];
          message?: string;
        } | null;
        if (!canCommitForEpoch(reqEpoch)) return false;
        if (resp.ok && data?.ok) {
          if (Array.isArray(data.hooks)) setHooksStatus(data.hooks);
          setHooksFeedback(
            path === "/hooks/install"
              ? copyRef.current.bridgeHooksFeedbackInstalled
              : copyRef.current.bridgeHooksFeedbackUninstalled,
          );
          return true;
        }
        setHooksFeedback(data?.message || copyRef.current.bridgeHooksFeedbackFailed);
        return false;
      } catch {
        setHooksFeedback(copyRef.current.bridgeHooksFeedbackFailed);
        return false;
      } finally {
        setHooksBusy(false);
      }
    },
    [buildHeaders, canCommitForEpoch],
  );

  const installLocalHooks = useCallback(
    (tools?: string[]) => runHooksMutation("/hooks/install", tools),
    [runHooksMutation],
  );

  const uninstallLocalHooks = useCallback(
    (tools?: string[]) => runHooksMutation("/hooks/uninstall", tools),
    [runHooksMutation],
  );

  // Hook status is private pairing state: clear it on disconnect or pairing switch, refetch once paired
  useEffect(() => {
    if (!localOnline || !authenticated || !isValidBridgeToken(bridgeToken)) {
      setHooksStatus([]);
      setHooksFeedback(null);
      return;
    }
    void refreshHooksStatus();
  }, [localOnline, authenticated, bridgeToken, bridgePort, refreshHooksStatus]);

  const triggerLocalAction = useCallback(
    async (
      sessionId: string,
      action: "open_session_url" | "focus_app" | "open_folder" | "open_editor" | "resume_terminal",
    ) => {
      try {
        const resp = await loopbackFetch(`${urlRef.current}/action`, {
          method: "POST",
          headers: buildHeaders(true),
          body: JSON.stringify({ sessionId, action }),
        });
        const data = (await resp.json()) as { ok?: boolean; message?: string };
        return {
          ok: Boolean(data.ok),
          message:
            data.message ||
            (resp.ok ? copyRef.current.bridgeErrActionDone : copyRef.current.bridgeErrActionFail),
        };
      } catch {
        setLocalOnline(false);
        return {
          ok: false,
          message: `${copyRef.current.bridgeErrOfflinePrefix}${urlRef.current}${copyRef.current.bridgeErrOfflineSuffix}`,
        };
      }
    },
    [buildHeaders],
  );

  const fetchResumeCmd = useCallback(
    async (sessionId: string) => {
      try {
        const resp = await loopbackFetch(`${urlRef.current}/session/${encodeURIComponent(sessionId)}`, {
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
      const reqAuthEpoch = authEpochRef.current;
      const reqPrivateEpoch = privateEpochRef.current;
      // Never POST a managed task before the active bridge pairing has completed authentication (F5)
      if (!authedRef.current || !isValidBridgeToken(tokenRef.current)) {
        return { ok: false, message: copyRef.current.bridgePairNeeded };
      }
      // App-level single-flight start lock survives Office <-> Workshop unmounts and prevents duplicate tasks (F9)
      if (startBusyRef.current) {
        return { ok: false, message: copyRef.current.newTaskStart };
      }
      startBusyRef.current = true;
      setStartBusy(true);
      try {
        const resp = await loopbackFetch(`${urlRef.current}/managed/sessions`, {
          method: "POST",
          headers: buildHeaders(true),
          body: JSON.stringify(input),
        });
        const data = (await resp.json()) as {
          ok?: boolean;
          session?: ManagedSessionSnapshot;
          message?: string;
        };
        const outcome = resolveMutationOutcome({
          dataOk: Boolean(data.ok),
          session: data.session,
          message: data.message,
          reqAuthEpoch,
          currentAuthEpoch: authEpochRef.current,
          hasValidToken: isValidBridgeToken(tokenRef.current),
          canCommitPrivate: canCommitForEpoch(reqPrivateEpoch),
        });
        if (outcome.shouldCommit && outcome.session) {
          setManagedSessions((prev) =>
            mergeManagedSnapshot(prev, outcome.session!, removedSessionIdsRef.current),
          );
        }
        return {
          ok: outcome.ok,
          session: outcome.session,
          message: outcome.message,
        };
      } catch {
        return { ok: false, message: copyRef.current.bridgeErrStartFail };
      } finally {
        if (authEpochRef.current === reqAuthEpoch) {
          startBusyRef.current = false;
          setStartBusy(false);
        }
      }
    },
    [buildHeaders, canCommitForEpoch],
  );

  const adoptSession = useCallback(
    async (input: {
      sessionId: string;
      prompt: string;
      permissionMode: ManagedPermissionMode;
    }) => {
      const reqAuthEpoch = authEpochRef.current;
      const reqPrivateEpoch = privateEpochRef.current;
      if (!authedRef.current || !isValidBridgeToken(tokenRef.current)) {
        return { ok: false, message: copyRef.current.bridgePairNeeded };
      }
      try {
        const resp = await loopbackFetch(`${urlRef.current}/managed/adopt`, {
          method: "POST",
          headers: buildHeaders(true),
          body: JSON.stringify(input),
        });
        const data = (await resp.json()) as {
          ok?: boolean;
          session?: ManagedSessionSnapshot;
          message?: string;
        };
        const outcome = resolveMutationOutcome({
          dataOk: Boolean(data.ok),
          session: data.session,
          message: data.message,
          reqAuthEpoch,
          currentAuthEpoch: authEpochRef.current,
          hasValidToken: isValidBridgeToken(tokenRef.current),
          canCommitPrivate: canCommitForEpoch(reqPrivateEpoch),
        });
        if (outcome.shouldCommit && outcome.session) {
          setManagedSessions((prev) =>
            mergeManagedSnapshot(prev, outcome.session!, removedSessionIdsRef.current),
          );
        }
        return {
          ok: outcome.ok,
          session: outcome.session,
          message: outcome.message,
        };
      } catch {
        return { ok: false, message: copyRef.current.bridgeErrAdoptFail };
      }
    },
    [buildHeaders, canCommitForEpoch],
  );

  const sendManagedMessage = useCallback(
    async (sessionId: string, text: string) => {
      const reqAuthEpoch = authEpochRef.current;
      const reqPrivateEpoch = privateEpochRef.current;
      if (!authedRef.current || !isValidBridgeToken(tokenRef.current)) {
        return { ok: false, message: copyRef.current.bridgePairNeeded };
      }
      try {
        const resp = await loopbackFetch(
          `${urlRef.current}/managed/sessions/${encodeURIComponent(sessionId)}/message`,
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
        const outcome = resolveMutationOutcome({
          dataOk: Boolean(data.ok),
          session: data.session,
          message: data.message,
          reqAuthEpoch,
          currentAuthEpoch: authEpochRef.current,
          hasValidToken: isValidBridgeToken(tokenRef.current),
          canCommitPrivate: canCommitForEpoch(reqPrivateEpoch),
        });
        if (outcome.shouldCommit && outcome.session) {
          setManagedSessions((prev) =>
            mergeManagedSnapshot(prev, outcome.session!, removedSessionIdsRef.current, {
              allowInsert: false,
            }),
          );
        }
        return {
          ok: outcome.ok,
          session: outcome.session,
          message: outcome.message,
        };
      } catch {
        return { ok: false, message: copyRef.current.bridgeErrSendFail };
      }
    },
    [buildHeaders, canCommitForEpoch],
  );

  const respondApproval = useCallback(
    async (sessionId: string, approvalId: string, decisionId: string, inputValue?: string) => {
      try {
        const payload: { approvalId: string; decisionId: string; inputValue?: string } = {
          approvalId,
          decisionId,
        };
        if (typeof inputValue === "string") {
          payload.inputValue = inputValue;
        }
        const resp = await loopbackFetch(
          `${urlRef.current}/managed/sessions/${encodeURIComponent(sessionId)}/approve`,
          {
            method: "POST",
            headers: buildHeaders(true),
            body: JSON.stringify(payload),
          },
        );
        const data = (await resp.json()) as { ok?: boolean; message?: string };
        return {
          ok: Boolean(data.ok),
          message:
            data.message ||
            (resp.ok ? copyRef.current.bridgeErrApproveDone : copyRef.current.bridgeErrApproveFail),
        };
      } catch {
        return { ok: false, message: copyRef.current.bridgeErrApproveOffline };
      }
    },
    [buildHeaders],
  );

  const interruptManagedSession = useCallback(
    async (sessionId: string) => {
      try {
        const resp = await loopbackFetch(
          `${urlRef.current}/managed/sessions/${encodeURIComponent(sessionId)}/interrupt`,
          {
            method: "POST",
            headers: buildHeaders(true),
          },
        );
        const data = (await resp.json()) as { ok?: boolean; message?: string };
        const ok = Boolean(resp.ok && data.ok);
        return {
          ok,
          message: ok ? data.message : data.message || copyRef.current.bridgeErrInterruptFail,
        };
      } catch {
        return { ok: false, message: copyRef.current.bridgeErrInterruptFail };
      }
    },
    [buildHeaders],
  );

  const closeManagedSession = useCallback(
    async (sessionId: string) => {
      const reqEpoch = privateEpochRef.current;
      try {
        const resp = await loopbackFetch(
          `${urlRef.current}/managed/sessions/${encodeURIComponent(sessionId)}/close`,
          {
            method: "POST",
            headers: buildHeaders(true),
          },
        );
        const data = (await resp.json()) as { ok?: boolean; message?: string };
        if (data.ok && canCommitForEpoch(reqEpoch)) {
          removedSessionIdsRef.current.add(sessionId);
          setManagedSessions((prev) => {
            const next = { ...prev };
            delete next[sessionId];
            return next;
          });
        }
        return { ok: Boolean(data.ok), message: data.message };
      } catch {
        return { ok: false, message: copyRef.current.bridgeErrCloseFail };
      }
    },
    [buildHeaders, canCommitForEpoch],
  );

  return {
    localOnline,
    authRequired,
    authenticated,
    controlCapable,
    startBusy,
    bridgePort,
    bridgeUrl,
    bridgeToken,
    providers,
    workspaces,
    localTargets,
    managedSessions,
    pendingApprovals,
    hooksStatus,
    hooksBusy,
    hooksFeedback,
    refreshHooksStatus,
    installLocalHooks,
    uninstallLocalHooks,
    ensureLocalToken,
    saveToken,
    savePort,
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
