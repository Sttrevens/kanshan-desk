import {
  type DeskUnlock,
  type KanshanSession,
  type ThemePack,
} from "../../../packages/shared/src/index.ts";
import type { Lang } from "../copy.ts";
import { localizeSourceMeta } from "../i18n.tsx";
import { drawKanshanFigurine } from "./kanshan-renderer.ts";
import { drawProceduralRoom } from "./procedural-rooms.ts";

interface ActorRuntime {
  sessionId: string;
  x: number;
  y: number;
  targetX: number;
  targetY: number;
  facing: 1 | -1;
  pokeAnim: number;
  idleGoal: "desk" | "break" | "lounge" | "screen";
  nextRoamAt: number;
}

export interface SpeechBubble {
  sessionId: string;
  text: string;
  expiresAt: number;
}

export class DioramaSceneEngine {
  private actors = new Map<string, ActorRuntime>();
  private bubbles = new Map<string, SpeechBubble>();
  private backdropCache = new Map<string, HTMLImageElement>();

  constructor() {
    if (typeof Image !== "undefined") {
      this.preload("/themes/office-bg.jpg");
      this.preload("/themes/rpg-bg.jpg");
      this.preload("/themes/ramen-bg.jpg");
      this.preload("/themes/starship-bg.jpg");
    }
  }

  public preload(url: string): void {
    if (!url || this.backdropCache.has(url)) return;
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    this.backdropCache.set(url, img);
  }

  public triggerPoke(sessionId: string, line: string): void {
    const actor = this.actors.get(sessionId);
    if (actor) {
      actor.pokeAnim = 1;
    }
    this.bubbles.set(sessionId, {
      sessionId,
      text: line,
      expiresAt: Date.now() + 4200,
    });
  }

  public showBubble(sessionId: string, text: string, durationMs = 4500): void {
    this.bubbles.set(sessionId, {
      sessionId,
      text,
      expiresAt: Date.now() + durationMs,
    });
  }

  public hitTest(
    normX: number,
    normY: number,
    sessions: KanshanSession[],
  ): KanshanSession | null {
    let best: KanshanSession | null = null;
    let bestDist = 0.068;
    for (const s of sessions) {
      const actor = this.actors.get(s.sessionId);
      if (!actor) continue;
      const dx = normX - actor.x;
      const dy = normY - (actor.y - 0.035);
      const dist = Math.hypot(dx, dy * 1.15);
      if (dist < bestDist) {
        bestDist = dist;
        best = s;
      }
    }
    return best;
  }

  public render(params: {
    ctx: CanvasRenderingContext2D;
    width: number;
    height: number;
    sessions: KanshanSession[];
    selectedSessionId: string | null;
    theme: ThemePack;
    unlocks: DeskUnlock["id"][];
    lang?: Lang;
    dt: number;
    nowMs: number;
  }): void {
    const { ctx, width, height, sessions, selectedSessionId, theme, unlocks, lang = "zh", dt, nowMs } = params;
    const timeSec = nowMs / 1000;

    // 1. Draw scene backdrop only when no native raster backdrop image is active
    ctx.clearRect(0, 0, width, height);
    if (!theme.backdropImage) {
      drawProceduralRoom(ctx, width, height, theme, timeSec);
    }

    // 2. Reconcile actors with active sessions (1 Session = 1 Liu Kanshan)
    const aliveIds = new Set(sessions.map((s) => s.sessionId));
    for (const id of this.actors.keys()) {
      if (!aliveIds.has(id)) this.actors.delete(id);
    }

    const desks = theme.zones.desks;
    // Keep screenWatchSpot safely below wallScreen bottom so ears never clip under DOM overlay
    const minSafeY = theme.zones.wallScreen.y + theme.zones.wallScreen.h + 0.14;
    const isDarkTheme =
      theme.id === "rpg-arctic" ||
      theme.proceduralStyle === "ramen_shop" ||
      theme.proceduralStyle === "starship";

    sessions.forEach((session, index) => {
      const deskAnchor = desks[session.deskIndex % desks.length] ?? desks[0];
      let actor = this.actors.get(session.sessionId);
      if (!actor) {
        actor = {
          sessionId: session.sessionId,
          x: deskAnchor.x,
          y: deskAnchor.y + 0.055,
          targetX: deskAnchor.x,
          targetY: deskAnchor.y + 0.055,
          facing: index % 2 === 0 ? 1 : -1,
          pokeAnim: 0,
          idleGoal: "desk",
          nextRoamAt: nowMs + 4000 + index * 2100,
        };
        this.actors.set(session.sessionId, actor);
      }

      // Decide desired waypoint by live session state
      if (session.state === "idle") {
        if (nowMs >= actor.nextRoamAt) {
          const choices: ActorRuntime["idleGoal"][] = ["break", "lounge", "screen", "desk"];
          actor.idleGoal = choices[(Math.floor(nowMs / 4000) + index) % choices.length];
          actor.nextRoamAt = nowMs + 7500 + (index % 3) * 1800;
        }
        const jitterX = ((index % 3) - 1) * 0.025;
        const jitterY = (Math.floor(index / 3) - 0.5) * 0.02;
        if (actor.idleGoal === "break") {
          actor.targetX = theme.zones.breakSpot.x + jitterX;
          actor.targetY = theme.zones.breakSpot.y + jitterY;
        } else if (actor.idleGoal === "lounge") {
          actor.targetX = theme.zones.loungeSpot.x + jitterX;
          actor.targetY = theme.zones.loungeSpot.y + jitterY;
        } else if (actor.idleGoal === "screen") {
          actor.targetX = theme.zones.screenWatchSpot.x + jitterX * 1.4;
          actor.targetY = Math.max(minSafeY, theme.zones.screenWatchSpot.y + jitterY);
        } else {
          actor.targetX = deskAnchor.x;
          actor.targetY = deskAnchor.y + 0.055;
        }
      } else {
        // Active / blocked / complete sessions return to their assigned workstation
        actor.idleGoal = "desk";
        actor.targetX = deskAnchor.x;
        actor.targetY = deskAnchor.y + 0.055;
      }

      // Smooth walk movement
      const dx = actor.targetX - actor.x;
      const dy = actor.targetY - actor.y;
      const dist = Math.hypot(dx, dy);
      const speed = 0.14 * dt;
      if (dist > 0.004) {
        const step = Math.min(dist, speed);
        actor.x += (dx / dist) * step;
        actor.y += (dy / dist) * step;
        if (Math.abs(dx) > 0.004) {
          actor.facing = dx >= 0 ? 1 : -1;
        }
      }

      // Decay poke spring animation
      if (actor.pokeAnim > 0) {
        actor.pokeAnim = Math.max(0, actor.pokeAnim - dt * 2.8);
      }
    });

    // 3. Y-sort actors for natural 2.5D depth ordering
    const sorted = [...sessions].sort((a, b) => {
      const ay = this.actors.get(a.sessionId)?.y ?? 0;
      const by = this.actors.get(b.sessionId)?.y ?? 0;
      return ay - by;
    });

    const baseScale = Math.max(0.68, Math.min(1.18, width / 1120));

    for (const session of sorted) {
      const actor = this.actors.get(session.sessionId);
      if (!actor) continue;
      const walking = Math.hypot(actor.targetX - actor.x, actor.targetY - actor.y) > 0.008;
      const meta = localizeSourceMeta(session.source, lang);
      const coffeeBoosted = Boolean(session.coffeeBoostUntil && session.coffeeBoostUntil > nowMs);

      drawKanshanFigurine(ctx, {
        x: actor.x * width,
        y: actor.y * height,
        scale: baseScale,
        facing: actor.facing,
        state: session.state,
        accessory: theme.character.accessory,
        badgeColor: meta.badgeColor,
        badgeText: meta.shortLabel,
        sessionLabel: session.sessionTitle,
        selected: session.sessionId === selectedSessionId,
        coffeeBoosted,
        pokeBounce: Math.sin(actor.pokeAnim * Math.PI),
        timeSec,
        walking,
        unlocks: session.deskIndex === 0 ? unlocks : [],
        isDarkTheme,
      });

      // Active speech bubble
      const bubble = this.bubbles.get(session.sessionId);
      if (bubble && bubble.expiresAt > nowMs) {
        drawSpeechBubble(
          ctx,
          actor.x * width,
          actor.y * height - 88 * baseScale,
          bubble.text,
          width,
          isDarkTheme,
        );
      }
    }
  }
}

function drawSpeechBubble(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  text: string,
  canvasWidth: number,
  isDark: boolean,
): void {
  ctx.save();
  ctx.font = '400 12px "PingFang SC", -apple-system, sans-serif';
  const maxChars = /[\u4e00-\u9fff]/.test(text) ? 26 : 38;
  const trimmed = text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
  const textW = ctx.measureText(trimmed).width;
  const boxW = textW + 20;
  const boxH = 28;
  const clampedX = Math.max(boxW / 2 + 10, Math.min(canvasWidth - boxW / 2 - 10, x));
  const topY = Math.max(12, y - boxH);

  ctx.fillStyle = isDark ? "rgba(20, 30, 48, 0.95)" : "rgba(255, 253, 249, 0.96)";
  ctx.strokeStyle = isDark ? "rgba(255, 255, 255, 0.2)" : "rgba(30, 36, 48, 0.16)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(clampedX - boxW / 2, topY, boxW, boxH, 9);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = isDark ? "#F1F5F9" : "#1E2430";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(trimmed, clampedX, topY + boxH / 2 + 0.5);
  ctx.restore();
}
