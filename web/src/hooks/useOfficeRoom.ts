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
import { getCopy, type Lang } from "../copy.ts";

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

export interface OAuthUser {
  uid: string;
  hashId: string;
  fullname: string;
  avatarPath: string;
  headline: string;
  url: string;
  personalRoomId: string;
}

export interface OAuthState {
  configured: boolean;
  authenticated: boolean;
  user: OAuthUser | null;
}

export interface PersonalFeedItem {
  id: string;
  kind: "collections" | "followees";
  title: string;
  subtitle: string;
  url: string;
  metaText: string;
}

export interface PersonalFeedState {
  collections: PersonalFeedItem[];
  followees: PersonalFeedItem[];
  loading: boolean;
  notice?: string;
}

const SECRET_STORAGE_KEY = "kanshan_desk_zhihu_secret";
const ROOM_STORAGE_KEY = "kanshan_desk_room_id";

/** Fine-grained in-flight state so one pending action never locks unrelated buttons. */
export interface OfficePendingState {
  asking: boolean;
  rescuingSessionId: string | null;
  coffeeSessionId: string | null;
  switchingThemeId: string | null;
  creatingTheme: boolean;
  sendingEvent: boolean;
}

const IDLE_PENDING: OfficePendingState = {
  asking: false,
  rescuingSessionId: null,
  coffeeSessionId: null,
  switchingThemeId: null,
  creatingTheme: false,
  sendingEvent: false,
};

export function isDemoRoomId(roomId: string): boolean {
  return roomId === "public-demo" || roomId.startsWith("demo-");
}

function generateDemoRoomId(): string {
  const bytes = new Uint8Array(4);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return `demo-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function readStoredRoomId(): string {
  try {
    return localStorage.getItem(ROOM_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

function persistRoomId(roomId: string): void {
  try {
    localStorage.setItem(ROOM_STORAGE_KEY, roomId);
  } catch {
    // Ignore storage failures (private mode); the in-memory room still works
  }
}

function getInitialRoomId(): string {
  const params = new URLSearchParams(window.location.search);
  const fromQuery = params.get("room")?.trim();
  // An explicit ?room=<id> is always honored verbatim (shared links, smoke tests)
  if (fromQuery) {
    const cleaned = fromQuery.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "public-demo";
    persistRoomId(cleaned);
    return cleaned;
  }
  const saved = readStoredRoomId();
  if (saved && saved !== "public-demo") return saved;
  // No explicit room and nothing personal saved: give this visitor an isolated demo sandbox
  // so concurrent judges never collide on the shared public-demo Durable Object.
  const generated = generateDemoRoomId();
  persistRoomId(generated);
  return generated;
}

export function useOfficeRoom(lang: Lang = "zh") {
  const copyRef = useRef(getCopy(lang));
  copyRef.current = getCopy(lang);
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
  const [oauth, setOAuth] = useState<OAuthState>({
    configured: false,
    authenticated: false,
    user: null,
  });
  const [personalFeed, setPersonalFeed] = useState<PersonalFeedState>({
    collections: [],
    followees: [],
    loading: false,
  });
  const [pending, setPending] = useState<OfficePendingState>(IDLE_PENDING);
  const coffeeInFlightRef = useRef<Set<string>>(new Set());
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
          notice: copyRef.current.noticeHotTimeout,
        }));
      } finally {
        setLoadingHot(false);
      }
    },
    [clientSecret],
  );

  const fetchOAuthMe = useCallback(async () => {
    try {
      const resp = await fetch("/api/oauth/me", { credentials: "same-origin" });
      if (!resp.ok) return;
      const data = (await resp.json()) as OAuthState;
      setOAuth({
        configured: Boolean(data.configured),
        authenticated: Boolean(data.authenticated && data.user),
        user: data.user ?? null,
      });
    } catch {
      // Ignore network hiccup
    }
  }, []);

  const fetchPersonalFeed = useCallback(
    async (kind: "collections" | "followees") => {
      setPersonalFeed((prev) => ({ ...prev, loading: true, notice: undefined }));
      try {
        const resp = await fetch(`/api/zhihu/me/feed?kind=${kind}&limit=12`, {
          credentials: "same-origin",
          headers: clientSecret.trim() ? { "X-Zhihu-Access-Secret": clientSecret.trim() } : undefined,
        });
        const data = (await resp.json().catch(() => null)) as {
          items?: PersonalFeedItem[];
          expired?: boolean;
          notice?: string;
        } | null;
        if (resp.status === 401 || data?.expired) {
          setOAuth((prev) => ({ ...prev, authenticated: false, user: null }));
          setPersonalFeed((prev) => ({
            ...prev,
            loading: false,
            notice: data?.notice || copyRef.current.noticeOauthExpired,
          }));
          return;
        }
        setPersonalFeed((prev) => ({
          ...prev,
          [kind]: Array.isArray(data?.items) ? data.items : [],
          loading: false,
          notice: data?.notice,
        }));
      } catch {
        setPersonalFeed((prev) => ({
          ...prev,
          loading: false,
          notice: copyRef.current.noticePersonalTimeout,
        }));
      }
    },
    [clientSecret],
  );

  const logoutOAuth = useCallback(async () => {
    try {
      await fetch("/api/oauth/logout", { method: "POST", credentials: "same-origin" });
    } catch {
      // Clear local UI state regardless
    }
    setOAuth((prev) => ({ ...prev, authenticated: false, user: null }));
    setPersonalFeed({ collections: [], followees: [], loading: false });
    persistRoomId("public-demo");
    setRoomIdState("public-demo");
    const u = new URL(window.location.href);
    u.searchParams.delete("room");
    window.history.replaceState({}, "", u.toString());
    setNotice(copyRef.current.noticeLoggedOut);
  }, []);

  useEffect(() => {
    fetchOAuthMe();
    const params = new URLSearchParams(window.location.search);
    const oauthResult = params.get("oauth");
    if (oauthResult) {
      if (oauthResult === "ok") {
        const syncedRoom = params.get("room");
        if (syncedRoom) localStorage.setItem(ROOM_STORAGE_KEY, syncedRoom);
        setNotice(copyRef.current.noticeLoggedIn);
      } else {
        const reason = params.get("reason") || "";
        setNotice(
          reason === "invalid_state"
            ? copyRef.current.noticeOauthBadState
            : copyRef.current.noticeOauthFailed,
        );
      }
      const nextUrl = new URL(window.location.href);
      nextUrl.searchParams.delete("oauth");
      nextUrl.searchParams.delete("reason");
      window.history.replaceState({}, "", nextUrl.toString());
    }
  }, [fetchOAuthMe]);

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
    persistRoomId(cleaned);
    setRoomIdState(cleaned);
    const u = new URL(window.location.href);
    if (isDemoRoomId(cleaned)) u.searchParams.delete("room");
    else u.searchParams.set("room", cleaned);
    window.history.replaceState({}, "", u.toString());
  }, []);

  const setClientSecret = useCallback((val: string) => {
    const cleaned = val.trim();
    if (cleaned) localStorage.setItem(SECRET_STORAGE_KEY, cleaned);
    else localStorage.removeItem(SECRET_STORAGE_KEY);
    setClientSecretState(cleaned);
  }, []);

  const sendEvent = useCallback(
    async (event: Partial<AgentEvent>) => {
      setPending((prev) => ({ ...prev, sendingEvent: true }));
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
        setPending((prev) => ({ ...prev, sendingEvent: false }));
      }
    },
    [roomId, authHeaders, applyPayload],
  );

  const interact = useCallback(
    async (payload: Record<string, unknown>) => {
      const coffeeSessionId =
        payload.action === "feed_coffee" && typeof payload.sessionId === "string"
          ? payload.sessionId
          : null;
      // Only the same session's coffee button is locked; other sessions and actions stay free
      if (coffeeSessionId) {
        if (coffeeInFlightRef.current.has(coffeeSessionId)) return null;
        coffeeInFlightRef.current.add(coffeeSessionId);
        setPending((prev) => ({ ...prev, coffeeSessionId }));
      }
      try {
        const resp = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/interact`, {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify(payload),
        });
        const data = (await resp.json()) as RoomApiPayload & { error?: string };
        if (resp.ok) applyPayload(data);
        else if (data.error) setNotice(data.error);
        return data;
      } finally {
        if (coffeeSessionId) {
          coffeeInFlightRef.current.delete(coffeeSessionId);
          setPending((prev) =>
            prev.coffeeSessionId === coffeeSessionId ? { ...prev, coffeeSessionId: null } : prev,
          );
        }
      }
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
      const rescuingSessionId = opts.sessionId && !opts.dispatchNewSession ? opts.sessionId : null;
      setPending((prev) =>
        rescuingSessionId
          ? { ...prev, rescuingSessionId }
          : { ...prev, asking: true },
      );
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
        setNotice(data.error || copyRef.current.noticeZhihuAskFail);
        return null;
      } catch {
        setNotice(copyRef.current.noticeNetworkFail);
        return null;
      } finally {
        setPending((prev) =>
          rescuingSessionId
            ? prev.rescuingSessionId === rescuingSessionId
              ? { ...prev, rescuingSessionId: null }
              : prev
            : { ...prev, asking: false },
        );
      }
    },
    [roomId, authHeaders, applyPayload],
  );

  const switchTheme = useCallback(
    async (themeId: string) => {
      setPending((prev) => ({ ...prev, switchingThemeId: themeId }));
      try {
        const resp = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/themes/activate`, {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ themeId }),
        });
        const data = (await resp.json()) as RoomApiPayload & { error?: string };
        if (resp.ok) applyPayload(data);
        else if (data.error) setNotice(data.error);
      } catch {
        setNotice(copyRef.current.noticeNetworkFail);
      } finally {
        setPending((prev) =>
          prev.switchingThemeId === themeId ? { ...prev, switchingThemeId: null } : prev,
        );
      }
    },
    [roomId, authHeaders, applyPayload],
  );

  const createTheme = useCallback(
    async (input: { prompt?: string; theme?: unknown }) => {
      setPending((prev) => ({ ...prev, creatingTheme: true }));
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
          if (data.theme) {
            setNotice(
              `${copyRef.current.noticeThemeSwitchedPrefix}${data.theme.name}${copyRef.current.noticeThemeSwitchedSuffix}`,
            );
          }
          return true;
        }
        setNotice(data.error || copyRef.current.noticeThemeInvalid);
        return false;
      } finally {
        setPending((prev) => ({ ...prev, creatingTheme: false }));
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
    oauth,
    personalFeed,
    pending,
    notice,
    setNotice,
    fetchHot,
    fetchPersonalFeed,
    logoutOAuth,
    sendEvent,
    interact,
    askZhihu,
    switchTheme,
    createTheme,
  };
}
