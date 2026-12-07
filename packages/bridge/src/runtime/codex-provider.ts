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

interface ElicitationPropSchema {
  type?: string;
  title?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  enumNames?: string[];
  oneOf?: Array<{ const?: unknown; title?: string }>;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
}

interface ElicitationSchema {
  type?: string;
  properties?: Record<string, ElicitationPropSchema>;
  required?: string[];
}

interface CodexUserInputQuestion {
  id: string;
  header: string;
  question: string;
  isOther?: boolean;
  isSecret?: boolean;
  options?: Array<{ label: string; description?: string }> | null;
}

interface CodexPendingApprovalRecord {
  rpcId: string | number;
  method: string;
  approval: PendingApproval;
  decisionPayloads: Map<string, unknown>;
  elicitationMode?: string;
  elicitationSchema?: ElicitationSchema;
  elicitationSingleField?: string;
  userInputQuestions?: CodexUserInputQuestion[];
}

function parseUserInputQuestions(raw: unknown): CodexUserInputQuestion[] {
  if (!Array.isArray(raw)) return [];
  const out: CodexUserInputQuestion[] = [];
  for (let i = 0; i < raw.length; i++) {
    const q = raw[i];
    if (!q || typeof q !== "object") continue;
    const obj = q as Record<string, unknown>;
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `q_${i}`;
    const header = typeof obj.header === "string" ? obj.header.trim() : "";
    const question = typeof obj.question === "string" ? obj.question.trim() : "";
    const rawOpts = Array.isArray(obj.options) ? obj.options : null;
    const options = rawOpts
      ? rawOpts
          .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
          .map((o) => ({
            label: String(o.label ?? "").trim(),
            description: typeof o.description === "string" ? o.description.trim() : undefined,
          }))
          .filter((o) => o.label.length > 0)
      : null;
    out.push({
      id,
      header,
      question,
      isOther: Boolean(obj.isOther),
      isSecret: Boolean(obj.isSecret),
      options: options && options.length > 0 ? options : null,
    });
  }
  return out;
}

function getAllowedValues(prop: ElicitationPropSchema): unknown[] | undefined {
  if (Array.isArray(prop.enum) && prop.enum.length > 0) return prop.enum;
  if (Array.isArray(prop.oneOf) && prop.oneOf.length > 0) {
    const vals = prop.oneOf.filter((o) => o && "const" in o).map((o) => o.const);
    if (vals.length > 0) return vals;
  }
  return undefined;
}

function describeElicitationSchema(requestedSchema: unknown): {
  defaultValue: string;
  schemaSummary: string;
  singleField?: string;
  schema?: ElicitationSchema;
} {
  if (!requestedSchema || typeof requestedSchema !== "object") {
    return { defaultValue: "{}", schemaSummary: "" };
  }
  const schema = requestedSchema as ElicitationSchema;
  const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
  const keys = Object.keys(props);
  const template: Record<string, unknown> = {};
  const lines: string[] = [];

  for (const key of keys) {
    const spec = props[key] ?? {};
    const allowed = getAllowedValues(spec);
    const reqTag = requiredSet.has(key) ? "必填" : "可选";
    const descParts = [spec.title, spec.description].filter(Boolean).join(" - ");
    const allowedStr = allowed ? `可选值: ${allowed.map((v) => JSON.stringify(v)).join(" | ")}` : "";
    lines.push(`• ${key} (${spec.type || "string"}, ${reqTag})${descParts ? `: ${descParts}` : ""}${allowedStr ? ` [${allowedStr}]` : ""}`);

    if (spec.default !== undefined) {
      template[key] = spec.default;
    } else if (spec.type === "boolean") {
      template[key] = false;
    } else if (spec.type === "number" || spec.type === "integer") {
      template[key] = 0;
    } else if (spec.type === "array") {
      template[key] = [];
    } else if (!allowed) {
      template[key] = "";
    }
  }
  const singleField =
    keys.length === 1 && (!props[keys[0]]?.type || props[keys[0]]?.type === "string")
      ? keys[0]
      : undefined;
  return {
    defaultValue: JSON.stringify(template, null, 2),
    schemaSummary: lines.join("\n"),
    singleField,
    schema,
  };
}

function validateElicitationContent(
  content: Record<string, unknown>,
  schema: ElicitationSchema | undefined,
): string | null {
  if (!schema) return null;
  const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];

  for (const reqKey of required) {
    const val = content[reqKey];
    const spec = props[reqKey];
    const allowed = spec ? getAllowedValues(spec) : undefined;
    if (val === undefined || val === null) {
      return `缺少必填字段 "${reqKey}"${allowed ? `（可选值：${allowed.map((v) => JSON.stringify(v)).join(", ")}）` : ""}。`;
    }
    if (typeof val === "string" && val.length === 0) {
      const emptyExplicitlyAllowed =
        (allowed && allowed.includes("")) || spec?.minLength === 0;
      if (!emptyExplicitlyAllowed) {
        return `必填字段 "${reqKey}" 不能为空${allowed ? `（可选值：${allowed.map((v) => JSON.stringify(v)).join(", ")}）` : ""}。`;
      }
    }
  }

  for (const [key, val] of Object.entries(content)) {
    const spec = props[key];
    if (!spec || val === undefined || val === null) continue;
    const allowed = getAllowedValues(spec);
    if (allowed && !allowed.some((a) => Object.is(a, val))) {
      return `字段 "${key}" 的值不在允许范围内，可选值：${allowed.map((v) => JSON.stringify(v)).join(", ")}。`;
    }
    if (spec.type === "string") {
      if (typeof val !== "string") return `字段 "${key}" 必须为字符串。`;
      if (typeof spec.minLength === "number" && val.length < spec.minLength) {
        return `字段 "${key}" 长度不能少于 ${spec.minLength}。`;
      }
      if (typeof spec.maxLength === "number" && val.length > spec.maxLength) {
        return `字段 "${key}" 长度不能超过 ${spec.maxLength}。`;
      }
    } else if (spec.type === "boolean") {
      if (typeof val !== "boolean") return `字段 "${key}" 必须为布尔值。`;
    } else if (spec.type === "number" || spec.type === "integer") {
      if (typeof val !== "number" || !Number.isFinite(val)) {
        return `字段 "${key}" 必须为数字。`;
      }
      if (spec.type === "integer" && !Number.isInteger(val)) {
        return `字段 "${key}" 必须为整数。`;
      }
      if (typeof spec.minimum === "number" && val < spec.minimum) {
        return `字段 "${key}" 不能小于 ${spec.minimum}。`;
      }
      if (typeof spec.maximum === "number" && val > spec.maximum) {
        return `字段 "${key}" 不能大于 ${spec.maximum}。`;
      }
    } else if (spec.type === "array" && !Array.isArray(val)) {
      return `字段 "${key}" 必须为数组。`;
    }
  }
  return null;
}

function mapCodexPolicy(mode: ManagedPermissionMode): {
  sandbox: "read-only" | "workspace-write";
  approvalPolicy: "untrusted" | "on-request" | "never";
} {
  if (mode === "read-only") {
    // Never allow write or permission-escalation approvals while in read-only mode (F3)
    return { sandbox: "read-only", approvalPolicy: "never" };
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
    if (method === "mcpServer/elicitation/request") {
      options.push(
        { id: "accept", label: "提交", style: "primary" },
        { id: "decline", label: "拒绝", style: "secondary" },
        { id: "cancel", label: "取消", style: "danger" },
      );
      payloads.set("accept", "accept");
      payloads.set("decline", "decline");
      payloads.set("cancel", "cancel");
    } else if (method === "item/tool/requestUserInput") {
      const questions = parseUserInputQuestions(params.questions);
      if (questions.length === 1) {
        const q = questions[0];
        const qOpts = q.options ?? [];
        qOpts.forEach((opt, idx) => {
          const key = `opt_${idx}`;
          options.push({
            id: key,
            label: opt.label,
            style: idx === 0 ? "primary" : "secondary",
          });
          payloads.set(key, { answers: { [q.id]: { answers: [opt.label] } } });
        });
        if (q.isOther || qOpts.length === 0) {
          options.push({
            id: "submit_other",
            label: "提交回复",
            style: qOpts.length === 0 ? "primary" : "secondary",
          });
          payloads.set("submit_other", "submit_other");
        }
        options.push({ id: "cancel", label: "取消", style: "danger" });
        payloads.set("cancel", { answers: {} });
      } else {
        options.push(
          { id: "submit_answers", label: "提交回答", style: "primary" },
          { id: "cancel", label: "取消", style: "danger" },
        );
        payloads.set("submit_answers", "submit_answers");
        payloads.set("cancel", { answers: {} });
      }
    } else if (method === "item/permissions/requestApproval") {
      options.push(
        { id: "turn", label: "本轮允许", style: "primary" },
        { id: "session", label: "本会话允许", style: "secondary" },
        { id: "deny", label: "拒绝", style: "danger" },
      );
      payloads.set("turn", { scope: "turn", permissions: params.permissions ?? {} });
      payloads.set("session", { scope: "session", permissions: params.permissions ?? {} });
      payloads.set("deny", { scope: "turn", permissions: {} });
    } else if (method === "execCommandApproval" || method === "applyPatchApproval") {
      // Legacy v1 Codex approval methods require ReviewDecision values ("approved" | "approved_for_session" | "denied" | "abort") (F8)
      options.push(
        { id: "accept", label: "允许本次", style: "primary" },
        { id: "acceptForSession", label: "本会话允许", style: "secondary" },
        { id: "decline", label: "拒绝并继续", style: "danger" },
        { id: "cancel", label: "拒绝并中止", style: "danger" },
      );
      payloads.set("accept", "approved");
      payloads.set("acceptForSession", "approved_for_session");
      payloads.set("decline", "denied");
      payloads.set("cancel", "abort");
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
  private shutdownPromise: Promise<void> | null = null;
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
    if (this.shutdownPromise) {
      await this.shutdownPromise;
    }
    if (this.proc && !this.proc.killed && this.proc.exitCode === null && this.initPromise) {
      return this.initPromise;
    }
    const desc = getCachedProviderDescriptor("codex");
    const bin = resolvePinnedExecutable(desc, "codex");
    if (!bin) {
      throw new Error("本机未检测到 codex 命令，无法启动 Codex 托管会话。");
    }

    const spawnTarget = resolveSpawnTarget(bin, ["app-server"]);
    const child = spawn(spawnTarget.command, spawnTarget.args, {
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsVerbatimArguments: spawnTarget.windowsVerbatimArguments,
      windowsHide: true,
      env: buildCanonicalSpawnEnv(),
    });
    this.proc = child;
    this.stdoutBuf = "";

    const failHost = (reason: string) => {
      if (this.proc !== child) return;
      this.terminateChildWithEscalation(child);
      this.proc = null;
      this.initPromise = null;
      for (const call of this.pendingCalls.values()) {
        clearTimeout(call.timer);
        call.reject(new Error(reason));
      }
      this.pendingCalls.clear();
      for (const handler of this.threadHandlers.values()) {
        handler.onHostClosed(reason);
      }
    };

    const stdoutDecoder = new StringDecoder("utf8");
    const flushLines = (text: string) => {
      this.stdoutBuf += text;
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
    };

    // Guard child stdin against asynchronous EPIPE crashes (F2) and continuously drain stderr so pipe backpressure never stalls JSON-RPC (F10)
    child.stdin?.on("error", (err) => {
      failHost(`codex app-server stdin 断开: ${err.message}`);
    });
    child.stderr?.resume();

    child.on("error", (err) => {
      failHost(`codex app-server 启动失败: ${err.message}`);
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.proc !== child) return;
      flushLines(stdoutDecoder.write(chunk));
    });

    child.stdout?.on("end", () => {
      if (this.proc !== child) return;
      const tail = stdoutDecoder.end();
      if (tail) flushLines(tail);
    });

    child.on("exit", (code, signal) => {
      failHost(`codex app-server 已退出 (code=${code ?? "null"}, signal=${signal ?? "null"})`);
    });

    const init = (async () => {
      try {
        await this.request("initialize", {
          clientInfo: { name: "kanshan-desk", version: "1.1.0" },
          capabilities: {},
        });
        this.notify("initialized");
      } catch (err) {
        // Clear cached initPromise and terminate child with SIGKILL escalation so SIGTERM-ignoring children never detach alive (F9)
        if (this.proc === child) {
          this.initPromise = null;
          this.proc = null;
        }
        this.terminateChildWithEscalation(child);
        throw err;
      }
    })();
    this.initPromise = init;
    return init;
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
        const rpcErr = new Error(errObj.message || "Codex RPC 调用失败") as Error & {
          codexRpcError?: boolean;
        };
        rpcErr.codexRpcError = true;
        pending.reject(rpcErr);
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
        // Safely cancel orphaned approval / elicitation / user-input requests using each RPC's official schema (F8/F12)
        if (method === "item/tool/requestUserInput") {
          this.reply(msg.id as string | number, { answers: {} });
        } else if (method === "mcpServer/elicitation/request") {
          this.reply(msg.id as string | number, { action: "cancel", content: null });
        } else if (method === "item/permissions/requestApproval") {
          this.reply(msg.id as string | number, { scope: "turn", permissions: {} });
        } else {
          this.reply(msg.id as string | number, { decision: "decline" });
        }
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

  private writeLineSafe(payload: Record<string, unknown>): boolean {
    const stdin = this.proc?.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded || !stdin.writable) {
      return false;
    }
    try {
      stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  request(method: string, params: Record<string, unknown>, timeoutMs = 20_000): Promise<unknown> {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed || this.proc.stdin.writableEnded) {
      const err = new Error("codex app-server 未运行") as Error & { codexLocalWriteError?: boolean };
      err.codexLocalWriteError = true;
      return Promise.reject(err);
    }
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(id);
        reject(new Error(`Codex RPC 超时：${method}`));
      }, timeoutMs);
      this.pendingCalls.set(id, { resolve, reject, timer });
      if (!this.writeLineSafe({ id, method, params })) {
        clearTimeout(timer);
        this.pendingCalls.delete(id);
        const err = new Error("codex app-server stdin 不可写") as Error & {
          codexLocalWriteError?: boolean;
        };
        err.codexLocalWriteError = true;
        reject(err);
      }
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const payload = params ? { method, params } : { method };
    this.writeLineSafe(payload);
  }

  reply(id: string | number, result: Record<string, unknown>): boolean {
    return this.writeLineSafe({ id, result });
  }

  /**
   * Awaits actual stream write confirmation (including async Writable/EPIPE errors) when using the
   * default host transport, while still honoring custom synchronous/async `reply` overrides in tests (F5).
   */
  async replyAsync(id: string | number, result: Record<string, unknown>): Promise<boolean> {
    if (this.reply !== CodexAppServerHost.prototype.reply) {
      return Boolean(await Promise.resolve(this.reply(id, result)));
    }
    return writeLineConfirmed(this.proc?.stdin, `${JSON.stringify({ id, result })}\n`);
  }

  private terminateChildWithEscalation(child: ChildProcess | null): void {
    if (!child) return;
    void terminateProcessTreeAsync(child, { graceMs: 1000, forceGraceMs: 1000 });
  }

  async shutdown(): Promise<void> {
    // Share a single in-flight shutdown promise so concurrent or repeated signals wait for SIGKILL completion (F6)
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    const child = this.proc;
    this.proc = null;
    this.initPromise = null;
    this.threadHandlers.clear();
    for (const call of this.pendingCalls.values()) {
      clearTimeout(call.timer);
      call.reject(new Error("Codex app-server 正在关闭"));
    }
    this.pendingCalls.clear();
    if (!child) return;

    const run = (async () => {
      await terminateProcessTreeAsync(child, { graceMs: 1000, forceGraceMs: 1000 });
    })();
    this.shutdownPromise = run;
    try {
      await run;
    } finally {
      if (this.shutdownPromise === run) {
        this.shutdownPromise = null;
      }
    }
  }
}

export class CodexManagedSession implements ManagedSessionDriver {
  readonly snapshot: ManagedSessionSnapshot;
  private readonly host: CodexAppServerHost;
  private readonly callbacks: ManagedEventCallbacks;
  private readonly onCaptureDiff: (cwd: string) => string | undefined;
  private threadId = "";
  private turnEmittedDiff = false;
  private pendingTurnStart: Promise<string | undefined> | null = null;
  private unconfirmedTurnCount = 0;
  private stateEventSeq = 0;
  private activeCloseCount = 0;
  private closed = false;
  private readonly knownTurnIds = new Set<string>();
  private readonly completedTurnIds = new Set<string>();
  private readonly itemMessages = new Map<string, ManagedMessage>();
  private readonly approvals = new Map<string, CodexPendingApprovalRecord>();
  private readonly inFlightApprovals = new Set<string>();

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
    // Preserve up to 1024 chars before outbound sanitizer scrubs pairing tokens (F1)
    const projectName = sanitizeProjectName(input.cwd || path.basename(process.cwd()), 1024);
    this.snapshot = {
      sessionId: `managed:codex:${shortId}`,
      externalId: input.externalId,
      adoptedFromExternalId: input.externalId,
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
      // Fork external Codex threads via official `thread/fork` so adopting never races or dual-writes a running external TUI/Desktop turn (F5)
      threadResult = (await this.host.request("thread/fork", {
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
        this.unconfirmedTurnCount = 0;
        this.snapshot.exited = true;
        this.snapshot.canInterrupt = false;
        this.snapshot.state = "error";
        this.snapshot.exitError = reason;
        this.snapshot.updatedAt = Date.now();
        const clearedIds = Array.from(this.approvals.keys());
        this.approvals.clear();
        this.syncApprovalList();
        for (const apId of clearedIds) {
          this.callbacks.onApprovalResolved?.(this.snapshot.sessionId, apId);
        }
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

  hasLiveUnconfirmedTurn(): boolean {
    return Boolean(
      this.threadId &&
        !this.snapshot.exited &&
        (this.unconfirmedTurnCount > 0 ||
          this.snapshot.activeTurnId ||
          this.completedTurnIds.size > 0),
    );
  }

  async sendMessage(text: string): Promise<void> {
    const clean = text.trim();
    if (!clean) return;
    if (this.snapshot.exited || this.closed || this.activeCloseCount > 0 || !this.threadId) {
      throw new Error("该 Codex 会话已关闭或正在关闭，请新建任务。");
    }
    const { approvalPolicy } = mapCodexPolicy(this.snapshot.permissionMode);
    const prevState = this.snapshot.state;
    const sendStateSeq = this.stateEventSeq;
    const userMsgId = `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    this.pushMessage({
      id: userMsgId,
      role: "user",
      text: clean,
      timestamp: Date.now(),
    });
    this.snapshot.state = "thinking";
    this.snapshot.updatedAt = Date.now();
    this.callbacks.onUpdate();

    // Count unconfirmed turn/start calls independently of prior turns' turn/completed notifications so an earlier
    // turn completing can NEVER clear the unconfirmed guard for a pending or timed-out follow-up (F4/F7)
    this.unconfirmedTurnCount += 1;
    const startPromise = this.host
      .request("turn/start", {
        threadId: this.threadId,
        cwd: this.snapshot.cwd,
        approvalPolicy,
        input: [{ type: "text", text: clean }],
      })
      .then((raw) => {
        const res = raw as { turn?: { id?: string } };
        const turnId = res?.turn?.id;
        if (turnId) {
          if (!this.knownTurnIds.has(turnId)) {
            this.knownTurnIds.add(turnId);
            this.unconfirmedTurnCount = Math.max(0, this.unconfirmedTurnCount - 1);
          }
          if (this.closed || this.snapshot.exited) {
            this.host
              .request("turn/interrupt", { threadId: this.threadId, turnId }, 3000)
              .catch(() => {});
            return undefined;
          }
          // Do not re-enable Stop if turn/completed already arrived in the same stdout chunk (R2-3)
          if (this.completedTurnIds.has(turnId)) {
            return turnId;
          }
          this.snapshot.activeTurnId = turnId;
          this.snapshot.canInterrupt = true;
          this.callbacks.onUpdate();
        } else if (!this.snapshot.exited && (this.unconfirmedTurnCount > 0 || this.snapshot.activeTurnId)) {
          // Codex accepted turn/start without returning turnId yet; keep Stop enabled until turn/started or turn/completed
          this.snapshot.canInterrupt = true;
          this.callbacks.onUpdate();
        }
        return turnId;
      })
      .catch((err) => {
        const typedErr = err as { codexRpcError?: boolean; codexLocalWriteError?: boolean } | null;
        if (typedErr?.codexRpcError || typedErr?.codexLocalWriteError || this.snapshot.exited) {
          this.unconfirmedTurnCount = Math.max(0, this.unconfirmedTurnCount - 1);
          // Roll back unsent user bubble on definite rejection so retrying doesn't duplicate it
          const msgIdx = this.snapshot.messages.findIndex((m) => m.id === userMsgId);
          if (msgIdx >= 0) {
            this.snapshot.messages.splice(msgIdx, 1);
          }
          if (!this.snapshot.activeTurnId && this.unconfirmedTurnCount === 0) {
            this.snapshot.canInterrupt = false;
            // Restore prior terminal state ONLY if no newer provider event arrived since sendMessage (F6/R2-6)
            if (!this.snapshot.exited && this.stateEventSeq === sendStateSeq) {
              this.snapshot.state =
                this.approvals.size > 0
                  ? "needs_action"
                  : prevState === "complete" || prevState === "idle" || prevState === "error"
                    ? prevState
                    : "idle";
            }
          } else if (!this.snapshot.exited && this.stateEventSeq === sendStateSeq) {
            // Never overwrite newer events from an already-running turn (e.g. approval resolved + streaming delta)
            // and never restore `needs_action` when zero approvals remain (R2-6)
            this.snapshot.state =
              this.approvals.size > 0
                ? "needs_action"
                : prevState === "needs_action"
                  ? "working"
                  : prevState;
          }
          this.snapshot.updatedAt = Date.now();
          this.callbacks.onUpdate();
        } else if (!this.snapshot.exited && (this.unconfirmedTurnCount > 0 || this.snapshot.activeTurnId)) {
          // Timeout or ambiguous transport failure while turn is still unconfirmed/active: keep Stop enabled (F4)
          this.snapshot.canInterrupt = true;
          this.callbacks.onUpdate();
        }
        throw err;
      })
      .finally(() => {
        if (this.pendingTurnStart === startPromise) {
          this.pendingTurnStart = null;
        }
      });

    this.pendingTurnStart = startPromise;
    await startPromise;
  }

  async interrupt(): Promise<void> {
    if (this.pendingTurnStart) {
      await this.pendingTurnStart.catch(() => undefined);
    }
    if (!this.threadId) return;
    if (!this.snapshot.activeTurnId) {
      if (
        this.unconfirmedTurnCount > 0 ||
        this.snapshot.state === "thinking" ||
        this.snapshot.state === "working" ||
        this.snapshot.state === "tool"
      ) {
        throw new Error("当前轮次尚未返回 turnId，无法确认中止，请稍后重试。");
      }
      return;
    }
    await this.host.request("turn/interrupt", {
      threadId: this.threadId,
      turnId: this.snapshot.activeTurnId,
    });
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
    const payload = rec.decisionPayloads.get(decisionId);
    if (payload === undefined) {
      return { ok: false, message: "无效的审批选项。" };
    }

    // Validate & encode official MCP elicitation response `{ action, content }` before consuming the request (F12)
    let elicitationReply: { action: "accept" | "decline" | "cancel"; content: unknown } | null = null;
    if (rec.method === "mcpServer/elicitation/request") {
      if (decisionId === "decline" || decisionId === "cancel") {
        elicitationReply = { action: decisionId, content: null };
      } else if (rec.elicitationMode === "url") {
        elicitationReply = { action: "accept", content: null };
      } else {
        const rawText = (inputValue ?? "").trim();
        let parsedContent: Record<string, unknown> | null = null;
        if (!rawText) {
          parsedContent = {};
        } else {
          try {
            const parsed = JSON.parse(rawText) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              parsedContent = parsed as Record<string, unknown>;
            }
          } catch {
            // Allow plain text entry when the elicitation schema expects a single string field
            if (rec.elicitationSingleField) {
              parsedContent = { [rec.elicitationSingleField]: rawText };
            }
          }
        }
        if (!parsedContent) {
          return {
            ok: false,
            message: "表单内容必须是有效的 JSON 对象（例如 {\"key\": \"value\"}）。",
          };
        }
        const validationErr = validateElicitationContent(parsedContent, rec.elicitationSchema);
        if (validationErr) {
          return { ok: false, message: validationErr };
        }
        elicitationReply = { action: "accept", content: parsedContent };
      }
    }

    // Validate & encode official `item/tool/requestUserInput` response `{ answers: { [qid]: { answers: string[] } } }` (F8)
    let userInputReply: { answers: Record<string, { answers: string[] }> } | null = null;
    if (rec.method === "item/tool/requestUserInput") {
      const questions = rec.userInputQuestions ?? [];
      if (decisionId === "cancel") {
        userInputReply = { answers: {} };
      } else if (decisionId === "submit_other" && questions.length === 1) {
        const text = (inputValue ?? "").trim();
        if (!text) {
          return { ok: false, message: "请输入回复内容后再提交。" };
        }
        userInputReply = { answers: { [questions[0].id]: { answers: [text] } } };
      } else if (decisionId === "submit_answers") {
        const rawText = (inputValue ?? "").trim();
        let parsedObj: Record<string, unknown> | null = null;
        try {
          const parsed = JSON.parse(rawText) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            parsedObj = parsed as Record<string, unknown>;
          }
        } catch {
          parsedObj = null;
        }
        if (!parsedObj) {
          return {
            ok: false,
            message: "请使用 JSON 对象格式提交每个问题的回答（例如 {\"q1\": \"选项\"}）。",
          };
        }
        const encoded: Record<string, { answers: string[] }> = {};
        for (const q of questions) {
          const rawVal = parsedObj[q.id];
          const vals = Array.isArray(rawVal)
            ? rawVal.map((v) => String(v).trim()).filter(Boolean)
            : typeof rawVal === "string" && rawVal.trim()
              ? [rawVal.trim()]
              : [];
          if (vals.length === 0) {
            return { ok: false, message: `请填写问题 "${q.header || q.id}" 的回答。` };
          }
          if (!q.isOther && q.options && q.options.length > 0) {
            const allowedLabels = new Set(q.options.map((o) => o.label));
            const invalid = vals.find((v) => !allowedLabels.has(v));
            if (invalid) {
              return {
                ok: false,
                message: `问题 "${q.header || q.id}" 仅允许选择给定选项：${Array.from(allowedLabels).join(" / ")}`,
              };
            }
          }
          encoded[q.id] = { answers: vals };
        }
        userInputReply = { answers: encoded };
      } else if (payload && typeof payload === "object" && "answers" in payload) {
        userInputReply = payload as { answers: Record<string, { answers: string[] }> };
      }
    }

    if (this.inFlightApprovals.has(approvalId)) {
      return { ok: false, message: "该审批正在提交，请稍候。" };
    }

    // Await real stream write confirmation (including async Writable/EPIPE failures) BEFORE deleting the pending approval (F5)
    const replyPayload: Record<string, unknown> = userInputReply
      ? userInputReply
      : elicitationReply
        ? elicitationReply
        : rec.method === "item/permissions/requestApproval"
          ? (payload as Record<string, unknown>)
          : { decision: payload };
    this.inFlightApprovals.add(approvalId);
    let sent = false;
    try {
      sent = await this.host.replyAsync(rec.rpcId, replyPayload);
    } finally {
      this.inFlightApprovals.delete(approvalId);
    }
    if (!sent) {
      return {
        ok: false,
        message: "无法写入本机 Codex 进程输入通道，审批决策未送达，请重试或关闭会话。",
      };
    }

    if (!this.approvals.has(approvalId)) {
      return { ok: true, message: "该审批项已完成。" };
    }
    this.approvals.delete(approvalId);
    this.syncApprovalList();

    const chosenLabel = rec.approval.options.find((o) => o.id === decisionId)?.label ?? decisionId;
    this.pushMessage({
      id: `ap-res-${Date.now()}`,
      role: "system",
      title: "审批已处理",
      text: `${rec.approval.title}：${chosenLabel}`,
      timestamp: Date.now(),
    });
    this.snapshot.state = this.approvals.size > 0 ? "needs_action" : "working";
    this.stateEventSeq += 1;
    this.snapshot.updatedAt = Date.now();
    this.callbacks.onApprovalResolved?.(this.snapshot.sessionId, approvalId);
    this.callbacks.onUpdate();
    return { ok: true, message: `已提交审批：${chosenLabel}` };
  }

  async close(options?: { force?: boolean }): Promise<void> {
    const force = Boolean(options?.force);
    // Refcount active closes so concurrent close() failures never release the sendMessage guard while another close is still awaiting interrupt (F5)
    this.activeCloseCount += 1;
    try {
      if (this.pendingTurnStart) {
        if (force) {
          this.closed = true;
        } else {
          // Propagate pending turn/start timeout/failure on graceful close so Stop control is never dropped while a turn may run (F7)
          await this.pendingTurnStart;
        }
      }
      const hadApprovals = this.approvals.size > 0;
      for (const [approvalId, rec] of this.approvals.entries()) {
        if (rec.method === "item/tool/requestUserInput") {
          this.host.reply(rec.rpcId, { answers: {} });
        } else if (rec.method === "mcpServer/elicitation/request") {
          this.host.reply(rec.rpcId, { action: "cancel", content: null });
        } else if (rec.method === "item/permissions/requestApproval") {
          this.host.reply(rec.rpcId, { scope: "turn", permissions: {} });
        } else if (rec.method === "applyPatchApproval" || rec.method === "execCommandApproval") {
          this.host.reply(rec.rpcId, { decision: "abort" });
        } else {
          this.host.reply(rec.rpcId, { decision: "cancel" });
        }
        this.callbacks.onApprovalResolved?.(this.snapshot.sessionId, approvalId);
      }
      this.approvals.clear();
      this.syncApprovalList();
      if (hadApprovals) {
        this.callbacks.onUpdate();
      }
      if (
        !this.snapshot.exited &&
        this.threadId &&
        (this.snapshot.activeTurnId || this.unconfirmedTurnCount > 0)
      ) {
        if (force) {
          // Bounded best-effort interrupt during forced shutdown so manager.shutdown() always reaches host termination promptly (F11)
          if (this.snapshot.activeTurnId) {
            await this.host
              .request(
                "turn/interrupt",
                { threadId: this.threadId, turnId: this.snapshot.activeTurnId },
                300,
              )
              .catch(() => {});
          }
        } else {
          // Propagate interrupt failures (including unconfirmed turn/start timeouts) so callers keep Stop control (F4)
          await this.interrupt();
        }
      }
      this.closed = true;
      this.unconfirmedTurnCount = 0;
      if (this.threadId) {
        await this.host
          .request("thread/unsubscribe", { threadId: this.threadId }, force ? 300 : 3000)
          .catch(() => {});
        this.host.unregisterThread(this.threadId);
      }
      this.snapshot.exited = true;
      this.snapshot.canInterrupt = false;
      this.snapshot.activeTurnId = undefined;
      this.snapshot.state = "idle";
      this.snapshot.updatedAt = Date.now();
      this.callbacks.onUpdate();
    } finally {
      this.activeCloseCount = Math.max(0, this.activeCloseCount - 1);
    }
  }

  private handleServerRequest(
    rpcId: string | number,
    method: string,
    params: Record<string, unknown>,
  ): void {
    this.stateEventSeq += 1;
    // Defense-in-depth for read-only mode: auto-decline any file-write, command-escalation, or permission-grant
    // request instead of surfacing an Allow card that could violate the read-only guarantee (F3)
    if (
      this.snapshot.permissionMode === "read-only" &&
      method !== "item/tool/requestUserInput" &&
      method !== "mcpServer/elicitation/request"
    ) {
      if (method === "item/permissions/requestApproval") {
        this.host.reply(rpcId, { scope: "turn", permissions: {} });
      } else if (method === "applyPatchApproval" || method === "execCommandApproval") {
        this.host.reply(rpcId, {
          decision: { denied: { rejection: "当前为只读排查模式，不允许修改文件或提权执行。" } },
        });
      } else {
        this.host.reply(rpcId, { decision: "decline" });
      }
      this.pushMessage({
        id: `ro-block-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        role: "system",
        title: "只读模式已拦截",
        text: "当前为只读排查模式，已自动拒绝写入或权限扩展请求。",
        timestamp: Date.now(),
      });
      this.snapshot.updatedAt = Date.now();
      this.callbacks.onUpdate();
      return;
    }

    const approvalId = `ap-${crypto.randomBytes(5).toString("hex")}`;
    const { options, payloads } = buildCodexApprovalOptions(method, params);

    let kind: PendingApproval["kind"] = "tool";
    let title = "需要确认操作";
    let detail = String(params.reason || "");
    let command: string | undefined;
    let inputPlaceholder: string | undefined;
    let inputMultiline: boolean | undefined;
    let inputSecret: boolean | undefined;
    let defaultValue: string | undefined;
    let elicitationMode: string | undefined;
    let elicitationSchema: ElicitationSchema | undefined;
    let elicitationSingleField: string | undefined;
    let userInputQuestions: CodexUserInputQuestion[] | undefined;

    if (method === "item/tool/requestUserInput") {
      userInputQuestions = parseUserInputQuestions(params.questions);
      if (userInputQuestions.length === 1) {
        const q = userInputQuestions[0];
        const qOpts = q.options ?? [];
        kind = q.isOther || qOpts.length === 0 ? "input" : "question";
        title = q.header || "Codex 请求补充信息";
        const optionLines = qOpts.map((o) =>
          o.description ? `- ${o.label}：${o.description}` : `- ${o.label}`,
        );
        detail = [q.question, ...optionLines].filter(Boolean).join("\n");
        if (kind === "input") {
          inputPlaceholder = q.isSecret ? "输入保密内容" : "输入回复内容";
          if (q.isSecret) inputSecret = true;
        }
      } else {
        const hasSecretQuestion = userInputQuestions.some((q) => Boolean(q.isSecret));
        kind = "input";
        title = "Codex 请求回答问题";
        const blocks = userInputQuestions.map((q) => {
          const optList = (q.options ?? []).map((o) => o.label).join(" / ");
          return [
            `[${q.id}] ${q.header ? `${q.header}：` : ""}${q.question}`,
            optList ? `可选：${optList}` : "",
          ]
            .filter(Boolean)
            .join("\n");
        });
        detail = blocks.join("\n\n") || "请按 JSON 对象格式填写各问题回答";
        defaultValue = JSON.stringify(
          Object.fromEntries(userInputQuestions.map((q) => [q.id, q.options?.[0]?.label ?? ""])),
          null,
          hasSecretQuestion ? 0 : 2,
        );
        // Mask input via password field whenever any question is marked isSecret (R2-1)
        inputSecret = hasSecretQuestion || undefined;
        inputMultiline = !hasSecretQuestion;
        inputPlaceholder = hasSecretQuestion ? "请输入 JSON 格式保密回答" : "请输入 JSON 对象格式的回答";
      }
    } else if (method === "mcpServer/elicitation/request") {
      elicitationMode = typeof params.mode === "string" ? params.mode : "form";
      const serverName = typeof params.serverName === "string" ? params.serverName : "MCP";
      const message = typeof params.message === "string" ? params.message : "请补充表单信息";
      if (elicitationMode === "url") {
        kind = "question";
        title = `${serverName} 需要确认链接`;
        const urlStr = typeof params.url === "string" ? params.url : "";
        detail = [message, urlStr].filter(Boolean).join("\n");
      } else {
        kind = "input";
        title = `${serverName} 请求补充信息`;
        const formMeta = describeElicitationSchema(params.requestedSchema);
        detail = [message, formMeta.schemaSummary].filter(Boolean).join("\n\n");
        defaultValue = formMeta.defaultValue;
        elicitationSchema = formMeta.schema;
        elicitationSingleField = formMeta.singleField;
        inputMultiline = true;
        inputPlaceholder = "请输入 JSON 对象格式的表单内容";
      }
    } else if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") {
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
    } else if (method === "item/tool/requestUserInput") {
      const questions = parseUserInputQuestions(params.questions);
      if (questions.length === 1) {
        const q = questions[0];
        const qOpts = q.options ?? [];
        qOpts.forEach((opt, idx) => {
          const key = `opt_${idx}`;
          options.push({
            id: key,
            label: opt.label,
            style: idx === 0 ? "primary" : "secondary",
          });
          payloads.set(key, { answers: { [q.id]: { answers: [opt.label] } } });
        });
        if (q.isOther || qOpts.length === 0) {
          options.push({
            id: "submit_other",
            label: "提交回复",
            style: qOpts.length === 0 ? "primary" : "secondary",
          });
          payloads.set("submit_other", "submit_other");
        }
        options.push({ id: "cancel", label: "取消", style: "danger" });
        payloads.set("cancel", { answers: {} });
      } else {
        options.push(
          { id: "submit_answers", label: "提交回答", style: "primary" },
          { id: "cancel", label: "取消", style: "danger" },
        );
        payloads.set("submit_answers", "submit_answers");
        payloads.set("cancel", { answers: {} });
      }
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
      inputPlaceholder,
      inputMultiline,
      inputSecret,
      defaultValue,
      createdAt: Date.now(),
      options,
    };

    this.approvals.set(approvalId, {
      rpcId,
      method,
      approval,
      decisionPayloads: payloads,
      elicitationMode,
      elicitationSchema,
      elicitationSingleField,
      userInputQuestions,
    });
    this.syncApprovalList();
    this.snapshot.state = "needs_action";
    this.snapshot.updatedAt = Date.now();
    this.callbacks.onApprovalRequested?.(approval);
    this.callbacks.onUpdate();
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    const now = Date.now();
    this.stateEventSeq += 1;
    this.snapshot.updatedAt = now;

    if (method === "turn/started") {
      const turn = params.turn as { id?: string } | undefined;
      if (turn?.id) {
        if (!this.knownTurnIds.has(turn.id)) {
          this.knownTurnIds.add(turn.id);
          this.unconfirmedTurnCount = Math.max(0, this.unconfirmedTurnCount - 1);
        }
        this.snapshot.activeTurnId = turn.id;
      }
      this.turnEmittedDiff = false;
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
      const itemId = String(item.id || `item-${now}`);
      let msg = this.itemMessages.get(itemId);
      if (!msg && (item.type === "commandExecution" || item.type === "fileChange")) {
        msg = {
          id: itemId,
          role: "tool",
          toolName: item.type === "commandExecution" ? "shell" : "edit",
          title: item.type === "commandExecution" ? "执行命令" : "修改文件",
          text: item.type === "commandExecution" ? String(item.command || "") : "代码变更",
          toolStatus: "completed",
          timestamp: now,
          streaming: false,
        };
        this.itemMessages.set(itemId, msg);
        this.pushMessage(msg);
      }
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
      this.turnEmittedDiff = true;
      this.snapshot.latestDiff = diff.trim() ? diff.slice(0, 28_000) : undefined;
      this.callbacks.onUpdate();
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

    if (method === "serverRequest/resolved") {
      // Clear approvals resolved or timed out server-side so stale approval cards never linger (F6)
      const resolvedId = params.requestId ?? params.id;
      if (resolvedId !== undefined && resolvedId !== null) {
        let removedAny = false;
        for (const [apId, rec] of this.approvals.entries()) {
          if (String(rec.rpcId) === String(resolvedId)) {
            this.approvals.delete(apId);
            this.callbacks.onApprovalResolved?.(this.snapshot.sessionId, apId);
            removedAny = true;
          }
        }
        if (removedAny) {
          this.syncApprovalList();
          if (this.approvals.size === 0 && this.snapshot.state === "needs_action") {
            this.snapshot.state = this.snapshot.activeTurnId ? "working" : "idle";
          }
          this.callbacks.onUpdate();
        }
      }
      return;
    }

    if (method === "turn/completed") {
      const turn = (params.turn ?? {}) as { id?: string; status?: string; error?: { message?: string } | null };
      const rawDoneId = typeof turn.id === "string" ? turn.id.trim() : "";
      const doneTurnId = rawDoneId || this.snapshot.activeTurnId || "";
      if (doneTurnId) this.completedTurnIds.add(doneTurnId);
      // Only decrement unconfirmedTurnCount when the completed turn was NOT an already-known earlier turn,
      // so an earlier turn finishing never clears the guard for a pending/timed-out follow-up (F4)
      if (rawDoneId) {
        if (!this.knownTurnIds.has(rawDoneId)) {
          this.knownTurnIds.add(rawDoneId);
          this.unconfirmedTurnCount = Math.max(0, this.unconfirmedTurnCount - 1);
        }
        if (this.snapshot.activeTurnId === rawDoneId) {
          this.snapshot.activeTurnId = undefined;
        }
      } else if (this.snapshot.activeTurnId) {
        this.snapshot.activeTurnId = undefined;
      } else if (this.unconfirmedTurnCount > 0) {
        this.unconfirmedTurnCount = Math.max(0, this.unconfirmedTurnCount - 1);
      }
      const hasOtherActiveTurn = Boolean(this.snapshot.activeTurnId || this.unconfirmedTurnCount > 0);
      // Clear any remaining pending approvals when no other turn remains active (F6)
      if (!hasOtherActiveTurn && this.approvals.size > 0) {
        const clearedIds = Array.from(this.approvals.keys());
        this.approvals.clear();
        this.syncApprovalList();
        for (const apId of clearedIds) {
          this.callbacks.onApprovalResolved?.(this.snapshot.sessionId, apId);
        }
      }
      for (const m of this.snapshot.messages) {
        if (m.streaming) m.streaming = false;
      }
      this.snapshot.canInterrupt = hasOtherActiveTurn;
      if (hasOtherActiveTurn) {
        if (this.approvals.size === 0) this.snapshot.state = "thinking";
      } else if (turn.status === "failed" || turn.error?.message) {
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
      if (!this.turnEmittedDiff) {
        this.snapshot.latestDiff = this.onCaptureDiff(this.snapshot.cwd);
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
