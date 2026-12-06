import { execFileSync } from "node:child_process";
import path from "node:path";
import type { KanshanSession } from "../../shared/src/index.ts";

export interface RunningProcessInfo {
  pid: number;
  tty: string;
  args: string;
  binBase: string;
  scriptPath: string;
  appBundle?: string;
}

export interface ProcessMatchSpec {
  /** Exact macOS .app bundle names (without .app), e.g. ["Antigravity", "看山工作台"] */
  appBundles?: string[];
  /** Executable basenames for CLI runtimes, e.g. ["claude", "pi", "codex"] */
  cliBins?: string[];
  /** Script path substrings when launched via node/bun/deno, e.g. ["@anthropic-ai/claude-code"] */
  scriptMarkers?: string[];
  /** Exclude helper/daemon processes matching this regex */
  excludeArgs?: RegExp;
  /** Optional raw executable/script substring for user-configured watchers in ~/.kanshan-bridge.json */
  customMatch?: string;
}

export interface RuntimeLivenessPolicy {
  /**
   * - "cli": Requires at least one matching OS process (or explicit extraLive flag, e.g. live HTTP server).
   * - "desktop_app": Requires matching desktop .app process; keeps recent active sessions, or up to 1 standby session from today.
   * - "log_only": No process matcher known (pure directory watcher); requires very recent file writes.
   */
  kind: "cli" | "desktop_app" | "log_only";
  match?: ProcessMatchSpec;
  /** Default active window for keeping multiple recent sessions of a running runtime */
  activeWindowMs?: number;
  /** For running desktop_app with no recent activity, keep at most 1 idle session within this window */
  standbyWindowMs?: number;
  /** Optional out-of-band liveness proof (e.g. Pi Workbench HTTP endpoint responded online) */
  extraLive?: boolean;
  /** Optional per-session override (e.g. a session ID explicitly reported running by a live server) */
  alwaysKeepIds?: Set<string>;
}

const RUNTIME_WRAPPERS = new Set(["node", "bun", "deno", "python", "python3", "tsx"]);
const HELPER_BUNDLE_RE = /(Helper|Renderer|Crashpad|Plugin|Updater|Extension|Service|Client|Monitor)$/i;

function parsePsLine(line: string): RunningProcessInfo | null {
  const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/);
  if (!m) return null;
  const pid = Number(m[1]);
  const tty = m[2];
  const args = m[3].trim();
  if (!Number.isFinite(pid) || !args) return null;

  // Match macOS .app bundle path even when bundle name contains spaces (e.g. Visual Studio Code.app)
  let appBundle: string | undefined;
  const appMatch = args.match(/\/([^/]+)\.app\/Contents\/MacOS\/([^\s]+)/);
  if (appMatch) {
    const candidateBundle = appMatch[1];
    if (!HELPER_BUNDLE_RE.test(candidateBundle)) {
      appBundle = candidateBundle;
    }
  }

  // Extract argv[0] basename and optional script path for wrapper runtimes (node/bun/python)
  const tokens = args.split(/\s+/);
  const firstToken = tokens[0] || "";
  const binBase = path.basename(firstToken).toLowerCase();
  let scriptPath = "";
  if (RUNTIME_WRAPPERS.has(binBase)) {
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok || tok.startsWith("-")) continue;
      scriptPath = tok.toLowerCase();
      break;
    }
  }

  return { pid, tty, args, binBase, scriptPath, appBundle };
}

export class ProcessSnapshot {
  readonly processes: RunningProcessInfo[];
  private readonly runningApps: Set<string>;

  constructor(processes: RunningProcessInfo[]) {
    this.processes = processes;
    this.runningApps = new Set(
      processes
        .map((p) => p.appBundle?.toLowerCase())
        .filter((name): name is string => Boolean(name)),
    );
  }

  isAppRunning(appName: string): boolean {
    return this.runningApps.has(appName.toLowerCase());
  }

  countMatchingProcesses(spec: ProcessMatchSpec): number {
    const appSet = new Set((spec.appBundles ?? []).map((a) => a.toLowerCase()));
    const binSet = new Set((spec.cliBins ?? []).map((b) => b.toLowerCase()));
    const markers = (spec.scriptMarkers ?? []).map((m) => m.toLowerCase());
    const custom = spec.customMatch?.trim().toLowerCase();

    let count = 0;
    for (const p of this.processes) {
      if (spec.excludeArgs && spec.excludeArgs.test(p.args)) continue;

      if (p.appBundle && appSet.has(p.appBundle.toLowerCase())) {
        count += 1;
        continue;
      }
      if (binSet.size > 0 && binSet.has(p.binBase)) {
        count += 1;
        continue;
      }
      if (markers.length > 0 && p.scriptPath && markers.some((mk) => p.scriptPath.includes(mk))) {
        count += 1;
        continue;
      }
      if (custom && (p.binBase === custom || p.scriptPath.includes(custom) || p.appBundle?.toLowerCase() === custom)) {
        count += 1;
      }
    }
    return count;
  }

  isRuntimeAlive(spec: ProcessMatchSpec | undefined): boolean {
    if (!spec) return false;
    return this.countMatchingProcesses(spec) > 0;
  }
}

export function createProcessSnapshot(psLines: string[]): ProcessSnapshot {
  const parsed: RunningProcessInfo[] = [];
  for (const line of psLines) {
    const item = parsePsLine(line);
    if (item) parsed.push(item);
  }
  return new ProcessSnapshot(parsed);
}

export function captureProcessSnapshot(): ProcessSnapshot | null {
  if (process.platform === "win32") return null;
  try {
    const raw = execFileSync("ps", ["-eo", "pid=,tty=,args="], {
      encoding: "utf8",
      timeout: 2000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return createProcessSnapshot(raw.split(/\r?\n/));
  } catch {
    return null;
  }
}

/**
 * Single unified liveness gate for all bridge adapters.
 * Prevents stale disk logs from becoming "ghost" sessions once an agent process or desktop app exits.
 */
export function filterLiveSessions(
  sessions: KanshanSession[],
  policy: RuntimeLivenessPolicy,
  snapshot: ProcessSnapshot | null,
  now = Date.now(),
): KanshanSession[] {
  if (sessions.length === 0) return [];
  const activeWindowMs = policy.activeWindowMs ?? (policy.kind === "log_only" ? 10 * 60_000 : 30 * 60_000);
  const standbyWindowMs = policy.standbyWindowMs ?? 12 * 60 * 60_000;

  if (policy.kind === "log_only") {
    return sessions.filter((s) => now - s.updatedAt <= activeWindowMs);
  }

  // If process probing is unavailable (e.g. unit tests passing snapshot=null), skip process gate
  if (!snapshot) {
    return sessions;
  }

  const alive = Boolean(policy.extraLive || snapshot.isRuntimeAlive(policy.match));
  if (!alive) {
    return [];
  }

  const recent = sessions.filter(
    (s) => policy.alwaysKeepIds?.has(s.sessionId) || now - s.updatedAt <= activeWindowMs,
  );
  if (recent.length > 0) {
    return recent;
  }

  // For open desktop apps with no recent activity in the last 30m, keep at most 1 same-day standby desk
  if (policy.kind === "desktop_app") {
    const sorted = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
    const newest = sorted[0];
    if (newest && now - newest.updatedAt <= standbyWindowMs) {
      return [{ ...newest, state: "idle" }];
    }
  }

  return [];
}
