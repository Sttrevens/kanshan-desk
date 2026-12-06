import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { sanitizeProjectName } from "../../../shared/src/index.ts";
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

interface PiPendingUiRequest {
  rpcId: string;
  method: "confirm" | "select";
  approval: PendingApproval;
  optionValues: Map<string, string | boolean>;
}

/**
 * Persistent `pi --mode rpc` bidirectional driver with live reasoning/text/tool streaming
 * and interactive `extension_ui_request` confirmation handling.
 */
export class PiManagedSession implements ManagedSessionDriver {
  readonly snapshot: ManagedSessionSnapshot;
  private readonly callbacks: ManagedEventCallbacks;
  private readonly onCaptureDiff: (cwd: string) => string | undefined;
  private proc: ChildProcess | null = null;
  private stdoutBuf = "";
  private activeAssistantMsg: ManagedMessage | null = null;
  private activeReasoningMsg: ManagedMessage | null = null;
  private readonly toolMsgs = new Map<string, ManagedMessage>();
  private readonly approvals = new Map<string, PiPendingUiRequest>();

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
    const projectName = sanitizeProjectName(input.cwd || path.basename(process.cwd()));
    this.snapshot = {
      sessionId: `managed:pi:${shortId}`,
      externalId: input.externalId,
      provider: "pi-durable",
      title: (input.title || input.prompt).trim().slice(0, 42) || `${projectName} Pi`,
      cwd: input.cwd,
      projectName,
      gitBranch,
      state: "thinking",
      permissionMode: input.permissionMode ?? "ask",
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
    const bin = resolveExecutable("pi");
    if (!bin) {
      throw new Error("本机未检测到 pi 命令。");
    }

    const args = ["--mode", "rpc"];
    if (this.snapshot.externalId) {
      args.push("--session", this.snapshot.externalId);
    }
    if (this.snapshot.permissionMode === "read-only") {
      args.push("--tools", "read,grep,find,ls");
    }

    const child = spawn(bin, args, {
      cwd: this.snapshot.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });
    this.proc = child;

    child.stdout?.on("data", (chunk: Buffer) => {
      this.stdoutBuf += chunk.toString("utf8");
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
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const txt = chunk.toString("utf8").trim();
      if (txt && /error|failed|unauthorized|exception/i.test(txt)) {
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

    child.on("exit", (code, signal) => {
      this.snapshot.exited = true;
      this.snapshot.canInterrupt = false;
      this.activeAssistantMsg = null;
      this.activeReasoningMsg = null;
      for (const m of this.snapshot.messages) {
        if (m.streaming) m.streaming = false;
      }
      this.approvals.clear();
      this.syncApprovalList();
      if (code && code !== 0 && !signal) {
        this.snapshot.state = "error";
        this.snapshot.exitError = `pi 退出 (code=${code})`;
      } else if (this.snapshot.state === "working" || this.snapshot.state === "thinking") {
        this.snapshot.state = "idle";
      }
      this.snapshot.updatedAt = Date.now();
      this.callbacks.onUpdate();
    });

    this.writeJson({ id: "init-state", type: "get_state" });
    if (initialPrompt.trim()) {
      await this.sendMessage(initialPrompt.trim());
    }
  }

  async sendMessage(text: string): Promise<void> {
    const clean = text.trim();
    if (!clean) return;
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed || this.snapshot.exited) {
      throw new Error("该 Pi 会话进程已退出，请新建任务。");
    }
    this.activeAssistantMsg = null;
    this.activeReasoningMsg = null;
    this.pushMessage({
      id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      role: "user",
      text: clean,
      timestamp: Date.now(),
    });
    const isBusy = this.snapshot.canInterrupt;
    this.snapshot.state = "thinking";
    this.snapshot.canInterrupt = true;
    this.snapshot.updatedAt = Date.now();
    this.callbacks.onUpdate();

    this.writeJson({
      id: `p-${crypto.randomBytes(4).toString("hex")}`,
      type: isBusy ? "steer" : "prompt",
      message: clean,
    });
  }

  async interrupt(): Promise<void> {
    if (!this.proc || this.snapshot.exited) return;
    this.writeJson({ id: `ab-${crypto.randomBytes(4).toString("hex")}`, type: "abort" });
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
    const val = rec.optionValues.get(decisionId);
    if (val === undefined) {
      return { ok: false, message: "无效的审批选项。" };
    }
    this.approvals.delete(approvalId);
    this.syncApprovalList();

    if (rec.method === "confirm") {
      this.writeJson({
        type: "extension_ui_response",
        id: rec.rpcId,
        confirmed: Boolean(val),
      });
    } else {
      this.writeJson({
        type: "extension_ui_response",
        id: rec.rpcId,
        value: String(val),
      });
    }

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

  async close(): Promise<void> {
    for (const rec of this.approvals.values()) {
      this.writeJson({
        type: "extension_ui_response",
        id: rec.rpcId,
        cancelled: true,
      });
    }
    this.approvals.clear();
    this.syncApprovalList();
    if (this.proc && !this.proc.killed) {
      try {
        this.writeJson({ id: "close-abort", type: "abort" });
        this.proc.stdin?.end();
        this.proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    this.snapshot.exited = true;
    this.snapshot.canInterrupt = false;
    this.snapshot.state = "idle";
    this.snapshot.updatedAt = Date.now();
    this.callbacks.onUpdate();
  }

  private handleEvent(msg: Record<string, unknown>): void {
    const now = Date.now();
    const type = String(msg.type || "");
    this.snapshot.updatedAt = now;

    if (type === "response" && msg.command === "get_state" && msg.success && msg.data) {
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
      this.callbacks.onUpdate();
      return;
    }

    if (type === "response" && msg.success === false) {
      const errText = String(msg.error || "Pi 指令执行失败");
      this.pushMessage({
        id: `pi-rpc-err-${now}`,
        role: "error",
        title: "RPC 错误",
        text: errText,
        timestamp: now,
      });
      this.snapshot.state = "error";
      this.snapshot.canInterrupt = false;
      this.callbacks.onUpdate();
      return;
    }

    if (type === "agent_start" || type === "turn_start") {
      this.snapshot.canInterrupt = true;
      if (this.approvals.size === 0) this.snapshot.state = "thinking";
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

      if (method === "confirm" || method === "select") {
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
        } else {
          const choices = Array.isArray(msg.options) ? msg.options.map(String) : [];
          choices.slice(0, 4).forEach((choice, idx) => {
            const key = `opt_${idx}`;
            options.push({ id: key, label: choice, style: idx === 0 ? "primary" : "secondary" });
            optionValues.set(key, choice);
          });
        }

        const approval: PendingApproval = {
          id: approvalId,
          sessionId: this.snapshot.sessionId,
          provider: "pi-durable",
          kind: method === "confirm" ? "tool" : "question",
          title: String(msg.title || "Pi 请求确认"),
          detail: String(msg.message || msg.title || "请确认下一步操作"),
          cwd: this.snapshot.cwd,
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
      this.activeAssistantMsg = null;
      this.activeReasoningMsg = null;
      for (const m of this.snapshot.messages) {
        if (m.streaming) m.streaming = false;
      }
      this.snapshot.canInterrupt = false;
      if (this.snapshot.state !== "error") {
        this.snapshot.completedTasks += 1;
        this.snapshot.state = "complete";
      }
      const captured = this.onCaptureDiff(this.snapshot.cwd);
      if (captured) this.snapshot.latestDiff = captured;
      this.callbacks.onUpdate();
    }
  }

  private writeJson(obj: Record<string, unknown>): void {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) return;
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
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
