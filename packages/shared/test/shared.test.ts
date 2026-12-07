import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeProgression,
  isOpaqueId,
  redactText,
  reduceEventIntoSessions,
  sanitizeProjectName,
  synthesizeThemeFromPrompt,
  validateThemePack,
  type AgentEvent,
  type KanshanSession,
} from "../src/index.ts";

function makeSession(overrides: Partial<KanshanSession> = {}): KanshanSession {
  return {
    sessionId: "s1",
    source: "codex",
    sessionTitle: "会话一",
    projectName: "demo",
    state: "idle",
    summary: "待命",
    tokensUsed: 0,
    completedTasks: 0,
    rescuedErrors: 0,
    deskIndex: 0,
    startedAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeEvent(overrides: Partial<AgentEvent> = {}): AgentEvent {
  return {
    id: "e1",
    source: "mcp-custom",
    sessionId: "s1",
    sessionTitle: "会话一",
    projectName: "demo",
    timestamp: 2000,
    type: "task_started",
    status: "working",
    summary: "开始任务",
    ...overrides,
  };
}

describe("redactText", () => {
  it("redacts POSIX home paths without leaking the username", () => {
    const out = redactText("editing /Users/alice/src/foo/index.ts now");
    assert.ok(!out.includes("alice"));
    assert.ok(!out.includes("/Users/"));
    assert.ok(out.includes("index.ts"));
  });

  it("redacts /home paths", () => {
    const out = redactText("run in /home/bob/work/app");
    assert.ok(!out.includes("bob"));
    assert.ok(!out.includes("/home/"));
  });

  it("redacts Windows home paths", () => {
    const out = redactText("open C:\\Users\\carol\\project\\main.ts");
    assert.ok(!out.includes("carol"));
  });

  it("redacts encoded single-dash home paths (falsifier)", () => {
    const out = redactText("-Users-alice-src-foo");
    assert.ok(!out.includes("Users"));
    assert.ok(!out.includes("alice"));
  });

  it("redacts encoded double-dash home paths", () => {
    const out = redactText("--Users-tianjiaowu-src-github.com-Sttrevens-kanshan-desk--");
    assert.ok(!out.includes("Users"));
    assert.ok(!out.includes("tianjiaowu"));
  });

  it("redacts encoded paths embedded in a sentence", () => {
    const out = redactText("cwd is --Users-alice-src-foo-- ok");
    assert.ok(!out.includes("alice"));
    assert.ok(!out.includes("Users"));
  });

  it("redacts bearer tokens", () => {
    const out = redactText("Authorization: Bearer abcdef1234567890XYZ");
    assert.ok(!out.includes("abcdef1234567890XYZ"));
    assert.ok(out.includes("已脱敏"));
  });

  it("redacts API keys", () => {
    const out = redactText("key sk-abcdefgh1234567890 and ghp_abcdefgh1234567890");
    assert.ok(!out.includes("sk-abcdefgh1234567890"));
    assert.ok(!out.includes("ghp_abcdefgh1234567890"));
  });

  it("redacts emails", () => {
    const out = redactText("mail me at alice@example.com please");
    assert.ok(!out.includes("alice@example.com"));
    assert.ok(out.includes("[邮箱已脱敏]"));
  });

  it("redacts raw UUIDs", () => {
    const out = redactText("thread cbb3555c-3542-4edc-8c2d-93371efea824 done");
    assert.ok(!out.includes("cbb3555c-3542-4edc-8c2d-93371efea824"));
  });

  it("collapses whitespace and truncates to maxLength", () => {
    const out = redactText("a\n\n b\t c", 4);
    assert.equal(out.length, 4);
    assert.ok(out.endsWith("…"));
    assert.equal(redactText("  hi   there  "), "hi there");
  });

  it("handles null-ish input", () => {
    assert.equal(redactText(undefined as unknown as string), "");
  });
});

describe("sanitizeProjectName", () => {
  it("never leaks OS username from encoded Claude-style dirs (falsifier)", () => {
    const out = sanitizeProjectName("--Users-tianjiaowu-CraftGames-woshoulou-to-chunsun");
    assert.ok(!out.includes("Users"));
    assert.ok(!out.includes("tianjiaowu"));
    assert.ok(out.includes("woshoulou-to-chunsun"));
  });

  it("never leaks OS username from single-dash encoded dirs", () => {
    const out = sanitizeProjectName("-Users-alice-src-foo");
    assert.ok(!out.includes("Users"));
    assert.ok(!out.includes("alice"));
    assert.ok(out.includes("foo"));
  });

  it("keeps the readable tail of long encoded pi-style dirs", () => {
    const out = sanitizeProjectName("--Users-tianjiaowu-src-github.com-Sttrevens-kanshan-desk--");
    assert.ok(!out.includes("tianjiaowu"));
    assert.ok(!out.includes("Users"));
    assert.ok(out.includes("kanshan-desk"));
    assert.ok(out.length <= 36);
  });

  it("returns 本地项目 for a bare encoded home dir", () => {
    assert.equal(sanitizeProjectName("--Users-tianjiaowu--"), "本地项目");
    assert.equal(sanitizeProjectName("-Users-alice"), "本地项目");
  });

  it("takes the basename of plain paths", () => {
    assert.equal(sanitizeProjectName("/Users/alice/src/cool-project/"), "cool-project");
    assert.equal(sanitizeProjectName("C:\\Users\\carol\\demo-app"), "demo-app");
    assert.equal(sanitizeProjectName("kanshan-desk"), "kanshan-desk");
  });

  it("returns 本地项目 when the path is a user home itself", () => {
    assert.equal(sanitizeProjectName("/Users/alice"), "本地项目");
    assert.equal(sanitizeProjectName("/home/bob/"), "本地项目");
    assert.equal(sanitizeProjectName("C:\\Users\\carol"), "本地项目");
    assert.equal(sanitizeProjectName("/Users"), "本地项目");
  });

  it("returns 本地项目 for empty input", () => {
    assert.equal(sanitizeProjectName(""), "本地项目");
    assert.equal(sanitizeProjectName("   "), "本地项目");
  });

  it("redacts a UUID basename", () => {
    const out = sanitizeProjectName("cbb3555c-3542-4edc-8c2d-93371efea824");
    assert.ok(!out.includes("cbb3555c-3542-4edc-8c2d-93371efea824"));
  });
});

describe("isOpaqueId", () => {
  it("detects UUIDs and long hex ids", () => {
    assert.equal(isOpaqueId("cbb3555c-3542-4edc-8c2d-93371efea824"), true);
    assert.equal(isOpaqueId("0123456789abcdef0123"), true);
    assert.equal(isOpaqueId("kanshan-desk"), false);
    assert.equal(isOpaqueId(""), false);
  });
});

describe("reduceEventIntoSessions", () => {
  it("is deterministic and does not mutate the input", () => {
    const sessions = [makeSession()];
    const event = makeEvent({ tokensDelta: 50 });
    const a = reduceEventIntoSessions(sessions, event);
    const b = reduceEventIntoSessions(sessions, event);
    assert.deepEqual(a, b);
    assert.equal(sessions[0].tokensUsed, 0);
    assert.equal(sessions[0].state, "idle");
  });

  it("accumulates tokensDelta and prefers tokensTotal as a floor", () => {
    const s = [makeSession({ tokensUsed: 100 })];
    const delta = reduceEventIntoSessions(s, makeEvent({ tokensDelta: 50 }));
    assert.equal(delta[0].tokensUsed, 150);
    const total = reduceEventIntoSessions(s, makeEvent({ tokensTotal: 900 }));
    assert.equal(total[0].tokensUsed, 900);
    const lowerTotal = reduceEventIntoSessions(s, makeEvent({ tokensTotal: 10 }));
    assert.equal(lowerTotal[0].tokensUsed, 100);
  });

  it("assigns the first free desk to a new session", () => {
    const sessions = [makeSession({ deskIndex: 0 }), makeSession({ sessionId: "s2", deskIndex: 1 })];
    const next = reduceEventIntoSessions(sessions, makeEvent({ sessionId: "new" }));
    assert.equal(next.length, 3);
    assert.equal(next[2].deskIndex, 2);
    assert.equal(next[2].state, "working");
  });

  it("wraps desk assignment when all desks are used", () => {
    const sessions = [0, 1, 2, 3, 4].map((i) =>
      makeSession({ sessionId: `s${i}`, deskIndex: i }),
    );
    const next = reduceEventIntoSessions(sessions, makeEvent({ sessionId: "extra" }), 5);
    assert.equal(next[next.length - 1].deskIndex, 5 % 5);
  });

  it("keeps at most 12 sessions", () => {
    const sessions = Array.from({ length: 12 }, (_, i) =>
      makeSession({ sessionId: `s${i}`, deskIndex: i % 5 }),
    );
    const next = reduceEventIntoSessions(sessions, makeEvent({ sessionId: "overflow" }));
    assert.equal(next.length, 12);
    assert.equal(next[next.length - 1].sessionId, "overflow");
  });

  it("never evicts isDemo preset desks when dispatching many zhihu tasks", () => {
    const demo = [
      makeSession({ sessionId: "demo-a", source: "kstation", isDemo: true, tokensUsed: 54800, startedAt: 1000 }),
      makeSession({ sessionId: "demo-b", source: "claude-code", isDemo: true, tokensUsed: 38200, startedAt: 1100 }),
      makeSession({ sessionId: "demo-c", source: "codex", isDemo: true, tokensUsed: 29400, startedAt: 1200 }),
      makeSession({ sessionId: "demo-d", source: "antigravity", isDemo: true, tokensUsed: 21900, startedAt: 1300 }),
      makeSession({ sessionId: "demo-e", source: "pi-durable", isDemo: true, tokensUsed: 19600, startedAt: 1400 }),
    ];
    const baselineTokens = computeProgression(demo).totalTokens;
    let sessions = demo;
    for (let i = 0; i < 10; i++) {
      sessions = reduceEventIntoSessions(
        sessions,
        makeEvent({
          sessionId: `task-${i}`,
          source: "zhihu-task",
          timestamp: 5000 + i,
          tokensDelta: 1200,
        }),
      );
    }
    assert.ok(sessions.length <= 12);
    for (const d of demo) {
      assert.ok(
        sessions.some((s) => s.sessionId === d.sessionId),
        `preset desk ${d.sessionId} must survive`,
      );
    }
    assert.ok(sessions.filter((s) => s.source === "zhihu-task").length <= 4);
    assert.ok(computeProgression(sessions).totalTokens >= baselineTokens);
  });

  it("evicts the oldest non-demo session before any isDemo preset when over the cap", () => {
    const demo = [
      makeSession({ sessionId: "demo-a", source: "kstation", isDemo: true, tokensUsed: 54800, startedAt: 1000 }),
      makeSession({ sessionId: "demo-b", source: "claude-code", isDemo: true, tokensUsed: 38200, startedAt: 1100 }),
    ];
    const real = Array.from({ length: 10 }, (_, i) =>
      makeSession({ sessionId: `real-${i}`, source: "codex", tokensUsed: 100, startedAt: 2000 + i }),
    );
    const next = reduceEventIntoSessions(
      [...demo, ...real],
      makeEvent({ sessionId: "overflow", source: "mcp-custom", timestamp: 9000 }),
    );
    assert.equal(next.length, 12);
    assert.ok(next.some((s) => s.sessionId === "demo-a"));
    assert.ok(next.some((s) => s.sessionId === "demo-b"));
    assert.equal(next.some((s) => s.sessionId === "real-0"), false);
    assert.equal(next[next.length - 1].sessionId, "overflow");
  });

  it("never evicts the session created by the current event", () => {
    const demo = [makeSession({ sessionId: "demo-a", source: "kstation", isDemo: true, startedAt: 1000 })];
    let sessions = demo;
    for (let i = 0; i < 5; i++) {
      sessions = reduceEventIntoSessions(
        sessions,
        makeEvent({ sessionId: `task-${i}`, source: "zhihu-task", timestamp: 5000 + i }),
      );
    }
    assert.equal(sessions.filter((s) => s.source === "zhihu-task").length, 4);
    assert.ok(sessions.some((s) => s.sessionId === "task-4"));
    assert.equal(sessions.some((s) => s.sessionId === "task-0"), false);
  });

  it("coffee_fed keeps state and sets a 45s boost", () => {
    const s = [makeSession({ state: "working" })];
    const next = reduceEventIntoSessions(s, makeEvent({ type: "coffee_fed", status: "idle", timestamp: 5000 }));
    assert.equal(next[0].state, "working");
    assert.equal(next[0].coffeeBoostUntil, 50_000);
  });

  it("task_completed increments count and clears error hint", () => {
    const s = [makeSession({ state: "error", lastErrorHint: "boom", completedTasks: 2 })];
    const next = reduceEventIntoSessions(s, makeEvent({ type: "task_completed", status: "complete" }));
    assert.equal(next[0].completedTasks, 3);
    assert.equal(next[0].lastErrorHint, undefined);
    assert.equal(next[0].state, "complete");
  });

  it("error events record the hint", () => {
    const next = reduceEventIntoSessions([makeSession()], makeEvent({ type: "error", status: "error", errorHint: "工具报错" }));
    assert.equal(next[0].lastErrorHint, "工具报错");
    assert.equal(next[0].state, "error");
  });
});

describe("computeProgression", () => {
  it("computes token XP, coffee beans and desk unlocks", () => {
    const sessions = [
      makeSession({ tokensUsed: 4000, completedTasks: 2, rescuedErrors: 1 }),
      makeSession({ sessionId: "s2", tokensUsed: 2000, completedTasks: 1 }),
    ];
    const p = computeProgression(sessions, 2);
    assert.equal(p.totalTokens, 6000);
    assert.equal(p.completedTasks, 3);
    assert.equal(p.rescuedErrors, 1);
    // xp = floor(6000/400) + 3*30 + 1*20 = 15 + 90 + 20 = 125
    assert.equal(p.xp, 125);
    // beans = 3 + floor(6000/1500) + 3*4 = 3 + 4 + 12 = 19
    assert.equal(p.coffeeBeansEarned, 19);
    assert.equal(p.coffeeBeansAvailable, 17);
    assert.deepEqual(p.unlockedItems, ["succulent", "zhihu_mug"]);
    assert.equal(p.level, 2);
    assert.equal(p.rankTitle, "工位研究员");
    assert.equal(p.nextLevelXp, 280);
  });

  it("clamps available beans at zero and negative tokens at zero", () => {
    const p = computeProgression([makeSession({ tokensUsed: -50 })], 99);
    assert.equal(p.totalTokens, 0);
    assert.equal(p.coffeeBeansAvailable, 0);
    assert.equal(p.level, 1);
    assert.deepEqual(p.unlockedItems, []);
    assert.ok(p.levelProgress >= 0 && p.levelProgress <= 1);
  });

  it("unlocks everything at high XP", () => {
    const p = computeProgression([makeSession({ tokensUsed: 400_000 })]);
    assert.equal(p.unlockedItems.length, 5);
    assert.equal(p.level, 5);
  });
});

describe("validateThemePack", () => {
  it("rejects non-objects and missing id/name", () => {
    assert.equal(validateThemePack(null).ok, false);
    assert.equal(validateThemePack("nope").ok, false);
    assert.equal(validateThemePack({}).ok, false);
    assert.equal(validateThemePack({ id: "x" }).ok, false);
  });

  it("accepts a minimal pack and fills defaults", () => {
    const res = validateThemePack({ id: "My Theme", name: "测试主题" });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.theme.id, "my-theme");
    assert.equal(res.theme.kind, "custom");
    assert.equal(res.theme.proceduralStyle, "office");
    assert.equal(res.theme.zones.desks.length, 5);
    assert.equal(res.theme.createdBy, "mcp");
    assert.ok(res.theme.copyMap.working.length > 0);
  });

  it("clamps coordinates and rejects unsafe backdrop URLs", () => {
    const res = validateThemePack({
      id: "t",
      name: "t",
      proceduralStyle: "bookstore",
      backdropImage: "javascript:alert(1)",
      zones: { desks: [{ x: 5, y: -3 }, { x: 0.5, y: 0.5 }, { x: 0.2, y: 0.2 }] },
      character: { accessory: "bogus", workProp: "bogus" },
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.theme.proceduralStyle, "bookstore");
    assert.equal(res.theme.backdropImage, undefined);
    assert.equal(res.theme.zones.desks[0].x, 0.95);
    assert.equal(res.theme.zones.desks[0].y, 0.05);
    assert.equal(res.theme.character.accessory, "lanyard");
    assert.equal(res.theme.character.workProp, "laptop");
  });

  it("keeps https backdrop images", () => {
    const res = validateThemePack({ id: "t", name: "t", backdropImage: "https://example.com/bg.jpg" });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.theme.backdropImage, "https://example.com/bg.jpg");
  });
});

describe("synthesizeThemeFromPrompt", () => {
  it("maps prompts to procedural styles", () => {
    assert.equal(synthesizeThemeFromPrompt("深夜京都拉面馆").proceduralStyle, "ramen_shop");
    assert.equal(synthesizeThemeFromPrompt("北极号星舰舰桥").proceduralStyle, "starship");
    assert.equal(synthesizeThemeFromPrompt("太空空间站").proceduralStyle, "starship");
    assert.equal(synthesizeThemeFromPrompt("玻璃温室花房").proceduralStyle, "garden");
    assert.equal(synthesizeThemeFromPrompt("森林花园").proceduralStyle, "garden");
    assert.equal(synthesizeThemeFromPrompt("随便来点什么").proceduralStyle, "bookstore");
    assert.equal(synthesizeThemeFromPrompt("北极号轨道舰桥").proceduralStyle, "starship");
    assert.equal(synthesizeThemeFromPrompt("玻璃花房").proceduralStyle, "garden");
  });

  it("produces valid packs with the requested creator", () => {
    for (const prompt of ["拉面馆", "starship", "forest", "其他"]) {
      const theme = synthesizeThemeFromPrompt(prompt, "mcp");
      assert.equal(theme.createdBy, "mcp");
      const res = validateThemePack(theme);
      assert.equal(res.ok, true);
    }
  });
});
