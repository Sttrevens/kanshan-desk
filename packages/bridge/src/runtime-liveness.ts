import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { KanshanSession } from "../../shared/src/index.ts";

export interface RunningProcessInfo {
  pid: number;
  ppid?: number;
  tty: string;
  args: string;
  binBase: string;
  scriptPath: string;
  appBundle?: string;
  /** True when the executable lives inside a macOS Frameworks/Helpers/SharedSupport/PlugIns helper bundle. */
  isBundleHelper?: boolean;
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
  /** Optional map of sessionId -> raw external session ID / file path for explicit resumed-process matching (F10) */
  sessionExternalIds?: Map<string, string>;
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
  const trimmed = line.trim();
  if (!trimmed) return null;
  let pid: number;
  let ppid: number | undefined;
  let tty: string;
  let args: string;
  const withPpid = trimmed.match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
  if (withPpid) {
    pid = Number(withPpid[1]);
    ppid = Number(withPpid[2]);
    tty = withPpid[3];
    args = withPpid[4].trim();
  } else {
    const legacy = trimmed.match(/^(\d+)\s+(\S+)\s+(.+)$/);
    if (!legacy) return null;
    pid = Number(legacy[1]);
    tty = legacy[2];
    args = legacy[3].trim();
  }
  if (!Number.isFinite(pid) || !args) return null;

  // Extract argv[0] basename and optional script path for wrapper runtimes (node/bun/python),
  // while handling macOS .app / .framework paths that contain spaces (e.g. `Codex Framework.framework`, `Visual Studio Code.app`).
  const tokens = args.split(/\s+/);
  const firstToken = tokens[0] || "";
  const firstTokenBase = path.basename(firstToken).toLowerCase();

  let appBundle: string | undefined;
  let isBundleHelper = false;
  let binBase = firstTokenBase;

  if (args.startsWith("/") && !RUNTIME_WRAPPERS.has(firstTokenBase)) {
    const bundleMacOsMatch = args.match(
      /^(\/(?:[^\n](?!\s+-))*\/([^/]+)\.app\/Contents\/MacOS\/([^\n]+?))(?=\s+-|\s+\/|\s*$)/,
    );
    const bundleNestedMatch =
      !bundleMacOsMatch &&
      args.match(/^(\/(?:[^\n](?!\s+-))*\.(?:app|framework)\/[^\s]+)(?:\s|$)/);

    if (bundleMacOsMatch) {
      const execPath = bundleMacOsMatch[1].trim();
      const candidateBundle = bundleMacOsMatch[2];
      const execName = bundleMacOsMatch[3].trim();
      const nestedInParentBundle = /\/(?:Frameworks|Helpers|SharedSupport|PlugIns|Resources)\//i.test(
        execPath,
      );
      binBase = path.basename(execName).toLowerCase();
      if (nestedInParentBundle || HELPER_BUNDLE_RE.test(candidateBundle)) {
        isBundleHelper = true;
      } else {
        appBundle = candidateBundle;
      }
    } else if (bundleNestedMatch) {
      const execPath = bundleNestedMatch[1].trim();
      binBase = path.basename(execPath).toLowerCase();
      if (/\/(?:Frameworks|Helpers|SharedSupport|PlugIns)\//i.test(execPath)) {
        isBundleHelper = true;
      }
    }
  }

  let scriptPath = "";
  if (RUNTIME_WRAPPERS.has(binBase)) {
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok || tok.startsWith("-")) continue;
      scriptPath = tok.toLowerCase();
      break;
    }
  }

  return { pid, ppid, tty, args, binBase, scriptPath, appBundle, isBundleHelper };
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
      if (!p.appBundle && !p.isBundleHelper && binSet.size > 0 && binSet.has(p.binBase)) {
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

  getMatchingCwdCounts(spec: ProcessMatchSpec | undefined): Map<string, number> {
    const counts = new Map<string, number>();
    if (!spec) return counts;
    const matched = this.getMatchingProcesses(spec);
    if (matched.length === 0) return counts;

    if (this.syntheticCwds) {
      for (const p of matched) {
        const dir = this.syntheticCwds.get(p.pid);
        if (dir) {
          const norm = normalizePath(dir);
          counts.set(norm, (counts.get(norm) ?? 0) + 1);
        }
      }
      return counts;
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
      if (dir) {
        counts.set(dir, (counts.get(dir) ?? 0) + 1);
      }
    }
    return counts;
  }

  getMatchingCwds(spec: ProcessMatchSpec | undefined): Set<string> {
    return new Set(this.getMatchingCwdCounts(spec).keys());
  }

  /**
   * Returns explicit resume/session/fork bindings paired with each matching live process's cwd
   * so cross-directory resumes (e.g. `codex resume B` launched from dir A) consume dir A's slot
   * without dropping session B or surfacing a newer historical session in dir A (F6/F10).
   */
  getExplicitResumedBindings(
    spec: ProcessMatchSpec | undefined,
  ): Array<{ token: string; cwd?: string }> {
    const bindings: Array<{ token: string; cwd?: string }> = [];
    if (!spec) return bindings;
    const matched = this.getMatchingProcesses(spec);
    // Ensure cwds for matched processes are populated
    this.getMatchingCwdCounts(spec);
    const VALUE_FLAGS = new Set([
      "-m",
      "--model",
      "-c",
      "--config",
      "-C",
      "--cd",
      "-p",
      "--profile",
      "-s",
      "--sandbox",
      "-a",
      "--ask-for-approval",
      "--add-dir",
      "--permission-mode",
      "--output-format",
      "--input-format",
      "--provider",
      "--tools",
      "--mode",
    ]);
    const RESUME_VALUE_FLAGS = new Set([
      "--resume",
      "-r",
      "--session",
      "--conversation",
    ]);

    for (const p of matched) {
      const rawProcCwd = this.syntheticCwds ? this.syntheticCwds.get(p.pid) : this.cwdCache.get(p.pid);
      const procCwd = normalizePath(rawProcCwd);
      const argv: string[] = [];
      for (const m of p.args.matchAll(/"([^"]+)"|'([^']+)'|(\S+)/g)) {
        const tok = (m[1] ?? m[2] ?? m[3] ?? "").trim();
        if (tok) argv.push(tok);
      }

      // If the CLI is forking (`--fork-session` or `--fork`), the referenced ID is the SOURCE transcript,
      // not the newly created fork being written to — never steal the process slot for the stale source (R2-3).
      const isForking = argv.some(
        (a) => a === "--fork-session" || a === "--fork" || a.startsWith("--fork="),
      );
      if (isForking) continue;

      let boundToken: string | undefined;
      let sawPositionalSubcommand = false;

      for (let i = 1; i < argv.length && !boundToken; i++) {
        const arg = argv[i];
        if (arg === "--") break;

        const eqIdx = arg.indexOf("=");
        if (eqIdx > 0) {
          const flag = arg.slice(0, eqIdx);
          const val = arg.slice(eqIdx + 1).trim();
          if (RESUME_VALUE_FLAGS.has(flag) && val && !val.startsWith("-")) {
            boundToken = val;
            break;
          }
          continue;
        }
        if (RESUME_VALUE_FLAGS.has(arg)) {
          const next = argv[i + 1];
          if (next && !next.startsWith("-")) {
            boundToken = next;
            break;
          }
          continue;
        }
        if (arg.startsWith("-")) {
          if (VALUE_FLAGS.has(arg)) i += 1;
          continue;
        }
        // Only recognize `resume` as the FIRST positional subcommand (never inside later prompt text, R2-4)
        if (!sawPositionalSubcommand) {
          sawPositionalSubcommand = true;
          if (arg === "resume") {
            for (let j = i + 1; j < argv.length; j++) {
              const sub = argv[j];
              if (sub === "--") {
                if (argv[j + 1]) boundToken = argv[j + 1];
                break;
              }
              if (sub.startsWith("-")) {
                if (!sub.includes("=") && VALUE_FLAGS.has(sub)) {
                  j += 1;
                }
                continue;
              }
              boundToken = sub;
              break;
            }
          }
        }
      }
      if (boundToken) {
        bindings.push({ token: boundToken, cwd: procCwd });
      }
    }
    return bindings;
  }

  /**
   * Extracts explicit session/resume IDs or paths referenced on live CLI command lines
   * (e.g. `codex resume --model gpt-5 <id>`, `claude --resume <id>`, `pi --session <id>` / `--fork <path>`) (F10).
   */
  getExplicitResumedSessionTokens(spec: ProcessMatchSpec | undefined): Set<string> {
    const out = new Set<string>();
    for (const b of this.getExplicitResumedBindings(spec)) {
      out.add(b.token);
      if (
        b.cwd &&
        b.token !== "." &&
        b.token !== ".." &&
        (b.token.includes("/") || b.token.includes("\\") || b.token.endsWith(".jsonl"))
      ) {
        const resolved = path.resolve(b.cwd, b.token);
        out.add(resolved);
        try {
          out.add(fs.realpathSync(resolved));
        } catch {
          // keep resolved path
        }
      }
    }
    return out;
  }
}

export function createProcessSnapshot(
  psLines: string[],
  syntheticCwds?: Map<number, string>,
  excludeAncestorPids?: Set<number>,
): ProcessSnapshot {
  const parsed: RunningProcessInfo[] = [];
  for (const line of psLines) {
    const item = parsePsLine(line);
    if (item) parsed.push(item);
  }
  if (!excludeAncestorPids || excludeAncestorPids.size === 0) {
    return new ProcessSnapshot(parsed, syntheticCwds);
  }
  const excluded = new Set<number>(excludeAncestorPids);
  let changed = true;
  while (changed) {
    changed = false;
    for (const p of parsed) {
      if (p.ppid !== undefined && excluded.has(p.ppid) && !excluded.has(p.pid)) {
        excluded.add(p.pid);
        changed = true;
      }
    }
  }
  return new ProcessSnapshot(
    parsed.filter((p) => !excluded.has(p.pid)),
    syntheticCwds,
  );
}

export function captureProcessSnapshot(
  excludeAncestorPids: Set<number> = new Set([process.pid]),
): ProcessSnapshot | null {
  if (process.platform === "win32") return null;
  try {
    const raw = execFileSync("ps", ["-eo", "pid=,ppid=,tty=,args="], {
      encoding: "utf8",
      timeout: 2000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return createProcessSnapshot(raw.split(/\r?\n/), undefined, excludeAncestorPids);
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
    const resumedBindings = snapshot.getExplicitResumedBindings(policy.match);
    const matchesBinding = (
      ext: string | undefined,
      binding: { token: string; cwd?: string },
    ): boolean => {
      if (!ext) return false;
      const tok = binding.token;
      if (ext === tok || ext.endsWith(`/${tok}`) || ext.includes(tok)) return true;
      if (
        binding.cwd &&
        tok !== "." &&
        tok !== ".." &&
        (tok.includes("/") || tok.includes("\\") || tok.endsWith(".jsonl"))
      ) {
        const resolved = path.resolve(binding.cwd, tok);
        if (ext === resolved || ext.includes(resolved)) return true;
        let resReal = resolved;
        try {
          resReal = fs.realpathSync(resolved);
        } catch {
          // keep resolved
        }
        if (ext === resReal || ext.includes(resReal)) return true;
        const jsonlIdx = ext.lastIndexOf(".jsonl");
        const candidatePath = jsonlIdx >= 0 ? ext.slice(0, jsonlIdx + 6) : ext;
        try {
          if (fs.realpathSync(candidatePath) === resReal) return true;
        } catch {
          // ignore non-existent paths
        }
      }
      return false;
    };

    // 1. Prioritize sessions explicitly named in live resume/session CLI args even if older than activeWindowMs
    // or stored under a different directory than the live process cwd (F6/F10).
    const explicitlyKept: KanshanSession[] = [];
    const explicitlyKeptIds = new Set<string>(alwaysKept.map((s) => s.sessionId));
    const initialCwdCounts = snapshot.getMatchingCwdCounts(policy.match);
    const remainingCwdCounts = new Map(initialCwdCounts);
    const totalResolvedCwds = Array.from(initialCwdCounts.values()).reduce((sum, count) => sum + count, 0);
    // Track live CLI processes whose CWD could not be resolved so partial CWD snapshots never drop their fresh sessions (F7)
    let unresolvedRemaining = Math.max(0, liveCount - totalResolvedCwds);

    for (const binding of resumedBindings) {
      if (liveCount > 0 && explicitlyKept.length >= liveCount) break;
      const hit = sessions.find(
        (s) =>
          !explicitlyKeptIds.has(s.sessionId) &&
          matchesBinding(policy.sessionExternalIds?.get(s.sessionId), binding),
      );
      if (hit) {
        explicitlyKept.push(hit);
        explicitlyKeptIds.add(hit.sessionId);
        // Consume this live process's slot in its actual running cwd (or an unresolved process slot when its cwd is unknown) (F6/F7)
        const bindingCwd = normalizePath(binding.cwd);
        if (bindingCwd && remainingCwdCounts.has(bindingCwd)) {
          const left = (remainingCwdCounts.get(bindingCwd) ?? 0) - 1;
          if (left > 0) remainingCwdCounts.set(bindingCwd, left);
          else remainingCwdCounts.delete(bindingCwd);
        } else if (!bindingCwd && unresolvedRemaining > 0) {
          unresolvedRemaining -= 1;
        } else {
          const fallbackCwd = normalizePath(policy.sessionCwds?.get(hit.sessionId));
          if (fallbackCwd && remainingCwdCounts.has(fallbackCwd)) {
            const left = (remainingCwdCounts.get(fallbackCwd) ?? 0) - 1;
            if (left > 0) remainingCwdCounts.set(fallbackCwd, left);
            else remainingCwdCounts.delete(fallbackCwd);
          }
        }
      }
    }

    const cliCandidates = recent.filter((s) => !explicitlyKeptIds.has(s.sessionId));
    const remainingSlots = Math.max(0, liveCount - explicitlyKept.length);

    // Enforce resolved-CWD quotas whenever the adapter provides a sessionCwds map (even if empty due to deleted worktrees)
    // so non-matching rows can NEVER steal slots owned by live processes with confirmed CWDs (R2-4/R2-5)
    if (remainingSlots > 0 && cliCandidates.length > 0 && policy.sessionCwds !== undefined) {
      if (initialCwdCounts.size > 0) {
        const byCwd = new Map<string, KanshanSession[]>();
        for (const s of cliCandidates) {
          const sCwd = normalizePath(policy.sessionCwds.get(s.sessionId));
          if (!sCwd || !remainingCwdCounts.has(sCwd)) continue;
          const bucket = byCwd.get(sCwd) ?? [];
          bucket.push(s);
          byCwd.set(sCwd, bucket);
        }
        const exactAllocated: KanshanSession[] = [];
        const allocatedIds = new Set<string>();
        for (const [dir, quota] of remainingCwdCounts.entries()) {
          const bucket = byCwd.get(dir);
          if (!bucket || bucket.length === 0) continue;
          bucket.sort((a, b) => b.updatedAt - a.updatedAt);
          for (const picked of bucket.slice(0, quota)) {
            exactAllocated.push(picked);
            allocatedIds.add(picked.sessionId);
          }
        }
        exactAllocated.sort((a, b) => b.updatedAt - a.updatedAt);
        const allocated = [...exactAllocated];
        if (unresolvedRemaining > 0 && allocated.length < remainingSlots) {
          const fallbackPool = cliCandidates
            .filter((s) => !allocatedIds.has(s.sessionId))
            .sort((a, b) => b.updatedAt - a.updatedAt);
          const extraQuota = Math.min(unresolvedRemaining, remainingSlots - allocated.length);
          // Append unresolved-process fallbacks AFTER confirmed-CWD matches so recency fallbacks never displace confirmed matches (R2-4)
          allocated.push(...fallbackPool.slice(0, extraQuota));
        }
        return [...alwaysKept, ...explicitlyKept, ...allocated.slice(0, remainingSlots)];
      }
    }

    cliCandidates.sort((a, b) => b.updatedAt - a.updatedAt);
    const capped = remainingSlots > 0 ? cliCandidates.slice(0, remainingSlots) : [];
    return [...alwaysKept, ...explicitlyKept, ...capped];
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
