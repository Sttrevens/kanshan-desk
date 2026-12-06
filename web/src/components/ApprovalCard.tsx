import { useState } from "react";
import { ShieldAlert } from "lucide-react";
import { SOURCE_META } from "../../../packages/shared/src/index.ts";
import type { PendingApproval } from "../hooks/useLocalBridge.ts";

interface ApprovalCardProps {
  approval: PendingApproval;
  showSessionLink?: boolean;
  sessionTitle?: string;
  onJumpSession?: (sessionId: string) => void;
  onDecide: (sessionId: string, approvalId: string, decisionId: string) => Promise<{ ok: boolean; message: string }>;
}

export function ApprovalCard({
  approval,
  showSessionLink,
  sessionTitle,
  onJumpSession,
  onDecide,
}: ApprovalCardProps) {
  const [busy, setBusy] = useState(false);
  const meta = SOURCE_META[approval.provider];

  const handleClick = async (decisionId: string) => {
    setBusy(true);
    try {
      await onDecide(approval.sessionId, approval.id, decisionId);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="approval-card" role="alert">
      <div className="approval-card-head">
        <span className="approval-title">
          <ShieldAlert size={14} />
          <span>{approval.title}</span>
        </span>
        <span className="source-chip" style={{ background: meta.badgeColor }}>
          {meta.shortLabel}
        </span>
      </div>
      {showSessionLink && sessionTitle && (
        <button
          type="button"
          className="approval-session-link"
          onClick={() => onJumpSession?.(approval.sessionId)}
        >
          {sessionTitle}
        </button>
      )}
      <pre className="approval-detail">{approval.detail}</pre>
      <div className="action-row">
        {approval.options.map((opt) => (
          <button
            key={opt.id}
            type="button"
            disabled={busy}
            aria-busy={busy}
            className={
              opt.style === "primary"
                ? "primary-btn"
                : opt.style === "danger"
                  ? "danger-btn"
                  : "ghost-btn"
            }
            onClick={() => handleClick(opt.id)}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  );
}
