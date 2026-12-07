import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type HookToolId = "claude-code" | "codex" | "pi-durable";

export interface HookToolStatus {
  tool: HookToolId;
  label: string;
  configPath: string;
  detected: boolean;
  installed: boolean;
  events: string[];
}

export interface HookInstallResult {
  tool: HookToolId;
  configPath: string;
  action: "installed" | "updated" | "uninstalled" | "skipped_not_detected" | "unchanged";
  dryRun: boolean;
}

export const KANSHAN_HOOK_MARKER = "kanshan-desk-hook";

const LIFECYCLE_HOOK_EVENTS: Array<{ hookName: string; canonicalEvent: string }> = [
  { hookName: "SessionStart", canonicalEvent: "session_start" },
  { hookName: "UserPromptSubmit", canonicalEvent: "working" },
  { hookName: "PreToolUse", canonicalEvent: "tool_start" },
  { hookName: "PostToolUse", canonicalEvent: "tool_end" },
  { hookName: "Stop", canonicalEvent: "idle" },
  { hookName: "SessionEnd", canonicalEvent: "session_end" },
];

function shellQuote(value: string): string {
  if (/^[a-zA-Z0-9_./:@+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function resolveHookReporterPath(): string {
  return fileURLToPath(new URL("./hook-reporter.mjs", import.meta.url));
}

function buildHookCommand(source: "claude-code" | "codex", canonicalEvent: string, nodeBin: string, reporterPath: string): string {
  // Include KANSHAN_HOOK_MARKER as a harmless flag value so install/uninstall detects only our own entries
  return `${shellQuote(nodeBin)} ${shellQuote(reporterPath)} --tag ${KANSHAN_HOOK_MARKER} --source ${source} --event ${canonicalEvent}`;
}

function isKanshanHookEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const obj = entry as { command?: unknown; hooks?: unknown };
  if (typeof obj.command === "string" && obj.command.includes(KANSHAN_HOOK_MARKER)) {
    return true;
  }
  if (Array.isArray(obj.hooks)) {
    return obj.hooks.some(
      (inner) =>
        inner &&
        typeof inner === "object" &&
        typeof (inner as { command?: unknown }).command === "string" &&
        String((inner as { command: string }).command).includes(KANSHAN_HOOK_MARKER),
    );
  }
  return false;
}

function readJsonObjectOrEmpty(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`配置文件不是合法 JSON 对象：${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

function hasKanshanJsonHooks(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  try {
    const obj = readJsonObjectOrEmpty(filePath);
    const hooks = obj.hooks;
    if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return false;
    return Object.values(hooks as Record<string, unknown>).some(
      (list) => Array.isArray(list) && list.some(isKanshanHookEntry),
    );
  } catch {
    return false;
  }
}

function mergeJsonHooks(
  configPath: string,
  source: "claude-code" | "codex",
  nodeBin: string,
  reporterPath: string,
  dryRun: boolean,
): "installed" | "updated" | "unchanged" {
  const alreadyInstalled = hasKanshanJsonHooks(configPath);
  const root = readJsonObjectOrEmpty(configPath);
  const existingHooks =
    root.hooks && typeof root.hooks === "object" && !Array.isArray(root.hooks)
      ? ({ ...(root.hooks as Record<string, unknown>) } as Record<string, unknown>)
      : {};

  for (const { hookName, canonicalEvent } of LIFECYCLE_HOOK_EVENTS) {
    const prevList = Array.isArray(existingHooks[hookName])
      ? (existingHooks[hookName] as unknown[])
      : [];
    // Preserve every non-KanShan hook (e.g. Jev, session-memory) untouched
    const kept = prevList.filter((item) => !isKanshanHookEntry(item));
    kept.push({
      hooks: [
        {
          type: "command",
          command: buildHookCommand(source, canonicalEvent, nodeBin, reporterPath),
          timeout: 5,
        },
      ],
    });
    existingHooks[hookName] = kept;
  }

  const nextObj = { ...root, hooks: existingHooks };
  const nextJson = `${JSON.stringify(nextObj, null, 2)}\n`;
  const prevJson = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  if (prevJson === nextJson) {
    return "unchanged";
  }
  if (!dryRun) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, nextJson, "utf8");
  }
  return alreadyInstalled ? "updated" : "installed";
}

function removeJsonHooks(configPath: string, dryRun: boolean): "uninstalled" | "unchanged" {
  if (!fs.existsSync(configPath) || !hasKanshanJsonHooks(configPath)) {
    return "unchanged";
  }
  const root = readJsonObjectOrEmpty(configPath);
  const hooks =
    root.hooks && typeof root.hooks === "object" && !Array.isArray(root.hooks)
      ? ({ ...(root.hooks as Record<string, unknown>) } as Record<string, unknown>)
      : {};

  for (const [eventName, list] of Object.entries(hooks)) {
    if (!Array.isArray(list)) continue;
    const kept = list.filter((item) => !isKanshanHookEntry(item));
    if (kept.length > 0) hooks[eventName] = kept;
    else delete hooks[eventName];
  }

  const nextRoot: Record<string, unknown> = { ...root };
  if (Object.keys(hooks).length > 0) {
    nextRoot.hooks = hooks;
  } else {
    delete nextRoot.hooks;
  }
  if (!dryRun) {
    fs.writeFileSync(configPath, `${JSON.stringify(nextRoot, null, 2)}\n`, "utf8");
  }
  return "uninstalled";
}

function buildPiExtensionSource(reporterPath: string): string {
  const reporterUrl = pathToFileURL(reporterPath).href;
  return `// Auto-generated by KanShan Desk (${KANSHAN_HOOK_MARKER}). Safe to remove via \`hooks uninstall\`.
import { reportHookEvent } from ${JSON.stringify(reporterUrl)};

export default function kanshanDeskLifecycleHook(pi) {
  const emit = (event, ctx, extra = {}, opts = {}) => {
    if (process.env.KANSHAN_MANAGED_CHILD === "1") return;
    const sessionId = ctx?.sessionManager?.getSessionId?.() || ctx?.sessionManager?.getSessionFile?.() || \`pi-pid-\${process.pid}\`;
    const transcriptPath = ctx?.sessionManager?.getSessionFile?.();
    const cwd = ctx?.cwd || process.cwd();
    return reportHookEvent(
      {
        source: "pi-durable",
        event,
        sessionId,
        transcriptPath,
        cwd,
        pid: process.pid,
        ...extra,
      },
      { resolvePid: false, ...opts },
    ).catch(() => {});
  };

  pi.on("session_start", (_evt, ctx) => { void emit("session_start", ctx); });
  pi.on("agent_start", (_evt, ctx) => { void emit("working", ctx); });
  pi.on("tool_execution_start", (evt, ctx) => {
    void emit("tool_start", ctx, { toolName: typeof evt?.toolName === "string" ? evt.toolName : undefined });
  });
  pi.on("tool_execution_end", (evt, ctx) => {
    void emit("tool_end", ctx, { toolName: typeof evt?.toolName === "string" ? evt.toolName : undefined });
  });
  pi.on("agent_end", (_evt, ctx) => { void emit("idle", ctx); });
  pi.on("session_shutdown", (_evt, ctx) => emit("session_end", ctx, {}, { timeoutMs: 250 }));
}
`;
}

function resolveToolTargets(homeDir: string, useCustomHome: boolean): Array<{
  tool: HookToolId;
  label: string;
  configPath: string;
  detected: boolean;
}> {
  const claudeDir = path.join(homeDir, ".claude");
  const codexDir = useCustomHome
    ? path.join(homeDir, ".codex")
    : process.env.CODEX_HOME?.trim() || path.join(homeDir, ".codex");
  const piAgentDir = path.join(homeDir, ".pi", "agent");
  return [
    {
      tool: "claude-code",
      label: "Claude Code",
      configPath: path.join(claudeDir, "settings.json"),
      detected: fs.existsSync(claudeDir),
    },
    {
      tool: "codex",
      label: "Codex",
      configPath: path.join(codexDir, "hooks.json"),
      detected: fs.existsSync(codexDir),
    },
    {
      tool: "pi-durable",
      label: "Pi Agent",
      configPath: path.join(piAgentDir, "extensions", `${KANSHAN_HOOK_MARKER}.mjs`),
      detected: fs.existsSync(piAgentDir),
    },
  ];
}

export function getHooksStatus(options?: { homeDir?: string }): HookToolStatus[] {
  const homeDir = options?.homeDir || os.homedir();
  return resolveToolTargets(homeDir, Boolean(options?.homeDir)).map((t) => ({
    tool: t.tool,
    label: t.label,
    configPath: t.configPath,
    detected: t.detected,
    installed:
      t.tool === "pi-durable"
        ? fs.existsSync(t.configPath) && fs.readFileSync(t.configPath, "utf8").includes(KANSHAN_HOOK_MARKER)
        : hasKanshanJsonHooks(t.configPath),
    events: LIFECYCLE_HOOK_EVENTS.map((e) => e.canonicalEvent),
  }));
}

export function installHooks(options?: {
  homeDir?: string;
  tools?: HookToolId[];
  dryRun?: boolean;
  nodeBin?: string;
  reporterPath?: string;
}): HookInstallResult[] {
  const homeDir = options?.homeDir || os.homedir();
  const dryRun = Boolean(options?.dryRun);
  const nodeBin = options?.nodeBin || process.execPath;
  const reporterPath = options?.reporterPath || resolveHookReporterPath();
  const filter = options?.tools && options.tools.length > 0 ? new Set(options.tools) : null;

  const results: HookInstallResult[] = [];
  for (const target of resolveToolTargets(homeDir, Boolean(options?.homeDir))) {
    if (filter && !filter.has(target.tool)) continue;
    if (!target.detected && !filter) {
      results.push({
        tool: target.tool,
        configPath: target.configPath,
        action: "skipped_not_detected",
        dryRun,
      });
      continue;
    }

    if (target.tool === "pi-durable") {
      const nextSrc = buildPiExtensionSource(reporterPath);
      const prevSrc = fs.existsSync(target.configPath) ? fs.readFileSync(target.configPath, "utf8") : "";
      if (prevSrc === nextSrc) {
        results.push({ tool: target.tool, configPath: target.configPath, action: "unchanged", dryRun });
      } else {
        const existed = fs.existsSync(target.configPath);
        if (!dryRun) {
          fs.mkdirSync(path.dirname(target.configPath), { recursive: true });
          fs.writeFileSync(target.configPath, nextSrc, "utf8");
        }
        results.push({
          tool: target.tool,
          configPath: target.configPath,
          action: existed ? "updated" : "installed",
          dryRun,
        });
      }
      continue;
    }

    const action = mergeJsonHooks(target.configPath, target.tool, nodeBin, reporterPath, dryRun);
    results.push({ tool: target.tool, configPath: target.configPath, action, dryRun });
  }
  return results;
}

export function uninstallHooks(options?: {
  homeDir?: string;
  tools?: HookToolId[];
  dryRun?: boolean;
}): HookInstallResult[] {
  const homeDir = options?.homeDir || os.homedir();
  const dryRun = Boolean(options?.dryRun);
  const filter = options?.tools && options.tools.length > 0 ? new Set(options.tools) : null;

  const results: HookInstallResult[] = [];
  for (const target of resolveToolTargets(homeDir, Boolean(options?.homeDir))) {
    if (filter && !filter.has(target.tool)) continue;
    if (target.tool === "pi-durable") {
      if (
        fs.existsSync(target.configPath) &&
        fs.readFileSync(target.configPath, "utf8").includes(KANSHAN_HOOK_MARKER)
      ) {
        if (!dryRun) fs.unlinkSync(target.configPath);
        results.push({ tool: target.tool, configPath: target.configPath, action: "uninstalled", dryRun });
      } else {
        results.push({ tool: target.tool, configPath: target.configPath, action: "unchanged", dryRun });
      }
      continue;
    }

    const action = removeJsonHooks(target.configPath, dryRun);
    results.push({ tool: target.tool, configPath: target.configPath, action, dryRun });
  }
  return results;
}
