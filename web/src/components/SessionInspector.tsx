import { Coffee, ExternalLink, Hand, Search } from "lucide-react";
import {
  SOURCE_META,
  formatTokens,
  type KanshanSession,
  type ProgressionSummary,
  type ThemePack,
} from "../../../packages/shared/src/index.ts";
import { COPY } from "../copy.ts";
import { SimpleMarkdown } from "./SimpleMarkdown.tsx";

interface SessionInspectorProps {
  sessions: KanshanSession[];
  selectedId: string | null;
  theme: ThemePack;
  progression: ProgressionSummary;
  busy: boolean;
  onSelect: (id: string) => void;
  onFeedCoffee: (session: KanshanSession) => void;
  onPoke: (session: KanshanSession) => void;
  onRescue: (session: KanshanSession) => void;
}

export function SessionInspector({
  sessions,
  selectedId,
  theme,
  progression,
  busy,
  onSelect,
  onFeedCoffee,
  onPoke,
  onRescue,
}: SessionInspectorProps) {
  const selected = sessions.find((s) => s.sessionId === selectedId) ?? sessions[0] ?? null;

  return (
    <>
      <div>
        <h2 className="panel-heading">在岗看山</h2>
        <p className="panel-sub">
          当前共 {sessions.length} 个会话，一个会话对应一只刘看山。
        </p>
      </div>

      <div className="session-list" role="listbox" aria-label="在岗看山列表">
        {sessions.map((s) => {
          const meta = SOURCE_META[s.source];
          const actionText = theme.copyMap[s.state];
          const isSelected = selected?.sessionId === s.sessionId;
          return (
            <button
              key={s.sessionId}
              type="button"
              role="option"
              aria-selected={isSelected}
              className={`session-row ${isSelected ? "selected" : ""}`}
              onClick={() => onSelect(s.sessionId)}
            >
              <div className="session-row-top">
                <span className="session-title">{s.sessionTitle}</span>
                <span className="source-chip" style={{ background: meta.badgeColor }}>
                  {meta.shortLabel}
                </span>
              </div>
              <div className="session-meta-line">
                <span>{actionText}</span>
                <span className="tabular">{formatTokens(s.tokensUsed)} tokens</span>
              </div>
            </button>
          );
        })}
      </div>

      {!selected ? (
        <p className="panel-sub">{COPY.inspectorEmpty}</p>
      ) : (
        <div className="detail-section">
          <div>
            <div className="session-row-top">
              <strong className="session-title">{selected.sessionTitle}</strong>
              <span
                className="source-chip"
                style={{ background: SOURCE_META[selected.source].badgeColor }}
              >
                {SOURCE_META[selected.source].label}
              </span>
            </div>
            <p className="panel-sub" style={{ marginTop: 4 }}>
              {selected.projectName}，{theme.copyMap[selected.state]}。{selected.summary}
            </p>
            <p className="panel-sub tabular" style={{ marginTop: 4 }}>
              已消耗 {formatTokens(selected.tokensUsed)} tokens，交付 {selected.completedTasks} 轮。
            </p>
          </div>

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

          <p className="panel-sub" style={{ fontSize: 11 }}>
            {selected.isDemo ? COPY.inspectorDemoNote : COPY.inspectorPrivacyNote}
          </p>
        </div>
      )}
    </>
  );
}
