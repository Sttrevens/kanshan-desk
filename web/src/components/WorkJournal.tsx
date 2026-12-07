import { ExternalLink, RotateCcw } from "lucide-react";
import {
  DESK_UNLOCKS,
  formatTokens,
  type JournalEntry,
  type ProgressionSummary,
} from "../../../packages/shared/src/index.ts";
import { localizeJournalEntry, localizeRank, localizeUnlock, useI18n } from "../i18n.tsx";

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
  const { lang, copy } = useI18n();
  const displayRank = localizeRank(progression.rankTitle, lang);
  const localizedJournal = journal.map((entry) => localizeJournalEntry(entry, lang));

  return (
    <>
      <div>
        <h2 className="panel-heading">{copy.journalTitle}</h2>
        <p className="panel-sub">{copy.journalSubtitle}</p>
      </div>

      <div className="rescue-box">
        <div className="session-row-top">
          <strong style={{ fontSize: 13 }}>
            Lv.{progression.level} {displayRank}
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
          {lang === "en"
            ? `${formatTokens(progression.totalTokens)} tokens used, ${progression.completedTasks} turns delivered, ${progression.rescuedErrors} errors rescued, ${progression.coffeeBeansAvailable} coffee beans available.`
            : `累计消耗 ${formatTokens(progression.totalTokens)} tokens，交付 ${progression.completedTasks} 轮，排错 ${progression.rescuedErrors} 次，可用 ${progression.coffeeBeansAvailable} 颗咖啡豆。`}
        </p>
        <div className="unlock-row">
          {DESK_UNLOCKS.map((u) => {
            const earned = progression.unlockedItems.includes(u.id);
            const label = localizeUnlock(u.id, u.label, lang);
            return (
              <span key={u.id} className={`unlock-pill ${earned ? "earned" : ""}`}>
                {label} {earned ? copy.journalEarned : `${u.requiredXp} XP`}
              </span>
            );
          })}
        </div>
      </div>

      <div className="detail-section">
        {localizedJournal.length === 0 ? (
          <p className="panel-sub">{copy.journalEmpty}</p>
        ) : (
          <div className="journal-list">
            {localizedJournal.slice(0, 14).map((entry) => (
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
                    {copy.journalOpenZhihu} <ExternalLink size={11} style={{ verticalAlign: "-1px" }} />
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
            <span>{copy.journalResetDemo}</span>
          </button>
        </div>
      )}
    </>
  );
}
