import { ExternalLink, RotateCcw } from "lucide-react";
import {
  DESK_UNLOCKS,
  formatTokens,
  type JournalEntry,
  type ProgressionSummary,
} from "../../../packages/shared/src/index.ts";
import { COPY } from "../copy.ts";

interface WorkJournalProps {
  progression: ProgressionSummary;
  journal: JournalEntry[];
  canResetDemo?: boolean;
  onResetDemo: () => void;
}

export function WorkJournal({
  progression,
  journal,
  canResetDemo = true,
  onResetDemo,
}: WorkJournalProps) {
  return (
    <>
      <div>
        <h2 className="panel-heading">{COPY.journalTitle}</h2>
        <p className="panel-sub">{COPY.journalSubtitle}</p>
      </div>

      <div className="rescue-box">
        <div className="session-row-top">
          <strong style={{ fontSize: 13 }}>
            Lv.{progression.level} {progression.rankTitle}
          </strong>
          <span className="tabular" style={{ fontSize: 12, color: "var(--ink-secondary)" }}>
            {progression.xp} / {progression.nextLevelXp} XP
          </span>
        </div>
        <div className="xp-bar" style={{ width: "100%", height: 7 }}>
          <div
            className="xp-bar-fill"
            style={{ width: `${Math.round(progression.levelProgress * 100)}%` }}
          />
        </div>
        <p className="panel-sub tabular" style={{ fontSize: 12 }}>
          累计消耗 {formatTokens(progression.totalTokens)} tokens，交付 {progression.completedTasks} 轮，排错 {progression.rescuedErrors} 次，可用 {progression.coffeeBeansAvailable} 颗咖啡豆。
        </p>
        <div className="unlock-row">
          {DESK_UNLOCKS.map((u) => {
            const earned = progression.unlockedItems.includes(u.id);
            return (
              <span key={u.id} className={`unlock-pill ${earned ? "earned" : ""}`}>
                {u.label} {earned ? "已解锁" : `${u.requiredXp} XP`}
              </span>
            );
          })}
        </div>
      </div>

      <div className="detail-section">
        {journal.length === 0 ? (
          <p className="panel-sub">{COPY.journalEmpty}</p>
        ) : (
          <div className="journal-list">
            {journal.slice(0, 14).map((entry) => (
              <div key={entry.id} className="journal-item">
                <div className="journal-headline">{entry.headline}</div>
                <div className="journal-detail">{entry.detail}</div>
                {entry.linkUrl && (
                  <a
                    href={entry.linkUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="ref-link"
                  >
                    查看知乎原文 <ExternalLink size={11} style={{ verticalAlign: "-1px" }} />
                  </a>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {canResetDemo && (
        <div className="detail-section">
          <button type="button" className="ghost-btn" onClick={onResetDemo}>
            <RotateCcw size={13} />
            <span>{COPY.journalResetDemo}</span>
          </button>
        </div>
      )}
    </>
  );
}
