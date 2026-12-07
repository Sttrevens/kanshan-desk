import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { redactText, type AgentSource, type KanshanSession } from "../../shared/src/index.ts";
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
import {
  persistBridgeToken,
  readConfiguredBridgeTokens,
  removeBridgeRuntimeInfo,
  resolveBridgeTokenCandidate,
  resolveBrowserOpenCommand,
  writeBridgeRuntimeInfo,
} from "./bridge-auth.ts";
import {
  getHooksStatus,
  installHooks,
  uninstallHooks,
  type HookToolId,
} from "./hook-installer.ts";
import { HookPresenceStore } from "./hook-presence.ts";
import { runHookReporterCli } from "./hook-reporter.mjs";
import {
  abortLocalTargetCollection,
  beginLocalTargetCollection,
  bindLocalActionServer,
  commitLocalTargetCollection,
  rekeyLocalTarget,
} from "./local-actions.ts";
import {
  ManagedRuntimeManager,
  resolveCurrentUsername,
  sanitizePublicProjectName,
  scrubOsUsername,
} from "./runtime/manager.ts";
import { captureProcessSnapshot } from "./runtime-liveness.ts";

// Matches single-component (/workspace), multi-component (/srv/private/notes.txt, /opt/[proj]/file.ts, /资料/计划.txt),
// hyphen-prefixed paths (label-/var/secret/My Folder/notes.log), space-containing POSIX/Windows paths,
// file:// URLs, home-relative paths (~/Documents/客户 合同, ~/Documents/Q4/notes, ~\work\secret, ~alice/private),
// and Windows/POSIX UNC paths (including share names or subdirs with spaces), while leaving https:// URLs, // comments, and a/b ratios intact (F1/F2/R2-9)
const FILE_URL_RE =
  /file:\/+[^\s"`<>\\\/]+(?:(?:[ \t]+[^\s"`<>\\\/]+){0,8}[\\/][^\s"`<>\\\/]+)*(?:(?<![)\]}）】］」》>.,;!?'])(?:[ \t]+(?!正在|最近|会话|已|请|and\b|or\b|on\b|ok\b|via\b|to\b|cleanly\b|for\b|with\b|using\b|from\b|in\b|at\b|into\b)[\p{L}\p{N}._+'\[\]-]+){1,6}(?=$|[\s"'`<>)\]}）】］」》>.,;!?]|正在|最近|会话))?/giu;
const HOME_REL_PATH_RE =
  /(^|[^\p{L}\p{N}._~:/\\])(~[A-Za-z0-9._-]*[\\/][^\s"'`<>\\\/]+(?:(?:[ \t]+[^\s"'`<>\\\/]+){0,8}[\\/][^\s"'`<>\\\/]+)*(?:(?<![)\]}）】］」》>.,;!?])(?:[ \t]+(?!正在|最近|会话|已|请|and\b|or\b|on\b|ok\b|via\b|to\b|cleanly\b|for\b|with\b|using\b|from\b|in\b|at\b|into\b)[\p{L}\p{N}._+\[\]-]+){1,6}(?=$|[\s"'`<>)\]}）】］」》>.,;!?]|正在|最近|会话))?)/gu;
const WIN_UNC_PATH_RE =
  /\\\\[^\s"'`<>\\\/]+\\[^\s"'`<>\\\/]+(?:(?:[ \t]+[^\s"'`<>\\\/]+){0,8}[\\/][^\s"'`<>\\\/]+)*(?:(?<![)\]}）】］」》>.,;!?])(?:[ \t]+(?!正在|最近|会话|已|请|and\b|or\b|on\b|ok\b|via\b|to\b|cleanly\b|for\b|with\b|using\b|from\b|in\b|at\b|into\b)[\p{L}\p{N}._+\[\]-]+){1,6}(?=$|[\s"'`<>)\]}）】］」》>.,;!?]|正在|最近|会话))?/gu;
const POSIX_UNC_PATH_RE =
  /(^|[^\p{L}\p{N}._~:/\\])(\/{2,}[^\s"'`<>\\\/]+\/[^\s"'`<>\\\/]+(?:(?:[ \t]+[^\s"'`<>\\\/]+){0,8}[\\/][^\s"'`<>\\\/]+)*(?:(?<![)\]}）】］」》>.,;!?])(?:[ \t]+(?!正在|最近|会话|已|请|and\b|or\b|on\b|ok\b|via\b|to\b|cleanly\b|for\b|with\b|using\b|from\b|in\b|at\b|into\b)[\p{L}\p{N}._+\[\]-]+){1,6}(?=$|[\s"'`<>)\]}）】］」》>.,;!?]|正在|最近|会话))?)/gu;
const POSIX_ABS_PATH_RE =
  /(^|[^\p{L}\p{N}._~/\\])(\/(?!\/)[^\s"'`<>\\\/]+(?:(?:[ \t]+[^\s"'`<>\\\/]+){0,8}\/[^\s"'`<>\\\/]+)*(?:(?<![)\]}）】］」》>.,;!?])(?:[ \t]+(?!正在|最近|会话|已|请|and\b|or\b|on\b|ok\b|via\b|to\b|cleanly\b|for\b|with\b|using\b|from\b|in\b|at\b|into\b)[\p{L}\p{N}._+\[\]-]+){1,6}(?=$|[\s"'`<>)\]}）】］」》>.,;!?]|正在|最近|会话))?)/gu;
const WIN_ABS_PATH_RE =
  /[A-Za-z]:\\[^\s"'`<>\\\/]+(?:(?:[ \t]+[^\s"'`<>\\\/]+){0,8}[\\/][^\s"'`<>\\\/]+)*(?:(?<![)\]}）】］」》>.,;!?])(?:[ \t]+(?!正在|最近|会话|已|请|and\b|or\b|on\b|ok\b|via\b|to\b|cleanly\b|for\b|with\b|using\b|from\b|in\b|at\b|into\b)[\p{L}\p{N}._+\[\]-]+){1,6}(?=$|[\s"'`<>)\]}）】］」》>.,;!?]|正在|最近|会话))?/gu;
const REL_PATH_RE =
  /(^|[^\p{L}\p{N}._~/\\])(\.{1,2}[\\/][^\s"'`<>\\\/]+(?:(?:[ \t]+[^\s"'`<>\\\/]+){0,8}[\\/][^\s"'`<>\\\/]+)*(?:(?<![)\]}）】］」》>.,;!?])(?:[ \t]+(?!正在|最近|会话|已|请|and\b|or\b|on\b|ok\b|via\b|to\b|cleanly\b|for\b|with\b|using\b|from\b|in\b|at\b|into\b)[\p{L}\p{N}._+\[\]-]+){1,6}(?=$|[\s"'`<>)\]}）】］」》>.,;!?]|正在|最近|会话))?)/gu;
const LOCAL_MODEL_FILE_PATH_RE =
  /\\|(?:^|\/)[^\s/]+\.(?:gguf|safetensors|bin|onnx|pt|pth|ckpt|ggml)(?:$|\/)/i;
const TRAILING_WRAPPER_RE = /[.,;!?)\]}）】］」》>']+$/;

function replacePathPreservingTrailingWrapper(match: string, prefix: string, rawPath: string): string {
  const trailing = rawPath.match(TRAILING_WRAPPER_RE)?.[0] ?? "";
  const core = trailing ? rawPath.slice(0, -trailing.length) : rawPath;
  if (!core || core === "/") return match;
  return `${prefix}[本地路径已脱敏]${trailing}`;
}

function replaceWinPathPreservingTrailingWrapper(rawPath: string): string {
  const trailing = rawPath.match(TRAILING_WRAPPER_RE)?.[0] ?? "";
  return `[本地路径已脱敏]${trailing}`;
}

/**
 * Authoritative outbound cloud sanitizer applied to every session field before POST /bridge/sync.
 * Guarantees no pairing tokens, OS usernames, or arbitrary absolute local paths ever leave 127.0.0.1 (F1).
 */
export function collectRedactionTokens(options?: { authToken?: string; authTokens?: string[] }): string[] {
  const out = new Set<string>(readConfiguredBridgeTokens());
  const single = options?.authToken?.trim();
  if (single && single.length >= 8) out.add(single);
  for (const t of options?.authTokens ?? []) {
    const clean = t.trim();
    if (clean.length >= 8) out.add(clean);
  }
  // Sort longest-first so a shorter env/disk prefix never breaks scrubbing a longer CLI token (F2/R2-1)
  return Array.from(out).sort((a, b) => b.length - a.length);
}

function sanitizePublicText(
  text: string,
  options?: { authToken?: string; authTokens?: string[]; username?: string; maxLength?: number },
): string {
  let out = String(text ?? "");
  // 1. Scrub exact pairing tokens longest-first BEFORE any path/pattern/username mutation (F2)
  for (const tok of collectRedactionTokens(options)) {
    out = out.split(tok).join("[口令已脱敏]");
  }
  // 2. Scrub full file://, home-relative, UNC, POSIX, and Windows paths BEFORE redactText() can turn
  //    `/Users/Shared Documents/...` into `~ Documents/...` and strand trailing path components (F1)
  out = out.replace(FILE_URL_RE, replaceWinPathPreservingTrailingWrapper);
  out = out.replace(HOME_REL_PATH_RE, replacePathPreservingTrailingWrapper);
  out = out.replace(WIN_UNC_PATH_RE, replaceWinPathPreservingTrailingWrapper);
  out = out.replace(POSIX_UNC_PATH_RE, replacePathPreservingTrailingWrapper);
  out = out.replace(POSIX_ABS_PATH_RE, replacePathPreservingTrailingWrapper);
  out = out.replace(WIN_ABS_PATH_RE, replaceWinPathPreservingTrailingWrapper);
  out = out.replace(REL_PATH_RE, replacePathPreservingTrailingWrapper);
  // 3. Apply secret/UUID/encoded-home pattern redaction WITHOUT truncating, then scrub OS username,
  //    then re-run HOME_REL_PATH_RE in case redactText turned bare `Users\...` into `~\...` (F1/F2)
  out = redactText(out, Number.MAX_SAFE_INTEGER);
  out = scrubOsUsername(out, options?.username);
  out = out.replace(HOME_REL_PATH_RE, replacePathPreservingTrailingWrapper);
  return redactText(out, options?.maxLength ?? 120);
}

/**
 * Computes the authoritative public sessionId so both public sync AND the local loopback target registry
 * share identical keys even when a passive filename contains the OS username or a token (F10).
 */
export function sanitizePublicSessionId(
  rawSessionId: string,
  options?: { authToken?: string; authTokens?: string[]; username?: string },
): string {
  const rawId = String(rawSessionId || "");
  const tokens = collectRedactionTokens(options);
  const uname = (options?.username ?? resolveCurrentUsername()).trim().toLowerCase();
  const nsMatch = rawId.match(
    /^(managed:(?:codex|claude-code|pi-durable|pi|antigravity):|(?:codex|cc|claude|pi-job|pi|kstation|agy|antigravity):|custom-)/,
  );
  const nsPrefix = nsMatch ? nsMatch[0] : "";
  const idBody = nsPrefix ? rawId.slice(nsPrefix.length) : rawId;
  const isOpaqueHexOrUuid =
    Boolean(nsPrefix) &&
    (/^[0-9a-f]{8,64}$|^[0-9a-f-]{12,36}$/i.test(idBody) ||
      (nsPrefix === "kstation:" && idBody === "desktop-main"));
  const idBodyLooksUnsafe =
    tokens.some((tok) => idBody.includes(tok)) ||
    (!isOpaqueHexOrUuid && uname.length >= 2 && idBody.toLowerCase().includes(uname)) ||
    idBody.includes("/") ||
    idBody.includes("\\") ||
    /\s/.test(idBody);
  // Hash unsafe non-opaque sessionId bodies into a deterministic pure-hex digest so the rewrite is
  // strictly idempotent across repeated sanitization passes (even for usernames like "ted"/"red") and
  // never collides with an unrelated human-named session (F10/R2-2/R2-5)
  const safeSessionId = idBodyLooksUnsafe
    ? `${nsPrefix}${crypto.createHash("sha256").update(rawId).digest("hex").slice(0, 16)}`
    : rawId.slice(0, 64);
  return safeSessionId || "session";
}

export function sanitizeSessionForPublicSync(
  session: KanshanSession,
  options?: { authToken?: string; authTokens?: string[]; username?: string },
): KanshanSession {
  const redactionTokens = collectRedactionTokens(options);
  const safeProject = sanitizePublicText(
    sanitizePublicProjectName("", session.projectName || "本地项目", {
      username: options?.username,
      authTokens: redactionTokens,
      maxLength: 1024,
    }),
    { ...options, maxLength: 36 },
  );
  const safeSessionId = sanitizePublicSessionId(session.sessionId, options);
  const safeLocalHints = session.localHints
    ? {
        ...session.localHints,
        sessionUrlLabel: session.localHints.sessionUrlLabel
          ? sanitizePublicText(session.localHints.sessionUrlLabel, { ...options, maxLength: 24 })
          : undefined,
        appLabel: session.localHints.appLabel
          ? sanitizePublicText(session.localHints.appLabel, { ...options, maxLength: 24 })
          : undefined,
        editorLabel: session.localHints.editorLabel
          ? sanitizePublicText(session.localHints.editorLabel, { ...options, maxLength: 24 })
          : undefined,
      }
    : undefined;

  return {
    ...session,
    sessionId: safeSessionId || "session",
    legacySessionIdHash:
      typeof session.legacySessionIdHash === "string" && /^[0-9a-f]{16,64}$/.test(session.legacySessionIdHash)
        ? session.legacySessionIdHash
        : undefined,
    projectName: safeProject || "本地项目",
    sessionTitle: sanitizePublicText(session.sessionTitle || `${safeProject} 会话`, {
      ...options,
      maxLength: 42,
    }),
    gitBranch: session.gitBranch
      ? sanitizePublicText(session.gitBranch, { ...options, maxLength: 36 })
      : undefined,
    // Never sync verbatim prompt text or raw error bodies off 127.0.0.1
    currentTask: undefined,
    lastErrorHint: undefined,
    summary: sanitizePublicText(session.summary || "本机会话运行中", { ...options, maxLength: 100 }),
    model: (() => {
      if (!session.model) return undefined;
      // Scrub pairing tokens and paths first, then replace any remaining relative local model file path (e.g. models/local.gguf or backslashes) (F2)
      const cleaned = sanitizePublicText(session.model, { ...options, maxLength: 1024 });
      if (LOCAL_MODEL_FILE_PATH_RE.test(cleaned) || (/\s/.test(cleaned) && /[\\/]/.test(cleaned))) {
        return "[本地路径已脱敏]";
      }
      return redactText(cleaned, 32);
    })(),
    recentSteps: (session.recentSteps ?? []).slice(-7).map((st, idx) => ({
      ...st,
      // Sanitize trace step IDs as well so provider toolCallId/item.id can never smuggle local paths or secrets (F1)
      id:
        sanitizePublicText(String(st.id || `st-${idx}`), { ...options, maxLength: 32 })
          .replace(/\s+/g, "-")
          .replace(/\[[^\]]+\]/g, "redacted") || `st-${idx}`,
      label: sanitizePublicText(st.label, { ...options, maxLength: 22 }),
      detail: sanitizePublicText(st.detail, { ...options, maxLength: 90 }),
    })),
    localHints: safeLocalHints,
  };
}

export async function collectAllLocalSessions(
  customWatchers: DirectoryWatchRule[] = [],
  manager?: ManagedRuntimeManager,
  authTokens?: string[],
  options?: { username?: string; hookPresence?: HookPresenceStore },
): Promise<{
  sessions: KanshanSession[];
  sources: AgentSource[];
}> {
  const now = Date.now();
  const snapshot = captureProcessSnapshot();
  const managedExcludeIds = manager?.getManagedExternalIds();
  const hookPresence = options?.hookPresence;

  // Stage discovered local targets off-line and swap atomically after async Pi Workbench probing completes (F6)
  beginLocalTargetCollection();
  let hookSessions: KanshanSession[] = [];
  let ks: KanshanSession[];
  let cc: KanshanSession[];
  let cx: KanshanSession[];
  let agy: KanshanSession[];
  let pi: KanshanSession[];
  let generic: KanshanSession[];
  try {
    // Project authoritative hook-reported sessions first and feed both active IDs and SessionEnd tombstones
    // into passive adapter exclusion so ended sessions never resurrect as ghosts.
    hookSessions = hookPresence ? hookPresence.toKanshanSessions(now, managedExcludeIds) : [];
    const excludeIds = new Set<string>(managedExcludeIds ?? []);
    if (hookPresence) {
      for (const id of hookPresence.getExcludedExternalIds(now)) {
        excludeIds.add(id);
      }
    }

    [ks, cc, cx, agy, pi, generic] = await Promise.all([
      Promise.resolve(collectKStationSessions(now, snapshot)),
      Promise.resolve(collectClaudeCodeSessions(now, 2, snapshot, excludeIds)),
      Promise.resolve(collectCodexSessions(now, 2, snapshot, excludeIds)),
      Promise.resolve(collectAntigravitySessions(now, 2, snapshot, excludeIds)),
      collectPiDurableSessions(now, 2, 15 * 60_000, snapshot, excludeIds),
      Promise.resolve(collectGenericDirectorySessions(now, customWatchers, true, 10 * 60_000, snapshot)),
    ]);
    // Align staged local-target keys with sanitized public sessionIds BEFORE atomic commit so /health and
    // /action / /managed/adopt always match the exact sessionId synced to the room without collisions (F10/R2-2)
    for (const passiveSession of [...hookSessions, ...ks, ...cc, ...cx, ...agy, ...pi, ...generic]) {
      const safeId = sanitizePublicSessionId(passiveSession.sessionId, {
        authTokens,
        username: options?.username,
      });
      if (safeId !== passiveSession.sessionId) {
        const finalId = rekeyLocalTarget(passiveSession.sessionId, safeId);
        passiveSession.sessionId = finalId;
      }
    }
    commitLocalTargetCollection();
  } catch (err) {
    abortLocalTargetCollection();
    throw err;
  }

  const managed = manager ? manager.toRedactedKanshanSessions(authTokens) : [];
  const passive = [...hookSessions, ...ks, ...cc, ...cx, ...agy, ...pi, ...generic];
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

function parseToolsFlag(): HookToolId[] | undefined {
  const raw = parseArg("--tools", "").trim();
  if (!raw) return undefined;
  const aliasMap: Record<string, HookToolId> = {
    claude: "claude-code",
    "claude-code": "claude-code",
    codex: "codex",
    pi: "pi-durable",
    "pi-durable": "pi-durable",
  };
  const out = raw
    .split(",")
    .map((item) => aliasMap[item.trim().toLowerCase()])
    .filter((v): v is HookToolId => Boolean(v));
  return out.length > 0 ? Array.from(new Set(out)) : undefined;
}

async function runCli(): Promise<void> {
  const subcommand = process.argv[2];
  if (subcommand === "hook-report") {
    await runHookReporterCli(process.argv.slice(3));
    return;
  }
  if (subcommand === "hooks") {
    const action = process.argv[3] || "status";
    const dryRunFlag = process.argv.includes("--dry-run");
    const tools = parseToolsFlag();
    if (action === "status") {
      const list = getHooksStatus();
      for (const item of list) {
        console.log(
          `[${item.installed ? "已安装" : item.detected ? "未安装" : "未检测到"}] ${item.label} (${item.tool}) -> ${item.configPath}`,
        );
      }
      return;
    }
    if (action === "install") {
      const results = installHooks({ dryRun: dryRunFlag, tools });
      for (const r of results) {
        console.log(`[${dryRunFlag ? "DRY-RUN " : ""}${r.action}] ${r.tool} -> ${r.configPath}`);
      }
      return;
    }
    if (action === "uninstall") {
      const results = uninstallHooks({ dryRun: dryRunFlag, tools });
      for (const r of results) {
        console.log(`[${dryRunFlag ? "DRY-RUN " : ""}${r.action}] ${r.tool} -> ${r.configPath}`);
      }
      return;
    }
    console.error(`未知 hooks 子命令：${action}（支持 status | install | uninstall）`);
    process.exit(1);
  }

  const server = parseArg("--server", process.env.KANSHAN_SERVER_URL || "https://agentpet.4dgames.space").replace(/\/$/, "");
  const room = parseArg("--room", process.env.KANSHAN_ROOM_ID || "public-demo");
  const once = process.argv.includes("--once");
  const dryRun = process.argv.includes("--dry-run");
  const autoOpen = process.argv.includes("--open");
  const rotateToken = process.argv.includes("--rotate-token");
  const explicitToken = parseArg("--token", "");
  const extraOriginArg = parseArg("--allow-origin", "");
  const intervalMs = Math.max(1500, Number(parseArg("--interval", "3000")) || 3000);
  const parsedPort = Number(parseArg("--action-port", "47891"));
  const actionPort =
    Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535 ? parsedPort : 47891;
  const customWatchers = loadCustomWatchRules(process.argv.slice(2));
  const extraAllowedOrigins = [
    server,
    extraOriginArg,
    ...(process.env.KANSHAN_ALLOWED_ORIGINS || "").split(","),
  ].filter(Boolean);

  const manager = new ManagedRuntimeManager();
  const hookPresence = new HookPresenceStore();
  // Always collect ALL configured pairing tokens (explicit, env, AND on-disk file, even after --rotate-token) so public sync redacts every active/stale token (F2)
  const activeAuthTokens = new Set<string>(
    readConfiguredBridgeTokens({ explicitToken: explicitToken || undefined }),
  );
  let collectInFlight = false;
  let collectQueued = false;
  let cloudPostInFlight = false;
  let cloudPostQueued = false;
  let latestSyncPayload: { sessions: KanshanSession[]; sources: AgentSource[] } | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  // Decouple remote HTTP POST from local discovery/target refresh and enforce an explicit 8s deadline (F11)
  const flushCloudSync = async (): Promise<void> => {
    if (dryRun || !latestSyncPayload) return;
    if (cloudPostInFlight) {
      cloudPostQueued = true;
      return;
    }
    cloudPostInFlight = true;
    const payload = latestSyncPayload;
    try {
      const resp = await fetch(`${server}/api/rooms/${encodeURIComponent(room)}/bridge/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8_000),
      });
      if (!resp.ok) {
        console.error(`[kanshan-bridge] sync HTTP ${resp.status}`);
      }
    } catch (err) {
      console.error("[kanshan-bridge] sync error:", err instanceof Error ? err.message : err);
    } finally {
      cloudPostInFlight = false;
      if (cloudPostQueued) {
        cloudPostQueued = false;
        void flushCloudSync();
      }
    }
  };

  const tick = async () => {
    if (collectInFlight) {
      collectQueued = true;
      return;
    }
    collectInFlight = true;
    try {
      const tokenList = Array.from(activeAuthTokens);
      const { sessions: rawSessions, sources } = await collectAllLocalSessions(
        customWatchers,
        manager,
        tokenList,
        { hookPresence },
      );
      const sessions = rawSessions.map((s) =>
        sanitizeSessionForPublicSync(s, { authTokens: tokenList }),
      );
      const summary = sessions
        .map(
          (s) =>
            `[${s.controlMode === "managed" ? "托管:" : ""}${s.source}] ${s.sessionTitle} (${s.state}, ${s.tokensUsed} tok)`,
        )
        .join(" | ");
      console.log(`[kanshan-bridge] detected ${sessions.length} sessions: ${summary || "none"}`);

      if (dryRun) return;

      latestSyncPayload = { sessions, sources };
      if (once) {
        await flushCloudSync();
      } else {
        void flushCloudSync();
      }
    } catch (err) {
      console.error("[kanshan-bridge] collect error:", err instanceof Error ? err.message : err);
    } finally {
      collectInFlight = false;
      if (collectQueued) {
        collectQueued = false;
        scheduleImmediateSync();
      }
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

  let httpServer: import("node:http").Server | null = null;
  if (!once && !dryRun) {
    // Plan token in memory first; only persist to disk AFTER 127.0.0.1:<port> binds cleanly
    const { token: authToken, shouldPersist } = resolveBridgeTokenCandidate({
      explicitToken: explicitToken || undefined,
      rotate: rotateToken,
    });
    activeAuthTokens.add(authToken);
    try {
      httpServer = await bindLocalActionServer(actionPort, {
        authToken,
        manager,
        hookPresence,
        onTriggerSync: scheduleImmediateSync,
        extraAllowedOrigins,
      });
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      console.error(
        e.code === "EADDRINUSE"
          ? `[kanshan-bridge] 端口 127.0.0.1:${actionPort} 已被另一个 bridge 实例占用，未改动现有配对口令，请先关闭旧实例或改用 --action-port。`
          : `[kanshan-bridge] 无法监听 127.0.0.1:${actionPort}: ${e.message}`,
      );
      process.exit(1);
    }

    if (shouldPersist) {
      persistBridgeToken(authToken);
    }
    writeBridgeRuntimeInfo(actionPort);

    const providers = await manager.refreshProviders(true);
    const providerLine = providers
      .map((p) => `${p.shortLabel}:${p.available ? "就绪" : "未安装"}`)
      .join("  ");
    const hashParams = new URLSearchParams({
      bridgeToken: authToken,
      bridgePort: String(actionPort),
    });
    const pairUrl = `${server}/?room=${encodeURIComponent(room)}#${hashParams.toString()}`;
    console.log("────────────────────────────────────────────────────────");
    console.log(`[kanshan-bridge] 双模控制面已启动 (127.0.0.1:${actionPort})`);
    console.log(`[kanshan-bridge] 本机托管能力: ${providerLine}`);
    console.log(`[kanshan-bridge] 配对口令: ${authToken}`);
    if (explicitToken) {
      console.log("[kanshan-bridge] 已保存网页预设口令，切回已打开页面将在 2 秒内自动连线");
    } else {
      console.log(`[kanshan-bridge] 首次/换浏览器直连: ${pairUrl}`);
    }
    console.log("────────────────────────────────────────────────────────");

    if (autoOpen) {
      const openCmd = resolveBrowserOpenCommand(process.platform, pairUrl);
      if (openCmd) {
        let reportedFailure = false;
        const reportOpenFailure = (reason: string) => {
          if (reportedFailure) return;
          reportedFailure = true;
          console.warn(`[kanshan-bridge] 自动打开浏览器失败（${reason}），请手动打开: ${pairUrl}`);
        };
        const child = spawn(openCmd.cmd, openCmd.args, { detached: true, stdio: "ignore" });
        child.on("error", (err) => {
          reportOpenFailure(err.message);
        });
        child.on("exit", (code, signal) => {
          if (signal) {
            reportOpenFailure(`信号 ${signal}`);
          } else if (typeof code === "number" && code !== 0) {
            reportOpenFailure(`退出码 ${code}`);
          }
        });
        child.unref();
      } else {
        console.warn(`[kanshan-bridge] 未检测到系统浏览器打开命令，请手动打开: ${pairUrl}`);
      }
    }
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (exitCode: number) => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      if (timer) clearInterval(timer);
      if (debounceTimer) clearTimeout(debounceTimer);
      console.log("\n[kanshan-bridge] 正在关闭托管子进程与本机服务...");
      // Stop accepting new HTTP requests BEFORE draining managed runtimes so no start/adopt sneaks in during shutdown (F4)
      httpServer?.close();
      removeBridgeRuntimeInfo();
      await manager.shutdown();
      httpServer?.closeAllConnections?.();
      process.exit(exitCode);
    })();
    return shutdownPromise;
  };

  // Register signal handlers before initial tick; return non-zero POSIX exit codes when --once is interrupted before completing (F7/R2-4)
  process.on("SIGINT", () => {
    const code = once ? 130 : 0;
    shutdown(code).catch(() => process.exit(code));
  });
  process.on("SIGTERM", () => {
    const code = once ? 143 : 0;
    shutdown(code).catch(() => process.exit(code));
  });

  if (once) {
    await tick();
    return;
  }

  timer = setInterval(() => {
    tick().catch(() => {});
  }, intervalMs);
  void tick();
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
