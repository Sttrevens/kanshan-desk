import { useEffect, useRef } from "react";
import { Coffee, Maximize2 } from "lucide-react";
import {
  formatTokens,
  type KanshanSession,
  type ProgressionSummary,
  type ThemePack,
} from "../../../packages/shared/src/index.ts";
import { drawKanshanFigurine } from "../canvas/kanshan-renderer.ts";
import { localizeSourceMeta, useI18n } from "../i18n.tsx";

interface PetViewProps {
  sessions: KanshanSession[];
  theme: ThemePack;
  progression: ProgressionSummary;
  /** Session whose coffee request is currently in flight; only that session's button locks. */
  coffeePendingSessionId?: string | null;
  onFeedCoffee: (s: KanshanSession) => void;
  onOpenFull: () => void;
}

function pickPrioritySession(sessions: KanshanSession[]): KanshanSession | null {
  const rank = (s: KanshanSession) => {
    if (s.state === "error" || s.state === "needs_action") return 0;
    if (s.state === "working" || s.state === "tool" || s.state === "thinking") return 1;
    if (s.state === "complete") return 2;
    return 3;
  };
  return [...sessions].sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt)[0] ?? null;
}

export function PetView({
  sessions,
  theme,
  progression,
  coffeePendingSessionId = null,
  onFeedCoffee,
  onOpenFull,
}: PetViewProps) {
  const { lang, copy } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const focus = pickPrioritySession(sessions);
  const isDarkTheme =
    theme.id === "rpg-arctic" ||
    theme.proceduralStyle === "ramen_shop" ||
    theme.proceduralStyle === "starship";

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let raf = 0;
    const draw = (ts: number) => {
      const dpr = window.devicePixelRatio || 1;
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(200, Math.round(rect.width));
      const h = Math.max(160, Math.round(rect.height));
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr;
        canvas.height = h * dpr;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = theme.palette.surfaceMuted;
      ctx.fillRect(0, 0, w, h);

      if (focus) {
        const meta = localizeSourceMeta(focus.source, lang);
        drawKanshanFigurine(ctx, {
          x: w / 2,
          y: h * 0.72,
          scale: 1.55,
          facing: 1,
          state: focus.state,
          accessory: theme.character.accessory,
          badgeColor: meta.badgeColor,
          badgeText: meta.shortLabel,
          sessionLabel: focus.sessionTitle,
          selected: false,
          coffeeBoosted: Boolean(focus.coffeeBoostUntil && focus.coffeeBoostUntil > Date.now()),
          pokeBounce: 0,
          timeSec: ts / 1000,
          walking: false,
          unlocks: progression.unlockedItems,
          isDarkTheme,
        });
      }
      raf = window.requestAnimationFrame(draw);
    };
    raf = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(raf);
  }, [focus, theme, progression.unlockedItems, lang, isDarkTheme]);

  const focusMeta = focus ? localizeSourceMeta(focus.source, lang) : null;

  return (
    <main className="pet-shell">
      <div className="pet-card">
        <div className="pet-canvas-wrap">
          <canvas ref={canvasRef} className="diorama-canvas" />
        </div>
        <div className="pet-body">
          {focus && focusMeta ? (
            <>
              <div className="session-row-top">
                <strong className="session-title">{focus.sessionTitle}</strong>
                <span
                  className="source-chip"
                  style={{ background: focusMeta.badgeColor }}
                >
                  {focusMeta.shortLabel}
                </span>
              </div>
              <p className="panel-sub">
                {theme.copyMap[focus.state]}
                {copy.petTokensPrefix}
                {formatTokens(focus.tokensUsed)}
                {copy.petTokensSuffix}
              </p>
              <div className="action-row">
                <button
                  type="button"
                  className="primary-btn"
                  onClick={() => onFeedCoffee(focus)}
                  disabled={coffeePendingSessionId === focus.sessionId}
                  aria-busy={coffeePendingSessionId === focus.sessionId}
                >
                  <Coffee size={14} />
                  <span>{theme.character.breakItemLabel}</span>
                </button>
                <button type="button" className="ghost-btn" onClick={onOpenFull}>
                  <Maximize2 size={14} />
                  <span>{copy.petOpenFull}</span>
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="panel-sub">{copy.petEmpty}</p>
              <button type="button" className="primary-btn" onClick={onOpenFull}>
                {copy.petOpenFull}
              </button>
            </>
          )}
        </div>
      </div>
    </main>
  );
}
