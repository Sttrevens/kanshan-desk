export interface SafeHookMetadata {
  source?: string;
  event?: string;
  sessionId?: string;
  transcriptPath?: string;
  cwd?: string;
  model?: string;
  toolName?: string;
  pid?: number;
}

export interface ReportHookOptions {
  token?: string;
  tokenFile?: string;
  port?: number;
  runtimeFile?: string;
  timeoutMs?: number;
  resolvePid?: boolean;
  ignoreManagedGuard?: boolean;
}

export function resolveCallerAgentPid(ppid?: number): number | undefined;
export function extractSafeHookMetadata(
  stdinObj: unknown,
  overrides?: Record<string, unknown>,
): SafeHookMetadata;
export function reportHookEvent(
  payload: Record<string, unknown>,
  options?: ReportHookOptions,
): Promise<{ ok: boolean; status?: number; skipped?: string }>;
export function runHookReporterCli(argv?: string[]): Promise<void>;
