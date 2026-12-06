import { useState } from "react";
import { Check, Copy, Sparkles } from "lucide-react";
import type { ThemePack } from "../../../packages/shared/src/index.ts";
import { COPY } from "../copy.ts";

interface ThemeWorkshopProps {
  roomId: string;
  themes: ThemePack[];
  activeTheme: ThemePack;
  busy: boolean;
  onSwitch: (themeId: string) => void;
  onGenerate: (prompt: string) => Promise<boolean>;
  onApplyJson: (themeObj: unknown) => Promise<boolean>;
}

export function ThemeWorkshop({
  roomId,
  themes,
  activeTheme,
  busy,
  onSwitch,
  onGenerate,
  onApplyJson,
}: ThemeWorkshopProps) {
  const [prompt, setPrompt] = useState("");
  const [subTab, setSubTab] = useState<"mcp" | "json">("mcp");
  const [jsonDraft, setJsonDraft] = useState(() => JSON.stringify(activeTheme, null, 2));
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const origin = typeof window !== "undefined" ? window.location.origin : "https://kanshan.4dgames.space";
  const mcpSnippet = JSON.stringify(
    {
      mcpServers: {
        "kanshan-desk": {
          command: "npx",
          args: ["tsx", "packages/mcp/src/stdio.ts"],
          env: {
            KANSHAN_SERVER_URL: origin,
            KANSHAN_ROOM_ID: roomId,
          },
        },
      },
      httpMcpEndpoint: `${origin}/api/mcp?roomId=${roomId}`,
    },
    null,
    2,
  );

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim() || busy) return;
    const ok = await onGenerate(prompt.trim());
    if (ok) setPrompt("");
  };

  const handleApplyJson = async () => {
    setJsonError(null);
    try {
      const parsed = JSON.parse(jsonDraft);
      const ok = await onApplyJson(parsed);
      if (!ok) setJsonError("主题校验未通过，请检查必填字段。");
    } catch {
      setJsonError("JSON 语法有误，请检查括号与引号。");
    }
  };

  const copyMcp = async () => {
    try {
      await navigator.clipboard.writeText(mcpSnippet);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failures
    }
  };

  return (
    <>
      <div>
        <h2 className="panel-heading">{COPY.workshopTitle}</h2>
        <p className="panel-sub">{COPY.workshopSubtitle}</p>
      </div>

      <div className="theme-list">
        {themes.map((t) => {
          const isActive = t.id === activeTheme.id;
          const kindLabel =
            t.kind === "primary"
              ? COPY.workshopPrimaryTag
              : t.kind === "lightweight"
                ? COPY.workshopLiteTag
                : COPY.workshopCustomTag;
          return (
            <div key={t.id} className={`theme-card ${isActive ? "active" : ""}`}>
              <div style={{ minWidth: 0 }}>
                <div className="theme-name">
                  {t.name}{" "}
                  <span style={{ fontWeight: 400, fontSize: 11, color: "var(--ink-secondary)" }}>
                    {kindLabel}
                  </span>
                </div>
                <div className="theme-desc">{t.tagline}</div>
              </div>
              <button
                type="button"
                className={isActive ? "ghost-btn" : "primary-btn"}
                disabled={isActive || busy}
                onClick={() => {
                  onSwitch(t.id);
                  setJsonDraft(JSON.stringify(t, null, 2));
                }}
              >
                {isActive ? COPY.workshopActiveState : COPY.workshopSwitchAction}
              </button>
            </div>
          );
        })}
      </div>

      <form className="detail-section" onSubmit={handleGenerate}>
        <label style={{ fontSize: 13, fontWeight: 600 }} htmlFor="theme-prompt-input">
          用一句话生成新主题包
        </label>
        <input
          id="theme-prompt-input"
          className="text-input"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder={COPY.workshopPromptPlaceholder}
        />
        <div className="action-row">
          <button
            type="submit"
            className="primary-btn"
            disabled={!prompt.trim() || busy}
            aria-busy={busy}
          >
            <Sparkles size={14} />
            <span>{COPY.workshopGenerateAction}</span>
          </button>
          <button
            type="button"
            className="ghost-btn"
            disabled={busy}
            onClick={() => onGenerate("深夜京都拉面馆")}
          >
            试切拉面馆
          </button>
          <button
            type="button"
            className="ghost-btn"
            disabled={busy}
            onClick={() => onGenerate("北极号轨道舰桥")}
          >
            试切轨道舰桥
          </button>
        </div>
      </form>

      <div className="detail-section">
        <div className="action-row">
          <button
            type="button"
            className={subTab === "mcp" ? "nav-btn active" : "ghost-btn"}
            onClick={() => setSubTab("mcp")}
          >
            {COPY.workshopMcpTab}
          </button>
          <button
            type="button"
            className={subTab === "json" ? "nav-btn active" : "ghost-btn"}
            onClick={() => {
              setJsonDraft(JSON.stringify(activeTheme, null, 2));
              setSubTab("json");
            }}
          >
            {COPY.workshopJsonTab}
          </button>
        </div>

        {subTab === "mcp" ? (
          <>
            <p className="panel-sub" style={{ fontSize: 12 }}>
              把下面配置放进看山工作台、Claude Code、Codex 或 Antigravity 的 MCP 设置里，对话即可生成并热切换自定义陪伴主题。
            </p>
            <pre className="code-block">{mcpSnippet}</pre>
            <button type="button" className="ghost-btn" onClick={copyMcp}>
              {copied ? <Check size={13} /> : <Copy size={13} />}
              <span>{copied ? COPY.workshopCopiedAction : COPY.workshopCopyAction}</span>
            </button>
          </>
        ) : (
          <>
            <textarea
              className="json-editor"
              value={jsonDraft}
              onChange={(e) => setJsonDraft(e.target.value)}
              spellCheck={false}
            />
            {jsonError && <div className="feedback-banner">{jsonError}</div>}
            <button
              type="button"
              className="primary-btn"
              onClick={handleApplyJson}
              disabled={busy}
            >
              {COPY.workshopJsonApplyAction}
            </button>
          </>
        )}
      </div>
    </>
  );
}
