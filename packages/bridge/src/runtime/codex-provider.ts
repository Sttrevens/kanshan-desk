import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import {
  sanitizeProjectName,
  type ManagedPermissionMode,
} from "../../../shared/src/index.ts";
import { resolveExecutable } from "./providers-probe.ts";
import type {
  ApprovalDecisionOption,
  ManagedEventCallbacks,
  ManagedMessage,
  ManagedSessionDriver,
  ManagedSessionSnapshot,
  PendingApproval,
  StartManagedSessionInput,
} from "./types.ts";

interface PendingRpcCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface CodexPendingApprovalRecord {
  rpcId: string | number;
  method: string;
  approval: PendingApproval;
  decisionPayloads: Map<string, unknown>;
}

function mapCodexPolicy(mode: ManagedPermissionMode): {
  sandbox: "read-only" | "workspace-write";
  approvalPolicy: "untrusted" | "on-request";
} {
  if (mode === "read-only") {
    return { sandbox: "read-only", approvalPolicy: "on-request" };
  }
  if (mode === "workspace-write") {
    return { sandbox: "workspace-write", approvalPolicy: "on-request" };
  }
  return { sandbox: "workspace-write", approvalPolicy: "untrusted" };
}

function buildCodexApprovalOptions(
  method: string,
  params: Record<string, unknown>,
): { options: ApprovalDecisionOption[]; payloads: Map<string, unknown> } {
  const options: ApprovalDecisionOption[] = [];
  const payloads = new Map<string, unknown>();
  const avail = Array.isArray(params.availableDecisions) ? params.availableDecisions : null;

  if (avail && avail.length > 0) {
    let idx = 0;
    for (const entry of avail) {
      if (entry === "accept") {
        options.push({ id: "accept", label: "允许本次", style: "primary" });
        payloads.set("accept", "accept");
      } else if (entry === "acceptForSession") {
        options.push({ id: "acceptForSession", label: "本会话允许", style: "secondary" });
        payloads.set("acceptForSession", "acceptForSession");
      } else if (entry && typeof entry === "object" && "acceptWithExecpolicyAmendment" in entry) {
        const key = `amend_${idx++}`;
        options.push({ id: key, label: "允许并记住此类命令", style: "secondary" });
        payloads.set(key, entry);
      } else if (entry === "decline") {
        options.push({ id: "decline", label: "拒绝并继续", style: "danger" });
        payloads.set("decline", "decline");
      } else if (entry === "cancel") {
        options.push({ id: "cancel", label: "拒绝并中止", style: "danger" });
        payloads.set("cancel", "cancel");
      }
    }
  }

  if (options.length === 0) {
    if (method === "item/permissions/requestApproval") {
      options.push(
        { id: "turn", label: "本轮允许", style: "primary" },
        { id: "session", label: "本会话允许", style: "secondary" },
        { id: "deny", label: "拒绝", style: "danger" },
      );
      payloads.set("turn", { scope: "turn", permissions: params.permissions ?? {} });
      payloads.set("session", { scope: "session", permissions: params.permissions ?? {} });
      payloads.set("deny", { scope: "turn", permissions: {} });
    } else {
      options.push(
        { id: "accept", label: "允许本次", style: "primary" },
        { id: "acceptForSession", label: "本会话允许", style: "secondary" },
        { id: "decline", label: "拒绝并继续", style: "danger" },
        { id: "cancel", label: "拒绝并中止", style: "danger" },
      );
      payloads.set("accept", "accept");
      payloads.set("acceptForSession", "acceptForSession");
      payloads.set("decline", "decline");
      payloads.set("cancel", "cancel");
    }
  }
  return { options, payloads };
}

/**
 * Shared persistent `codex app-server` JSON-RPC host multiplexing managed Codex threads.
 */
export class CodexAppServerHost {
  private proc: ChildProcess | null = null;
  private initPromise: Promise<void> | null = null;
  private nextRpcId = 1;
  private stdoutBuf = "";
  private readonly pendingCalls = new Map<number, PendingRpcCall>();
  private readonly threadHandlers = new Map<
    string,
    {
      onNotification: (method: string, params: Record<string, unknown>) => void;
      onServerRequest: (id: string | number, method: string, params: Record<string, unknown>) => void;
      onHostClosed: (reason: string) => void;
    }
  >();

  registerThread(
    threadId: string,
    handler: {
      onNotification: (method: string, params: Record<string, unknown>) => void;
      onServerRequest: (id: string | number, method: string, params: Record<string, unknown>) => void;
      onHostClosed: (reason: string) => void;
    },
  ): void {
    this.threadHandlers.set(threadId, handler);
  }

  unregisterThread(threadId: string): void {
    this.threadHandlers.delete(threadId);
  }

  async ensureStarted(): Promise<void> {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null && this.initPromise) {
      return this.initPromise;
    }
    const bin = resolveExecutable("codex");
    if (!bin) {
      throw new Error("本机未检测到 codex 命令，无法启动 Codex 托管会话。");
    }

    const child = spawn(bin, ["app-server"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });
    this.proc = child;
    this.stdoutBuf = "";

    child.stdout?.on("data", (chunk: Buffer) => {
      this.stdoutBuf += chunk.toString("utf8");
      const lines = this.stdoutBuf.split("\n");
      this.stdoutBuf = lines.pop() ?? "";
      for (const raw of lines) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed) as Record<string, unknown>;
          this.handleMessage(msg);
        } catch {
          // ignore non-JSON line
        }
      }
    });

    child.on("exit", (code, signal) => {
      const reason = `codex app-server 已退出 (code=${code ?? "null"}, signal=${signal ?? "null"})`;
      for (const call of this.pendingCalls.values()) {
        clearTimeout(call.timer);
        call.reject(new Error(reason));
      }
      this.pendingCalls.clear();
      for (const handler of this.threadHandlers.values()) {
        handler.onHostClosed(reason);
      }
      if (this.proc === child) {
        this.proc = null;
        this.initPromise = null;
      }
    });

    this.initPromise = (async () => {
      await this.request("initialize", {
        clientInfo: { name: "kanshan-desk", version: "1.1.0" },
        capabilities: {},
      });
      this.notify("initialized");
    })();

    return this.initPromise;
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const hasId = msg.id !== undefined && msg.id !== null;
    const method = typeof msg.method === "string" ? msg.method : null;

    // 1. JSON-RPC response to one of our client requests
    if (hasId && !method) {
      const idNum = Number(msg.id);
      const pending = this.pendingCalls.get(idNum);
      if (!pending) return;
      this.pendingCalls.delete(idNum);
      clearTimeout(pending.timer);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as { message?: string };
        pending.reject(new Error(errObj.message || "Codex RPC 调用失败"));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Server-initiated request (e.g. approval prompt!)
    if (hasId && method) {
      const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;
      const threadId = typeof params.threadId === "string" ? params.threadId : "";
      const handler = this.threadHandlers.get(threadId);
      if (handler) {
        handler.onServerRequest(msg.id as string | number, method, params);
      } else {
        // Safely decline orphaned approval requests so server never hangs
        this.reply(msg.id as string | number, { decision: "decline" });
      }
      return;
    }

    // 3. Server notification
    if (method) {
      const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;
      const threadId =
        typeof params.threadId === "string"
          ? params.threadId
          : typeof (params.thread as Record<string, unknown> | undefined)?.id === "string"
            ? String((params.thread as Record<string, unknown>).id)
            : "";
      if (threadId) {
        this.threadHandlers.get(threadId)?.onNotification(method, params);
      }
    }
  }

  request(method: string, params: Record<string, unknown>, timeoutMs = 20_000): Promise<unknown> {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      return Promise.reject(new Error("codex app-server 未运行"));
    }
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(id);
        reject(new Error(`Codex RPC 超时：${method}`));
      }, timeoutMs);
      this.pendingCalls.set(id, { resolve, reject, timer });
      this.proc!.stdin!.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) return;
    const payload = params ? { method, params } : { method };
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  reply(id: string | number, result: Record<string, unknown>): void {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) return;
    this.proc.stdin.write(`${JSON.stringify({ id, result })}\n`);
  }

  shutdown(): void {
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    this.proc = null;
    this.initPromise = null;
    this.threadHandlers.clear();
  }
}

export class CodexManagedSession implements ManagedSessionDriver {
  readonly snapshot: ManagedSessionSnapshot;
  private readonly host: CodexAppServerHost;
  private readonly callbacks: ManagedEventCallbacks;
  private readonly onCaptureDiff: (cwd: string) => string | undefined;
  private threadId = "";
  private readonly itemMessages = new Map<string, ManagedMessage>();
  private readonly approvals = new Map<string, CodexPendingApprovalRecord>();

  constructor(
    host: CodexAppServerHost,
    input: StartManagedSessionInput,
    gitBranch: string | undefined,
    callbacks: ManagedEventCallbacks,
    onCaptureDiff: (cwd: string) => string | undefined,
  ) {
    this.host = host;
    this.callbacks = callbacks;
    this.onCaptureDiff = onCaptureDiff;
    const now = Date.now();
    const shortId = crypto.randomBytes(6).toString("hex");
    const projectName = sanitizeProjectName(input.cwd || path.basename(process.cwd()));
    this.snapshot = {
      sessionId: `managed:codex:${shortId}`,
      externalId: input.externalId,
      provider: "codex",
      title: (input.title || input.prompt).trim().slice(0, 42) || `${projectName} Codex`,
      cwd: input.cwd,
      projectName,
      gitBranch,
      state: "thinking",
      permissionMode: input.permissionMode ?? "ask",
      model: "codex",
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
    await this.host.ensureStarted();
    const { sandbox, approvalPolicy } = mapCodexPolicy(this.snapshot.permissionMode);

    let threadResult: Record<string, unknown>;
    if (this.snapshot.externalId) {
      threadResult = (await this.host.request("thread/resume", {
        threadId: this.snapshot.externalId,
        cwd: this.snapshot.cwd,
        sandbox,
        approvalPolicy,
      })) as Record<string, unknown>;
    } else {
      threadResult = (await this.host.request("thread/start", {
        cwd: this.snapshot.cwd,
        sandbox,
        approvalPolicy,
      })) as Record<string, unknown>;
    }

    const threadObj = (threadResult.thread ?? {}) as Record<string, unknown>;
    const tid = String(threadObj.id || this.snapshot.externalId || "").trim();
    if (!tid) {
      throw new Error("Codex 未返回有效的 threadId。");
    }
    this.threadId = tid;
    this.snapshot.externalId = tid;
    if (typeof threadObj.model === "string" && threadObj.model) {
      this.snapshot.model = threadObj.model;
    }

    this.host.registerThread(tid, {
      onNotification: (method, params) => this.handleNotification(method, params),
      onServerRequest: (id, method, params) => this.handleServerRequest(id, method, params),
      onHostClosed: (reason) => {
        this.snapshot.exited = true;
        this.snapshot.canInterrupt = false;
        this.snapshot.state = "error";
        this.snapshot.exitError = reason;
        this.snapshot.updatedAt = Date.now();
        this.approvals.clear();
        this.syncApprovalList();
        this.pushMessage({
          id: `err-${Date.now()}`,
          role: "error",
          title: "进程断开",
          text: reason,
          timestamp: Date.now(),
        });
        this.callbacks.onUpdate();
      },
    });

    if (initialPrompt.trim()) {
      await this.sendMessage(initialPrompt.trim());
    }
  }

  async sendMessage(text: string): Promise<void> {
    const clean = text.trim();
    if (!clean) return;
    if (this.snapshot.exited || !this.threadId) {
      throw new Error("该 Codex 会话已关闭，请新建任务。");
    }
    const { approvalPolicy } = mapCodexPolicy(this.snapshot.permissionMode);
    this.pushMessage({
      id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      role: "user",
      text: clean,
      timestamp: Date.now(),
    });
    this.snapshot.state = "thinking";
    this.snapshot.canInterrupt = true;
    this.snapshot.updatedAt = Date.now();
    this.callbacks.onUpdate();

    const res = (await this.host.request("turn/start", {
      threadId: this.threadId,
      cwd: this.snapshot.cwd,
      approvalPolicy,
      input: [{ type: "text", text: clean }],
    })) as { turn?: { id?: string } };
    if (res?.turn?.id) {
      this.snapshot.activeTurnId = res.turn.id;
      this.callbacks.onUpdate();
    }
  }

  async interrupt(): Promise<void> {
    if (!this.threadId || !this.snapshot.activeTurnId) return;
    try {
      await this.host.request("turn/interrupt", {
        threadId: this.threadId,
        turnId: this.snapshot.activeTurnId,
      });
    } catch {
      // ignore if already finished
    }
    this.snapshot.canInterrupt = false;
    this.snapshot.state = "idle";
    this.snapshot.updatedAt = Date.now();
    this.callbacks.onUpdate();
  }

  async respondApproval(
    approvalId: string,
    decisionId: string,
  ): Promise<{ ok: boolean; message: string }> {
    const rec = this.approvals.get(approvalId);
    if (!rec) {
      return { ok: false, message: "该审批项已处理或过期。" };
    }
    const payload = rec.decisionPayloads.get(decisionId);
    if (payload === undefined) {
      return { ok: false, message: "无效的审批选项。" };
    }
    this.approvals.delete(approvalId);
    this.syncApprovalList();

    if (rec.method === "item/permissions/requestApproval") {
      this.host.reply(rec.rpcId, payload as Record<string, unknown>);
    } else {
      this.host.reply(rec.rpcId, { decision: payload });
    }

    const chosenLabel = rec.approval.options.find((o) => o.id === decisionId)?.label ?? decisionId;
    this.pushMessage({
      id: `ap-res-${Date.now()}`,
      role: "system",
      title: "审批已处理",
      text: `${rec.approval.title}：${chosenLabel}`,
      timestamp: Date.now(),
    });
    this.snapshot.state = this.approvals.size > 0 ? "needs_action" : "working";
    this.snapshot.updatedAt = Date.now();
    this.callbacks.onApprovalResolved?.(this.snapshot.sessionId, approvalId);
    this.callbacks.onUpdate();
    return { ok: true, message: `已提交审批：${chosenLabel}` };
  }

  async close(): Promise<void> {
    if (this.snapshot.activeTurnId) {
      await this.interrupt().catch(() => {});
    }
    for (const rec of this.approvals.values()) {
      this.host.reply(rec.rpcId, { decision: "cancel" });
    }
    this.approvals.clear();
    this.syncApprovalList();
    if (this.threadId) {
      this.host.unregisterThread(this.threadId);
    }
    this.snapshot.exited = true;
    this.snapshot.canInterrupt = false;
    this.snapshot.state = "idle";
    this.snapshot.updatedAt = Date.now();
    this.callbacks.onUpdate();
  }

  private handleServerRequest(
    rpcId: string | number,
    method: string,
    params: Record<string, unknown>,
  ): void {
    const approvalId = `ap-${crypto.randomBytes(5).toString("hex")}`;
    const { options, payloads } = buildCodexApprovalOptions(method, params);

    let kind: PendingApproval["kind"] = "tool";
    let title = "需要确认操作";
    let detail = String(params.reason || "");
    let command: string | undefined;

    if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") {
      kind = "command";
      title = "请求执行终端命令";
      command = typeof params.command === "string" ? params.command : undefined;
      detail = [command, typeof params.reason === "string" ? params.reason : ""]
        .filter(Boolean)
        .join("\n");
    } else if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") {
      kind = "file_change";
      title = "请求写入文件改动";
      detail =
        String(params.reason || "") ||
        (typeof params.grantRoot === "string" ? `目录：${params.grantRoot}` : "准备应用代码补丁");
    } else if (method === "item/permissions/requestApproval") {
      kind = "tool";
      title = "请求扩展权限";
      detail = String(params.reason || "请求额外目录或网络权限");
    }

    const approval: PendingApproval = {
      id: approvalId,
      sessionId: this.snapshot.sessionId,
      provider: "codex",
      kind,
      title,
      detail: detail || title,
      command,
      cwd: typeof params.cwd === "string" ? params.cwd : this.snapshot.cwd,
      createdAt: Date.now(),
      options,
    };

    this.approvals.set(approvalId, { rpcId, method, approval, decisionPayloads: payloads });
    this.syncApprovalList();
    this.snapshot.state = "needs_action";
    this.snapshot.updatedAt = Date.now();
    this.callbacks.onApprovalRequested?.(approval);
    this.callbacks.onUpdate();
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    const now = Date.now();
    this.snapshot.updatedAt = now;

    if (method === "turn/started") {
      const turn = params.turn as { id?: string } | undefined;
      if (turn?.id) this.snapshot.activeTurnId = turn.id;
      this.snapshot.canInterrupt = true;
      if (this.approvals.size === 0) this.snapshot.state = "thinking";
      this.callbacks.onUpdate();
      return;
    }

    if (method === "item/started") {
      const item = (params.item ?? {}) as Record<string, unknown>;
      const itemId = String(item.id || `item-${now}`);
      const itemType = String(item.type || "");
      if (itemType === "agentMessage") {
        const msg: ManagedMessage = {
          id: itemId,
          role: "assistant",
          text: typeof item.text === "string" ? item.text : "",
          timestamp: now,
          streaming: true,
        };
        this.itemMessages.set(itemId, msg);
        this.pushMessage(msg);
        if (this.approvals.size === 0) this.snapshot.state = "working";
      } else if (itemType === "commandExecution") {
        const cmd = String(item.command || "");
        const msg: ManagedMessage = {
          id: itemId,
          role: "tool",
          toolName: "shell",
          title: "执行命令",
          text: cmd,
          toolStatus: "running",
          timestamp: now,
          streaming: true,
        };
        this.itemMessages.set(itemId, msg);
        this.pushMessage(msg);
        if (this.approvals.size === 0) this.snapshot.state = "tool";
      } else if (itemType === "fileChange") {
        const msg: ManagedMessage = {
          id: itemId,
          role: "tool",
          toolName: "edit",
          title: "修改文件",
          text: "正在准备代码变更",
          toolStatus: "running",
          timestamp: now,
          streaming: true,
        };
        this.itemMessages.set(itemId, msg);
        this.pushMessage(msg);
        if (this.approvals.size === 0) this.snapshot.state = "tool";
      } else if (itemType === "reasoning") {
        const msg: ManagedMessage = {
          id: itemId,
          role: "reasoning",
          title: "思考中",
          text: "",
          timestamp: now,
          streaming: true,
        };
        this.itemMessages.set(itemId, msg);
        this.pushMessage(msg);
        if (this.approvals.size === 0) this.snapshot.state = "thinking";
      }
      this.callbacks.onUpdate();
      return;
    }

    if (method === "item/agentMessage/delta") {
      const itemId = String(params.itemId || "");
      const delta = String(params.delta || "");
      let msg = this.itemMessages.get(itemId);
      if (!msg && itemId) {
        msg = { id: itemId, role: "assistant", text: "", timestamp: now, streaming: true };
        this.itemMessages.set(itemId, msg);
        this.pushMessage(msg);
      }
      if (msg && delta) {
        msg.text += delta;
        msg.streaming = true;
        if (this.approvals.size === 0) this.snapshot.state = "working";
        this.callbacks.onUpdate();
      }
      return;
    }

    if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
      const itemId = String(params.itemId || "");
      const delta = String(params.delta || "");
      const msg = this.itemMessages.get(itemId);
      if (msg && delta) {
        msg.text = (msg.text + delta).slice(-1200);
        if (this.approvals.size === 0) this.snapshot.state = "thinking";
        this.callbacks.onUpdate();
      }
      return;
    }

    if (method === "item/commandExecution/outputDelta") {
      const itemId = String(params.itemId || "");
      const delta = String(params.delta || "");
      const msg = this.itemMessages.get(itemId);
      if (msg && delta) {
        const nextText = msg.text.includes("\n---\n")
          ? `${msg.text}${delta}`
          : `${msg.text}\n---\n${delta}`;
        msg.text = nextText.slice(-1600);
        this.callbacks.onUpdate();
      }
      return;
    }

    if (method === "item/completed") {
      const item = (params.item ?? {}) as Record<string, unknown>;
      const itemId = String(item.id || "");
      const msg = this.itemMessages.get(itemId);
      if (msg) {
        msg.streaming = false;
        if (item.type === "agentMessage" && typeof item.text === "string" && item.text) {
          msg.text = item.text;
        } else if (item.type === "commandExecution") {
          const st = String(item.status || "");
          msg.toolStatus = st === "failed" ? "failed" : st === "declined" ? "declined" : "completed";
          const out = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput.trim() : "";
          const cmd = String(item.command || "");
          if (out) {
            msg.text = `${cmd}\n---\n${out.slice(-1200)}`;
          }
        } else if (item.type === "fileChange") {
          const st = String(item.status || "");
          msg.toolStatus = st === "failed" ? "failed" : st === "declined" ? "declined" : "completed";
          const changes = Array.isArray(item.changes) ? item.changes : [];
          const paths = changes
            .map((c: unknown) => (c && typeof c === "object" ? String((c as Record<string, unknown>).path || "") : ""))
            .filter(Boolean);
          if (paths.length > 0) {
            msg.text = paths.map((p) => `• ${p}`).join("\n");
          }
        }
        this.callbacks.onUpdate();
      }
      return;
    }

    if (method === "turn/diff/updated") {
      const diff = typeof params.diff === "string" ? params.diff : "";
      if (diff.trim()) {
        this.snapshot.latestDiff = diff.slice(0, 28_000);
        this.callbacks.onUpdate();
      }
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      const usage = params.tokenUsage as { total?: { totalTokens?: number } } | undefined;
      const total = Number(usage?.total?.totalTokens);
      if (Number.isFinite(total) && total > 0) {
        this.snapshot.tokensUsed = Math.max(this.snapshot.tokensUsed, total);
        this.callbacks.onUpdate();
      }
      return;
    }

    if (method === "turn/completed") {
      const turn = (params.turn ?? {}) as { status?: string; error?: { message?: string } | null };
      for (const m of this.snapshot.messages) {
        if (m.streaming) m.streaming = false;
      }
      this.snapshot.activeTurnId = undefined;
      this.snapshot.canInterrupt = false;
      if (turn.status === "failed" || turn.error?.message) {
        this.snapshot.state = "error";
        if (turn.error?.message) {
          this.pushMessage({
            id: `turn-err-${now}`,
            role: "error",
            title: "本轮失败",
            text: turn.error.message,
            timestamp: now,
          });
        }
      } else if (turn.status === "interrupted") {
        this.snapshot.state = "idle";
      } else {
        this.snapshot.completedTasks += 1;
        this.snapshot.state = "complete";
      }
      if (!this.snapshot.latestDiff) {
        const captured = this.onCaptureDiff(this.snapshot.cwd);
        if (captured) this.snapshot.latestDiff = captured;
      }
      this.callbacks.onUpdate();
      return;
    }

    if (method === "error") {
      const errObj = params.error as { message?: string } | undefined;
      const errText = errObj?.message || String(params.message || "Codex 执行报错");
      this.snapshot.state = "error";
      this.pushMessage({
        id: `err-${now}`,
        role: "error",
        title: "执行错误",
        text: errText,
        timestamp: now,
      });
      this.callbacks.onUpdate();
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
