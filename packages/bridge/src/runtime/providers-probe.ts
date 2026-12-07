import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ManagedPermissionMode, ManagedProviderId } from "../../../shared/src/index.ts";
import type { ProviderDescriptor } from "./types.ts";

const EXTRA_BIN_DIRS = [
  path.join(os.homedir(), ".local", "bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  path.join(os.homedir(), ".npm-global", "bin"),
];

export interface CommandProbeResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export function resolveExecutable(
  bin: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const pathEnv = process.env.PATH || "";
  const dirs = [
    ...pathEnv.split(path.delimiter).filter(Boolean),
    ...EXTRA_BIN_DIRS,
  ];
  const seen = new Set<string>();
  // On Windows, never select an extensionless POSIX npm shim; prefer native .exe ahead of .cmd/.bat/.com (F9)
  const hasWinExt = /\.(?:exe|cmd|bat|com)$/i.test(bin);
  const exts = platform === "win32" ? (hasWinExt ? [""] : [".exe", ".cmd", ".bat", ".com"]) : [""];

  for (const dir of dirs) {
    // Canonicalize relative PATH entries (e.g. `.` or `./bin`) to absolute paths so workspace-cwd launches find the exact probed binary (F9)
    const absDir = path.resolve(dir);
    if (seen.has(absDir)) continue;
    seen.add(absDir);
    for (const ext of exts) {
      const full = path.join(absDir, `${bin}${ext}`);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) {
          if (platform !== "win32") {
            fs.accessSync(full, fs.constants.X_OK);
          }
          return full;
        }
      } catch {
        // continue
      }
    }
  }
  return undefined;
}

function quoteWinCmdArg(arg: string, forceQuote = false): string {
  if (!forceQuote && arg.length > 0 && !/[\s"&|<>^()%]/.test(arg)) {
    return arg;
  }
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

/**
 * Canonicalizes relative entries in `PATH` (e.g. `.` or `./bin`) against the bridge's current working directory
 * so workspace-cwd child spawns resolve `#!/usr/bin/env ...` interpreters identically to probing (F9).
 */
export function buildCanonicalSpawnEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  const pathKey = Object.keys(next).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const rawPath = next[pathKey];
  if (typeof rawPath === "string" && rawPath.length > 0) {
    next[pathKey] = rawPath
      .split(path.delimiter)
      .map((entry) => (entry ? path.resolve(cwd, entry) : entry))
      .join(path.delimiter);
  }
  // Mark bridge-owned probes and managed agent subprocesses so installed user lifecycle hooks never echo back duplicate desks
  next.KANSHAN_MANAGED_CHILD = "1";
  return next;
}

/**
 * Resolves a safe spawn command tuple across platforms.
 * On Windows (Node 24+), `.cmd`/`.bat` npm shims must run through `cmd.exe /d /s /c` with
 * `windowsVerbatimArguments: true` and outer quotes so paths containing spaces are preserved (F9).
 */
export function resolveSpawnTarget(
  binaryPath: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(binaryPath)) {
    const quotedBin = quoteWinCmdArg(binaryPath, true);
    const quotedArgs = args.map((a) => quoteWinCmdArg(a, false));
    const cmdLine = `"${[quotedBin, ...quotedArgs].join(" ")}"`;
    return {
      command: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", cmdLine],
      windowsVerbatimArguments: true,
    };
  }
  return { command: binaryPath, args };
}

/**
 * Exact CLI flag token matcher against `--help` output.
 * Prevents hyphenated longer options (e.g. `--sandbox-profile`) from falsely matching bare `--sandbox` (F8).
 */
export function hasCliFlag(helpText: string, flag: string): boolean {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[\\s,(\\[/])${escaped}(?=[\\s=,\\])|<>:;]|$)`).test(helpText);
}

/**
 * Cleanly terminates a child process and its descendants across POSIX and Windows.
 * Closes stdin first (preventing orphaned stdio processes from holding inherited pipes),
 * uses process-group signaling on POSIX and `taskkill /PID <pid> /T /F` on Windows (F6/R2-2).
 */
export async function terminateProcessTreeAsync(
  child: ChildProcess | null | undefined,
  options?: {
    graceMs?: number;
    forceGraceMs?: number;
    destroyStdio?: boolean;
    platform?: NodeJS.Platform;
    taskkillRunner?: (pid: number) => Promise<boolean>;
  },
): Promise<boolean> {
  if (!child) return true;
  const platform = options?.platform ?? process.platform;
  const graceMs = options?.graceMs ?? 1000;
  const forceGraceMs = options?.forceGraceMs ?? 1000;
  const destroyStdio = options?.destroyStdio ?? false;

  try {
    child.stdin?.end();
  } catch {
    // ignore
  }
  if (destroyStdio) {
    try {
      child.stdin?.destroy();
    } catch {
      // ignore
    }
    try {
      child.stdout?.destroy();
    } catch {
      // ignore
    }
    try {
      child.stderr?.destroy();
    } catch {
      // ignore
    }
  }

  if (platform === "win32") {
    const pid = child.pid;
    const runTaskkill =
      options?.taskkillRunner ??
      ((targetPid: number) =>
        new Promise<boolean>((resolve) => {
          const tk = spawn("taskkill", ["/PID", String(targetPid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
          const t = setTimeout(() => {
            try {
              tk.kill();
            } catch {
              // ignore
            }
            resolve(false);
          }, Math.max(forceGraceMs, 1500));
          t.unref?.();
          tk.on("error", () => {
            clearTimeout(t);
            resolve(false);
          });
          tk.on("exit", (code) => {
            clearTimeout(t);
            // Exit 0 = tree killed; Exit 128 = process/tree not found (already exited) (F6)
            resolve(code === 0 || code === 128);
          });
        }));

    const waitForLeaderExit = (timeoutMs: number) =>
      new Promise<boolean>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve(true);
          return;
        }
        const onExit = () => {
          clearTimeout(timer);
          resolve(true);
        };
        const timer = setTimeout(() => {
          child.off("exit", onExit);
          resolve(child.exitCode !== null || child.signalCode !== null);
        }, timeoutMs);
        timer.unref?.();
        child.once("exit", onExit);
      });

    if (graceMs > 0 && child.exitCode === null && child.signalCode === null) {
      await waitForLeaderExit(Math.min(graceMs, 250));
    }
    // Always invoke taskkill /T /F for the tree AND propagate failure rather than masking it behind wrapper exit status (F6)
    let treeKilled = true;
    if (pid) {
      treeKilled = await runTaskkill(pid);
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
    }
    const leaderExited = await waitForLeaderExit(forceGraceMs);
    return treeKilled && leaderExited;
  }

  const pgid = child.pid && child.pid !== process.pid ? child.pid : undefined;
  const isGroupAlive = (): boolean => {
    if (!pgid) return false;
    try {
      process.kill(-pgid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === "EPERM";
    }
  };
  const isTreeAlive = (): boolean =>
    (child.exitCode === null && child.signalCode === null) || isGroupAlive();

  if (!isTreeAlive()) {
    return true;
  }

  const signalPosix = (sig: NodeJS.Signals) => {
    if (pgid) {
      try {
        process.kill(-pgid, sig);
      } catch {
        // ignore if group already gone or child was not detached
      }
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill(sig);
      } catch {
        // ignore
      }
    }
  };

  // Wait until BOTH leader exit AND POSIX process-group drain (kill(-pgid, 0) -> ESRCH) so surviving descendants get SIGKILL (F6)
  const waitForTreeExit = (timeoutMs: number) =>
    new Promise<boolean>((resolve) => {
      if (!isTreeAlive()) {
        resolve(true);
        return;
      }
      if (timeoutMs <= 0) {
        resolve(false);
        return;
      }
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(poll);
        child.off("exit", check);
        resolve(ok);
      };
      const check = () => {
        if (!isTreeAlive()) finish(true);
      };
      const timer = setTimeout(() => finish(!isTreeAlive()), timeoutMs);
      timer.unref?.();
      const poll = setInterval(check, 25);
      poll.unref?.();
      child.once("exit", check);
    });

  signalPosix("SIGTERM");
  const exited = await waitForTreeExit(graceMs);
  if (!exited && isTreeAlive()) {
    signalPosix("SIGKILL");
    return waitForTreeExit(forceGraceMs);
  }
  return !isTreeAlive();
}

export function runCommandProbeAsync(
  binaryPath: string,
  args: string[],
  timeoutMs = 2500,
): Promise<CommandProbeResult> {
  const target = resolveSpawnTarget(binaryPath, args);
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    const MAX_BYTES = 512 * 1024;
    const stdoutDec = new StringDecoder("utf8");
    const stderrDec = new StringDecoder("utf8");
    const child = spawn(target.command, target.args, {
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsVerbatimArguments: target.windowsVerbatimArguments,
      windowsHide: true,
      env: buildCanonicalSpawnEnv(),
    });

    const finish = (ok: boolean, killTree = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdout += stdoutDec.end();
      stderr += stderrDec.end();
      const done = () => resolve({ ok, stdout, stderr });
      if (killTree) {
        void terminateProcessTreeAsync(child, {
          graceMs: process.platform === "win32" ? 0 : 150,
          forceGraceMs: 500,
          destroyStdio: true,
        }).finally(done);
      } else {
        done();
      }
    };

    const timer = setTimeout(() => finish(false, true), timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_BYTES) {
        stdout += stdoutDec.write(chunk);
        if (stdout.length > MAX_BYTES) stdout = stdout.slice(0, MAX_BYTES);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_BYTES) {
        stderr += stderrDec.write(chunk);
        if (stderr.length > MAX_BYTES) stderr = stderr.slice(0, MAX_BYTES);
      }
    });
    child.on("error", () => finish(false, false));
    child.on("close", (code) => finish(code === 0, false));
  });
}

/**
 * Lightweight ephemeral Pi RPC state probe (`--mode rpc --no-session` + `get_state`).
 * Verifies the Pi runtime boots cleanly and has a configured default model/provider without writing session files.
 */
export function probePiRpcStateAsync(
  binaryPath: string,
  timeoutMs = 3500,
): Promise<{ ok: boolean; modelProvider?: string; error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: { ok: boolean; modelProvider?: string; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void terminateProcessTreeAsync(child, {
        graceMs: process.platform === "win32" ? 0 : 150,
        forceGraceMs: 500,
        destroyStdio: true,
      }).finally(() => resolve(res));
    };

    const target = resolveSpawnTarget(binaryPath, ["--mode", "rpc", "--no-session"]);
    const child = spawn(target.command, target.args, {
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsVerbatimArguments: target.windowsVerbatimArguments,
      windowsHide: true,
      env: buildCanonicalSpawnEnv(),
    });
    const timer = setTimeout(() => finish({ ok: false, error: "Pi RPC 自检超时" }), timeoutMs);
    const dec = new StringDecoder("utf8");
    let buf = "";

    child.stdin?.on("error", () => {});
    // Never propagate raw stderr, spawn errors, or RPC payloads into reasonUnavailable (R2-1)
    child.on("error", () => finish({ ok: false, error: "Pi RPC 启动失败，请检查本机安装" }));
    child.stderr?.resume();
    child.stdout?.on("data", (chunk: Buffer) => {
      buf += dec.write(chunk);
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const raw of lines) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed) as {
            type?: string;
            id?: string;
            success?: boolean;
            data?: { model?: { provider?: string; id?: string } | null };
          };
          if (msg.type === "response" && msg.id === "probe-state") {
            if (!msg.success) {
              finish({ ok: false, error: "Pi RPC 状态自检未通过，请检查模型与凭据配置" });
            } else {
              const prov = msg.data?.model?.provider ? String(msg.data.model.provider) : undefined;
              const hasModel = Boolean(msg.data?.model?.id || prov);
              finish({
                ok: hasModel,
                modelProvider: prov,
                error: hasModel ? undefined : "Pi 尚未配置可用模型或凭据",
              });
            }
            return;
          }
        } catch {
          // ignore non-JSON lines
        }
      }
    });
    child.on("exit", () => {
      finish({
        ok: false,
        error: "Pi RPC 自检提前退出，请检查模型与凭据配置",
      });
    });

    try {
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(`${JSON.stringify({ id: "probe-state", type: "get_state" })}\n`);
      }
    } catch {
      finish({ ok: false, error: "无法写入 Pi RPC 自检通道" });
    }
  });
}

/**
 * Verifies Codex `app-server` readiness via a real ephemeral JSON-RPC `initialize` handshake
 * and probes `thread/fork` support without side effects (F7). Never exposes raw stderr or paths (R2-1).
 */
export function probeCodexAppServerAsync(
  binaryPath: string,
  timeoutMs = 3500,
): Promise<{ ok: boolean; supportsFork?: boolean; error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let initOk = false;
    const finish = (res: { ok: boolean; supportsFork?: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void terminateProcessTreeAsync(child, {
        graceMs: process.platform === "win32" ? 0 : 150,
        forceGraceMs: 500,
        destroyStdio: true,
      }).finally(() => resolve(res));
    };

    const target = resolveSpawnTarget(binaryPath, ["app-server"]);
    const child = spawn(target.command, target.args, {
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsVerbatimArguments: target.windowsVerbatimArguments,
      windowsHide: true,
      env: buildCanonicalSpawnEnv(),
    });
    // Share the full probe timeout across initialize + thread/fork so slower runtimes are never prematurely marked non-forkable (R2-8)
    const timer = setTimeout(
      () =>
        finish(
          initOk
            ? { ok: true, supportsFork: false }
            : { ok: false, error: "Codex app-server 初始化握手超时" },
        ),
      timeoutMs,
    );
    const dec = new StringDecoder("utf8");
    let buf = "";

    child.stdin?.on("error", () => {});
    child.stderr?.resume();
    child.on("error", () => finish({ ok: false, error: "Codex app-server 启动失败" }));
    child.stdout?.on("data", (chunk: Buffer) => {
      buf += dec.write(chunk);
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const raw of lines) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed) as {
            id?: number | string;
            result?: unknown;
            error?: { code?: unknown; message?: unknown };
          };
          if (msg.id === 1) {
            if (msg.error || !msg.result) {
              finish({ ok: false, error: "Codex app-server 初始化握手失败，请检查本机配置" });
              return;
            }
            initOk = true;
            // Probe `thread/fork` capability with empty params: require POSITIVE evidence of parameter validation
            // (invalid-params -32602 or missing-field `threadId` on -32600) rather than assuming unknown/policy errors mean supported (F7).
            try {
              if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
                child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
                child.stdin.write(`${JSON.stringify({ id: 2, method: "thread/fork", params: {} })}\n`);
              } else {
                finish({ ok: true, supportsFork: false });
              }
            } catch {
              finish({ ok: true, supportsFork: false });
            }
            return;
          }
          if (msg.id === 2 && initOk) {
            if (msg.error) {
              const code = Number(msg.error.code);
              const errMsg = String(msg.error.message || "");
              const isParamValidationProof =
                code === -32602 ||
                (code === -32600 &&
                  /missing field\s+[`'" ]?threadId|missing required.*threadId|invalid params/i.test(errMsg));
              finish({ ok: true, supportsFork: isParamValidationProof });
            } else {
              finish({ ok: true, supportsFork: true });
            }
            return;
          }
        } catch {
          // ignore non-JSON lines
        }
      }
    });
    child.on("exit", () => {
      finish(
        initOk
          ? { ok: true, supportsFork: false }
          : { ok: false, error: "Codex app-server 初始化前已退出" },
      );
    });

    try {
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(
          `${JSON.stringify({
            id: 1,
            method: "initialize",
            params: { clientInfo: { name: "kanshan-desk-probe", version: "1.1.0" }, capabilities: {} },
          })}\n`,
        );
      }
    } catch {
      finish({ ok: false, error: "无法写入 Codex app-server 自检通道" });
    }
  });
}

interface ProviderSpec {
  id: ManagedProviderId;
  label: string;
  shortLabel: string;
  binary: string;
  defaultSupportsApprovals: boolean;
  defaultModes: ManagedPermissionMode[];
  defaultSupportsResume: boolean;
  supportsDiff: boolean;
}

const PROVIDER_SPECS: ProviderSpec[] = [
  {
    id: "codex",
    label: "Codex",
    shortLabel: "Codex",
    binary: "codex",
    defaultSupportsApprovals: true,
    defaultModes: ["ask", "workspace-write", "read-only"],
    defaultSupportsResume: true,
    supportsDiff: true,
  },
  {
    id: "pi-durable",
    label: "Pi Agent",
    shortLabel: "Pi",
    binary: "pi",
    defaultSupportsApprovals: false,
    defaultModes: ["host-write"],
    defaultSupportsResume: true,
    supportsDiff: true,
  },
  {
    id: "claude-code",
    label: "Claude Code",
    shortLabel: "CC",
    binary: "claude",
    defaultSupportsApprovals: true,
    defaultModes: ["ask", "host-write"],
    defaultSupportsResume: true,
    supportsDiff: true,
  },
  {
    id: "antigravity",
    label: "Antigravity CLI",
    shortLabel: "AGY",
    binary: "agy",
    defaultSupportsApprovals: false,
    // Antigravity `--mode plan` does not override existing tool allow rules, so never advertise hard read-only (F2)
    defaultModes: ["workspace-write"],
    defaultSupportsResume: true,
    supportsDiff: true,
  },
];

export interface ProviderProbeDeps {
  resolveBin?: (bin: string) => string | undefined;
  runCmd?: (binaryPath: string, args: string[], timeoutMs?: number) => Promise<CommandProbeResult>;
  probePiRpc?: (binaryPath: string) => Promise<{ ok: boolean; modelProvider?: string; error?: string }>;
  probeCodexRpc?: (binaryPath: string) => Promise<{ ok: boolean; supportsFork?: boolean; error?: string }>;
}

async function inspectProviderRuntime(
  spec: ProviderSpec,
  binaryPath: string,
  runCmd: (binaryPath: string, args: string[], timeoutMs?: number) => Promise<CommandProbeResult>,
  probePiRpc: (binaryPath: string) => Promise<{ ok: boolean; modelProvider?: string; error?: string }>,
  probeCodexRpc: (binaryPath: string) => Promise<{ ok: boolean; supportsFork?: boolean; error?: string }>,
): Promise<ProviderDescriptor> {
  let binaryRealPath: string | undefined;
  try {
    binaryRealPath = fs.realpathSync(binaryPath);
  } catch {
    binaryRealPath = undefined;
  }
  const base = {
    id: spec.id,
    label: spec.label,
    shortLabel: spec.shortLabel,
    binary: spec.binary,
    binaryPath,
    binaryRealPath,
    supportsDiff: spec.supportsDiff,
  };

  if (spec.id === "codex") {
    const [appHelp, loginStatus, rpcInit] = await Promise.all([
      runCmd(binaryPath, ["app-server", "--help"], 2500),
      runCmd(binaryPath, ["login", "status"], 2500),
      probeCodexRpc(binaryPath),
    ]);
    const hasAppServer = appHelp.ok && rpcInit.ok;
    const loginOut = `${loginStatus.stdout}\n${loginStatus.stderr}`.toLowerCase();
    const loggedIn = loginStatus.ok && !/not logged in|unauthenticated/.test(loginOut);
    if (!hasAppServer) {
      return {
        ...base,
        available: false,
        supportsApprovals: false,
        supportedPermissionModes: [],
        supportsResume: false,
        reasonUnavailable: appHelp.ok
          ? rpcInit.error || "Codex app-server 初始化握手失败，请检查本机配置"
          : "当前 codex 版本不支持 app-server 控制面",
      };
    }
    const supportsFork = Boolean(rpcInit.ok && rpcInit.supportsFork);
    if (!loggedIn) {
      return {
        ...base,
        available: false,
        supportsApprovals: true,
        supportedPermissionModes: ["ask", "workspace-write", "read-only"],
        supportsResume: supportsFork,
        reasonUnavailable: "Codex 尚未登录，请先在终端运行 codex login",
      };
    }
    return {
      ...base,
      available: true,
      supportsApprovals: true,
      supportedPermissionModes: ["ask", "workspace-write", "read-only"],
      supportsResume: supportsFork,
    };
  }

  if (spec.id === "pi-durable") {
    const [helpRes, rpcState] = await Promise.all([
      runCmd(binaryPath, ["--help"], 2500),
      probePiRpc(binaryPath),
    ]);
    const helpText = `${helpRes.stdout}\n${helpRes.stderr}`;
    const hasRpcFlag = helpRes.ok && hasCliFlag(helpText, "--mode");
    const supportsFork = hasCliFlag(helpText, "--fork");
    // Pi runs unsandboxed with host account privileges and resolves configured packages/extensions during startup,
    // so advertise strictly `host-write` honestly instead of claiming hard read-only isolation (F3/R2-2).
    const modes: ManagedPermissionMode[] = ["host-write"];

    if (!hasRpcFlag) {
      return {
        ...base,
        available: false,
        supportsApprovals: false,
        supportedPermissionModes: modes,
        supportsResume: supportsFork,
        reasonUnavailable: "当前 pi 版本不支持 --mode rpc 控制面",
      };
    }
    if (!rpcState.ok) {
      return {
        ...base,
        available: false,
        supportsApprovals: false,
        supportedPermissionModes: modes,
        supportsResume: supportsFork,
        reasonUnavailable: rpcState.error || "Pi RPC 自检未通过，请检查模型与凭据配置",
      };
    }
    if (rpcState.modelProvider) {
      const authRes = await runCmd(
        binaryPath,
        ["auth", "check", "--provider", rpcState.modelProvider, "--no-refresh", "--json"],
        2500,
      );
      const rawJson = authRes.stdout.trim();
      if (rawJson.startsWith("{")) {
        try {
          const parsed = JSON.parse(rawJson) as { status?: string; error?: string };
          if (parsed.status && parsed.status !== "ready") {
            return {
              ...base,
              available: false,
              supportsApprovals: false,
              supportedPermissionModes: modes,
              supportsResume: supportsFork,
              reasonUnavailable: `Pi 凭据未就绪 (${parsed.status})，请先完成登录`,
            };
          }
        } catch {
          // Non-JSON auth output; trust get_state model readiness
        }
      } else if (!authRes.ok && /unauthenticated|missing|expired|not logged in/i.test(authRes.stderr)) {
        return {
          ...base,
          available: false,
          supportsApprovals: false,
          supportedPermissionModes: modes,
          supportsResume: supportsFork,
          reasonUnavailable: "Pi 凭据未就绪，请先检查 pi auth",
        };
      }
    }
    return {
      ...base,
      available: true,
      supportsApprovals: false,
      supportedPermissionModes: modes,
      supportsResume: supportsFork,
    };
  }

  if (spec.id === "claude-code") {
    const [helpRes, authRes] = await Promise.all([
      runCmd(binaryPath, ["--help"], 2500),
      runCmd(binaryPath, ["auth", "status"], 2500),
    ]);
    const helpText = `${helpRes.stdout}\n${helpRes.stderr}`;
    const hasStreamJson =
      helpRes.ok && hasCliFlag(helpText, "--input-format") && hasCliFlag(helpText, "--output-format");
    const supportsApprovals = hasCliFlag(helpText, "--permission-prompts");
    const supportsPartialMessages = hasCliFlag(helpText, "--include-partial-messages");
    // Require --fork-session alongside --resume so adopting never dual-writes an active CLI transcript (F1)
    const supportsResume = hasCliFlag(helpText, "--resume") && hasCliFlag(helpText, "--fork-session");
    // Claude `acceptEdits` does not enforce an OS directory sandbox and `plan` does not guarantee read-only against host rules,
    // so advertise strictly honest modes: `ask` (when `--permission-prompts host` is available) and unsandboxed `host-write` (F3).
    const modes: ManagedPermissionMode[] = supportsApprovals ? ["ask", "host-write"] : ["host-write"];

    if (!hasStreamJson) {
      return {
        ...base,
        available: false,
        supportsApprovals,
        supportedPermissionModes: modes,
        supportsResume,
        supportsPartialMessages,
        reasonUnavailable: "当前 claude 版本不支持双向 stream-json 协议",
      };
    }

    let loggedIn = authRes.ok;
    const rawAuth = authRes.stdout.trim();
    if (rawAuth.startsWith("{")) {
      try {
        const parsed = JSON.parse(rawAuth) as { loggedIn?: boolean };
        if (typeof parsed.loggedIn === "boolean") {
          loggedIn = parsed.loggedIn;
        }
      } catch {
        // ignore
      }
    }
    if (!loggedIn) {
      return {
        ...base,
        available: false,
        supportsApprovals,
        supportedPermissionModes: modes,
        supportsResume,
        supportsPartialMessages,
        reasonUnavailable: "Claude Code 尚未登录，请先在终端运行 claude auth login",
      };
    }

    return {
      ...base,
      available: true,
      supportsApprovals,
      supportedPermissionModes: modes,
      supportsResume,
      supportsPartialMessages,
    };
  }

  // Antigravity CLI (`agy`): `--mode plan` is advisory and configured allow rules still permit native edits,
  // so advertise only `workspace-write` honestly AND require exact `--sandbox` flag support (never `--sandbox-profile`) (F2/F8).
  const helpRes = await runCmd(binaryPath, ["--help"], 2500);
  const helpText = `${helpRes.stdout}\n${helpRes.stderr}`;
  const hasStreamJson =
    helpRes.ok && hasCliFlag(helpText, "--input-format") && hasCliFlag(helpText, "--output-format");
  const supportsSandbox = hasCliFlag(helpText, "--sandbox");
  const supportsMode = hasCliFlag(helpText, "--mode");
  const supportsResume = hasCliFlag(helpText, "--conversation");
  const ready = hasStreamJson && supportsSandbox;
  const modes: ManagedPermissionMode[] = ready ? ["workspace-write"] : [];

  return {
    ...base,
    available: ready,
    supportsApprovals: false,
    supportedPermissionModes: modes,
    supportsResume,
    supportsMode,
    reasonUnavailable: !hasStreamJson
      ? "当前 agy 版本不支持 stream-json 无头控制协议"
      : !supportsSandbox
        ? "当前 agy 版本不支持 --sandbox 目录写沙箱选项"
        : undefined,
  };
}

let cachedAt = 0;
let cachedList: ProviderDescriptor[] | null = null;
let inflightProbe: Promise<ProviderDescriptor[]> | null = null;
let probeEpoch = 0;

export function clearProviderProbeCache(): void {
  probeEpoch += 1;
  cachedAt = 0;
  cachedList = null;
  inflightProbe = null;
}

export function hasVerifiedProviderProbeCache(): boolean {
  return Boolean(cachedList && cachedAt > 0);
}

/**
 * Parallel asynchronous provider capability & auth readiness probe (F7 + R2-2).
 * Never blocks the bridge event loop; verifies real protocol flags and authentication state.
 */
export async function probeManagedProvidersAsync(
  force = false,
  deps?: ProviderProbeDeps,
): Promise<ProviderDescriptor[]> {
  const now = Date.now();
  const useCache = !deps;
  if (useCache && !force && cachedList && now - cachedAt < 15_000) {
    return cachedList;
  }
  if (useCache && inflightProbe && !force) {
    return inflightProbe;
  }

  const resolveBin = deps?.resolveBin ?? resolveExecutable;
  const runCmd = deps?.runCmd ?? runCommandProbeAsync;
  const probePiRpc = deps?.probePiRpc ?? probePiRpcStateAsync;
  const probeCodexRpc = deps?.probeCodexRpc ?? probeCodexAppServerAsync;

  const myEpoch = probeEpoch;
  const task = Promise.all(
    PROVIDER_SPECS.map(async (spec) => {
      const binaryPath = resolveBin(spec.binary);
      if (!binaryPath) {
        return {
          id: spec.id,
          label: spec.label,
          shortLabel: spec.shortLabel,
          binary: spec.binary,
          available: false,
          supportsApprovals: spec.defaultSupportsApprovals,
          supportedPermissionModes: spec.defaultModes,
          supportsResume: spec.defaultSupportsResume,
          supportsDiff: spec.supportsDiff,
          reasonUnavailable: `本机未检测到 ${spec.binary} 命令`,
        };
      }
      return inspectProviderRuntime(spec, binaryPath, runCmd, probePiRpc, probeCodexRpc);
    }),
  )
    .then((list) => {
      if (useCache && myEpoch === probeEpoch) {
        cachedList = list;
        cachedAt = Date.now();
      }
      return list;
    })
    .finally(() => {
      if (useCache && inflightProbe === task) {
        inflightProbe = null;
      }
    });

  if (useCache) {
    inflightProbe = task;
  }
  return task;
}

/**
 * Fast non-blocking synchronous snapshot of verified provider capabilities.
 * Never spawns synchronous child processes and never advertises unverified binaries as ready (F7 + R2-2).
 */
export function probeManagedProviders(force = false): ProviderDescriptor[] {
  const now = Date.now();
  if (cachedList) {
    if (force || now - cachedAt >= 15_000) {
      probeManagedProvidersAsync(force).catch(() => {});
    }
    return cachedList;
  }

  // Share any in-flight startup probe instead of forcing duplicate subprocess suites on cold health polling (F7)
  probeManagedProvidersAsync(false).catch(() => {});
  return PROVIDER_SPECS.map((spec) => ({
    id: spec.id,
    label: spec.label,
    shortLabel: spec.shortLabel,
    binary: spec.binary,
    available: false,
    supportsApprovals: spec.defaultSupportsApprovals,
    supportedPermissionModes: spec.defaultModes,
    supportsResume: spec.defaultSupportsResume,
    supportsDiff: spec.supportsDiff,
    reasonUnavailable: `正在检测 ${spec.binary} 运行环境与登录态`,
  }));
}

export function isProviderAvailable(id: ManagedProviderId): boolean {
  return probeManagedProviders().some((p) => p.id === id && p.available);
}

export function getProviderDescriptor(id: ManagedProviderId): ProviderDescriptor | undefined {
  return probeManagedProviders().find((p) => p.id === id);
}

/**
 * Reads the currently cached verified ProviderDescriptor without triggering an un-awaited
 * background probe suite. Drivers use this at spawn time to pin the probed `binaryPath`
 * without racing direct driver invocations or cache-cleared unit tests.
 */
export function getCachedProviderDescriptor(
  id: ManagedProviderId,
): ProviderDescriptor | undefined {
  return cachedList?.find((p) => p.id === id);
}

/**
 * Returns the exact probed executable path to spawn (preserving symlink `argv[0]` for multi-call
 * wrappers such as `pi`), while verifying its resolved realpath has not drifted since probing (F6).
 */
export function resolvePinnedExecutable(
  desc: ProviderDescriptor | undefined,
  binName: string,
): string | undefined {
  if (desc?.binaryPath) {
    if (!fs.existsSync(desc.binaryPath)) {
      clearProviderProbeCache();
      throw new Error(`已探测的 ${binName} 可执行文件不可用，请重新检测运行环境。`);
    }
    if (desc.binaryRealPath) {
      let currentReal: string | undefined;
      try {
        currentReal = fs.realpathSync(desc.binaryPath);
      } catch {
        currentReal = undefined;
      }
      if (currentReal !== desc.binaryRealPath) {
        clearProviderProbeCache();
        throw new Error(`已探测的 ${binName} 版本已变更，请重新检测运行环境。`);
      }
    }
    return desc.binaryPath;
  }
  return resolveExecutable(binName);
}

/**
 * Writes a single line to a child process stdin and awaits Node's stream write callback / error / close
 * so asynchronous broken-pipe (EPIPE) errors are observed BEFORE callers treat delivery as successful (F5).
 */
export function writeLineConfirmed(
  stdin: NodeJS.WritableStream | null | undefined,
  line: string,
): Promise<boolean> {
  if (!stdin) return Promise.resolve(false);
  const s = stdin as NodeJS.WritableStream & {
    destroyed?: boolean;
    writableEnded?: boolean;
    writable?: boolean;
    once?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  };
  if (s.destroyed || s.writableEnded || s.writable === false) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const detach = (event: string, fn: (...args: unknown[]) => void) => {
      if (typeof s.off === "function") s.off(event, fn);
      else if (typeof s.removeListener === "function") s.removeListener(event, fn);
    };
    const onErr = () => finish(false);
    const onClose = () => finish(false);
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      detach("close", onClose);
      if (ok) {
        detach("error", onErr);
      } else {
        // Keep the error listener attached through the next tick so an async Writable error event
        // emitted alongside the write callback cannot turn into an uncaught process error (F5)
        const handle = setImmediate(() => detach("error", onErr));
        handle.unref?.();
      }
      resolve(ok);
    };
    if (typeof s.once === "function") {
      s.once("error", onErr);
      s.once("close", onClose);
    }
    try {
      const writeFn = s.write as unknown as (
        chunk: string,
        cb?: (err?: Error | null) => void,
      ) => boolean;
      const ret = writeFn.call(s, line, (err?: Error | null) => {
        finish(!err);
      });
      // Non-EventEmitter synchronous test stubs (arity < 2) never invoke callbacks
      if (typeof s.once !== "function" && writeFn.length < 2) {
        finish(ret !== false);
      }
    } catch {
      finish(false);
    }
  });
}
