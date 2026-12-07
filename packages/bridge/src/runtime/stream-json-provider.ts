import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  sanitizeProjectName,
  type ManagedPermissionMode,
} from "../../../shared/src/index.ts";
import {
  buildCanonicalSpawnEnv,
  getCachedProviderDescriptor,
  resolvePinnedExecutable,
  resolveSpawnTarget,
  terminateProcessTreeAsync,
  writeLineConfirmed,
} from "./providers-probe.ts";
import type {
  ManagedEventCallbacks,
  ManagedMessage,
  ManagedSessionDriver,
  ManagedSessionSnapshot,
  PendingApproval,
  StartManagedSessionInput,
} from "./types.ts";

interface StreamJsonApprovalRecord {
  requestId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  approval: PendingApproval;
}

export function buildStreamJsonArgs(
  provider: "claude-code" | "antigravity",
  permissionMode: ManagedPermissionMode,
  externalId?: string,
  options?: {
    supportsPermissionPrompts?: boolean;
    supportsMode?: boolean;
    supportsPartialMessages?: boolean;
  },
): string[] {
  if (provider === "claude-code") {
    if (permissionMode !== "ask" && permissionMode !== "host-write") {
      throw new Error("Claude Code 仅支持「逐项确认」或「本机读写（无沙箱）」权限模式。");
    }
    if (permissionMode === "ask" && options?.supportsPermissionPrompts === false) {
      throw new Error("当前 claude 版本不支持 --permission-prompts host，请改用「本机读写（无沙箱）」。");
    }
    const modeFlag = permissionMode === "ask" ? "manual" : "acceptEdits";
    const args = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
    ];
    // Only pass --include-partial-messages when probed executable advertises it (F8)
    if (options?.supportsPartialMessages !== false) {
      args.push("--include-partial-messages");
    }
    // Only pass --permission-prompts host when probed executable supports it (F7)
    if (options?.supportsPermissionPrompts !== false) {
      args.push("--permission-prompts", "host");
    }
    args.push("--permission-mode", modeFlag);
    if (externalId) {
      // Fork when adopting an external Claude session so we never dual-write a live CLI's JSONL transcript (F1)
      args.push("--resume", externalId, "--fork-session");
    }
    return args;
  }

  if (permissionMode !== "workspace-write") {
    throw new Error("Antigravity CLI 仅支持「目录内读写」权限模式。");
  }

  // Antigravity CLI (`agy`) headless stdin streaming mode: NO `-p` flag; only pass `--mode auto` when probed binary supports `--mode` (F2/F8)
  const args = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--sandbox",
  ];
  if (options?.supportsMode !== false) {
    args.push("--mode", "auto");
  }
  if (externalId) {
    args.push("--conversation", externalId);
  }
  return args;
}

export function buildStreamJsonUserPayload(
  provider: "claude-code" | "antigravity",
  content: string,
): Record<string, unknown> {
  if (provider === "antigravity") {
    // Antigravity CLI headless wire protocol uses `event: "user"` (not `type: "user"`)
    return {
      event: "user",
      message: { content },
    };
  }
  return {
    type: "user",
    message: { role: "user", content },
  };
}

/**
 * Unified bidirectional `stream-json` driver supporting both Claude Code CLI (`claude`)
 * and Antigravity CLI (`agy`) with live streaming & interactive `control_request` approvals.
 */
export class StreamJsonManagedSession implements ManagedSessionDriver {
  readonly snapshot: ManagedSessionSnapshot;
  private readonly provider: "claude-code" | "antigravity";
  private readonly callbacks: ManagedEventCallbacks;
  private readonly onCaptureDiff: (cwd: string) => string | undefined;
  private proc: ChildProcess | null = null;
  private stdoutBuf = "";
  private activeAssistantMsg: ManagedMessage | null = null;
  private initReqId = "";
  private lastStderrSnippet = "";
  private closing = false;
  private interruptPromise: Promise<void> | null = null;
  private turnGeneration = 0;
  private pendingTurns = 0;
  private lastResultOutcome: "complete" | "error" | null = null;
  private pendingAntigravityInterrupt: {
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private initWaiter: {
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private readonly toolMsgs = new Map<string, ManagedMessage>();
  private readonly approvals = new Map<string, StreamJsonApprovalRecord>();
  private readonly inFlightApprovals = new Set<string>();
  private readonly pendingControlRequests = new Map<
    string,
    { resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(
    provider: "claude-code" | "antigravity",
    input: StartManagedSessionInput,
    gitBranch: string | undefined,
    callbacks: ManagedEventCallbacks,
    onCaptureDiff: (cwd: string) => string | undefined,
  ) {
    this.provider = provider;
    this.callbacks = callbacks;
    this.onCaptureDiff = onCaptureDiff;
    const now = Date.now();
    const shortId = crypto.randomBytes(6).toString("hex");
    // Preserve up to 1024 chars before outbound sanitizer scrubs pairing tokens (F1)
    const projectName = sanitizeProjectName(input.cwd || path.basename(process.cwd()), 1024);
    this.snapshot = {
      sessionId: `managed:${provider}:${shortId}`,
      externalId: input.externalId,
      adoptedFromExternalId: input.externalId,
      provider,
      title: (input.title || input.prompt).trim().slice(0, 42) || `${projectName} ${provider}`,
      cwd: input.cwd,
      projectName,
      gitBranch,
      state: "thinking",
      permissionMode: input.permissionMode ?? (provider === "antigravity" ? "workspace-write" : "ask"),
      model: provider === "claude-code" ? "claude-code" : "antigravity",
      tokensUsed: 0,
      completedTasks: 0,
      startedAt: now,
      updatedAt: now,
      messages: [],
      pendingApprovals: [],
      canInterrupt: false,
      exited: false,
    };
  }

  async start(initialPrompt: string): Promise<void> {
    const desc = getCachedProviderDescriptor(this.provider);
    if (desc && !desc.supportedPermissionModes.includes(this.snapshot.permissionMode)) {
      throw new Error(`${desc.label} 暂不支持该权限模式，请改选支持的模式。`);
    }
    const binName = this.provider === "claude-code" ? "claude" : "agy";
    const bin = resolvePinnedExecutable(desc, binName);
    if (!bin) {
      throw new Error(`本机未检测到 ${binName} 命令。`);
    }

    const args = buildStreamJsonArgs(
      this.provider,
      this.snapshot.permissionMode,
      this.snapshot.externalId,
      {
        supportsPermissionPrompts: desc ? desc.supportsApprovals : true,
        supportsMode: desc ? desc.supportsMode !== false : true,
        supportsPartialMessages: desc ? desc.supportsPartialMessages !== false : true,
      },
    );
    const spawnTarget = resolveSpawnTarget(bin, args);
    const child = spawn(spawnTarget.command, spawnTarget.args, {
      cwd: this.snapshot.cwd,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsVerbatimArguments: spawnTarget.windowsVerbatimArguments,
      windowsHide: true,
      env: buildCanonicalSpawnEnv(),
    });
    this.proc = child;

    const initReady = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.initWaiter) {
          this.initWaiter = null;
          reject(new Error(`${binName} 初始化超时，未收到协议握手响应。`));
        }
      }, 10_000);
      this.initWaiter = { resolve, reject, timer };
    });
    // Attach a no-op rejection observer immediately so if an earlier step (e.g. Antigravity initial prompt write)
    // fails and forced cleanup rejects initWaiter, Node never crashes on an unhandled rejection (F3)
    initReady.catch(() => {});

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const flushStdout = (text: string) => {
      this.stdoutBuf += text;
      const lines = this.stdoutBuf.split("\n");
      this.stdoutBuf = lines.pop() ?? "";
      for (const raw of lines) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed) as Record<string, unknown>;
          this.handleEvent(msg);
        } catch {
          // ignore non-JSON output
        }
      }
    };

    // Guard child stdin against asynchronous EPIPE crashes on abrupt exit (F2)
    child.stdin?.on("error", () => {});

    child.on("error", (err) => {
      const msg = `${binName} 启动失败：${err.message}`;
      this.rejectInit(new Error(msg));
      this.snapshot.exited = true;
      this.pendingTurns = 0;
      this.snapshot.canInterrupt = false;
      this.snapshot.state = "error";
      this.snapshot.exitError = msg;
      this.snapshot.updatedAt = Date.now();
      this.approvals.clear();
      this.syncApprovalList();
      this.pushMessage({
        id: `spawn-err-${Date.now()}`,
        role: "error",
        title: "启动失败",
        text: msg,
        timestamp: Date.now(),
      });
      this.callbacks.onUpdate();
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      flushStdout(stdoutDecoder.write(chunk));
    });

    child.stdout?.on("end", () => {
      const tail = stdoutDecoder.end();
      if (tail) flushStdout(tail);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const txt = stderrDecoder.write(chunk).trim();
      if (!txt) return;
      this.lastStderrSnippet = txt.slice(0, 400);
      if (/error|failed|denied|expired|not authenticated|authentication required/i.test(txt)) {
        this.pushMessage({
          id: `stderr-${Date.now()}`,
          role: "error",
          title: "CLI 输出错误",
          text: txt.slice(0, 600),
          timestamp: Date.now(),
        });
        this.snapshot.state = "error";
        this.callbacks.onUpdate();
      }
    });

    child.stderr?.on("end", () => {
      stderrDecoder.end();
    });

    child.on("exit", (code, signal) => {
      const reason = this.lastStderrSnippet
        ? `${binName} 初始化前已退出 (code=${code ?? "null"}): ${this.lastStderrSnippet}`
        : `${binName} 退出 (code=${code ?? "null"}, signal=${signal ?? "null"})`;
      this.rejectInit(new Error(reason));
      for (const [reqId, waiter] of this.pendingControlRequests.entries()) {
        this.pendingControlRequests.delete(reqId);
        clearTimeout(waiter.timer);
        // Process already exited, so any in-flight interrupt has effectively terminated execution
        waiter.resolve();
      }
      if (this.pendingAntigravityInterrupt) {
        const w = this.pendingAntigravityInterrupt;
        this.pendingAntigravityInterrupt = null;
        clearTimeout(w.timer);
        w.resolve();
      }
      this.snapshot.exited = true;
      this.pendingTurns = 0;
      this.snapshot.canInterrupt = false;
      this.activeAssistantMsg = null;
      for (const m of this.snapshot.messages) {
        if (m.streaming) m.streaming = false;
      }
      const clearedApprovalIds = Array.from(this.approvals.keys());
      this.approvals.clear();
      this.syncApprovalList();
      for (const apId of clearedApprovalIds) {
        this.callbacks.onApprovalResolved?.(this.snapshot.sessionId, apId);
      }
      if (code && code !== 0 && !signal) {
        this.snapshot.state = "error";
        this.snapshot.exitError = `${binName} 退出 (code=${code})`;
      } else if (
        this.snapshot.state === "working" ||
        this.snapshot.state === "thinking" ||
        this.snapshot.state === "needs_action"
      ) {
        // Never leave an exited session projected in needs_action after approvals are cleared (F6)
        this.snapshot.state = "idle";
      }
      this.snapshot.updatedAt = Date.now();
      this.callbacks.onUpdate();
    });

    if (this.provider === "claude-code") {
      this.initReqId = `init-${crypto.randomBytes(4).toString("hex")}`;
      this.writeJson({
        type: "control_request",
        request_id: this.initReqId,
        request: { subtype: "initialize" },
      });
      await initReady;
      if (initialPrompt.trim()) {
        await this.sendMessage(initialPrompt.trim());
      }
    } else {
      // Antigravity (`agy`) opens with `{"event":"init",...}`; send initial prompt so stdin-triggered builds flush init too
      if (initialPrompt.trim()) {
        try {
          await this.sendMessage(initialPrompt.trim());
        } catch (err) {
          this.rejectInit(err instanceof Error ? err : new Error(String(err)));
          throw err;
        }
      }
      await initReady;
    }
  }

  private resolveInit(): void {
    if (!this.initWaiter) return;
    const waiter = this.initWaiter;
    this.initWaiter = null;
    clearTimeout(waiter.timer);
    waiter.resolve();
  }

  private rejectInit(err: Error): void {
    if (!this.initWaiter) return;
    const waiter = this.initWaiter;
    this.initWaiter = null;
    clearTimeout(waiter.timer);
    waiter.reject(err);
  }

  async sendMessage(text: string): Promise<void> {
    const clean = text.trim();
    if (!clean) return;
    if (
      this.closing ||
      !this.proc ||
      !this.proc.stdin ||
      this.proc.stdin.destroyed ||
      this.proc.stdin.writableEnded ||
      this.proc.stdin.writable === false ||
      this.snapshot.exited
    ) {
      throw new Error("该会话进程已退出或正在关闭，请重新创建任务。");
    }
    // Block follow-up prompts while an interrupt acknowledgment/cancellation is still in flight (R2-1)
    if (this.interruptPromise) {
      throw new Error("正在中止上一轮执行，请等待中止完成后再发送。");
    }
    const payload = buildStreamJsonUserPayload(this.provider, clean);
    // Count turn BEFORE awaiting async write confirmation so a fast result arriving before the write
    // callback cannot underflow pendingTurns; roll back cleanly (including state/canInterrupt if a prior turn
    // completed while this write was pending) when the write fails (F4/F5/R2-3)
    this.pendingTurns += 1;
    const sent = await writeLineConfirmed(this.proc.stdin, `${JSON.stringify(payload)}\n`);
    if (!sent || this.closing || this.snapshot.exited) {
      this.pendingTurns = Math.max(0, this.pendingTurns - 1);
      if (this.pendingTurns === 0 && !this.snapshot.exited) {
        this.snapshot.canInterrupt = false;
        if (this.snapshot.state === "thinking") {
          this.snapshot.state =
            this.approvals.size > 0 ? "needs_action" : (this.lastResultOutcome ?? "idle");
        }
        this.snapshot.updatedAt = Date.now();
        this.callbacks.onUpdate();
      }
      throw new Error("无法写入会话输入通道，进程可能已关闭。");
    }
    this.turnGeneration += 1;
    this.activeAssistantMsg = null;
    this.pushMessage({
      id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      role: "user",
      text: clean,
      timestamp: Date.now(),
    });
    if (this.pendingTurns > 0) {
      this.snapshot.state = "thinking";
      this.snapshot.canInterrupt = true;
    }
    this.snapshot.updatedAt = Date.now();
    this.callbacks.onUpdate();
  }

  async interrupt(timeoutMs = 5000): Promise<void> {
    if (!this.proc || this.snapshot.exited) return;
    // Share a single in-flight interrupt promise across concurrent Stop clicks (F4/R2-1)
    if (this.interruptPromise) {
      return this.interruptPromise;
    }
    const targetGen = this.turnGeneration;
    const run = (async () => {
      if (!this.proc || this.snapshot.exited) return;
      if (this.provider === "claude-code") {
        const reqId = `int-${crypto.randomBytes(4).toString("hex")}`;
        const ackPromise = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            if (this.pendingControlRequests.delete(reqId)) {
              reject(new Error("Claude 未在超时内确认中止，请重试或关闭会话。"));
            }
          }, timeoutMs);
          this.pendingControlRequests.set(reqId, { resolve, reject, timer });
        });
        // Observe ackPromise immediately and race against writeLineConfirmed so a backpressured pipe
        // past timeoutMs never triggers an unhandledRejection or hangs indefinitely (R2-1)
        ackPromise.catch(() => {});
        const writePromise = writeLineConfirmed(
          this.proc.stdin,
          `${JSON.stringify({
            type: "control_request",
            request_id: reqId,
            request: { subtype: "interrupt" },
          })}\n`,
        );
        const sent = await Promise.race([
          writePromise,
          ackPromise.then(
            () => true,
            (err) => {
              throw err;
            },
          ),
        ]);
        if (!sent) {
          const pending = this.pendingControlRequests.get(reqId);
          if (pending) {
            this.pendingControlRequests.delete(reqId);
            clearTimeout(pending.timer);
          }
          throw new Error("无法写入 Claude 中止指令，请重试或关闭会话。");
        }
        await ackPromise;
        if (this.turnGeneration === targetGen && !this.snapshot.exited) {
          this.pendingTurns = 0;
          // Clear any pending Claude tool approvals invalidated by the acknowledged Stop (F7)
          if (this.approvals.size > 0) {
            for (const apId of this.approvals.keys()) {
              this.callbacks.onApprovalResolved?.(this.snapshot.sessionId, apId);
            }
            this.approvals.clear();
            this.syncApprovalList();
          }
          this.snapshot.canInterrupt = false;
          this.snapshot.state = "idle";
          this.snapshot.updatedAt = Date.now();
          this.callbacks.onUpdate();
        }
        return;
      }

      // Antigravity path: deliver SIGINT AND wait for a terminal `result` or process exit before hiding Stop (F4)
      let delivered = false;
      if (process.platform !== "win32" && this.proc.pid) {
        try {
          process.kill(-this.proc.pid, "SIGINT");
          delivered = true;
        } catch {
          // fallback to direct child signal
        }
      }
      if (!delivered) {
        try {
          delivered = this.proc.kill("SIGINT");
        } catch {
          delivered = false;
        }
      }
      if (!delivered && this.proc.exitCode === null && this.proc.signalCode === null) {
        throw new Error("无法向 Antigravity 进程发送中断信号，请重试或关闭会话。");
      }
      if (this.proc.exitCode !== null || this.proc.signalCode !== null || this.snapshot.exited) {
        this.snapshot.canInterrupt = false;
        if (this.snapshot.state !== "error") this.snapshot.state = "idle";
        this.snapshot.updatedAt = Date.now();
        this.callbacks.onUpdate();
        return;
      }
      const agyWait = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (this.pendingAntigravityInterrupt) {
            this.pendingAntigravityInterrupt = null;
            reject(new Error("Antigravity 未在超时内确认中止，请重试或关闭会话。"));
          }
        }, timeoutMs);
        this.pendingAntigravityInterrupt = { resolve, reject, timer };
      });
      await agyWait;
    })();
    this.interruptPromise = run;
    try {
      await run;
    } finally {
      if (this.interruptPromise === run) {
        this.interruptPromise = null;
      }
    }
  }

  async respondApproval(
    approvalId: string,
    decisionId: string,
    _inputValue?: string,
  ): Promise<{ ok: boolean; message: string }> {
    const rec = this.approvals.get(approvalId);
    if (!rec) {
      return { ok: false, message: "该审批项已处理或过期。" };
    }
    if (this.inFlightApprovals.has(approvalId)) {
      return { ok: false, message: "该审批正在提交，请稍候。" };
    }

    const allow = decisionId === "allow";
    // Await real stream write confirmation (including async Writable/EPIPE errors) BEFORE deleting the pending approval (F5)
    this.inFlightApprovals.add(approvalId);
    let sent = false;
    try {
      sent = await writeLineConfirmed(
        this.proc?.stdin,
        `${JSON.stringify({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: rec.requestId,
            response: allow
              ? { behavior: "allow", updatedInput: rec.toolInput }
              : { behavior: "deny", message: "用户在看山工位拒绝了该工具执行。" },
          },
        })}\n`,
      );
    } finally {
      this.inFlightApprovals.delete(approvalId);
    }
    if (!sent) {
      return {
        ok: false,
        message: "无法写入本机进程输入通道，审批决策未送达，请重试或关闭会话。",
      };
    }

    if (!this.approvals.has(approvalId)) {
      return { ok: true, message: "该审批项已完成。" };
    }
    this.approvals.delete(approvalId);
    this.syncApprovalList();

    const label = allow ? "允许本次" : "拒绝";
    this.pushMessage({
      id: `ap-res-${Date.now()}`,
      role: "system",
      title: "审批已处理",
      text: `${rec.approval.title}：${label}`,
      timestamp: Date.now(),
    });
    this.snapshot.state = this.approvals.size > 0 ? "needs_action" : "working";
    this.snapshot.updatedAt = Date.now();
    this.callbacks.onApprovalResolved?.(this.snapshot.sessionId, approvalId);
    this.callbacks.onUpdate();
    return { ok: true, message: `已提交审批：${label}` };
  }

  async close(options?: { force?: boolean }): Promise<void> {
    this.closing = true;
    this.rejectInit(new Error("会话已关闭"));
    const force = Boolean(options?.force);
    for (const rec of this.approvals.values()) {
      this.writeJson({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: rec.requestId,
          response: { behavior: "deny", message: "会话已关闭" },
        },
      });
    }
    this.approvals.clear();
    this.syncApprovalList();

    const child = this.proc;
    // Always invoke terminateProcessTreeAsync when a child was spawned, even if the leader exited early,
    // so surviving descendants in its POSIX process group or Windows tree are cleaned up (F6).
    if (child) {
      const exited = await terminateProcessTreeAsync(child, {
        graceMs: force ? 600 : 1500,
        forceGraceMs: 1000,
      });
      if (!exited && !force) {
        throw new Error("本机子进程未响应终止信号，保留会话以便继续停止或重试关闭。");
      }
    }
    this.snapshot.exited = true;
    this.snapshot.canInterrupt = false;
    this.snapshot.state = "idle";
    this.snapshot.updatedAt = Date.now();
    this.callbacks.onUpdate();
  }

  /** Exposed internally for deterministic wire-protocol tests (Claude + Antigravity). */
  handleEvent(msg: Record<string, unknown>): void {
    const now = Date.now();
    this.snapshot.updatedAt = now;

    if (this.provider === "antigravity" || (typeof msg.event === "string" && !msg.type)) {
      this.handleAntigravityEvent(msg, now);
      return;
    }

    const type = String(msg.type || "");

    if (typeof msg.session_id === "string" && msg.session_id) {
      this.snapshot.externalId = msg.session_id;
    }

    if (type === "control_response") {
      const resp = (msg.response ?? {}) as Record<string, unknown>;
      const reqId = typeof resp.request_id === "string" ? resp.request_id : "";
      if (reqId === this.initReqId) {
        if (resp.subtype === "error") {
          this.rejectInit(new Error(String(resp.error || "Claude 初始化失败")));
        } else {
          this.resolveInit();
        }
      }
      const pending = reqId ? this.pendingControlRequests.get(reqId) : undefined;
      if (pending) {
        this.pendingControlRequests.delete(reqId);
        clearTimeout(pending.timer);
        if (resp.subtype === "error") {
          pending.reject(new Error(String(resp.error || "Claude 中止指令被拒绝")));
        } else {
          pending.resolve();
        }
      }
      return;
    }

    if (type === "system") {
      if (msg.subtype === "init" && typeof msg.model === "string") {
        this.snapshot.model = msg.model;
      }
      this.resolveInit();
      this.callbacks.onUpdate();
      return;
    }

    if (type === "control_cancel_request") {
      const cancelReqId = String(msg.request_id || "");
      if (cancelReqId) {
        let removed = false;
        for (const [apId, rec] of this.approvals.entries()) {
          if (rec.requestId === cancelReqId) {
            this.approvals.delete(apId);
            this.callbacks.onApprovalResolved?.(this.snapshot.sessionId, apId);
            removed = true;
          }
        }
        if (removed) {
          this.syncApprovalList();
          if (this.approvals.size === 0 && this.snapshot.state === "needs_action") {
            this.snapshot.state = this.pendingTurns > 0 ? "working" : "idle";
          }
          this.callbacks.onUpdate();
        }
      }
      return;
    }

    if (type === "control_request") {
      const requestId = String(msg.request_id || "");
      const req = (msg.request ?? {}) as Record<string, unknown>;
      const subtype = String(req.subtype || "");
      if (subtype === "can_use_tool" && requestId) {
        const toolName = String(req.tool_name || "tool");
        const toolInput = (req.input && typeof req.input === "object"
          ? req.input
          : {}) as Record<string, unknown>;
        const cmd =
          typeof toolInput.command === "string"
            ? toolInput.command
            : typeof toolInput.file_path === "string"
              ? toolInput.file_path
              : JSON.stringify(toolInput).slice(0, 320);

        const approvalId = `ap-${crypto.randomBytes(5).toString("hex")}`;
        const approval: PendingApproval = {
          id: approvalId,
          sessionId: this.snapshot.sessionId,
          provider: this.provider,
          kind: toolName.toLowerCase().includes("bash") ? "command" : "tool",
          title: `请求调用工具 ${toolName}`,
          detail: cmd || toolName,
          command: typeof toolInput.command === "string" ? toolInput.command : undefined,
          cwd: this.snapshot.cwd,
          createdAt: now,
          options: [
            { id: "allow", label: "允许本次", style: "primary" },
            { id: "deny", label: "拒绝", style: "danger" },
          ],
        };
        this.approvals.set(approvalId, { requestId, toolName, toolInput, approval });
        this.syncApprovalList();
        this.snapshot.state = "needs_action";
        this.callbacks.onApprovalRequested?.(approval);
        this.callbacks.onUpdate();
      }
      return;
    }

    if (type === "stream_event") {
      const ev = (msg.event ?? {}) as Record<string, unknown>;
      if (ev.type === "content_block_delta") {
        const delta = (ev.delta ?? {}) as Record<string, unknown>;
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          if (!this.activeAssistantMsg) {
            this.activeAssistantMsg = {
              id: `asst-${now}-${Math.random().toString(36).slice(2, 6)}`,
              role: "assistant",
              text: "",
              timestamp: now,
              streaming: true,
            };
            this.pushMessage(this.activeAssistantMsg);
          }
          this.activeAssistantMsg.text += delta.text;
          if (!this.snapshot.exited) {
            if (this.pendingTurns === 0) this.pendingTurns = 1;
            this.snapshot.canInterrupt = true;
          }
          if (this.approvals.size === 0) this.snapshot.state = "working";
          this.callbacks.onUpdate();
        }
      }
      return;
    }

    if (type === "assistant") {
      const m = (msg.message ?? {}) as Record<string, unknown>;
      if (typeof m.model === "string" && m.model && m.model !== "<synthetic>") {
        this.snapshot.model = m.model;
      }
      const usage = m.usage as Record<string, number> | undefined;
      if (usage) {
        const tok =
          (usage.input_tokens || 0) +
          (usage.output_tokens || 0) +
          (usage.cache_read_input_tokens || 0);
        if (tok > 0) this.snapshot.tokensUsed += tok;
      }
      const content = Array.isArray(m.content) ? m.content : [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          const isSyntheticErr =
            m.model === "<synthetic>" && /failed to authenticate|error|expired/i.test(b.text);
          if (isSyntheticErr) {
            this.pushMessage({
              id: `err-${now}-${Math.random().toString(36).slice(2, 5)}`,
              role: "error",
              title: "认证或 API 错误",
              text: b.text.trim(),
              timestamp: now,
            });
            this.snapshot.state = "error";
          } else if (this.activeAssistantMsg) {
            this.activeAssistantMsg.text = b.text;
            this.activeAssistantMsg.streaming = false;
            this.activeAssistantMsg = null;
          } else {
            this.pushMessage({
              id: `asst-${now}-${Math.random().toString(36).slice(2, 5)}`,
              role: "assistant",
              text: b.text,
              timestamp: now,
            });
            if (!this.snapshot.exited && this.pendingTurns > 0) {
              this.snapshot.canInterrupt = true;
              if (this.approvals.size === 0) this.snapshot.state = "working";
            }
          }
        } else if (b.type === "tool_use") {
          const tid = String(b.id || `tool-${now}`);
          const tName = String(b.name || "tool");
          const inp = (b.input ?? {}) as Record<string, unknown>;
          const arg = inp.command || inp.file_path || inp.path || inp.pattern || "";
          const toolMsg: ManagedMessage = {
            id: tid,
            role: "tool",
            toolName: tName,
            title: `调用 ${tName}`,
            text: typeof arg === "string" && arg ? arg : JSON.stringify(inp).slice(0, 300),
            toolStatus: "running",
            timestamp: now,
            streaming: true,
          };
          this.toolMsgs.set(tid, toolMsg);
          this.pushMessage(toolMsg);
          if (!this.snapshot.exited) {
            if (this.pendingTurns === 0) this.pendingTurns = 1;
            this.snapshot.canInterrupt = true;
          }
          if (this.approvals.size === 0) this.snapshot.state = "tool";
        }
      }
      this.callbacks.onUpdate();
      return;
    }

    if (type === "user") {
      const m = (msg.message ?? {}) as Record<string, unknown>;
      const content = Array.isArray(m.content) ? m.content : [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
          const existing = this.toolMsgs.get(b.tool_use_id);
          if (existing) {
            existing.streaming = false;
            existing.toolStatus = b.is_error ? "failed" : "completed";
            const out = typeof b.content === "string" ? b.content.trim() : "";
            if (out) {
              existing.text = `${existing.text}\n---\n${out.slice(0, 600)}`;
            }
          }
        }
      }
      this.callbacks.onUpdate();
      return;
    }

    if (type === "result") {
      this.activeAssistantMsg = null;
      this.pendingTurns = Math.max(0, this.pendingTurns - 1);
      const hasMoreTurns = this.pendingTurns > 0;
      if (!hasMoreTurns) {
        this.clearPendingApprovals();
      }
      for (const m of this.snapshot.messages) {
        if (m.streaming) m.streaming = false;
      }
      // Keep Stop controls enabled while a queued follow-up turn is still pending/running (F5)
      this.snapshot.canInterrupt = hasMoreTurns && !this.snapshot.exited;
      const isErr =
        Boolean(msg.is_error) ||
        msg.subtype === "error" ||
        msg.terminal_reason === "api_error" ||
        this.snapshot.state === "error";
      this.lastResultOutcome = isErr ? "error" : "complete";
      if (!isErr) {
        this.snapshot.completedTasks += 1;
      }
      if (hasMoreTurns) {
        if (this.approvals.size === 0) this.snapshot.state = "thinking";
      } else if (isErr) {
        this.snapshot.state = "error";
      } else {
        this.snapshot.state = "complete";
      }
      // Always refresh latestDiff (clears stale diff when working tree becomes clean)
      this.snapshot.latestDiff = this.onCaptureDiff(this.snapshot.cwd);
      this.callbacks.onUpdate();
    }
  }

  private handleAntigravityEvent(msg: Record<string, unknown>, now: number): void {
    const ev = String(msg.event || "");
    if (typeof msg.conversation_id === "string" && msg.conversation_id) {
      this.snapshot.externalId = msg.conversation_id;
    }

    if (ev === "init") {
      const initObj = (msg.init ?? {}) as Record<string, unknown>;
      if (typeof initObj.model === "string" && initObj.model) {
        this.snapshot.model = initObj.model;
      }
      this.resolveInit();
      this.callbacks.onUpdate();
      return;
    }

    if (ev === "step_update") {
      this.resolveInit();
      const su = (msg.step_update ?? {}) as Record<string, unknown>;
      if (typeof su.conversation_id === "string" && su.conversation_id) {
        this.snapshot.externalId = su.conversation_id;
      }
      const usage = su.usage as { total_tokens?: number; input_tokens?: number; output_tokens?: number } | undefined;
      if (usage) {
        const tok = Number(usage.total_tokens) || (usage.input_tokens || 0) + (usage.output_tokens || 0);
        if (tok > 0) this.snapshot.tokensUsed = Math.max(this.snapshot.tokensUsed, tok);
      }

      const stepType = String(su.step_type || "");
      const stepState = String(su.state || "");
      if (stepType === "agent_response") {
        const delta = typeof su.text_delta === "string" ? su.text_delta : "";
        if (delta) {
          if (!this.activeAssistantMsg) {
            this.activeAssistantMsg = {
              id: `agy-asst-${su.step_index ?? now}`,
              role: "assistant",
              text: "",
              timestamp: now,
              streaming: true,
            };
            this.pushMessage(this.activeAssistantMsg);
          }
          this.activeAssistantMsg.text += delta;
          if (!this.snapshot.exited) {
            if (this.pendingTurns === 0) this.pendingTurns = 1;
            this.snapshot.canInterrupt = true;
          }
          this.snapshot.state = "working";
        }
        if (stepState === "DONE" && this.activeAssistantMsg) {
          this.activeAssistantMsg.streaming = false;
          this.activeAssistantMsg = null;
        }
      } else if (stepType === "tool") {
        const tid = `agy-tool-${su.step_index ?? now}`;
        const toolInfo = (su.tool_info ?? {}) as Record<string, unknown>;
        const toolName = String(su.tool_name || toolInfo.name || "tool");
        const paramsObj = (toolInfo.parameters ?? {}) as Record<string, unknown>;
        const arg =
          paramsObj.CommandLine ||
          paramsObj.command ||
          paramsObj.Path ||
          paramsObj.path ||
          paramsObj.file_path ||
          "";
        const baseText = typeof arg === "string" && arg ? arg : JSON.stringify(paramsObj).slice(0, 300);
        const toolErr = toolInfo.error as { message?: string } | undefined;
        const output =
          typeof toolInfo.output === "string"
            ? toolInfo.output.trim()
            : toolErr?.message || "";
        const fullText = output ? `${baseText}\n---\n${output.slice(0, 600)}` : baseText;
        const toolStatus: ManagedMessage["toolStatus"] =
          stepState === "DONE" ? (toolErr ? "failed" : "completed") : "running";

        const existing = this.toolMsgs.get(tid);
        if (existing) {
          existing.text = fullText;
          existing.toolStatus = toolStatus;
          existing.streaming = stepState !== "DONE";
        } else {
          const toolMsg: ManagedMessage = {
            id: tid,
            role: "tool",
            toolName,
            title: `调用 ${toolName}`,
            text: fullText,
            toolStatus,
            timestamp: now,
            streaming: stepState !== "DONE",
          };
          this.toolMsgs.set(tid, toolMsg);
          this.pushMessage(toolMsg);
        }
        if (stepState !== "DONE") this.snapshot.state = "tool";
      }
      this.callbacks.onUpdate();
      return;
    }

    if (ev === "result") {
      const res = (msg.result ?? {}) as Record<string, unknown>;
      if (typeof res.conversation_id === "string" && res.conversation_id) {
        this.snapshot.externalId = res.conversation_id;
      }
      const usage = res.usage as { total_tokens?: number; input_tokens?: number; output_tokens?: number } | undefined;
      if (usage) {
        const tok = Number(usage.total_tokens) || (usage.input_tokens || 0) + (usage.output_tokens || 0);
        if (tok > 0) this.snapshot.tokensUsed = Math.max(this.snapshot.tokensUsed, tok);
      }

      this.activeAssistantMsg = null;
      this.pendingTurns = Math.max(0, this.pendingTurns - 1);
      const wasInterrupting = Boolean(this.pendingAntigravityInterrupt);
      if (wasInterrupting) {
        this.pendingTurns = 0;
      }
      const hasMoreTurns = this.pendingTurns > 0;
      if (!hasMoreTurns) {
        this.clearPendingApprovals();
      }
      for (const m of this.snapshot.messages) {
        if (m.streaming) m.streaming = false;
      }
      this.snapshot.canInterrupt = hasMoreTurns && !this.snapshot.exited;
      if (this.pendingAntigravityInterrupt) {
        const w = this.pendingAntigravityInterrupt;
        this.pendingAntigravityInterrupt = null;
        clearTimeout(w.timer);
        w.resolve();
      }

      const status = String(res.status || "").toUpperCase();
      if (status === "CANCELED" || status === "INTERRUPTED" || wasInterrupting) {
        this.resolveInit();
        this.pendingTurns = 0;
        this.lastResultOutcome = null;
        this.snapshot.canInterrupt = false;
        this.snapshot.state = "idle";
      } else if (status === "SUCCESS") {
        this.resolveInit();
        this.lastResultOutcome = "complete";
        const respText = typeof res.response === "string" ? res.response.trim() : "";
        const lastAssistant = [...this.snapshot.messages].reverse().find((m) => m.role === "assistant");
        if (respText && (!lastAssistant || lastAssistant.text.trim() !== respText)) {
          this.pushMessage({
            id: `agy-res-${now}`,
            role: "assistant",
            text: respText,
            timestamp: now,
          });
        }
        this.snapshot.completedTasks += 1;
        this.snapshot.state = hasMoreTurns ? "thinking" : "complete";
      } else {
        this.lastResultOutcome = "error";
        const errText = String(res.error || `Antigravity 执行结束 (${status || "ERROR"})`);
        this.rejectInit(new Error(errText));
        this.pushMessage({
          id: `agy-err-${now}`,
          role: "error",
          title: "Antigravity 错误",
          text: errText.slice(0, 600),
          timestamp: now,
        });
        this.snapshot.state = hasMoreTurns ? "thinking" : "error";
      }
      this.snapshot.latestDiff = this.onCaptureDiff(this.snapshot.cwd);
      this.callbacks.onUpdate();
    }
  }

  private clearPendingApprovals(): void {
    if (this.approvals.size === 0) return;
    for (const apId of this.approvals.keys()) {
      this.callbacks.onApprovalResolved?.(this.snapshot.sessionId, apId);
    }
    this.approvals.clear();
    this.syncApprovalList();
  }

  private writeJson(obj: Record<string, unknown>): boolean {
    const stdin = this.proc?.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded || stdin.writable === false) {
      return false;
    }
    try {
      stdin.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private pushMessage(msg: ManagedMessage): void {
    this.snapshot.messages.push(msg);
    if (this.snapshot.messages.length > 80) {
      this.snapshot.messages.splice(0, this.snapshot.messages.length - 80);
    }
  }

  private syncApprovalList(): void {
    this.snapshot.pendingApprovals = Array.from(this.approvals.values()).map((r) => r.approval);
  }
}
