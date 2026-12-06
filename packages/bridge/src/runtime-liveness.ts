import { execFileSync } from "node:child_process";
import fs from "node:fs";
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
   * - "cli": Requires matching OS process(es) (or explicit extraLive flag, e.g. live HTTP server).
   *   Also caps returned sessions to the actual live process count and prefers sessions whose cwd matches live processes.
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
  /** Optional map of sessionId -> local cwd (kept in bridge memory only) for precise CLI process cwd matching */
  sessionCwds?: Map<string, string>;
}

const RUNTIME_WRAPPERS = new Set(["node", "bun", "deno", "python", "python3", "tsx"]);
const HELPER_BUNDLE_RE = /(Helper|Renderer|Crashpad|Plugin|Updater|Extension|Service|Client|Monitor)$/i;

function normalizePath(p: string | undefined): string {
  if (!p) return "";
  try {
    return fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p);
  } catch {
    return path.resolve(p);
  }
}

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

function queryProcessCwds(pids: number[]): Map<number, string> {
  const result = new Map<number, string>();
  if (pids.length === 0 || process.platform === "win32") return result;
  try {
    const raw = execFileSync("lsof", ["-a", "-d", "cwd", "-Fn", "-p", pids.join(",")], {
      encoding: "utf8",
      timeout: 1500,
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let currentPid: number | null = null;
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith("p")) {
        const parsed = Number(line.slice(1));
        currentPid = Number.isFinite(parsed) ? parsed : null;
      } else if (line.startsWith("n") && currentPid !== null) {
        const dir = line.slice(1).trim();
        if (dir) result.set(currentPid, normalizePath(dir));
      }
    }
  } catch {
    // Non-fatal: e.g. synthetic PIDs in unit tests or restricted permissions
  }
  return result;
}

export class ProcessSnapshot {
  readonly processes: RunningProcessInfo[];
  private readonly runningApps: Set<string>;
  private readonly cwdCache = new Map<number, string>();
  private readonly probedPids = new Set<number>();
  private readonly syntheticCwds?: Map<number, string>;

  constructor(processes: RunningProcessInfo[], syntheticCwds?: Map<number, string>) {
    this.processes = processes;
    this.syntheticCwds = syntheticCwds;
    this.runningApps = new Set(
      processes
        .map((p) => p.appBundle?.toLowerCase())
        .filter((name): name is string => Boolean(name)),
    );
  }

  isAppRunning(appName: string): boolean {
    return this.runningApps.has(appName.toLowerCase());
  }

  getMatchingProcesses(spec: ProcessMatchSpec): RunningProcessInfo[] {
    const appSet = new Set((spec.appBundles ?? []).map((a) => a.toLowerCase()));
    const binSet = new Set((spec.cliBins ?? []).map((b) => b.toLowerCase()));
    const markers = (spec.scriptMarkers ?? []).map((m) => m.toLowerCase());
    const custom = spec.customMatch?.trim().toLowerCase();

    const matched: RunningProcessInfo[] = [];
    for (const p of this.processes) {
      if (spec.excludeArgs && spec.excludeArgs.test(p.args)) continue;

      if (p.appBundle && appSet.has(p.appBundle.toLowerCase())) {
        matched.push(p);
        continue;
      }
      if (!p.appBundle && binSet.size > 0 && binSet.has(p.binBase)) {
        matched.push(p);
        continue;
      }
      if (markers.length > 0 && p.scriptPath && markers.some((mk) => p.scriptPath.includes(mk))) {
        matched.push(p);
        continue;
      }
      if (custom && (p.binBase === custom || p.scriptPath.includes(custom) || p.appBundle?.toLowerCase() === custom)) {
        matched.push(p);
      }
    }
    return matched;
  }

  countMatchingProcesses(spec: ProcessMatchSpec): number {
    return this.getMatchingProcesses(spec).length;
  }

  isRuntimeAlive(spec: ProcessMatchSpec | undefined): boolean {
    if (!spec) return false;
    return this.countMatchingProcesses(spec) > 0;
  }

  getMatchingCwds(spec: ProcessMatchSpec | undefined): Set<string> {
    const cwds = new Set<string>();
    if (!spec) return cwds;
    const matched = this.getMatchingProcesses(spec);
    if (matched.length === 0) return cwds;

    if (this.syntheticCwds) {
      for (const p of matched) {
        const dir = this.syntheticCwds.get(p.pid);
        if (dir) cwds.add(normalizePath(dir));
      }
      return cwds;
    }

    const toProbe = matched.map((p) => p.pid).filter((pid) => !this.probedPids.has(pid));
    if (toProbe.length > 0) {
      for (const pid of toProbe) this.probedPids.add(pid);
      const discovered = queryProcessCwds(toProbe);
      for (const [pid, dir] of discovered.entries()) {
        this.cwdCache.set(pid, dir);
      }
    }
    for (const p of matched) {
      const dir = this.cwdCache.get(p.pid);
      if (dir) cwds.add(dir);
    }
    return cwds;
  }
}

export function createProcessSnapshot(
  psLines: string[],
  syntheticCwds?: Map<number, string>,
): ProcessSnapshot {
  const parsed: RunningProcessInfo[] = [];
  for (const line of psLines) {
    const item = parsePsLine(line);
    if (item) parsed.push(item);
  }
  return new ProcessSnapshot(parsed, syntheticCwds);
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
 * Prevents stale disk logs from becoming "ghost" sessions once an agent process or desktop app exits,
 * and binds CLI sessions to actual running process count & working directories.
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

  const liveCount = policy.match ? snapshot.countMatchingProcesses(policy.match) : 0;
  const alive = Boolean(policy.extraLive || liveCount > 0);
  if (!alive) {
    return [];
  }

  const recent = sessions.filter(
    (s) => policy.alwaysKeepIds?.has(s.sessionId) || now - s.updatedAt <= activeWindowMs,
  );

  if (policy.kind === "cli") {
    const alwaysKept = recent.filter((s) => policy.alwaysKeepIds?.has(s.sessionId));
    let cliCandidates = recent.filter((s) => !policy.alwaysKeepIds?.has(s.sessionId));

    if (liveCount > 0 && cliCandidates.length > 0 && policy.sessionCwds && policy.sessionCwds.size > 0) {
      const liveCwds = snapshot.getMatchingCwds(policy.match);
      if (liveCwds.size > 0) {
        const cwdMatched = cliCandidates.filter((s) => {
          const sCwd = normalizePath(policy.sessionCwds?.get(s.sessionId));
          return Boolean(sCwd && liveCwds.has(sCwd));
        });
        // Strict cwd binding: if live process cwds were resolved, drop sibling sessions from unrelated directories
        cliCandidates = cwdMatched;
      }
    }

    cliCandidates.sort((a, b) => b.updatedAt - a.updatedAt);
    const capped = liveCount > 0 ? cliCandidates.slice(0, liveCount) : [];
    return [...alwaysKept, ...capped];
  }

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
