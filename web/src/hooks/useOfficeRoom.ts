import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AgentEvent,
  OfficeRoomState,
  ProgressionSummary,
  ThemePack,
  ZhihuHotItem,
  ZhihuRescueNote,
} from "../../../packages/shared/src/index.ts";
import { BUILTIN_THEMES, computeProgression } from "../../../packages/shared/src/index.ts";

export interface RoomApiPayload {
  room: OfficeRoomState;
  activeTheme: ThemePack;
  themes: ThemePack[];
  progression: ProgressionSummary;
  rescueNote?: ZhihuRescueNote;
}

export interface HotListPayload {
  items: ZhihuHotItem[];
  source: "zhihu_open_api" | "zhihu_hot_live" | "fallback";
  degraded: boolean;
  notice?: string;
  hasAccessSecret: boolean;
}

const SECRET_STORAGE_KEY = "kanshan_desk_zhihu_secret";
const ROOM_STORAGE_KEY = "kanshan_desk_room_id";

function getInitialRoomId(): string {
  const params = new URLSearchParams(window.location.search);
  const fromQuery = params.get("room")?.trim();
  if (fromQuery) return fromQuery.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "public-demo";
  return localStorage.getItem(ROOM_STORAGE_KEY) || "public-demo";
}

export function useOfficeRoom() {
  const [roomId, setRoomIdState] = useState<string>(getInitialRoomId);
  const [clientSecret, setClientSecretState] = useState<string>(
    () => localStorage.getItem(SECRET_STORAGE_KEY) || "",
  );
  const [room, setRoom] = useState<OfficeRoomState | null>(null);
  const [activeTheme, setActiveTheme] = useState<ThemePack>(BUILTIN_THEMES[0]);
  const [themes, setThemes] = useState<ThemePack[]>(BUILTIN_THEMES);
  const [progression, setProgression] = useState<ProgressionSummary>(() => computeProgression([]));
  const [hotList, setHotList] = useState<HotListPayload>({
    items: [],
    source: "zhihu_hot_live",
    degraded: false,
    hasAccessSecret: false,
  });
  const [loadingHot, setLoadingHot] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const pollRef = useRef<number | null>(null);

  const authHeaders = useCallback((): Record<string, string> => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (clientSecret.trim()) {
      headers["X-Zhihu-Access-Secret"] = clientSecret.trim();
    }
    return headers;
  }, [clientSecret]);

  const applyPayload = useCallback((data: RoomApiPayload) => {
    if (data.room) setRoom(data.room);
    if (data.activeTheme) setActiveTheme(data.activeTheme);
    if (Array.isArray(data.themes) && data.themes.length > 0) setThemes(data.themes);
    if (data.progression) setProgression(data.progression);
  }, []);

  const fetchState = useCallback(async () => {
    try {
      const resp = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/state`);
      if (!resp.ok) return;
      const data = (await resp.json()) as RoomApiPayload;
      applyPayload(data);
    } catch {
      // Silent retry on next poll
    }
  }, [roomId, applyPayload]);

  const fetchHot = useCallback(
    async (force = false) => {
      setLoadingHot(true);
      try {
        const resp = await fetch(`/api/zhihu/hot?limit=15${force ? "&refresh=1" : ""}`, {
          headers: clientSecret.trim() ? { "X-Zhihu-Access-Secret": clientSecret.trim() } : undefined,
        });
        if (!resp.ok) return;
        const data = (await resp.json()) as HotListPayload;
        setHotList(data);
      } catch {
        setHotList((prev) => ({
          ...prev,
          degraded: true,
          notice: "拉取热榜超时，稍后可点刷新热榜重试。",
        }));
      } finally {
        setLoadingHot(false);
      }
    },
    [clientSecret],
  );

  useEffect(() => {
    fetchState();
    fetchHot(false);
    pollRef.current = window.setInterval(() => {
      fetchState();
    }, 3500);
    return () => {
      if (pollRef.current) window.clearInterval(pollRef.current);
    };
  }, [fetchState, fetchHot]);

  // Apply active theme palette tokens to document root
  useEffect(() => {
    const root = document.documentElement;
    const p = activeTheme.palette;
    root.style.setProperty("--bg-page", p.pageBg);
    root.style.setProperty("--bg-surface", p.surface);
    root.style.setProperty("--bg-muted", p.surfaceMuted);
    root.style.setProperty("--border-subtle", p.border);
    root.style.setProperty("--ink-primary", p.ink);
    root.style.setProperty("--ink-secondary", p.inkSecondary);
    root.style.setProperty("--accent", p.accent);
  }, [activeTheme]);

  const setRoomId = useCallback((next: string) => {
    const cleaned = next.trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "public-demo";
    localStorage.setItem(ROOM_STORAGE_KEY, cleaned);
    setRoomIdState(cleaned);
  }, []);

  const setClientSecret = useCallback((val: string) => {
    const cleaned = val.trim();
    if (cleaned) localStorage.setItem(SECRET_STORAGE_KEY, cleaned);
    else localStorage.removeItem(SECRET_STORAGE_KEY);
    setClientSecretState(cleaned);
  }, []);

  const sendEvent = useCallback(
    async (event: Partial<AgentEvent>) => {
      setBusyAction(true);
      try {
        const resp = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/events`, {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ event }),
        });
        const data = (await resp.json()) as RoomApiPayload & { error?: string };
        if (resp.ok) applyPayload(data);
        else if (data.error) setNotice(data.error);
      } finally {
        setBusyAction(false);
      }
    },
    [roomId, authHeaders, applyPayload],
  );

  const interact = useCallback(
    async (payload: Record<string, unknown>) => {
      const resp = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/interact`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(payload),
      });
      const data = (await resp.json()) as RoomApiPayload & { error?: string };
      if (resp.ok) applyPayload(data);
      else if (data.error) setNotice(data.error);
      return data;
    },
    [roomId, authHeaders, applyPayload],
  );

  const askZhihu = useCallback(
    async (opts: {
      query: string;
      context?: string;
      sessionId?: string;
      dispatchNewSession?: boolean;
      model?: "zhida-fast-1p5" | "zhida-thinking-1p5" | "zhida-agent";
    }) => {
      setBusyAction(true);
      setNotice(null);
      try {
        const resp = await fetch("/api/zhihu/ask", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ ...opts, roomId }),
        });
        const data = (await resp.json()) as RoomApiPayload & { error?: string };
        if (resp.ok) {
          applyPayload(data);
          return data;
        }
        setNotice(data.error || "知乎查询失败，请稍后重试。");
        return null;
      } catch {
        setNotice("网络连接失败，请检查服务是否在线。");
        return null;
      } finally {
        setBusyAction(false);
      }
    },
    [roomId, authHeaders, applyPayload],
  );

  const switchTheme = useCallback(
    async (themeId: string) => {
      setBusyAction(true);
      try {
        const resp = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/themes/activate`, {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ themeId }),
        });
        const data = (await resp.json()) as RoomApiPayload & { error?: string };
        if (resp.ok) applyPayload(data);
        else if (data.error) setNotice(data.error);
      } finally {
        setBusyAction(false);
      }
    },
    [roomId, authHeaders, applyPayload],
  );

  const createTheme = useCallback(
    async (input: { prompt?: string; theme?: unknown }) => {
      setBusyAction(true);
      setNotice(null);
      try {
        const resp = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/themes`, {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ ...input, activate: true, createdBy: "ai-workshop" }),
        });
        const data = (await resp.json()) as RoomApiPayload & { error?: string; theme?: ThemePack };
        if (resp.ok) {
          applyPayload(data);
          if (data.theme) setNotice(`已切换至「${data.theme.name}」`);
          return true;
        }
        setNotice(data.error || "主题包格式有误。");
        return false;
      } finally {
        setBusyAction(false);
      }
    },
    [roomId, authHeaders, applyPayload],
  );

  return {
    roomId,
    setRoomId,
    clientSecret,
    setClientSecret,
    room,
    activeTheme,
    themes,
    progression,
    hotList,
    loadingHot,
    busyAction,
    notice,
    setNotice,
    fetchHot,
    sendEvent,
    interact,
    askZhihu,
    switchTheme,
    createTheme,
  };
}
