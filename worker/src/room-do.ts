import {
  BUILTIN_THEMES,
  computeProgression,
  reduceEventIntoSessions,
  redactText,
  sanitizeProjectName,
  synthesizeThemeFromPrompt,
  validateThemePack,
  type AgentEvent,
  type AgentSource,
  type JournalEntry,
  type KanshanSession,
  type OfficeRoomState,
  type ThemePack,
  type ZhihuRescueNote,
} from "../../packages/shared/src/index.ts";

function createSeedState(roomId: string): OfficeRoomState {
  const now = Date.now();
  const sessions: KanshanSession[] = [
    {
      sessionId: "demo-kstation-01",
      source: "kstation",
      sessionTitle: "重构知乎热榜大屏组件",
      projectName: "kanshan-desk",
      state: "working",
      summary: "在看山工作台里联调热榜实时刷新与直答卡片",
      tokensUsed: 54800,
      completedTasks: 3,
      rescuedErrors: 1,
      model: "kstation-model-1",
      deskIndex: 0,
      startedAt: now - 19 * 60_000,
      updatedAt: now - 3_000,
      isDemo: true,
    },
    {
      sessionId: "demo-claude-02",
      source: "claude-code",
      sessionTitle: "校验 MCP 结构化主题包",
      projectName: "theme-engine",
      state: "tool",
      summary: "运行单元测试验证主题 JSON 坐标与配色边界",
      tokensUsed: 38200,
      completedTasks: 2,
      rescuedErrors: 0,
      model: "claude-sonnet-4",
      deskIndex: 1,
      startedAt: now - 14 * 60_000,
      updatedAt: now - 4_000,
      isDemo: true,
    },
    {
      sessionId: "demo-codex-03",
      source: "codex",
      sessionTitle: "编写跨 Agent 增量采集器",
      projectName: "local-bridge",
      state: "thinking",
      summary: "梳理脱敏规则，确保本地路径与密钥不离机",
      tokensUsed: 29400,
      completedTasks: 2,
      rescuedErrors: 0,
      model: "gpt-5-codex",
      deskIndex: 2,
      startedAt: now - 10 * 60_000,
      updatedAt: now - 2_000,
      isDemo: true,
    },
    {
      sessionId: "demo-agy-04",
      source: "antigravity",
      sessionTitle: "梳理今日知乎热榜洞察",
      projectName: "daily-digest",
      state: "working",
      summary: "对照知乎热榜提炼 3 条技术讨论要点",
      tokensUsed: 21900,
      completedTasks: 1,
      rescuedErrors: 0,
      model: "gemini-pro",
      deskIndex: 3,
      startedAt: now - 7 * 60_000,
      updatedAt: now - 5_000,
      isDemo: true,
    },
    {
      sessionId: "demo-pi-05",
      source: "pi-durable",
      sessionTitle: "持久化后台调研进程",
      projectName: "pi-durable-runner",
      state: "idle",
      summary: "上一轮后台研究已落盘，正在茶水间休整",
      tokensUsed: 19600,
      completedTasks: 2,
      rescuedErrors: 0,
      model: "pi-durable-1.8",
      deskIndex: 4,
      startedAt: now - 25 * 60_000,
      updatedAt: now - 30_000,
      isDemo: true,
    },
  ];

  const journal: JournalEntry[] = [
    {
      id: "j-seed-1",
      timestamp: now - 14 * 60_000,
      kind: "task_completed",
      sessionId: "demo-claude-01",
      source: "claude-code",
      headline: "Claude Code 完成主题 Schema 校验",
      detail: "新增 6 个边界用例并全部通过，累计消耗 18.4k tokens。",
      tokensDelta: 18400,
    },
    {
      id: "j-seed-2",
      timestamp: now - 6 * 60_000,
      kind: "hot_read",
      headline: "摸鱼间隙同步了今日知乎热榜",
      detail: "工位大屏已刷新最新实时热榜，点击任一词条可派看山拆解。",
    },
  ];

  return {
    roomId,
    activeThemeId: "office-zhihu",
    sessions,
    customThemes: [],
    journal,
    coffeeSpent: 0,
    bridgeConnectedAt: null,
    bridgeSources: [],
    updatedAt: now,
  };
}

export class OfficeRoom {
  private state: DurableObjectState;
  private room: OfficeRoomState | null = null;

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  private async load(roomId: string): Promise<OfficeRoomState> {
    if (this.room) return this.room;
    const saved = await this.state.storage.get<OfficeRoomState>("room");
    if (saved && saved.roomId) {
      this.room = saved;
      return saved;
    }
    this.room = createSeedState(roomId);
    await this.save();
    return this.room;
  }

  private async save(): Promise<void> {
    if (!this.room) return;
    this.room.updatedAt = Date.now();
    await this.state.storage.put("room", this.room);
  }

  private pushJournal(entry: Omit<JournalEntry, "id" | "timestamp">): void {
    if (!this.room) return;
    const item: JournalEntry = {
      ...entry,
      id: `j-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: Date.now(),
    };
    this.room.journal = [item, ...this.room.journal].slice(0, 40);
  }

  private snapshot() {
    const room = this.room!;
    const allThemes: ThemePack[] = [...BUILTIN_THEMES, ...room.customThemes];
    const activeTheme = allThemes.find((t) => t.id === room.activeThemeId) ?? BUILTIN_THEMES[0];
    const progression = computeProgression(room.sessions, room.coffeeSpent);
    return { room, activeTheme, themes: allThemes, progression };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json" },
      });

    // Dedicated server-side OAuth session store (used only by __oauth_sessions__ singleton DO)
    if (url.pathname === "/oauth/session") {
      const sid = (url.searchParams.get("sid") || "").trim();
      if (request.method === "GET") {
        if (!sid) return json({ error: "missing sid" }, 400);
        const rec = await this.state.storage.get<{ expiresAt: number }>(`oauth:${sid}`);
        if (!rec) return json({ error: "not_found" }, 404);
        if (Date.now() >= rec.expiresAt) {
          await this.state.storage.delete(`oauth:${sid}`);
          return json({ error: "expired" }, 404);
        }
        return json({ session: rec });
      }
      if (request.method === "POST") {
        const body = (await request.json().catch(() => null)) as {
          sid?: string;
          session?: unknown;
        } | null;
        if (!body?.sid || !body.session) return json({ error: "invalid payload" }, 400);
        await this.state.storage.put(`oauth:${body.sid}`, body.session);
        return json({ ok: true });
      }
      if (request.method === "DELETE") {
        if (sid) await this.state.storage.delete(`oauth:${sid}`);
        return json({ ok: true });
      }
    }

    const roomId = url.searchParams.get("roomId") || "public-demo";
    await this.load(roomId);

    if (request.method === "GET" && url.pathname === "/state") {
      return json(this.snapshot());
    }

    if (request.method === "POST" && url.pathname === "/events") {
      const body = (await request.json().catch(() => null)) as
        | { event?: Partial<AgentEvent>; events?: Array<Partial<AgentEvent>> }
        | null;
      const list = body?.events ?? (body?.event ? [body.event] : []);
      if (list.length === 0) {
        return json({ error: "缺少 event 字段。" }, 400);
      }

      for (const raw of list) {
        const sessionId = redactText(String(raw.sessionId || `session-${Date.now()}`), 64);
        const event: AgentEvent = {
          id: String(raw.id || `ev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`),
          source: (raw.source || "mcp-custom") as AgentSource,
          sessionId,
          sessionTitle: redactText(String(raw.sessionTitle || "实时会话"), 48),
          projectName: sanitizeProjectName(String(raw.projectName || "workspace")),
          timestamp: Number(raw.timestamp) || Date.now(),
          type: raw.type || "task_started",
          status: raw.status || "working",
          summary: redactText(String(raw.summary || "处理中"), 120),
          tokensDelta: typeof raw.tokensDelta === "number" ? Math.max(0, raw.tokensDelta) : undefined,
          tokensTotal: typeof raw.tokensTotal === "number" ? Math.max(0, raw.tokensTotal) : undefined,
          errorHint: raw.errorHint ? redactText(String(raw.errorHint), 120) : undefined,
          model: raw.model ? redactText(String(raw.model), 40) : undefined,
        };

        this.room!.sessions = reduceEventIntoSessions(this.room!.sessions, event);
        if (event.type === "task_completed") {
          this.pushJournal({
            kind: "task_completed",
            sessionId: event.sessionId,
            source: event.source,
            headline: `${event.sessionTitle} 已交付`,
            detail: event.summary,
            tokensDelta: event.tokensDelta,
          });
        }
      }
      await this.save();
      return json(this.snapshot());
    }

    if (request.method === "POST" && url.pathname === "/bridge/sync") {
      const body = (await request.json().catch(() => null)) as {
        sessions?: KanshanSession[];
        sources?: AgentSource[];
      } | null;
      if (!body || !Array.isArray(body.sessions)) {
        return json({ error: "sessions 必须是数组。" }, 400);
      }

      // Preserve non-demo manual zhihu-task sessions while replacing bridge-observed sessions
      const preservedTasks = this.room!.sessions.filter(
        (s) => s.source === "zhihu-task" && !s.isDemo,
      );
      const sanitizedIncoming: KanshanSession[] = body.sessions.slice(0, 8).map((s, idx) => ({
        sessionId: redactText(s.sessionId, 64),
        source: s.source,
        sessionTitle: redactText(s.sessionTitle || "本地会话", 44),
        projectName: sanitizeProjectName(s.projectName || "workspace"),
        state: s.state || "idle",
        summary: redactText(s.summary || "监听中", 120),
        tokensUsed: Math.max(0, Number(s.tokensUsed) || 0),
        completedTasks: Math.max(0, Number(s.completedTasks) || 0),
        rescuedErrors: Math.max(0, Number(s.rescuedErrors) || 0),
        model: s.model ? redactText(s.model, 40) : undefined,
        deskIndex: idx % 5,
        startedAt: Number(s.startedAt) || Date.now(),
        updatedAt: Number(s.updatedAt) || Date.now(),
        lastErrorHint: s.lastErrorHint ? redactText(s.lastErrorHint, 120) : undefined,
        isDemo: false,
      }));

      // Preserve existing rescue notes & coffee boosts if session IDs match
      const prevMap = new Map(this.room!.sessions.map((s) => [s.sessionId, s]));
      for (const inc of sanitizedIncoming) {
        const prev = prevMap.get(inc.sessionId);
        if (prev) {
          inc.rescueNote = prev.rescueNote;
          inc.coffeeBoostUntil = prev.coffeeBoostUntil;
          inc.lastPokeAt = prev.lastPokeAt;
          inc.rescuedErrors = Math.max(inc.rescuedErrors, prev.rescuedErrors);
        }
      }

      const merged = [...sanitizedIncoming, ...preservedTasks].slice(0, 8).map((s, i) => ({
        ...s,
        deskIndex: i % 5,
      }));

      if (merged.length > 0) {
        this.room!.sessions = merged;
      }
      this.room!.bridgeConnectedAt = Date.now();
      this.room!.bridgeSources = Array.isArray(body.sources) ? body.sources : [];
      await this.save();
      return json(this.snapshot());
    }

    if (request.method === "POST" && url.pathname === "/themes") {
      const body = (await request.json().catch(() => null)) as {
        theme?: unknown;
        prompt?: string;
        activate?: boolean;
        createdBy?: "mcp" | "ai-workshop";
      } | null;

      let validated: ThemePack;
      if (body?.theme) {
        const res = validateThemePack(body.theme);
        if (!res.ok) return json({ error: res.error }, 400);
        validated = res.theme;
      } else if (body?.prompt && body.prompt.trim()) {
        validated = synthesizeThemeFromPrompt(body.prompt.trim(), body.createdBy ?? "ai-workshop");
      } else {
        return json({ error: "请提供 theme JSON 或 prompt。" }, 400);
      }

      const existing = this.room!.customThemes.filter((t) => t.id !== validated.id);
      this.room!.customThemes = [validated, ...existing].slice(0, 8);
      if (body.activate !== false) {
        this.room!.activeThemeId = validated.id;
      }
      this.pushJournal({
        kind: "theme_changed",
        headline: `已加载主题「${validated.name}」`,
        detail: validated.tagline,
      });
      await this.save();
      return json({ ...this.snapshot(), theme: validated });
    }

    if (request.method === "POST" && url.pathname === "/themes/activate") {
      const body = (await request.json().catch(() => null)) as { themeId?: string } | null;
      const themeId = String(body?.themeId || "").trim();
      const all = [...BUILTIN_THEMES, ...this.room!.customThemes];
      const found = all.find((t) => t.id === themeId);
      if (!found) return json({ error: `未找到主题 ${themeId}` }, 404);
      this.room!.activeThemeId = found.id;
      this.pushJournal({
        kind: "theme_changed",
        headline: `已切换至「${found.name}」`,
        detail: found.tagline,
      });
      await this.save();
      return json(this.snapshot());
    }

    if (request.method === "POST" && url.pathname === "/interact") {
      const body = (await request.json().catch(() => null)) as {
        action?: "feed_coffee" | "poke" | "attach_rescue" | "log_hot_read" | "reset_demo";
        sessionId?: string;
        rescueNote?: ZhihuRescueNote;
        title?: string;
        url?: string;
      } | null;

      if (body?.action === "reset_demo") {
        const customThemes = this.room!.customThemes;
        const activeThemeId = this.room!.activeThemeId;
        this.room = createSeedState(roomId);
        this.room.customThemes = customThemes;
        this.room.activeThemeId = activeThemeId;
        await this.save();
        return json(this.snapshot());
      }

      if (body?.action === "log_hot_read" && body.title) {
        this.pushJournal({
          kind: "hot_read",
          headline: `看山读了热榜：${redactText(body.title, 44)}`,
          detail: "已记入今日办公手账。",
          linkUrl: body.url,
        });
        await this.save();
        return json(this.snapshot());
      }

      const target = this.room!.sessions.find((s) => s.sessionId === body?.sessionId);
      if (!target) return json({ error: "未找到对应会话。" }, 404);

      if (body?.action === "feed_coffee") {
        const prog = computeProgression(this.room!.sessions, this.room!.coffeeSpent);
        if (prog.coffeeBeansAvailable > 0) {
          this.room!.coffeeSpent += 1;
        }
        target.coffeeBoostUntil = Date.now() + 45_000;
        target.updatedAt = Date.now();
        this.pushJournal({
          kind: "coffee",
          sessionId: target.sessionId,
          source: target.source,
          headline: `给「${target.sessionTitle}」递了一杯热饮`,
          detail: "专注度提升，继续推进当前任务。",
        });
      } else if (body?.action === "poke") {
        target.lastPokeAt = Date.now();
        target.updatedAt = Date.now();
      } else if (body?.action === "attach_rescue" && body.rescueNote) {
        target.rescueNote = body.rescueNote;
        target.rescuedErrors += 1;
        target.updatedAt = Date.now();
        this.pushJournal({
          kind: "error_rescued",
          sessionId: target.sessionId,
          source: target.source,
          headline: `知乎排错锦囊已送达：${target.sessionTitle}`,
          detail: redactText(body.rescueNote.answer, 90),
          linkUrl: body.rescueNote.references[0]?.url,
        });
      }

      await this.save();
      return json(this.snapshot());
    }

    if (request.method === "POST" && url.pathname === "/assets") {
      const body = (await request.json().catch(() => null)) as {
        dataBase64?: string;
        mimeType?: string;
        name?: string;
      } | null;
      const mimeType = String(body?.mimeType || "image/jpeg");
      const rawB64 = String(body?.dataBase64 || "").replace(/^data:[^;]+;base64,/, "").trim();
      if (!rawB64 || !["image/jpeg", "image/png", "image/webp"].includes(mimeType)) {
        return json({ ok: false, error: "需要合法的 JPEG/PNG/WebP base64 图片数据。" }, 400);
      }
      // Enforce ~450KB decoded cap (~620k base64 chars) to keep Durable Object storage light
      if (rawB64.length > 640_000) {
        return json({ ok: false, error: "底图过大，请压缩到 450KB 以内后再上传。" }, 413);
      }
      const slugPart = String(body?.name || "backdrop")
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .slice(0, 18) || "backdrop";
      const assetId = `${slugPart}-${Date.now().toString(36)}`;
      await this.state.storage.put(`asset:${assetId}`, { mimeType, dataBase64: rawB64 });
      return json({
        ok: true,
        assetId,
        backdropUrl: `/api/rooms/${encodeURIComponent(roomId)}/assets/${encodeURIComponent(assetId)}`,
      });
    }

    const assetMatch = request.method === "GET" && url.pathname.match(/^\/assets\/([^/]+)$/);
    if (assetMatch) {
      const assetId = decodeURIComponent(assetMatch[1]);
      const stored = await this.state.storage.get<{ mimeType: string; dataBase64: string }>(`asset:${assetId}`);
      if (!stored) return json({ error: "未找到该主题底图。" }, 404);
      const bin = Uint8Array.from(atob(stored.dataBase64), (c) => c.charCodeAt(0));
      return new Response(bin, {
        status: 200,
        headers: {
          "Content-Type": stored.mimeType,
          "Cache-Control": "public, max-age=86400",
        },
      });
    }

    return json({ error: "Not found" }, 404);
  }
}
