import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SOURCE_META,
  clampRawText,
  redactText,
  sanitizeProjectName,
  type KanshanSession,
  type ManagedPermissionMode,
  type ManagedProviderId,
  type SessionLifecycleState,
  type SessionTraceStep,
} from "../../../shared/src/index.ts";
import { scrubPairingTokens } from "../bridge-auth.ts";
import { CodexAppServerHost, CodexManagedSession } from "./codex-provider.ts";
import { PiManagedSession } from "./pi-provider.ts";
import {
  getProviderDescriptor,
  hasVerifiedProviderProbeCache,
  probeManagedProviders,
  probeManagedProvidersAsync,
} from "./providers-probe.ts";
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

export function resolveCurrentUsername(): string {
  try {
    return os.userInfo().username || "";
  } catch {
    return "";
  }
}

export function scrubOsUsername(text: string, username = resolveCurrentUsername()): string {
  const clean = String(text ?? "");
  const user = username.trim();
  if (!user || user.length < 2) return clean;
  const escaped = user.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return clean.replace(new RegExp(escaped, "gi"), "[用户]");
}

/**
 * Ensures public cloud-synced project names never expose the OS username even when a
 * custom home directory lives outside /Users or /home (e.g. /srv/accounts/<user>).
 */
export function sanitizePublicProjectName(
  cwd: string,
  rawProjectName: string,
  options?: {
    homedir?: string;
    username?: string;
    authTokens?: string[];
    maxLength?: number;
    deferUsernameScrub?: boolean;
  },
): string {
  const homedir = options?.homedir ?? os.homedir();
  const username = (options?.username ?? resolveCurrentUsername()).trim();
  const maxLength = options?.maxLength ?? 36;
  if (cwd && homedir) {
    try {
      if (path.resolve(cwd) === path.resolve(homedir)) {
        return "本地项目";
      }
    } catch {
      // ignore resolution error
    }
  }
  // Only scrub caller-supplied authTokens here so passive adapters never pre-scrub a shorter env/disk prefix
  // before the outbound boundary combines the full CLI + env + disk token list longest-first (F1/R2-1)
  const tokenScrubbed =
    options?.authTokens && options.authTokens.length > 0
      ? scrubPairingTokens(rawProjectName || "本地项目", options.authTokens)
      : rawProjectName || "本地项目";
  // When deferUsernameScrub is set (passive/pre-boundary projection), keep interior substrings (including UUIDs and OS username)
  // unmutated so sanitizeSessionForPublicSync can match full pairing tokens BEFORE pattern/username scrubbing (F2)
  if (options?.deferUsernameScrub) {
    const rawBase = clampRawText(tokenScrubbed || "本地项目", Math.max(maxLength, 1024));
    if (!rawBase || (username && rawBase.toLowerCase() === username.toLowerCase())) {
      return "本地项目";
    }
    return clampRawText(rawBase, maxLength);
  }
  const base = redactText(tokenScrubbed || "本地项目", Math.max(maxLength, 1024));
  if (!base || (username && base.toLowerCase() === username.toLowerCase())) {
    return "本地项目";
  }
  const scrubbed = scrubOsUsername(base, username);
  if (!scrubbed.replace(/\[用户\]|[-_./\s]/g, "")) {
    return "本地项目";
  }
  return redactText(scrubbed, maxLength);
}

/**
 * Captures staged index changes, unstaged working-tree changes, and untracked files separately
 * so staged edits are never masked by subsequent working-tree edits or unborn HEAD repos.
 */
export function captureGitDiff(cwd: string): string | undefined {
  if (!cwd || !fs.existsSync(cwd)) return undefined;
  const parts: string[] = [];

  let staged = "";
  try {
    staged = execFileSync("git", ["-C", cwd, "diff", "--cached", "--no-color", "--stat", "-p"], {
      encoding: "utf8",
      timeout: 1800,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    staged = "";
  }

  let unstaged = "";
  try {
    unstaged = execFileSync("git", ["-C", cwd, "diff", "--no-color", "--stat", "-p"], {
      encoding: "utf8",
      timeout: 1800,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    unstaged = "";
  }

  if (staged && unstaged) {
    parts.push(`Staged changes:\n${staged}`);
    parts.push(`Unstaged changes:\n${unstaged}`);
  } else if (staged) {
    parts.push(staged);
  } else if (unstaged) {
    parts.push(unstaged);
  }

  try {
    const status = execFileSync("git", ["-C", cwd, "status", "--porcelain"], {
      encoding: "utf8",
      timeout: 1200,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const untracked = status
      .split(/\r?\n/)
      .filter((line) => line.startsWith("?? "))
      .map((line) => line.slice(3).trim())
      .filter(Boolean);
    if (untracked.length > 0) {
      parts.push(`Untracked files:\n${untracked.map((f) => `+ ${f}`).join("\n")}`);
    }
  } catch {
    // ignore status failure
  }

  const combined = parts.join("\n\n").trim();
  return combined ? combined.slice(0, 28_000) : undefined;
}

function stateSummaryText(state: SessionLifecycleState, pendingCount: number): string {
  if (pendingCount > 0 || state === "needs_action") return "等待本机审批确认";
  if (state === "thinking") return "正在规划思路";
  if (state === "tool") return "正在执行工具";
  if (state === "working") return "正在生成回复";
  if (state === "error") return "本轮执行报错，详情见本机";
  if (state === "complete") return "本轮任务已完成";
  return "托管会话待命";
}

export class ManagedRuntimeManager {
  private readonly codexHost = new CodexAppServerHost();
  private readonly drivers = new Map<string, ManagedSessionDriver>();
  private readonly startingDrivers = new Set<ManagedSessionDriver>();
  private readonly retiredExternalIds = new Set<string>();
  private readonly listeners = new Set<(ev: ManagedSseEvent) => void>();
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;
  private onStateChangedCallback?: () => void;

  setOnStateChanged(cb: () => void): void {
    this.onStateChangedCallback = cb;
  }

  getProviders(force = false): ProviderDescriptor[] {
    return probeManagedProviders(force);
  }

  async refreshProviders(force = false): Promise<ProviderDescriptor[]> {
    return probeManagedProvidersAsync(force);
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
    const ids = new Set<string>(this.retiredExternalIds);
    for (const d of this.drivers.values()) {
      if (d.snapshot.externalId) {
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
    if (this.shuttingDown) {
      throw new Error("本机桥接正在关闭，无法启动新会话。");
    }
    if (!hasVerifiedProviderProbeCache()) {
      await probeManagedProvidersAsync(true);
    }
    if (this.shuttingDown) {
      throw new Error("本机桥接正在关闭，无法启动新会话。");
    }
    const providerDesc = getProviderDescriptor(input.provider);
    if (!providerDesc || !providerDesc.available) {
      throw new Error(providerDesc?.reasonUnavailable || `不支持的 Agent 类型：${input.provider}`);
    }
    const requestedMode = input.permissionMode ?? providerDesc.supportedPermissionModes[0] ?? "workspace-write";
    if (!providerDesc.supportedPermissionModes.includes(requestedMode)) {
      throw new Error(`${providerDesc.label} 暂不支持「${requestedMode}」权限模式。`);
    }

    const targetCwd = path.resolve(input.cwd || process.cwd());
    if (!fs.existsSync(targetCwd) || !fs.statSync(targetCwd).isDirectory()) {
      throw new Error(`项目目录不存在：${targetCwd}`);
    }

    const gitBranch = resolveGitBranch(targetCwd);
    const normalizedInput: StartManagedSessionInput = {
      ...input,
      cwd: targetCwd,
      permissionMode: requestedMode,
    };

    let driver: ManagedSessionDriver & { start(prompt: string): Promise<void> };
    const callbacks = {
      onUpdate: () => {
        if (!this.drivers.has(driver.snapshot.sessionId)) return;
        this.emit({ type: "session_updated", payload: { ...driver.snapshot } });
      },
      onApprovalRequested: (approval: PendingApproval) => {
        if (!this.drivers.has(driver.snapshot.sessionId)) return;
        this.emit({ type: "approval_requested", payload: approval });
      },
      onApprovalResolved: (sessionId: string, approvalId: string) => {
        if (!this.drivers.has(sessionId)) return;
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

    if (this.shuttingDown) {
      throw new Error("本机桥接正在关闭，无法启动新会话。");
    }
    this.startingDrivers.add(driver);
    this.drivers.set(driver.snapshot.sessionId, driver);
    this.emit({ type: "session_updated", payload: { ...driver.snapshot } });

    try {
      await driver.start(input.prompt);
    } catch (err) {
      // If the provider created a live thread/session whose initial turn timed out ambiguously (so the provider
      // may still be executing it), retain the driver and attach its snapshot so HTTP callers & UI can open its live drawer (F4)
      if (!this.shuttingDown && driver.hasLiveUnconfirmedTurn?.()) {
        const retainedSnap = { ...driver.snapshot };
        this.emit({ type: "session_updated", payload: retainedSnap });
        const retainedErr = (err instanceof Error ? err : new Error(String(err))) as Error & {
          liveSession?: ManagedSessionSnapshot;
        };
        retainedErr.liveSession = retainedSnap;
        throw retainedErr;
      }
      // Close and unregister the partially started driver BEFORE removing so no orphaned notifications republish it
      this.drivers.delete(driver.snapshot.sessionId);
      await driver.close({ force: true }).catch(() => {});
      this.emit({ type: "session_removed", payload: { sessionId: driver.snapshot.sessionId } });
      throw err;
    } finally {
      this.startingDrivers.delete(driver);
    }

    if (this.shuttingDown) {
      this.drivers.delete(driver.snapshot.sessionId);
      await driver.close({ force: true }).catch(() => {});
      this.emit({ type: "session_removed", payload: { sessionId: driver.snapshot.sessionId } });
      throw new Error("本机桥接正在关闭，已终止新启动的会话。");
    }

    return { ...driver.snapshot };
  }

  async adoptSession(
    spec: AdoptSessionSpec,
    prompt: string,
    permissionMode?: ManagedPermissionMode,
  ): Promise<ManagedSessionSnapshot> {
    if (this.shuttingDown) {
      throw new Error("本机桥接正在关闭，无法接管会话。");
    }
    if (!hasVerifiedProviderProbeCache()) {
      await probeManagedProvidersAsync(true);
    }
    if (this.shuttingDown) {
      throw new Error("本机桥接正在关闭，无法接管会话。");
    }
    const providerDesc = getProviderDescriptor(spec.provider);
    if (!providerDesc || !providerDesc.available) {
      throw new Error(providerDesc?.reasonUnavailable || `本机未安装 ${spec.provider}`);
    }
    if (!providerDesc.supportsResume) {
      throw new Error(`${providerDesc.label} 当前版本不支持安全接管（resume/fork）。`);
    }
    const resolvedMode = permissionMode ?? providerDesc.supportedPermissionModes[0] ?? "workspace-write";
    if (!providerDesc.supportedPermissionModes.includes(resolvedMode)) {
      throw new Error(`${providerDesc.label} 暂不支持「${resolvedMode}」权限模式。`);
    }

    // Reuse an already-adopted active managed driver ONLY when permissionMode matches; never silently escalate/downgrade (F4)
    for (const driver of this.drivers.values()) {
      if (
        !driver.snapshot.exited &&
        driver.snapshot.provider === spec.provider &&
        (driver.snapshot.externalId === spec.externalId ||
          driver.snapshot.adoptedFromExternalId === spec.externalId)
      ) {
        if (driver.snapshot.permissionMode !== resolvedMode) {
          throw new Error(
            `该会话已以「${driver.snapshot.permissionMode}」模式接管运行，无法直接改用「${resolvedMode}」；请先关闭当前托管会话后再重新接管。`,
          );
        }
        if (prompt.trim()) {
          await driver.sendMessage(prompt.trim());
        }
        return { ...driver.snapshot };
      }
    }

    // Never silently substitute the bridge's launch directory when external cwd is unknown (F5)
    if (!spec.cwd || !fs.existsSync(spec.cwd) || !fs.statSync(spec.cwd).isDirectory()) {
      throw new Error("未能识别该外部会话的有效工作目录，无法安全接管。");
    }

    return this.startSession({
      provider: spec.provider,
      cwd: spec.cwd,
      prompt,
      permissionMode: resolvedMode,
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
    inputValue?: string,
  ): Promise<{ ok: boolean; message: string; session?: ManagedSessionSnapshot }> {
    const driver = this.drivers.get(sessionId);
    if (!driver) return { ok: false, message: "未找到对应的托管会话。" };
    const res = await driver.respondApproval(approvalId, decisionId, inputValue);
    return { ...res, session: { ...driver.snapshot } };
  }

  async closeSession(
    sessionId: string,
  ): Promise<{ ok: boolean; notFound?: boolean; message?: string }> {
    const driver = this.drivers.get(sessionId);
    if (!driver) return { ok: false, notFound: true, message: "未找到对应的托管会话。" };
    try {
      await driver.close({ force: false });
    } catch (err) {
      return {
        ok: false,
        message:
          err instanceof Error
            ? `未能中止当前执行，会话保持开启：${err.message}`
            : "未能中止当前执行，请先点击停止或稍后重试。",
      };
    }
    // Permanently retire bridge-created session IDs (fresh sessions or forks) so their transcripts never leak back via passive adapters (F1),
    // while releasing the original external ID of an in-place adopted session so the user can re-adopt it under a different permission mode (F8).
    if (
      driver.snapshot.externalId &&
      driver.snapshot.externalId !== driver.snapshot.adoptedFromExternalId
    ) {
      this.retiredExternalIds.add(driver.snapshot.externalId);
    }
    this.drivers.delete(sessionId);
    this.emit({ type: "session_removed", payload: { sessionId } });
    return { ok: true };
  }

  /**
   * Produces strictly privacy-safe public telemetry for Cloudflare room sync.
   * NEVER exports verbatim prompts, replies, reasoning, tool arguments, error text, or diffs off 127.0.0.1.
   */
  toRedactedKanshanSessions(authTokens?: string[]): KanshanSession[] {
    const out: KanshanSession[] = [];
    const canLocalOpen = process.platform === "darwin";
    // Only scrub when caller supplies the combined token list; otherwise preserve full length (up to 1024 chars)
    // so downstream sanitizeSessionForPublicSync can scrub CLI + env + disk tokens longest-first in one pass (F1/R2-1)
    const hasExplicitTokens = Boolean(authTokens && authTokens.length > 0);
    const stripTokens = (raw: string): string =>
      hasExplicitTokens
        ? scrubPairingTokens(raw, authTokens, { includeConfigured: true })
        : raw;
    const finalizeField = (raw: string): string =>
      hasExplicitTokens
        ? redactText(scrubOsUsername(stripTokens(raw)), 1024)
        : clampRawText(raw, 1024);

    for (const driver of this.drivers.values()) {
      const s = driver.snapshot;
      const meta = SOURCE_META[s.provider];
      const steps: SessionTraceStep[] = s.messages.slice(-7).map((m, stepIdx) => {
        // Emit opaque synthetic step IDs so raw provider toolCallId/item.id can never leak into public sync (F1)
        const safeStepId = `mstep-${stepIdx}`;
        if (m.role === "user") {
          return {
            id: safeStepId,
            timestamp: m.timestamp,
            kind: "user",
            label: "指令",
            detail: "已发送本机指令",
          };
        }
        if (m.role === "tool") {
          const toolLabel = finalizeField(m.toolName || "工具");
          const stText =
            m.toolStatus === "running"
              ? "执行中"
              : m.toolStatus === "failed"
                ? "执行失败"
                : m.toolStatus === "declined"
                  ? "已拒绝"
                  : "已完成";
          return {
            id: safeStepId,
            timestamp: m.timestamp,
            kind: "tool",
            label: toolLabel,
            detail: `工具 ${toolLabel} ${stText}`,
          };
        }
        if (m.role === "error") {
          return {
            id: safeStepId,
            timestamp: m.timestamp,
            kind: "error",
            label: "报错",
            detail: "本机执行报错，详情仅留 127.0.0.1",
          };
        }
        if (m.role === "reasoning") {
          return {
            id: safeStepId,
            timestamp: m.timestamp,
            kind: "info",
            label: "思考",
            detail: m.streaming ? "正在推理分析" : "已完成思考",
          };
        }
        if (m.role === "system") {
          return {
            id: safeStepId,
            timestamp: m.timestamp,
            kind: "info",
            label: "审批",
            detail: "已处理本机确认",
          };
        }
        return {
          id: safeStepId,
          timestamp: m.timestamp,
          kind: "assistant",
          label: "回复",
          detail: m.streaming ? "正在流式输出回复" : "已返回回复，全文仅留本机",
        };
      });

      const effectiveState: SessionLifecycleState =
        s.pendingApprovals.length > 0 ? "needs_action" : s.state;
      // Derive raw workspace basename from untruncated s.cwd when available so long pairing tokens (even containing UUIDs/username)
      // survive intact into both stripTokens and downstream sanitizeSessionForPublicSync (F1/F2/R2-1)
      const rawProjectBase = s.cwd
        ? sanitizeProjectName(stripTokens(s.cwd), 1024, { deferPatternRedaction: !hasExplicitTokens })
        : stripTokens(s.projectName);
      const safeProjectName = sanitizePublicProjectName(s.cwd, rawProjectBase, {
        authTokens: hasExplicitTokens ? authTokens : undefined,
        maxLength: 1024,
        deferUsernameScrub: !hasExplicitTokens,
      });
      const safeGitBranch = s.gitBranch ? finalizeField(s.gitBranch) : undefined;
      const safeModel = s.model ? finalizeField(s.model) : s.provider;

      out.push({
        sessionId: s.sessionId,
        source: s.provider as ManagedProviderId,
        sessionTitle: `${safeProjectName} ${meta.shortLabel} 托管`,
        projectName: safeProjectName,
        gitBranch: safeGitBranch,
        state: effectiveState,
        controlMode: "managed",
        pendingApprovalCount: s.pendingApprovals.length || undefined,
        summary: stateSummaryText(effectiveState, s.pendingApprovals.length),
        tokensUsed: s.tokensUsed,
        completedTasks: s.completedTasks,
        rescuedErrors: 0,
        model: safeModel,
        deskIndex: out.length,
        startedAt: s.startedAt,
        updatedAt: s.updatedAt,
        recentSteps: steps,
        localHints: {
          canOpenFolder: canLocalOpen && Boolean(s.cwd && fs.existsSync(s.cwd)),
          canAdopt: false,
          managedProvider: s.provider,
        },
        isDemo: false,
      });
    }
    return out;
  }

  async shutdown(): Promise<void> {
    // Reject new starts/adoptions immediately and drain both active and starting drivers until empty before stopping codexHost (F4/F6)
    this.shuttingDown = true;
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    const run = (async () => {
      const deadline = Date.now() + 5000;
      let codexHostClosed = false;
      while ((this.drivers.size > 0 || this.startingDrivers.size > 0) && Date.now() < deadline) {
        const batch = new Set<ManagedSessionDriver>([
          ...this.drivers.values(),
          ...this.startingDrivers.values(),
        ]);
        this.drivers.clear();
        if (batch.size > 0) {
          await Promise.all(Array.from(batch).map((d) => d.close({ force: true }).catch(() => {})));
        }
        if (!codexHostClosed && this.startingDrivers.size > 0) {
          // Reject any pending Codex thread/start RPCs so in-flight Codex starts unwind immediately during shutdown (F4)
          codexHostClosed = true;
          await this.codexHost.shutdown();
        }
        if (this.drivers.size === 0 && this.startingDrivers.size > 0) {
          await new Promise((r) => setTimeout(r, 20));
        }
      }
      await this.codexHost.shutdown();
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
