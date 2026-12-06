import { useEffect, useState } from "react";
import {
  ArrowLeft,
  ChevronRight,
  Coffee,
  Copy,
  ExternalLink,
  FolderOpen,
  GitBranch,
  Hand,
  Search,
  SquareArrowOutUpRight,
  Terminal,
} from "lucide-react";
import {
  SOURCE_META,
  formatTokens,
  type KanshanSession,
  type ProgressionSummary,
  type ThemePack,
} from "../../../packages/shared/src/index.ts";
import { COPY } from "../copy.ts";
import { SimpleMarkdown } from "./SimpleMarkdown.tsx";

const LOCAL_BRIDGE_URL = "http://127.0.0.1:47891";

interface LocalBridgeTarget {
  sessionId: string;
  canOpenSessionUrl?: boolean;
  sessionUrlLabel?: string;
  canFocusApp?: boolean;
  canOpenFolder?: boolean;
  canResumeTerminal?: boolean;
  appLabel?: string;
  editorLabel?: string;
  hasResumeCmd?: boolean;
}

interface SessionInspectorProps {
  sessions: KanshanSession[];
  selectedId: string | null;
  detailOpen: boolean;
  theme: ThemePack;
  progression: ProgressionSummary;
  busy: boolean;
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

export function SessionInspector({
  sessions,
  selectedId,
  detailOpen,
  theme,
  progression,
  busy,
  onSelect,
  onCloseDetail,
  onFeedCoffee,
  onPoke,
  onRescue,
}: SessionInspectorProps) {
  const selected = sessions.find((s) => s.sessionId === selectedId) ?? sessions[0] ?? null;
  const [localTargets, setLocalTargets] = useState<Record<string, LocalBridgeTarget>>({});
  const [localOnline, setLocalOnline] = useState(false);
  const [jumpFeedback, setJumpFeedback] = useState<string | null>(null);
  const [jumpBusy, setJumpBusy] = useState(false);

  // Quietly probe loopback local bridge when viewing non-demo sessions
  useEffect(() => {
    let active = true;
    const probe = async () => {
      try {
        const controller = new AbortController();
        const t = window.setTimeout(() => controller.abort(), 700);
        const resp = await fetch(`${LOCAL_BRIDGE_URL}/health`, { signal: controller.signal });
        window.clearTimeout(t);
        if (!resp.ok || !active) return;
        const data = (await resp.json()) as { ok?: boolean; targets?: LocalBridgeTarget[] };
        if (data.ok && active) {
          setLocalOnline(true);
          const map: Record<string, LocalBridgeTarget> = {};
          for (const item of data.targets ?? []) map[item.sessionId] = item;
          setLocalTargets(map);
        }
      } catch {
        if (active) setLocalOnline(false);
      }
    };
    probe();
    const iv = window.setInterval(probe, 6000);
    return () => {
      active = false;
      window.clearInterval(iv);
    };
  }, []);

  useEffect(() => {
    setJumpFeedback(null);
  }, [selected?.sessionId]);

  const triggerLocalAction = async (
    sessionId: string,
    action: "open_session_url" | "focus_app" | "open_folder" | "open_editor" | "resume_terminal",
  ) => {
    setJumpBusy(true);
    setJumpFeedback(null);
    try {
      const resp = await fetch(`${LOCAL_BRIDGE_URL}/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, action }),
      });
      const data = (await resp.json()) as { ok?: boolean; message?: string };
      setJumpFeedback(data.message || (resp.ok ? "已在本机执行跳转。" : "跳转失败。"));
    } catch {
      setLocalOnline(false);
      setJumpFeedback("未连上本机跳转服务（127.0.0.1:47891），请确认最新版 bridge 正在运行。");
    } finally {
      setJumpBusy(false);
    }
  };

  const copyResumeCommand = async (sessionId: string) => {
    setJumpFeedback(null);
    try {
      const resp = await fetch(`${LOCAL_BRIDGE_URL}/session/${encodeURIComponent(sessionId)}`);
      const data = (await resp.json()) as { resumeCmd?: string };
      if (data.resumeCmd) {
        await navigator.clipboard.writeText(data.resumeCmd);
        setJumpFeedback(`已复制恢复命令：${data.resumeCmd}`);
      } else {
        setJumpFeedback("该会话没有命令行恢复指令。");
      }
    } catch {
      setJumpFeedback("读取恢复命令失败，请确认本机 bridge 在运行。");
    }
  };

  // Level-2 Drill-Down Session Detail Drawer
  if (detailOpen && selected) {
    const meta = SOURCE_META[selected.source];
    const localTarget = localTargets[selected.sessionId];
    const canSessionUrl = Boolean(localTarget?.canOpenSessionUrl);
    const canFocus = Boolean(localTarget?.canFocusApp);
    const canFolder = Boolean(localTarget?.canOpenFolder);
    const canResume = Boolean(localTarget?.canResumeTerminal);
    const hasExactSessionJump = canSessionUrl || canResume;
    const steps = selected.recentSteps ?? [];

    return (
      <>
        <div className="drill-head">
          <button type="button" className="back-btn" onClick={onCloseDetail}>
            <ArrowLeft size={14} />
            <span>全部工位 ({sessions.length})</span>
          </button>
          <span className="source-chip" style={{ background: meta.badgeColor }}>
            {meta.label}
          </span>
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

        <div className="detail-section">
          <div className="section-mini-head">
            <span>定位与跳转</span>
            <span className={`local-dot-label ${localOnline ? "on" : ""}`}>
              {localOnline ? "本机桥接在线" : selected.isDemo ? "演示会话" : "桥接未连本机"}
            </span>
          </div>
          {localOnline && localTarget ? (
            <>
              <div className="action-row">
                {canSessionUrl && (
                  <button
                    type="button"
                    className="primary-btn"
                    disabled={jumpBusy}
                    onClick={() => triggerLocalAction(selected.sessionId, "open_session_url")}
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
                    onClick={() => triggerLocalAction(selected.sessionId, "resume_terminal")}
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
                    onClick={() => triggerLocalAction(selected.sessionId, "focus_app")}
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
                    onClick={() => triggerLocalAction(selected.sessionId, "open_folder")}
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
                    onClick={() => triggerLocalAction(selected.sessionId, "open_editor")}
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
                    onClick={() => copyResumeCommand(selected.sessionId)}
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
                ? "当前为演示会话；在「接入本机」运行 bridge 后，可直接跳转原会话窗口、打开项目或终端恢复。"
                : "本机跳转服务（127.0.0.1:47891）未在当前电脑运行；更新并重启本地 bridge 后可启用跳转。"}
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

  // Level-1 Session List Overview
  return (
    <>
      <div>
        <h2 className="panel-heading">在岗看山</h2>
        <p className="panel-sub">
          当前共 {sessions.length} 个会话，点击任意一项展开进度轨迹与本机跳转。
        </p>
      </div>

      <div className="session-list" role="listbox" aria-label="在岗看山列表">
        {sessions.map((s) => {
          const meta = SOURCE_META[s.source];
          const actionText = theme.copyMap[s.state];
          const isSelected = selected?.sessionId === s.sessionId;
          const latestStep = s.recentSteps?.[s.recentSteps.length - 1];
          return (
            <button
              key={s.sessionId}
              type="button"
              role="option"
              aria-selected={isSelected}
              className={`session-row ${isSelected ? "selected" : ""}`}
              onClick={() => onSelect(s.sessionId, true)}
            >
              <div className="session-row-top">
                <span className="session-title">{s.sessionTitle}</span>
                <span className="source-chip" style={{ background: meta.badgeColor }}>
                  {meta.shortLabel}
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
