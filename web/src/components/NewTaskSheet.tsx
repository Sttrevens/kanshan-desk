import { useEffect, useRef, useState } from "react";
import { FolderOpen, Play, X } from "lucide-react";
import type {
  ManagedPermissionMode,
  ManagedProviderId,
} from "../../../packages/shared/src/index.ts";
import {
  reconcileNewTaskSelection,
  selectProviderInForm,
  type LocalProviderInfo,
  type ManagedSessionSnapshot,
  type WorkspaceOption,
} from "../hooks/useLocalBridge.ts";
import { useI18n } from "../i18n.tsx";

interface NewTaskSheetProps {
  authenticated: boolean;
  startPending?: boolean;
  providers: LocalProviderInfo[];
  workspaces: WorkspaceOption[];
  onClose: () => void;
  onStart: (input: {
    provider: ManagedProviderId;
    cwd: string;
    prompt: string;
    permissionMode: ManagedPermissionMode;
  }) => Promise<{ ok: boolean; session?: ManagedSessionSnapshot; message?: string }>;
  onCreated: (session: ManagedSessionSnapshot) => void;
}

export function NewTaskSheet({
  authenticated,
  startPending = false,
  providers,
  workspaces,
  onClose,
  onStart,
  onCreated,
}: NewTaskSheetProps) {
  const { copy } = useI18n();
  const permissionMeta: Record<ManagedPermissionMode, { label: string; hint: string }> = {
    ask: { label: copy.permAskLabel, hint: copy.permAskHint },
    "workspace-write": { label: copy.permWriteLabel, hint: copy.permWriteHint },
    "host-write": { label: copy.permHostWriteLabel, hint: copy.permHostWriteHint },
    "read-only": { label: copy.permReadLabel, hint: copy.permReadHint },
  };
  const firstAvailable = providers.find((p) => p.available);
  const [provider, setProvider] = useState<ManagedProviderId | null>(firstAvailable?.id ?? null);
  const [cwd, setCwd] = useState<string>(workspaces[0]?.path ?? "");
  const [permissionMode, setPermissionMode] = useState<ManagedPermissionMode>(
    firstAvailable?.supportedPermissionModes?.[0] ?? "read-only",
  );
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const isBusy = busy || startPending;

  const reconciled = reconcileNewTaskSelection(provider, permissionMode, providers);
  const selectedProvider = reconciled.selectedProvider;
  const selectedProviderAvailable = reconciled.selectedAvailable;
  const selectedModeSupported = reconciled.selectedModeSupported;
  const supportedModes = reconciled.supportedModes;

  // Only auto-pick an available provider once when nothing is selected yet; never silently swap or widen permissions on refresh (F5)
  useEffect(() => {
    if (reconciled.provider !== provider) {
      setProvider(reconciled.provider);
      if (reconciled.permissionMode !== permissionMode) {
        setPermissionMode(reconciled.permissionMode);
      }
    }
  }, [reconciled.provider, reconciled.permissionMode, provider, permissionMode]);

  useEffect(() => {
    if (!cwd && workspaces[0]?.path) {
      setCwd(workspaces[0].path);
    }
  }, [workspaces, cwd]);

  const activeMeta = permissionMeta[permissionMode] ?? permissionMeta["read-only"];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanPrompt = prompt.trim();
    if (!authenticated || !cleanPrompt || !provider || !selectedProviderAvailable || !selectedModeSupported || isBusy) return;
    setBusy(true);
    setError(null);
    const res = await onStart({
      provider,
      cwd: cwd.trim(),
      prompt: cleanPrompt,
      permissionMode,
    });
    if (!mountedRef.current) return;
    setBusy(false);
    // If the bridge retained a live running session (including after an ambiguous initial-turn timeout),
    // transition into its live drawer instead of keeping the prompt armed for duplicate retries (F4)
    if (res.session) {
      onCreated(res.session);
    } else {
      setError(res.message || copy.newTaskFailFallback);
    }
  };

  return (
    <form className="new-task-sheet" onSubmit={handleSubmit}>
      <div className="drill-head">
        <strong style={{ fontSize: 14 }}>{copy.newTaskHeading}</strong>
        <button
          type="button"
          className="icon-mini-btn"
          disabled={isBusy}
          onClick={onClose}
          aria-label={copy.newTaskCloseAria}
        >
          <X size={14} />
        </button>
      </div>

      <div className="field-block">
        <span className="field-label">{copy.newTaskSelectAgent}</span>
        <div className="chip-grid">
          {providers.map((p) => (
            <button
              key={p.id}
              type="button"
              disabled={!p.available}
              title={p.reasonUnavailable || p.label}
              className={`choice-pill ${provider === p.id ? "active" : ""}`}
              onClick={() => {
                const next = selectProviderInForm(provider, permissionMode, p);
                setProvider(next.provider);
                setPermissionMode(next.permissionMode);
              }}
            >
              <span>{p.label}</span>
              {!p.available && <span className="pill-sub">{copy.bridgeProviderMissing}</span>}
            </button>
          ))}
        </div>
      </div>

      <div className="field-block">
        <label className="field-label" htmlFor="kanshan-new-cwd">
          {copy.newTaskWorkspace}
        </label>
        <input
          id="kanshan-new-cwd"
          className="text-input"
          value={cwd}
          onChange={(e) => setCwd(e.target.value)}
          placeholder={copy.newTaskWorkspacePlaceholder}
        />
        {workspaces.length > 0 && (
          <div className="chip-grid" style={{ marginTop: 6 }}>
            {workspaces.slice(0, 6).map((w) => (
              <button
                key={w.path}
                type="button"
                className={`dir-chip ${cwd === w.path ? "active" : ""}`}
                title={w.path}
                onClick={() => setCwd(w.path)}
              >
                <FolderOpen size={11} />
                <span>{w.name}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="field-block">
        <span className="field-label">{copy.newTaskPermission}</span>
        <div className="chip-grid">
          {supportedModes.map((modeId) => (
            <button
              key={modeId}
              type="button"
              className={`choice-pill ${permissionMode === modeId ? "active" : ""}`}
              onClick={() => setPermissionMode(modeId)}
            >
              {permissionMeta[modeId].label}
            </button>
          ))}
        </div>
        <span className="panel-sub" style={{ fontSize: 11 }}>
          {activeMeta.hint}
          {selectedProvider && !selectedProvider.supportsApprovals
            ? ` (${selectedProvider.label} ${copy.newTaskNoApprovalNote})`
            : ""}
        </span>
      </div>

      <div className="field-block">
        <label className="field-label" htmlFor="kanshan-new-prompt">
          {copy.newTaskPromptLabel}
        </label>
        <textarea
          id="kanshan-new-prompt"
          className="composer-textarea"
          rows={3}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder={copy.newTaskPromptPlaceholder}
        />
      </div>

      {!authenticated && (
        <div className="feedback-banner error-tone">{copy.newTaskBridgeReconnecting}</div>
      )}
      {provider !== null && !selectedProviderAvailable && (
        <div className="feedback-banner error-tone">
          {selectedProvider?.reasonUnavailable || copy.newTaskSelectedUnavailable}
        </div>
      )}
      {provider !== null && selectedProviderAvailable && !selectedModeSupported && (
        <div className="feedback-banner error-tone">{copy.newTaskModeUnavailable}</div>
      )}
      {error && <div className="feedback-banner error-tone">{error}</div>}

      <div className="action-row">
        <button
          type="submit"
          className="primary-btn"
          disabled={!authenticated || !selectedProviderAvailable || !selectedModeSupported || !prompt.trim() || isBusy}
          aria-busy={isBusy}
        >
          <Play size={13} />
          <span>{copy.newTaskStart}</span>
        </button>
        <button type="button" className="ghost-btn" onClick={onClose} disabled={isBusy}>
          {copy.newTaskCancel}
        </button>
      </div>
    </form>
  );
}
