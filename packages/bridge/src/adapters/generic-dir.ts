import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isOpaqueId,
  redactText,
  sanitizeProjectName,
  type KanshanSession,
} from "../../../shared/src/index.ts";
import { registerLocalTarget } from "../local-actions.ts";
import {
  filterLiveSessions,
  type ProcessMatchSpec,
  type ProcessSnapshot,
  type RuntimeLivenessPolicy,
} from "../runtime-liveness.ts";

export interface DirectoryWatchRule {
  name: string;
  dir: string;
  /** Optional deep-link template such as "cursor://file/{cwd}" or "mytool://session/{id}" */
  sessionUrlTemplate?: string;
  /** Optional process/app name to verify runtime liveness before surfacing sessions */
  processMatch?: string;
  liveness?: RuntimeLivenessPolicy;
}

const EXTRA_AGENT_PRESETS: DirectoryWatchRule[] = [
  {
    name: "Cursor",
    dir: path.join(os.homedir(), ".cursor", "projects"),
    liveness: { kind: "desktop_app", match: { appBundles: ["Cursor"] } },
  },
  {
    name: "OpenCode",
    dir: path.join(os.homedir(), ".local", "share", "opencode", "storage"),
    liveness: { kind: "cli", match: { cliBins: ["opencode"] } },
  },
  {
    name: "Windsurf",
    dir: path.join(os.homedir(), ".codeium", "windsurf"),
    liveness: { kind: "desktop_app", match: { appBundles: ["Windsurf"] } },
  },
  {
    name: "Gemini CLI",
    dir: path.join(os.homedir(), ".gemini", "tmp"),
    liveness: { kind: "cli", match: { cliBins: ["gemini"], scriptMarkers: ["gemini-cli"] } },
  },
];

const IGNORED_FILE_RE = /(auth|token|secret|credential|key|cookie|password|env)/i;
const SESSION_EXT_RE = /\.(jsonl|json|log|txt|md)$/i;

export function loadCustomWatchRules(argv: string[], homeDir = os.homedir()): DirectoryWatchRule[] {
  const rules: DirectoryWatchRule[] = [];

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--watch" && argv[i + 1]) {
      const raw = argv[i + 1];
      const eq = raw.indexOf("=");
      if (eq > 0) {
        const name = redactText(raw.slice(0, eq).trim(), 24);
        const rawDir = raw.slice(eq + 1).trim().replace(/^~(?=\/|$)/, homeDir);
        if (name && rawDir) rules.push({ name, dir: path.resolve(rawDir) });
      }
    }
  }

  const configPath = path.join(homeDir, ".kanshan-bridge.json");
  if (fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
        watchers?: Array<{
          name?: string;
          dir?: string;
          sessionUrlTemplate?: string;
          processMatch?: string;
        }>;
      };
      for (const w of parsed.watchers ?? []) {
        if (typeof w.name === "string" && typeof w.dir === "string" && w.name.trim() && w.dir.trim()) {
          rules.push({
            name: redactText(w.name.trim(), 24),
            dir: path.resolve(w.dir.trim().replace(/^~(?=\/|$)/, homeDir)),
            sessionUrlTemplate:
              typeof w.sessionUrlTemplate === "string" && w.sessionUrlTemplate.trim()
                ? w.sessionUrlTemplate.trim()
                : undefined,
            processMatch:
              typeof w.processMatch === "string" && w.processMatch.trim()
                ? w.processMatch.trim()
                : undefined,
          });
        }
      }
    } catch {
      // Ignore malformed optional user config
    }
  }

  return rules;
}

function findLatestSessionFile(rootDir: string, maxDepth = 2): { filePath: string; mtimeMs: number; size: number } | null {
  let latest: { filePath: string; mtimeMs: number; size: number } | null = null;

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries.slice(0, 60)) {
      if (ent.name.startsWith(".") && depth > 0) continue;
      if (IGNORED_FILE_RE.test(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && SESSION_EXT_RE.test(ent.name)) {
        try {
          const st = fs.statSync(full);
          if (!latest || st.mtimeMs > latest.mtimeMs) {
            latest = { filePath: full, mtimeMs: st.mtimeMs, size: st.size };
          }
        } catch {
          // Skip unreadable file
        }
      }
    }
  };

  walk(rootDir, 0);
  return latest;
}

export function collectGenericDirectorySessions(
  nowMs: number,
  extraRules: DirectoryWatchRule[] = [],
  includeBuiltinExtras = true,
  activeWindowMs = 10 * 60_000,
  snapshot: ProcessSnapshot | null = null,
): KanshanSession[] {
  const rules = [...extraRules, ...(includeBuiltinExtras ? EXTRA_AGENT_PRESETS : [])];
  const sessions: KanshanSession[] = [];
  const seenDirs = new Set<string>();

  for (const rule of rules) {
    const resolved = path.resolve(rule.dir);
    if (seenDirs.has(resolved) || !fs.existsSync(resolved)) continue;
    seenDirs.add(resolved);

    const policy: RuntimeLivenessPolicy =
      rule.liveness ??
      (rule.processMatch
        ? {
            kind: "cli",
            match: { customMatch: rule.processMatch } satisfies ProcessMatchSpec,
            activeWindowMs: 30 * 60_000,
          }
        : { kind: "log_only", activeWindowMs });

    if (snapshot && policy.kind !== "log_only" && !snapshot.isRuntimeAlive(policy.match)) {
      continue;
    }

    const latest = findLatestSessionFile(resolved, 2);
    if (!latest) continue;
    const ageMs = nowMs - latest.mtimeMs;
    if (policy.kind === "log_only" && ageMs > activeWindowMs) continue;

    const parentName = sanitizeProjectName(path.dirname(latest.filePath));
    const baseRaw = path.basename(latest.filePath, path.extname(latest.filePath));
    const safeTitle = isOpaqueId(baseRaw)
      ? `${rule.name} 会话`
      : redactText(`${rule.name} ${baseRaw}`, 32);
    const state: KanshanSession["state"] = ageMs < 90_000 ? "working" : ageMs < 10 * 60_000 ? "thinking" : "idle";
    const sessionId = `custom-${rule.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${baseRaw.slice(0, 12)}`;
    const targetDir = path.dirname(latest.filePath);
    const sessionUrl = rule.sessionUrlTemplate
      ? rule.sessionUrlTemplate
          .replace(/\{id\}/g, encodeURIComponent(baseRaw))
          .replace(/\{cwd\}/g, encodeURI(targetDir))
      : rule.name === "Cursor"
        ? `cursor://file${targetDir}`
        : undefined;
    const localHints = registerLocalTarget({
      sessionId,
      source: "mcp-custom",
      cwd: targetDir,
      sessionUrl,
      sessionUrlLabel: rule.name,
      appName: rule.name === "Cursor" ? "Cursor" : undefined,
      appLabel: rule.name,
    });

    const candidate: KanshanSession = {
      sessionId,
      source: "mcp-custom",
      sessionTitle: safeTitle,
      projectName: parentName,
      state,
      summary: ageMs < 90_000 ? `${rule.name} 正在写入活动日志` : `${rule.name} 最近有活动记录`,
      tokensUsed: Math.max(800, Math.round(latest.size / 18)),
      completedTasks: ageMs >= 90_000 ? 1 : 0,
      rescuedErrors: 0,
      deskIndex: 0,
      startedAt: latest.mtimeMs - 120_000,
      updatedAt: latest.mtimeMs,
      recentSteps: [
        {
          id: "gen-1",
          timestamp: latest.mtimeMs,
          kind: "info",
          label: rule.name,
          detail: `最近更新了 ${redactText(path.basename(latest.filePath), 60)}`,
        },
      ],
      localHints,
    };
    const kept = filterLiveSessions([candidate], policy, snapshot, nowMs);
    sessions.push(...kept);
  }

  return sessions;
}
