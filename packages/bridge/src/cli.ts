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
import { loadOrCreateBridgeToken } from "./bridge-auth.ts";
import { clearLocalTargets, startLocalActionServer } from "./local-actions.ts";
import { ManagedRuntimeManager } from "./runtime/manager.ts";
import { captureProcessSnapshot } from "./runtime-liveness.ts";

export async function collectAllLocalSessions(
  customWatchers: DirectoryWatchRule[] = [],
  manager?: ManagedRuntimeManager,
): Promise<{
  sessions: KanshanSession[];
  sources: AgentSource[];
}> {
  const now = Date.now();
  clearLocalTargets();
  const snapshot = captureProcessSnapshot();
  const excludeIds = manager?.getManagedExternalIds();

  const [ks, cc, cx, agy, pi, generic] = await Promise.all([
    Promise.resolve(collectKStationSessions(now, snapshot)),
    Promise.resolve(collectClaudeCodeSessions(now, 2, snapshot, excludeIds)),
    Promise.resolve(collectCodexSessions(now, 2, snapshot, excludeIds)),
    Promise.resolve(collectAntigravitySessions(now, 2, snapshot, excludeIds)),
    collectPiDurableSessions(now, 2, 15 * 60_000, snapshot, excludeIds),
    Promise.resolve(collectGenericDirectorySessions(now, customWatchers, true, 10 * 60_000, snapshot)),
  ]);

  const managed = manager ? manager.toRedactedKanshanSessions() : [];
  const passive = [...ks, ...cc, ...cx, ...agy, ...pi, ...generic];
  const combined = [...managed, ...passive];

  const score = (s: KanshanSession) => {
    const approvalBonus = s.pendingApprovalCount ? -4 : 0;
    const managedBonus = s.controlMode === "managed" ? -2 : 0;
    const kBonus = s.source === "kstation" ? -1 : 0;
    const stateScore =
      s.state === "error" || s.state === "needs_action"
        ? 0
        : s.state === "working" || s.state === "tool" || s.state === "thinking"
          ? 1
          : 2;
    return approvalBonus + managedBonus + kBonus + stateScore;
  };
  combined.sort((a, b) => score(a) - score(b) || b.updatedAt - a.updatedAt);

  const selected = combined.slice(0, 7).map((s, idx) => ({ ...s, deskIndex: idx % 5 }));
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
  const rotateToken = process.argv.includes("--rotate-token");
  const explicitToken = parseArg("--token", "");
  const intervalMs = Math.max(1500, Number(parseArg("--interval", "3000")) || 3000);
  const actionPort = Number(parseArg("--action-port", "47891")) || 47891;
  const customWatchers = loadCustomWatchRules(process.argv.slice(2));

  const manager = new ManagedRuntimeManager();
  let syncInFlight = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const tick = async () => {
    if (syncInFlight) return;
    syncInFlight = true;
    try {
      const { sessions, sources } = await collectAllLocalSessions(customWatchers, manager);
      const summary = sessions
        .map(
          (s) =>
            `[${s.controlMode === "managed" ? "托管:" : ""}${s.source}] ${s.sessionTitle} (${s.state}, ${s.tokensUsed} tok)`,
        )
        .join(" | ");
      console.log(`[kanshan-bridge] detected ${sessions.length} sessions: ${summary || "none"}`);

      if (dryRun) return;

      const resp = await fetch(`${server}/api/rooms/${encodeURIComponent(room)}/bridge/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessions, sources }),
      });
      if (!resp.ok) {
        console.error(`[kanshan-bridge] sync HTTP ${resp.status}`);
      }
    } catch (err) {
      console.error("[kanshan-bridge] sync error:", err instanceof Error ? err.message : err);
    } finally {
      syncInFlight = false;
    }
  };

  const scheduleImmediateSync = () => {
    if (once || dryRun) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      tick().catch(() => {});
    }, 320);
  };

  manager.setOnStateChanged(scheduleImmediateSync);

  let httpServer: ReturnType<typeof startLocalActionServer> = null;
  if (!once && !dryRun) {
    const authToken = loadOrCreateBridgeToken({
      explicitToken: explicitToken || undefined,
      rotate: rotateToken,
    });
    httpServer = startLocalActionServer(actionPort, {
      authToken,
      manager,
      onTriggerSync: scheduleImmediateSync,
    });
    const providers = manager.getProviders(true);
    const providerLine = providers
      .map((p) => `${p.shortLabel}:${p.available ? "就绪" : "未安装"}`)
      .join("  ");
    const pairUrl = `${server}/?room=${encodeURIComponent(room)}#bridgeToken=${encodeURIComponent(authToken)}`;
    console.log("────────────────────────────────────────────────────────");
    console.log(`[kanshan-bridge] 双模控制面已启动 (127.0.0.1:${actionPort})`);
    console.log(`[kanshan-bridge] 本机托管能力: ${providerLine}`);
    console.log(`[kanshan-bridge] 配对口令: ${authToken}`);
    console.log(`[kanshan-bridge] 免输入直连: ${pairUrl}`);
    console.log("────────────────────────────────────────────────────────");
  }

  await tick();
  if (once) return;

  const timer = setInterval(() => {
    tick().catch(() => {});
  }, intervalMs);

  const shutdown = async () => {
    clearInterval(timer);
    if (debounceTimer) clearTimeout(debounceTimer);
    console.log("\n[kanshan-bridge] 正在关闭托管子进程与本机服务...");
    await manager.shutdown();
    httpServer?.close();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    shutdown().catch(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    shutdown().catch(() => process.exit(0));
  });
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
