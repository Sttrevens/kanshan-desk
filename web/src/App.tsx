import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  Cpu,
  Globe,
  LogIn,
  LogOut,
  Monitor,
  Palette,
  Send,
  ShieldAlert,
  Sparkles,
} from "lucide-react";
import {
  formatTokens,
  type KanshanSession,
  type ZhihuHotItem,
} from "../../packages/shared/src/index.ts";
import { DioramaSceneEngine } from "./canvas/scene-engine.ts";
import { BridgePanel } from "./components/BridgePanel.tsx";
import { PetView } from "./components/PetView.tsx";
import { SessionInspector } from "./components/SessionInspector.tsx";
import { ThemeWorkshop } from "./components/ThemeWorkshop.tsx";
import { WallScreen } from "./components/WallScreen.tsx";
import { WorkJournal } from "./components/WorkJournal.tsx";
import { ownGet, pickLatestRescueNote, useLocalBridge } from "./hooks/useLocalBridge.ts";
import { useOfficeRoom, isDemoRoomId, type PersonalFeedItem } from "./hooks/useOfficeRoom.ts";
import {
  localizeRank,
  localizeSession,
  localizeSourceMeta,
  localizeTheme,
  useI18n,
} from "./i18n.tsx";

type SideTab = "office" | "workshop" | "journal" | "bridge";

export function App() {
  const { lang, toggleLang, copy } = useI18n();
  const {
    roomId,
    setRoomId,
    clientSecret,
    setClientSecret,
    room,
    activeTheme: rawActiveTheme,
    themes: rawThemes,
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
  } = useOfficeRoom(lang);

  const activeTheme = useMemo(() => localizeTheme(rawActiveTheme, lang), [rawActiveTheme, lang]);
  const themes = useMemo(() => rawThemes.map((t) => localizeTheme(t, lang)), [rawThemes, lang]);
  const displayRankTitle = localizeRank(progression.rankTitle, lang);

  const [isPetMode, setIsPetMode] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("mode") === "pet";
  });
  const [sideTab, setSideTab] = useState<SideTab>("office");
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [inspectorDetailOpen, setInspectorDetailOpen] = useState(false);
  const [taskInput, setTaskInput] = useState("");
  const [localRescueNotes, setLocalRescueNotes] = useState<
    Record<string, NonNullable<KanshanSession["rescueNote"]>>
  >({});

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<DioramaSceneEngine | null>(null);
  if (!engineRef.current) engineRef.current = new DioramaSceneEngine();

  const localBridge = useLocalBridge(lang);
  const cloudSessions = room?.sessions ?? [];

  // Overlay live 127.0.0.1 SSE managed sessions directly onto room sessions for <50ms Canvas & UI reactivity
  const sessions = useMemo<KanshanSession[]>(() => {
    const localManaged = Object.values(localBridge.managedSessions);
    if (localManaged.length === 0) {
      return cloudSessions.map((s) => {
        const localized = localizeSession(s, lang);
        const latestRescue = pickLatestRescueNote(localized.rescueNote, ownGet(localRescueNotes, s.sessionId));
        return latestRescue === localized.rescueNote ? localized : { ...localized, rescueNote: latestRescue };
      });
    }

    const managedConverted: KanshanSession[] = localManaged.map((m, idx) => {
      const lastMsg = m.messages[m.messages.length - 1];
      const existing = cloudSessions.find((cs) => cs.sessionId === m.sessionId);
      return {
        sessionId: m.sessionId,
        source: m.provider,
        sessionTitle: m.title,
        projectName: m.projectName,
        gitBranch: m.gitBranch,
        currentTask: m.title,
        state: m.pendingApprovals.length > 0 ? "needs_action" : m.state,
        controlMode: "managed",
        pendingApprovalCount: m.pendingApprovals.length || undefined,
        summary:
          m.pendingApprovals.length > 0
            ? `${copy.bubbleWaitingApprovalPrefix}${m.pendingApprovals[0].title}`
            : lastMsg?.text?.split("\n")[0]?.slice(0, 88) || copy.bubbleManagedRunning,
        tokensUsed: m.tokensUsed,
        completedTasks: m.completedTasks,
        rescuedErrors: existing?.rescuedErrors ?? 0,
        model: m.model,
        deskIndex: existing?.deskIndex ?? idx % 5,
        startedAt: m.startedAt,
        updatedAt: m.updatedAt,
        coffeeBoostUntil: existing?.coffeeBoostUntil,
        lastPokeAt: existing?.lastPokeAt,
        rescueNote: pickLatestRescueNote(existing?.rescueNote, ownGet(localRescueNotes, m.sessionId)),
        isDemo: false,
      };
    });

    const managedIds = new Set(managedConverted.map((s) => s.sessionId));
    const rest = cloudSessions
      .filter((s) => !managedIds.has(s.sessionId) && !s.isDemo)
      .map((s) => {
        const localized = localizeSession(s, lang);
        const latestRescue = pickLatestRescueNote(localized.rescueNote, ownGet(localRescueNotes, s.sessionId));
        return latestRescue === localized.rescueNote ? localized : { ...localized, rescueNote: latestRescue };
      });
    return [...managedConverted, ...rest].map((s, idx) => ({ ...s, deskIndex: idx % 5 }));
  }, [cloudSessions, localBridge.managedSessions, localRescueNotes, lang, copy]);

  const seenApprovalIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    for (const ap of localBridge.pendingApprovals) {
      if (!seenApprovalIdsRef.current.has(ap.id)) {
        seenApprovalIdsRef.current.add(ap.id);
        engineRef.current?.showBubble(ap.sessionId, copy.bubbleApprovalNeeded);
      }
    }
  }, [localBridge.pendingApprovals, copy.bubbleApprovalNeeded]);

  const selectedId = selectedSessionId ?? sessions[0]?.sessionId ?? null;
  const isCloudBridgeFresh = Boolean(
    room?.bridgeConnectedAt && Date.now() - room.bridgeConnectedAt < 20_000,
  );
  const isBridgeLive = localBridge.localOnline || isCloudBridgeFresh;
  const isPureDemoRoom =
    isDemoRoomId(roomId) && !isBridgeLive && sessions.length > 0 && sessions.every((s) => s.isDemo);
  const modeBadgeDotClass =
    localBridge.localOnline && localBridge.authenticated
      ? "live"
      : localBridge.localOnline || isCloudBridgeFresh
        ? "cloud"
        : "";
  const modeBadgeText =
    localBridge.localOnline && localBridge.authenticated
      ? copy.modeBadgeLive
      : localBridge.localOnline
        ? copy.modeBadgePairNeeded
        : isCloudBridgeFresh
          ? copy.modeBadgeCloudOnly
          : isDemoRoomId(roomId)
            ? copy.modeBadgeDemo
            : copy.modeBadgeOffline;

  // Latest state refs for smooth 60fps requestAnimationFrame loop
  const renderStateRef = useRef({
    sessions,
    selectedId,
    activeTheme,
    unlocks: progression.unlockedItems,
    lang,
  });
  renderStateRef.current = {
    sessions,
    selectedId,
    activeTheme,
    unlocks: progression.unlockedItems,
    lang,
  };

  useEffect(() => {
    if (isPetMode) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let raf = 0;
    let lastTs = performance.now();

    const loop = (ts: number) => {
      const dt = Math.min(0.08, Math.max(0.001, (ts - lastTs) / 1000));
      lastTs = ts;

      const dpr = window.devicePixelRatio || 1;
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(320, Math.round(rect.width));
      const h = Math.max(180, Math.round(rect.height));
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const cur = renderStateRef.current;
      engineRef.current?.render({
        ctx,
        width: w,
        height: h,
        sessions: cur.sessions,
        selectedSessionId: cur.selectedId,
        theme: cur.activeTheme,
        unlocks: cur.unlocks,
        lang: cur.lang,
        dt,
        nowMs: Date.now(),
      });
      raf = window.requestAnimationFrame(loop);
    };

    raf = window.requestAnimationFrame(loop);
    return () => window.cancelAnimationFrame(raf);
  }, [isPetMode]);

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas || !engineRef.current) return;
    const rect = canvas.getBoundingClientRect();
    const normX = (e.clientX - rect.left) / rect.width;
    const normY = (e.clientY - rect.top) / rect.height;
    const hit = engineRef.current.hitTest(normX, normY, sessions);
    if (hit) {
      setSelectedSessionId(hit.sessionId);
      setInspectorDetailOpen(true);
      setSideTab("office");
      const lines = activeTheme.pokeLines;
      const line = lines[Math.floor(Math.random() * lines.length)] || activeTheme.copyMap[hit.state];
      engineRef.current.triggerPoke(hit.sessionId, line);
    }
  };

  const handleFeedCoffee = async (session: KanshanSession) => {
    engineRef.current?.triggerPoke(
      session.sessionId,
      `${copy.bubbleCoffeePrefix}${activeTheme.character.breakItemLabel}${copy.bubbleCoffeeSuffix}`,
    );
    await interact({ action: "feed_coffee", sessionId: session.sessionId });
  };

  const handlePoke = async (session: KanshanSession) => {
    const lines = activeTheme.pokeLines;
    const line =
      lines[Math.floor(Math.random() * lines.length)] ||
      ownGet(activeTheme.copyMap, session.state) ||
      activeTheme.copyMap.idle;
    engineRef.current?.triggerPoke(session.sessionId, line);
    await interact({ action: "poke", sessionId: session.sessionId });
  };

  const handleRescue = async (session: KanshanSession) => {
    const isManaged =
      session.controlMode === "managed" || Boolean(ownGet(localBridge.managedSessions, session.sessionId));
    const meta = localizeSourceMeta(session.source, lang);
    // Never forward raw loopback managed error text, prompt titles, or transcript excerpts to hosted Zhihu APIs
    const query = isManaged
      ? lang === "en"
        ? `${meta.label} troubleshooting and common error fixes`
        : `${meta.label} 开发排错与常见报错排查`
      : session.lastErrorHint ||
        (lang === "en"
          ? `${session.sessionTitle} troubleshooting guide`
          : `${session.sessionTitle} 排查与实践`);
    // Never forward loopback workspace names, error text, prompt titles, or transcript excerpts to hosted Zhihu APIs (F2)
    const context = isManaged
      ? lang === "en"
        ? `Local managed ${meta.label} session (workspace details, paths, and raw logs stay on 127.0.0.1)`
        : `本机托管 ${meta.label} 会话（工作区名称、路径与原始日志仅留本机 127.0.0.1）`
      : lang === "en"
        ? `Session: ${session.sessionTitle} (project: ${session.projectName}, status: ${session.summary})`
        : `当前工位会话：${session.sessionTitle}（项目：${session.projectName}，状态：${session.summary}）`;
    engineRef.current?.showBubble(session.sessionId, copy.bubbleCheckingZhihu);
    setSideTab("office");
    setSelectedSessionId(session.sessionId);
    setInspectorDetailOpen(true);
    const res = await askZhihu({
      query,
      context,
      sessionId: session.sessionId,
      model: "zhida-fast-1p5",
    });
    if (res?.rescueNote) {
      setLocalRescueNotes((prev) => ({ ...prev, [session.sessionId]: res.rescueNote! }));
      engineRef.current?.showBubble(session.sessionId, copy.bubbleRescueReady);
    }
  };

  const handlePickHotTopic = async (item: ZhihuHotItem) => {
    setSideTab("office");
    await interact({ action: "log_hot_read", title: item.title, url: item.url });
    const res = await askZhihu({
      query: `结合知乎社区讨论，用 3 点拆解热榜话题「${item.title}」的核心脉络与争议焦点。`,
      context: item.summary,
      dispatchNewSession: true,
      model: "zhida-fast-1p5",
    });
    if (res?.room.sessions.length) {
      const newest = res.room.sessions[res.room.sessions.length - 1];
      setSelectedSessionId(newest.sessionId);
      setInspectorDetailOpen(true);
      engineRef.current?.showBubble(
        newest.sessionId,
        `${copy.bubbleHotPickedPrefix}${item.rank}${copy.bubbleHotPickedSuffix}`,
      );
    }
  };

  const handlePickPersonalItem = async (item: PersonalFeedItem) => {
    setSideTab("office");
    await interact({ action: "log_hot_read", title: item.title, url: item.url });
    const query =
      item.kind === "followees"
        ? `梳理知乎答主「${item.title}」常讨论的核心议题与代表性观点。`
        : `围绕我收藏的知乎内容「${item.title}」，提炼 3 条核心要点与延展参考。`;
    const res = await askZhihu({
      query,
      context: item.subtitle,
      dispatchNewSession: true,
      model: "zhida-fast-1p5",
    });
    if (res?.room.sessions.length) {
      const newest = res.room.sessions[res.room.sessions.length - 1];
      setSelectedSessionId(newest.sessionId);
      engineRef.current?.showBubble(
        newest.sessionId,
        item.kind === "followees"
          ? `${copy.bubbleFolloweeReadyPrefix}${item.title.slice(0, 8)}${copy.bubbleFolloweeReadySuffix}`
          : copy.bubbleCollectionReady,
      );
    }
  };

  const handleDispatchTask = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = taskInput.trim();
    if (!q || pending.asking) return;
    setTaskInput("");
    setSideTab("office");
    const res = await askZhihu({
      query: q,
      dispatchNewSession: true,
      model: "zhida-fast-1p5",
    });
    if (res?.room.sessions.length) {
      const newest = res.room.sessions[res.room.sessions.length - 1];
      setSelectedSessionId(newest.sessionId);
      engineRef.current?.showBubble(newest.sessionId, copy.bubbleTaskReady);
    }
  };

  const handleSimulateError = async () => {
    const target = sessions.find((s) => s.sessionId === selectedId) ?? sessions[0];
    if (!target) return;
    setSelectedSessionId(target.sessionId);
    setInspectorDetailOpen(true);
    setSideTab("office");
    const errHint =
      lang === "en"
        ? "Cloudflare Worker CORS preflight failed with X-Request-Timestamp mismatch on Zhihu API proxy"
        : "Cloudflare Worker 代理知乎 API 出现 CORS 预检失败与时间戳校验错误";
    await sendEvent({
      source: target.source,
      sessionId: target.sessionId,
      sessionTitle: target.sessionTitle,
      projectName: target.projectName,
      type: "error",
      status: "error",
      summary: errHint,
      errorHint: errHint,
      tokensDelta: 2400,
    });
    engineRef.current?.triggerPoke(target.sessionId, copy.bubbleErrorRescued);
    await askZhihu({
      query:
        lang === "en"
          ? "Cloudflare Worker CORS preflight failure and X-Request-Timestamp validation troubleshooting (answer concisely)"
          : "Cloudflare Worker CORS 预检失败与 API X-Request-Timestamp 时间戳校验排查方法",
      context: target.sessionTitle,
      sessionId: target.sessionId,
      model: "zhida-fast-1p5",
    });
  };

  const togglePetMode = (nextPet: boolean) => {
    const url = new URL(window.location.href);
    if (nextPet) url.searchParams.set("mode", "pet");
    else url.searchParams.delete("mode");
    window.history.replaceState({}, "", url.toString());
    setIsPetMode(nextPet);
  };

  if (isPetMode) {
    return (
      <PetView
        sessions={sessions}
        theme={activeTheme}
        progression={progression}
        coffeePendingSessionId={pending.coffeeSessionId}
        onFeedCoffee={handleFeedCoffee}
        onOpenFull={() => togglePetMode(false)}
      />
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-group">
          <div className="brand-mark" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
              <path
                d="M6 19V9.5L8 4.5L10.8 7.5H13.4L15.6 4.8L17.2 9.2L21 10.6C21.6 11.4 21.3 12.8 20.1 13.3L18.2 14V19H6Z"
                fill="#FFFFFF"
                stroke="#1E2430"
                strokeWidth="1.5"
                strokeLinejoin="round"
              />
              <ellipse cx="20.4" cy="11.6" rx="2.1" ry="1.8" fill="#1E2430" />
              <circle cx="14.6" cy="11.2" r="1.1" fill="#1E2430" />
            </svg>
          </div>
          <div>
            <h1 className="brand-title">{copy.brandName}</h1>
            <div className="brand-meta">{activeTheme.name}</div>
          </div>
          <span className="status-pill">
            <span className={`status-dot ${modeBadgeDotClass}`} />
            <span>{modeBadgeText}</span>
          </span>
          {localBridge.pendingApprovals.length > 0 && (
            <button
              type="button"
              className="approval-topbar-pill"
              onClick={() => {
                const first = localBridge.pendingApprovals[0];
                setSideTab("office");
                setSelectedSessionId(first.sessionId);
                setInspectorDetailOpen(true);
              }}
            >
              <ShieldAlert size={13} />
              <span>
                {localBridge.pendingApprovals.length} {copy.approvalBannerLabel}
              </span>
            </button>
          )}
        </div>

        <div className="topbar-right">
          <div className="xp-strip tabular" title={copy.xpTooltip}>
            <span className="xp-rank">
              Lv.{progression.level} {displayRankTitle}
            </span>
            <div className="xp-bar">
              <div
                className="xp-bar-fill"
                style={{ width: `${Math.round(progression.levelProgress * 100)}%` }}
              />
            </div>
            <span>{formatTokens(progression.totalTokens)} tokens</span>
            <span>
              {progression.coffeeBeansAvailable} {copy.beanUnit}
            </span>
          </div>

          <button
            type="button"
            className={`nav-btn ${sideTab === "office" ? "active" : ""}`}
            onClick={() => setSideTab("office")}
          >
            <Monitor size={14} />
            <span>{copy.navOffice}</span>
          </button>
          <button
            type="button"
            className={`nav-btn ${sideTab === "workshop" ? "active" : ""}`}
            onClick={() => setSideTab("workshop")}
          >
            <Palette size={14} />
            <span>{copy.navThemeWorkshop}</span>
          </button>
          <button
            type="button"
            className={`nav-btn ${sideTab === "journal" ? "active" : ""}`}
            onClick={() => setSideTab("journal")}
          >
            <BookOpen size={14} />
            <span>{copy.navJournal}</span>
          </button>
          <button
            type="button"
            className={`nav-btn ${sideTab === "bridge" ? "active" : ""}`}
            onClick={() => setSideTab("bridge")}
          >
            <Cpu size={14} />
            <span>{copy.navConnect}</span>
          </button>
          <button type="button" className="nav-btn" onClick={() => togglePetMode(true)}>
            <Sparkles size={14} />
            <span>{copy.navPetMode}</span>
          </button>

          <button
            type="button"
            className="nav-btn lang-toggle-btn"
            onClick={toggleLang}
            title={copy.langToggleTitle}
            aria-label={copy.langToggleTitle}
          >
            <Globe size={13} />
            <span>{copy.langToggleLabel}</span>
          </button>

          {oauth.authenticated && oauth.user ? (
            <div className="oauth-user-chip">
              {oauth.user.avatarPath && (
                <img
                  src={oauth.user.avatarPath}
                  alt={oauth.user.fullname}
                  className="oauth-avatar"
                  referrerPolicy="no-referrer"
                />
              )}
              <span className="oauth-name">{oauth.user.fullname}</span>
              <button
                type="button"
                className="oauth-mini-btn"
                onClick={() =>
                  setRoomId(
                    roomId === oauth.user!.personalRoomId
                      ? "public-demo"
                      : oauth.user!.personalRoomId,
                  )
                }
                title={
                  roomId === oauth.user.personalRoomId
                    ? copy.oauthSwitchToDemoTitle
                    : copy.oauthSwitchToMyTitle
                }
              >
                {roomId === oauth.user.personalRoomId ? copy.oauthDemoRoom : copy.oauthMyRoom}
              </button>
              <button
                type="button"
                className="oauth-mini-btn"
                onClick={logoutOAuth}
                title={copy.oauthLogoutTitle}
              >
                <LogOut size={12} />
                <span>{copy.oauthLogout}</span>
              </button>
            </div>
          ) : oauth.configured ? (
            <a className="nav-btn oauth-login-btn" href="/api/oauth/login">
              <LogIn size={14} />
              <span>{copy.oauthLogin}</span>
            </a>
          ) : null}
        </div>
      </header>

      <main className="workspace-grid">
        <div className="stage-column">
          <div className="diorama-stage">
            {activeTheme.backdropImage && (
              <img
                src={activeTheme.backdropImage}
                alt={activeTheme.name}
                className="diorama-backdrop"
                draggable={false}
              />
            )}
            <canvas
              ref={canvasRef}
              className="diorama-canvas"
              onClick={handleCanvasClick}
              aria-label={copy.stageAriaLabel}
            />
            <WallScreen
              theme={activeTheme}
              hotList={hotList}
              loading={loadingHot}
              oauthUser={oauth.user}
              personalFeed={personalFeed}
              onRefresh={() => fetchHot(true)}
              onRefreshPersonal={fetchPersonalFeed}
              onPickTopic={handlePickHotTopic}
              onPickPersonalItem={handlePickPersonalItem}
            />
          </div>

          <div className="command-dock">
            <form className="command-form" onSubmit={handleDispatchTask}>
              <input
                className="command-input"
                value={taskInput}
                onChange={(e) => setTaskInput(e.target.value)}
                placeholder={copy.dispatchPlaceholder}
              />
              <button
                type="submit"
                className="primary-btn"
                disabled={!taskInput.trim() || pending.asking}
                aria-busy={pending.asking}
              >
                <Send size={14} />
                <span>{copy.dispatchAction}</span>
              </button>
            </form>
            {isPureDemoRoom && (
              <button
                type="button"
                className="ghost-btn"
                onClick={handleSimulateError}
                disabled={pending.sendingEvent}
                aria-busy={pending.sendingEvent}
              >
                <AlertTriangle size={13} />
                <span>{copy.dispatchQuickError}</span>
              </button>
            )}
          </div>

          {notice && (
            <div className="feedback-banner" role="status">
              <span>{notice}</span>
              <button
                type="button"
                className="ghost-btn"
                style={{ marginLeft: 10, padding: "2px 8px" }}
                onClick={() => setNotice(null)}
              >
                {copy.noticeClose}
              </button>
            </div>
          )}
        </div>

        <aside className="side-panel">
          {sideTab === "office" && (
            <SessionInspector
              sessions={sessions}
              selectedId={selectedId}
              detailOpen={inspectorDetailOpen}
              theme={activeTheme}
              progression={progression}
              pending={pending}
              localBridge={localBridge}
              isCloudBridgeFresh={isCloudBridgeFresh}
              onSelect={(id, openDetail) => {
                setSelectedSessionId(id);
                if (openDetail) setInspectorDetailOpen(true);
              }}
              onCloseDetail={() => setInspectorDetailOpen(false)}
              onFeedCoffee={handleFeedCoffee}
              onPoke={handlePoke}
              onRescue={handleRescue}
            />
          )}

          {sideTab === "workshop" && (
            <ThemeWorkshop
              roomId={roomId}
              themes={themes}
              rawThemes={rawThemes}
              activeTheme={activeTheme}
              rawActiveTheme={rawActiveTheme}
              pending={pending}
              onSwitch={switchTheme}
              onGenerate={(prompt) => createTheme({ prompt })}
              onApplyJson={(themeObj) => createTheme({ theme: themeObj })}
            />
          )}

          {sideTab === "journal" && (
            <WorkJournal
              progression={progression}
              journal={room?.journal ?? []}
              canResetDemo={isDemoRoomId(roomId)}
              onResetDemo={() => interact({ action: "reset_demo" })}
            />
          )}

          {sideTab === "bridge" && (
            <BridgePanel
              roomId={roomId}
              bridgeConnectedAt={room?.bridgeConnectedAt ?? null}
              clientSecret={clientSecret}
              hasServerSecret={hotList.hasAccessSecret}
              localBridge={localBridge}
              onChangeRoom={setRoomId}
              onSaveSecret={setClientSecret}
            />
          )}
        </aside>
      </main>
    </div>
  );
}
