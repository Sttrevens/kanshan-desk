import { useEffect, useState } from "react";
import { ShieldAlert } from "lucide-react";
import type { PendingApproval } from "../hooks/useLocalBridge.ts";
import { localizeSourceMeta, useI18n } from "../i18n.tsx";

interface ApprovalCardProps {
  approval: PendingApproval;
  showSessionLink?: boolean;
  sessionTitle?: string;
  onJumpSession?: (sessionId: string) => void;
  onDecide: (
    sessionId: string,
    approvalId: string,
    decisionId: string,
    inputValue?: string,
  ) => Promise<{ ok: boolean; message: string }>;
}

export function ApprovalCard({
  approval,
  showSessionLink,
  sessionTitle,
  onJumpSession,
  onDecide,
}: ApprovalCardProps) {
  const { lang, copy } = useI18n();
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [inputText, setInputText] = useState(approval.defaultValue ?? "");
  const meta = localizeSourceMeta(approval.provider, lang);
  const isTextInput = approval.kind === "input";

  useEffect(() => {
    setInputText(approval.defaultValue ?? "");
    setErrorMsg(null);
  }, [approval.id, approval.defaultValue]);

  const handleClick = async (decisionId: string) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await onDecide(
        approval.sessionId,
        approval.id,
        decisionId,
        isTextInput ? inputText : undefined,
      );
      if (res && !res.ok) {
        setErrorMsg(res.message || copy.bridgeErrApproveFail);
      }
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
      {isTextInput &&
        (approval.inputMultiline && !approval.inputSecret ? (
          <textarea
            className="composer-textarea approval-input"
            rows={3}
            disabled={busy}
            value={inputText}
            placeholder={approval.inputPlaceholder || copy.approvalInputPlaceholder}
            onChange={(e) => setInputText(e.target.value)}
          />
        ) : (
          <input
            type={approval.inputSecret ? "password" : "text"}
            autoComplete="off"
            className="text-input approval-input"
            disabled={busy}
            value={inputText}
            placeholder={approval.inputPlaceholder || copy.approvalInputPlaceholder}
            onChange={(e) => setInputText(e.target.value)}
          />
        ))}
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
      {errorMsg && <div className="feedback-banner error-tone">{errorMsg}</div>}
    </div>
  );
}
