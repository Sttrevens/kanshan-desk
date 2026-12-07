#!/usr/bin/env node
/**
 * Zero-dependency, fast (~25ms) lifecycle hook reporter for KanShan Desk.
 * Invoked by Claude Code / Codex hooks, Pi extensions, or any custom CLI agent.
 *
 * Security & reliability invariants:
 * - Never sends raw prompts, tool arguments, or file contents — metadata only.
 * - Immediately no-ops inside bridge-managed children (`KANSHAN_MANAGED_CHILD=1`).
 * - Always fails open (exit 0, silent stdout/stderr) if bridge is offline so user CLIs are never blocked.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_STATE_DIR = path.join(os.homedir(), ".kanshan-desk");
const SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh", "csh", "tcsh", "cmd.exe", "powershell.exe", "pwsh"]);

function readRuntimeInfo(runtimeFile) {
  const file =
    runtimeFile ||
    process.env.KANSHAN_BRIDGE_RUNTIME_FILE?.trim() ||
    path.join(DEFAULT_STATE_DIR, "bridge-runtime.json");
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const port = Number(parsed?.port);
    const pid = Number(parsed?.pid);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
    if (Number.isInteger(pid) && pid > 1) {
      try {
        process.kill(pid, 0);
      } catch (err) {
        if (err?.code !== "EPERM") return null;
      }
    }
    return { port, pid: Number.isInteger(pid) ? pid : undefined };
  } catch {
    return null;
  }
}

function readToken(tokenFile) {
  const envTok = process.env.KANSHAN_BRIDGE_TOKEN?.trim();
  if (envTok && envTok.length >= 16) return envTok;
  const file =
    tokenFile ||
    process.env.KANSHAN_BRIDGE_TOKEN_FILE?.trim() ||
    path.join(DEFAULT_STATE_DIR, "bridge-token");
  if (!fs.existsSync(file)) return "";
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

/**
 * Resolves the owning agent PID when invoked as a hook command.
 * Walks past a single intermediate shell wrapper (`sh -c ...`) so the bridge tracks the real
 * agent process rather than a short-lived shell that exits immediately after the hook finishes.
 */
export function resolveCallerAgentPid(ppid = process.ppid) {
  if (!Number.isInteger(ppid) || ppid <= 1 || process.platform === "win32") return undefined;
  try {
    const out = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(ppid)], {
      encoding: "utf8",
      timeout: 250,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const match = out.match(/^(\d+)\s+(.+)$/);
    if (!match) return ppid;
    const grandPpid = Number(match[1]);
    const commBase = path.basename(match[2].trim()).replace(/^-/, "").toLowerCase();
    if (SHELL_NAMES.has(commBase) && Number.isInteger(grandPpid) && grandPpid > 1) {
      return grandPpid;
    }
    return ppid;
  } catch {
    return undefined;
  }
}

/**
 * Extracts strictly non-sensitive metadata from arbitrary hook JSON payloads.
 * Deliberately discards `prompt`, `message`, `tool_input`, `tool_response`, and `content`.
 */
export function extractSafeHookMetadata(stdinObj, overrides = {}) {
  const srcObj = stdinObj && typeof stdinObj === "object" && !Array.isArray(stdinObj) ? stdinObj : {};
  const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

  const source = str(overrides.source) || str(srcObj.source) || str(srcObj.provider) || str(srcObj.agent);
  const event =
    str(overrides.event) ||
    str(srcObj.event) ||
    str(srcObj.hook_event_name) ||
    str(srcObj.hookEventName);
  const sessionId =
    str(overrides.sessionId) ||
    str(srcObj.session_id) ||
    str(srcObj.sessionId) ||
    str(srcObj.thread_id) ||
    str(srcObj.threadId) ||
    str(srcObj.conversation_id);
  const transcriptPath =
    str(overrides.transcriptPath) ||
    str(srcObj.transcript_path) ||
    str(srcObj.transcriptPath) ||
    str(srcObj.session_file) ||
    str(srcObj.sessionFile);
  const cwd =
    str(overrides.cwd) || str(srcObj.cwd) || str(srcObj.working_directory) || process.cwd();
  const model = str(overrides.model) || str(srcObj.model) || str(srcObj.model_id) || str(srcObj.modelId);
  const toolName = str(overrides.toolName) || str(srcObj.tool_name) || str(srcObj.toolName);

  const explicitPid = Number(overrides.pid ?? srcObj.pid);
  const pid =
    Number.isInteger(explicitPid) && explicitPid > 1
      ? explicitPid
      : overrides.resolvePid === false
        ? undefined
        : resolveCallerAgentPid();

  return {
    source,
    event,
    sessionId: sessionId || transcriptPath,
    transcriptPath,
    cwd,
    model,
    toolName,
    pid,
  };
}

export async function reportHookEvent(payload, options = {}) {
  if (process.env.KANSHAN_MANAGED_CHILD === "1" && !options.ignoreManagedGuard) {
    return { ok: false, skipped: "managed_child" };
  }
  const token = options.token || readToken(options.tokenFile);
  if (!token) {
    return { ok: false, skipped: "no_token" };
  }
  const explicitPort = Number(options.port || process.env.KANSHAN_ACTION_PORT);
  const runtime = Number.isInteger(explicitPort) && explicitPort >= 1024
    ? { port: explicitPort }
    : readRuntimeInfo(options.runtimeFile);
  if (!runtime) {
    return { ok: false, skipped: "bridge_offline" };
  }

  const safePayload = extractSafeHookMetadata(payload, {
    ...payload,
    resolvePid: options.resolvePid,
  });
  if (!safePayload.source || !safePayload.event || !safePayload.sessionId) {
    return { ok: false, skipped: "incomplete_metadata" };
  }

  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 300;
  try {
    const resp = await fetch(`http://127.0.0.1:${runtime.port}/hooks/event`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Bridge-Token": token,
      },
      body: JSON.stringify(safePayload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { ok: resp.ok, status: resp.status };
  } catch {
    return { ok: false, skipped: "network_error" };
  }
}

function readBoundedStdin(maxBytes = 64 * 1024, timeoutMs = 120) {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    let chunks = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners("data");
      process.stdin.removeAllListeners("end");
      process.stdin.removeAllListeners("error");
      process.stdin.pause();
      resolve(chunks);
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      if (chunks.length < maxBytes) {
        chunks += chunk.slice(0, maxBytes - chunks.length);
      }
      if (chunks.length >= maxBytes) finish();
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
    process.stdin.resume();
  });
}

function parseCliFlags(argv) {
  const out = {};
  const get = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : undefined;
  };
  out.source = get("--source");
  out.event = get("--event");
  out.sessionId = get("--session-id");
  out.cwd = get("--cwd");
  out.model = get("--model");
  out.toolName = get("--tool");
  out.transcriptPath = get("--transcript");
  const pidArg = get("--pid");
  if (pidArg) out.pid = Number(pidArg);
  const portArg = get("--port");
  if (portArg) out.port = Number(portArg);
  return out;
}

export async function runHookReporterCli(argv = process.argv.slice(2)) {
  if (process.env.KANSHAN_MANAGED_CHILD === "1") return;
  const flags = parseCliFlags(argv);
  const rawStdin = await readBoundedStdin();
  let stdinJson = null;
  if (rawStdin.trim().startsWith("{")) {
    try {
      stdinJson = JSON.parse(rawStdin);
    } catch {
      stdinJson = null;
    }
  }
  const merged = extractSafeHookMetadata(stdinJson, flags);
  await reportHookEvent(merged, { port: flags.port, resolvePid: false });
}

const isDirect =
  typeof process !== "undefined" &&
  process.argv[1] &&
  process.argv[1].endsWith("hook-reporter.mjs");

if (isDirect) {
  runHookReporterCli()
    .catch(() => {})
    .finally(() => {
      process.exit(0);
    });
}
