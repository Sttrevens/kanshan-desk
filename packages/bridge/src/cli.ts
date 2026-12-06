import type { AgentSource, KanshanSession } from "../../shared/src/index.ts";
import { collectAntigravitySessions } from "./adapters/antigravity.ts";
import { collectClaudeCodeSessions } from "./adapters/claude-code.ts";
import { collectCodexSessions } from "./adapters/codex.ts";
import {
  collectGenericDirectorySessions,
  loadCustomWatchRules,
  type DirectoryWatchRule,
} from "./adapters/generic-dir.ts";
import { collectKStationSessions } from "./adapters/kstation.ts";
import { collectPiDurableSessions } from "./adapters/pi.ts";
import { clearLocalTargets, startLocalActionServer } from "./local-actions.ts";
import { captureProcessSnapshot } from "./runtime-liveness.ts";

export async function collectAllLocalSessions(
  customWatchers: DirectoryWatchRule[] = [],
): Promise<{
  sessions: KanshanSession[];
  sources: AgentSource[];
}> {
  const now = Date.now();
  clearLocalTargets();
  const snapshot = captureProcessSnapshot();
  const [ks, cc, cx, agy, pi, generic] = await Promise.all([
    Promise.resolve(collectKStationSessions(now, snapshot)),
    Promise.resolve(collectClaudeCodeSessions(now, 2, snapshot)),
    Promise.resolve(collectCodexSessions(now, 2, snapshot)),
    Promise.resolve(collectAntigravitySessions(now, 2, snapshot)),
    collectPiDurableSessions(now, 2, 15 * 60_000, snapshot),
    Promise.resolve(collectGenericDirectorySessions(now, customWatchers, true, 10 * 60_000, snapshot)),
  ]);

  // Prioritize K-Station first, then sort active sessions before idle ones
  const combined = [...ks, ...cc, ...cx, ...agy, ...pi, ...generic];
  const score = (s: KanshanSession) => {
    const kBonus = s.source === "kstation" ? -2 : 0;
    const stateScore =
      s.state === "error" || s.state === "needs_action"
        ? 0
        : s.state === "working" || s.state === "tool" || s.state === "thinking"
          ? 1
          : 2;
    return kBonus + stateScore;
  };
  combined.sort((a, b) => score(a) - score(b) || b.updatedAt - a.updatedAt);

  const selected = combined.slice(0, 6).map((s, idx) => ({ ...s, deskIndex: idx % 5 }));
  const sources = Array.from(new Set(selected.map((s) => s.source)));
  return { sessions: selected, sources };
}

function parseArg(flag: string, fallback: string): string {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

async function runCli(): Promise<void> {
  const server = parseArg("--server", process.env.KANSHAN_SERVER_URL || "https://agentpet.4dgames.space").replace(/\/$/, "");
  const room = parseArg("--room", process.env.KANSHAN_ROOM_ID || "public-demo");
  const once = process.argv.includes("--once");
  const dryRun = process.argv.includes("--dry-run");
  const intervalMs = Math.max(1500, Number(parseArg("--interval", "3000")) || 3000);
  const actionPort = Number(parseArg("--action-port", "47891")) || 47891;
  const customWatchers = loadCustomWatchRules(process.argv.slice(2));

  if (!once && !dryRun) {
    startLocalActionServer(actionPort);
    console.log(`[kanshan-bridge] local jump server listening on http://127.0.0.1:${actionPort}`);
  }

  const tick = async () => {
    const { sessions, sources } = await collectAllLocalSessions(customWatchers);
    const summary = sessions
      .map((s) => `[${s.source}] ${s.sessionTitle} (${s.state}, ${s.tokensUsed} tok)`)
      .join(" | ");
    console.log(`[kanshan-bridge] detected ${sessions.length} sessions: ${summary || "none"}`);

    if (dryRun) return;

    try {
      const resp = await fetch(`${server}/api/rooms/${encodeURIComponent(room)}/bridge/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessions, sources }),
      });
      if (!resp.ok) {
        console.error(`[kanshan-bridge] sync HTTP ${resp.status}`);
      } else {
        console.log(`[kanshan-bridge] synced to ${server}/?room=${room}`);
      }
    } catch (err) {
      console.error("[kanshan-bridge] sync error:", err instanceof Error ? err.message : err);
    }
  };

  await tick();
  if (once) return;
  setInterval(() => {
    tick().catch(() => {});
  }, intervalMs);
}

const isDirect =
  typeof process !== "undefined" &&
  process.argv[1] &&
  process.argv[1].endsWith("cli.ts");

if (isDirect) {
  runCli().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
