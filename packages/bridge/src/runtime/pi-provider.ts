import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { sanitizeProjectName, type ManagedPermissionMode } from "../../../shared/src/index.ts";
import {
  buildCanonicalSpawnEnv,
  getCachedProviderDescriptor,
  resolvePinnedExecutable,
  resolveSpawnTarget,
  terminateProcessTreeAsync,
  writeLineConfirmed,
} from "./providers-probe.ts";
import type {
  ApprovalDecisionOption,
  ManagedEventCallbacks,
  ManagedMessage,
  ManagedSessionDriver,
  ManagedSessionSnapshot,
  PendingApproval,
  StartManagedSessionInput,
} from "./types.ts";

interface PiPendingUiRequest {
  rpcId: string;
  method: "confirm" | "select" | "input" | "editor";
  approval: PendingApproval;
  optionValues: Map<string, string | boolean>;
}

/**
 * Builds `pi --mode rpc` CLI arguments.
 * Pi runs unsandboxed under `host-write` and does not disable extensions/packages, keeping launch parity with readiness probing (F3/R2-2).
 */
export function buildPiRpcArgs(
  permissionMode: ManagedPermissionMode,
  managedSessionDir: string,
  externalId?: string,
): string[] {
  if (permissionMode !== "host-write") {
    throw new Error("Pi Agent 仅支持「本机读写（无沙箱）」权限模式，不提供硬只读沙箱保证。");
  }
  const args = ["--mode", "rpc", "--session-dir", managedSessionDir];
  if (externalId) {
    // Fork into a dedicated exclusive session file so we never concurrently write an active external owner's JSONL
    args.push("--fork", externalId);
  }
  return args;
}

/**
 * Persistent `pi --mode rpc` bidirectional driver with live reasoning/text/tool streaming,
 * safe `--fork` adoption (never dual-writing an external live session file),
 * accurate abort/settlement tracking, and full extension UI handling.
 */
export class PiManagedSession implements ManagedSessionDriver {
  readonly snapshot: ManagedSessionSnapshot;
  private readonly callbacks: ManagedEventCallbacks;
  private readonly onCaptureDiff: (cwd: string) => string | undefined;
  private proc: ChildProcess | null = null;
  private stdoutBuf = "";
  private activeAssistantMsg: ManagedMessage | null = null;
  private activeReasoningMsg: ManagedMessage | null = null;
  private abortRequested = false;
  private turnActive = false;
  private turnEndSeq = 0;
  private promptInFlight = false;
  private queuedSteeringCount = 0;
  private reabortQueuedCount = 0;
  private pendingAbortedPromptStarts = 0;
  private activePromptId: string | null = null;
  private readonly inflightPromptIds = new Set<string>();
  private readonly abortedPromptIds = new Set<string>();
  private readonly inflightSteerIds = new Set<string>();
  private readonly abortedSteerIds = new Set<string>();
  private readonly abortedSteerResolvers = new Map<string, () => void>();
  private readonly handledCommandIds = new Set<string>();
  private latestClearQueueId: string | null = null;
  private latestAbortId: string | null = null;
  private needsClearQueueBeforePrompt = false;
  private closing = false;
  private initWaiter: {
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private readonly pendingCommands = new Map<
    string,
    {
      resolve: () => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private lastStderrSnippet = "";
  private readonly toolMsgs = new Map<string, ManagedMessage>();
  private readonly approvals = new Map<string, PiPendingUiRequest>();
  private readonly inFlightApprovals = new Set<string>();

  constructor(
    input: StartManagedSessionInput,
    gitBranch: string | undefined,
    callbacks: ManagedEventCallbacks,
    onCaptureDiff: (cwd: string) => string | undefined,
  ) {
    this.callbacks = callbacks;
    this.onCaptureDiff = onCaptureDiff;
    const now = Date.now();
    const shortId = crypto.randomBytes(6).toString("hex");
    // Preserve up to 1024 chars before outbound sanitizer scrubs pairing tokens (F1)
    const projectName = sanitizeProjectName(input.cwd || path.basename(process.cwd()), 1024);
    this.snapshot = {
      sessionId: `managed:pi:${shortId}`,
      externalId: input.externalId,
      adoptedFromExternalId: input.externalId,
      provider: "pi-durable",
      title: (input.title || input.prompt).trim().slice(0, 42) || `${projectName} Pi`,
      cwd: input.cwd,
      projectName,
      gitBranch,
      state: "thinking",
      permissionMode: input.permissionMode ?? "host-write",
      model: "pi-durable",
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
    const desc = getCachedProviderDescriptor("pi-durable");
    if (
      this.snapshot.permissionMode !== "host-write" ||
      (desc && !desc.supportedPermissionModes.includes(this.snapshot.permissionMode))
    ) {
      throw new Error("Pi Agent 仅支持「本机读写（无沙箱）」权限模式，不提供硬只读沙箱保证。");
    }
    const bin = resolvePinnedExecutable(desc, "pi");
    if (!bin) {
      throw new Error("本机未检测到 pi 命令。");
    }

    // Store managed Pi transcripts outside ~/.pi/agent/sessions so passive adapters never pick them up for cloud sync
    const managedSessionDir =
      process.env.KANSHAN_MANAGED_PI_SESSION_DIR?.trim() ||
      path.join(os.homedir(), ".kanshan-desk", "managed-sessions", "pi");
    try {
      fs.mkdirSync(managedSessionDir, { recursive: true, mode: 0o700 });
    } catch {
      // non-fatal
    }

    const args = buildPiRpcArgs(
      this.snapshot.permissionMode,
      managedSessionDir,
      this.snapshot.externalId,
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
          reject(new Error("Pi RPC 启动超时，未收到初始化响应。"));
        }
      }, 12_000);
      this.initWaiter = { resolve, reject, timer };
    });
    // Prevent unhandled rejection if startup fails before awaiting initReady (F3)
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
          // ignore non-JSON line
        }
      }
    };

    // Guard child stdin against asynchronous EPIPE crashes when pi exits mid-write (F2)
    child.stdin?.on("error", () => {});

    child.on("error", (err) => {
      const msg = `pi 启动失败：${err.message}`;
      this.rejectInit(new Error(msg));
      this.rejectAllPendingCommands(new Error(msg));
      this.markExitedWithError(msg);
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
      if (/error|failed|unauthorized|exception/i.test(txt)) {
        this.pushMessage({
          id: `pi-err-${Date.now()}`,
          role: "error",
          title: "Pi 运行错误",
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
      const exitReason = this.lastStderrSnippet
        ? `pi 初始化前已退出 (code=${code ?? "null"}): ${this.lastStderrSnippet}`
        : `pi 退出 (code=${code ?? "null"}, signal=${signal ?? "null"})`;
      this.rejectInit(new Error(exitReason));
      this.rejectAllPendingCommands(new Error(exitReason));
      this.snapshot.exited = true;
      this.snapshot.canInterrupt = false;
      this.turnActive = false;
      this.promptInFlight = false;
      this.abortRequested = false;
      this.pendingAbortedPromptStarts = 0;
      this.activePromptId = null;
      this.latestAbortId = null;
      this.activeAssistantMsg = null;
      this.activeReasoningMsg = null;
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
        this.snapshot.exitError = `pi 退出 (code=${code})`;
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

    this.writeJson({ id: "init-state", type: "get_state" });
    await initReady;
    if (initialPrompt.trim()) {
      await this.sendMessage(initialPrompt.trim());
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

  private rejectAllPendingCommands(err: Error): void {
    for (const [id, waiter] of this.pendingCommands.entries()) {
      this.pendingCommands.delete(id);
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.inflightPromptIds.clear();
    this.abortedPromptIds.clear();
    this.inflightSteerIds.clear();
    this.abortedSteerIds.clear();
    this.handledCommandIds.clear();
    this.pendingAbortedPromptStarts = 0;
    this.activePromptId = null;
    for (const resolve of this.abortedSteerResolvers.values()) {
      resolve();
    }
    this.abortedSteerResolvers.clear();
  }

  private async waitForAbortedSteers(timeoutMs = 5000): Promise<void> {
    if (this.abortedSteerIds.size === 0) return;
    const ids = Array.from(this.abortedSteerIds);
    const waiters = ids.map(
      (id) =>
        new Promise<void>((resolve) => {
          if (!this.abortedSteerIds.has(id)) {
            resolve();
            return;
          }
          const prev = this.abortedSteerResolvers.get(id);
          this.abortedSteerResolvers.set(id, () => {
            prev?.();
            resolve();
          });
        }),
    );
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(waiters),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, timeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (timedOut && this.abortedSteerIds.size > 0) {
      throw new Error("上一条中止中的插话尚未结束，请稍候再发送。");
    }
  }

  private markExitedWithError(errText: string): void {
    this.snapshot.exited = true;
    this.snapshot.canInterrupt = false;
    this.abortRequested = false;
    this.snapshot.state = "error";
    this.snapshot.exitError = errText;
    this.snapshot.updatedAt = Date.now();
    this.approvals.clear();
    this.syncApprovalList();
    this.pushMessage({
      id: `pi-spawn-err-${Date.now()}`,
      role: "error",
      title: "启动失败",
      text: errText,
      timestamp: Date.now(),
    });
    this.callbacks.onUpdate();
  }

  async sendMessage(text: string, ackTimeoutMs = 15_000): Promise<void> {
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
      throw new Error("该 Pi 会话进程已退出或正在关闭，请新建任务。");
    }
    if (this.abortRequested) {
      throw new Error("正在中止上一轮执行，请等待中止完成后再发送。");
    }
    // Check promptInFlight synchronously BEFORE any await so concurrent sends from two tabs
    // never both classify as `prompt` while the first stdin write is still completing (R2-7)
    const isBusy = this.snapshot.canInterrupt || this.promptInFlight;
    if (!isBusy) {
      // Reserve the idle prompt slot immediately before any async queue wait or stdin write (R2-7)
      this.promptInFlight = true;
    }
    let releasedPromptSlot = isBusy;
    const releasePromptSlot = () => {
      if (!releasedPromptSlot) {
        releasedPromptSlot = true;
        this.promptInFlight = false;
      }
    };
    try {
    if (!isBusy) {
      // Wait for any pre-Stop steer still stuck in Pi's async input hook, then flush Pi's queue before sending a fresh prompt (F4)
      if (this.abortedSteerIds.size > 0) {
        await this.waitForAbortedSteers(5000);
        if (this.closing || this.snapshot.exited || this.abortRequested) {
          throw new Error("上一轮中止尚未稳定，请稍候再发送。");
        }
      }
      if (this.needsClearQueueBeforePrompt || this.reabortQueuedCount > 0) {
        const preCqId = `cq-${crypto.randomBytes(4).toString("hex")}`;
        this.latestClearQueueId = preCqId;
        this.needsClearQueueBeforePrompt = false;
        this.reabortQueuedCount = 0;
        this.queuedSteeringCount = this.inflightSteerIds.size;
        this.writeJson({ id: preCqId, type: "clear_queue" });
      }
    }
    const cmdId = `p-${crypto.randomBytes(4).toString("hex")}`;
    // Wait for Pi RPC prompt/steer acceptance ACK so credential or model preflight failures reject before HTTP 200 (F8)
    const ackPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingCommands.delete(cmdId)) {
          this.inflightPromptIds.delete(cmdId);
          this.abortedPromptIds.delete(cmdId);
          if (this.activePromptId === cmdId) this.activePromptId = null;
          this.inflightSteerIds.delete(cmdId);
          const wasAborted = this.abortedSteerIds.delete(cmdId);
          if (wasAborted) {
            const r = this.abortedSteerResolvers.get(cmdId);
            if (r) {
              this.abortedSteerResolvers.delete(cmdId);
              r();
            }
          }
          reject(new Error("Pi 未在超时内确认接收指令，请检查凭据或模型配置。"));
        }
      }, ackTimeoutMs);
      this.pendingCommands.set(cmdId, { resolve, reject, timer });
    });
    // Attach rejection observer immediately so if ackPromise times out while stdin write is backpressured,
    // Node never terminates on an unhandledRejection (R2-1)
    ackPromise.catch(() => {});

    if (isBusy) {
      // Register in-flight steer BEFORE awaiting write confirmation so a concurrent interrupt() on the next
      // tick always sees and marks this steer as aborted (F4)
      this.inflightSteerIds.add(cmdId);
      this.queuedSteeringCount += 1;
    } else {
      // Register in-flight prompt BEFORE awaiting write confirmation so Stop before agent_start tracks it through Pi's async input hook (R2-1/R2-2)
      this.inflightPromptIds.add(cmdId);
      this.activePromptId = cmdId;
      this.reabortQueuedCount = 0;
    }

    const startTurnEndSeq = this.turnEndSeq;
    const writePromise = writeLineConfirmed(
      this.proc.stdin,
      `${JSON.stringify({
        id: cmdId,
        type: isBusy ? "steer" : "prompt",
        message: clean,
      })}\n`,
    );
    // Race stdin write confirmation against ackPromise timeout so a permanently backpressured pipe rejects promptly (R2-1)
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
      if (isBusy) {
        this.inflightSteerIds.delete(cmdId);
        this.abortedSteerIds.delete(cmdId);
        const r = this.abortedSteerResolvers.get(cmdId);
        if (r) {
          this.abortedSteerResolvers.delete(cmdId);
          r();
        }
        this.queuedSteeringCount = Math.max(0, this.queuedSteeringCount - 1);
      } else {
        this.inflightPromptIds.delete(cmdId);
        this.abortedPromptIds.delete(cmdId);
        if (this.activePromptId === cmdId) this.activePromptId = null;
      }
      const pending = this.pendingCommands.get(cmdId);
      if (pending) {
        this.pendingCommands.delete(cmdId);
        clearTimeout(pending.timer);
      }
      throw new Error("无法写入 Pi 输入通道，进程可能已关闭。");
    }

    const wasHandled = this.handledCommandIds.delete(cmdId);
    const alreadySettled = this.turnEndSeq !== startTurnEndSeq && !this.turnActive;
    if (
      !this.abortRequested &&
      !this.abortedPromptIds.has(cmdId) &&
      !this.abortedSteerIds.has(cmdId) &&
      !this.closing &&
      !this.snapshot.exited
    ) {
      if (!this.turnActive && !alreadySettled) {
        this.activeAssistantMsg = null;
        this.activeReasoningMsg = null;
      }
      this.pushMessage({
        id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        role: "user",
        text: clean,
        timestamp: Date.now(),
      });
      // Do not mark extension-handled commands (`disposition: "handled"`) or turns that already completed
      // in an earlier stdout batch (`alreadySettled`) as thinking/interruptible (F3/F5)
      if (!wasHandled && !alreadySettled) {
        if (isBusy || this.activePromptId === cmdId) {
          if (!this.turnActive && this.approvals.size === 0) {
            this.snapshot.state = "thinking";
          }
          this.snapshot.canInterrupt = true;
        }
      } else if (wasHandled && !this.turnActive && (!this.activePromptId || this.activePromptId === cmdId)) {
        this.snapshot.canInterrupt = false;
        this.snapshot.state = this.approvals.size > 0 ? "needs_action" : "idle";
      }
      this.snapshot.updatedAt = Date.now();
      this.callbacks.onUpdate();
    }
    releasePromptSlot();

    try {
      await ackPromise;
    } finally {
      this.handledCommandIds.delete(cmdId);
    }
    } finally {
      releasePromptSlot();
    }
  }

  async interrupt(): Promise<void> {
    if (!this.proc || this.snapshot.exited || !this.snapshot.canInterrupt) return;
    this.abortRequested = true;
    // Mark every in-flight prompt and steer as aborted so an async Pi input hook resolving after abort/clear_queue cannot run unstopped (F4/R2-1)
    for (const id of this.inflightPromptIds) {
      this.abortedPromptIds.add(id);
    }
    for (const id of this.inflightSteerIds) {
      this.abortedSteerIds.add(id);
    }
    this.needsClearQueueBeforePrompt = true;
    if (this.queuedSteeringCount > 0 || this.abortedSteerIds.size > 0) {
      this.reabortQueuedCount = Math.max(
        this.reabortQueuedCount,
        this.queuedSteeringCount,
        this.abortedSteerIds.size,
      );
    }
    const cqId = `cq-${crypto.randomBytes(4).toString("hex")}`;
    this.latestClearQueueId = cqId;
    this.writeJson({ id: cqId, type: "clear_queue" });
    const abId = `ab-${crypto.randomBytes(4).toString("hex")}`;
    this.latestAbortId = abId;
    this.writeJson({ id: abId, type: "abort" });
    this.snapshot.updatedAt = Date.now();
    this.callbacks.onUpdate();
  }

  async respondApproval(
    approvalId: string,
    decisionId: string,
    inputValue?: string,
  ): Promise<{ ok: boolean; message: string }> {
    const rec = this.approvals.get(approvalId);
    if (!rec) {
      return { ok: false, message: "该审批项已处理或过期。" };
    }
    const val = rec.optionValues.get(decisionId);
    if (val === undefined) {
      return { ok: false, message: "无效的审批选项。" };
    }

    let payload: Record<string, unknown>;
    if (rec.method === "confirm") {
      payload = {
        type: "extension_ui_response",
        id: rec.rpcId,
        confirmed: Boolean(val),
      };
    } else if (rec.method === "input" || rec.method === "editor") {
      if (decisionId === "cancel") {
        payload = {
          type: "extension_ui_response",
          id: rec.rpcId,
          cancelled: true,
        };
      } else {
        const finalValue =
          typeof inputValue === "string" ? inputValue : rec.approval.defaultValue ?? "";
        payload = {
          type: "extension_ui_response",
          id: rec.rpcId,
          value: finalValue,
        };
      }
    } else if (decisionId === "cancel") {
      payload = {
        type: "extension_ui_response",
        id: rec.rpcId,
        cancelled: true,
      };
    } else {
      payload = {
        type: "extension_ui_response",
        id: rec.rpcId,
        value: String(val),
      };
    }

    if (this.inFlightApprovals.has(approvalId)) {
      return { ok: false, message: "该确认正在提交，请稍候。" };
    }

    // Await real stream write confirmation (including async Writable/EPIPE errors) BEFORE deleting the pending approval (F5)
    this.inFlightApprovals.add(approvalId);
    let sent = false;
    try {
      sent = await writeLineConfirmed(this.proc?.stdin, `${JSON.stringify(payload)}\n`);
    } finally {
      this.inFlightApprovals.delete(approvalId);
    }
    if (!sent) {
      return {
        ok: false,
        message: "无法写入本机 Pi 进程输入通道，确认未送达，请重试或关闭会话。",
      };
    }

    if (!this.approvals.has(approvalId)) {
      return { ok: true, message: "该确认项已完成。" };
    }
    this.approvals.delete(approvalId);
    this.syncApprovalList();

    const label = rec.approval.options.find((o) => o.id === decisionId)?.label ?? decisionId;
    this.pushMessage({
      id: `ap-res-${Date.now()}`,
      role: "system",
      title: "确认已提交",
      text: `${rec.approval.title}：${label}`,
      timestamp: Date.now(),
    });
    this.snapshot.state = this.approvals.size > 0 ? "needs_action" : "working";
    this.snapshot.updatedAt = Date.now();
    this.callbacks.onApprovalResolved?.(this.snapshot.sessionId, approvalId);
    this.callbacks.onUpdate();
    return { ok: true, message: `已提交：${label}` };
  }

  async close(options?: { force?: boolean }): Promise<void> {
    this.closing = true;
    this.turnActive = false;
    this.rejectInit(new Error("Pi 会话已关闭"));
    const force = Boolean(options?.force);
    for (const rec of this.approvals.values()) {
      this.writeJson({
        type: "extension_ui_response",
        id: rec.rpcId,
        cancelled: true,
      });
    }
    this.approvals.clear();
    this.syncApprovalList();

    const child = this.proc;
    // Always invoke terminateProcessTreeAsync when a child was spawned, even if the leader exited early,
    // so surviving descendants in its POSIX process group or Windows tree are cleaned up (F6).
    if (child) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          this.abortRequested = true;
          this.writeJson({ id: "close-abort", type: "abort" });
        } catch {
          // ignore
        }
      }
      const exited = await terminateProcessTreeAsync(child, {
        graceMs: force ? 600 : 1500,
        forceGraceMs: 1000,
      });
      if (!exited && !force) {
        throw new Error("Pi 子进程未响应终止信号，保留会话以便继续停止或重试关闭。");
      }
    }
    this.snapshot.exited = true;
    this.snapshot.canInterrupt = false;
    this.snapshot.state = "idle";
    this.snapshot.updatedAt = Date.now();
    this.callbacks.onUpdate();
  }

  /** Exposed internally for deterministic event-handling tests. */
  handleEvent(msg: Record<string, unknown>): void {
    const now = Date.now();
    const type = String(msg.type || "");
    this.snapshot.updatedAt = now;

    if (type === "response" && msg.success === true) {
      const cmdId = typeof msg.id === "string" ? msg.id : "";
      const dataObj =
        msg.data && typeof msg.data === "object"
          ? (msg.data as Record<string, unknown>)
          : undefined;
      const isHandled =
        msg.disposition === "handled" || dataObj?.disposition === "handled";
      const wasSteer = cmdId ? this.inflightSteerIds.has(cmdId) : false;
      const wasAbortedPrompt = cmdId ? this.abortedPromptIds.delete(cmdId) : false;
      const ownsActivePrompt = Boolean(cmdId && cmdId === this.activePromptId);
      const waiter = cmdId ? this.pendingCommands.get(cmdId) : undefined;
      if (waiter) {
        this.pendingCommands.delete(cmdId);
        clearTimeout(waiter.timer);
        waiter.resolve();
      }
      if (cmdId) {
        this.inflightPromptIds.delete(cmdId);
        this.inflightSteerIds.delete(cmdId);
        if (isHandled) {
          this.handledCommandIds.add(cmdId);
          if (wasSteer) {
            this.queuedSteeringCount = Math.max(0, this.queuedSteeringCount - 1);
          }
          if (ownsActivePrompt) {
            this.activePromptId = null;
          }
        }
        if (this.abortedSteerIds.delete(cmdId)) {
          const resolveAborted = this.abortedSteerResolvers.get(cmdId);
          if (resolveAborted) {
            this.abortedSteerResolvers.delete(cmdId);
            resolveAborted();
          }
          // Pre-Stop steer resolved its async input hook AFTER Stop and may now be queued in Pi; flush immediately (F4)
          const lateCqId = `cq-${crypto.randomBytes(4).toString("hex")}`;
          this.latestClearQueueId = lateCqId;
          this.needsClearQueueBeforePrompt = true;
          this.reabortQueuedCount = Math.max(this.reabortQueuedCount, 1);
          this.writeJson({ id: lateCqId, type: "clear_queue" });
        }
      }
      if (wasAbortedPrompt && !isHandled) {
        // A normal prompt held in Pi's async input hook resolved AFTER Stop; keep abortRequested armed and reissue abort when its turn starts (R2-1)
        this.abortRequested = true;
        if (!this.turnActive) {
          this.pendingAbortedPromptStarts += 1;
          const lateCqId = `cq-${crypto.randomBytes(4).toString("hex")}`;
          this.latestClearQueueId = lateCqId;
          this.writeJson({ id: lateCqId, type: "clear_queue" });
          const lateAbId = `ab-${crypto.randomBytes(4).toString("hex")}`;
          this.latestAbortId = lateAbId;
          this.writeJson({ id: lateAbId, type: "abort" });
        }
        this.callbacks.onUpdate();
        return;
      }
      if (isHandled && !this.turnActive) {
        // Only settle session-wide interrupt state if this handled response owns the active prompt (or no newer prompt is active/in-flight)
        // and no other aborted prompts/steers are still pending (F3/R2-2)
        const canSettleSession =
          (ownsActivePrompt || (!this.activePromptId && this.inflightPromptIds.size === 0)) &&
          this.abortedPromptIds.size === 0 &&
          this.abortedSteerIds.size === 0 &&
          this.pendingAbortedPromptStarts === 0;
        if (canSettleSession) {
          this.abortRequested = false;
          this.latestAbortId = null;
          this.snapshot.canInterrupt = false;
          if (this.snapshot.state === "thinking" || this.snapshot.state === "working") {
            this.snapshot.state = this.approvals.size > 0 ? "needs_action" : "idle";
          }
          this.callbacks.onUpdate();
        }
        return;
      }
      if (msg.command === "abort") {
        // Clear abortRequested when abort is acknowledged with no active run AND no stopped prompt/steer still pending in Pi's input hook (F3/R2-1)
        if (
          this.abortRequested &&
          !this.turnActive &&
          this.abortedPromptIds.size === 0 &&
          this.abortedSteerIds.size === 0 &&
          this.pendingAbortedPromptStarts === 0 &&
          (!this.latestAbortId || !cmdId || cmdId === this.latestAbortId)
        ) {
          this.abortRequested = false;
          this.latestAbortId = null;
          this.activePromptId = null;
          this.snapshot.canInterrupt = false;
          if (this.snapshot.state === "thinking" || this.snapshot.state === "working") {
            this.snapshot.state = this.approvals.size > 0 ? "needs_action" : "idle";
          }
          this.callbacks.onUpdate();
        }
        return;
      }
      if (msg.command === "clear_queue") {
        // Only reset counters when no pre-Stop steer/prompt is still awaiting Pi's async input hook and this is the latest flush (F4/R2-1)
        if (
          this.abortedSteerIds.size === 0 &&
          this.abortedPromptIds.size === 0 &&
          (!this.latestClearQueueId || cmdId === this.latestClearQueueId)
        ) {
          this.queuedSteeringCount = this.inflightSteerIds.size;
          this.reabortQueuedCount = 0;
          this.needsClearQueueBeforePrompt = false;
        } else {
          this.needsClearQueueBeforePrompt = true;
          this.reabortQueuedCount = Math.max(this.reabortQueuedCount, this.abortedSteerIds.size);
        }
        return;
      }
      if (msg.command === "get_state" && msg.data) {
        const data = msg.data as {
          model?: { id?: string; name?: string };
          sessionId?: string;
          sessionFile?: string;
        };
        if (data.model?.name || data.model?.id) {
          this.snapshot.model = String(data.model.name || data.model.id);
        }
        if (data.sessionFile) {
          this.snapshot.externalId = data.sessionFile;
        } else if (data.sessionId) {
          this.snapshot.externalId = data.sessionId;
        }
        if (msg.id === "init-state") {
          this.resolveInit();
        }
        this.callbacks.onUpdate();
      }
      return;
    }

    if (type === "response" && msg.success === false) {
      const errText = String(msg.error || "Pi 指令执行失败");
      if (msg.id === "init-state") {
        this.rejectInit(new Error(errText));
      }
      const cmdId = typeof msg.id === "string" ? msg.id : "";
      const waiter = cmdId ? this.pendingCommands.get(cmdId) : undefined;
      if (waiter) {
        this.pendingCommands.delete(cmdId);
        clearTimeout(waiter.timer);
        waiter.reject(new Error(errText));
      }
      if (cmdId) {
        this.inflightPromptIds.delete(cmdId);
        this.abortedPromptIds.delete(cmdId);
        if (this.activePromptId === cmdId) this.activePromptId = null;
        const wasSteer = this.inflightSteerIds.delete(cmdId);
        if (wasSteer) {
          this.queuedSteeringCount = Math.max(0, this.queuedSteeringCount - 1);
        }
        if (this.abortedSteerIds.delete(cmdId)) {
          const resolveAborted = this.abortedSteerResolvers.get(cmdId);
          if (resolveAborted) {
            this.abortedSteerResolvers.delete(cmdId);
            resolveAborted();
          }
        }
      }
      if (msg.command === "clear_queue") {
        // Older Pi versions may not implement clear_queue; rely on reabortQueuedCount without surfacing an error card (F4)
        return;
      }
      if (msg.command === "abort") {
        this.abortRequested = false;
        this.latestAbortId = null;
      }
      if (
        msg.command === "prompt" &&
        this.abortRequested &&
        !this.turnActive &&
        this.abortedPromptIds.size === 0 &&
        this.abortedSteerIds.size === 0 &&
        this.pendingAbortedPromptStarts === 0
      ) {
        this.abortRequested = false;
        this.latestAbortId = null;
      }
      this.pushMessage({
        id: `pi-rpc-err-${now}`,
        role: "error",
        title: "RPC 错误",
        text: errText,
        timestamp: now,
      });
      // Do NOT clear canInterrupt or mark terminal error if a follow-up steer/abort failed while the active turn is still running (F5)
      if (!this.turnActive && msg.command !== "steer" && msg.command !== "abort") {
        this.snapshot.state = "error";
        this.snapshot.canInterrupt = false;
      } else if (this.turnActive) {
        this.snapshot.canInterrupt = true;
      }
      this.callbacks.onUpdate();
      return;
    }

    if (type === "agent_start" || type === "turn_start") {
      this.turnActive = true;
      this.snapshot.canInterrupt = true;
      if (type === "agent_start" && this.pendingAbortedPromptStarts > 0) {
        this.pendingAbortedPromptStarts -= 1;
        this.abortRequested = true;
      }
      if (this.abortRequested || (type === "agent_start" && this.reabortQueuedCount > 0)) {
        if (!this.abortRequested && type === "agent_start" && this.reabortQueuedCount > 0) {
          this.reabortQueuedCount -= 1;
          this.queuedSteeringCount = Math.max(0, this.queuedSteeringCount - 1);
          this.abortRequested = true;
        }
        // Re-issue clear_queue + abort if a previously stopped prompt or queued steering turn starts after Stop (F4/R2-1)
        const reCqId = `cq-${crypto.randomBytes(4).toString("hex")}`;
        this.latestClearQueueId = reCqId;
        this.writeJson({ id: reCqId, type: "clear_queue" });
        const reAbId = `ab-${crypto.randomBytes(4).toString("hex")}`;
        this.latestAbortId = reAbId;
        this.writeJson({ id: reAbId, type: "abort" });
      } else if (this.approvals.size === 0) {
        this.snapshot.state = "thinking";
      }
      this.callbacks.onUpdate();
      return;
    }

    if (type === "message_update") {
      const usage = msg.usage as { totalTokens?: number } | undefined;
      if (usage?.totalTokens && usage.totalTokens > 0) {
        this.snapshot.tokensUsed = Math.max(this.snapshot.tokensUsed, usage.totalTokens);
      }
      const ev = (msg.assistantMessageEvent ?? {}) as Record<string, unknown>;
      const evType = String(ev.type || "");

      if (evType === "thinking_delta" && typeof ev.delta === "string") {
        if (!this.activeReasoningMsg) {
          this.activeReasoningMsg = {
            id: `think-${now}-${Math.random().toString(36).slice(2, 5)}`,
            role: "reasoning",
            title: "思考过程",
            text: "",
            timestamp: now,
            streaming: true,
          };
          this.pushMessage(this.activeReasoningMsg);
        }
        this.activeReasoningMsg.text = (this.activeReasoningMsg.text + ev.delta).slice(-1200);
        if (this.approvals.size === 0) this.snapshot.state = "thinking";
        this.callbacks.onUpdate();
      } else if (evType === "thinking_end") {
        if (this.activeReasoningMsg) {
          this.activeReasoningMsg.streaming = false;
          this.activeReasoningMsg = null;
        }
        this.callbacks.onUpdate();
      } else if (evType === "text_delta" && typeof ev.delta === "string") {
        if (!this.activeAssistantMsg) {
          this.activeAssistantMsg = {
            id: `asst-${now}-${Math.random().toString(36).slice(2, 5)}`,
            role: "assistant",
            text: "",
            timestamp: now,
            streaming: true,
          };
          this.pushMessage(this.activeAssistantMsg);
        }
        this.activeAssistantMsg.text += ev.delta;
        if (this.approvals.size === 0) this.snapshot.state = "working";
        this.callbacks.onUpdate();
      } else if (evType === "text_end") {
        if (this.activeAssistantMsg) {
          this.activeAssistantMsg.streaming = false;
          this.activeAssistantMsg = null;
        }
        this.callbacks.onUpdate();
      }
      return;
    }

    if (type === "tool_execution_start") {
      const tid = String(msg.toolCallId || `pi-tool-${now}`);
      const toolName = String(msg.toolName || "tool");
      const argsObj = (msg.args ?? {}) as Record<string, unknown>;
      const arg = argsObj.command || argsObj.path || argsObj.file_path || argsObj.pattern || "";
      const toolMsg: ManagedMessage = {
        id: tid,
        role: "tool",
        toolName,
        title: `调用 ${toolName}`,
        text: typeof arg === "string" && arg ? arg : JSON.stringify(argsObj).slice(0, 300),
        toolStatus: "running",
        timestamp: now,
        streaming: true,
      };
      this.toolMsgs.set(tid, toolMsg);
      this.pushMessage(toolMsg);
      if (this.approvals.size === 0) this.snapshot.state = "tool";
      this.callbacks.onUpdate();
      return;
    }

    if (type === "tool_execution_end") {
      const tid = String(msg.toolCallId || "");
      const existing = this.toolMsgs.get(tid);
      if (existing) {
        existing.streaming = false;
        existing.toolStatus = msg.isError ? "failed" : "completed";
        const resultObj = msg.result as { content?: Array<{ text?: string }> } | string | undefined;
        const out =
          typeof resultObj === "string"
            ? resultObj
            : Array.isArray(resultObj?.content)
              ? resultObj.content.map((c) => c.text || "").join("\n")
              : "";
        if (out.trim()) {
          existing.text = `${existing.text}\n---\n${out.trim().slice(0, 600)}`;
        }
        this.callbacks.onUpdate();
      }
      return;
    }

    if (type === "extension_ui_request") {
      const rpcId = String(msg.id || "");
      const method = String(msg.method || "");
      if (!rpcId) return;

      if (method === "confirm" || method === "select" || method === "input" || method === "editor") {
        const approvalId = `ap-${crypto.randomBytes(5).toString("hex")}`;
        const options: ApprovalDecisionOption[] = [];
        const optionValues = new Map<string, string | boolean>();

        if (method === "confirm") {
          options.push(
            { id: "yes", label: "允许", style: "primary" },
            { id: "no", label: "拒绝", style: "danger" },
          );
          optionValues.set("yes", true);
          optionValues.set("no", false);
        } else if (method === "select") {
          // Expose all runtime-declared select options without truncating
          const choices = Array.isArray(msg.options) ? msg.options.map(String) : [];
          choices.forEach((choice, idx) => {
            const key = `opt_${idx}`;
            options.push({ id: key, label: choice, style: idx === 0 ? "primary" : "secondary" });
            optionValues.set(key, choice);
          });
          if (options.length === 0) {
            options.push({ id: "cancel", label: "取消", style: "danger" });
            optionValues.set("cancel", "cancel");
          }
        } else {
          options.push(
            { id: "submit", label: "提交", style: "primary" },
            { id: "cancel", label: "取消", style: "danger" },
          );
          optionValues.set("submit", "submit");
          optionValues.set("cancel", "cancel");
        }

        const approval: PendingApproval = {
          id: approvalId,
          sessionId: this.snapshot.sessionId,
          provider: "pi-durable",
          kind:
            method === "confirm"
              ? "tool"
              : method === "select"
                ? "question"
                : "input",
          title: String(
            msg.title ||
              (method === "editor"
                ? "Pi 请求编辑文本"
                : method === "input"
                  ? "Pi 请求输入内容"
                  : "Pi 请求确认"),
          ),
          detail: String(
            msg.message ||
              msg.title ||
              (method === "input" || method === "editor" ? "请填写内容后提交" : "请确认下一步操作"),
          ),
          cwd: this.snapshot.cwd,
          inputPlaceholder: typeof msg.placeholder === "string" ? msg.placeholder : undefined,
          inputMultiline: method === "editor" ? true : undefined,
          defaultValue:
            typeof msg.prefill === "string"
              ? msg.prefill
              : typeof msg.defaultValue === "string"
                ? msg.defaultValue
                : undefined,
          createdAt: now,
          options,
        };
        this.approvals.set(approvalId, { rpcId, method, approval, optionValues });
        this.syncApprovalList();
        this.snapshot.state = "needs_action";
        this.callbacks.onApprovalRequested?.(approval);
        this.callbacks.onUpdate();
      }
      return;
    }

    if (type === "agent_end") {
      this.turnActive = false;
      this.turnEndSeq += 1;
      this.activeAssistantMsg = null;
      this.activeReasoningMsg = null;
      if (this.inflightPromptIds.size === 0) {
        this.activePromptId = null;
      }
      // Clear any timed-out/orphaned extension UI prompts when the agent turn ends (F6)
      if (this.approvals.size > 0) {
        for (const apId of this.approvals.keys()) {
          this.callbacks.onApprovalResolved?.(this.snapshot.sessionId, apId);
        }
        this.approvals.clear();
        this.syncApprovalList();
      }
      for (const m of this.snapshot.messages) {
        if (m.streaming) m.streaming = false;
      }
      this.snapshot.canInterrupt = false;
      const endMessages = Array.isArray(msg.messages)
        ? (msg.messages as Array<Record<string, unknown>>)
        : [];
      const lastAsst = [...endMessages].reverse().find((m) => m && m.role === "assistant");
      const abortedByPayload = lastAsst?.stopReason === "aborted";
      const failedByPayload =
        lastAsst?.stopReason === "error" ||
        Boolean(lastAsst?.errorMessage) ||
        Boolean(msg.error) ||
        msg.isError === true;
      const hasPendingAbortedPrompt =
        this.abortedPromptIds.size > 0 || this.pendingAbortedPromptStarts > 0;
      if (this.abortRequested || abortedByPayload) {
        this.abortRequested = hasPendingAbortedPrompt;
        if (!hasPendingAbortedPrompt) this.latestAbortId = null;
        this.snapshot.state = "idle";
      } else if (failedByPayload || this.snapshot.state === "error") {
        this.abortRequested = hasPendingAbortedPrompt;
        if (!hasPendingAbortedPrompt) this.latestAbortId = null;
        this.queuedSteeringCount = 0;
        this.reabortQueuedCount = 0;
        this.snapshot.state = "error";
        const errMsg =
          typeof lastAsst?.errorMessage === "string" && lastAsst.errorMessage.trim()
            ? lastAsst.errorMessage.trim()
            : typeof msg.error === "string" && msg.error.trim()
              ? msg.error.trim()
              : "";
        if (errMsg) {
          this.pushMessage({
            id: `pi-end-err-${now}`,
            role: "error",
            title: "Pi 执行失败",
            text: errMsg.slice(0, 600),
            timestamp: now,
          });
        }
      } else {
        this.queuedSteeringCount = Math.max(0, this.queuedSteeringCount - 1);
        this.reabortQueuedCount = 0;
        this.snapshot.completedTasks += 1;
        this.snapshot.state = "complete";
      }
      // Always refresh latestDiff (clears stale patch when tree becomes clean)
      this.snapshot.latestDiff = this.onCaptureDiff(this.snapshot.cwd);
      this.callbacks.onUpdate();
    }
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
