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
  SOURCE_META,
  formatTokens,
  type KanshanSession,
  type ManagedPermissionMode,
  type ProgressionSummary,
  type ThemePack,
} from "../../../packages/shared/src/index.ts";
import { COPY } from "../copy.ts";
import type {
  LocalBridgeState,
  ManagedMessage,
  ManagedSessionSnapshot,
} from "../hooks/useLocalBridge.ts";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { NewTaskSheet } from "./NewTaskSheet.tsx";
import { SimpleMarkdown } from "./SimpleMarkdown.tsx";

interface SessionInspectorProps {
  sessions: KanshanSession[];
  selectedId: string | null;
  detailOpen: boolean;
  theme: ThemePack;
  progression: ProgressionSummary;
  busy: boolean;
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

function DiffViewer({ diff }: { diff: string }) {
  const lines = diff.split("\n");
  return (
    <div className="diff-viewer" role="region" aria-label="本机代码改动">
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
        <summary>{msg.streaming ? "正在思考" : "思考过程"}</summary>
        <div className="chat-reasoning-body">{msg.text}</div>
      </details>
    );
  }

  if (msg.role === "tool") {
    const parts = msg.text.split("\n---\n");
    const head = parts[0] || msg.title || "工具调用";
    const output = parts.slice(1).join("\n---\n");
    const statusText =
      msg.toolStatus === "running"
        ? "执行中"
        : msg.toolStatus === "failed"
          ? "失败"
          : msg.toolStatus === "declined"
            ? "已拒绝"
            : "完成";
    return (
      <div className={`chat-tool status-${msg.toolStatus || "completed"}`}>
        <button
          type="button"
          className="chat-tool-head"
          onClick={() => output && setExpanded((v) => !v)}
        >
          <span className="chat-tool-left">
            <Wrench size={12} />
            <strong>{msg.toolName || "工具"}</strong>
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
            <span>{COPY.inspectorRescue}</span>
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
      <SimpleMarkdown text={msg.text || (msg.streaming ? "正在生成" : "")} />
    </div>
  );
}

export function SessionInspector({
  sessions,
  selectedId,
  detailOpen,
  theme,
  progression,
  busy,
  localBridge,
  isCloudBridgeFresh,
  onSelect,
  onCloseDetail,
  onFeedCoffee,
  onPoke,
  onRescue,
}: SessionInspectorProps) {
  const selected = sessions.find((s) => s.sessionId === selectedId) ?? sessions[0] ?? null;
  const selectedManaged: ManagedSessionSnapshot | undefined = selected
    ? localBridge.managedSessions[selected.sessionId]
    : undefined;

  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [pairDraft, setPairDraft] = useState("");
  const [jumpFeedback, setJumpFeedback] = useState<string | null>(null);
  const [jumpBusy, setJumpBusy] = useState(false);
  const [composerText, setComposerText] = useState("");
  const [sendBusy, setSendBusy] = useState(false);
  const [adoptMode, setAdoptMode] = useState<ManagedPermissionMode>("ask");
  const [detailView, setDetailView] = useState<"chat" | "diff">("chat");
  const threadBottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setJumpFeedback(null);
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
    const cmd = await localBridge.fetchResumeCmd(sessionId);
    if (!cmd) {
      setJumpFeedback("该会话没有命令行恢复指令。");
      return;
    }
    try {
      await navigator.clipboard.writeText(cmd);
      setJumpFeedback(`已复制恢复命令：${cmd}`);
    } catch {
      setJumpFeedback(`恢复命令：${cmd}`);
    }
  };

  const handleSendManaged = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!selectedManaged) return;
    const text = composerText.trim();
    if (!text || sendBusy) return;
    setSendBusy(true);
    setJumpFeedback(null);
    setComposerText("");
    const res = await localBridge.sendManagedMessage(selectedManaged.sessionId, text);
    if (!res.ok && res.message) {
      setJumpFeedback(res.message);
      setComposerText(text);
    }
    setSendBusy(false);
  };

  const handleAdoptSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    const text = composerText.trim();
    if (!text || sendBusy) return;
    setSendBusy(true);
    setJumpFeedback(null);
    const res = await localBridge.adoptSession({
      sessionId: selected.sessionId,
      prompt: text,
      permissionMode: adoptMode,
    });
    setSendBusy(false);
    if (res.ok && res.session) {
      setComposerText("");
      onSelect(res.session.sessionId, true);
    } else {
      setJumpFeedback(res.message || "接管外部会话失败。");
    }
  };

  const handleCloseManaged = async () => {
    if (!selectedManaged) return;
    await localBridge.closeManagedSession(selectedManaged.sessionId);
    onCloseDetail();
  };

  // New Task Sheet view
  if (newTaskOpen) {
    return (
      <NewTaskSheet
        providers={localBridge.providers}
        workspaces={localBridge.workspaces}
        onClose={() => setNewTaskOpen(false)}
        onStart={localBridge.startManagedSession}
        onCreated={(created) => {
          setNewTaskOpen(false);
          onSelect(created.sessionId, true);
        }}
      />
    );
  }

  // Level-2 Drill-Down: LIVE MANAGED THREAD VIEW (T3 Code Control Plane, Zero Black Box!)
  if (detailOpen && selected && selectedManaged) {
    const meta = SOURCE_META[selectedManaged.provider];
    const localTarget = localBridge.localTargets[selectedManaged.sessionId];
    const canFolder = Boolean(localTarget?.canOpenFolder);
    const hasDiff = Boolean(selectedManaged.latestDiff);

    return (
      <div className="managed-drawer">
        <div className="drill-head">
          <button type="button" className="back-btn" onClick={onCloseDetail}>
            <ArrowLeft size={14} />
            <span>全部工位 ({sessions.length})</span>
          </button>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <span className="mode-tag managed">{COPY.managedTag}</span>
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
                onClick={() => localBridge.interruptManagedSession(selectedManaged.sessionId)}
              >
                <Square size={11} />
                <span>{COPY.managedStopAction}</span>
              </button>
            )}
            <button
              type="button"
              className="ghost-btn compact-btn"
              onClick={handleCloseManaged}
              title="关闭并结束该托管进程"
            >
              <X size={12} />
              <span>{COPY.managedCloseAction}</span>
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
              <span>{COPY.diffTabChat}</span>
            </button>
            <button
              type="button"
              className={`seg-tab ${detailView === "diff" ? "active" : ""}`}
              onClick={() => setDetailView("diff")}
            >
              <FileDiff size={12} />
              <span>{COPY.diffTabCode}</span>
            </button>
          </div>
        )}

        {detailView === "diff" && selectedManaged.latestDiff ? (
          <DiffViewer diff={selectedManaged.latestDiff} />
        ) : (
          <div className="chat-thread" role="log" aria-live="polite">
            {selectedManaged.messages.length === 0 ? (
              <p className="panel-sub" style={{ fontSize: 12 }}>
                已连接到本机托管进程，等待输出。
              </p>
            ) : (
              selectedManaged.messages.map((m) => (
                <ManagedMessageBubble
                  key={m.id}
                  msg={m}
                  onRescueError={m.role === "error" ? () => onRescue(selected) : undefined}
                />
              ))
            )}
            <div ref={threadBottomRef} />
          </div>
        )}

        {jumpFeedback && <div className="feedback-banner" style={{ fontSize: 12 }}>{jumpFeedback}</div>}

        <form className="managed-composer" onSubmit={handleSendManaged}>
          <textarea
            className="composer-textarea"
            rows={2}
            value={composerText}
            disabled={selectedManaged.exited || sendBusy}
            placeholder={
              selectedManaged.exited
                ? "该托管进程已退出"
                : COPY.managedComposerPlaceholder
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
              数据直连本机 127.0.0.1
            </span>
            <div style={{ display: "inline-flex", gap: 6 }}>
              {selectedManaged.canInterrupt && (
                <button
                  type="button"
                  className="danger-btn compact-btn"
                  onClick={() => localBridge.interruptManagedSession(selectedManaged.sessionId)}
                >
                  <Square size={11} />
                  <span>{COPY.managedStopAction}</span>
                </button>
              )}
              <button
                type="submit"
                className="primary-btn compact-btn"
                disabled={!composerText.trim() || selectedManaged.exited || sendBusy}
                aria-busy={sendBusy}
              >
                <Send size={12} />
                <span>{COPY.managedSendAction}</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    );
  }

  // Level-2 Drill-Down: PASSIVE OBSERVER / ADOPTABLE SESSION VIEW
  if (detailOpen && selected) {
    const meta = SOURCE_META[selected.source];
    const localTarget = localBridge.localTargets[selected.sessionId];
    const canSessionUrl = Boolean(localTarget?.canOpenSessionUrl);
    const canFocus = Boolean(localTarget?.canFocusApp);
    const canFolder = Boolean(localTarget?.canOpenFolder);
    const canResume = Boolean(localTarget?.canResumeTerminal);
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
            <span>全部工位 ({sessions.length})</span>
          </button>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <span className="mode-tag observer">{COPY.observerTag}</span>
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
            <span>交付 {selected.completedTasks} 轮</span>
          </div>
          {selected.currentTask && selected.currentTask !== selected.sessionTitle && (
            <p className="drill-task-box">{selected.currentTask}</p>
          )}
        </div>

        {canAdopt && (
          <form className="adopt-box" onSubmit={handleAdoptSend}>
            <div className="section-mini-head" style={{ marginBottom: 4 }}>
              <span>{COPY.adoptComposerTitle}</span>
              <select
                className="mini-select"
                value={adoptMode}
                aria-label="接管权限模式"
                onChange={(e) => setAdoptMode(e.target.value as ManagedPermissionMode)}
              >
                <option value="ask">逐项确认</option>
                <option value="workspace-write">目录内读写</option>
                <option value="read-only">只读分析</option>
              </select>
            </div>
            <textarea
              className="composer-textarea"
              rows={2}
              value={composerText}
              disabled={sendBusy}
              placeholder={COPY.adoptComposerPlaceholder}
              onChange={(e) => setComposerText(e.target.value)}
            />
            <div className="composer-footer">
              <span className="panel-sub" style={{ fontSize: 11 }}>
                保留原会话上下文，切为网页内实时托管
              </span>
              <button
                type="submit"
                className="primary-btn compact-btn"
                disabled={!composerText.trim() || sendBusy}
                aria-busy={sendBusy}
              >
                <Send size={12} />
                <span>{COPY.adoptComposerAction}</span>
              </button>
            </div>
          </form>
        )}

        <div className="detail-section">
          <div className="section-mini-head">
            <span>定位与跳转</span>
            <span className={`local-dot-label ${localBridge.localOnline && localBridge.authenticated ? "on" : ""}`}>
              {localBridge.localOnline
                ? localBridge.authenticated
                  ? "本机已配对"
                  : "待输入配对口令"
                : selected.isDemo
                  ? "演示会话"
                  : isCloudBridgeFresh
                    ? "未连本机控制"
                    : "本机桥接离线"}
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
                    <span>在 {localTarget.sessionUrlLabel || "客户端"} 打开此会话</span>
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
                    <span>{canSessionUrl ? "终端继续" : "终端继续此会话"}</span>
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
                    <span>唤起 {localTarget.appLabel || "应用"}</span>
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
                    <span>Finder 打开</span>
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
                    <span>{localTarget.editorLabel} 打开</span>
                  </button>
                )}
                {canResume && (
                  <button
                    type="button"
                    className="ghost-btn"
                    disabled={jumpBusy}
                    onClick={() => handleCopyResume(selected.sessionId)}
                  >
                    <Copy size={13} />
                    <span>复制恢复命令</span>
                  </button>
                )}
              </div>
              {!hasExactSessionJump && canFocus && (
                <p className="panel-sub" style={{ fontSize: 11, marginTop: 6 }}>
                  {localTarget.appLabel || "该桌面端"}未开放单会话深链协议，点击将唤起应用窗口。
                </p>
              )}
            </>
          ) : (
            <p className="panel-sub" style={{ fontSize: 12 }}>
              {selected.isDemo
                ? "当前为演示会话；在「接入本机」运行 bridge 后，可直接新建托管任务或接管外部会话。"
                : localBridge.localOnline && !localBridge.authenticated
                  ? COPY.bridgePairNeeded
                  : isCloudBridgeFresh
                    ? "云端仍在接收同步，但当前浏览器未连上本机 127.0.0.1:47891。"
                    : "当前电脑没有运行 bridge；在「接入本机」复制最新命令运行即可开启双模控制。"}
            </p>
          )}
          {jumpFeedback && <div className="feedback-banner" style={{ fontSize: 12 }}>{jumpFeedback}</div>}
        </div>

        <div className="detail-section">
          <div className="section-mini-head">
            <span>任务进度轨迹</span>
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
              disabled={busy}
            >
              <Coffee size={14} />
              <span>
                {theme.character.breakItemLabel}（余 {progression.coffeeBeansAvailable} 豆）
              </span>
            </button>
            <button type="button" className="ghost-btn" onClick={() => onPoke(selected)}>
              <Hand size={14} />
              <span>{COPY.inspectorPoke}</span>
            </button>
            <button
              type="button"
              className="ghost-btn"
              onClick={() => onRescue(selected)}
              disabled={busy}
              aria-busy={busy}
            >
              <Search size={14} />
              <span>{COPY.inspectorRescue}</span>
            </button>
          </div>

          {selected.rescueNote && (
            <div className="rescue-box">
              <div className="session-row-top">
                <strong style={{ fontSize: 12 }}>
                  {selected.rescueNote.mode === "zhida_api"
                    ? COPY.rescueModeZhida
                    : selected.rescueNote.mode === "zhihu_search"
                      ? COPY.rescueModeSearch
                      : selected.rescueNote.mode === "hot_grounded"
                        ? COPY.rescueModeHot
                        : COPY.rescueModeUnconfigured}
                </strong>
                <span className="panel-sub" style={{ fontSize: 11 }}>
                  {selected.rescueNote.query.slice(0, 18)}
                </span>
              </div>
              <SimpleMarkdown text={selected.rescueNote.answer} />
              {selected.rescueNote.references.length > 0 && (
                <div className="ref-links">
                  {selected.rescueNote.references.slice(0, 3).map((ref, idx) => (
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
          )}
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
          <h2 className="panel-heading">在岗看山</h2>
          <p className="panel-sub">
            共 {sessions.length} 个工位，点击展开对话或进度轨迹。
          </p>
        </div>
        {canStartNew && (
          <button
            type="button"
            className="primary-btn compact-btn"
            onClick={() => {
              localBridge.refreshWorkspaces();
              setNewTaskOpen(true);
            }}
          >
            <Plus size={14} />
            <span>{COPY.managedNewTask}</span>
          </button>
        )}
      </div>

      {localBridge.localOnline && localBridge.authRequired && !localBridge.authenticated && (
        <form
          className="pair-box"
          onSubmit={(e) => {
            e.preventDefault();
            if (pairDraft.trim()) {
              localBridge.saveToken(pairDraft);
              setPairDraft("");
            }
          }}
        >
          <div className="pair-box-title">
            <KeyRound size={13} />
            <span>{COPY.bridgePairTitle}</span>
          </div>
          <p className="panel-sub" style={{ fontSize: 11.5 }}>{COPY.bridgePairNeeded}</p>
          <div className="action-row">
            <input
              type="password"
              className="text-input"
              style={{ flex: 1 }}
              value={pairDraft}
              onChange={(e) => setPairDraft(e.target.value)}
              placeholder={COPY.bridgePairPlaceholder}
            />
            <button type="submit" className="primary-btn compact-btn" disabled={!pairDraft.trim()}>
              {COPY.bridgePairSave}
            </button>
          </div>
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

      <div className="session-list" role="listbox" aria-label="在岗看山列表">
        {sessions.map((s) => {
          const meta = SOURCE_META[s.source];
          const actionText = theme.copyMap[s.state];
          const isSelected = selected?.sessionId === s.sessionId;
          const isManaged =
            s.controlMode === "managed" || Boolean(localBridge.managedSessions[s.sessionId]);
          const pendingCount =
            localBridge.managedSessions[s.sessionId]?.pendingApprovals.length ??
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
                      <span>待确认</span>
                    </span>
                  )}
                  <span className={`mode-tag ${isManaged ? "managed" : "observer"}`}>
                    {isManaged ? COPY.managedTag : COPY.observerTag}
                  </span>
                  <span className="source-chip" style={{ background: meta.badgeColor }}>
                    {meta.shortLabel}
                  </span>
                </span>
              </div>
              <div className="session-step-preview">
                {latestStep ? `${latestStep.label}：${latestStep.detail}` : s.summary}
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
        <p className="panel-sub">{COPY.inspectorEmpty}</p>
      ) : (
        <p className="panel-sub" style={{ fontSize: 11 }}>
          {selected.isDemo ? COPY.inspectorDemoNote : COPY.inspectorPrivacyNote}
        </p>
      )}
    </>
  );
}
