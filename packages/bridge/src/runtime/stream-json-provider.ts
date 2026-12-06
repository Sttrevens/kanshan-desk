import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import {
  sanitizeProjectName,
  type ManagedPermissionMode,
} from "../../../shared/src/index.ts";
import { resolveExecutable } from "./providers-probe.ts";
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

function buildStreamJsonArgs(
  provider: "claude-code" | "antigravity",
  permissionMode: ManagedPermissionMode,
  externalId?: string,
): string[] {
  if (provider === "claude-code") {
    const modeMap: Record<ManagedPermissionMode, string> = {
      ask: "manual",
      "workspace-write": "acceptEdits",
      "read-only": "plan",
    };
    const args = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-prompts",
      "host",
      "--permission-mode",
      modeMap[permissionMode],
    ];
    if (externalId) {
      args.push("--resume", externalId);
    }
    return args;
  }

  // Antigravity CLI (`agy`) uses the same bidirectional stream-json wire protocol
  const agyModeMap: Record<ManagedPermissionMode, string> = {
    ask: "",
    "workspace-write": "accept-edits",
    "read-only": "plan",
  };
  const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json"];
  if (agyModeMap[permissionMode]) {
    args.push("--mode", agyModeMap[permissionMode]);
  }
  if (externalId) {
    args.push("--conversation", externalId);
  }
  return args;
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
  private readonly toolMsgs = new Map<string, ManagedMessage>();
  private readonly approvals = new Map<string, StreamJsonApprovalRecord>();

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
    const projectName = sanitizeProjectName(input.cwd || path.basename(process.cwd()));
    this.snapshot = {
      sessionId: `managed:${provider}:${shortId}`,
      externalId: input.externalId,
      provider,
      title: (input.title || input.prompt).trim().slice(0, 42) || `${projectName} ${provider}`,
      cwd: input.cwd,
      projectName,
      gitBranch,
      state: "thinking",
      permissionMode: input.permissionMode ?? "ask",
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
    const binName = this.provider === "claude-code" ? "claude" : "agy";
    const bin = resolveExecutable(binName);
    if (!bin) {
      throw new Error(`本机未检测到 ${binName} 命令。`);
    }

    const args = buildStreamJsonArgs(
      this.provider,
      this.snapshot.permissionMode,
      this.snapshot.externalId,
    );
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
          // ignore non-JSON output
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const txt = chunk.toString("utf8").trim();
      if (!txt) return;
      if (/error|failed|denied|expired|not authenticated/i.test(txt)) {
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

    child.on("exit", (code, signal) => {
      this.snapshot.exited = true;
      this.snapshot.canInterrupt = false;
      this.activeAssistantMsg = null;
      for (const m of this.snapshot.messages) {
        if (m.streaming) m.streaming = false;
      }
      this.approvals.clear();
      this.syncApprovalList();
      if (code && code !== 0 && !signal) {
        this.snapshot.state = "error";
        this.snapshot.exitError = `${binName} 退出 (code=${code})`;
      } else if (this.snapshot.state === "working" || this.snapshot.state === "thinking") {
        this.snapshot.state = "idle";
      }
      this.snapshot.updatedAt = Date.now();
      this.callbacks.onUpdate();
    });

    if (this.provider === "claude-code") {
      this.writeJson({
        type: "control_request",
        request_id: `init-${crypto.randomBytes(4).toString("hex")}`,
        request: { subtype: "initialize" },
      });
    }

    if (initialPrompt.trim()) {
      await this.sendMessage(initialPrompt.trim());
    }
  }

  async sendMessage(text: string): Promise<void> {
    const clean = text.trim();
    if (!clean) return;
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed || this.snapshot.exited) {
      throw new Error("该会话进程已退出，请重新创建任务。");
    }
    this.activeAssistantMsg = null;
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

    this.writeJson({
      type: "user",
      message: { role: "user", content: clean },
    });
  }

  async interrupt(): Promise<void> {
    if (!this.proc || this.snapshot.exited) return;
    if (this.provider === "claude-code") {
      this.writeJson({
        type: "control_request",
        request_id: `int-${crypto.randomBytes(4).toString("hex")}`,
        request: { subtype: "interrupt" },
      });
    } else {
      try {
        this.proc.kill("SIGINT");
      } catch {
        // ignore
      }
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
    this.approvals.delete(approvalId);
    this.syncApprovalList();

    const allow = decisionId === "allow";
    this.writeJson({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: rec.requestId,
        response: allow
          ? { behavior: "allow", updatedInput: rec.toolInput }
          : { behavior: "deny", message: "用户在看山工位拒绝了该工具执行。" },
      },
    });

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

  async close(): Promise<void> {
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
    if (this.proc && !this.proc.killed) {
      try {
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

    if (typeof msg.session_id === "string" && msg.session_id) {
      this.snapshot.externalId = msg.session_id;
    }

    if (type === "system") {
      if (msg.subtype === "init" && typeof msg.model === "string") {
        this.snapshot.model = msg.model;
      }
      this.callbacks.onUpdate();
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
      for (const m of this.snapshot.messages) {
        if (m.streaming) m.streaming = false;
      }
      this.snapshot.canInterrupt = false;
      const isErr =
        Boolean(msg.is_error) ||
        msg.subtype === "error" ||
        msg.terminal_reason === "api_error" ||
        this.snapshot.state === "error";
      if (isErr) {
        this.snapshot.state = "error";
      } else {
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
