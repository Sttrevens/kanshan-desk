import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ChevronRight,
  Coffee,
  Copy,
  ExternalLink,
  FileDiff,
  FolderOpen,
  GitBranch,
  Hand,
  KeyRound,
  MessageSquare,
  Plus,
  Search,
  Send,
  ShieldAlert,
  Square,
  SquareArrowOutUpRight,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import {
  formatTokens,
  type KanshanSession,
  type ManagedPermissionMode,
  type ProgressionSummary,
  type ThemePack,
  type ZhihuRescueNote,
} from "../../../packages/shared/src/index.ts";
import {
  computeLocalTargetActions,
  ownGet,
  resolveAdoptPermissionMode,
  type LocalBridgeState,
  type ManagedMessage,
  type ManagedSessionSnapshot,
} from "../hooks/useLocalBridge.ts";
import type { OfficePendingState } from "../hooks/useOfficeRoom.ts";
import { localizeSourceMeta, useI18n } from "../i18n.tsx";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { NewTaskSheet } from "./NewTaskSheet.tsx";
import { SimpleMarkdown } from "./SimpleMarkdown.tsx";

interface SessionInspectorProps {
  sessions: KanshanSession[];
  selectedId: string | null;
  detailOpen: boolean;
  theme: ThemePack;
  progression: ProgressionSummary;
  pending: OfficePendingState;
  localBridge: LocalBridgeState;
  isCloudBridgeFresh: boolean;
  onSelect: (id: string, openDetail?: boolean) => void;
  onCloseDetail: () => void;
  onFeedCoffee: (session: KanshanSession) => void;
  onPoke: (session: KanshanSession) => void;
  onRescue: (session: KanshanSession) => void;
}

function formatClock(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

function RescueNoteBox({ note }: { note: ZhihuRescueNote }) {
  const { copy } = useI18n();
  return (
    <div className="rescue-box">
      <div className="session-row-top">
        <strong style={{ fontSize: 12 }}>
          {note.mode === "zhida_api"
            ? copy.rescueModeZhida
            : note.mode === "zhihu_search"
              ? copy.rescueModeSearch
              : note.mode === "hot_grounded"
                ? copy.rescueModeHot
                : copy.rescueModeUnconfigured}
        </strong>
        <span className="panel-sub" style={{ fontSize: 11 }}>
          {note.query.slice(0, 18)}
        </span>
      </div>
      <SimpleMarkdown text={note.answer} />
      {note.references.length > 0 && (
        <div className="ref-links">
          {note.references.slice(0, 3).map((ref, idx) => (
            <a
              key={`${ref.url}-${idx}`}
              href={ref.url}
              target="_blank"
              rel="noreferrer"
              className="ref-link"
            >
              {ref.title}{" "}
              <ExternalLink size={11} style={{ verticalAlign: "-1px" }} />
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

function DiffViewer({ diff }: { diff: string }) {
  const { copy } = useI18n();
  const lines = diff.split("\n");
  return (
    <div className="diff-viewer" role="region" aria-label={copy.inspectorDiffRegionAria}>
      {lines.map((line, i) => {
        const cls =
          line.startsWith("+") && !line.startsWith("+++")
            ? "diff-line add"
            : line.startsWith("-") && !line.startsWith("---")
              ? "diff-line del"
              : line.startsWith("@@") || line.startsWith("diff --git")
                ? "diff-line hunk"
                : "diff-line";
        return (
          <div key={i} className={cls}>
            {line || " "}
          </div>
        );
      })}
    </div>
  );
}

function ManagedMessageBubble({
  msg,
  onRescueError,
}: {
  msg: ManagedMessage;
  onRescueError?: () => void;
}) {
  const { copy } = useI18n();
  const [expanded, setExpanded] = useState(false);

  if (msg.role === "user") {
    return (
      <div className="chat-msg role-user">
        <div className="chat-msg-text">{msg.text}</div>
      </div>
    );
  }

  if (msg.role === "reasoning") {
    if (!msg.text.trim()) return null;
    return (
      <details className="chat-reasoning" open={msg.streaming}>
        <summary>{msg.streaming ? copy.msgThinkingLive : copy.msgThinkingDone}</summary>
        <div className="chat-reasoning-body">{msg.text}</div>
      </details>
    );
  }

  if (msg.role === "tool") {
    const parts = msg.text.split("\n---\n");
    const head = parts[0] || msg.title || copy.msgToolFallback;
    const output = parts.slice(1).join("\n---\n");
    const statusText =
      msg.toolStatus === "running"
        ? copy.msgToolRunning
        : msg.toolStatus === "failed"
          ? copy.msgToolFailed
          : msg.toolStatus === "declined"
            ? copy.msgToolDeclined
            : copy.msgToolCompleted;
    return (
      <div className={`chat-tool status-${msg.toolStatus || "completed"}`}>
        <button
          type="button"
          className="chat-tool-head"
          onClick={() => output && setExpanded((v) => !v)}
        >
          <span className="chat-tool-left">
            <Wrench size={12} />
            <strong>{msg.toolName || copy.msgToolNameFallback}</strong>
            <span className="chat-tool-cmd">{head}</span>
          </span>
          <span className="chat-tool-status">{statusText}</span>
        </button>
        {expanded && output && <pre className="chat-tool-out">{output}</pre>}
      </div>
    );
  }

  if (msg.role === "error") {
    return (
      <div className="chat-msg role-error">
        {msg.title && <strong style={{ fontSize: 12 }}>{msg.title}</strong>}
        <div className="chat-msg-text">{msg.text}</div>
        {onRescueError && (
          <button type="button" className="ghost-btn" style={{ marginTop: 6 }} onClick={onRescueError}>
            <Search size={12} />
            <span>{copy.inspectorRescue}</span>
          </button>
        )}
      </div>
    );
  }

  if (msg.role === "system") {
    return <div className="chat-system-note">{msg.text}</div>;
  }

  return (
    <div className={`chat-msg role-assistant ${msg.streaming ? "streaming" : ""}`}>
      <SimpleMarkdown text={msg.text || (msg.streaming ? copy.msgGenerating : "")} />
    </div>
  );
}

export function SessionInspector({
  sessions,
  selectedId,
  detailOpen,
  theme,
  progression,
  pending,
  localBridge,
  isCloudBridgeFresh,
  onSelect,
  onCloseDetail,
  onFeedCoffee,
  onPoke,
  onRescue,
}: SessionInspectorProps) {
  const { lang, copy } = useI18n();
  // Never fall back to an unrelated session when detailOpen targets a newly created/adopted session still syncing (R2-2)
  const exactSession = selectedId ? sessions.find((s) => s.sessionId === selectedId) ?? null : null;
  const selected = detailOpen && selectedId ? exactSession : exactSession ?? sessions[0] ?? null;
  const selectedManaged: ManagedSessionSnapshot | undefined = selectedId
    ? ownGet(localBridge.managedSessions, selectedId)
    : selected
      ? ownGet(localBridge.managedSessions, selected.sessionId)
      : undefined;

  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [pairDraft, setPairDraft] = useState("");
  const [pairError, setPairError] = useState<string | null>(null);
  const [jumpFeedback, setJumpFeedback] = useState<string | null>(null);
  const [jumpBusy, setJumpBusy] = useState(false);
  const [draftsBySession, setDraftsBySession] = useState<Record<string, string>>({});
  const [sendBusy, setSendBusy] = useState(false);
  // Scope interrupt busy state per session so a pending Stop on session A never disables Stop on session B (R2-2)
  const [interruptBusyBySession, setInterruptBusyBySession] = useState<Record<string, boolean>>({});
  const [adoptModesBySession, setAdoptModesBySession] = useState<
    Record<string, ManagedPermissionMode>
  >({});
  const [detailView, setDetailView] = useState<"chat" | "diff">("chat");
  const threadBottomRef = useRef<HTMLDivElement | null>(null);

  const activeSessionKey = selected?.sessionId ?? "__none__";
  const activeSessionKeyRef = useRef(activeSessionKey);
  activeSessionKeyRef.current = activeSessionKey;
  const composerText = ownGet(draftsBySession, activeSessionKey) ?? "";
  const interruptBusy = selectedManaged ? Boolean(ownGet(interruptBusyBySession, selectedManaged.sessionId)) : false;

  const selectedLocalTarget = selected ? ownGet(localBridge.localTargets, selected.sessionId) : undefined;
  const adoptProviderInfo = selectedLocalTarget?.managedProvider
    ? localBridge.providers.find((p) => p.id === selectedLocalTarget.managedProvider)
    : undefined;
  const adoptSupportedModes: ManagedPermissionMode[] =
    adoptProviderInfo?.supportedPermissionModes && adoptProviderInfo.supportedPermissionModes.length > 0
      ? adoptProviderInfo.supportedPermissionModes
      : [];
  const { mode: adoptMode, supported: adoptModeSupported } = resolveAdoptPermissionMode(
    ownGet(adoptModesBySession, activeSessionKey),
    adoptSupportedModes,
  );
  const setAdoptMode = (next: ManagedPermissionMode) => {
    setAdoptModesBySession((prev) => ({ ...prev, [activeSessionKey]: next }));
  };
  const setComposerText = (next: string) => {
    setDraftsBySession((prev) => ({ ...prev, [activeSessionKey]: next }));
    // Pin the currently displayed adoption permission mode as soon as the user drafts under it
    // so a background capability refresh can never silently switch/widen the submitted permission (F4)
    if (!selectedManaged && adoptSupportedModes.length > 0) {
      setAdoptModesBySession((prev) =>
        ownGet(prev, activeSessionKey) ? prev : { ...prev, [activeSessionKey]: adoptMode },
      );
    }
  };

  // Pin initial displayed adoption mode for passive adoptable sessions once capabilities are known (F4)
  useEffect(() => {
    if (!selected || selectedManaged || adoptSupportedModes.length === 0) return;
    setAdoptModesBySession((prev) =>
      ownGet(prev, selected.sessionId) ? prev : { ...prev, [selected.sessionId]: adoptSupportedModes[0] },
    );
  }, [selected?.sessionId, selectedManaged, adoptSupportedModes.join(",")]);
  const renderedAdoptModes: ManagedPermissionMode[] =
    adoptSupportedModes.length > 0
      ? adoptSupportedModes.includes(adoptMode)
        ? adoptSupportedModes
        : [adoptMode, ...adoptSupportedModes]
      : [adoptMode];

  const preserveFeedbackForSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (preserveFeedbackForSessionRef.current === selected?.sessionId) {
      preserveFeedbackForSessionRef.current = null;
    } else {
      setJumpFeedback(null);
    }
    setDetailView("chat");
  }, [selected?.sessionId]);

  useEffect(() => {
    if (selectedManaged && detailView === "chat") {
      threadBottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [selectedManaged?.messages.length, selectedManaged?.updatedAt, detailView]);

  const handleLocalAction = async (
    sessionId: string,
    action: "open_session_url" | "focus_app" | "open_folder" | "open_editor" | "resume_terminal",
  ) => {
    setJumpBusy(true);
    setJumpFeedback(null);
    const res = await localBridge.triggerLocalAction(sessionId, action);
    setJumpFeedback(res.message);
    setJumpBusy(false);
  };

  const handleCopyResume = async (sessionId: string) => {
    setJumpFeedback(null);
    const reqPairingKey = prevPairingKeyRef.current;
    const cmd = await localBridge.fetchResumeCmd(sessionId);
    if (prevPairingKeyRef.current !== reqPairingKey) return;
    if (!cmd) {
      setJumpFeedback(copy.inspectorNoResumeCmd);
      return;
    }
    try {
      await navigator.clipboard.writeText(cmd);
      if (prevPairingKeyRef.current !== reqPairingKey) return;
      setJumpFeedback(`${copy.inspectorCopiedResumePrefix}${cmd}`);
    } catch {
      if (prevPairingKeyRef.current !== reqPairingKey) return;
      setJumpFeedback(`${copy.inspectorResumeCmdPrefix}${cmd}`);
    }
  };

  const handleSendManaged = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!selectedManaged) return;
    const reqPairingKey = prevPairingKeyRef.current;
    const targetSessionId = selectedManaged.sessionId;
    const text = (ownGet(draftsBySession, targetSessionId) ?? "").trim();
    if (!text || sendBusy) return;
    setSendBusy(true);
    setJumpFeedback(null);
    setDraftsBySession((prev) => ({ ...prev, [targetSessionId]: "" }));
    const res = await localBridge.sendManagedMessage(targetSessionId, text);
    // Never restore drafts, clear newer-pairing busy state, or surface stale errors after the bridge pairing endpoint/token switched (F9)
    if (prevPairingKeyRef.current !== reqPairingKey) return;
    setSendBusy(false);
    if (!res.ok && res.message) {
      setJumpFeedback(res.message);
      setDraftsBySession((prev) => ({ ...prev, [targetSessionId]: text }));
    }
  };

  const handleAdoptSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    const reqPairingKey = prevPairingKeyRef.current;
    const targetSessionId = selected.sessionId;
    const text = (ownGet(draftsBySession, targetSessionId) ?? "").trim();
    if (!text || !adoptModeSupported || sendBusy) return;
    setSendBusy(true);
    setJumpFeedback(null);
    const res = await localBridge.adoptSession({
      sessionId: targetSessionId,
      prompt: text,
      permissionMode: adoptMode,
    });
    if (prevPairingKeyRef.current !== reqPairingKey) return;
    setSendBusy(false);
    if (res.session) {
      setDraftsBySession((prev) => ({ ...prev, [targetSessionId]: "" }));
      setAdoptModesBySession((prev) => {
        const next = { ...prev };
        delete next[targetSessionId];
        return next;
      });
      if (!res.ok && res.message) {
        preserveFeedbackForSessionRef.current = res.session.sessionId;
        setJumpFeedback(res.message);
      }
      onSelect(res.session.sessionId, true);
    } else {
      setJumpFeedback(res.message || copy.inspectorAdoptFail);
    }
  };

  const handleInterruptManaged = async () => {
    if (!selectedManaged) return;
    const reqPairingKey = prevPairingKeyRef.current;
    const targetSessionId = selectedManaged.sessionId;
    if (ownGet(interruptBusyBySession, targetSessionId)) return;
    setInterruptBusyBySession((prev) => ({ ...prev, [targetSessionId]: true }));
    setJumpFeedback(null);
    try {
      const res = await localBridge.interruptManagedSession(targetSessionId);
      if (
        prevPairingKeyRef.current === reqPairingKey &&
        !res.ok &&
        activeSessionKeyRef.current === targetSessionId
      ) {
        setJumpFeedback(res.message || copy.bridgeErrInterruptFail);
      }
    } finally {
      if (prevPairingKeyRef.current === reqPairingKey) {
        setInterruptBusyBySession((prev) => {
          if (!prev[targetSessionId]) return prev;
          const next = { ...prev };
          delete next[targetSessionId];
          return next;
        });
      }
    }
  };

  const handleCloseManaged = async () => {
    if (!selectedManaged) return;
    const reqPairingKey = prevPairingKeyRef.current;
    setJumpFeedback(null);
    const res = await localBridge.closeManagedSession(selectedManaged.sessionId);
    if (prevPairingKeyRef.current !== reqPairingKey) return;
    if (res.ok) {
      onCloseDetail();
    } else {
      setJumpFeedback(res.message || copy.bridgeErrCloseFail);
    }
  };

  // Reset open new-task form and unsent drafts whenever bridge pairing endpoint or token changes (F5)
  const pairingKey = `${localBridge.bridgeUrl}:${localBridge.bridgeToken}`;
  const prevPairingKeyRef = useRef(pairingKey);
  useEffect(() => {
    if (prevPairingKeyRef.current !== pairingKey) {
      prevPairingKeyRef.current = pairingKey;
      setNewTaskOpen(false);
      setSendBusy(false);
      setDraftsBySession({});
      setInterruptBusyBySession({});
      setAdoptModesBySession({});
      setJumpFeedback(null);
    }
  }, [pairingKey]);

  // Keep NewTaskSheet mounted across transient /health blips for the same pairing so drafts survive (R2-1),
  // while still closing & remounting via `pairingKey` whenever bridgeUrl or bridgeToken changes (F5).
  // Use App-level `localBridge.startBusy` so tab switches (Office <-> Workshop) can never drop the in-flight Start lock (F9).
  if (newTaskOpen && Boolean(localBridge.bridgeToken)) {
    return (
      <NewTaskSheet
        key={pairingKey}
        authenticated={localBridge.authenticated}
        startPending={localBridge.startBusy}
        providers={localBridge.providers}
        workspaces={localBridge.workspaces}
        onClose={() => {
          if (!localBridge.startBusy) setNewTaskOpen(false);
        }}
        onStart={localBridge.startManagedSession}
        onCreated={(created) => {
          setNewTaskOpen(false);
          onSelect(created.sessionId, true);
        }}
      />
    );
  }

  // Level-2 Drill-Down: LIVE MANAGED THREAD VIEW (T3 Code Control Plane, Zero Black Box!)
  if (detailOpen && selectedManaged) {
    const meta = localizeSourceMeta(selectedManaged.provider, lang);
    const localTarget = ownGet(localBridge.localTargets, selectedManaged.sessionId);
    const canFolder = Boolean(localTarget?.canOpenFolder);
    const hasDiff = Boolean(selectedManaged.latestDiff);

    return (
      <div className="managed-drawer">
        <div className="drill-head">
          <button type="button" className="back-btn" onClick={onCloseDetail}>
            <ArrowLeft size={14} />
            <span>
              {copy.inspectorAllDesks} ({sessions.length})
            </span>
          </button>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <span className="mode-tag managed">{copy.managedTag}</span>
            <span className="source-chip" style={{ background: meta.badgeColor }}>
              {meta.shortLabel}
            </span>
          </div>
        </div>

        <div className="drill-title-block">
          <strong className="drill-title">{selectedManaged.title}</strong>
          <div className="drill-meta-row tabular">
            <span>{selectedManaged.projectName}</span>
            {selectedManaged.gitBranch && (
              <span className="branch-pill">
                <GitBranch size={11} />
                {selectedManaged.gitBranch}
              </span>
            )}
            <span>{formatTokens(selectedManaged.tokensUsed)} tokens</span>
            <span>{theme.copyMap[selectedManaged.state]}</span>
          </div>
          <div className="action-row" style={{ marginTop: 2 }}>
            {canFolder && (
              <button
                type="button"
                className="ghost-btn compact-btn"
                disabled={jumpBusy}
                onClick={() => handleLocalAction(selectedManaged.sessionId, "open_folder")}
              >
                <FolderOpen size={12} />
                <span>Finder</span>
              </button>
            )}
            {canFolder && localTarget?.editorLabel && (
              <button
                type="button"
                className="ghost-btn compact-btn"
                disabled={jumpBusy}
                onClick={() => handleLocalAction(selectedManaged.sessionId, "open_editor")}
              >
                <SquareArrowOutUpRight size={12} />
                <span>{localTarget.editorLabel}</span>
              </button>
            )}
            {selectedManaged.canInterrupt && (
              <button
                type="button"
                className="danger-btn compact-btn"
                disabled={interruptBusy}
                aria-busy={interruptBusy}
                onClick={handleInterruptManaged}
              >
                <Square size={11} />
                <span>{copy.managedStopAction}</span>
              </button>
            )}
            <button
              type="button"
              className="ghost-btn compact-btn"
              onClick={handleCloseManaged}
              title={copy.inspectorManagedCloseTitle}
            >
              <X size={12} />
              <span>{copy.managedCloseAction}</span>
            </button>
          </div>
        </div>

        {selectedManaged.pendingApprovals.length > 0 && (
          <div className="approval-stack">
            {selectedManaged.pendingApprovals.map((ap) => (
              <ApprovalCard key={ap.id} approval={ap} onDecide={localBridge.respondApproval} />
            ))}
          </div>
        )}

        {hasDiff && (
          <div className="segmented-tabs">
            <button
              type="button"
              className={`seg-tab ${detailView === "chat" ? "active" : ""}`}
              onClick={() => setDetailView("chat")}
            >
              <MessageSquare size={12} />
              <span>{copy.diffTabChat}</span>
            </button>
            <button
              type="button"
              className={`seg-tab ${detailView === "diff" ? "active" : ""}`}
              onClick={() => setDetailView("diff")}
            >
              <FileDiff size={12} />
              <span>{copy.diffTabCode}</span>
            </button>
          </div>
        )}

        {detailView === "diff" && selectedManaged.latestDiff ? (
          <DiffViewer diff={selectedManaged.latestDiff} />
        ) : (
          <div className="chat-thread" role="log" aria-live="polite">
            {selectedManaged.messages.length === 0 ? (
              <p className="panel-sub" style={{ fontSize: 12 }}>
                {copy.inspectorManagedWaiting}
              </p>
            ) : (
              selectedManaged.messages.map((m) => (
                <ManagedMessageBubble
                  key={m.id}
                  msg={m}
                  onRescueError={m.role === "error" && selected ? () => onRescue(selected) : undefined}
                />
              ))
            )}
            <div ref={threadBottomRef} />
          </div>
        )}

        {selected?.rescueNote && <RescueNoteBox note={selected.rescueNote} />}

        {jumpFeedback && <div className="feedback-banner" style={{ fontSize: 12 }}>{jumpFeedback}</div>}

        <form className="managed-composer" onSubmit={handleSendManaged}>
          <textarea
            className="composer-textarea"
            rows={2}
            value={composerText}
            disabled={selectedManaged.exited || sendBusy}
            placeholder={
              selectedManaged.exited
                ? copy.inspectorManagedExited
                : copy.managedComposerPlaceholder
            }
            onChange={(e) => setComposerText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                handleSendManaged();
              }
            }}
          />
          <div className="composer-footer">
            <span className="panel-sub" style={{ fontSize: 11 }}>
              {copy.inspectorLocalLoopbackNote}
            </span>
            <div style={{ display: "inline-flex", gap: 6 }}>
              {selectedManaged.canInterrupt && (
                <button
                  type="button"
                  className="danger-btn compact-btn"
                  disabled={interruptBusy}
                  aria-busy={interruptBusy}
                  onClick={handleInterruptManaged}
                >
                  <Square size={11} />
                  <span>{copy.managedStopAction}</span>
                </button>
              )}
              <button
                type="submit"
                className="primary-btn compact-btn"
                disabled={!composerText.trim() || selectedManaged.exited || sendBusy}
                aria-busy={sendBusy}
              >
                <Send size={12} />
                <span>{copy.managedSendAction}</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    );
  }

  // Waiting state when detail view targets a newly started/adopted session not yet synced over SSE/room (R2-2)
  if (detailOpen && selectedId && !selected && !selectedManaged) {
    return (
      <div className="managed-drawer">
        <div className="drill-head">
          <button type="button" className="back-btn" onClick={onCloseDetail}>
            <ArrowLeft size={14} />
            <span>
              {copy.inspectorAllDesks} ({sessions.length})
            </span>
          </button>
          <span className="mode-tag managed">{copy.managedTag}</span>
        </div>
        <p className="panel-sub" style={{ fontSize: 12, padding: "12px 4px" }}>
          {copy.inspectorManagedWaiting}
        </p>
      </div>
    );
  }

  // Level-2 Drill-Down: PASSIVE OBSERVER / ADOPTABLE SESSION VIEW
  if (detailOpen && selected) {
    const meta = localizeSourceMeta(selected.source, lang);
    const localTarget = ownGet(localBridge.localTargets, selected.sessionId);
    const {
      canSessionUrl,
      canFocus,
      canFolder,
      canResume,
      canCopyResume: hasResumeCmd,
    } = computeLocalTargetActions(localTarget);
    const canAdopt = Boolean(
      localBridge.localOnline &&
        localBridge.authenticated &&
        localBridge.controlCapable &&
        localTarget?.canAdopt,
    );
    const hasExactSessionJump = canSessionUrl || canResume;
    const steps = selected.recentSteps ?? [];

    return (
      <>
        <div className="drill-head">
          <button type="button" className="back-btn" onClick={onCloseDetail}>
            <ArrowLeft size={14} />
            <span>
              {copy.inspectorAllDesks} ({sessions.length})
            </span>
          </button>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <span className="mode-tag observer">{copy.observerTag}</span>
            <span className="source-chip" style={{ background: meta.badgeColor }}>
              {meta.label}
            </span>
          </div>
        </div>

        <div className="drill-title-block">
          <strong className="drill-title">{selected.sessionTitle}</strong>
          <div className="drill-meta-row tabular">
            <span>{selected.projectName}</span>
            {selected.gitBranch && (
              <span className="branch-pill">
                <GitBranch size={11} />
                {selected.gitBranch}
              </span>
            )}
            <span>{formatTokens(selected.tokensUsed)} tokens</span>
            <span>
              {copy.inspectorDeliveredPrefix}
              {selected.completedTasks}
              {copy.inspectorDeliveredSuffix}
            </span>
          </div>
          {selected.currentTask && selected.currentTask !== selected.sessionTitle && (
            <p className="drill-task-box">{selected.currentTask}</p>
          )}
        </div>

        {canAdopt && (
          <form className="adopt-box" onSubmit={handleAdoptSend}>
            <div className="section-mini-head" style={{ marginBottom: 4 }}>
              <span>{copy.adoptComposerTitle}</span>
              <select
                className="mini-select"
                value={adoptMode}
                aria-label={copy.inspectorAdoptPermAria}
                onChange={(e) => setAdoptMode(e.target.value as ManagedPermissionMode)}
              >
                {renderedAdoptModes.map((m) => (
                  <option
                    key={m}
                    value={m}
                    disabled={adoptSupportedModes.length > 0 && !adoptSupportedModes.includes(m)}
                  >
                    {m === "ask"
                      ? copy.permAskLabel
                      : m === "workspace-write"
                        ? copy.permWriteLabel
                        : m === "host-write"
                          ? copy.permHostWriteLabel
                          : copy.permReadLabel}
                  </option>
                ))}
              </select>
            </div>
            {!adoptModeSupported && (
              <div className="feedback-banner error-tone" style={{ fontSize: 12, marginBottom: 6 }}>
                {copy.newTaskModeUnavailable}
              </div>
            )}
            <textarea
              className="composer-textarea"
              rows={2}
              value={composerText}
              disabled={sendBusy}
              placeholder={copy.adoptComposerPlaceholder}
              onChange={(e) => setComposerText(e.target.value)}
            />
            <div className="composer-footer">
              <span className="panel-sub" style={{ fontSize: 11 }}>
                {copy.inspectorAdoptSubnote}
              </span>
              <button
                type="submit"
                className="primary-btn compact-btn"
                disabled={!composerText.trim() || !adoptModeSupported || sendBusy}
                aria-busy={sendBusy}
              >
                <Send size={12} />
                <span>{copy.adoptComposerAction}</span>
              </button>
            </div>
          </form>
        )}

        <div className="detail-section">
          <div className="section-mini-head">
            <span>{copy.inspectorLocalJumpTitle}</span>
            <span className={`local-dot-label ${localBridge.localOnline && localBridge.authenticated ? "on" : ""}`}>
              {localBridge.localOnline
                ? localBridge.authenticated
                  ? copy.inspectorLocalPaired
                  : copy.inspectorLocalPairNeeded
                : selected.isDemo
                  ? copy.inspectorLocalDemo
                  : isCloudBridgeFresh
                    ? copy.inspectorLocalCloudOnly
                    : copy.inspectorLocalOffline}
            </span>
          </div>
          {localBridge.localOnline && localBridge.authenticated && localTarget ? (
            <>
              <div className="action-row">
                {canSessionUrl && (
                  <button
                    type="button"
                    className="primary-btn"
                    disabled={jumpBusy}
                    onClick={() => handleLocalAction(selected.sessionId, "open_session_url")}
                  >
                    <SquareArrowOutUpRight size={13} />
                    <span>
                      {lang === "en"
                        ? `${copy.inspectorOpenSessionIn} ${localTarget.sessionUrlLabel || copy.inspectorClientFallback}`
                        : `在 ${localTarget.sessionUrlLabel || copy.inspectorClientFallback} ${copy.inspectorOpenSessionIn}`}
                    </span>
                  </button>
                )}
                {canResume && (
                  <button
                    type="button"
                    className={canSessionUrl ? "ghost-btn" : "primary-btn"}
                    disabled={jumpBusy}
                    onClick={() => handleLocalAction(selected.sessionId, "resume_terminal")}
                  >
                    <Terminal size={13} />
                    <span>{canSessionUrl ? copy.inspectorResumeShort : copy.inspectorResumeFull}</span>
                  </button>
                )}
                {!hasExactSessionJump && canFocus && (
                  <button
                    type="button"
                    className="primary-btn"
                    disabled={jumpBusy}
                    onClick={() => handleLocalAction(selected.sessionId, "focus_app")}
                  >
                    <SquareArrowOutUpRight size={13} />
                    <span>
                      {copy.inspectorFocusPrefix}
                      {localTarget.appLabel || copy.inspectorAppFallback}
                    </span>
                  </button>
                )}
                {canFolder && (
                  <button
                    type="button"
                    className="ghost-btn"
                    disabled={jumpBusy}
                    onClick={() => handleLocalAction(selected.sessionId, "open_folder")}
                  >
                    <FolderOpen size={13} />
                    <span>{copy.inspectorOpenFinder}</span>
                  </button>
                )}
                {canFolder && localTarget.editorLabel && (
                  <button
                    type="button"
                    className="ghost-btn"
                    disabled={jumpBusy}
                    onClick={() => handleLocalAction(selected.sessionId, "open_editor")}
                  >
                    <SquareArrowOutUpRight size={13} />
                    <span>
                      {localTarget.editorLabel}
                      {copy.inspectorOpenSuffix}
                    </span>
                  </button>
                )}
                {hasResumeCmd && (
                  <button
                    type="button"
                    className="ghost-btn"
                    disabled={jumpBusy}
                    onClick={() => handleCopyResume(selected.sessionId)}
                  >
                    <Copy size={13} />
                    <span>{copy.inspectorCopyResume}</span>
                  </button>
                )}
              </div>
              {!hasExactSessionJump && canFocus && (
                <p className="panel-sub" style={{ fontSize: 11, marginTop: 6 }}>
                  {localTarget.appLabel || copy.inspectorAppFallback}
                  {copy.inspectorNoDeeplinkSuffix}
                </p>
              )}
            </>
          ) : (
            <p className="panel-sub" style={{ fontSize: 12 }}>
              {selected.isDemo
                ? copy.inspectorDemoBridgeHint
                : localBridge.localOnline && !localBridge.authenticated
                  ? copy.bridgePairNeeded
                  : isCloudBridgeFresh
                    ? copy.inspectorCloudOnlyBridgeHint
                    : copy.inspectorOfflineBridgeHint}
            </p>
          )}

        {jumpFeedback && <div className="feedback-banner" style={{ fontSize: 12 }}>{jumpFeedback}</div>}
        </div>

        <div className="detail-section">
          <div className="section-mini-head">
            <span>{copy.inspectorTraceHeading}</span>
            <span className="tabular">{theme.copyMap[selected.state]}</span>
          </div>
          {steps.length === 0 ? (
            <p className="panel-sub" style={{ fontSize: 12 }}>
              {selected.summary}
            </p>
          ) : (
            <ol className="trace-timeline">
              {[...steps].reverse().map((st) => (
                <li key={st.id} className={`trace-step kind-${st.kind}`}>
                  <div className="trace-step-top">
                    <span className={`trace-badge kind-${st.kind}`}>{st.label}</span>
                    <span className="trace-time tabular">{formatClock(st.timestamp)}</span>
                  </div>
                  <div className="trace-detail">{st.detail}</div>
                </li>
              ))}
            </ol>
          )}
        </div>

        <div className="detail-section">
          <div className="action-row">
            <button
              type="button"
              className="primary-btn"
              onClick={() => onFeedCoffee(selected)}
              disabled={pending.coffeeSessionId === selected.sessionId}
              aria-busy={pending.coffeeSessionId === selected.sessionId}
            >
              <Coffee size={14} />
              <span>
                {theme.character.breakItemLabel}
                {copy.inspectorBeansLeftPrefix}
                {progression.coffeeBeansAvailable}
                {copy.inspectorBeansLeftSuffix}
              </span>
            </button>
            <button type="button" className="ghost-btn" onClick={() => onPoke(selected)}>
              <Hand size={14} />
              <span>{copy.inspectorPoke}</span>
            </button>
            <button
              type="button"
              className="ghost-btn"
              onClick={() => onRescue(selected)}
              disabled={pending.rescuingSessionId === selected.sessionId}
              aria-busy={pending.rescuingSessionId === selected.sessionId}
            >
              <Search size={14} />
              <span>{copy.inspectorRescue}</span>
            </button>
          </div>

          {selected.rescueNote && <RescueNoteBox note={selected.rescueNote} />}
        </div>
      </>
    );
  }

  // Level-1 Session List Overview (Dual-Mode Control Plane + Global Approval Queue)
  const canStartNew =
    localBridge.localOnline && localBridge.authenticated && localBridge.controlCapable;

  return (
    <>
      <div className="inspector-head-row">
        <div>
          <h2 className="panel-heading">{copy.inspectorHeading}</h2>
          <p className="panel-sub">
            {copy.inspectorCountPrefix}
            {sessions.length}
            {copy.inspectorCountSuffix}
          </p>
        </div>
        {canStartNew && (
          <button
            type="button"
            className="primary-btn compact-btn"
            disabled={localBridge.startBusy}
            aria-busy={localBridge.startBusy}
            onClick={() => {
              localBridge.refreshWorkspaces();
              setNewTaskOpen(true);
            }}
          >
            <Plus size={14} />
            <span>{copy.managedNewTask}</span>
          </button>
        )}
      </div>

      {localBridge.localOnline && localBridge.authRequired && !localBridge.authenticated && (
        <form
          className="pair-box"
          onSubmit={(e) => {
            e.preventDefault();
            setPairError(null);
            if (pairDraft.trim()) {
              const ok = localBridge.saveToken(pairDraft);
              if (ok) setPairDraft("");
              else setPairError(copy.bridgePairInvalid);
            }
          }}
        >
          <div className="pair-box-title">
            <KeyRound size={13} />
            <span>{copy.bridgePairTitle}</span>
          </div>
          <p className="panel-sub" style={{ fontSize: 11.5 }}>{copy.bridgePairNeeded}</p>
          <div className="action-row">
            <input
              type="password"
              className="text-input"
              style={{ flex: 1 }}
              value={pairDraft}
              onChange={(e) => setPairDraft(e.target.value)}
              placeholder={copy.bridgePairPlaceholder}
            />
            <button type="submit" className="primary-btn compact-btn" disabled={!pairDraft.trim()}>
              {copy.bridgePairSave}
            </button>
          </div>
          {pairError && <div className="feedback-banner error-tone">{pairError}</div>}
        </form>
      )}

      {localBridge.pendingApprovals.length > 0 && (
        <div className="approval-stack">
          {localBridge.pendingApprovals.map((ap) => {
            const owner = sessions.find((s) => s.sessionId === ap.sessionId);
            return (
              <ApprovalCard
                key={ap.id}
                approval={ap}
                showSessionLink
                sessionTitle={owner?.sessionTitle}
                onJumpSession={(sid) => onSelect(sid, true)}
                onDecide={localBridge.respondApproval}
              />
            );
          })}
        </div>
      )}

      <div className="session-list" role="listbox" aria-label={copy.inspectorListAria}>
        {sessions.map((s) => {
          const meta = localizeSourceMeta(s.source, lang);
          const actionText = ownGet(theme.copyMap, s.state) ?? theme.copyMap.idle;
          const isSelected = selected?.sessionId === s.sessionId;
          const localManagedSnap = ownGet(localBridge.managedSessions, s.sessionId);
          const isManaged = s.controlMode === "managed" || Boolean(localManagedSnap);
          const pendingCount =
            localManagedSnap?.pendingApprovals.length ??
            s.pendingApprovalCount ??
            0;
          const latestStep = s.recentSteps?.[s.recentSteps.length - 1];
          return (
            <button
              key={s.sessionId}
              type="button"
              role="option"
              aria-selected={isSelected}
              className={`session-row ${isSelected ? "selected" : ""} ${pendingCount > 0 ? "needs-approval" : ""}`}
              onClick={() => onSelect(s.sessionId, true)}
            >
              <div className="session-row-top">
                <span className="session-title">{s.sessionTitle}</span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                  {pendingCount > 0 && (
                    <span className="approval-mini-pill">
                      <ShieldAlert size={10} />
                      <span>{copy.inspectorPendingPill}</span>
                    </span>
                  )}
                  <span className={`mode-tag ${isManaged ? "managed" : "observer"}`}>
                    {isManaged ? copy.managedTag : copy.observerTag}
                  </span>
                  <span className="source-chip" style={{ background: meta.badgeColor }}>
                    {meta.shortLabel}
                  </span>
                </span>
              </div>
              <div className="session-step-preview">
                {latestStep
                  ? `${latestStep.label}${lang === "en" ? ": " : "："}${latestStep.detail}`
                  : s.summary}
              </div>
              <div className="session-meta-line">
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
                  {s.projectName}
                  {s.gitBranch ? ` (${s.gitBranch})` : ""} {actionText}
                </span>
                <span
                  className="tabular"
                  style={{ display: "inline-flex", alignItems: "center", gap: 3, whiteSpace: "nowrap", flexShrink: 0 }}
                >
                  {formatTokens(s.tokensUsed)} tok
                  <ChevronRight size={12} />
                </span>
              </div>
            </button>
          );
        })}
      </div>

      {!selected ? (
        <p className="panel-sub">{copy.inspectorEmpty}</p>
      ) : (
        <p className="panel-sub" style={{ fontSize: 11 }}>
          {selected.isDemo ? copy.inspectorDemoNote : copy.inspectorPrivacyNote}
        </p>
      )}
    </>
  );
}
