import type {
  ManagedPermissionMode,
  ManagedProviderId,
  SessionLifecycleState,
} from "../../../shared/src/index.ts";

export interface ProviderDescriptor {
  id: ManagedProviderId;
  label: string;
  shortLabel: string;
  binary: string;
  available: boolean;
  binaryPath?: string;
  /** Resolved symlink target recorded at probe time so version-manager symlink swaps invalidate stale capabilities (F6). */
  binaryRealPath?: string;
  supportsApprovals: boolean;
  supportedPermissionModes: ManagedPermissionMode[];
  supportsResume: boolean;
  supportsDiff: boolean;
  /** Optional capability flag for CLIs whose `--mode` option may be absent on older builds (F8). */
  supportsMode?: boolean;
  /** Optional capability flag for Claude CLIs supporting `--include-partial-messages` (F8). */
  supportsPartialMessages?: boolean;
  reasonUnavailable?: string;
}

export interface ManagedMessage {
  id: string;
  role: "user" | "assistant" | "tool" | "reasoning" | "error" | "system";
  title?: string;
  text: string;
  toolName?: string;
  toolStatus?: "running" | "completed" | "failed" | "declined";
  timestamp: number;
  streaming?: boolean;
}

export interface ApprovalDecisionOption {
  id: string;
  label: string;
  style: "primary" | "secondary" | "danger";
}

export interface PendingApproval {
  id: string;
  sessionId: string;
  provider: ManagedProviderId;
  kind: "command" | "file_change" | "tool" | "question" | "input";
  title: string;
  detail: string;
  command?: string;
  cwd?: string;
  inputPlaceholder?: string;
  inputMultiline?: boolean;
  inputSecret?: boolean;
  defaultValue?: string;
  createdAt: number;
  options: ApprovalDecisionOption[];
}

export interface ManagedSessionSnapshot {
  sessionId: string;
  externalId?: string;
  adoptedFromExternalId?: string;
  provider: ManagedProviderId;
  title: string;
  cwd: string;
  projectName: string;
  gitBranch?: string;
  state: SessionLifecycleState;
  permissionMode: ManagedPermissionMode;
  model?: string;
  tokensUsed: number;
  completedTasks: number;
  startedAt: number;
  updatedAt: number;
  activeTurnId?: string;
  messages: ManagedMessage[];
  latestDiff?: string;
  pendingApprovals: PendingApproval[];
  canInterrupt: boolean;
  exited: boolean;
  exitError?: string;
}

export interface AdoptSessionSpec {
  provider: ManagedProviderId;
  externalId: string;
  cwd?: string;
  title?: string;
}

export interface StartManagedSessionInput {
  provider: ManagedProviderId;
  cwd: string;
  prompt: string;
  permissionMode?: ManagedPermissionMode;
  title?: string;
  externalId?: string;
}

export interface ManagedEventCallbacks {
  onUpdate: () => void;
  onApprovalRequested?: (approval: PendingApproval) => void;
  onApprovalResolved?: (sessionId: string, approvalId: string) => void;
}

export interface ManagedSessionDriver {
  readonly snapshot: ManagedSessionSnapshot;
  sendMessage(text: string): Promise<void>;
  interrupt(): Promise<void>;
  respondApproval(
    approvalId: string,
    decisionId: string,
    inputValue?: string,
  ): Promise<{ ok: boolean; message: string }>;
  close(options?: { force?: boolean }): Promise<void>;
  /** True when the provider created a live thread/session whose initial or active turn may still be running without a confirmed turnId (F4). */
  hasLiveUnconfirmedTurn?(): boolean;
}
