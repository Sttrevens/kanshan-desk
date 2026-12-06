import { useState } from "react";
import { Check, Copy, KeyRound, ShieldCheck, Terminal } from "lucide-react";
import { COPY } from "../copy.ts";
import type { LocalBridgeState } from "../hooks/useLocalBridge.ts";

interface BridgePanelProps {
  roomId: string;
  bridgeConnectedAt: number | null;
  clientSecret: string;
  hasServerSecret: boolean;
  localBridge: LocalBridgeState;
  onChangeRoom: (nextRoom: string) => void;
  onSaveSecret: (secret: string) => void;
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
  const [roomDraft, setRoomDraft] = useState(roomId);
  const [secretDraft, setSecretDraft] = useState(clientSecret);
  const [tokenDraft, setTokenDraft] = useState(localBridge.bridgeToken);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const origin = typeof window !== "undefined" ? window.location.origin : "https://agentpet.4dgames.space";
  const bridgeCmd = `{ [ -d ~/.kanshan-desk ] && git -C ~/.kanshan-desk pull --ff-only -q 2>/dev/null || [ -d ~/.kanshan-desk ] || git clone --depth 1 https://github.com/Sttrevens/kanshan-desk.git ~/.kanshan-desk; } && node --experimental-strip-types ~/.kanshan-desk/packages/bridge/src/cli.ts --server ${origin} --room ${roomId}`;
  const pushExample = `curl -sS -X POST ${origin}/api/rooms/${roomId}/events -H "Content-Type: application/json" -d '{"event":{"source":"mcp-custom","sessionId":"my-agent","sessionTitle":"自定义 Agent","status":"working","summary":"运行中","tokensDelta":1200}}'`;

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(bridgeCmd);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <>
      <div>
        <h2 className="panel-heading">{COPY.bridgeTitle}</h2>
        <p className="panel-sub">{COPY.bridgeSubtitle}</p>
      </div>

      <div className="detail-section" style={{ borderTop: 0, paddingTop: 0 }}>
        <strong style={{ fontSize: 13 }}>
          <ShieldCheck size={13} style={{ verticalAlign: "-2px", marginRight: 5 }} />
          {COPY.bridgePairTitle}
        </strong>
        <p className="panel-sub" style={{ fontSize: 12 }}>
          {localBridge.localOnline && localBridge.authenticated
            ? COPY.bridgePairConnected
            : localBridge.localOnline
              ? COPY.bridgePairNeeded
              : "启动下方本机命令后，终端会打印配对口令和直连链接。口令仅保存在当前浏览器本地。"}
        </p>
        <div className="action-row">
          <input
            type="password"
            className="text-input"
            style={{ flex: 1 }}
            value={tokenDraft}
            onChange={(e) => setTokenDraft(e.target.value)}
            placeholder={COPY.bridgePairPlaceholder}
          />
          <button
            type="button"
            className="primary-btn"
            onClick={() => localBridge.saveToken(tokenDraft)}
          >
            {COPY.bridgePairSave}
          </button>
          {localBridge.bridgeToken && (
            <button
              type="button"
              className="ghost-btn"
              onClick={() => {
                setTokenDraft("");
                localBridge.clearToken();
              }}
            >
              {COPY.bridgePairClear}
            </button>
          )}
        </div>
        {localBridge.providers.length > 0 && (
          <div className="chip-grid" style={{ marginTop: 8 }}>
            {localBridge.providers.map((p) => (
              <span
                key={p.id}
                className={`unlock-pill ${p.available ? "earned" : ""}`}
                title={p.reasonUnavailable || `${p.label} 已就绪`}
              >
                {p.shortLabel} {p.available ? "可托管" : "未安装"}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="detail-section">
        <label style={{ fontSize: 12, fontWeight: 600 }} htmlFor="room-id-input">
          {COPY.bridgeRoomLabel}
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
            切换房间
          </button>
        </div>
        <p className="panel-sub" style={{ fontSize: 12 }}>
          {bridgeConnectedAt
            ? `本机采集器最近同步于 ${new Date(bridgeConnectedAt).toLocaleTimeString()}。`
            : "当前尚未收到本机采集器心跳，正显示内置演示会话。"}
        </p>
      </div>

      <div className="detail-section">
        <div className="session-row-top">
          <strong style={{ fontSize: 13 }}>
            <Terminal size={13} style={{ verticalAlign: "-2px", marginRight: 5 }} />
            本机启动命令
          </strong>
        </div>
        <pre className="code-block">{bridgeCmd}</pre>
        <p className="panel-sub" style={{ fontSize: 12 }}>
          任意终端目录直接粘贴运行（Node ≥ 24，零 npm 依赖）。支持托管 Codex、Pi、Claude Code、Antigravity CLI，同时默认旁观知乎看山工作台、Antigravity、Cursor 等外部进程。{COPY.bridgeCommandNote}
        </p>
        <button type="button" className="ghost-btn" onClick={copyCommand}>
          {copiedCmd ? <Check size={13} /> : <Copy size={13} />}
          <span>{copiedCmd ? "已复制命令" : "复制启动命令"}</span>
        </button>
      </div>

      <div className="detail-section">
        <strong style={{ fontSize: 13 }}>其他 Agent 主动上报（MCP / HTTP）</strong>
        <p className="panel-sub" style={{ fontSize: 12 }}>
          不限工具种类：任何 Agent 都能通过 MCP 工具 <code>report_agent_event</code> 或下方单条 HTTP 接口实时上报状态。
        </p>
        <pre className="code-block">{pushExample}</pre>
      </div>

      <div className="detail-section">
        <strong style={{ fontSize: 13 }}>
          <KeyRound size={13} style={{ verticalAlign: "-2px", marginRight: 5 }} />
          {COPY.bridgeSecretTitle}
        </strong>
        <p className="panel-sub" style={{ fontSize: 12 }}>
          {hasServerSecret
            ? "服务端已接入知乎开放平台凭证，热榜、搜索与直答均已可用。如需换用个人额度，可在此临时覆盖。"
            : "填入知乎开放平台个人中心（developer.zhihu.com/profile）生成的 Access Secret，即可开启全量知乎搜索与直答。"}
        </p>
        <input
          type="password"
          className="text-input"
          value={secretDraft}
          onChange={(e) => setSecretDraft(e.target.value)}
          placeholder={COPY.bridgeSecretPlaceholder}
        />
        <div className="action-row">
          <button
            type="button"
            className="primary-btn"
            onClick={() => onSaveSecret(secretDraft)}
          >
            {COPY.bridgeSecretSave}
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
              {COPY.bridgeSecretClear}
            </button>
          )}
        </div>
        {clientSecret && <div className="feedback-banner">{COPY.bridgeSecretSaved}</div>}
      </div>
    </>
  );
}
