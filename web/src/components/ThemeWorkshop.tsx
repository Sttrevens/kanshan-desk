import { useState } from "react";
import { Check, Copy, Sparkles } from "lucide-react";
import type { ThemePack } from "../../../packages/shared/src/index.ts";
import type { OfficePendingState } from "../hooks/useOfficeRoom.ts";
import { getMcpWorkflowSteps, useI18n } from "../i18n.tsx";

interface ThemeWorkshopProps {
  roomId: string;
  themes: ThemePack[];
  rawThemes?: ThemePack[];
  activeTheme: ThemePack;
  rawActiveTheme?: ThemePack;
  pending: OfficePendingState;
  onSwitch: (themeId: string) => void;
  onGenerate: (prompt: string) => Promise<boolean>;
  onApplyJson: (themeObj: unknown) => Promise<boolean>;
}

export function ThemeWorkshop({
  roomId,
  themes,
  rawThemes,
  activeTheme,
  rawActiveTheme,
  pending,
  onSwitch,
  onGenerate,
  onApplyJson,
}: ThemeWorkshopProps) {
  const canonicalTheme = rawActiveTheme ?? activeTheme;
  const resolveCanonicalTheme = (themeId: string, fallback: ThemePack): ThemePack =>
    rawThemes?.find((rt) => rt.id === themeId) ?? fallback;
  const { lang, copy } = useI18n();
  const [prompt, setPrompt] = useState("");
  const [subTab, setSubTab] = useState<"mcp" | "json">("mcp");
  const [jsonDraft, setJsonDraft] = useState(() => JSON.stringify(canonicalTheme, null, 2));
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const origin = typeof window !== "undefined" ? window.location.origin : "https://agentpet.4dgames.space";
  const mcpSnippet = JSON.stringify(
    {
      mcpServers: {
        "kanshan-desk": {
          command: "node",
          args: ["--experimental-strip-types", "packages/mcp/src/stdio.ts"],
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
    if (!prompt.trim() || pending.creatingTheme) return;
    const ok = await onGenerate(prompt.trim());
    if (ok) setPrompt("");
  };

  const handleApplyJson = async () => {
    setJsonError(null);
    try {
      const parsed = JSON.parse(jsonDraft);
      const ok = await onApplyJson(parsed);
      if (!ok) setJsonError(copy.workshopJsonInvalidSchema);
    } catch {
      setJsonError(copy.workshopJsonSyntaxError);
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
        <h2 className="panel-heading">{copy.workshopTitle}</h2>
        <p className="panel-sub">{copy.workshopSubtitle}</p>
      </div>

      <div className="theme-list">
        {themes.map((t) => {
          const isActive = t.id === activeTheme.id;
          const kindLabel =
            t.kind === "primary"
              ? copy.workshopPrimaryTag
              : t.kind === "lightweight"
                ? copy.workshopLiteTag
                : copy.workshopCustomTag;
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
                disabled={isActive || pending.switchingThemeId === t.id}
                aria-busy={pending.switchingThemeId === t.id}
                onClick={() => {
                  onSwitch(t.id);
                  setJsonDraft(JSON.stringify(resolveCanonicalTheme(t.id, t), null, 2));
                }}
              >
                {isActive ? copy.workshopActiveState : copy.workshopSwitchAction}
              </button>
            </div>
          );
        })}
      </div>

      <form className="detail-section" onSubmit={handleGenerate}>
        <label style={{ fontSize: 13, fontWeight: 600 }} htmlFor="theme-prompt-input">
          {copy.workshopPromptLabel}
        </label>
        <input
          id="theme-prompt-input"
          className="text-input"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder={copy.workshopPromptPlaceholder}
        />
        <div className="action-row">
          <button
            type="submit"
            className="primary-btn"
            disabled={!prompt.trim() || pending.creatingTheme}
            aria-busy={pending.creatingTheme}
          >
            <Sparkles size={14} />
            <span>{copy.workshopGenerateAction}</span>
          </button>
          <button
            type="button"
            className="ghost-btn"
            disabled={pending.creatingTheme}
            aria-busy={pending.creatingTheme}
            onClick={() => onGenerate(copy.workshopQuickRamenPrompt)}
          >
            {copy.workshopQuickRamen}
          </button>
          <button
            type="button"
            className="ghost-btn"
            disabled={pending.creatingTheme}
            aria-busy={pending.creatingTheme}
            onClick={() => onGenerate(copy.workshopQuickStarshipPrompt)}
          >
            {copy.workshopQuickStarship}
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
            {copy.workshopMcpTab}
          </button>
          <button
            type="button"
            className={subTab === "json" ? "nav-btn active" : "ghost-btn"}
            onClick={() => {
              setJsonDraft(JSON.stringify(canonicalTheme, null, 2));
              setSubTab("json");
            }}
          >
            {copy.workshopJsonTab}
          </button>
        </div>

        {subTab === "mcp" ? (
          <>
            <p className="panel-sub" style={{ fontSize: 12 }}>
              {copy.workshopMcpIntro}
            </p>
            <div className="rescue-box" style={{ gap: 5, fontSize: 12 }}>
              {getMcpWorkflowSteps(lang).map((step) => (
                <div key={step}>{step}</div>
              ))}
            </div>
            <pre className="code-block">{mcpSnippet}</pre>
            <button type="button" className="ghost-btn" onClick={copyMcp}>
              {copied ? <Check size={13} /> : <Copy size={13} />}
              <span>{copied ? copy.workshopCopiedAction : copy.workshopCopyAction}</span>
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
              disabled={pending.creatingTheme}
              aria-busy={pending.creatingTheme}
            >
              {copy.workshopJsonApplyAction}
            </button>
          </>
        )}
      </div>
    </>
  );
}
