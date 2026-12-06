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
  supportsApprovals: boolean;
  supportsResume: boolean;
  supportsDiff: boolean;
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
  kind: "command" | "file_change" | "tool" | "question";
  title: string;
  detail: string;
  command?: string;
  cwd?: string;
  createdAt: number;
  options: ApprovalDecisionOption[];
}

export interface ManagedSessionSnapshot {
  sessionId: string;
  externalId?: string;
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
  respondApproval(approvalId: string, decisionId: string): Promise<{ ok: boolean; message: string }>;
  close(): Promise<void>;
}
