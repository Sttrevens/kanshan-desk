import { useEffect, useState } from "react";
import { FolderOpen, Play, X } from "lucide-react";
import type {
  ManagedPermissionMode,
  ManagedProviderId,
} from "../../../packages/shared/src/index.ts";
import type {
  LocalProviderInfo,
  ManagedSessionSnapshot,
  WorkspaceOption,
} from "../hooks/useLocalBridge.ts";

interface NewTaskSheetProps {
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

const PERMISSION_MODES: Array<{
  id: ManagedPermissionMode;
  label: string;
  hint: string;
}> = [
  { id: "ask", label: "逐项确认", hint: "执行命令或写入改动前在网页弹出审批卡片" },
  { id: "workspace-write", label: "目录内读写", hint: "允许在选定目录内自动读写代码" },
  { id: "read-only", label: "只读分析", hint: "只读代码与日志，不修改文件" },
];

export function NewTaskSheet({
  providers,
  workspaces,
  onClose,
  onStart,
  onCreated,
}: NewTaskSheetProps) {
  const firstAvailable = providers.find((p) => p.available)?.id ?? "codex";
  const [provider, setProvider] = useState<ManagedProviderId>(firstAvailable);
  const [cwd, setCwd] = useState<string>(workspaces[0]?.path ?? "");
  const [permissionMode, setPermissionMode] = useState<ManagedPermissionMode>("ask");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!cwd && workspaces[0]?.path) {
      setCwd(workspaces[0].path);
    }
  }, [workspaces, cwd]);

  const activeMode = PERMISSION_MODES.find((m) => m.id === permissionMode) ?? PERMISSION_MODES[0];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt || busy) return;
    setBusy(true);
    setError(null);
    const res = await onStart({
      provider,
      cwd: cwd.trim(),
      prompt: cleanPrompt,
      permissionMode,
    });
    setBusy(false);
    if (res.ok && res.session) {
      onCreated(res.session);
    } else {
      setError(res.message || "启动任务失败。");
    }
  };

  return (
    <form className="new-task-sheet" onSubmit={handleSubmit}>
      <div className="drill-head">
        <strong style={{ fontSize: 14 }}>新建本机托管任务</strong>
        <button type="button" className="icon-mini-btn" onClick={onClose} aria-label="关闭新建任务">
          <X size={14} />
        </button>
      </div>

      <div className="field-block">
        <span className="field-label">选择 Agent</span>
        <div className="chip-grid">
          {providers.map((p) => (
            <button
              key={p.id}
              type="button"
              disabled={!p.available}
              title={p.reasonUnavailable || p.label}
              className={`choice-pill ${provider === p.id ? "active" : ""}`}
              onClick={() => setProvider(p.id)}
            >
              <span>{p.label}</span>
              {!p.available && <span className="pill-sub">未安装</span>}
            </button>
          ))}
        </div>
      </div>

      <div className="field-block">
        <label className="field-label" htmlFor="kanshan-new-cwd">
          工作目录
        </label>
        <input
          id="kanshan-new-cwd"
          className="text-input"
          value={cwd}
          onChange={(e) => setCwd(e.target.value)}
          placeholder="输入本机项目绝对路径"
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
        <span className="field-label">执行权限</span>
        <div className="chip-grid">
          {PERMISSION_MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              className={`choice-pill ${permissionMode === m.id ? "active" : ""}`}
              onClick={() => setPermissionMode(m.id)}
            >
              {m.label}
            </button>
          ))}
        </div>
        <span className="panel-sub" style={{ fontSize: 11 }}>{activeMode.hint}</span>
      </div>

      <div className="field-block">
        <label className="field-label" htmlFor="kanshan-new-prompt">
          任务指令
        </label>
        <textarea
          id="kanshan-new-prompt"
          className="composer-textarea"
          rows={3}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="例如：检查当前仓库单测并修复失败用例"
        />
      </div>

      {error && <div className="feedback-banner error-tone">{error}</div>}

      <div className="action-row">
        <button
          type="submit"
          className="primary-btn"
          disabled={!prompt.trim() || busy}
          aria-busy={busy}
        >
          <Play size={13} />
          <span>启动任务</span>
        </button>
        <button type="button" className="ghost-btn" onClick={onClose} disabled={busy}>
          取消
        </button>
      </div>
    </form>
  );
}
