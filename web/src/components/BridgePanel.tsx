import { useEffect, useRef, useState } from "react";
import { Check, Copy, KeyRound, ShieldCheck, Terminal } from "lucide-react";
import {
  DEFAULT_BRIDGE_PORT,
  isValidBridgeToken,
  type LocalBridgeState,
} from "../hooks/useLocalBridge.ts";
import { useI18n } from "../i18n.tsx";

interface BridgePanelProps {
  roomId: string;
  bridgeConnectedAt: number | null;
  clientSecret: string;
  hasServerSecret: boolean;
  localBridge: LocalBridgeState;
  onChangeRoom: (nextRoom: string) => void;
  onSaveSecret: (secret: string) => void;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function buildSafeBridgeCommand(origin: string, roomId: string, token: string, port: number): string {
  const safeToken = isValidBridgeToken(token) ? token.trim() : "";
  const tokenPart = safeToken ? ` --token ${shellSingleQuote(safeToken)}` : "";
  const portPart = port !== DEFAULT_BRIDGE_PORT ? ` --action-port ${port}` : "";
  // Store checkout under ~/.kanshan-desk/repo so ~/.kanshan-desk/bridge-token never blocks git clone
  return `{ [ -d ~/.kanshan-desk/repo/.git ] && git -C ~/.kanshan-desk/repo pull --ff-only -q 2>/dev/null || [ -f ~/.kanshan-desk/repo/packages/bridge/src/cli.ts ] || (mkdir -p ~/.kanshan-desk && git clone --depth 1 https://github.com/Sttrevens/kanshan-desk.git ~/.kanshan-desk/repo); } && node --experimental-strip-types ~/.kanshan-desk/repo/packages/bridge/src/cli.ts --server ${shellSingleQuote(origin)} --room ${shellSingleQuote(roomId)}${portPart}${tokenPart}`;
}

export function BridgePanel({
  roomId,
  bridgeConnectedAt,
  clientSecret,
  hasServerSecret,
  localBridge,
  onChangeRoom,
  onSaveSecret,
}: BridgePanelProps) {
  const { lang, copy } = useI18n();
  const [roomDraft, setRoomDraft] = useState(roomId);
  const [secretDraft, setSecretDraft] = useState(clientSecret);
  const [tokenDraft, setTokenDraft] = useState(localBridge.bridgeToken);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const didAutoGenRef = useRef(false);

  useEffect(() => {
    if (!didAutoGenRef.current && !localBridge.bridgeToken) {
      didAutoGenRef.current = true;
      localBridge.ensureLocalToken();
    }
  }, [localBridge.bridgeToken, localBridge.ensureLocalToken]);

  useEffect(() => {
    setTokenDraft(localBridge.bridgeToken);
  }, [localBridge.bridgeToken]);

  const origin = typeof window !== "undefined" ? window.location.origin : "https://agentpet.4dgames.space";
  const bridgeCmd = buildSafeBridgeCommand(origin, roomId, localBridge.bridgeToken, localBridge.bridgePort);
  const pushTitle = lang === "en" ? "Custom Agent" : "自定义 Agent";
  const pushSummary = lang === "en" ? "Running" : "运行中";
  const pushExample = `curl -sS -X POST ${shellSingleQuote(`${origin}/api/rooms/${encodeURIComponent(roomId)}/events`)} -H "Content-Type: application/json" -d '{"event":{"source":"mcp-custom","sessionId":"my-agent","sessionTitle":"${pushTitle}","status":"working","summary":"${pushSummary}","tokensDelta":1200}}'`;

  const copyCommand = async () => {
    const activeToken = localBridge.bridgeToken || localBridge.ensureLocalToken();
    const cmdToCopy = buildSafeBridgeCommand(origin, roomId, activeToken, localBridge.bridgePort);
    try {
      await navigator.clipboard.writeText(cmdToCopy);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleSaveToken = () => {
    setTokenError(null);
    if (!tokenDraft.trim()) {
      localBridge.clearToken();
      return;
    }
    const ok = localBridge.saveToken(tokenDraft);
    if (!ok) {
      setTokenError(copy.bridgePairInvalid);
    }
  };

  return (
    <>
      <div>
        <h2 className="panel-heading">{copy.bridgeTitle}</h2>
        <p className="panel-sub">{copy.bridgeSubtitle}</p>
      </div>

      <div className="detail-section" style={{ borderTop: 0, paddingTop: 0 }}>
        <strong style={{ fontSize: 13 }}>
          <ShieldCheck size={13} style={{ verticalAlign: "-2px", marginRight: 5 }} />
          {copy.bridgePairTitle}
        </strong>
        <p className="panel-sub" style={{ fontSize: 12 }}>
          {localBridge.localOnline && localBridge.authenticated
            ? `${copy.bridgePairConnected}${copy.bridgePairPortPrefix}${localBridge.bridgePort}${copy.bridgePairPortSuffix}`
            : localBridge.localOnline
              ? copy.bridgePairNeeded
              : copy.bridgePairAutoNote}
        </p>
        <div className="action-row">
          <input
            type="password"
            className="text-input"
            style={{ flex: 1 }}
            value={tokenDraft}
            onChange={(e) => setTokenDraft(e.target.value)}
            placeholder={copy.bridgePairPlaceholder}
          />
          <button
            type="button"
            className="primary-btn"
            onClick={handleSaveToken}
          >
            {copy.bridgePairSave}
          </button>
          {localBridge.bridgeToken && (
            <button
              type="button"
              className="ghost-btn"
              onClick={() => {
                setTokenDraft("");
                setTokenError(null);
                localBridge.clearToken();
              }}
            >
              {copy.bridgePairClear}
            </button>
          )}
        </div>
        {tokenError && <div className="feedback-banner error-tone">{tokenError}</div>}
        {localBridge.providers.length > 0 && (
          <div className="chip-grid" style={{ marginTop: 8 }}>
            {localBridge.providers.map((p) => (
              <span
                key={p.id}
                className={`unlock-pill ${p.available ? "earned" : ""}`}
                title={p.reasonUnavailable || `${p.label} ${copy.bridgeProviderReadyTitle}`}
              >
                {p.shortLabel} {p.available ? copy.bridgeProviderReady : copy.bridgeProviderMissing}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="detail-section">
        <label style={{ fontSize: 12, fontWeight: 600 }} htmlFor="room-id-input">
          {copy.bridgeRoomLabel}
        </label>
        <div className="action-row">
          <input
            id="room-id-input"
            className="text-input"
            style={{ flex: 1 }}
            value={roomDraft}
            onChange={(e) => setRoomDraft(e.target.value)}
          />
          <button
            type="button"
            className="primary-btn"
            onClick={() => onChangeRoom(roomDraft)}
          >
            {copy.bridgeSwitchRoom}
          </button>
        </div>
        <p className="panel-sub" style={{ fontSize: 12 }}>
          {bridgeConnectedAt
            ? `${copy.bridgeSyncAtPrefix}${new Date(bridgeConnectedAt).toLocaleTimeString()}${copy.bridgeSyncAtSuffix}`
            : copy.bridgeSyncWaiting}
        </p>
      </div>

      <div className="detail-section">
        <div className="session-row-top">
          <strong style={{ fontSize: 13 }}>
            <Terminal size={13} style={{ verticalAlign: "-2px", marginRight: 5 }} />
            {copy.bridgeCommandHeading}
          </strong>
        </div>
        <pre className="code-block">{bridgeCmd}</pre>
        <p className="panel-sub" style={{ fontSize: 12 }}>
          {copy.bridgeCommandGuide} <code>--open</code>{lang === "en" ? ". " : "。"}{copy.bridgeCommandNote}
        </p>
        <button type="button" className="ghost-btn" onClick={copyCommand}>
          {copiedCmd ? <Check size={13} /> : <Copy size={13} />}
          <span>{copiedCmd ? copy.bridgeCopiedCmd : copy.bridgeCopyCmd}</span>
        </button>
      </div>

      <div className="detail-section">
        <strong style={{ fontSize: 13 }}>{copy.bridgeCustomReportHeading}</strong>
        <p className="panel-sub" style={{ fontSize: 12 }}>
          {copy.bridgeCustomReportLead}
          <code>report_agent_event</code>
          {copy.bridgeCustomReportTail}
        </p>
        <pre className="code-block">{pushExample}</pre>
      </div>

      <div className="detail-section">
        <strong style={{ fontSize: 13 }}>
          <KeyRound size={13} style={{ verticalAlign: "-2px", marginRight: 5 }} />
          {copy.bridgeSecretTitle}
        </strong>
        <p className="panel-sub" style={{ fontSize: 12 }}>
          {hasServerSecret ? copy.bridgeSecretServerReady : copy.bridgeSecretNeedKey}
        </p>
        <input
          type="password"
          className="text-input"
          value={secretDraft}
          onChange={(e) => setSecretDraft(e.target.value)}
          placeholder={copy.bridgeSecretPlaceholder}
        />
        <div className="action-row">
          <button
            type="button"
            className="primary-btn"
            onClick={() => onSaveSecret(secretDraft)}
          >
            {copy.bridgeSecretSave}
          </button>
          {clientSecret && (
            <button
              type="button"
              className="ghost-btn"
              onClick={() => {
                setSecretDraft("");
                onSaveSecret("");
              }}
            >
              {copy.bridgeSecretClear}
            </button>
          )}
        </div>
        {clientSecret && <div className="feedback-banner">{copy.bridgeSecretSaved}</div>}
      </div>

      {localBridge.localOnline && localBridge.authenticated && localBridge.hooksStatus.length > 0 && (
        <div className="detail-section">
          <strong style={{ fontSize: 13 }}>{copy.bridgeHooksTitle}</strong>
          <p className="panel-sub" style={{ fontSize: 12 }}>
            {copy.bridgeHooksLead}
          </p>
          <div className="hooks-list">
            {localBridge.hooksStatus.map((hook) => (
              <div key={hook.tool} className="hooks-row">
                <div className="session-row-top">
                  <strong style={{ fontSize: 12 }}>{hook.label}</strong>
                  <span className={`unlock-pill ${hook.installed ? "earned" : ""}`}>
                    {!hook.detected
                      ? copy.bridgeHooksNotDetected
                      : hook.installed
                        ? copy.bridgeHooksInstalled
                        : copy.bridgeHooksNotInstalled}
                  </span>
                </div>
                <div className="panel-sub" style={{ fontSize: 11.5 }}>
                  {copy.bridgeHooksConfigLabel} <code>{hook.displayPath}</code>
                </div>
              </div>
            ))}
          </div>
          <div className="action-row">
            <button
              type="button"
              className="primary-btn"
              disabled={localBridge.hooksBusy || !localBridge.hooksStatus.some((h) => h.detected)}
              aria-busy={localBridge.hooksBusy}
              onClick={() => void localBridge.installLocalHooks()}
            >
              <span>{copy.bridgeHooksInstall}</span>
            </button>
            <button
              type="button"
              className="ghost-btn"
              disabled={localBridge.hooksBusy || !localBridge.hooksStatus.some((h) => h.installed)}
              aria-busy={localBridge.hooksBusy}
              onClick={() => void localBridge.uninstallLocalHooks()}
            >
              <span>{copy.bridgeHooksUninstall}</span>
            </button>
          </div>
          {localBridge.hooksFeedback && (
            <div className="feedback-banner" style={{ fontSize: 12 }}>
              {localBridge.hooksFeedback}
            </div>
          )}
        </div>
      )}
    </>
  );
}
