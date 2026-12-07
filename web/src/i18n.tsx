import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  MCP_THEME_WORKFLOW_STEPS,
  SOURCE_META,
  type AgentSource,
  type DeskUnlock,
  type JournalEntry,
  type KanshanSession,
  type ThemePack,
} from "../../packages/shared/src/index.ts";
import { getCopy, type CopyDict, type Lang } from "./copy.ts";

const LANG_STORAGE_KEY = "kanshan_desk_lang";

function readInitialLang(): Lang {
  if (typeof window === "undefined") return "zh";
  const params = new URLSearchParams(window.location.search);
  const fromQuery = params.get("lang")?.trim().toLowerCase();
  if (fromQuery === "en" || fromQuery === "zh") {
    try {
      window.localStorage.setItem(LANG_STORAGE_KEY, fromQuery);
    } catch {
      // Ignore storage failures
    }
    return fromQuery;
  }
  try {
    const stored = window.localStorage.getItem(LANG_STORAGE_KEY);
    if (stored === "en" || stored === "zh") return stored;
  } catch {
    // Ignore storage failures
  }
  return "zh";
}

import { localizeTheme } from "./theme-i18n.ts";
export { localizeTheme };

const EN_RANK_MAP: Record<string, string> = {
  实习小看山: "Intern Kanshan",
  工位研究员: "Desk Researcher",
  高赞答主: "Top Contributor",
  盐选架构师: "Senior Architect",
  北极首席看山: "Chief Kanshan",
};

const EN_UNLOCK_MAP: Record<DeskUnlock["id"], string> = {
  succulent: "Desk succulent",
  zhihu_mug: "Blue mug",
  mech_keyboard: "Custom keyboard",
  crystal_globe: "Arctic globe",
  arctic_crown: "Honor badge",
};

const EN_DEMO_SESSIONS: Record<
  string,
  {
    sessionTitle: string;
    currentTask: string;
    summary: string;
    steps: Record<string, { label: string; detail: string }>;
  }
> = {
  "demo-kstation-01": {
    sessionTitle: "Refactor Zhihu Hot List wall screen",
    currentTask: "Build native Zhihu styling with Hot, Saved, and Following channel tabs",
    summary: "Syncing live Hot List refresh and Zhida cards in Zhihu K-Station",
    steps: {
      "d1-1": {
        label: "Prompt",
        detail: "Update the wall screen to native Zhihu styling with Hot, Saved, and Following tabs",
      },
      "d1-2": {
        label: "edit_file",
        detail: "Updated WallScreen.tsx underline tabs and Zhihu rank color scale",
      },
      "d1-3": {
        label: "run_command",
        detail: "npm test passed across shared, bridge, and OAuth unit suites",
      },
      "d1-4": {
        label: "Update",
        detail: "Deployed to Cloudflare and verified 1440x900 desktop rendering",
      },
    },
  },
  "demo-claude-02": {
    sessionTitle: "Validate MCP Theme Pack schema",
    currentTask: "Add upload_theme_backdrop boundary checks and 4-step workflow tests",
    summary: "Running unit tests for theme JSON coordinates and palette bounds",
    steps: {
      "d2-1": {
        label: "Prompt",
        detail: "Validate MCP tool coordinate bounds and the 450KB backdrop upload cap",
      },
      "d2-2": {
        label: "Edit",
        detail: "Wired upload_theme_backdrop in packages/mcp/src/handler.ts",
      },
      "d2-3": {
        label: "Bash",
        detail: "node --test packages/mcp/test/mcp.test.ts (all passing)",
      },
    },
  },
  "demo-codex-03": {
    sessionTitle: "Build cross-agent local bridge collector",
    currentTask: "Parse local JSONL traces and expose 127.0.0.1 jump and terminal resume endpoints",
    summary: "Checking redaction rules so local file paths and secrets stay on device",
    steps: {
      "d3-1": {
        label: "Prompt",
        detail: "Add generic --watch directory observer while skipping auth and secret files",
      },
      "d3-2": {
        label: "apply_patch",
        detail: "Added packages/bridge/src/adapters/generic-dir.ts",
      },
      "d3-3": {
        label: "Reasoning",
        detail: "Verified local path isolation so raw cwd stays on loopback only",
      },
    },
  },
  "demo-agy-04": {
    sessionTitle: "Digest today's Zhihu developer topics",
    currentTask: "Summarize AI engineering discussions from today's Hot List via Zhihu Zhida",
    summary: "Distilling 3 engineering takeaways from the live Zhihu Hot List",
    steps: {
      "d4-1": {
        label: "Prompt",
        detail: "Fetch top Hot List items and filter for AI and developer tool threads",
      },
      "d4-2": {
        label: "zhida_ask",
        detail: "Called zhida-fast-1p5 to summarize 4 top-voted Zhihu discussions",
      },
    },
  },
  "demo-pi-05": {
    sessionTitle: "Durable background research worker",
    currentTask: "Maintain crash-recoverable SQLite WAL ledger for long-running research jobs",
    summary: "Previous research checkpoint saved. Resting in the break area",
    steps: {
      "d5-1": {
        label: "Prompt",
        detail: "Persist long-running research runs and verify WAL crash recovery",
      },
      "d5-2": {
        label: "Done",
        detail: "Committed 2 checkpoints and waiting for the next scheduled run",
      },
    },
  },
};

const EN_DEMO_JOURNAL: Record<string, { headline: string; detail: string }> = {
  "j-seed-1": {
    headline: "Claude Code finished Theme Pack schema validation",
    detail: "Added 6 boundary cases with all tests passing, using 18.4k tokens.",
  },
  "j-seed-2": {
    headline: "Synced today's Zhihu Hot List during a break",
    detail: "The wall screen refreshed with live topics. Click any entry to dispatch a Liu Kanshan brief.",
  },
};

export const MCP_THEME_WORKFLOW_STEPS_EN = [
  "1. Call get_theme_schema to fetch the ThemePack JSON Schema and 2.5D dioramaPromptTemplate.",
  "2. Generate a 16:9 text-free, character-free 2.5D room backdrop with an empty dark screen frame on the upper wall, compressed under 450KB JPEG/WebP.",
  "3. Call upload_theme_backdrop with the base64 backdrop to receive a hosted backdropUrl (optionally passing detected wallScreen coordinates).",
  "4. Call upsert_theme_pack with backdropImage, palette, character.accessory, and copyMap to hot-swap the room immediately.",
] as const;

function ownGet<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

export function localizeRank(rankTitle: string, lang: Lang): string {
  if (lang === "zh") return rankTitle;
  return ownGet(EN_RANK_MAP, rankTitle) ?? rankTitle;
}

export function localizeUnlock(id: DeskUnlock["id"], fallbackLabel: string, lang: Lang): string {
  if (lang === "zh") return fallbackLabel;
  return ownGet(EN_UNLOCK_MAP, id) ?? fallbackLabel;
}

export function localizeSourceMeta(source: AgentSource, lang: Lang) {
  const base = SOURCE_META[source];
  if (lang === "zh") return base;
  if (source === "kstation") return { ...base, label: "Zhihu K-Station", shortLabel: "K-Station" };
  if (source === "zhihu-task") return { ...base, label: "Zhihu Task", shortLabel: "Zhida" };
  if (source === "mcp-custom") return { ...base, label: "MCP Agent", shortLabel: "MCP" };
  return base;
}

export function localizeSession(session: KanshanSession, lang: Lang): KanshanSession {
  if (lang === "zh" || !session.isDemo) return session;
  const ov = ownGet(EN_DEMO_SESSIONS, session.sessionId);
  if (!ov) return session;
  return {
    ...session,
    sessionTitle: ov.sessionTitle,
    currentTask: ov.currentTask,
    summary: ov.summary,
    recentSteps: session.recentSteps?.map((st) => {
      const sv = ownGet(ov.steps, st.id);
      return sv ? { ...st, label: sv.label, detail: sv.detail } : st;
    }),
  };
}

export function localizeJournalEntry(entry: JournalEntry, lang: Lang): JournalEntry {
  if (lang === "zh") return entry;
  const ov = ownGet(EN_DEMO_JOURNAL, entry.id);
  if (!ov) return entry;
  return { ...entry, headline: ov.headline, detail: ov.detail };
}

export function getMcpWorkflowSteps(lang: Lang): readonly string[] {
  return lang === "en" ? MCP_THEME_WORKFLOW_STEPS_EN : MCP_THEME_WORKFLOW_STEPS;
}

interface I18nContextValue {
  lang: Lang;
  setLang: (next: Lang) => void;
  toggleLang: () => void;
  copy: CopyDict;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(readInitialLang);

  const setLang = useCallback((next: Lang) => {
    setLangState(next);
    try {
      window.localStorage.setItem(LANG_STORAGE_KEY, next);
      const url = new URL(window.location.href);
      if (next === "en") url.searchParams.set("lang", "en");
      else url.searchParams.delete("lang");
      window.history.replaceState({}, "", url.toString());
    } catch {
      // Ignore history/storage failures
    }
  }, []);

  const toggleLang = useCallback(() => {
    setLang(lang === "zh" ? "en" : "zh");
  }, [lang, setLang]);

  useEffect(() => {
    document.documentElement.lang = lang === "en" ? "en" : "zh-CN";
    document.title = getCopy(lang).pageTitle;
  }, [lang]);

  const value = useMemo<I18nContextValue>(
    () => ({ lang, setLang, toggleLang, copy: getCopy(lang) }),
    [lang, setLang, toggleLang],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    return { lang: "zh", setLang: () => {}, toggleLang: () => {}, copy: getCopy("zh") };
  }
  return ctx;
}
