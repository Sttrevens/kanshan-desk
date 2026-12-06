import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  redactText,
  type KanshanSession,
  type ManagedPermissionMode,
  type ManagedProviderId,
  type SessionTraceStep,
} from "../../../shared/src/index.ts";
import { CodexAppServerHost, CodexManagedSession } from "./codex-provider.ts";
import { PiManagedSession } from "./pi-provider.ts";
import { getProviderDescriptor, probeManagedProviders } from "./providers-probe.ts";
import { StreamJsonManagedSession } from "./stream-json-provider.ts";
import type {
  AdoptSessionSpec,
  ManagedSessionDriver,
  ManagedSessionSnapshot,
  PendingApproval,
  ProviderDescriptor,
  StartManagedSessionInput,
} from "./types.ts";

export interface ManagedSseEvent {
  type: "snapshot" | "session_updated" | "session_removed" | "approval_requested" | "approval_resolved";
  payload: unknown;
}

function resolveGitBranch(cwd: string): string | undefined {
  if (!cwd || !fs.existsSync(cwd)) return undefined;
  try {
    const out = execFileSync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
      timeout: 1200,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out && out !== "HEAD" ? out : undefined;
  } catch {
    return undefined;
  }
}

function captureGitDiff(cwd: string): string | undefined {
  if (!cwd || !fs.existsSync(cwd)) return undefined;
  try {
    const out = execFileSync("git", ["-C", cwd, "diff", "--no-color", "--stat", "-p"], {
      encoding: "utf8",
      timeout: 1800,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out ? out.slice(0, 28_000) : undefined;
  } catch {
    return undefined;
  }
}

export class ManagedRuntimeManager {
  private readonly codexHost = new CodexAppServerHost();
  private readonly drivers = new Map<string, ManagedSessionDriver>();
  private readonly listeners = new Set<(ev: ManagedSseEvent) => void>();
  private onStateChangedCallback?: () => void;

  setOnStateChanged(cb: () => void): void {
    this.onStateChangedCallback = cb;
  }

  getProviders(force = false): ProviderDescriptor[] {
    return probeManagedProviders(force);
  }

  subscribe(listener: (ev: ManagedSseEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(ev: ManagedSseEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(ev);
      } catch {
        // ignore broken subscriber
      }
    }
    this.onStateChangedCallback?.();
  }

  listSnapshots(): ManagedSessionSnapshot[] {
    return Array.from(this.drivers.values())
      .map((d) => ({ ...d.snapshot }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getSnapshot(sessionId: string): ManagedSessionSnapshot | undefined {
    const d = this.drivers.get(sessionId);
    return d ? { ...d.snapshot } : undefined;
  }

  listPendingApprovals(): PendingApproval[] {
    const out: PendingApproval[] = [];
    for (const d of this.drivers.values()) {
      for (const ap of d.snapshot.pendingApprovals) {
        out.push(ap);
      }
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  getManagedExternalIds(): Set<string> {
    const ids = new Set<string>();
    for (const d of this.drivers.values()) {
      if (d.snapshot.externalId && !d.snapshot.exited) {
        ids.add(d.snapshot.externalId);
      }
    }
    return ids;
  }

  listWorkspaces(extraDirs: string[] = []): Array<{ path: string; name: string }> {
    const seen = new Set<string>();
    const out: Array<{ path: string; name: string }> = [];

    const add = (dir: string | undefined) => {
      if (!dir) return;
      const resolved = path.resolve(dir);
      if (seen.has(resolved)) return;
      try {
        if (!fs.statSync(resolved).isDirectory()) return;
      } catch {
        return;
      }
      seen.add(resolved);
      out.push({ path: resolved, name: path.basename(resolved) || resolved });
    };

    for (const d of this.drivers.values()) add(d.snapshot.cwd);
    for (const dir of extraDirs) add(dir);
    add(process.cwd());

    // Scan common local dev roots lightly (depth 1-2) for quick workspace chips
    const roots = [
      path.join(os.homedir(), "src", "github.com"),
      path.join(os.homedir(), "Documents"),
    ];
    for (const root of roots) {
      if (out.length >= 10) break;
      if (!fs.existsSync(root)) continue;
      try {
        for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
          if (out.length >= 10) break;
          if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
          const p1 = path.join(root, ent.name);
          if (fs.existsSync(path.join(p1, ".git"))) {
            add(p1);
          } else {
            try {
              for (const sub of fs.readdirSync(p1, { withFileTypes: true })) {
                if (out.length >= 10) break;
                if (!sub.isDirectory() || sub.name.startsWith(".")) continue;
                const p2 = path.join(p1, sub.name);
                if (fs.existsSync(path.join(p2, ".git"))) add(p2);
              }
            } catch {
              // ignore
            }
          }
        }
      } catch {
        // ignore
      }
    }
    return out.slice(0, 10);
  }

  async startSession(input: StartManagedSessionInput): Promise<ManagedSessionSnapshot> {
    const providerDesc = getProviderDescriptor(input.provider);
    if (!providerDesc || !providerDesc.available) {
      throw new Error(providerDesc?.reasonUnavailable || `不支持的 Agent 类型：${input.provider}`);
    }
    const targetCwd = path.resolve(input.cwd || process.cwd());
    if (!fs.existsSync(targetCwd) || !fs.statSync(targetCwd).isDirectory()) {
      throw new Error(`项目目录不存在：${targetCwd}`);
    }

    const gitBranch = resolveGitBranch(targetCwd);
    const normalizedInput: StartManagedSessionInput = {
      ...input,
      cwd: targetCwd,
      permissionMode: input.permissionMode ?? "ask",
    };

    let driver: ManagedSessionDriver & { start(prompt: string): Promise<void> };
    const callbacks = {
      onUpdate: () => {
        this.emit({ type: "session_updated", payload: { ...driver.snapshot } });
      },
      onApprovalRequested: (approval: PendingApproval) => {
        this.emit({ type: "approval_requested", payload: approval });
      },
      onApprovalResolved: (sessionId: string, approvalId: string) => {
        this.emit({ type: "approval_resolved", payload: { sessionId, approvalId } });
      },
    };

    if (input.provider === "codex") {
      driver = new CodexManagedSession(
        this.codexHost,
        normalizedInput,
        gitBranch,
        callbacks,
        captureGitDiff,
      );
    } else if (input.provider === "pi-durable") {
      driver = new PiManagedSession(normalizedInput, gitBranch, callbacks, captureGitDiff);
    } else {
      driver = new StreamJsonManagedSession(
        input.provider,
        normalizedInput,
        gitBranch,
        callbacks,
        captureGitDiff,
      );
    }

    this.drivers.set(driver.snapshot.sessionId, driver);
    this.emit({ type: "session_updated", payload: { ...driver.snapshot } });

    try {
      await driver.start(input.prompt);
    } catch (err) {
      this.drivers.delete(driver.snapshot.sessionId);
      this.emit({ type: "session_removed", payload: { sessionId: driver.snapshot.sessionId } });
      throw err;
    }

    return { ...driver.snapshot };
  }

  async adoptSession(
    spec: AdoptSessionSpec,
    prompt: string,
    permissionMode: ManagedPermissionMode = "ask",
  ): Promise<ManagedSessionSnapshot> {
    // Reuse an already-adopted active managed driver for the same externalId
    for (const driver of this.drivers.values()) {
      if (
        !driver.snapshot.exited &&
        driver.snapshot.provider === spec.provider &&
        driver.snapshot.externalId === spec.externalId
      ) {
        if (prompt.trim()) {
          await driver.sendMessage(prompt.trim());
        }
        return { ...driver.snapshot };
      }
    }

    return this.startSession({
      provider: spec.provider,
      cwd: spec.cwd || process.cwd(),
      prompt,
      permissionMode,
      title: spec.title,
      externalId: spec.externalId,
    });
  }

  async sendMessage(sessionId: string, text: string): Promise<ManagedSessionSnapshot> {
    const driver = this.drivers.get(sessionId);
    if (!driver) throw new Error("未找到对应的托管会话。");
    await driver.sendMessage(text);
    return { ...driver.snapshot };
  }

  async interruptSession(sessionId: string): Promise<ManagedSessionSnapshot> {
    const driver = this.drivers.get(sessionId);
    if (!driver) throw new Error("未找到对应的托管会话。");
    await driver.interrupt();
    return { ...driver.snapshot };
  }

  async respondApproval(
    sessionId: string,
    approvalId: string,
    decisionId: string,
  ): Promise<{ ok: boolean; message: string; session?: ManagedSessionSnapshot }> {
    const driver = this.drivers.get(sessionId);
    if (!driver) return { ok: false, message: "未找到对应的托管会话。" };
    const res = await driver.respondApproval(approvalId, decisionId);
    return { ...res, session: { ...driver.snapshot } };
  }

  async closeSession(sessionId: string): Promise<{ ok: boolean }> {
    const driver = this.drivers.get(sessionId);
    if (!driver) return { ok: false };
    await driver.close();
    this.drivers.delete(sessionId);
    this.emit({ type: "session_removed", payload: { sessionId } });
    return { ok: true };
  }

  /**
   * Produces redacted public-safe KanshanSession entries for cloud room sync
   * so Liu Kanshan animates live while full transcripts/code/diffs remain strictly on 127.0.0.1.
   */
  toRedactedKanshanSessions(): KanshanSession[] {
    const out: KanshanSession[] = [];
    for (const driver of this.drivers.values()) {
      const s = driver.snapshot;
      const steps: SessionTraceStep[] = s.messages.slice(-7).map((m) => ({
        id: m.id,
        timestamp: m.timestamp,
        kind:
          m.role === "user"
            ? "user"
            : m.role === "tool"
              ? "tool"
              : m.role === "error"
                ? "error"
                : m.role === "assistant"
                  ? "assistant"
                  : "info",
        label:
          m.role === "user"
            ? "指令"
            : m.role === "tool"
              ? redactText(m.toolName || "工具", 18)
              : m.role === "error"
                ? "报错"
                : m.role === "reasoning"
                  ? "思考"
                  : m.role === "system"
                    ? "审批"
                    : "回复",
        detail: redactText(m.title ? `${m.title}: ${m.text.split("\n")[0]}` : m.text.split("\n")[0], 96),
      }));

      const lastMsg = s.messages[s.messages.length - 1];
      const summary =
        s.pendingApprovals.length > 0
          ? `等待确认：${redactText(s.pendingApprovals[0].title, 60)}`
          : lastMsg
            ? redactText(lastMsg.text.split("\n")[0] || lastMsg.title || "托管运行中", 96)
            : "托管会话已就绪";

      out.push({
        sessionId: s.sessionId,
        source: s.provider as ManagedProviderId,
        sessionTitle: redactText(s.title, 36),
        projectName: s.projectName,
        gitBranch: s.gitBranch ? redactText(s.gitBranch, 36) : undefined,
        currentTask: redactText(s.title, 100),
        state: s.pendingApprovals.length > 0 ? "needs_action" : s.state,
        controlMode: "managed",
        pendingApprovalCount: s.pendingApprovals.length || undefined,
        summary,
        tokensUsed: s.tokensUsed,
        completedTasks: s.completedTasks,
        rescuedErrors: 0,
        model: s.model ? redactText(s.model, 32) : s.provider,
        deskIndex: out.length,
        startedAt: s.startedAt,
        updatedAt: s.updatedAt,
        lastErrorHint:
          s.state === "error"
            ? redactText(
                s.messages.findLast((m) => m.role === "error")?.text || s.exitError || "托管执行报错",
                100,
              )
            : undefined,
        recentSteps: steps,
        localHints: {
          canOpenFolder: Boolean(s.cwd && fs.existsSync(s.cwd)),
          canAdopt: false,
          managedProvider: s.provider,
        },
        isDemo: false,
      });
    }
    return out;
  }

  async shutdown(): Promise<void> {
    const tasks = Array.from(this.drivers.values()).map((d) => d.close().catch(() => {}));
    await Promise.all(tasks);
    this.drivers.clear();
    this.codexHost.shutdown();
  }
}
