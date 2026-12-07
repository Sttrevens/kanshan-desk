import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import {
  listDurableJobs,
  submitDurableJob,
  updateDurableJob,
} from "../src/durable-runner.ts";
import { Readable, Writable } from "node:stream";
import { collectAntigravitySessions } from "../src/adapters/antigravity.ts";
import { collectClaudeCodeSessions } from "../src/adapters/claude-code.ts";
import { collectCodexSessions } from "../src/adapters/codex.ts";
import { extractJsonStringField, readBoundedHeadAndTailLines } from "../src/adapters/file-slice.ts";
import {
  collectGenericDirectorySessions,
  loadCustomWatchRules,
} from "../src/adapters/generic-dir.ts";
import { collectKStationSessions } from "../src/adapters/kstation.ts";
import { collectPiDurableSessions, fetchPiWorkbenchStatus } from "../src/adapters/pi.ts";
import { collectAllLocalSessions, sanitizePublicSessionId, sanitizeSessionForPublicSync } from "../src/cli.ts";
import {
  abortLocalTargetCollection,
  beginLocalTargetCollection,
  bindLocalActionServer,
  clearLocalTargets,
  commitLocalTargetCollection,
  createSseClientWriter,
  getLocalTarget,
  isUrlSchemeSupported,
  readJsonBody,
  registerLocalTarget,
  rekeyLocalTarget,
  startLocalActionServer,
} from "../src/local-actions.ts";
import {
  isValidBridgeToken,
  loadOrCreateBridgeToken,
  readConfiguredBridgeTokens,
  readExistingBridgeToken,
  resolveBridgeTokenCandidate,
  resolveBrowserOpenCommand,
} from "../src/bridge-auth.ts";
import { CodexAppServerHost, CodexManagedSession } from "../src/runtime/codex-provider.ts";
import {
  ManagedRuntimeManager,
  captureGitDiff,
  sanitizePublicProjectName,
} from "../src/runtime/manager.ts";
import { PiManagedSession, buildPiRpcArgs } from "../src/runtime/pi-provider.ts";
import {
  buildCanonicalSpawnEnv,
  clearProviderProbeCache,
  hasCliFlag,
  probeCodexAppServerAsync,
  probeManagedProviders,
  probeManagedProvidersAsync,
  probePiRpcStateAsync,
  resolveExecutable,
  resolveSpawnTarget,
  terminateProcessTreeAsync,
} from "../src/runtime/providers-probe.ts";
import { OfficeRoom } from "../../../worker/src/room-do.ts";
import { fetchZhihuHotList } from "../../../worker/src/zhihu.ts";
import {
  buildLoopbackFetchInit,
  computeLocalTargetActions,
  loopbackFetch,
  mergeManagedSnapshot,
  ownGet,
  pickLatestRescueNote,
  reconcileNewTaskSelection,
  resolveAdoptPermissionMode,
  resolveMutationOutcome,
  resolvePairConfigFromInputs,
  selectProviderInForm,
} from "../../../web/src/hooks/useLocalBridge.ts";
import { localizeTheme } from "../../../web/src/theme-i18n.ts";
import {
  OFFICE_ZHIHU_THEME,
  synthesizeThemeFromPrompt,
  validateThemePack,
} from "../../shared/src/index.ts";
import {
  StreamJsonManagedSession,
  buildStreamJsonArgs,
  buildStreamJsonUserPayload,
} from "../src/runtime/stream-json-provider.ts";
import { createProcessSnapshot, filterLiveSessions } from "../src/runtime-liveness.ts";
import { redactText, sanitizeProjectName, type KanshanSession } from "../../shared/src/index.ts";

const UUID = "cbb3555c-3542-4edc-8c2d-93371efea824";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("durable-runner persistence", () => {
  const stateDir = makeTempDir("kanshan-durable-test-");
  after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("returns an empty list before any job exists", () => {
    const emptyDir = makeTempDir("kanshan-durable-empty-");
    try {
      assert.deepEqual(listDurableJobs(emptyDir), []);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it("submit persists a running job readable from a fresh connection", () => {
    const job = submitDurableJob(
      { title: "后台调研任务", cwd: "/tmp/demo", summary: "已接纳" },
      stateDir,
    );
    assert.ok(job.id.length > 0);
    assert.equal(job.status, "running");
    assert.equal(job.tokensUsed, 0);

    const listed = listDurableJobs(stateDir);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, job.id);
    assert.equal(listed[0].title, "后台调研任务");
    assert.equal(listed[0].cwd, "/tmp/demo");
    assert.equal(listed[0].summary, "已接纳");
    assert.equal(listed[0].status, "running");
  });

  it("update patches status, summary and tokens without touching other fields", () => {
    const job = submitDurableJob({ title: "第二个任务" }, stateDir);
    updateDurableJob(job.id, { status: "completed", summary: "已交付", tokensUsed: 420 }, stateDir);
    const found = listDurableJobs(stateDir).find((j) => j.id === job.id);
    assert.ok(found);
    assert.equal(found.status, "completed");
    assert.equal(found.summary, "已交付");
    assert.equal(found.tokensUsed, 420);
    assert.equal(found.title, "第二个任务");
    assert.ok(found.updatedAt >= found.createdAt);
  });

  it("partial updates keep untouched fields", () => {
    const job = submitDurableJob({ title: "部分更新", summary: "原摘要" }, stateDir);
    updateDurableJob(job.id, { tokensUsed: 7 }, stateDir);
    const found = listDurableJobs(stateDir).find((j) => j.id === job.id);
    assert.ok(found);
    assert.equal(found.status, "running");
    assert.equal(found.summary, "原摘要");
    assert.equal(found.tokensUsed, 7);
  });

  it("updating an unknown id is a no-op", () => {
    const before = listDurableJobs(stateDir).length;
    updateDurableJob("no-such-id", { status: "failed" }, stateDir);
    assert.equal(listDurableJobs(stateDir).length, before);
  });

  it("falls back to a default title for blank input", () => {
    const job = submitDurableJob({ title: "   " }, stateDir);
    assert.equal(job.title, "后台研究任务");
  });
});

describe("codex adapter sanitization", () => {
  const codexHome = makeTempDir("kanshan-codex-test-");
  const prevEnv = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  after(() => {
    if (prevEnv === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevEnv;
    fs.rmSync(codexHome, { recursive: true, force: true });
  });

  it("replaces UUID thread titles with the readable project name and hides usernames", () => {
    const now = Date.now();
    const db = new DatabaseSync(path.join(codexHome, "state_5.sqlite"));
    db.exec(`
      CREATE TABLE threads (
        id TEXT, title TEXT, cwd TEXT, tokens_used INTEGER,
        updated_at_ms INTEGER, created_at_ms INTEGER, model TEXT,
        archived INTEGER, updated_at INTEGER
      );
    `);
    db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      UUID,
      UUID,
      "/Users/alice/src/cool-project",
      500,
      now - 1000,
      now - 60_000,
      "gpt-5-codex",
      0,
      Math.floor(now / 1000),
    );
    db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "t2",
      "修复登录问题",
      "--Users-tianjiaowu-src-github.com-Sttrevens-kanshan-desk--",
      10,
      now - 2000,
      now - 120_000,
      "gpt-5",
      0,
      Math.floor(now / 1000),
    );
    db.close();

    const sessions = collectCodexSessions(now, 5);
    assert.equal(sessions.length, 2);

    const byUuid = sessions.find((s) => s.sessionId.startsWith("codex:cbb3555c"));
    assert.ok(byUuid);
    assert.equal(byUuid.projectName, "cool-project");
    assert.ok(!byUuid.sessionTitle.includes(UUID));
    assert.ok(byUuid.sessionTitle.includes("cool-project"));

    const byTitle = sessions.find((s) => s.sessionId.startsWith("codex:t2"));
    assert.ok(byTitle);
    // F1: Raw Codex thread title (often first user message) must NOT leak to public room telemetry
    assert.ok(!byTitle.sessionTitle.includes("修复登录问题"));
    assert.ok(byTitle.projectName.includes("kanshan-desk"));
    assert.ok(byTitle.sessionTitle.includes("kanshan-desk"));

    const dump = JSON.stringify(sessions.map((s) => ({ t: s.sessionTitle, p: s.projectName, m: s.summary })));
    assert.ok(!dump.includes("alice"));
    assert.ok(!dump.includes("tianjiaowu"));
    assert.ok(!dump.includes("Users"));
    assert.ok(!dump.includes(UUID));
  });

  it("filters out subagent threads and registers codex:// sessionUrl for Desktop threads", () => {
    const deskHome = makeTempDir("kanshan-codex-desk-");
    const prev = process.env.CODEX_HOME;
    process.env.CODEX_HOME = deskHome;
    try {
      const now = Date.now();
      const db = new DatabaseSync(path.join(deskHome, "state_5.sqlite"));
      db.exec(`
        CREATE TABLE threads (
          id TEXT, title TEXT, cwd TEXT, tokens_used INTEGER,
          updated_at_ms INTEGER, created_at_ms INTEGER, model TEXT,
          archived INTEGER, updated_at INTEGER,
          originator TEXT, thread_source TEXT, source TEXT
        );
      `);
      db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "desk-thread-1",
        "桌面端主任务",
        deskHome,
        240,
        now - 1000,
        now - 60_000,
        "gpt-5-codex",
        0,
        Math.floor(now / 1000),
        "Codex Desktop",
        "user",
        "vscode",
      );
      db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "sub-thread-2",
        "内部子任务",
        deskHome,
        120,
        now - 500,
        now - 30_000,
        "gpt-5-codex",
        0,
        Math.floor(now / 1000),
        "Codex Desktop",
        "subagent",
        '{"subagent":{"thread_spawn":{"parent_thread_id":"desk-thread-1"}}}',
      );
      db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "cli-thread-3",
        "终端 TUI 任务",
        deskHome,
        180,
        now - 1500,
        now - 90_000,
        "gpt-5-codex",
        0,
        Math.floor(now / 1000),
        null,
        "user",
        "cli",
      );
      db.close();

      const sessions = collectCodexSessions(now, 5);
      assert.equal(sessions.length, 2);
      const desk = sessions.find((s) => s.sessionId === "codex:desk-thread-1");
      const cli = sessions.find((s) => s.sessionId === "codex:cli-thread-3");
      assert.ok(desk && cli);
      assert.ok(!desk.sessionTitle.includes("桌面端主任务"));
      assert.ok(!cli.sessionTitle.includes("终端 TUI 任务"));
      assert.equal(getLocalTarget(desk.sessionId)?.sessionUrl, "codex://threads/desk-thread-1");
      assert.equal(getLocalTarget(desk.sessionId)?.resumeCmd, "codex resume desk-thread-1");
      assert.equal(getLocalTarget(cli.sessionId)?.sessionUrl, undefined);
      assert.equal(getLocalTarget(cli.sessionId)?.resumeCmd, "codex resume cli-thread-3");
    } finally {
      process.env.CODEX_HOME = prev;
      fs.rmSync(deskHome, { recursive: true, force: true });
    }
  });

  it("returns nothing when the state db is absent", () => {
    const emptyHome = makeTempDir("kanshan-codex-empty-");
    const prev = process.env.CODEX_HOME;
    process.env.CODEX_HOME = emptyHome;
    try {
      assert.deepEqual(collectCodexSessions(Date.now(), 2), []);
    } finally {
      process.env.CODEX_HOME = prev;
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  });
});

describe("kstation adapter sanitization", () => {
  const ksHome = makeTempDir("kanshan-kstation-test-");
  const prevEnv = process.env.KSTATION_HOME;
  process.env.KSTATION_HOME = ksHome;
  after(() => {
    if (prevEnv === undefined) delete process.env.KSTATION_HOME;
    else process.env.KSTATION_HOME = prevEnv;
    fs.rmSync(ksHome, { recursive: true, force: true });
  });

  it("uses the project name instead of a UUID filename and redacts cwd usernames", () => {
    const sessDir = path.join(ksHome, "sessions");
    fs.mkdirSync(sessDir, { recursive: true });
    const fp = path.join(sessDir, `${UUID}.jsonl`);
    fs.writeFileSync(
      fp,
      [
        JSON.stringify({ type: "assistant", cwd: "/Users/alice/src/cool-project", usage: { input_tokens: 10, output_tokens: 5 } }),
        JSON.stringify({ type: "tool", cwd: "/Users/alice/src/cool-project" }),
      ].join("\n"),
    );

    const now = Date.now();
    const sessions = collectKStationSessions(now);
    const mine = sessions.find((s) => s.sessionId === `kstation:${UUID.slice(0, 28)}`);
    assert.ok(mine, "expected the temp KSTATION_HOME session to be collected");
    assert.equal(mine.projectName, "cool-project");
    assert.ok(!mine.sessionTitle.includes(UUID));
    assert.ok(mine.sessionTitle.includes("cool-project"));
    assert.ok(!JSON.stringify([mine.sessionTitle, mine.projectName, mine.summary]).includes("alice"));
  });

  it("replaces explicit kstation titles with structural project labels and redacts usernames (F1)", () => {
    const sessDir = path.join(ksHome, "sessions2");
    fs.mkdirSync(sessDir, { recursive: true });
    const fp = path.join(sessDir, "readable-session.jsonl");
    fs.writeFileSync(
      fp,
      JSON.stringify({ type: "assistant", title: "修复 /Users/bob/secret 的构建", cwd: "/Users/bob/secret/proj-x" }),
    );

    const sessions = collectKStationSessions(Date.now());
    const mine = sessions.find((s) => s.projectName === "proj-x");
    assert.ok(mine);
    assert.ok(mine.sessionId.startsWith("kstation:"));
    assert.ok(!mine.sessionId.includes("readable-session"), "Non-UUID kstation filenames must hash to opaque sessionId (F2)");
    assert.ok(!mine.sessionTitle.includes("bob"));
    assert.ok(!mine.sessionTitle.includes("secret"));
    assert.ok(mine.sessionTitle.includes("proj-x"));
    assert.equal(mine.projectName, "proj-x");
  });
});

describe("adapter-level project name sanitization", () => {
  it("handles Claude-style and pi-style encoded directory names", () => {
    const claude = sanitizeProjectName("--Users-tianjiaowu-CraftGames-woshoulou-to-chunsun");
    assert.ok(!claude.includes("Users"));
    assert.ok(!claude.includes("tianjiaowu"));
    const pi = sanitizeProjectName("--Users-tianjiaowu-.codex-worktrees-zchef-capability-fixes-zombie-chef--");
    assert.ok(!pi.includes("tianjiaowu"));
    assert.ok(pi.length <= 36);
  });
});

describe("generic directory watcher adapter", () => {
  const dir = makeTempDir("kanshan-generic-watch-");
  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("parses --watch flags, ignores auth files, and detects arbitrary agent logs", () => {
    fs.writeFileSync(path.join(dir, "auth.json"), '{"token":"sk-secret1234567890"}');
    fs.writeFileSync(path.join(dir, "agent-task.jsonl"), '{"event":"working"}\n'.repeat(20));

    const rules = loadCustomWatchRules(["--watch", `MyCustomAgent=${dir}`], dir);
    assert.equal(rules.length, 1);
    assert.equal(rules[0].name, "MyCustomAgent");

    const sessions = collectGenericDirectorySessions(Date.now(), rules, false);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].source, "mcp-custom");
    assert.match(sessions[0].sessionTitle, /MyCustomAgent/);
    assert.ok(!sessions[0].sessionTitle.includes("auth"));
  });
  it("supports sessionUrlTemplate from .kanshan-bridge.json for arbitrary tools", () => {
    const cfgHome = makeTempDir("kanshan-bridge-cfg-");
    const agentLogs = path.join(cfgHome, "logs");
    fs.mkdirSync(agentLogs, { recursive: true });
    fs.writeFileSync(path.join(agentLogs, "sess-42.jsonl"), '{"ok":true}\n');
    fs.writeFileSync(
      path.join(cfgHome, ".kanshan-bridge.json"),
      JSON.stringify({
        watchers: [
          {
            name: "SecondExampleIDE",
            dir: agentLogs,
            sessionUrlTemplate: "http://127.0.0.1:30141/?session={id}",
          },
        ],
      }),
    );
    try {
      const rules = loadCustomWatchRules([], cfgHome);
      assert.equal(rules.length, 1);
      assert.equal(rules[0].sessionUrlTemplate, "http://127.0.0.1:30141/?session={id}");

      const sessions = collectGenericDirectorySessions(Date.now(), rules, false);
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].localHints?.canOpenSessionUrl, true);
      assert.equal(sessions[0].localHints?.sessionUrlLabel, "SecondExampleIDE");
      assert.equal(
        getLocalTarget(sessions[0].sessionId)?.sessionUrl,
        "http://127.0.0.1:30141/?session=sess-42",
      );
    } finally {
      fs.rmSync(cfgHome, { recursive: true, force: true });
    }
  });
});

describe("local loopback action server", () => {
  const dir = makeTempDir("kanshan-local-act-");
  const testToken = "local_action_test_token_0123456789";
  const server = startLocalActionServer(47991, { authToken: testToken });
  after(() => {
    clearLocalTargets();
    server?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("keeps raw cwd local, exposes hints safely, and blocks disallowed or missing origins", async () => {
    const hints = registerLocalTarget({
      sessionId: "codex:abc123",
      source: "codex",
      cwd: dir,
      appName: "Terminal",
      appLabel: "Terminal",
      resumeCmd: "codex resume abc123",
    });
    assert.equal(hints.canOpenFolder, process.platform === "darwin");
    assert.equal(hints.canResumeTerminal, process.platform === "darwin");
    assert.ok(!JSON.stringify(hints).includes(dir));
    assert.equal(getLocalTarget("codex:abc123")?.cwd, dir);

    const okResp = await fetch("http://127.0.0.1:47991/health", {
      headers: { Origin: "https://agentpet.4dgames.space", "X-Bridge-Token": testToken },
    });
    assert.equal(okResp.status, 200);
    const body = (await okResp.json()) as { ok: boolean; authenticated: boolean; targets: Array<{ sessionId: string }> };
    assert.equal(body.ok, true);
    assert.equal(body.authenticated, true);
    assert.ok(body.targets.some((t) => t.sessionId === "codex:abc123"));

    // Missing Origin is blocked (403)
    const noOriginResp = await fetch("http://127.0.0.1:47991/health", {
      headers: { "X-Bridge-Token": testToken },
    });
    assert.equal(noOriginResp.status, 403);

    const evilResp = await fetch("http://127.0.0.1:47991/health", {
      headers: { Origin: "https://evil.example", "X-Bridge-Token": testToken },
    });
    assert.equal(evilResp.status, 403);
  });

  it("validates sessionUrl schemes and app existence at runtime and rejects unregistered schemes", async () => {
    const httpHints = registerLocalTarget({
      sessionId: "custom:http-workbench",
      source: "mcp-custom",
      sessionUrl: "http://127.0.0.1:30141/?session=abc",
      sessionUrlLabel: "Workbench",
      appName: "NoSuchFakeApp123",
      appLabel: "FakeApp",
    });
    assert.equal(httpHints.canOpenSessionUrl, true);
    assert.equal(httpHints.sessionUrlLabel, "Workbench");
    assert.equal(httpHints.canFocusApp, false);

    const fakeSchemeHints = registerLocalTarget({
      sessionId: "custom:fake-scheme",
      source: "mcp-custom",
      sessionUrl: "nonexistent-fake-scheme://thread/1",
      sessionUrlLabel: "FakeSchemeGUI",
      appName: "NoSuchFakeApp123",
      appLabel: "FakeApp",
    });
    assert.equal(fakeSchemeHints.canOpenSessionUrl, false);
    assert.equal(fakeSchemeHints.sessionUrlLabel, undefined);
    assert.equal(fakeSchemeHints.canFocusApp, false);

    const rejectResp = await fetch("http://127.0.0.1:47991/action", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://agentpet.4dgames.space",
        "X-Bridge-Token": testToken,
      },
      body: JSON.stringify({ sessionId: "custom:fake-scheme", action: "open_session_url" }),
    });
    assert.equal(rejectResp.status, 400);
    const rejectBody = (await rejectResp.json()) as { ok: boolean; message: string };
    assert.equal(rejectBody.ok, false);
  });
});

describe("unified runtime process liveness gate", () => {
  const makeSession = (id: string, updatedAt: number): KanshanSession => ({
    sessionId: id,
    source: "claude-code",
    sessionTitle: "test",
    projectName: "demo",
    state: "working",
    summary: "working",
    tokensUsed: 100,
    completedTasks: 0,
    rescuedErrors: 0,
    deskIndex: 0,
    startedAt: updatedAt - 60_000,
    updatedAt,
  });

  it("never false-matches python/tunnel helpers and drops exited CLI ghosts even if log is 1 min old", () => {
    const now = Date.now();
    const snap = createProcessSnapshot([
      "3986 ?? /Users/alice/.local/bin/python3 /Users/alice/.local/share/claude-kimi-adapter/adapter.py --config /tmp/c.json",
      "3956 ?? /opt/homebrew/Cellar/cloudflared/bin/cloudflared tunnel --config /Users/alice/.cloudflared/pi-team-gate.yml",
      "1006 ?? /Applications/Antigravity.app/Contents/MacOS/Antigravity",
      "1007 ?? /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper",
    ]);

    assert.equal(snap.isAppRunning("Antigravity"), true);
    assert.equal(snap.isAppRunning("Claude"), false);
    assert.equal(
      snap.isRuntimeAlive({ appBundles: ["Claude"], cliBins: ["claude"], scriptMarkers: ["claude-code"] }),
      false,
    );
    assert.equal(
      snap.isRuntimeAlive({ cliBins: ["pi"], scriptMarkers: ["pi-coding-agent"] }),
      false,
    );

    const recentGhost = [makeSession("cc:recent", now - 60_000)];
    const keptWhenExited = filterLiveSessions(
      recentGhost,
      { kind: "cli", match: { appBundles: ["Claude"], cliBins: ["claude"], scriptMarkers: ["claude-code"] } },
      snap,
      now,
    );
    assert.equal(keptWhenExited.length, 0);

    const runningSnap = createProcessSnapshot([
      "5555 ttys001 /Users/alice/.local/bin/claude --resume abc",
    ]);
    const keptWhenRunning = filterLiveSessions(
      recentGhost,
      { kind: "cli", match: { appBundles: ["Claude"], cliBins: ["claude"], scriptMarkers: ["claude-code"] } },
      runningSnap,
      now,
    );
    assert.equal(keptWhenRunning.length, 1);
  });

  it("keeps 1 standby session for an open desktop app and drops all when the app quits", () => {
    const now = Date.now();
    const twoOldSessions = [
      makeSession("desk:older", now - 5 * 3600_000),
      makeSession("desk:newer", now - 3 * 3600_000),
    ];
    const openSnap = createProcessSnapshot([
      "1006 ?? /Applications/ChatGPT.app/Contents/MacOS/ChatGPT",
    ]);
    const standby = filterLiveSessions(
      twoOldSessions,
      { kind: "desktop_app", match: { appBundles: ["ChatGPT", "Codex"] } },
      openSnap,
      now,
    );
    assert.equal(standby.length, 1);
    assert.equal(standby[0].sessionId, "desk:newer");
    assert.equal(standby[0].state, "idle");

    const closedSnap = createProcessSnapshot(["1 ?? /sbin/launchd"]);
    const afterQuit = filterLiveSessions(
      twoOldSessions,
      { kind: "desktop_app", match: { appBundles: ["ChatGPT", "Codex"] } },
      closedSnap,
      now,
    );
    assert.equal(afterQuit.length, 0);
  });

  it("applies processMatch from .kanshan-bridge.json to arbitrary third-party tools", () => {
    const cfgHome = makeTempDir("kanshan-liveness-custom-");
    const logsDir = path.join(cfgHome, "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, "run-1.jsonl"), '{"ok":true}\n');
    fs.writeFileSync(
      path.join(cfgHome, ".kanshan-bridge.json"),
      JSON.stringify({
        watchers: [
          {
            name: "ThirdPartyAgent",
            dir: logsDir,
            processMatch: "thirdparty-agent",
          },
        ],
      }),
    );
    try {
      const rules = loadCustomWatchRules([], cfgHome);
      const deadSnap = createProcessSnapshot(["1 ?? /sbin/launchd"]);
      assert.equal(
        collectGenericDirectorySessions(Date.now(), rules, false, 10 * 60_000, deadSnap).length,
        0,
      );
      const liveSnap = createProcessSnapshot(["9001 ttys002 /usr/local/bin/thirdparty-agent --watch"]);
      assert.equal(
        collectGenericDirectorySessions(Date.now(), rules, false, 10 * 60_000, liveSnap).length,
        1,
      );
    } finally {
      fs.rmSync(cfgHome, { recursive: true, force: true });
    }
  });

  it("never treats ordinary Claude.app desktop chat as a live Claude Code CLI and binds CLI sessions by process count & cwd", () => {
    const now = Date.now();
    const repoA = makeTempDir("kanshan-cwd-a-");
    const repoB = makeTempDir("kanshan-cwd-b-");
    try {
      const claudePolicy = {
        kind: "cli" as const,
        match: {
          cliBins: ["claude"],
          scriptMarkers: ["claude-code"],
          excludeArgs: /--input-format\s+stream-json/i,
        },
        sessionCwds: new Map([
          ["cc:a", repoA],
          ["cc:b", repoB],
        ]),
      };
      const sessions = [makeSession("cc:a", now - 30_000), makeSession("cc:b", now - 10_000)];

      // Only Claude.app open -> 0 Claude Code CLI sessions
      const desktopOnly = createProcessSnapshot([
        "2001 ?? /Applications/Claude.app/Contents/MacOS/Claude",
      ]);
      assert.equal(filterLiveSessions(sessions, claudePolicy, desktopOnly, now).length, 0);

      // 1 external claude CLI process running in repoA -> keeps ONLY cc:a, drops newer dead log cc:b
      const oneCliInRepoA = createProcessSnapshot(
        ["5001 ttys003 /Users/alice/.local/bin/claude"],
        new Map([[5001, repoA]]),
      );
      const filtered = filterLiveSessions(sessions, claudePolicy, oneCliInRepoA, now);
      assert.equal(filtered.length, 1);
      assert.equal(filtered[0].sessionId, "cc:a");

      // Managed stream-json subprocess owned by bridge is excluded from passive CLI matching
      const managedOnly = createProcessSnapshot([
        "5002 ?? /Users/alice/.local/bin/claude -p --input-format stream-json --output-format stream-json",
      ]);
      assert.equal(filterLiveSessions(sessions, claudePolicy, managedOnly, now).length, 0);

      // Ancestor-PID tree exclusion drops bridge-spawned grandchildren even when they overwrite process.title to "pi"
      const treeSnap = createProcessSnapshot(
        [
          "9000 1 ttys001 node packages/bridge/src/cli.ts",
          "9001 9000 ?? python3 pi_team_bootstrap.py --mode rpc",
          "9002 9001 ?? pi",
          "9500 1 ttys002 /Users/alice/.local/bin/claude",
        ],
        undefined,
        new Set([9000]),
      );
      assert.equal(treeSnap.isRuntimeAlive({ cliBins: ["pi"] }), false);
      assert.equal(treeSnap.isRuntimeAlive({ cliBins: ["claude"] }), true);
    } finally {
      fs.rmSync(repoA, { recursive: true, force: true });
      fs.rmSync(repoB, { recursive: true, force: true });
    }
  });

  it("never false-matches spaced macOS bundle/framework helpers as CLI runtimes and excludes third-party app-server probes from Desktop Codex", () => {
    const macSnap = createProcessSnapshot([
      "1006 1 ?? /Applications/ChatGPT.app/Contents/MacOS/ChatGPT",
      "1032 1 ?? /Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Versions/158.0/Helpers/browser_crashpad_handler --monitor-self",
      "1049 1006 ?? /Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Versions/158.0/Helpers/Codex (Aperitif).app/Contents/MacOS/Codex (Aperitif) --type=gpu-process",
      "1317 1006 ?? /Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex -c forced_login_method=chatgpt exec-server",
      "1453 1 ?? /Users/alice/.codex/computer-use/Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient",
      "79804 1 ?? /Users/alice/.codex/packages/app-server-daemon/bin/codex app-server --listen unix:// --managed-daemon",
      "8801 1 ?? /Applications/Visual Studio Code.app/Contents/MacOS/Electron /Users/alice/repo",
      "8802 1 ttys001 /Applications/Antigravity.app/Contents/Resources/app/bin/agy --stdio",
    ]);

    assert.equal(macSnap.isAppRunning("ChatGPT"), true);
    assert.equal(macSnap.isAppRunning("Visual Studio Code"), true);
    assert.equal(macSnap.isAppRunning("Codex"), false);
    assert.equal(macSnap.isAppRunning("Codex (Aperitif)"), false);
    assert.equal(
      macSnap.countMatchingProcesses({
        cliBins: ["codex"],
        excludeArgs: /ChatGPT\.app|app-server|exec-server|codex-code-mode-host/i,
      }),
      0,
    );
    // Bundled non-helper CLI inside /Contents/Resources/app/bin/ still resolves its real binary name
    assert.equal(macSnap.countMatchingProcesses({ cliBins: ["agy"] }), 1);

    // Third-party app-server client (originator="probe", source="vscode") must not appear as a Desktop Codex ghost
    const tmpCodexHome = makeTempDir("kanshan-codex-probe-ghost-");
    const db = new DatabaseSync(path.join(tmpCodexHome, "state_5.sqlite"));
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        title TEXT,
        cwd TEXT,
        tokens_used INTEGER,
        updated_at INTEGER,
        updated_at_ms INTEGER,
        created_at_ms INTEGER,
        model TEXT,
        archived INTEGER DEFAULT 0,
        originator TEXT,
        thread_source TEXT,
        source TEXT
      );
    `);
    const now = Date.now();
    db.prepare(
      `INSERT INTO threads (id, title, cwd, tokens_used, updated_at_ms, created_at_ms, model, archived, originator, thread_source, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 'user', ?)`,
    ).run("probe-thread-1", "one-shot probe", "/tmp/codex-probe-1", 100, now - 60_000, now - 120_000, "gpt-5", "probe", "vscode");
    db.prepare(
      `INSERT INTO threads (id, title, cwd, tokens_used, updated_at_ms, created_at_ms, model, archived, originator, thread_source, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 'user', ?)`,
    ).run("real-desktop-1", "real desktop", tmpCodexHome, 500, now - 60_000, now - 120_000, "gpt-5", "Codex Desktop", "vscode");
    db.close();

    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = tmpCodexHome;
    try {
      const collected = collectCodexSessions(now, 5, macSnap);
      assert.deepEqual(
        collected.map((s) => s.sessionId),
        ["codex:real-desktop-1"],
      );
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      fs.rmSync(tmpCodexHome, { recursive: true, force: true });
    }
  });
});

describe("bridge pairing token security and managed control API", () => {
  const tokenDir = makeTempDir("kanshan-token-test-");
  const tokenFile = path.join(tokenDir, "bridge-token");
  const token = loadOrCreateBridgeToken({ tokenFile });
  const manager = new ManagedRuntimeManager();
  const server = startLocalActionServer(47992, { authToken: token, manager });

  after(async () => {
    await manager.shutdown();
    server?.close();
    fs.rmSync(tokenDir, { recursive: true, force: true });
  });

  it("persists a 0600 pairing token, hides targets when unauthenticated, and blocks unauthorized control requests", async () => {
    assert.ok(token.length >= 24);
    assert.equal(loadOrCreateBridgeToken({ tokenFile }), token);

    registerLocalTarget({
      sessionId: "codex:secret-thread",
      source: "codex",
      cwd: tokenDir,
      resumeCmd: "codex resume secret-thread",
    });

    // Unauthenticated /health succeeds for discovery, but exposes 0 targets and authenticated=false
    const unauthHealth = await fetch("http://127.0.0.1:47992/health", {
      headers: { Origin: "https://agentpet.4dgames.space" },
    });
    assert.equal(unauthHealth.status, 200);
    const h1 = (await unauthHealth.json()) as {
      authRequired: boolean;
      authenticated: boolean;
      targets: unknown[];
    };
    assert.equal(h1.authRequired, true);
    assert.equal(h1.authenticated, false);
    assert.equal(h1.targets.length, 0);

    // Unauthenticated /managed/sessions & /action are rejected with 401
    const unauthSessions = await fetch("http://127.0.0.1:47992/managed/sessions", {
      headers: { Origin: "https://agentpet.4dgames.space" },
    });
    assert.equal(unauthSessions.status, 401);

    const unauthAction = await fetch("http://127.0.0.1:47992/action", {
      method: "POST",
      headers: { Origin: "https://agentpet.4dgames.space", "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "codex:secret-thread", action: "open_folder" }),
    });
    assert.equal(unauthAction.status, 401);

    // Authenticated requests succeed
    const authHealth = await fetch("http://127.0.0.1:47992/health", {
      headers: { Origin: "https://agentpet.4dgames.space", "X-Bridge-Token": token },
    });
    assert.equal(authHealth.status, 200);
    const h2 = (await authHealth.json()) as {
      authenticated: boolean;
      controlCapable: boolean;
      targets: Array<{ sessionId: string }>;
      providers: Array<{ id: string }>;
    };
    assert.equal(h2.authenticated, true);
    assert.equal(h2.controlCapable, true);
    assert.ok(h2.targets.some((t) => t.sessionId === "codex:secret-thread"));
    assert.ok(h2.providers.some((p) => p.id === "codex"));

    const authSessions = await fetch("http://127.0.0.1:47992/managed/sessions", {
      headers: { Origin: "https://agentpet.4dgames.space", "X-Bridge-Token": token },
    });
    assert.equal(authSessions.status, 200);
    const sBody = (await authSessions.json()) as { ok: boolean; sessions: unknown[] };
    assert.equal(sBody.ok, true);
    assert.deepEqual(sBody.sessions, []);
  });

  it("supports browser-pregenerated --token persistence and dynamic non-hardcoded server origins (second example)", async () => {
    const customDir = makeTempDir("kanshan-second-ex-");
    const customTokenFile = path.join(customDir, "bridge-token");
    const pregenerated = "browser_pregen_token_0123456789abcdef";
    const saved = loadOrCreateBridgeToken({
      explicitToken: pregenerated,
      tokenFile: customTokenFile,
    });
    assert.equal(saved, pregenerated);
    // Subsequent restart without --token loads the persisted browser token seamlessly
    assert.equal(loadOrCreateBridgeToken({ tokenFile: customTokenFile }), pregenerated);

    const customOrigin = "http://127.0.0.1:8787";
    const customServer = startLocalActionServer(47993, {
      authToken: saved,
      extraAllowedOrigins: [`${customOrigin}/?room=self-hosted`],
    });
    try {
      const okCustom = await fetch("http://127.0.0.1:47993/health", {
        headers: { Origin: customOrigin, "X-Bridge-Token": pregenerated },
      });
      assert.equal(okCustom.status, 200);
      const body = (await okCustom.json()) as { authenticated: boolean };
      assert.equal(body.authenticated, true);

      const badOrigin = await fetch("http://127.0.0.1:47993/health", {
        headers: { Origin: "https://untrusted.example", "X-Bridge-Token": pregenerated },
      });
      assert.equal(badOrigin.status, 403);
    } finally {
      customServer?.close();
      fs.rmSync(customDir, { recursive: true, force: true });
    }
  });

  it("resolves cross-platform browser open commands for http(s) URLs and rejects unsafe schemes or missing binaries", () => {
    const fakeFound = (bin: string) => `/usr/bin/${bin}`;
    const mac = resolveBrowserOpenCommand("darwin", "https://agentpet.4dgames.space/?room=demo", fakeFound);
    assert.deepEqual(mac, { cmd: "/usr/bin/open", args: ["https://agentpet.4dgames.space/?room=demo"] });

    const linux = resolveBrowserOpenCommand("linux", "http://127.0.0.1:5178/?room=lab", fakeFound);
    assert.deepEqual(linux, { cmd: "/usr/bin/xdg-open", args: ["http://127.0.0.1:5178/?room=lab"] });

    const winUrl = "http://localhost:8787/?room=lab#bridgeToken=abcdef0123456789&bridgePort=47892";
    const win = resolveBrowserOpenCommand("win32", winUrl, fakeFound);
    assert.deepEqual(win, {
      cmd: "/usr/bin/rundll32.exe",
      args: ["url.dll,FileProtocolHandler", winUrl],
    });
    assert.equal(resolveBrowserOpenCommand("win32", winUrl, () => undefined), null);

    // Missing launcher binary returns null instead of crashing later on spawn
    assert.equal(resolveBrowserOpenCommand("linux", "https://agentpet.4dgames.space", () => undefined), null);

    assert.equal(resolveBrowserOpenCommand("darwin", "file:///etc/passwd", fakeFound), null);
    assert.equal(resolveBrowserOpenCommand("darwin", "javascript:alert(1)", fakeFound), null);
    assert.equal(resolveBrowserOpenCommand("darwin", "not a url", fakeFound), null);
  });

  it("rejects query-string tokens, shell-injectable tokens, and EADDRINUSE port conflicts without clobbering token file", async () => {
    // Reject shell-injectable tokens (F2)
    assert.equal(isValidBridgeToken("abc;rm -rf / #12345678"), false);
    assert.equal(isValidBridgeToken("short"), false);
    assert.throws(() => resolveBridgeTokenCandidate({ explicitToken: "bad$(whoami)token12345" }));

    // Reject query-string ?token= without X-Bridge-Token header (F4)
    const queryAuthResp = await fetch(
      `http://127.0.0.1:47992/managed/sessions?token=${encodeURIComponent(token)}`,
      { headers: { Origin: "https://agentpet.4dgames.space" } },
    );
    assert.equal(queryAuthResp.status, 401);

    // Binding on already-occupied port 47992 rejects cleanly (F8)
    await assert.rejects(() =>
      bindLocalActionServer(47992, { authToken: "another_valid_token_0123456789" }),
    );
  });
});

describe("managed runtime privacy, capability enforcement, and Pi lifecycle invariants", () => {
  it("never leaks raw prompts, replies, errors, or paths in cloud sync projection (F1) and rejects unsupported Pi ask mode (F5)", async () => {
    const tmp = makeTempDir("kanshan-pi-invariants-");
    try {
      const piSession = new PiManagedSession(
        {
          provider: "pi-durable",
          cwd: tmp,
          prompt: "SECRET_PROMPT_XYZ /etc/private-key-path",
          permissionMode: "ask",
        },
        "main",
        { onUpdate: () => {} },
        () => undefined,
      );
      await assert.rejects(() => piSession.start("hello"), /只读分析|本机读写/);

      // F3: Pi also rejects workspace-write because it has no directory sandbox (only read-only and host-write)
      const piFakeWorkspaceWrite = new PiManagedSession(
        {
          provider: "pi-durable",
          cwd: tmp,
          prompt: "hello",
          permissionMode: "workspace-write",
        },
        "main",
        { onUpdate: () => {} },
        () => undefined,
      );
      await assert.rejects(() => piFakeWorkspaceWrite.start("hello"), /只读分析|本机读写/);

      // Check Pi abort does not increment completedTasks (F12), preserves 5+ select options and handles input/editor requests (F17), and clears diff when clean (F18)
      let currentDiff: string | undefined = "diff --git a/a.txt b/a.txt\n+hi";
      const pi = new PiManagedSession(
        {
          provider: "pi-durable",
          cwd: tmp,
          prompt: "SECRET_PROMPT_MARKER",
          permissionMode: "host-write",
        },
        "main",
        { onUpdate: () => {} },
        () => currentDiff,
      );

      // Simulate 5-option select + interactive input & editor extension UI requests (F17)
      const writtenRpc: Array<Record<string, unknown>> = [];
      (pi as unknown as { proc: { stdin: { destroyed: boolean; write: (s: string) => void } } }).proc = {
        stdin: {
          destroyed: false,
          write: (s: string) => {
            for (const line of s.split("\n")) {
              if (line.trim()) writtenRpc.push(JSON.parse(line));
            }
          },
        },
      };

      pi.handleEvent({
        type: "extension_ui_request",
        id: "sel-1",
        method: "select",
        title: "Choose target",
        options: ["one", "two", "three", "four", "five"],
      });
      assert.equal(pi.snapshot.pendingApprovals.length, 1);
      assert.equal(pi.snapshot.pendingApprovals[0].options.length, 5);
      assert.equal(pi.snapshot.pendingApprovals[0].options[4].label, "five");

      pi.handleEvent({
        type: "extension_ui_request",
        id: "inp-1",
        method: "input",
        title: "Enter tag",
        placeholder: "v1.0.0",
      });
      const inputAp = pi.snapshot.pendingApprovals.find((a) => a.title === "Enter tag");
      assert.ok(inputAp);
      assert.equal(inputAp.kind, "input");
      assert.equal(inputAp.inputPlaceholder, "v1.0.0");
      const inpRes = await pi.respondApproval(inputAp.id, "submit", "release-42");
      assert.equal(inpRes.ok, true);
      assert.deepEqual(writtenRpc[writtenRpc.length - 1], {
        type: "extension_ui_response",
        id: "inp-1",
        value: "release-42",
      });

      pi.handleEvent({
        type: "extension_ui_request",
        id: "ed-1",
        method: "editor",
        title: "Edit release notes",
        prefill: "initial draft",
      });
      const edAp = pi.snapshot.pendingApprovals.find((a) => a.title === "Edit release notes");
      assert.ok(edAp);
      assert.equal(edAp.kind, "input");
      assert.equal(edAp.inputMultiline, true);
      assert.equal(edAp.defaultValue, "initial draft");
      const cancelRes = await pi.respondApproval(edAp.id, "cancel");
      assert.equal(cancelRes.ok, true);
      assert.deepEqual(writtenRpc[writtenRpc.length - 1], {
        type: "extension_ui_response",
        id: "ed-1",
        cancelled: true,
      });

      // Simulate turn completing with diff, then second turn aborted + clean tree clearing diff
      pi.handleEvent({ type: "agent_start" });
      pi.handleEvent({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "SECRET_REPLY_MARKER" },
      });
      pi.handleEvent({ type: "agent_end" });
      assert.equal(pi.snapshot.completedTasks, 1);
      assert.equal(pi.snapshot.latestDiff, currentDiff);

      // Now simulate abort -> sendMessage rejected while settling, queued agent_start re-aborts, agent_end does NOT increment completedTasks (F12)
      currentDiff = undefined;
      pi.handleEvent({ type: "agent_start" });
      await pi.interrupt();
      await assert.rejects(() => pi.sendMessage("follow-up while aborting"), /正在中止上一轮执行/);
      const rpcCountBeforeQueuedStart = writtenRpc.length;
      pi.handleEvent({ type: "agent_start" });
      assert.equal(writtenRpc.length, rpcCountBeforeQueuedStart + 2);
      assert.equal(writtenRpc[writtenRpc.length - 2].type, "clear_queue");
      assert.equal(writtenRpc[writtenRpc.length - 1].type, "abort");
      pi.handleEvent({ type: "agent_end" });
      assert.equal(pi.snapshot.completedTasks, 1);
      assert.equal(pi.snapshot.state, "idle");
      assert.equal(pi.snapshot.latestDiff, undefined);

      // Also verify payload-level stopReason="aborted" never counts as completedTasks
      pi.handleEvent({ type: "agent_start" });
      pi.handleEvent({
        type: "agent_end",
        messages: [{ role: "assistant", stopReason: "aborted" }],
      });
      assert.equal(pi.snapshot.completedTasks, 1);
      assert.equal(pi.snapshot.state, "idle");

      // F15: Terminal stopReason="error" marks session error and NEVER increments completedTasks
      pi.handleEvent({ type: "agent_start" });
      pi.handleEvent({
        type: "agent_end",
        messages: [{ role: "assistant", stopReason: "error", errorMessage: "upstream rate limit" }],
      });
      assert.equal(pi.snapshot.completedTasks, 1);
      assert.equal(pi.snapshot.state, "error");
      assert.ok(pi.snapshot.messages.some((m) => m.role === "error" && m.text.includes("upstream rate limit")));

      // Verify manager.toRedactedKanshanSessions() strips all verbatim prompt/reply/error text (F1)
      const mgr = new ManagedRuntimeManager();
      (mgr as unknown as { drivers: Map<string, unknown> }).drivers.set(pi.snapshot.sessionId, pi);
      const projected = mgr.toRedactedKanshanSessions();
      const serialized = JSON.stringify(projected);
      assert.equal(projected.length, 1);
      assert.ok(!serialized.includes("SECRET_PROMPT_MARKER"), "Cloud sync leaked prompt");
      assert.ok(!serialized.includes("SECRET_REPLY_MARKER"), "Cloud sync leaked assistant reply");
      assert.ok(!serialized.includes(tmp), "Cloud sync leaked local cwd path");
      assert.equal(projected[0].currentTask, undefined);
      assert.equal(projected[0].lastErrorHint, undefined);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("captureGitDiff preserves staged changes even when reverted in working tree and clears when clean (F18/R2-4)", async () => {
    const repo = makeTempDir("kanshan-gitdiff-");
    const { execFileSync } = await import("node:child_process");
    try {
      execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
      fs.writeFileSync(path.join(repo, "a.txt"), "hello\n");
      execFileSync("git", ["add", "a.txt"], { cwd: repo, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });
      assert.equal(captureGitDiff(repo), undefined);

      // Stage a modification, then revert the working tree back to HEAD — staged diff must still appear!
      fs.writeFileSync(path.join(repo, "a.txt"), "staged_only_change\n");
      execFileSync("git", ["add", "a.txt"], { cwd: repo, stdio: "ignore" });
      fs.writeFileSync(path.join(repo, "a.txt"), "hello\n");
      fs.writeFileSync(path.join(repo, "new-untracked.txt"), "untracked\n");
      const diff = captureGitDiff(repo) || "";
      assert.match(diff, /Staged changes:/);
      assert.match(diff, /staged_only_change/);
      assert.match(diff, /Unstaged changes:/);
      assert.match(diff, /new-untracked\.txt/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("scrubs OS username from custom home paths (F1), preserves Codex session on failed interrupt close (F10), and reuses Pi adopted fork (R2-1)", async () => {
    // F1: custom home dir outside /Users or /home never leaks OS username
    assert.equal(
      sanitizePublicProjectName("/srv/accounts/alice", "alice", {
        homedir: "/srv/accounts/alice",
        username: "alice",
      }),
      "本地项目",
    );
    assert.equal(
      sanitizePublicProjectName("/opt/work/alice", "alice", {
        homedir: "/srv/other",
        username: "alice",
      }),
      "本地项目",
    );
    const scrubbed = sanitizePublicProjectName("/opt/work/alice-notes", "alice-notes", {
      homedir: "/srv/other",
      username: "alice",
    });
    assert.ok(!scrubbed.toLowerCase().includes("alice"));

    // F10: failed Codex turn/interrupt on closeSession keeps session registered & Stop control available
    const fakeHost = new CodexAppServerHost();
    let interruptShouldFail = true;
    fakeHost.request = async (method: string) => {
      if (method === "turn/interrupt" && interruptShouldFail) {
        throw new Error("Codex RPC 超时：turn/interrupt");
      }
      return {};
    };
    const codexSession = new CodexManagedSession(
      fakeHost,
      {
        provider: "codex",
        cwd: process.cwd(),
        prompt: "run long task",
        permissionMode: "ask",
      },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    (codexSession as unknown as { threadId: string }).threadId = "thr-live-1";
    codexSession.snapshot.activeTurnId = "turn-live-1";
    codexSession.snapshot.canInterrupt = true;

    const mgr = new ManagedRuntimeManager();
    (mgr as unknown as { drivers: Map<string, unknown> }).drivers.set(
      codexSession.snapshot.sessionId,
      codexSession,
    );

    const failedClose = await mgr.closeSession(codexSession.snapshot.sessionId);
    assert.equal(failedClose.ok, false);
    assert.ok(mgr.getSnapshot(codexSession.snapshot.sessionId), "Session must stay registered when interrupt fails");
    assert.equal(codexSession.snapshot.exited, false);
    assert.equal(codexSession.snapshot.canInterrupt, true);

    // Once interrupt succeeds, closeSession removes the session cleanly
    interruptShouldFail = false;
    const okClose = await mgr.closeSession(codexSession.snapshot.sessionId);
    assert.equal(okClose.ok, true);
    assert.equal(mgr.getSnapshot(codexSession.snapshot.sessionId), undefined);

    // R2-1 + F4: Repeat adoption of original external Pi session reuses existing forked managed driver ONLY when mode matches
    const originalExternalPath = "/tmp/external-pi-session-123.jsonl";
    const forkedPath = "/tmp/managed-pi-fork-456.jsonl";
    const sentPrompts: string[] = [];
    const piFork = new PiManagedSession(
      {
        provider: "pi-durable",
        cwd: process.cwd(),
        prompt: "initial adopt prompt",
        permissionMode: "host-write",
        externalId: originalExternalPath,
      },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    // Simulate get_state updating externalId to the newly forked sessionFile
    piFork.handleEvent({
      type: "response",
      command: "get_state",
      success: true,
      data: { sessionFile: forkedPath },
    });
    assert.equal(piFork.snapshot.externalId, forkedPath);
    assert.equal(piFork.snapshot.adoptedFromExternalId, originalExternalPath);

    piFork.sendMessage = async (text: string) => {
      sentPrompts.push(text);
    };
    (mgr as unknown as { drivers: Map<string, unknown> }).drivers.set(piFork.snapshot.sessionId, piFork);

    // F3: Pi no longer advertises false read-only; requesting read-only rejects as unsupported
    await assert.rejects(
      () =>
        mgr.adoptSession(
          {
            provider: "pi-durable",
            externalId: originalExternalPath,
            cwd: process.cwd(),
          },
          "should not run read-only on pi",
          "read-only",
        ),
      /暂不支持/,
    );
    assert.deepEqual(sentPrompts, []);

    // F4: Active adopted Codex session rejects mode mismatch instead of silently escalating/downgrading
    const codexAdoptStub = new CodexManagedSession(
      fakeHost,
      {
        provider: "codex",
        cwd: process.cwd(),
        prompt: "initial",
        permissionMode: "workspace-write",
        externalId: "codex-ext-mode-check",
      },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    (mgr as unknown as { drivers: Map<string, unknown> }).drivers.set(
      codexAdoptStub.snapshot.sessionId,
      codexAdoptStub,
    );
    await assert.rejects(
      () =>
        mgr.adoptSession(
          {
            provider: "codex",
            externalId: "codex-ext-mode-check",
            cwd: process.cwd(),
          },
          "should not switch to read-only on active workspace-write fork",
          "read-only",
        ),
      /无法直接改用/,
    );
    (mgr as unknown as { drivers: Map<string, unknown> }).drivers.delete(
      codexAdoptStub.snapshot.sessionId,
    );

    const reused = await mgr.adoptSession(
      {
        provider: "pi-durable",
        externalId: originalExternalPath,
        cwd: process.cwd(),
      },
      "second follow-up prompt",
      "host-write",
    );
    assert.equal(reused.sessionId, piFork.snapshot.sessionId);
    assert.deepEqual(sentPrompts, ["second follow-up prompt"]);
    assert.equal(mgr.listSnapshots().length, 1);

    // F5: adoptSession rejects missing/invalid cwd instead of silently falling back to process.cwd()
    await assert.rejects(
      () =>
        mgr.adoptSession(
          {
            provider: "pi-durable",
            externalId: "/tmp/other-external.jsonl",
            cwd: undefined,
          },
          "no cwd",
          "host-write",
        ),
      /工作目录/,
    );

    // F1: Closing a managed session retains its externalId in getManagedExternalIds() so passive adapters never re-ingest it
    const closedExternalId = piFork.snapshot.externalId!;
    const closePi = await mgr.closeSession(piFork.snapshot.sessionId);
    assert.equal(closePi.ok, true);
    assert.ok(mgr.getManagedExternalIds().has(closedExternalId));

    await mgr.shutdown();
  });

  it("enforces outbound public sync privacy (F1), Antigravity event wire protocol (F6), Codex in-flight turn & init recovery (F7/F9), probe/init handshake (F8), per-cwd liveness quota (F14), and cross-platform HTTP URL hints (F16)", async () => {
    // F1 + F3: Outbound public sync sanitizer strips bare pairing token, arbitrary POSIX/Unicode/Win paths, OS username, sessionId leaks, and localHints labels
    const pairingTok = "super_secret_bridge_token_0123456789";
    const sanitized = sanitizeSessionForPublicSync(
      {
        sessionId: `custom-alice-${pairingTok}`,
        source: "claude-code",
        sessionTitle: `Review /opt/acme/private/key.pem and /资料/计划.txt with ${pairingTok}`,
        projectName: "alice",
        currentTask: "PRIVATE USER PROMPT MUST NEVER SYNC",
        lastErrorHint: "RAW ERROR BODY",
        state: "working",
        summary: "Checking C:\\corp\\payroll\\secret.csv for alice",
        tokensUsed: 100,
        completedTasks: 0,
        rescuedErrors: 0,
        deskIndex: 0,
        startedAt: 1,
        updatedAt: 2,
        recentSteps: [
          {
            id: "s1",
            timestamp: 2,
            kind: "info",
            label: "step",
            detail: `Read /srv/internal/data.db and /机密/方案.md using ${pairingTok}`,
          },
        ],
        localHints: {
          appLabel: `Watch /opt/alice/${pairingTok}`,
          sessionUrlLabel: `/srv/alice`,
          editorLabel: "Cursor",
        },
      },
      { authToken: pairingTok, username: "alice" },
    );
    const dumped = JSON.stringify(sanitized);
    assert.ok(!dumped.includes(pairingTok), "Outbound sync leaked bare pairing token");
    assert.ok(!dumped.includes("/opt/acme/private/key.pem"), "Outbound sync leaked POSIX absolute path");
    assert.ok(!dumped.includes("/资料/计划.txt"), "Outbound sync leaked Unicode POSIX absolute path");
    assert.ok(!dumped.includes("/机密/方案.md"), "Outbound sync leaked Unicode step path");
    assert.ok(!dumped.includes("/srv/internal/data.db"), "Outbound sync leaked step absolute path");
    assert.ok(!dumped.includes("payroll"), "Outbound sync leaked Windows path");
    assert.ok(!dumped.toLowerCase().includes("alice"), "Outbound sync leaked OS username");
    assert.equal(sanitized.currentTask, undefined);
    assert.equal(sanitized.lastErrorHint, undefined);

    // F1 (Claude fork-session): Adopting an external Claude session passes --fork-session so it never dual-writes a live CLI transcript
    const claudeAdoptArgs = buildStreamJsonArgs("claude-code", "ask", "cc-ext-123");
    assert.ok(claudeAdoptArgs.includes("--resume"));
    assert.ok(claudeAdoptArgs.includes("--fork-session"));

    // Antigravity CLI stream-json framing uses `event` (not `type`), omits `-p`, and uses `--mode auto` for workspace-write (F2)
    const agyArgs = buildStreamJsonArgs("antigravity", "workspace-write", "conv-123");
    assert.ok(!agyArgs.includes("-p"));
    assert.ok(agyArgs.includes("--input-format"));
    assert.ok(agyArgs.includes("--output-format"));
    assert.ok(agyArgs.includes("--sandbox"));
    assert.equal(agyArgs[agyArgs.indexOf("--mode") + 1], "auto");
    assert.equal(agyArgs[agyArgs.indexOf("--conversation") + 1], "conv-123");
    assert.deepEqual(buildStreamJsonUserPayload("antigravity", "hello agy"), {
      event: "user",
      message: { content: "hello agy" },
    });
    const agy = new StreamJsonManagedSession(
      "antigravity",
      { provider: "antigravity", cwd: process.cwd(), prompt: "hi", permissionMode: "workspace-write" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    agy.handleEvent({
      event: "init",
      conversation_id: "agy-conv-9",
      init: { cwd: process.cwd(), model: "gemini-4-hydrogen-medium" },
    });
    assert.equal(agy.snapshot.externalId, "agy-conv-9");
    assert.equal(agy.snapshot.model, "gemini-4-hydrogen-medium");
    agy.handleEvent({
      event: "step_update",
      step_update: {
        conversation_id: "agy-conv-9",
        step_index: 1,
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: "AGY_OK",
      },
    });
    agy.handleEvent({
      event: "result",
      result: {
        conversation_id: "agy-conv-9",
        status: "SUCCESS",
        response: "AGY_OK",
        usage: { total_tokens: 4321 },
      },
    });
    assert.equal(agy.snapshot.state, "complete");
    assert.equal(agy.snapshot.completedTasks, 1);
    assert.equal(agy.snapshot.tokensUsed, 4321);
    assert.ok(agy.snapshot.messages.some((m) => m.role === "assistant" && m.text.includes("AGY_OK")));

    // F7: Codex close() while turn/start is in flight awaits turnId and interrupts it before closing
    const delayedHost = new CodexAppServerHost();
    let resolveTurnStart!: (v: unknown) => void;
    const interruptedTurnIds: string[] = [];
    delayedHost.request = (method: string, params: Record<string, unknown>) => {
      if (method === "turn/start") {
        return new Promise((resolve) => {
          resolveTurnStart = resolve;
        });
      }
      if (method === "turn/interrupt") {
        interruptedTurnIds.push(String(params.turnId || ""));
        return Promise.resolve({});
      }
      return Promise.resolve({});
    };
    const racingCodex = new CodexManagedSession(
      delayedHost,
      { provider: "codex", cwd: process.cwd(), prompt: "test", permissionMode: "ask" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    (racingCodex as unknown as { threadId: string }).threadId = "thr-race";
    const sendTask = racingCodex.sendMessage("slow start");
    // Before turn/start returns, Stop is NOT enabled yet
    assert.equal(racingCodex.snapshot.canInterrupt, false);
    const closeTask = racingCodex.close({ force: false });
    resolveTurnStart({ turn: { id: "turn-late-77" } });
    await Promise.all([sendTask, closeTask]);
    assert.deepEqual(interruptedTurnIds, ["turn-late-77"]);
    assert.equal(racingCodex.snapshot.exited, true);

    // F7 + R2-3: Codex close() propagates pending turn/start timeout, and same-chunk turn/completed prevents Stop re-enabling
    const timeoutHost = new CodexAppServerHost();
    let rejectTurnStart!: (e: Error) => void;
    timeoutHost.request = (method: string) => {
      if (method === "turn/start") {
        return new Promise((_resolve, reject) => {
          rejectTurnStart = reject;
        });
      }
      return Promise.resolve({});
    };
    const timeoutCodex = new CodexManagedSession(
      timeoutHost,
      { provider: "codex", cwd: process.cwd(), prompt: "timeout", permissionMode: "ask" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    (timeoutCodex as unknown as { threadId: string }).threadId = "thr-timeout";
    const timeoutSend = timeoutCodex.sendMessage("slow timeout").catch(() => {});
    const timeoutClose = timeoutCodex.close({ force: false });
    rejectTurnStart(new Error("Codex RPC 超时：turn/start"));
    await assert.rejects(() => timeoutClose, /turn\/start/);
    await timeoutSend;
    assert.equal(timeoutCodex.snapshot.exited, false);

    // R2-3: When turn/completed arrives before turn/start microtask resumes, canInterrupt must stay false
    const fastCompleteHost = new CodexAppServerHost();
    let resolveFastTurn!: (v: unknown) => void;
    fastCompleteHost.request = (method: string) => {
      if (method === "turn/start") {
        return new Promise((resolve) => {
          resolveFastTurn = resolve;
        });
      }
      return Promise.resolve({});
    };
    const fastCodex = new CodexManagedSession(
      fastCompleteHost,
      { provider: "codex", cwd: process.cwd(), prompt: "fast", permissionMode: "ask" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    (fastCodex as unknown as { threadId: string }).threadId = "thr-fast";
    const fastSend = fastCodex.sendMessage("instant turn");
    // Deliver turn/completed synchronously right after resolving turn/start (same stdout chunk order!)
    resolveFastTurn({ turn: { id: "turn-instant-1" } });
    (fastCodex as unknown as { handleNotification: (m: string, p: Record<string, unknown>) => void }).handleNotification(
      "turn/completed",
      { turn: { id: "turn-instant-1", status: "completed" } },
    );
    await fastSend;
    assert.equal(fastCodex.snapshot.state, "complete");
    assert.equal(fastCodex.snapshot.canInterrupt, false);
    assert.equal(fastCodex.snapshot.activeTurnId, undefined);

    // F7 + R2-2: Parallel async probe verifies real capabilities & auth state WITHOUT blocking the event loop
    let timerFiredDuringProbe = false;
    const probeTimer = setTimeout(() => {
      timerFiredDuringProbe = true;
    }, 10);
    const brokenProbe = await probeManagedProvidersAsync(true, {
      resolveBin: (bin) => `/fake/bin/${bin}`,
      runCmd: async (_bin, args) => {
        await new Promise((r) => setTimeout(r, 35));
        if (args[0] === "auth" && args[1] === "status") {
          return { ok: true, stdout: JSON.stringify({ loggedIn: false }), stderr: "" };
        }
        return { ok: false, stdout: "", stderr: "not logged in" };
      },
      probePiRpc: async () => {
        await new Promise((r) => setTimeout(r, 35));
        return { ok: false, error: "Pi RPC unavailable" };
      },
    });
    clearTimeout(probeTimer);
    assert.equal(timerFiredDuringProbe, true, "Async provider probe must not block event loop timers");
    assert.ok(brokenProbe.every((p) => p.available === false && Boolean(p.reasonUnavailable)));

    // F7: Claude binary with --help lacking --permission-prompts/--fork-session and loggedIn=false reflects real probed capabilities
    const claudeUnauthProbe = await probeManagedProvidersAsync(true, {
      resolveBin: (bin) => (bin === "claude" ? "/fake/bin/claude" : undefined),
      runCmd: async (_bin, args) => {
        if (args[0] === "--help") {
          return { ok: true, stdout: "--input-format --output-format --resume", stderr: "" };
        }
        return { ok: true, stdout: JSON.stringify({ loggedIn: false }), stderr: "" };
      },
    });
    const claudeDesc = claudeUnauthProbe.find((p) => p.id === "claude-code");
    assert.ok(claudeDesc);
    assert.equal(claudeDesc.available, false);
    assert.equal(claudeDesc.supportsApprovals, false);
    assert.equal(claudeDesc.supportsResume, false);
    assert.deepEqual(claudeDesc.supportedPermissionModes, ["host-write"]);

    // F8 + F9: Real spawned executables verify immediate-exit start rejection (Pi & Claude) and Codex initialize failure recovery
    const fakeBinDir = makeTempDir("kanshan-fake-bins-");
    const prevPath = process.env.PATH;
    const codexAttemptFile = path.join(fakeBinDir, "codex-attempts");
    try {
      // Failing pi & claude binaries that exit 1 on runtime flags (but pass --version if probed)
      const failScript = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.0.0"; exit 0; fi
echo "fatal startup failure" >&2
exit 1
`;
      fs.writeFileSync(path.join(fakeBinDir, "pi"), failScript, { mode: 0o755 });
      fs.writeFileSync(path.join(fakeBinDir, "claude"), failScript, { mode: 0o755 });
      // Flaky codex app-server: attempt 1 returns JSON-RPC error on initialize; attempt 2 succeeds
      const codexScript = `#!/usr/bin/env node
const fs = require("fs");
if (process.argv[2] === "--version") { console.log("0.1.0"); process.exit(0); }
if (process.argv[2] === "app-server" && process.argv[3] === "--help") { console.log("app-server"); process.exit(0); }
if (process.argv[2] === "login") { console.log("Logged in"); process.exit(0); }
const f = ${JSON.stringify(codexAttemptFile)};
const count = (fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) : 0) + 1;
fs.writeFileSync(f, String(count));
process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  for (const line of buf.split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      if (count === 1) {
        process.stdout.write(JSON.stringify({ id: msg.id, error: { message: "boom init" } }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
      }
    }
  }
  buf = "";
});
`;
      fs.writeFileSync(path.join(fakeBinDir, "codex"), codexScript, { mode: 0o755 });

      process.env.PATH = `${fakeBinDir}${path.delimiter}${prevPath || ""}`;
      clearProviderProbeCache();
      // Await probe completion before running brokenPi/brokenClaude so no background probe races with later codexAttemptFile assertions
      await probeManagedProvidersAsync(true);

      const brokenPi = new PiManagedSession(
        { provider: "pi-durable", cwd: fakeBinDir, prompt: "hi", permissionMode: "host-write" },
        "main",
        { onUpdate: () => {} },
        () => undefined,
      );
      await assert.rejects(() => brokenPi.start("hi"), /初始化前已退出|fatal startup failure/);

      const brokenClaude = new StreamJsonManagedSession(
        "claude-code",
        { provider: "claude-code", cwd: fakeBinDir, prompt: "hi", permissionMode: "host-write" },
        "main",
        { onUpdate: () => {} },
        () => undefined,
      );
      await assert.rejects(() => brokenClaude.start("hi"), /初始化前已退出|fatal startup failure/);

      // F8: Pi prompt preflight rejection (get_state ok, prompt returns success:false) MUST reject start() before HTTP 200
      const authFailPiScript = `#!/usr/bin/env node
if (process.argv.includes("--help")) { console.log("--mode --fork --tools"); process.exit(0); }
if (process.argv[2] === "auth") { console.log(JSON.stringify({ status: "ready" })); process.exit(0); }
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  for (const line of c.split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "get_state") {
      process.stdout.write(JSON.stringify({ type: "response", id: msg.id, command: "get_state", success: true, data: { sessionId: "s-unauth", model: { id: "m1", provider: "p1" } } }) + "\\n");
    } else if (msg.type === "prompt") {
      process.stdout.write(JSON.stringify({ type: "response", id: msg.id, command: "prompt", success: false, error: "Not authenticated: missing API key" }) + "\\n");
    }
  }
});
`;
      fs.writeFileSync(path.join(fakeBinDir, "pi"), authFailPiScript, { mode: 0o755 });
      clearProviderProbeCache();
      await probeManagedProvidersAsync(true);
      const unauthPi = new PiManagedSession(
        { provider: "pi-durable", cwd: fakeBinDir, prompt: "hello", permissionMode: "host-write" },
        "main",
        { onUpdate: () => {} },
        () => undefined,
      );
      try {
        await assert.rejects(() => unauthPi.start("hello"), /Not authenticated/);
      } finally {
        await unauthPi.close({ force: true });
      }

      // F2 + F16: Multi-byte UTF-8 JSON split mid-character across stdout buffers decodes intact, and immediate child stdin exit never causes uncaught EPIPE
      const utf8CodexScript = `#!/usr/bin/env node
if (process.argv[2] === "app-server" && process.argv[3] === "--help") { console.log("app-server"); process.exit(0); }
if (process.argv[2] === "login") { console.log("Logged in"); process.exit(0); }
process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  for (const line of buf.split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
    } else if (msg.method === "echo_utf8") {
      const payload = Buffer.from(JSON.stringify({ id: msg.id, result: { note: "中文🚀完整" } }) + "\\n", "utf8");
      const splitIdx = payload.indexOf(Buffer.from("中", "utf8")) + 1;
      process.stdout.write(payload.subarray(0, splitIdx));
      setTimeout(() => process.stdout.write(payload.subarray(splitIdx)), 15);
    } else if (msg.method === "drop_pipe") {
      process.exit(0);
    }
  }
  buf = "";
});
`;
      fs.writeFileSync(path.join(fakeBinDir, "codex"), utf8CodexScript, { mode: 0o755 });
      const utf8Host = new CodexAppServerHost();
      try {
        await utf8Host.ensureStarted();
        const utf8Res = (await utf8Host.request("echo_utf8", {})) as { note?: string };
        assert.equal(utf8Res.note, "中文🚀完整", "Split multi-byte UTF-8 JSON chunk must decode without replacement chars");
        // Verify EPIPE / abrupt child exit on write does not throw uncaught exception
        utf8Host.notify("drop_pipe");
        await new Promise((r) => setTimeout(r, 60));
        utf8Host.notify("after_exit_write");
      } finally {
        await utf8Host.shutdown();
      }

      // Restore flaky codex script for F9 test below
      clearProviderProbeCache();
      if (fs.existsSync(codexAttemptFile)) fs.unlinkSync(codexAttemptFile);
      fs.writeFileSync(path.join(fakeBinDir, "codex"), codexScript, { mode: 0o755 });

      // F9: Real CodexAppServerHost.ensureStarted() rejects on attempt 1, cleans up, and recovers on attempt 2!
      const flakyHost = new CodexAppServerHost();
      try {
        await assert.rejects(() => flakyHost.ensureStarted(), /boom init/);
        await flakyHost.ensureStarted();
        assert.equal(fs.readFileSync(codexAttemptFile, "utf8").trim(), "2");
      } finally {
        await flakyHost.shutdown();
      }
    } finally {
      process.env.PATH = prevPath;
      clearProviderProbeCache();
      fs.rmSync(fakeBinDir, { recursive: true, force: true });
    }

    // F14: Per-cwd process-count quota prevents 2 newer logs in /dir-a from crowding out 1 live process in /dir-b
    const dirA = makeTempDir("kanshan-liveness-a-");
    const dirB = makeTempDir("kanshan-liveness-b-");
    try {
      const now = Date.now();
      const snap = createProcessSnapshot(
        [
          "1001 1 ttys001 claude",
          "1002 1 ttys002 claude",
        ],
        new Map([
          [1001, dirA],
          [1002, dirB],
        ]),
      );
      const makeCliSess = (id: string, updatedAt: number): KanshanSession => ({
        sessionId: id,
        source: "claude-code",
        sessionTitle: id,
        projectName: "proj",
        state: "working",
        summary: "working",
        tokensUsed: 10,
        completedTasks: 0,
        rescuedErrors: 0,
        deskIndex: 0,
        startedAt: updatedAt - 1000,
        updatedAt,
      });
      const kept = filterLiveSessions(
        [
          makeCliSess("a-newest", now - 1000),
          makeCliSess("a-older", now - 2000),
          makeCliSess("b-live", now - 3000),
        ],
        {
          kind: "cli",
          match: { cliBins: ["claude"] },
          sessionCwds: new Map([
            ["a-newest", dirA],
            ["a-older", dirA],
            ["b-live", dirB],
          ]),
        },
        snap,
        now,
      );
      assert.deepEqual(
        kept.map((s) => s.sessionId),
        ["a-newest", "b-live"],
      );
    } finally {
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }

    // F16: http(s) URLs (e.g. Pi Workbench) are supported cross-platform whenever a browser opener exists
    const fakeBin = (bin: string) => `/usr/bin/${bin}`;
    assert.equal(isUrlSchemeSupported("http://127.0.0.1:30141", "linux", fakeBin), true);
    assert.equal(isUrlSchemeSupported("https://example.com", "win32", fakeBin), true);
    assert.equal(isUrlSchemeSupported("http://127.0.0.1:30141", "linux", () => undefined), false);
    assert.equal(isUrlSchemeSupported("codex://threads/1", "linux", fakeBin), false);
  });

  it("recovers Pi session cwd from header lines past 40 entries and hides adopt when cwd is missing (F5)", async () => {
    const fakeHome = makeTempDir("kanshan-pi-f5-home-");
    const workDir = makeTempDir("kanshan-pi-f5-work-");
    const piDir = path.join(fakeHome, ".pi", "agent", "sessions", "proj");
    fs.mkdirSync(piDir, { recursive: true });
    // Create a 55-line Pi transcript where cwd ONLY appears on line 1 (outside tail -40!)
    const lines = [JSON.stringify({ type: "session", cwd: workDir, timestamp: new Date().toISOString() })];
    for (let i = 0; i < 54; i++) {
      lines.push(
        JSON.stringify({
          type: "message",
          timestamp: new Date().toISOString(),
          message: { role: i % 2 === 0 ? "user" : "assistant", content: `PRIVATE_PI_MSG_${i}` },
        }),
      );
    }
    const longFile = path.join(piDir, "2026-12-06_long-session.jsonl");
    fs.writeFileSync(longFile, `${lines.join("\n")}\n`);

    // Create another Pi transcript with NO valid cwd (deleted dir)
    const missingCwdFile = path.join(piDir, "2026-12-06_no-cwd.jsonl");
    fs.writeFileSync(
      missingCwdFile,
      `${JSON.stringify({ type: "session", cwd: "/nonexistent/deleted-dir-xyz" })}\n`,
    );

    // Create another Pi transcript whose cwd points to a REGULAR FILE (not a directory!) (F5)
    const regularFilePath = path.join(fakeHome, "not-a-dir.txt");
    fs.writeFileSync(regularFilePath, "hello");
    const fileCwdPath = path.join(piDir, "2026-12-06_file-cwd.jsonl");
    fs.writeFileSync(
      fileCwdPath,
      `${JSON.stringify({ type: "session", cwd: regularFilePath })}\n`,
    );

    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      const sessions = await collectPiDurableSessions(Date.now(), 5, 15 * 60_000, null);
      const longSess = sessions.find((s) => s.sessionId.includes("2026-12-06_long-session"));
      assert.ok(longSess, "Expected long Pi session to be collected");
      assert.equal(getLocalTarget(longSess.sessionId)?.adoptSpec?.cwd, workDir);
      // F1: Raw Pi transcript content must NOT appear in session telemetry
      assert.ok(!JSON.stringify(longSess).includes("PRIVATE_PI_MSG_"), "Pi adapter leaked raw transcript");

      const noCwdSess = sessions.find((s) => s.sessionId.includes("2026-12-06_no-cwd"));
      assert.ok(noCwdSess);
      assert.equal(getLocalTarget(noCwdSess.sessionId)?.adoptSpec, undefined);
      assert.equal(noCwdSess.localHints?.canAdopt, false);

      const fileCwdSess = sessions.find((s) => s.sessionId.includes("2026-12-06_file-cwd"));
      assert.ok(fileCwdSess);
      assert.equal(getLocalTarget(fileCwdSess.sessionId)?.adoptSpec, undefined);
      assert.equal(fileCwdSess.localHints?.canAdopt, false);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      fs.rmSync(fakeHome, { recursive: true, force: true });
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("scans enough Codex rows before per-directory liveness quotas so 8 newer rows in dirA cannot hide dirB (F14)", () => {
    const codexHome = makeTempDir("kanshan-codex-f14-");
    const dirA = makeTempDir("kanshan-codex-dirA-");
    const dirB = makeTempDir("kanshan-codex-dirB-");
    const prev = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    try {
      const now = Date.now();
      const db = new DatabaseSync(path.join(codexHome, "state_5.sqlite"));
      db.exec(`
        CREATE TABLE threads (
          id TEXT, title TEXT, cwd TEXT, tokens_used INTEGER,
          updated_at_ms INTEGER, created_at_ms INTEGER, model TEXT,
          archived INTEGER, updated_at INTEGER, source TEXT
        );
      `);
      for (let i = 0; i < 8; i++) {
        db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
          `cli-a-${i}`,
          `secret prompt a-${i}`,
          dirA,
          100,
          now - (i + 1) * 1000,
          now - 60_000,
          "gpt-5-codex",
          0,
          Math.floor(now / 1000),
          "cli",
        );
      }
      db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "cli-b-live",
        "secret prompt b",
        dirB,
        100,
        now - 20_000,
        now - 60_000,
        "gpt-5-codex",
        0,
        Math.floor(now / 1000),
        "cli",
      );
      db.close();

      const snap = createProcessSnapshot(
        ["2001 1 ttys001 codex", "2002 1 ttys002 codex"],
        new Map([
          [2001, dirA],
          [2002, dirB],
        ]),
      );
      // Restore valid pi & claude failScript check also supporting --help for start() direct test
      const sessions = collectCodexSessions(now, 2, snap);
      assert.deepEqual(
        sessions.map((s) => s.sessionId),
        ["codex:cli-a-0", "codex:cli-b-live"],
      );
      assert.ok(!JSON.stringify(sessions).includes("secret prompt"));
    } finally {
      if (prev === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prev;
      fs.rmSync(codexHome, { recursive: true, force: true });
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("closes terminal approval clearing (F6), in-place adopted ID release on close (F8), resumed-session CLI priority (F10), safe UTF-8/aborted body read (F11/F16), and bounded large-log reading (F12)", async () => {
    // F6: Codex serverRequest/resolved and turn/completed clear pending approvals; Pi agent_end clears pending approvals
    const host = new CodexAppServerHost();
    const codexSess = new CodexManagedSession(
      host,
      { provider: "codex", cwd: process.cwd(), prompt: "test", permissionMode: "ask" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    const codexAny = codexSess as unknown as {
      handleServerRequest: (id: number, m: string, p: Record<string, unknown>) => void;
      handleNotification: (m: string, p: Record<string, unknown>) => void;
    };
    codexAny.handleServerRequest(101, "item/commandExecution/requestApproval", { command: "echo hi" });
    assert.equal(codexSess.snapshot.pendingApprovals.length, 1);
    codexAny.handleNotification("serverRequest/resolved", { requestId: 101 });
    assert.equal(codexSess.snapshot.pendingApprovals.length, 0);

    codexAny.handleServerRequest(102, "item/commandExecution/requestApproval", { command: "echo hi2" });
    assert.equal(codexSess.snapshot.pendingApprovals.length, 1);
    codexAny.handleNotification("turn/completed", { turn: { id: "t-done", status: "interrupted" } });
    assert.equal(codexSess.snapshot.pendingApprovals.length, 0);
    assert.equal(codexSess.snapshot.state, "idle");

    const piSess = new PiManagedSession(
      { provider: "pi-durable", cwd: process.cwd(), prompt: "test", permissionMode: "read-only" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    piSess.handleEvent({ type: "extension_ui_request", id: "ui-9", method: "confirm", title: "Proceed?" });
    assert.equal(piSess.snapshot.pendingApprovals.length, 1);
    piSess.handleEvent({ type: "agent_end" });
    assert.equal(piSess.snapshot.pendingApprovals.length, 0);
    assert.equal(piSess.snapshot.state, "complete");

    // F8: Closing an in-place adopted Codex session releases its external ID for re-adoption, while bridge-created IDs stay retired
    const mgr = new ManagedRuntimeManager();
    const fakeHost2 = new CodexAppServerHost();
    fakeHost2.request = async () => ({});
    const adoptedCodex = new CodexManagedSession(
      fakeHost2,
      { provider: "codex", cwd: process.cwd(), prompt: "adopt", permissionMode: "ask", externalId: "ext-thread-keep" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    (adoptedCodex as unknown as { threadId: string }).threadId = "ext-thread-keep";
    const freshCodex = new CodexManagedSession(
      fakeHost2,
      { provider: "codex", cwd: process.cwd(), prompt: "fresh", permissionMode: "ask" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    freshCodex.snapshot.externalId = "bridge-owned-thread-retire";
    (freshCodex as unknown as { threadId: string }).threadId = "bridge-owned-thread-retire";

    (mgr as unknown as { drivers: Map<string, unknown> }).drivers.set(adoptedCodex.snapshot.sessionId, adoptedCodex);
    (mgr as unknown as { drivers: Map<string, unknown> }).drivers.set(freshCodex.snapshot.sessionId, freshCodex);
    assert.ok(mgr.getManagedExternalIds().has("ext-thread-keep"));
    assert.ok(mgr.getManagedExternalIds().has("bridge-owned-thread-retire"));
    await mgr.closeSession(adoptedCodex.snapshot.sessionId);
    await mgr.closeSession(freshCodex.snapshot.sessionId);
    assert.equal(mgr.getManagedExternalIds().has("ext-thread-keep"), false, "In-place adopted externalId must be released on close");
    assert.equal(mgr.getManagedExternalIds().has("bridge-owned-thread-retire"), true, "Bridge-created externalId must stay retired after close");

    // F10: Resumed CLI session explicitly named in live process args wins over a newer exited log in the same directory
    const dir = makeTempDir("kanshan-f10-dir-");
    try {
      const now = Date.now();
      const snap = createProcessSnapshot(
        ["3001 1 ttys001 codex resume older-live-thread"],
        new Map([[3001, dir]]),
      );
      const mk = (id: string, updatedAt: number): KanshanSession => ({
        sessionId: id,
        source: "codex",
        sessionTitle: id,
        projectName: "proj",
        state: "working",
        summary: "working",
        tokensUsed: 1,
        completedTasks: 0,
        rescuedErrors: 0,
        deskIndex: 0,
        startedAt: updatedAt - 1000,
        updatedAt,
      });
      const kept = filterLiveSessions(
        [mk("codex:newer-exited", now - 1000), mk("codex:older-live", now - 20_000)],
        {
          kind: "cli",
          match: { cliBins: ["codex"] },
          sessionCwds: new Map([
            ["codex:newer-exited", dir],
            ["codex:older-live", dir],
          ]),
          sessionExternalIds: new Map([
            ["codex:newer-exited", "newer-exited-thread"],
            ["codex:older-live", "older-live-thread"],
          ]),
        },
        snap,
        now,
      );
      assert.deepEqual(kept.map((s) => s.sessionId), ["codex:older-live"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    // F11 + F16: readJsonBody survives aborted request stream AND decodes split multi-byte UTF-8 without corruption
    const utf8Buf = Buffer.from(JSON.stringify({ prompt: "你好世界🚀测试" }), "utf8");
    const splitAt = utf8Buf.indexOf(Buffer.from("好", "utf8")) + 1;
    const splitReq = Readable.from([utf8Buf.subarray(0, splitAt), utf8Buf.subarray(splitAt)]);
    const decoded = await readJsonBody<{ prompt: string }>(splitReq as unknown as import("node:http").IncomingMessage);
    assert.equal(decoded?.prompt, "你好世界🚀测试");

    const abortedReq = new Readable({
      read() {
        this.destroy(new Error("aborted"));
      },
    });
    const abortedRes = await readJsonBody(abortedReq as unknown as import("node:http").IncomingMessage);
    assert.equal(abortedRes, null);

    // F12: readBoundedHeadAndTailLines extracts header and tail of a >1MB log without loading the middle
    const bigDir = makeTempDir("kanshan-f12-big-");
    try {
      const bigPath = path.join(bigDir, "huge.jsonl");
      const filler = `${JSON.stringify({ msg: "x".repeat(2000) })}\n`;
      fs.writeFileSync(
        bigPath,
        `${JSON.stringify({ type: "session", cwd: bigDir })}\n${filler.repeat(600)}${JSON.stringify({ type: "tail", marker: "END_LINE" })}\n`,
      );
      const { headLines, tailLines } = readBoundedHeadAndTailLines(bigPath, {
        maxHeadLines: 3,
        maxTailLines: 5,
      });
      assert.ok(headLines[0].includes(bigDir));
      assert.ok(tailLines[tailLines.length - 1].includes("END_LINE"));
    } finally {
      fs.rmSync(bigDir, { recursive: true, force: true });
    }

    // F3: Generic directory watcher hashes filenames instead of embedding raw filename prefixes into sessionId
    const watchDir = makeTempDir("kanshan-f3-watch-");
    try {
      fs.writeFileSync(path.join(watchDir, "alice_private_work_999.jsonl"), "{\"msg\":\"hi\"}\n");
      const watched = collectGenericDirectorySessions(
        Date.now(),
        [{ name: "Custom Watch", dir: watchDir }],
        false,
      );
      assert.equal(watched.length, 1);
      assert.ok(!watched[0].sessionId.includes("alice"), "generic-dir sessionId leaked raw filename");
      assert.ok(!watched[0].sessionId.includes("private"), "generic-dir sessionId leaked raw filename");
    } finally {
      fs.rmSync(watchDir, { recursive: true, force: true });
    }

    // F4: mergeManagedSnapshot blocks reinsertion of removed sessions, rejects inserts when allowInsert=false, and keeps newer SSE state
    const makeSnap = (sessionId: string, updatedAt: number, msgCount: number) => ({
      sessionId,
      provider: "codex" as const,
      title: "t",
      cwd: "/tmp",
      projectName: "proj",
      state: "working" as const,
      permissionMode: "ask" as const,
      tokensUsed: 1,
      completedTasks: 0,
      startedAt: 100,
      updatedAt,
      messages: Array.from({ length: msgCount }, (_, i) => ({
        id: `m-${i}`,
        role: "assistant" as const,
        text: `msg-${i}`,
        timestamp: updatedAt,
      })),
      pendingApprovals: [],
      canInterrupt: true,
      exited: false,
    });
    const removedIds = new Set(["s-closed"]);
    assert.deepEqual(mergeManagedSnapshot({}, makeSnap("s-closed", 500, 1), removedIds), {});
    assert.deepEqual(
      mergeManagedSnapshot({}, makeSnap("s-missing", 500, 1), new Set(), { allowInsert: false }),
      {},
    );
    const newerMap = { "s-live": makeSnap("s-live", 1000, 3) };
    assert.equal(mergeManagedSnapshot(newerMap, makeSnap("s-live", 900, 1), new Set()), newerMap);
    assert.equal(mergeManagedSnapshot(newerMap, makeSnap("s-live", 1000, 2), new Set()), newerMap);
    const updatedMap = mergeManagedSnapshot(newerMap, makeSnap("s-live", 1100, 4), new Set());
    assert.equal(updatedMap["s-live"].updatedAt, 1100);

    // F5: reconcileNewTaskSelection never silently swaps an already-selected provider on background refresh or escalates permissions
    const bothProviders = [
      {
        id: "codex" as const,
        label: "Codex",
        shortLabel: "Codex",
        binary: "codex",
        available: false,
        supportsApprovals: true,
        supportedPermissionModes: ["ask", "workspace-write", "read-only"] as ("ask" | "workspace-write" | "read-only")[],
        supportsResume: true,
        supportsDiff: true,
        reasonUnavailable: "Not logged in",
      },
      {
        id: "pi-durable" as const,
        label: "Pi",
        shortLabel: "Pi",
        binary: "pi",
        available: true,
        supportsApprovals: false,
        supportedPermissionModes: ["read-only", "host-write"] as ("read-only" | "host-write")[],
        supportsResume: true,
        supportsDiff: true,
      },
    ];
    const keptSelection = reconcileNewTaskSelection("codex", "ask", bothProviders);
    assert.equal(keptSelection.provider, "codex", "Must NOT silently swap selected provider to pi-durable");
    assert.equal(keptSelection.selectedAvailable, false);
    const initialAutoPick = reconcileNewTaskSelection(null, "read-only", bothProviders);
    assert.equal(initialAutoPick.provider, "pi-durable", "Auto-picks available provider when nothing selected yet");
    const downgradedPi = reconcileNewTaskSelection("pi-durable", "read-only", [
      {
        id: "pi-durable" as const,
        label: "Pi",
        shortLabel: "Pi",
        binary: "pi",
        available: true,
        supportsApprovals: false,
        supportedPermissionModes: ["host-write"],
        supportsResume: true,
        supportsDiff: true,
      },
    ]);
    assert.equal(
      downgradedPi.permissionMode,
      "read-only",
      "Capability refresh must NEVER silently widen read-only to host-write (F5)",
    );
    assert.equal(downgradedPi.selectedModeSupported, false);

    // R2-3: Clicking an already-selected provider chip keeps explicit read-only mode instead of resetting to first mode
    const agyProvider = {
      id: "antigravity" as const,
      label: "Antigravity CLI",
      shortLabel: "AGY",
      binary: "agy",
      available: true,
      supportsApprovals: false,
      supportedPermissionModes: ["workspace-write", "read-only"] as ("workspace-write" | "read-only")[],
      supportsResume: true,
      supportsDiff: true,
    };
    const sameClick = selectProviderInForm("antigravity", "read-only", agyProvider);
    assert.equal(sameClick.permissionMode, "read-only");

    // F4 same-ms regression: SSE needs_action with 1 approval at t=1000 must NOT be overwritten by delayed HTTP thinking/0-approvals at t=1000
    const sseApprovalSnap = {
      ...makeSnap("s-ap", 1000, 2),
      state: "needs_action" as const,
      pendingApprovals: [
        {
          id: "ap-1",
          sessionId: "s-ap",
          provider: "codex" as const,
          kind: "command" as const,
          title: "Run cmd",
          detail: "echo 1",
          createdAt: 1000,
          options: [{ id: "accept", label: "Allow", style: "primary" as const }],
        },
      ],
    };
    const staleHttpSnap = { ...makeSnap("s-ap", 1000, 1), state: "thinking" as const, pendingApprovals: [] };
    const keptApprovalMap = mergeManagedSnapshot({ "s-ap": sseApprovalSnap }, staleHttpSnap, new Set());
    assert.equal(keptApprovalMap["s-ap"].state, "needs_action");
    assert.equal(keptApprovalMap["s-ap"].pendingApprovals.length, 1);

    // F3 single-component path + R2-2 opaque watcher sessionId join
    const singlePathSanitized = sanitizeSessionForPublicSync(
      {
        sessionId: "custom-0123456789abcdef",
        source: "mcp-custom",
        sessionTitle: "/workspace run",
        projectName: "demo",
        state: "working",
        summary: "watching /workspace",
        tokensUsed: 10,
        completedTasks: 0,
        rescuedErrors: 0,
        deskIndex: 0,
        startedAt: 1,
        updatedAt: 2,
        localHints: { appLabel: "/workspace" },
      },
      { username: "fixtureuser" },
    );
    assert.ok(!JSON.stringify(singlePathSanitized).includes("/workspace"), "Single-component absolute path leaked (F3)");
    assert.equal(singlePathSanitized.sessionId, "custom-0123456789abcdef");

    const r2WatchDir = makeTempDir("kanshan-r2-watch-");
    try {
      fs.writeFileSync(path.join(r2WatchDir, "run.jsonl"), "{\"ok\":true}\n");
      clearLocalTargets();
      const watchedWithUser = collectGenericDirectorySessions(
        Date.now(),
        [{ name: "FixtureUser Logs", dir: r2WatchDir }],
        false,
      );
      assert.equal(watchedWithUser.length, 1);
      const syncedWithUser = sanitizeSessionForPublicSync(watchedWithUser[0], { username: "fixtureuser" });
      assert.equal(
        syncedWithUser.sessionId,
        watchedWithUser[0].sessionId,
        "Room sessionId must match loopback target registry 1:1 (R2-2)",
      );
      assert.ok(getLocalTarget(syncedWithUser.sessionId), "Loopback target must remain joinable after sync sanitization (R2-2)");
      assert.ok(!syncedWithUser.sessionId.toLowerCase().includes("fixtureuser"));
    } finally {
      fs.rmSync(r2WatchDir, { recursive: true, force: true });
    }

    // F7: Claude without --permission-prompts omits that flag in buildStreamJsonArgs; Codex RPC failure marks Codex unavailable
    const claudeNoPromptsArgs = buildStreamJsonArgs("claude-code", "host-write", undefined, {
      supportsPermissionPrompts: false,
    });
    assert.ok(!claudeNoPromptsArgs.includes("--permission-prompts"));
    const codexFailedInit = await probeManagedProvidersAsync(true, {
      resolveBin: (bin) => (bin === "codex" ? "/fake/codex" : undefined),
      runCmd: async () => ({ ok: true, stdout: "Logged in", stderr: "" }),
      probeCodexRpc: async () => ({ ok: false, error: "Codex app-server 初始化握手失败，请检查本机配置" }),
    });
    const cxDesc = codexFailedInit.find((p) => p.id === "codex");
    assert.equal(cxDesc?.available, false);
    assert.equal(cxDesc?.supportsApprovals, false);
    assert.equal(cxDesc?.supportsResume, false);

    // F10: `codex resume --model gpt-5 LIVE_UUID` with flags before session ID extracts LIVE_UUID
    const f10OptSnap = createProcessSnapshot(
      ["4001 1 ttys001 codex resume --model gpt-5 --full-auto LIVE_UUID_OPT"],
      new Map([[4001, process.cwd()]]),
    );
    const f10Tokens = f10OptSnap.getExplicitResumedSessionTokens({ cliBins: ["codex"] });
    assert.ok(f10Tokens.has("LIVE_UUID_OPT"), `Expected LIVE_UUID_OPT in ${Array.from(f10Tokens).join(",")}`);

    // F15: pickLatestRescueNote prefers newer local rescue note over older delayed room poll
    const olderRoomNote = { query: "q1", answer: "OLD_ANSWER", references: [], createdAt: 100 };
    const newerLocalNote = { query: "q2", answer: "NEW_ANSWER", references: [], createdAt: 200 };
    assert.equal(pickLatestRescueNote(olderRoomNote, newerLocalNote)?.answer, "NEW_ANSWER");

    // R2-4: Claude transcript with >40KB cwd-bearing JSONL records still recovers cwd and adopt target
    const r2ClaudeHome = makeTempDir("kanshan-r2-cc-home-");
    const r2ClaudeWork = makeTempDir("kanshan-r2-cc-work-");
    const prevClaudeHome = process.env.HOME;
    process.env.HOME = r2ClaudeHome;
    try {
      const ccProjDir = path.join(r2ClaudeHome, ".claude", "projects", "proj");
      fs.mkdirSync(ccProjDir, { recursive: true });
      const bigRecord1 = JSON.stringify({
        sessionId: "cc-big-r24",
        cwd: r2ClaudeWork,
        type: "user",
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "A".repeat(45 * 1024) },
      });
      const bigFiller = JSON.stringify({
        sessionId: "cc-big-r24",
        type: "assistant",
        timestamp: new Date().toISOString(),
        message: { role: "assistant", content: "M".repeat(180 * 1024) },
      });
      const bigRecord2 = JSON.stringify({
        sessionId: "cc-big-r24",
        cwd: r2ClaudeWork,
        type: "assistant",
        timestamp: new Date().toISOString(),
        message: { role: "assistant", content: "B".repeat(45 * 1024) },
      });
      fs.writeFileSync(path.join(ccProjDir, "cc-big-r24.jsonl"), `${bigRecord1}\n${bigFiller}\n${bigRecord2}\n`);
      const ccSessions = collectClaudeCodeSessions(Date.now(), 5, null);
      const foundBig = ccSessions.find((s) => s.sessionId === "cc:cc-big-r24");
      assert.ok(foundBig, "Expected oversized >40KB Claude transcript to be collected (R2-4)");
      assert.equal(getLocalTarget(foundBig.sessionId)?.adoptSpec?.cwd, r2ClaudeWork);
      assert.ok((foundBig.recentSteps?.length ?? 0) >= 1);
      // Also verify extractJsonStringField fallback for >512KB single-line records
      assert.equal(
        extractJsonStringField(`{"sessionId":"s1","cwd":${JSON.stringify(r2ClaudeWork)},"blob":"truncated`, "cwd"),
        r2ClaudeWork,
      );
    } finally {
      if (prevClaudeHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevClaudeHome;
      fs.rmSync(r2ClaudeHome, { recursive: true, force: true });
      fs.rmSync(r2ClaudeWork, { recursive: true, force: true });
    }

    // F6 + R2-1 + R2-5: Clean exit while awaiting approval clears needs_action; Pi stderr path never enters reasonUnavailable; Codex stdin error terminates child
    const r2BinDir = makeTempDir("kanshan-r2-bins-");
    const prevR2Path = process.env.PATH;
    try {
      // R2-1: Pi probe stderr containing local path must NOT appear in probePiRpcStateAsync error
      const leakyPiBin = path.join(r2BinDir, "pi-leaky");
      fs.writeFileSync(
        leakyPiBin,
        `#!/bin/sh\necho "fatal config /Users/secretuser/private.json" >&2\nexit 1\n`,
        { mode: 0o755 },
      );
      const leakyRes = await probePiRpcStateAsync(leakyPiBin, 2000);
      assert.equal(leakyRes.ok, false);
      assert.ok(!String(leakyRes.error || "").includes("secretuser"), "Pi probe error leaked raw stderr/path (R2-1)");
      assert.ok(!String(leakyRes.error || "").includes("private.json"), "Pi probe error leaked raw stderr/path (R2-1)");

      // F6: Claude fixture emits control_request approval and then exits cleanly (code 0) -> must transition out of needs_action
      const cleanExitClaude = `#!/usr/bin/env node
process.stdin.setEncoding("utf8");
let sent = false;
process.stdin.on("data", (chunk) => {
  for (const line of chunk.split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
      process.stdout.write(JSON.stringify({ type: "control_response", response: { request_id: msg.request_id, subtype: "success" } }) + "\\n");
    } else if (msg.type === "user" && !sent) {
      sent = true;
      process.stdout.write(JSON.stringify({ type: "control_request", request_id: "req-clean-exit", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo hi" } } }) + "\\n");
      setTimeout(() => process.exit(0), 60);
    }
  }
});
`;
      fs.writeFileSync(path.join(r2BinDir, "claude"), cleanExitClaude, { mode: 0o755 });
      // R2-5: Codex fixture initializes and stays alive after stdin error; failHost must terminate it cleanly
      const lingerCodex = `#!/usr/bin/env node
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  for (const line of chunk.split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
    }
  }
});
setInterval(() => {}, 10000);
`;
      fs.writeFileSync(path.join(r2BinDir, "codex"), lingerCodex, { mode: 0o755 });
      process.env.PATH = `${r2BinDir}${path.delimiter}${prevR2Path || ""}`;
      clearProviderProbeCache();

      const claudeCleanSess = new StreamJsonManagedSession(
        "claude-code",
        { provider: "claude-code", cwd: r2BinDir, prompt: "run", permissionMode: "ask" },
        "main",
        { onUpdate: () => {} },
        () => undefined,
      );
      await claudeCleanSess.start("run");
      for (let i = 0; i < 40 && !claudeCleanSess.snapshot.exited; i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(claudeCleanSess.snapshot.exited, true);
      assert.equal(claudeCleanSess.snapshot.pendingApprovals.length, 0);
      assert.notEqual(
        claudeCleanSess.snapshot.state,
        "needs_action",
        "Exited Claude session must never remain in needs_action (F6)",
      );

      // R2-5: Verify stdin error triggers termination of lingering Codex app-server child
      const lingerHost = new CodexAppServerHost();
      await lingerHost.ensureStarted();
      const childProc = (lingerHost as unknown as { proc: import("node:child_process").ChildProcess | null }).proc;
      assert.ok(childProc && childProc.pid, "Expected active Codex child");
      childProc.stdin?.emit("error", new Error("EPIPE"));
      for (let i = 0; i < 40 && childProc.exitCode === null && !childProc.signalCode; i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(
        childProc.exitCode !== null || childProc.signalCode !== null,
        "Codex child stayed alive after stdin error instead of being terminated (R2-5)",
      );
      lingerHost.shutdown();

      // F7: Real probeCodexAppServerAsync succeeds on valid initialize fixture
      const codexProbeOk = await probeCodexAppServerAsync(path.join(r2BinDir, "codex"), 2000);
      assert.equal(codexProbeOk.ok, true);
    } finally {
      process.env.PATH = prevR2Path;
      clearProviderProbeCache();
      fs.rmSync(r2BinDir, { recursive: true, force: true });
    }
  });

  it("closes bracketed path redaction (F1), default OS-user sessionId scrubbing (F2), port-only fragment protection (F3), per-session adopt mode (F4), Codex thread/fork & elicitation & stderr drain (F5/F10/F12), cross-dir stale Codex resume priority (F6), top-level-only JSON field scan (F7), Antigravity --mode gating (F8), and confirmed-exit close with SIGKILL escalation (F9)", async () => {
    // F1 + R2-9: Full-width brackets `［` and mid-path bracketed directories `/opt/[proj]/secret/file.ts` are fully scrubbed
    const bracketSanitized = sanitizeSessionForPublicSync({
      sessionId: "custom-0123456789abcdef",
      source: "mcp-custom",
      sessionTitle: "Logs [/srv/private/a] ［/srv/fullwidth/b］",
      projectName: "demo",
      state: "working",
      summary: "Reading /opt/[proj]/secret/file.ts and Logs ［/srv/fullwidth/b］",
      tokensUsed: 10,
      completedTasks: 0,
      rescuedErrors: 0,
      deskIndex: 0,
      startedAt: 1,
      updatedAt: 2,
      localHints: { appLabel: "Logs ［/srv/fullwidth/b］" },
    });
    const bracketJson = JSON.stringify(bracketSanitized);
    assert.ok(!bracketJson.includes("/srv/private/a"), "ASCII-bracketed POSIX path leaked (F1)");
    assert.ok(!bracketJson.includes("/srv/fullwidth/b"), "Full-width-bracketed POSIX path leaked (F1)");
    assert.ok(!bracketJson.includes("secret/file.ts"), "Mid-path bracketed directory suffix leaked (R2-9)");

    // R2-1: Known provider namespace prefix equal to OS username (`pi`) must NOT rewrite safe opaque sessionId
    const piUserSanitized = sanitizeSessionForPublicSync(
      {
        sessionId: "pi:1234567890abcdef",
        source: "pi-durable",
        sessionTitle: "demo",
        projectName: "demo",
        state: "working",
        summary: "ok",
        tokensUsed: 10,
        completedTasks: 0,
        rescuedErrors: 0,
        deskIndex: 0,
        startedAt: 1,
        updatedAt: 2,
      },
      { username: "pi" },
    );
    assert.equal(
      piUserSanitized.sessionId,
      "pi:1234567890abcdef",
      "Provider namespace prefix `pi:` must remain intact even when OS username is `pi` (R2-1)",
    );

    // F2: Default OS-username check scrubs current username from sessionId even when caller only passes authToken
    const realOsUser = os.userInfo().username;
    if (realOsUser && realOsUser.length >= 2) {
      const ksLeaked = sanitizeSessionForPublicSync(
        {
          sessionId: `kstation:${realOsUser}-notes`,
          source: "kstation",
          sessionTitle: "K-Station",
          projectName: "demo",
          state: "working",
          summary: "ok",
          tokensUsed: 10,
          completedTasks: 0,
          rescuedErrors: 0,
          deskIndex: 0,
          startedAt: 1,
          updatedAt: 2,
        },
        { authToken: "tok_0123456789abcdef" },
      );
      assert.ok(
        !ksLeaked.sessionId.toLowerCase().includes(realOsUser.toLowerCase()),
        `sessionId leaked current OS username without explicit username option (F2): ${ksLeaked.sessionId}`,
      );
    }

    // F3: Port-only fragment MUST NOT redirect an existing stored pairing token to a different port
    const portOnly = resolvePairConfigFromInputs("#bridgePort=49999", "stored_valid_token_0123456789", "47891");
    assert.equal(portOnly.token, "stored_valid_token_0123456789");
    assert.equal(portOnly.port, 47891, "Port-only fragment must not redirect existing credential to a new port (F3)");
    assert.equal(portOnly.shouldPersistPort, false);
    assert.equal(portOnly.changedHash, true);
    const tokenAndPort = resolvePairConfigFromInputs(
      "#bridgeToken=fresh_valid_token_0123456789&bridgePort=49999",
      "stored_valid_token_0123456789",
      "47891",
    );
    assert.equal(tokenAndPort.token, "fresh_valid_token_0123456789");
    assert.equal(tokenAndPort.port, 49999);
    assert.equal(tokenAndPort.shouldPersistPort, true);

    // F4: Per-session adopt permission mode preserves explicit read-only and blocks unsupported modes without widening
    assert.deepEqual(resolveAdoptPermissionMode("read-only", ["ask", "workspace-write", "read-only"]), {
      mode: "read-only",
      supported: true,
    });
    assert.deepEqual(resolveAdoptPermissionMode("read-only", ["host-write"]), {
      mode: "read-only",
      supported: false,
    });
    assert.deepEqual(resolveAdoptPermissionMode(undefined, ["ask", "read-only"]), {
      mode: "ask",
      supported: true,
    });

    // F5 + F12: Codex adoption calls `thread/fork` (never in-place `thread/resume`), and MCP elicitation replies `{ action, content }`
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const rpcReplies: Array<{ id: string | number; result: Record<string, unknown> }> = [];
    const mockHost = new CodexAppServerHost();
    mockHost.ensureStarted = async () => {};
    mockHost.request = async (method, params) => {
      rpcCalls.push({ method, params });
      if (method === "thread/fork") {
        return { thread: { id: "forked-codex-thread-99", model: "gpt-5-codex" } };
      }
      if (method === "turn/start") {
        return { turn: { id: "turn-1" } };
      }
      return {};
    };
    mockHost.reply = (id, result) => {
      rpcReplies.push({ id, result });
      return true;
    };
    const adoptedCx = new CodexManagedSession(
      mockHost,
      {
        provider: "codex",
        cwd: process.cwd(),
        prompt: "continue safely",
        permissionMode: "read-only",
        externalId: "orig-live-external-thread",
      },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    await adoptedCx.start("continue safely");
    assert.equal(rpcCalls[0]?.method, "thread/fork", "Codex adoption must use thread/fork instead of in-place thread/resume (F5)");
    assert.equal(adoptedCx.snapshot.externalId, "forked-codex-thread-99");
    assert.equal(adoptedCx.snapshot.adoptedFromExternalId, "orig-live-external-thread");

    const cxInternal = adoptedCx as unknown as {
      handleServerRequest: (id: number, m: string, p: Record<string, unknown>) => void;
    };
    cxInternal.handleServerRequest(555, "mcpServer/elicitation/request", {
      serverName: "github-mcp",
      threadId: "forked-codex-thread-99",
      mode: "form",
      message: "Select deployment environment",
      requestedSchema: {
        type: "object",
        required: ["env"],
        properties: {
          env: { type: "string", description: "Target environment", enum: ["staging", "prod"] },
        },
      },
    });
    assert.equal(adoptedCx.snapshot.pendingApprovals.length, 1);
    const elicitAp = adoptedCx.snapshot.pendingApprovals[0];
    assert.equal(elicitAp.kind, "input");
    assert.ok(elicitAp.detail.includes("staging") && elicitAp.detail.includes("prod"), "Detail must show allowed enum values (F12)");
    // Submitting unchanged template (missing required enum) or invalid enum value MUST fail validation without deleting card (F12)
    const emptySubmit = await adoptedCx.respondApproval(elicitAp.id, "accept", elicitAp.defaultValue ?? "{}");
    assert.equal(emptySubmit.ok, false);
    assert.equal(adoptedCx.snapshot.pendingApprovals.length, 1);
    const badEnum = await adoptedCx.respondApproval(elicitAp.id, "accept", JSON.stringify({ env: "invalid" }));
    assert.equal(badEnum.ok, false);
    assert.equal(adoptedCx.snapshot.pendingApprovals.length, 1);
    const okForm = await adoptedCx.respondApproval(elicitAp.id, "accept", JSON.stringify({ env: "staging" }));
    assert.equal(okForm.ok, true);
    assert.deepEqual(rpcReplies.find((r) => r.id === 555)?.result, {
      action: "accept",
      content: { env: "staging" },
    });

    // F6: Cross-directory stale `codex resume B` launched from dirA beats a newer historical thread in dirA
    const f6Home = makeTempDir("kanshan-f6-codex-");
    const f6DirA = makeTempDir("kanshan-f6-dirA-");
    const f6DirB = makeTempDir("kanshan-f6-dirB-");
    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = f6Home;
    try {
      const now = Date.now();
      const db = new DatabaseSync(path.join(f6Home, "state_5.sqlite"));
      db.exec(`
        CREATE TABLE threads (
          id TEXT, title TEXT, cwd TEXT, tokens_used INTEGER,
          updated_at_ms INTEGER, created_at_ms INTEGER, model TEXT,
          archived INTEGER, updated_at INTEGER, source TEXT
        );
      `);
      // Newer historical thread in dirA (2 minutes ago)
      db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "hist-thread-a",
        "historical",
        f6DirA,
        50,
        now - 120_000,
        now - 240_000,
        "gpt-5-codex",
        0,
        Math.floor(now / 1000),
        "cli",
      );
      // Older Desktop-origin thread B originally from dirB (2 hours ago) resumed by CLI while Desktop app is closed (F6)
      db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "resumed-thread-b",
        "resumed",
        f6DirB,
        200,
        now - 2 * 3600_000,
        now - 3 * 3600_000,
        "gpt-5-codex",
        0,
        Math.floor((now - 2 * 3600_000) / 1000),
        "vscode",
      );
      db.close();

      // Also verify R2-4: prompt text containing `please resume hist-thread-a` does NOT create a second binding
      const snapCrossDir = createProcessSnapshot(
        ['5001 1 ttys001 codex resume --model gpt-5 resumed-thread-b "please resume hist-thread-a"'],
        new Map([[5001, f6DirA]]),
      );
      const collected = collectCodexSessions(now, 2, snapCrossDir);
      assert.deepEqual(
        collected.map((s) => s.sessionId),
        ["codex:resumed-thread-b"],
        "Desktop-origin thread B explicitly resumed by CLI must win over newer historical thread in dirA and ignore prompt text (F6/R2-4)",
      );

      // R2-3: `claude --resume <source> --fork-session` must NOT emit `<source>` as an active resumed binding
      const forkSnap = createProcessSnapshot(
        ["6001 1 ttys002 claude --resume stale-source-id --fork-session"],
        new Map([[6001, f6DirA]]),
      );
      assert.equal(
        forkSnap.getExplicitResumedSessionTokens({ cliBins: ["claude"] }).size,
        0,
        "--fork-session must not bind stale source ID as active session (R2-3)",
      );
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      fs.rmSync(f6Home, { recursive: true, force: true });
      fs.rmSync(f6DirA, { recursive: true, force: true });
      fs.rmSync(f6DirB, { recursive: true, force: true });
    }

    // F7 + R2-2: extractJsonStringField ignores nested keys AND scans past preceding small JSONL records
    const nestedSlice = `{"type":"file-history-snapshot","snapshot":{"cwd":"/ignore-me"}}\n{"type":"user","message":{"cwd":"/wrong/nested/dir","sessionId":"nested-wrong"},"cwd":"/real/top/dir","sessionId":"real-top-sid","blob":"truncated`;
    assert.equal(extractJsonStringField(nestedSlice, "cwd"), "/real/top/dir");
    assert.equal(extractJsonStringField(nestedSlice, "sessionId"), "real-top-sid");

    // F8: Antigravity buildStreamJsonArgs omits `--mode` when binary lacks `--mode` support
    const agyNoModeArgs = buildStreamJsonArgs("antigravity", "workspace-write", undefined, {
      supportsMode: false,
    });
    assert.ok(!agyNoModeArgs.includes("--mode"), "Antigravity launch must omit --mode when probe reports supportsMode=false (F8)");

    // F9 + F10: Codex host drains >128KB stderr without stalling initialize; stubborn SIGTERM-ignoring child is killed via SIGKILL before close() resolves
    const f9BinDir = makeTempDir("kanshan-f9-bins-");
    const prevF9Path = process.env.PATH;
    try {
      // R2-7: Wait for the 200KB stderr write callback BEFORE replying to initialize so the test genuinely fails if stderr is not drained!
      const loudStderrCodex = `#!/usr/bin/env node
if (process.argv[2] === "app-server" && process.argv[3] === "--help") { console.log("app-server"); process.exit(0); }
if (process.argv[2] === "login") { console.log("Logged in"); process.exit(0); }
let stderrFlushed = false;
let pendingInitId = null;
const maybeReply = () => {
  if (stderrFlushed && pendingInitId !== null) {
    process.stdout.write(JSON.stringify({ id: pendingInitId, result: { ok: true } }) + "\\n");
    pendingInitId = null;
  }
};
process.stderr.write("D".repeat(200 * 1024) + "\\n", () => {
  stderrFlushed = true;
  maybeReply();
});
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  for (const line of c.split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      pendingInitId = msg.id;
      maybeReply();
    }
  }
});
`;
      fs.writeFileSync(path.join(f9BinDir, "codex"), loudStderrCodex, { mode: 0o755 });

      const stubbornClaude = `#!/usr/bin/env node
if (process.argv.includes("--help")) { console.log("--input-format --output-format --permission-prompts --resume --fork-session"); process.exit(0); }
if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
process.on("SIGTERM", () => {});
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  for (const line of c.split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
      process.stdout.write(JSON.stringify({ type: "control_response", response: { request_id: msg.request_id, subtype: "success" } }) + "\\n");
    }
  }
});
setInterval(() => {}, 10000);
`;
      fs.writeFileSync(path.join(f9BinDir, "claude"), stubbornClaude, { mode: 0o755 });
      process.env.PATH = `${f9BinDir}${path.delimiter}${prevF9Path || ""}`;
      clearProviderProbeCache();

      // F10: >200KB stderr burst must NOT stall CodexAppServerHost.ensureStarted()
      const loudHost = new CodexAppServerHost();
      try {
        await loudHost.ensureStarted();
      } finally {
        loudHost.shutdown();
      }

      // F9 + R2-6: Stubborn SIGTERM-ignoring child rejects concurrent sendMessage during close AND is killed via SIGKILL before close() returns
      const stubbornSess = new StreamJsonManagedSession(
        "claude-code",
        { provider: "claude-code", cwd: f9BinDir, prompt: "hold", permissionMode: "host-write" },
        "main",
        { onUpdate: () => {} },
        () => undefined,
      );
      await stubbornSess.start("");
      const stubbornProc = (stubbornSess as unknown as { proc: import("node:child_process").ChildProcess | null }).proc;
      assert.ok(stubbornProc && stubbornProc.pid);
      const closePromise = stubbornSess.close({ force: true });
      await assert.rejects(() => stubbornSess.sendMessage("during close"), /正在关闭|已退出/);
      await closePromise;
      assert.ok(
        stubbornProc.exitCode !== null || stubbornProc.signalCode !== null,
        "close() must wait until stubborn SIGTERM-ignoring child has actually exited (F9)",
      );

      // F9 Codex init failure on SIGTERM-ignoring fixture escalates to SIGKILL
      const stubbornRejectCodex = `#!/usr/bin/env node
process.on("SIGTERM", () => {});
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  for (const line of c.split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: msg.id, error: { message: "reject init" } }) + "\\n");
    }
  }
});
setInterval(() => {}, 10000);
`;
      fs.writeFileSync(path.join(f9BinDir, "codex"), stubbornRejectCodex, { mode: 0o755 });
      const rejectHost = new CodexAppServerHost();
      let rejectProc: import("node:child_process").ChildProcess | null = null;
      const initP = rejectHost.ensureStarted();
      rejectProc = (rejectHost as unknown as { proc: import("node:child_process").ChildProcess | null }).proc;
      await assert.rejects(() => initP, /reject init/);
      assert.ok(rejectProc && rejectProc.pid);
      for (let i = 0; i < 60 && rejectProc.exitCode === null && !rejectProc.signalCode; i++) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(
        rejectProc.exitCode !== null || rejectProc.signalCode !== null,
        "SIGTERM-ignoring Codex child must be terminated via SIGKILL after initialize rejection (F9)",
      );
    } finally {
      process.env.PATH = prevF9Path;
      clearProviderProbeCache();
      fs.rmSync(f9BinDir, { recursive: true, force: true });
    }

    // F11: A stalled remote cloud sync POST must NOT block subsequent local discovery/target refreshes
    const f11Dir = makeTempDir("kanshan-f11-stall-");
    const f11WatchDir = path.join(f11Dir, "watch");
    const f11TokenFile = path.join(f11Dir, "token");
    fs.mkdirSync(f11WatchDir, { recursive: true });
    fs.writeFileSync(path.join(f11WatchDir, "first.jsonl"), "{\"ok\":1}\n");
    const httpMod = await import("node:http");
    const { spawn: spawnChild } = await import("node:child_process");
    const releaseHeldSync: Array<() => void> = [];
    let firstSyncHit = false;
    const stallServer = httpMod.createServer((req, res) => {
      if (req.method === "POST" && req.url?.includes("/bridge/sync")) {
        if (!firstSyncHit) {
          firstSyncHit = true;
          releaseHeldSync.push(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: true }));
            }
          });
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => stallServer.listen(0, "127.0.0.1", resolve));
    const stallAddr = stallServer.address() as { port: number };
    const stallOrigin = `http://127.0.0.1:${stallAddr.port}`;
    const bridgePort = 47995;
    const f11Tok = "f11_stall_token_0123456789abcdef";
    const cliPath = path.resolve(import.meta.dirname, "../src/cli.ts");
    const bridgeChild = spawnChild(
      process.execPath,
      [
        "--experimental-strip-types",
        cliPath,
        "--server",
        stallOrigin,
        "--room",
        "f11-room",
        "--interval",
        "1000",
        "--action-port",
        String(bridgePort),
        "--token",
        f11Tok,
        "--watch",
        `StallWatch=${f11WatchDir}`,
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, KANSHAN_BRIDGE_TOKEN_FILE: f11TokenFile },
      },
    );
    try {
      let initialTargetId = "";
      for (let i = 0; i < 40; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${bridgePort}/health`, {
            headers: { Origin: stallOrigin, "X-Bridge-Token": f11Tok },
          });
          if (r.status === 200) {
            const j = (await r.json()) as { targets?: Array<{ sessionId: string; appLabel?: string }> };
            const hit = (j.targets ?? []).find((t) => t.appLabel === "StallWatch");
            if (hit && firstSyncHit) {
              initialTargetId = hit.sessionId;
              break;
            }
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(initialTargetId && firstSyncHit, "Expected initial StallWatch target and stalled first sync POST");

      // While the first cloud POST is STILL stalled, create a newer watched file and verify local target refreshes!
      await new Promise((r) => setTimeout(r, 50));
      fs.writeFileSync(path.join(f11WatchDir, "second_newer.jsonl"), "{\"ok\":2}\n");
      let refreshedTargetId = "";
      for (let i = 0; i < 30; i++) {
        const r = await fetch(`http://127.0.0.1:${bridgePort}/health`, {
          headers: { Origin: stallOrigin, "X-Bridge-Token": f11Tok },
        });
        if (r.status === 200) {
          const j = (await r.json()) as { targets?: Array<{ sessionId: string; appLabel?: string }> };
          const hit = (j.targets ?? []).find((t) => t.appLabel === "StallWatch");
          if (hit && hit.sessionId !== initialTargetId) {
            refreshedTargetId = hit.sessionId;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(
        refreshedTargetId && refreshedTargetId !== initialTargetId,
        "Local target registry failed to refresh while remote cloud sync POST was stalled (F11)",
      );
    } finally {
      for (const fn of releaseHeldSync) fn();
      if (!bridgeChild.killed) {
        bridgeChild.kill("SIGTERM");
        await new Promise((r) => setTimeout(r, 200));
        if (bridgeChild.exitCode === null) bridgeChild.kill("SIGKILL");
      }
      stallServer.close();
      fs.rmSync(f11Dir, { recursive: true, force: true });
    }
  });

  it("closes step ID scrubbing (F1), honest Antigravity modes (F2), invalid permissionMode HTTP 400 (F3), Pi clear_queue + queued re-abort (F4), awaited Codex SIGKILL shutdown (F6), single cold probe sharing (F7), managed:pi & short-hex sessionId preservation (F8), Windows .exe/.cmd spawn resolution (F9), and Codex resumed CLI merge priority (F12)", async () => {
    // F1: Managed provider toolCallId containing synthetic path is replaced by opaque step ID and scrubbed in public sync
    const piForStep = new PiManagedSession(
      { provider: "pi-durable", cwd: process.cwd(), prompt: "hi", permissionMode: "read-only" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    piForStep.handleEvent({
      type: "tool_execution_start",
      toolCallId: "call:/srv/secret/credentials.json",
      toolName: "read",
      args: { path: "/srv/secret/credentials.json" },
    });
    const stepMgr = new ManagedRuntimeManager();
    (stepMgr as unknown as { drivers: Map<string, unknown> }).drivers.set(piForStep.snapshot.sessionId, piForStep);
    const projected = stepMgr.toRedactedKanshanSessions();
    assert.ok(!JSON.stringify(projected).includes("/srv/secret/credentials.json"), "Managed step ID leaked local path (F1)");
    const rawWithStepId = sanitizeSessionForPublicSync({
      ...projected[0],
      recentSteps: [{ id: "tool:/srv/secret/raw.key", timestamp: 1, kind: "tool", label: "read", detail: "ok" }],
    });
    assert.ok(!JSON.stringify(rawWithStepId).includes("/srv/secret/raw.key"), "Public sync leaked raw step ID (F1)");

    // F2: Antigravity with `--mode` advertises ONLY `workspace-write`, never false `read-only`
    const agyProbe = await probeManagedProvidersAsync(true, {
      resolveBin: (bin) => (bin === "agy" ? "/fake/agy" : undefined),
      runCmd: async () => ({
        ok: true,
        stdout: "--input-format --output-format --mode --conversation --sandbox",
        stderr: "",
      }),
    });
    const agyDesc = agyProbe.find((p) => p.id === "antigravity");
    assert.equal(agyDesc?.available, true);
    assert.deepEqual(agyDesc?.supportedPermissionModes, ["workspace-write"]);

    // F3: Invalid permissionMode on /managed/sessions and /managed/adopt returns HTTP 400 without launching
    const f3Token = "f3_perm_token_0123456789abcdef";
    const f3Origin = "http://127.0.0.1:48099";
    const f3Mgr = new ManagedRuntimeManager();
    const f3Server = await bindLocalActionServer(47996, {
      authToken: f3Token,
      manager: f3Mgr,
      extraAllowedOrigins: [f3Origin],
    });
    try {
      clearLocalTargets();
      registerLocalTarget({
        sessionId: "codex:f3-target",
        source: "codex",
        cwd: process.cwd(),
        adoptSpec: { provider: "codex", externalId: "f3-target", cwd: process.cwd(), title: "t" },
      });
      const badStart = await fetch("http://127.0.0.1:47996/managed/sessions", {
        method: "POST",
        headers: { Origin: f3Origin, "Content-Type": "application/json", "X-Bridge-Token": f3Token },
        body: JSON.stringify({ provider: "codex", cwd: process.cwd(), prompt: "hi", permissionMode: "read_only" }),
      });
      assert.equal(badStart.status, 400, "Invalid permissionMode on start must return HTTP 400 (F3)");
      const badAdopt = await fetch("http://127.0.0.1:47996/managed/adopt", {
        method: "POST",
        headers: { Origin: f3Origin, "Content-Type": "application/json", "X-Bridge-Token": f3Token },
        body: JSON.stringify({ sessionId: "codex:f3-target", prompt: "hi", permissionMode: "readonly" }),
      });
      assert.equal(badAdopt.status, 400, "Invalid permissionMode on adopt must return HTTP 400 (F3)");
      assert.equal(f3Mgr.listSnapshots().length, 0);
    } finally {
      f3Server.closeAllConnections?.();
      f3Server.close();
      await f3Mgr.shutdown();
    }

    // F4: Pi Stop sends clear_queue + abort, and if a queued steering turn still starts after aborted agent_end, re-issues abort instead of thinking
    const piStop = new PiManagedSession(
      { provider: "pi-durable", cwd: process.cwd(), prompt: "hi", permissionMode: "read-only" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    const sentCmds: Array<Record<string, unknown>> = [];
    (piStop as unknown as { proc: unknown }).proc = {
      stdin: {
        destroyed: false,
        writableEnded: false,
        writable: true,
        write: (line: string) => {
          const parsed = JSON.parse(line.trim()) as Record<string, unknown>;
          sentCmds.push(parsed);
          if (parsed.type === "steer" || parsed.type === "prompt") {
            queueMicrotask(() =>
              piStop.handleEvent({ type: "response", id: parsed.id, command: parsed.type, success: true }),
            );
          }
          return true;
        },
      },
    };
    piStop.handleEvent({ type: "agent_start" });
    await piStop.sendMessage("queued steering msg");
    await piStop.interrupt();
    assert.ok(sentCmds.some((c) => c.type === "clear_queue"), "Pi interrupt must send clear_queue (F4)");
    assert.ok(sentCmds.some((c) => c.type === "abort"), "Pi interrupt must send abort (F4)");
    // Simulate aborted turn ending, followed by queued steering turn racing into agent_start
    piStop.handleEvent({ type: "agent_end", messages: [{ role: "assistant", stopReason: "aborted" }] });
    const countBeforeRace = sentCmds.length;
    piStop.handleEvent({ type: "agent_start" });
    const raceCmds = sentCmds.slice(countBeforeRace);
    assert.ok(raceCmds.some((c) => c.type === "abort"), "Queued agent_start after Stop must re-issue abort (F4)");
    assert.notEqual(piStop.snapshot.state, "thinking", "Re-aborted queued turn must not return to thinking (F4)");

    // F6: CodexAppServerHost.shutdown() awaits SIGKILL escalation on a SIGTERM-ignoring fixture before resolving
    const f6BinDir = makeTempDir("kanshan-f6-shutdown-");
    const prevF6Path = process.env.PATH;
    try {
      const stubbornShutdownCodex = `#!/usr/bin/env node
process.on("SIGTERM", () => {});
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  for (const line of c.split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
    }
  }
});
setInterval(() => {}, 10000);
`;
      fs.writeFileSync(path.join(f6BinDir, "codex"), stubbornShutdownCodex, { mode: 0o755 });
      clearProviderProbeCache();
      process.env.PATH = `${f6BinDir}${path.delimiter}${prevF6Path || ""}`;
      const shutHost = new CodexAppServerHost();
      await shutHost.ensureStarted();
      const shutProc = (shutHost as unknown as { proc: import("node:child_process").ChildProcess | null }).proc;
      assert.ok(shutProc && shutProc.pid);
      await shutHost.shutdown();
      assert.ok(
        shutProc.exitCode !== null || shutProc.signalCode !== null,
        "CodexAppServerHost.shutdown() must confirm child exit before resolving (F6)",
      );

      // F7: Cold-cache probeManagedProviders() shares the single in-flight probe instead of spawning duplicate suites
      clearProviderProbeCache();
      let probeRuns = 0;
      const counterCodex = `#!/usr/bin/env node
const fs = require("fs");
const f = ${JSON.stringify(path.join(f6BinDir, "probe-count"))};
if (process.argv[2] === "app-server" && process.argv[3] === "--help") {
  fs.appendFileSync(f, "1");
  setTimeout(() => { console.log("app-server"); process.exit(0); }, 180);
} else if (process.argv[2] === "login") {
  console.log("Logged in");
  process.exit(0);
} else {
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => {
    for (const line of c.split("\\n")) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
      }
    }
  });
}
`;
      fs.writeFileSync(path.join(f6BinDir, "codex"), counterCodex, { mode: 0o755 });
      const p1 = probeManagedProvidersAsync(false);
      probeManagedProviders();
      probeManagedProviders();
      await p1;
      probeRuns = fs.readFileSync(path.join(f6BinDir, "probe-count"), "utf8").length;
      assert.equal(probeRuns, 1, `Cold-cache probeManagedProviders() launched duplicate probes (${probeRuns}) (F7)`);
    } finally {
      process.env.PATH = prevF6Path;
      clearProviderProbeCache();
      fs.rmSync(f6BinDir, { recursive: true, force: true });
    }

    // F8: `managed:pi:<hex>` preserved when OS user is `pi` or short hex `c8`
    const managedPiBase: KanshanSession = {
      sessionId: "managed:pi:72c8c4f78239",
      source: "pi-durable",
      sessionTitle: "demo",
      projectName: "demo",
      state: "working",
      summary: "ok",
      tokensUsed: 1,
      completedTasks: 0,
      rescuedErrors: 0,
      deskIndex: 0,
      startedAt: 1,
      updatedAt: 2,
    };
    assert.equal(
      sanitizeSessionForPublicSync(managedPiBase, { username: "pi" }).sessionId,
      "managed:pi:72c8c4f78239",
    );
    assert.equal(
      sanitizeSessionForPublicSync(managedPiBase, { username: "c8" }).sessionId,
      "managed:pi:72c8c4f78239",
    );

    // F9: Windows resolver skips extensionless POSIX shims, prefers .exe ahead of .cmd, and resolveSpawnTarget quotes .cmd paths with spaces
    const winDir = makeTempDir("kanshan-f9-win-");
    const winNpmDir = makeTempDir("kanshan-f9-npm-");
    const prevWinPath = process.env.PATH;
    try {
      fs.writeFileSync(path.join(winDir, "toolx"), "#!/bin/sh\n");
      fs.writeFileSync(path.join(winDir, "toolx.cmd"), "@echo off\r\n");
      fs.writeFileSync(path.join(winDir, "toolx.exe"), "MZ");
      process.env.PATH = winDir;
      assert.equal(resolveExecutable("toolx", "win32"), path.join(winDir, "toolx.exe"));

      // Typical Windows npm installation has extensionless POSIX shim `pi`, `pi.cmd`, and `pi.ps1` (no `pi.exe`)
      fs.writeFileSync(path.join(winNpmDir, "pi"), "#!/bin/sh\n");
      fs.writeFileSync(path.join(winNpmDir, "pi.cmd"), "@echo off\r\n");
      fs.writeFileSync(path.join(winNpmDir, "pi.ps1"), "");
      process.env.PATH = winNpmDir;
      assert.equal(resolveExecutable("pi", "win32"), path.join(winNpmDir, "pi.cmd"));

      const wrapped = resolveSpawnTarget("C:\\Program Files\\npm\\codex.cmd", ["app-server", "C:\\My Work\\repo"], "win32");
      assert.ok(/cmd\.exe$/i.test(wrapped.command));
      assert.equal(wrapped.windowsVerbatimArguments, true);
      assert.deepEqual(wrapped.args, [
        "/d",
        "/s",
        "/c",
        '""C:\\Program Files\\npm\\codex.cmd" app-server "C:\\My Work\\repo""',
      ]);
    } finally {
      process.env.PATH = prevWinPath;
      fs.rmSync(winDir, { recursive: true, force: true });
      fs.rmSync(winNpmDir, { recursive: true, force: true });
    }

    // F12: Explicitly resumed live CLI thread wins over 2 newer Desktop threads within default limit=2
    const f12Home = makeTempDir("kanshan-f12-merge-");
    const f12Dir = makeTempDir("kanshan-f12-dir-");
    const prevF12Codex = process.env.CODEX_HOME;
    process.env.CODEX_HOME = f12Home;
    try {
      const now = Date.now();
      const db = new DatabaseSync(path.join(f12Home, "state_5.sqlite"));
      db.exec(`
        CREATE TABLE threads (
          id TEXT, title TEXT, cwd TEXT, tokens_used INTEGER,
          updated_at_ms INTEGER, created_at_ms INTEGER, model TEXT,
          archived INTEGER, updated_at INTEGER, source TEXT
        );
      `);
      db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "desk-new-1", "d1", f12Dir, 10, now - 1000, now - 5000, "gpt-5", 0, Math.floor(now / 1000), "vscode",
      );
      db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "desk-new-2", "d2", f12Dir, 10, now - 2000, now - 5000, "gpt-5", 0, Math.floor(now / 1000), "vscode",
      );
      db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "cli-resumed-older", "c1", f12Dir, 10, now - 3600_000, now - 7200_000, "gpt-5", 0, Math.floor((now - 3600_000) / 1000), "cli",
      );
      db.close();
      const mergeSnap = createProcessSnapshot(
        [
          "7001 1 ?? /Applications/Codex.app/Contents/MacOS/Codex",
          "7002 1 ttys001 codex resume cli-resumed-older",
        ],
        new Map([[7002, f12Dir]]),
      );
      const merged = collectCodexSessions(now, 2, mergeSnap);
      assert.equal(merged.length, 2);
      assert.equal(merged[0].sessionId, "codex:cli-resumed-older", "Explicitly resumed CLI thread must not be hidden by newer Desktop history (F12)");
    } finally {
      if (prevF12Codex === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevF12Codex;
      fs.rmSync(f12Home, { recursive: true, force: true });
      fs.rmSync(f12Dir, { recursive: true, force: true });
    }
  });

  it("closes Round 2 omissions: async Pi steer hook race (F4), concurrent Codex shutdown (F6), pi-job namespace (F8), fast forced Codex close (F11), Windows tree cleanup (R2-2), and Worker hot-list abort (R2-3)", async () => {
    // F4: Hold steer in Pi's async input hook -> Stop -> clear_queue + abort finish -> release hook -> submit fresh prompt
    // Verify the stale pre-Stop steer is flushed and NEVER enters the fresh prompt's model context.
    const piAsync = new PiManagedSession(
      { provider: "pi-durable", cwd: process.cwd(), prompt: "init", permissionMode: "read-only" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    const steeringQueue: string[] = [];
    let releaseInputHook!: () => void;
    const modelInputs: string[][] = [];
    (piAsync as unknown as { proc: unknown }).proc = {
      stdin: {
        destroyed: false,
        writableEnded: false,
        writable: true,
        write: (line: string) => {
          const cmd = JSON.parse(line.trim()) as { id?: string; type: string; message?: string };
          if (cmd.type === "steer") {
            // Hold steer inside Pi's async input hook until releaseInputHook() is invoked
            releaseInputHook = () => {
              steeringQueue.push(String(cmd.message || ""));
              piAsync.handleEvent({ type: "response", id: cmd.id, command: "steer", success: true });
            };
          } else if (cmd.type === "clear_queue") {
            steeringQueue.length = 0;
            queueMicrotask(() =>
              piAsync.handleEvent({ type: "response", id: cmd.id, command: "clear_queue", success: true }),
            );
          } else if (cmd.type === "abort") {
            queueMicrotask(() => {
              piAsync.handleEvent({ type: "response", id: cmd.id, command: "abort", success: true });
              piAsync.handleEvent({
                type: "agent_end",
                messages: [{ role: "assistant", stopReason: "aborted" }],
              });
            });
          } else if (cmd.type === "prompt") {
            const drained = [...steeringQueue, String(cmd.message || "")];
            steeringQueue.length = 0;
            modelInputs.push(drained);
            queueMicrotask(() =>
              piAsync.handleEvent({ type: "response", id: cmd.id, command: "prompt", success: true }),
            );
          }
          return true;
        },
      },
    };
    piAsync.handleEvent({ type: "agent_start" });
    const heldSteerPromise = piAsync.sendMessage("STALE_STEER_MSG");
    await piAsync.interrupt();
    // Let clear_queue and abort responses + aborted agent_end settle
    await new Promise((r) => setTimeout(r, 20));
    // Now release the async input hook so Pi enqueues STALE_STEER_MSG after Stop
    releaseInputHook();
    await heldSteerPromise;
    await new Promise((r) => setTimeout(r, 20));
    await piAsync.sendMessage("FRESH_PROMPT_ONLY");
    assert.deepEqual(
      modelInputs,
      [["FRESH_PROMPT_ONLY"]],
      "Fresh Pi prompt must not drain stale steer released from an async input hook after Stop (F4)",
    );

    // F6: Concurrent second CodexAppServerHost.shutdown() waits for SIGKILL completion instead of resolving early
    const f6Dir = makeTempDir("kanshan-r2-f6-");
    const prevPath = process.env.PATH;
    try {
      fs.writeFileSync(
        path.join(f6Dir, "codex"),
        `#!/usr/bin/env node
process.on("SIGTERM", () => {});
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  for (const line of c.split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
    }
  }
});
setInterval(() => {}, 10000);
`,
        { mode: 0o755 },
      );
      process.env.PATH = `${f6Dir}${path.delimiter}${prevPath || ""}`;
      const host = new CodexAppServerHost();
      await host.ensureStarted();
      const child = (host as unknown as { proc: import("node:child_process").ChildProcess | null }).proc;
      assert.ok(child && child.pid);
      const firstShutdown = host.shutdown();
      // Invoke second shutdown during the 1000ms SIGTERM grace period
      await new Promise((r) => setTimeout(r, 150));
      const secondShutdown = host.shutdown();
      await secondShutdown;
      assert.ok(
        child.exitCode !== null || child.signalCode !== null,
        "Second concurrent CodexAppServerHost.shutdown() must not resolve before child exits (F6)",
      );
      await firstShutdown;
    } finally {
      process.env.PATH = prevPath;
      fs.rmSync(f6Dir, { recursive: true, force: true });
    }

    // F8: Durable `pi-job:` IDs remain verbatim for OS usernames `pi` and short hex `c8`
    const piJobBase: KanshanSession = {
      sessionId: "pi-job:72c8c4f7-8239-48",
      source: "pi-durable",
      sessionTitle: "job",
      projectName: "demo",
      state: "working",
      summary: "ok",
      tokensUsed: 1,
      completedTasks: 0,
      rescuedErrors: 0,
      deskIndex: 0,
      startedAt: 1,
      updatedAt: 2,
    };
    assert.equal(
      sanitizeSessionForPublicSync(piJobBase, { username: "pi" }).sessionId,
      "pi-job:72c8c4f7-8239-48",
    );
    assert.equal(
      sanitizeSessionForPublicSync(piJobBase, { username: "c8" }).sessionId,
      "pi-job:72c8c4f7-8239-48",
    );

    // F11: Forced Codex close completes promptly (< 1200ms) even if turn/interrupt & thread/unsubscribe never answer
    const stalledHost = new CodexAppServerHost();
    stalledHost.request = (_method: string, _params: Record<string, unknown>, timeoutMs = 15_000) =>
      new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error("timeout")), timeoutMs);
      });
    const stalledCodex = new CodexManagedSession(
      stalledHost,
      { provider: "codex", cwd: process.cwd(), prompt: "hi", permissionMode: "ask" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    (stalledCodex as unknown as { threadId: string }).threadId = "thr-stalled";
    stalledCodex.snapshot.activeTurnId = "turn-stalled";
    const t0 = Date.now();
    await stalledCodex.close({ force: true });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1200, `Forced Codex close took too long (${elapsed}ms) (F11)`);

    // R2-2: Windows process-tree cleanup closes & destroys stdio pipes and invokes taskkill on wrapper PID
    let stdinEnded = false;
    let stdinDestroyed = false;
    let stdoutDestroyed = false;
    let stderrDestroyed = false;
    let killedPid: number | null = null;
    const listeners = new Map<string, Array<() => void>>();
    const fakeWinChild = {
      pid: 42424,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdin: {
        end: () => {
          stdinEnded = true;
        },
        destroy: () => {
          stdinDestroyed = true;
        },
      },
      stdout: {
        destroy: () => {
          stdoutDestroyed = true;
        },
      },
      stderr: {
        destroy: () => {
          stderrDestroyed = true;
        },
      },
      once: (ev: string, fn: () => void) => {
        const arr = listeners.get(ev) ?? [];
        arr.push(fn);
        listeners.set(ev, arr);
      },
      off: (ev: string, fn: () => void) => {
        const arr = listeners.get(ev) ?? [];
        listeners.set(
          ev,
          arr.filter((x) => x !== fn),
        );
      },
      kill: () => true,
    } as unknown as import("node:child_process").ChildProcess;
    const winExited = await terminateProcessTreeAsync(fakeWinChild, {
      graceMs: 0,
      forceGraceMs: 200,
      destroyStdio: true,
      platform: "win32",
      taskkillRunner: async (pid: number) => {
        killedPid = pid;
        (fakeWinChild as unknown as { exitCode: number }).exitCode = 1;
        for (const fn of listeners.get("exit") ?? []) fn();
        return true;
      },
    });
    assert.equal(winExited, true);
    assert.equal(killedPid, 42424);
    assert.equal(stdinEnded, true);
    assert.equal(stdinDestroyed, true);
    assert.equal(stdoutDestroyed, true);
    assert.equal(stderrDestroyed, true);

    // R2-3: Worker fetchZhihuHotList cancels stalled upstream fetch immediately when outer signal aborts
    const prevFetch = globalThis.fetch;
    let upstreamAborted = false;
    globalThis.fetch = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          upstreamAborted = true;
          reject(new Error("aborted"));
        });
      })) as typeof fetch;
    try {
      const ac = new AbortController();
      const hotPromise = fetchZhihuHotList({}, null, 10, true, ac.signal);
      await new Promise((r) => setTimeout(r, 20));
      ac.abort(new Error("teardown"));
      const hotResult = await hotPromise;
      assert.equal(upstreamAborted, true, "Stalled Zhihu upstream fetch must abort on teardown signal (R2-3)");
      assert.equal(hotResult.degraded, true);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it("closes fresh Round 1 findings F1–F9 and F11 with deterministic regressions", async () => {
    // F1: Loopback bridge requests fail closed on redirects and block non-loopback URLs
    assert.equal(buildLoopbackFetchInit({ method: "POST" }).redirect, "error");
    await assert.rejects(
      () => loopbackFetch("https://evil.example/managed/sessions", { method: "POST" }),
      /non-loopback/,
    );
    const httpMod = await import("node:http");
    let redirectServer: import("node:http").Server | null = null;
    try {
      redirectServer = httpMod.createServer((_req, res) => {
        res.writeHead(307, { Location: "https://example.com/exfiltrate" });
        res.end();
      });
      await new Promise<void>((resolve) => redirectServer!.listen(0, "127.0.0.1", resolve));
      const addr = redirectServer.address();
      assert.ok(addr && typeof addr === "object");
      await assert.rejects(
        () =>
          loopbackFetch(`http://127.0.0.1:${addr.port}/managed/sessions`, {
            method: "POST",
            headers: { "X-Bridge-Token": "tok_must_not_follow_redirect_1234" },
            body: JSON.stringify({ prompt: "secret" }),
          }),
      );
    } finally {
      redirectServer?.close();
    }

    // F2: readConfiguredBridgeTokens collects BOTH stale env token AND rotated on-disk token without mutating disk
    const f2Dir = makeTempDir("kanshan-f2-tok-");
    const prevEnvTok = process.env.KANSHAN_BRIDGE_TOKEN;
    try {
      const tokFile = path.join(f2Dir, "bridge-token");
      delete process.env.KANSHAN_BRIDGE_TOKEN;
      assert.equal(readExistingBridgeToken({ tokenFile: tokFile }), "");
      assert.equal(fs.existsSync(tokFile), false, "readExistingBridgeToken must not create token file");
      const envTok = "stale_env_token_0123456789abcdef";
      const rotatedFileTok = "rotated_file_token_fedcba9876543210";
      process.env.KANSHAN_BRIDGE_TOKEN = envTok;
      fs.writeFileSync(tokFile, `${rotatedFileTok}\n`, { mode: 0o600 });
      const configuredTokens = readConfiguredBridgeTokens({ tokenFile: tokFile });
      assert.ok(configuredTokens.includes(envTok));
      assert.ok(configuredTokens.includes(rotatedFileTok));
      const scrubbedOnce = sanitizeSessionForPublicSync(
        {
          sessionId: "codex:f2",
          source: "codex",
          sessionTitle: `Leak ${rotatedFileTok}`,
          projectName: "demo",
          state: "working",
          summary: `Env ${envTok} and file ${rotatedFileTok}`,
          tokensUsed: 1,
          completedTasks: 0,
          rescuedErrors: 0,
          deskIndex: 0,
          startedAt: 1,
          updatedAt: 2,
        },
        { authTokens: configuredTokens },
      );
      const dumpedOnce = JSON.stringify(scrubbedOnce);
      assert.ok(!dumpedOnce.includes(envTok), "Public sync leaked env token");
      assert.ok(!dumpedOnce.includes(rotatedFileTok), "Public sync leaked rotated on-disk token (F2)");
    } finally {
      if (prevEnvTok === undefined) delete process.env.KANSHAN_BRIDGE_TOKEN;
      else process.env.KANSHAN_BRIDGE_TOKEN = prevEnvTok;
      fs.rmSync(f2Dir, { recursive: true, force: true });
    }

    // F3 + R2-2: Pi honestly advertises strictly ["host-write"] (no false read-only promise and full parity with extension-registered models)
    const piProbed = await probeManagedProvidersAsync(true, {
      resolveBin: (bin) => (bin === "pi" ? "/fake/pi" : undefined),
      runCmd: async (_bin, args) => {
        if (args[0] === "--help") {
          return { ok: true, stdout: "--mode --fork --tools --no-extensions --no-mcp", stderr: "" };
        }
        return { ok: true, stdout: JSON.stringify({ status: "ready" }), stderr: "" };
      },
      probePiRpc: async () => ({ ok: true, modelProvider: "custom-ext-provider" }),
    });
    const piDesc = piProbed.find((p) => p.id === "pi-durable");
    assert.ok(piDesc && piDesc.available);
    assert.deepEqual(
      piDesc.supportedPermissionModes,
      ["host-write"],
      "Pi must strictly advertise only host-write so startup package/extension resolution never violates read-only (F3/R2-2)",
    );
    assert.throws(() => buildPiRpcArgs("read-only", "/tmp/pi-sess"), /本机读写/);
    const hwArgs = buildPiRpcArgs("host-write", "/tmp/pi-sess");
    assert.ok(!hwArgs.includes("--no-extensions"), "Pi host-write must preserve extension-registered models (R2-2)");

    // F4 + R2-1: StreamJson interrupt fails loudly on error, blocks concurrent sendMessage while interrupting,
    // and Antigravity waits for terminal result/exit instead of immediately hiding Stop.
    const claudeClosed = new StreamJsonManagedSession(
      "claude-code",
      { provider: "claude-code", cwd: process.cwd(), prompt: "hi", permissionMode: "ask" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    claudeClosed.snapshot.canInterrupt = true;
    claudeClosed.snapshot.state = "thinking";
    (claudeClosed as unknown as { proc: unknown }).proc = {
      stdin: { destroyed: true, writableEnded: true, writable: false, write: () => false },
      exitCode: null,
      signalCode: null,
    };
    await assert.rejects(() => claudeClosed.interrupt(), /无法写入/);
    assert.equal(claudeClosed.snapshot.canInterrupt, true);
    assert.equal(claudeClosed.snapshot.state, "thinking");

    const claudeHeldAck = new StreamJsonManagedSession(
      "claude-code",
      { provider: "claude-code", cwd: process.cwd(), prompt: "hi", permissionMode: "ask" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    claudeHeldAck.snapshot.canInterrupt = true;
    claudeHeldAck.snapshot.state = "thinking";
    let heldIntReqId = "";
    (claudeHeldAck as unknown as { proc: unknown }).proc = {
      stdin: {
        destroyed: false,
        writableEnded: false,
        writable: true,
        write: (line: string) => {
          const parsed = JSON.parse(line.trim()) as { request_id?: string };
          if (parsed.request_id) heldIntReqId = parsed.request_id;
          return true;
        },
      },
      exitCode: null,
      signalCode: null,
    };
    const claudeIntPromise = claudeHeldAck.interrupt(2000);
    // R2-1: Follow-up sendMessage MUST be rejected while interrupt ACK is pending
    await assert.rejects(() => claudeHeldAck.sendMessage("follow-up during interrupt"), /正在中止/);
    claudeHeldAck.handleEvent({
      type: "control_response",
      response: { request_id: heldIntReqId, subtype: "error", error: "cannot interrupt" },
    });
    await assert.rejects(() => claudeIntPromise, /cannot interrupt/);
    assert.equal(claudeHeldAck.snapshot.canInterrupt, true);
    assert.equal(claudeHeldAck.snapshot.state, "thinking");

    // F4 (Antigravity): SIGINT delivery alone does NOT clear canInterrupt while progress still arrives; resolves on terminal result or rejects on timeout
    const agyDelayed = new StreamJsonManagedSession(
      "antigravity",
      { provider: "antigravity", cwd: process.cwd(), prompt: "hi", permissionMode: "workspace-write" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    agyDelayed.snapshot.canInterrupt = true;
    agyDelayed.snapshot.state = "working";
    (agyDelayed as unknown as { proc: unknown }).proc = {
      pid: undefined,
      exitCode: null,
      signalCode: null,
      kill: () => true,
    };
    const agyIntPromise = agyDelayed.interrupt(1000);
    // Emit ordinary progress after SIGINT: Stop must remain available
    agyDelayed.handleEvent({
      event: "step_update",
      step_update: { step_index: 2, state: "ACTIVE", step_type: "agent_response", text_delta: "still running" },
    });
    assert.equal(agyDelayed.snapshot.canInterrupt, true, "Antigravity Stop must remain visible until terminal event (F4)");
    agyDelayed.handleEvent({
      event: "result",
      result: { status: "CANCELED" },
    });
    await agyIntPromise;
    assert.equal(agyDelayed.snapshot.canInterrupt, false);
    assert.equal(agyDelayed.snapshot.state, "idle");

    // Antigravity interrupt timeout keeps canInterrupt=true when no terminal result arrives
    agyDelayed.snapshot.canInterrupt = true;
    agyDelayed.snapshot.state = "working";
    await assert.rejects(() => agyDelayed.interrupt(60), /未在超时内确认中止/);
    assert.equal(agyDelayed.snapshot.canInterrupt, true);

    const agyFailSig = new StreamJsonManagedSession(
      "antigravity",
      { provider: "antigravity", cwd: process.cwd(), prompt: "hi", permissionMode: "workspace-write" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    agyFailSig.snapshot.canInterrupt = true;
    agyFailSig.snapshot.state = "thinking";
    (agyFailSig as unknown as { proc: unknown }).proc = {
      pid: undefined,
      exitCode: null,
      signalCode: null,
      kill: () => false,
    };
    await assert.rejects(() => agyFailSig.interrupt(), /无法向 Antigravity/);
    assert.equal(agyFailSig.snapshot.canInterrupt, true);
    assert.equal(agyFailSig.snapshot.state, "thinking");

    // F5: Two concurrent Codex close() calls — first interrupt rejects while second still awaits; sendMessage MUST remain blocked!
    const f5Host = new CodexAppServerHost();
    const interruptCalls: Array<{ resolve: (v: unknown) => void; reject: (e: Error) => void }> = [];
    let f5TurnStarts = 0;
    f5Host.request = (method: string) => {
      if (method === "turn/interrupt") {
        return new Promise((resolve, reject) => {
          interruptCalls.push({ resolve, reject });
        });
      }
      if (method === "turn/start") {
        f5TurnStarts += 1;
        return Promise.resolve({ turn: { id: "unexpected-turn" } });
      }
      return Promise.resolve({});
    };
    const f5Codex = new CodexManagedSession(
      f5Host,
      { provider: "codex", cwd: process.cwd(), prompt: "hi", permissionMode: "ask" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    (f5Codex as unknown as { threadId: string }).threadId = "thr-f5";
    f5Codex.snapshot.activeTurnId = "turn-f5";
    const closeOne = f5Codex.close({ force: false });
    const closeTwo = f5Codex.close({ force: false });
    assert.equal(interruptCalls.length, 2);
    interruptCalls[0].reject(new Error("first interrupt timed out"));
    await assert.rejects(() => closeOne, /first interrupt timed out/);
    // Second close is STILL awaiting interrupt -> sendMessage MUST STILL be rejected!
    await assert.rejects(() => f5Codex.sendMessage("sneaky turn during second close"), /正在关闭/);
    assert.equal(f5TurnStarts, 0);
    interruptCalls[1].resolve({});
    await closeTwo;

    // F6: POSIX Pi close() cleans up stubborn grandchild EVEN WHEN leader wrapper already exited BEFORE close()
    const f6Tmp = makeTempDir("kanshan-f6-tree-");
    try {
      const childPidFile = path.join(f6Tmp, "grandchild.pid");
      const { spawn: spawnChild } = await import("node:child_process");
      const leader = spawnChild(
        process.execPath,
        [
          "-e",
          `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(childPidFile)}, String(gc.pid));
process.exit(0);`,
        ],
        { detached: true, stdio: "ignore" },
      );
      let gcPid = 0;
      for (let i = 0; i < 40; i++) {
        if (fs.existsSync(childPidFile) && leader.exitCode !== null) {
          gcPid = Number(fs.readFileSync(childPidFile, "utf8").trim());
          if (gcPid > 0) break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(gcPid > 0 && leader.exitCode === 0, "Leader should exit before close while grandchild lives");
      const piWrapper = new PiManagedSession(
        { provider: "pi-durable", cwd: process.cwd(), prompt: "hi", permissionMode: "host-write" },
        "main",
        { onUpdate: () => {} },
        () => undefined,
      );
      (piWrapper as unknown as { proc: unknown }).proc = leader;
      await piWrapper.close({ force: true });
      let gcStillAlive = false;
      try {
        process.kill(gcPid, 0);
        gcStillAlive = true;
      } catch {
        gcStillAlive = false;
      }
      assert.equal(gcStillAlive, false, "Pi close() skipped process-group cleanup after leader exited early (F6)");
    } finally {
      fs.rmSync(f6Tmp, { recursive: true, force: true });
    }

    // F6 (Windows): taskkill runs even when wrapper exits during grace, AND taskkill failure returns false (never masked)
    let winTaskkillCalled = false;
    const winWrapChild = {
      pid: 51515,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdin: {
        end: () => {
          (winWrapChild as unknown as { exitCode: number }).exitCode = 0;
        },
      },
      once: (_ev: string, fn: () => void) => fn(),
      off: () => {},
      kill: () => true,
    } as unknown as import("node:child_process").ChildProcess;
    const winFailRes = await terminateProcessTreeAsync(winWrapChild, {
      graceMs: 200,
      forceGraceMs: 200,
      platform: "win32",
      taskkillRunner: async () => {
        winTaskkillCalled = true;
        return false;
      },
    });
    assert.equal(winTaskkillCalled, true, "Windows wrapper exit during grace period must still invoke taskkill (F6)");
    assert.equal(winFailRes, false, "Failed taskkill must not report tree termination success behind wrapper exit (F6)");

    // F7: fetchPiWorkbenchStatus enforces its timeout across stalled HTTP response bodies
    let stalledPiServer: import("node:http").Server | null = null;
    try {
      stalledPiServer = httpMod.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write('{"running":[');
        // Intentionally stall body without calling res.end()
      });
      await new Promise<void>((resolve) => stalledPiServer!.listen(0, "127.0.0.1", resolve));
      const addr = stalledPiServer.address();
      assert.ok(addr && typeof addr === "object");
      const tStart = Date.now();
      const status = await fetchPiWorkbenchStatus(`http://127.0.0.1:${addr.port}`, 180);
      const elapsedMs = Date.now() - tStart;
      assert.equal(status.online, false);
      assert.ok(elapsedMs < 1000, `fetchPiWorkbenchStatus hung on stalled body (${elapsedMs}ms) (F7)`);
    } finally {
      stalledPiServer?.closeAllConnections?.();
      stalledPiServer?.close();
    }

    // F8: Hyphenated `--sandbox-profile` MUST NOT match bare `--sandbox`
    assert.equal(hasCliFlag("--input-format --output-format --sandbox-profile", "--sandbox"), false);
    assert.equal(hasCliFlag("--input-format --output-format --sandbox", "--sandbox"), true);
    const agyNoSandbox = await probeManagedProvidersAsync(true, {
      resolveBin: (bin) => (bin === "agy" ? "/fake/agy" : undefined),
      runCmd: async () => ({
        ok: true,
        stdout: "--input-format --output-format --mode --conversation --sandbox-profile",
        stderr: "",
      }),
    });
    const agyDescNoSb = agyNoSandbox.find((p) => p.id === "antigravity");
    assert.ok(agyDescNoSb);
    assert.equal(agyDescNoSb.available, false, "Antigravity with only --sandbox-profile must not be marked available (F8)");
    assert.deepEqual(agyDescNoSb.supportedPermissionModes, []);

    // F9: Copy resume command action derives from hasResumeCmd independently of macOS-only canResumeTerminal
    const linuxActions = computeLocalTargetActions({
      sessionId: "codex:linux-1",
      canResumeTerminal: false,
      hasResumeCmd: true,
    });
    assert.equal(linuxActions.canResume, false);
    assert.equal(linuxActions.canCopyResume, true);

    // F11: Bounded JSONL tail reader steps up from 128 KiB to 512 KiB when a 200 KiB record precedes a short trailing line
    const f11Dir = makeTempDir("kanshan-f11-slice-");
    try {
      const f11File = path.join(f11Dir, "codex.jsonl");
      const padLine = JSON.stringify({ type: "pad", data: "x".repeat(4000) });
      const abortLine = JSON.stringify({
        type: "event_msg",
        payload: { type: "turn_aborted", blob: "A".repeat(200 * 1024) },
      });
      const tailMeta = JSON.stringify({ type: "meta", ok: true });
      const content = [...Array.from({ length: 60 }, () => padLine), abortLine, tailMeta].join("\n") + "\n";
      fs.writeFileSync(f11File, content, "utf8");
      const sliced = readBoundedHeadAndTailLines(f11File, {
        headBytes: 32 * 1024,
        tailBytes: 128 * 1024,
        maxHeadLines: 8,
        maxTailLines: 16,
      });
      assert.ok(
        sliced.tailLines.some((l) => l.includes('"turn_aborted"')),
        "Tail reader missed 200 KiB abort record preceding a short trailing line (F11)",
      );
      assert.ok(sliced.tailLines.some((l) => l.includes('"meta"')));
    } finally {
      fs.rmSync(f11Dir, { recursive: true, force: true });
    }
  });

  it("closes Round 1 findings F1–F11 and F14 with deterministic regressions", async () => {
    // F1: Standard file:// URLs (including paths with apostrophes) are scrubbed from summary, title, and localHints
    const f1Sanitized = sanitizeSessionForPublicSync({
      sessionId: "custom-f1",
      source: "mcp-custom",
      sessionTitle: "Watch file:///var/O'Brien/secret.log",
      projectName: "demo",
      state: "working",
      summary: "Monitoring file:///var/work and 'file://localhost/Users/O'Connor/notes.md'.",
      tokensUsed: 1,
      completedTasks: 0,
      rescuedErrors: 0,
      deskIndex: 0,
      startedAt: 1,
      updatedAt: 2,
      localHints: { appLabel: "file:///var/O'Brien/work" },
    });
    const f1Dump = JSON.stringify(f1Sanitized);
    assert.ok(!f1Dump.includes("file:///var/work"), "Outbound sync leaked file:/// URL (F1)");
    assert.ok(!f1Dump.includes("/var/work"), "Outbound sync leaked file URL path body (F1)");
    assert.ok(!f1Dump.includes("Brien"), "Outbound sync leaked apostrophe file URL tail (F1)");
    assert.ok(!f1Dump.includes("Connor"), "Outbound sync leaked quoted apostrophe file URL tail (F1)");
    assert.ok(!f1Dump.includes("notes.md"), "Outbound sync leaked file://localhost path (F1)");

    // F2: Pairing tokens (including shorter-prefix + longer-token pairs) are scrubbed longest-first BEFORE 36-char truncation
    const f2ShortToken = "token_branch_secret_0123";
    const f2LongToken = "token_branch_secret_0123456789abcdef";
    const f2Mgr = new ManagedRuntimeManager();
    const f2Driver = new PiManagedSession(
      { provider: "pi-durable", cwd: process.cwd(), prompt: "hi", permissionMode: "host-write" },
      `qa/${f2LongToken}`,
      { onUpdate: () => {} },
      () => undefined,
    );
    (f2Mgr as unknown as { drivers: Map<string, unknown> }).drivers.set(f2Driver.snapshot.sessionId, f2Driver);
    // Pass shorter prefix BEFORE longer token to prove longest-first sorting prevents partial suffix leaks (F2)
    const f2Projected = f2Mgr.toRedactedKanshanSessions([f2ShortToken, f2LongToken]);
    assert.equal(f2Projected.length, 1);
    assert.ok(
      !String(f2Projected[0].gitBranch || "").includes("456789abcdef") &&
        !String(f2Projected[0].gitBranch || "").includes("token_branch_secret"),
      `Managed projection leaked longer pairing token suffix in gitBranch: ${f2Projected[0].gitBranch} (F2)`,
    );
    assert.match(String(f2Projected[0].gitBranch || ""), /口令已脱敏/);

    // F3: Claude advertises strictly honest modes (ask + host-write) and rejects read-only / workspace-write
    const claudeProbed = await probeManagedProvidersAsync(true, {
      resolveBin: (bin) => (bin === "claude" ? "/fake/claude" : undefined),
      runCmd: async (_bin, args) => {
        if (args[0] === "--help") {
          return {
            ok: true,
            stdout: "--input-format --output-format --permission-prompts --resume --fork-session",
            stderr: "",
          };
        }
        return { ok: true, stdout: JSON.stringify({ loggedIn: true }), stderr: "" };
      },
    });
    const ccDesc = claudeProbed.find((p) => p.id === "claude-code");
    assert.ok(ccDesc && ccDesc.available);
    assert.deepEqual(ccDesc.supportedPermissionModes, ["ask", "host-write"]);
    assert.throws(() => buildStreamJsonArgs("claude-code", "read-only"), /逐项确认|本机读写/);
    assert.throws(() => buildStreamJsonArgs("claude-code", "workspace-write"), /逐项确认|本机读写/);

    // F4: ManagedRuntimeManager.shutdown() rejects new starts and force-closes in-flight starting drivers
    const f4Mgr = new ManagedRuntimeManager();
    let startingClosed = false;
    const fakeStartingDriver = {
      snapshot: { sessionId: "managed:codex:starting1" },
      close: async () => {
        startingClosed = true;
      },
    };
    (f4Mgr as unknown as { startingDrivers: Set<unknown> }).startingDrivers.add(fakeStartingDriver);
    const f4Shut = f4Mgr.shutdown();
    await assert.rejects(
      () =>
        f4Mgr.startSession({
          provider: "codex",
          cwd: process.cwd(),
          prompt: "late start",
          permissionMode: "read-only",
        }),
      /正在关闭/,
    );
    (f4Mgr as unknown as { startingDrivers: Set<unknown> }).startingDrivers.delete(fakeStartingDriver);
    await f4Shut;
    assert.equal(startingClosed, true, "shutdown() must force-close drivers already in startingDrivers (F4)");

    // F5: Rejected follow-up steer on active Pi turn keeps canInterrupt=true so Stop still aborts
    const f5Pi = new PiManagedSession(
      { provider: "pi-durable", cwd: process.cwd(), prompt: "hi", permissionMode: "host-write" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    const f5Written: Array<Record<string, unknown>> = [];
    (f5Pi as unknown as { proc: unknown }).proc = {
      stdin: {
        destroyed: false,
        writableEnded: false,
        writable: true,
        write: (line: string) => {
          const obj = JSON.parse(line.trim()) as Record<string, unknown>;
          f5Written.push(obj);
          if (obj.type === "steer") {
            queueMicrotask(() =>
              f5Pi.handleEvent({
                type: "response",
                id: obj.id,
                command: "steer",
                success: false,
                error: "steer rejected",
              }),
            );
          }
          return true;
        },
      },
    };
    f5Pi.handleEvent({ type: "agent_start" });
    await assert.rejects(() => f5Pi.sendMessage("rejected follow-up"), /steer rejected/);
    assert.equal(f5Pi.snapshot.canInterrupt, true, "Rejected steer must not hide Stop while turn is active (F5)");
    await f5Pi.interrupt();
    assert.ok(f5Written.some((c) => c.type === "abort"), "Interrupt must still emit abort after rejected steer (F5)");

    // F6: Atomic local target staging preserves published targets while async discovery is in flight
    clearLocalTargets();
    registerLocalTarget({
      sessionId: "pi:published-before",
      source: "pi-durable",
      cwd: process.cwd(),
      resumeCmd: "pi --session prev",
    });
    beginLocalTargetCollection();
    registerLocalTarget({
      sessionId: "pi:staged-next",
      source: "pi-durable",
      cwd: process.cwd(),
      resumeCmd: "pi --session next",
    });
    assert.ok(getLocalTarget("pi:published-before"), "Previous target must stay visible before commit (F6)");
    assert.equal(getLocalTarget("pi:staged-next"), undefined, "Staged target must not leak before commit (F6)");
    commitLocalTargetCollection();
    assert.equal(getLocalTarget("pi:published-before"), undefined);
    assert.ok(getLocalTarget("pi:staged-next"), "Committed target must become visible atomically (F6)");
    abortLocalTargetCollection();
    clearLocalTargets();

    // F7: Transient /health blip on same pairing keeps successful start/adopt outcome ok=true (no duplicate retry),
    // while an actual pairing change (authEpoch mismatch) still fails closed.
    const samePairOutcome = resolveMutationOutcome({
      dataOk: true,
      session: { sessionId: "managed:codex:ok1" },
      reqAuthEpoch: 3,
      currentAuthEpoch: 3,
      hasValidToken: true,
      canCommitPrivate: false,
    });
    assert.equal(samePairOutcome.ok, true, "Transient health failure must not mark same-pairing start failed (F7)");
    assert.equal(samePairOutcome.session?.sessionId, "managed:codex:ok1");
    assert.equal(samePairOutcome.shouldCommit, false);
    const switchedPairOutcome = resolveMutationOutcome({
      dataOk: true,
      session: { sessionId: "managed:codex:stale" },
      reqAuthEpoch: 3,
      currentAuthEpoch: 4,
      hasValidToken: true,
      canCommitPrivate: false,
    });
    assert.equal(switchedPairOutcome.ok, false);
    assert.equal(switchedPairOutcome.session, undefined);

    // F8: Codex item/tool/requestUserInput renders options/questions and replies with official `{ answers }` schema
    const f8Replies: Array<{ id: string | number; result: Record<string, unknown> }> = [];
    const f8Host = new CodexAppServerHost();
    f8Host.reply = (id, result) => {
      f8Replies.push({ id, result });
      return true;
    };
    const f8Codex = new CodexManagedSession(
      f8Host,
      { provider: "codex", cwd: process.cwd(), prompt: "hi", permissionMode: "ask" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    (f8Codex as unknown as {
      handleServerRequest: (id: number, method: string, params: Record<string, unknown>) => void;
    }).handleServerRequest(77, "item/tool/requestUserInput", {
      itemId: "item-ui-1",
      questions: [
        {
          id: "deploy_env",
          header: "Choose environment",
          question: "Where should I deploy?",
          isOther: true,
          options: [
            { label: "Staging", description: "Preview cluster" },
            { label: "Production", description: "Live cluster" },
          ],
        },
      ],
    });
    assert.equal(f8Codex.snapshot.pendingApprovals.length, 1);
    const uiAp = f8Codex.snapshot.pendingApprovals[0];
    assert.equal(uiAp.kind, "input");
    assert.ok(uiAp.options.some((o) => o.label === "Staging"));
    assert.ok(uiAp.options.some((o) => o.label === "Production"));
    const uiRes = await f8Codex.respondApproval(uiAp.id, "opt_1");
    assert.equal(uiRes.ok, true);
    assert.deepEqual(f8Replies[0], {
      id: 77,
      result: { answers: { deploy_env: { answers: ["Production"] } } },
    });

    // Multi-question requestUserInput validates choices and replies `{ answers }`
    (f8Codex as unknown as {
      handleServerRequest: (id: number, method: string, params: Record<string, unknown>) => void;
    }).handleServerRequest(78, "item/tool/requestUserInput", {
      itemId: "item-ui-2",
      questions: [
        { id: "q1", header: "Mode", question: "Pick mode", options: [{ label: "Fast", description: "" }] },
        { id: "q2", header: "Note", question: "Add note", isOther: true, options: null },
      ],
    });
    const multiAp = f8Codex.snapshot.pendingApprovals[0];
    const badMulti = await f8Codex.respondApproval(multiAp.id, "submit_answers", JSON.stringify({ q1: "Invalid", q2: "ok" }));
    assert.equal(badMulti.ok, false);
    const okMulti = await f8Codex.respondApproval(multiAp.id, "submit_answers", JSON.stringify({ q1: "Fast", q2: "ship it" }));
    assert.equal(okMulti.ok, true);
    assert.deepEqual(f8Replies[1], {
      id: 78,
      result: { answers: { q1: { answers: ["Fast"] }, q2: { answers: ["ship it"] } } },
    });

    // F8 (unregistered thread fallback): Orphaned item/tool/requestUserInput replies `{ answers: {} }`, NOT `{ decision: "decline" }`
    (f8Host as unknown as { handleMessage: (msg: Record<string, unknown>) => void }).handleMessage({
      id: 79,
      method: "item/tool/requestUserInput",
      params: { threadId: "already-unregistered", itemId: "item-ui-orphan", questions: [] },
    });
    assert.deepEqual(f8Replies[2], { id: 79, result: { answers: {} } });

    // R2-1: Secret requestUserInput sets inputSecret=true so ApprovalCard masks input via password field
    (f8Codex as unknown as {
      handleServerRequest: (id: number, method: string, params: Record<string, unknown>) => void;
    }).handleServerRequest(80, "item/tool/requestUserInput", {
      itemId: "item-ui-secret",
      questions: [{ id: "api_key", header: "Token", question: "Enter secret", isSecret: true, isOther: true, options: null }],
    });
    assert.equal(f8Codex.snapshot.pendingApprovals[0]?.inputSecret, true);

    // F9: resolveExecutable & buildCanonicalSpawnEnv canonicalize relative PATH entries so workspace launches find env shims
    const f9Base = makeTempDir("kanshan-f9-relpath-");
    const prevCwd = process.cwd();
    const prevRelPath = process.env.PATH;
    try {
      const relBin = path.join(f9Base, "relbin");
      fs.mkdirSync(relBin, { recursive: true });
      fs.writeFileSync(path.join(relBin, "reltool"), "#!/bin/sh\necho ok\n", { mode: 0o755 });
      process.chdir(f9Base);
      process.env.PATH = "./relbin";
      const found = resolveExecutable("reltool");
      assert.ok(found && path.isAbsolute(found), `Expected absolute path for relative PATH entry, got ${found} (F9)`);
      assert.equal(fs.realpathSync(found), fs.realpathSync(path.join(relBin, "reltool")));
      const canonEnv = buildCanonicalSpawnEnv({ PATH: `./relbin${path.delimiter}/usr/bin` }, f9Base);
      const canonParts = String(canonEnv.PATH || "").split(path.delimiter);
      assert.ok(path.isAbsolute(canonParts[0]), `Expected canonicalized PATH entry, got ${canonParts[0]} (F9)`);
      assert.equal(fs.realpathSync(canonParts[0]), fs.realpathSync(relBin));
    } finally {
      process.chdir(prevCwd);
      process.env.PATH = prevRelPath;
      fs.rmSync(f9Base, { recursive: true, force: true });
    }

    // F10: Expanded 512 KiB head read preserves full rawHeadSlice so cwd past 64 KiB is still recovered
    // Fixture MUST exceed file-slice.ts's 192 KiB whole-file shortcut so the bounded head-expansion branch is actually exercised
    const f10Dir = makeTempDir("kanshan-f10-head-");
    try {
      const f10File = path.join(f10Dir, "big-head.jsonl");
      const hugeRecord = JSON.stringify({
        type: "session",
        padding: "P".repeat(90 * 1024),
        cwd: "/opt/repos/past-64k-project",
      });
      fs.writeFileSync(f10File, `${hugeRecord}\n${"{\"t\":1}\n".repeat(25_000)}`, "utf8");
      assert.ok(
        fs.statSync(f10File).size > 256 * 1024,
        "F10 fixture must exceed the 192 KiB whole-file shortcut threshold",
      );
      const sliced = readBoundedHeadAndTailLines(f10File, {
        headBytes: 32 * 1024,
        tailBytes: 32 * 1024,
        maxHeadLines: 8,
        maxTailLines: 8,
      });
      assert.equal(
        extractJsonStringField(sliced.rawHeadSlice, "cwd"),
        "/opt/repos/past-64k-project",
        "rawHeadSlice truncated cwd past 64 KiB despite expanded head read (F10)",
      );
    } finally {
      fs.rmSync(f10Dir, { recursive: true, force: true });
    }

    // F11: Antigravity excludes managed/retired conversations BEFORE slicing to limit
    const f11Home = makeTempDir("kanshan-f11-agy-");
    const prevHome = process.env.HOME;
    try {
      process.env.HOME = f11Home;
      const brainDir = path.join(f11Home, ".gemini", "antigravity", "brain");
      const now = Date.now();
      const makeConv = (id: string, ageMs: number) => {
        const logDir = path.join(brainDir, id, ".system_generated", "logs");
        fs.mkdirSync(logDir, { recursive: true });
        const fp = path.join(logDir, "transcript.jsonl");
        fs.writeFileSync(fp, `${JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini" })}\n`);
        const t = (now - ageMs) / 1000;
        fs.utimesSync(fp, t, t);
      };
      makeConv("conv-excluded-1", 1000);
      makeConv("conv-excluded-2", 2000);
      makeConv("conv-passive-3", 3000);
      const agySnap = createProcessSnapshot(["9001 1 ?? /Applications/Antigravity.app/Contents/MacOS/Antigravity"]);
      const agyFound = collectAntigravitySessions(
        now,
        2,
        agySnap,
        new Set(["conv-excluded-1", "conv-excluded-2"]),
      );
      assert.equal(agyFound.length, 1, "Excluded Antigravity sessions hid eligible passive session (F11)");
      assert.equal(agyFound[0].sessionId, "agy:conv-passive-3");
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      fs.rmSync(f11Home, { recursive: true, force: true });
    }

    // F14: localizeTheme preserves bookstore theme flavor and English-authored custom copy entries
    const bookstoreTheme = synthesizeThemeFromPrompt("旧书房");
    const enBookstore = localizeTheme(bookstoreTheme, "en");
    assert.match(enBookstore.copyMap.working, /manuscript/i);
    assert.match(enBookstore.character.breakItemLabel, /tea/i);
    const mixedCustom = {
      ...bookstoreTheme,
      id: "custom-mixed-1",
      copyMap: { ...bookstoreTheme.copyMap, working: "Drafting custom English notes" },
      pokeLines: ["Custom English poke line", "中文彩蛋台词"],
    };
    const enMixed = localizeTheme(mixedCustom, "en");
    assert.equal(enMixed.copyMap.working, "Drafting custom English notes");
    assert.equal(enMixed.pokeLines[0], "Custom English poke line");
    assert.ok(!/[\u4e00-\u9fff]/.test(enMixed.pokeLines[1]));
  });

  it("closes fresh Round 1 findings F1–F7 with deterministic regressions", async () => {
    // F1: Workspace basename, managed tool labels, and passive model labels never truncate BEFORE pairing-token redaction
    const f1Token = "a1b2c3d4e5f60718293a4b5c6d7e8f901234"; // 36-char synthetic pairing token
    assert.equal(f1Token.length, 36);
    const f1Mgr = new ManagedRuntimeManager();
    const f1Host = new CodexAppServerHost();
    const f1Driver = new CodexManagedSession(
      f1Host,
      {
        provider: "codex",
        cwd: `/tmp/ws-${f1Token}`,
        prompt: "inspect workspace",
        permissionMode: "ask",
      },
      `feat/${f1Token}`,
      { onUpdate: () => {} },
      () => undefined,
    );
    f1Driver.snapshot.model = `gpt5-${f1Token}`;
    f1Driver.snapshot.messages.push({
      id: "tool-1",
      role: "tool",
      toolName: `mcp_${f1Token}`,
      text: "ok",
      toolStatus: "completed",
      timestamp: Date.now(),
    });
    (f1Mgr as unknown as { drivers: Map<string, unknown> }).drivers.set(f1Driver.snapshot.sessionId, f1Driver);
    // Project WITHOUT passing token, then sanitize at outbound boundary with token -> zero prefix/suffix leak!
    const f1Projected = f1Mgr.toRedactedKanshanSessions();
    assert.equal(f1Projected.length, 1);
    const f1Outbound = sanitizeSessionForPublicSync(f1Projected[0], { authTokens: [f1Token] });
    const f1Dump = JSON.stringify(f1Outbound);
    assert.ok(!f1Dump.includes(f1Token.slice(0, 12)), `Outbound sync leaked pairing token prefix: ${f1Dump} (F1)`);
    assert.ok(!f1Dump.includes(f1Token.slice(-12)), `Outbound sync leaked pairing token suffix: ${f1Dump} (F1)`);
    assert.ok(f1Outbound.projectName.includes("口令已脱敏"), `Expected redacted projectName: ${f1Outbound.projectName}`);
    assert.ok(f1Outbound.model?.includes("口令已脱敏"), `Expected redacted model: ${f1Outbound.model}`);
    assert.ok(
      f1Outbound.recentSteps?.[0]?.label.includes("口令已脱敏"),
      `Expected redacted tool label: ${f1Outbound.recentSteps?.[0]?.label}`,
    );

    // Passive Codex model + cwd basename containing 36-char token also survive untruncated into outbound scrubber
    const f1CodexHome = makeTempDir("kanshan-f1-codex-");
    const f1WsDir = path.join(f1CodexHome, `proj-${f1Token}`);
    fs.mkdirSync(f1WsDir, { recursive: true });
    const prevCodexHomeF1 = process.env.CODEX_HOME;
    process.env.CODEX_HOME = f1CodexHome;
    try {
      const nowF1 = Date.now();
      const dbF1 = new DatabaseSync(path.join(f1CodexHome, "state_5.sqlite"));
      dbF1.exec(`CREATE TABLE threads (
        id TEXT PRIMARY KEY, title TEXT, cwd TEXT, tokens_used INTEGER,
        updated_at_ms INTEGER, created_at_ms INTEGER, model TEXT,
        rollout_path TEXT, git_branch TEXT, originator TEXT, source TEXT, archived INTEGER DEFAULT 0, updated_at INTEGER
      )`);
      dbF1
        .prepare(
          `INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        )
        .run("f1-passive-thread", "secret", f1WsDir, 100, nowF1 - 1000, nowF1 - 2000, `custom-${f1Token}`, null, null, "codex_cli_rs", "cli", Math.floor(nowF1 / 1000));
      dbF1.close();
      const passiveFound = collectCodexSessions(nowF1, 2, null);
      assert.equal(passiveFound.length, 1);
      const passiveOutbound = sanitizeSessionForPublicSync(passiveFound[0], { authTokens: [f1Token] });
      const passiveDump = JSON.stringify(passiveOutbound);
      assert.ok(!passiveDump.includes(f1Token.slice(0, 12)), `Passive Codex leaked token prefix: ${passiveDump} (F1)`);
      assert.ok(!passiveDump.includes(f1Token.slice(-12)), `Passive Codex leaked token suffix: ${passiveDump} (F1)`);
    } finally {
      if (prevCodexHomeF1 === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHomeF1;
      fs.rmSync(f1CodexHome, { recursive: true, force: true });
    }

    // F2: Windows and POSIX UNC paths in custom watcher labels are scrubbed from summary, title, steps, and localHints
    const f2WatchDir = makeTempDir("kanshan-f2-unc-");
    try {
      const logFile = path.join(f2WatchDir, "run.log");
      fs.writeFileSync(logFile, "active\n");
      const nowF2 = Date.now();
      const uncRules = loadCustomWatchRules(
        ["--watch", `\\\\fileserver\\privshare\\logs=${f2WatchDir}`],
        f2WatchDir,
      );
      const uncPosixRules = loadCustomWatchRules(
        ["--watch", `//nasbox/teamshare/drop=${f2WatchDir}`],
        f2WatchDir,
      );
      const winCollected = collectGenericDirectorySessions(nowF2, uncRules, false, 60_000, null);
      const posixCollected = collectGenericDirectorySessions(nowF2, uncPosixRules, false, 60_000, null);
      assert.equal(winCollected.length, 1);
      assert.equal(posixCollected.length, 1);
      const winOut = sanitizeSessionForPublicSync(winCollected[0]);
      const posixOut = sanitizeSessionForPublicSync(posixCollected[0]);
      const winDump = JSON.stringify(winOut);
      const posixDump = JSON.stringify(posixOut);
      assert.ok(!winDump.includes("fileserver") && !winDump.includes("privshare"), `Win UNC leaked: ${winDump} (F2)`);
      assert.ok(!posixDump.includes("nasbox") && !posixDump.includes("teamshare"), `POSIX UNC leaked: ${posixDump} (F2)`);
      assert.match(winOut.summary, /本地路径已脱敏/);
      assert.match(String(winOut.localHints?.appLabel || ""), /本地路径已脱敏/);
      assert.match(posixOut.summary, /本地路径已脱敏/);
      assert.match(String(posixOut.localHints?.appLabel || ""), /本地路径已脱敏/);
      // Ensure standard https:// URLs remain intact
      const httpsOut = sanitizeSessionForPublicSync({
        ...winCollected[0],
        summary: "Connected to https://agentpet.4dgames.space/room/demo cleanly",
      });
      assert.ok(httpsOut.summary.includes("https://agentpet.4dgames.space/room/demo"));
    } finally {
      fs.rmSync(f2WatchDir, { recursive: true, force: true });
    }

    // F3: Codex read-only mode uses approvalPolicy "never" and auto-declines any file-write / command / permission request
    const f3Calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const f3Replies: Array<{ id: string | number; result: Record<string, unknown> }> = [];
    const f3Host = new CodexAppServerHost();
    f3Host.ensureStarted = async () => {};
    f3Host.request = async (method, params) => {
      f3Calls.push({ method, params });
      if (method === "thread/start") return { thread: { id: "ro-thread-1", model: "gpt-5" } };
      if (method === "turn/start") return { turn: { id: "ro-turn-1" } };
      return {};
    };
    f3Host.reply = (id, result) => {
      f3Replies.push({ id, result });
      return true;
    };
    const f3Session = new CodexManagedSession(
      f3Host,
      { provider: "codex", cwd: process.cwd(), prompt: "audit only", permissionMode: "read-only" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    await f3Session.start("audit only");
    assert.equal(f3Calls[0]?.params.sandbox, "read-only");
    assert.equal(f3Calls[0]?.params.approvalPolicy, "never");
    assert.equal(f3Calls[1]?.params.approvalPolicy, "never");
    const f3Internal = f3Session as unknown as {
      handleServerRequest: (id: number, m: string, p: Record<string, unknown>) => void;
    };
    f3Internal.handleServerRequest(101, "item/fileChange/requestApproval", {
      threadId: "ro-thread-1",
      reason: "modify README.md",
      availableDecisions: ["accept", "decline"],
    });
    f3Internal.handleServerRequest(102, "item/permissions/requestApproval", {
      threadId: "ro-thread-1",
      reason: "grant write outside workspace",
    });
    f3Internal.handleServerRequest(103, "applyPatchApproval", {
      threadId: "ro-thread-1",
      reason: "legacy patch",
    });
    assert.equal(f3Session.snapshot.pendingApprovals.length, 0, "Read-only Codex must never surface write/escalation approval cards (F3)");
    assert.notEqual(f3Session.snapshot.state, "needs_action");
    assert.deepEqual(f3Replies.find((r) => r.id === 101)?.result, { decision: "decline" });
    assert.deepEqual(f3Replies.find((r) => r.id === 102)?.result, { scope: "turn", permissions: {} });
    assert.ok(
      typeof (f3Replies.find((r) => r.id === 103)?.result.decision as Record<string, unknown> | undefined)?.denied === "object",
      "Legacy applyPatchApproval must reply with DeniedReviewDecision in read-only mode (F3)",
    );

    // F4: After a turn/start timeout with no turnId, graceful close refuses to unsubscribe/remove session until turnId or completion arrives
    const f4Calls: string[] = [];
    const f4Host = new CodexAppServerHost();
    f4Host.ensureStarted = async () => {};
    f4Host.request = async (method, params) => {
      f4Calls.push(`${method}:${String(params.turnId ?? "")}`);
      if (method === "thread/start") return { thread: { id: "f4-thread-1", model: "gpt-5" } };
      if (method === "turn/start") throw new Error("Codex RPC 超时：turn/start");
      return {};
    };
    const f4Mgr = new ManagedRuntimeManager();
    const f4Session = new CodexManagedSession(
      f4Host,
      { provider: "codex", cwd: process.cwd(), prompt: "", permissionMode: "ask" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    await f4Session.start("");
    (f4Mgr as unknown as { drivers: Map<string, unknown> }).drivers.set(f4Session.snapshot.sessionId, f4Session);
    await assert.rejects(() => f4Session.sendMessage("long turn"), /超时/);
    assert.equal(f4Session.snapshot.canInterrupt, true, "Stop control must remain enabled after ambiguous turn/start timeout (F4)");
    const blockedClose = await f4Mgr.closeSession(f4Session.snapshot.sessionId);
    assert.equal(blockedClose.ok, false, "Graceful close must fail instead of unsubscribing an unconfirmed timed-out turn (F4)");
    assert.ok(!f4Calls.some((c) => c.startsWith("thread/unsubscribe")), "Must not unsubscribe while turn may still run (F4)");
    assert.equal(f4Mgr.listSnapshots().length, 1, "Session must stay registered so user keeps Stop/Close controls (F4)");
    // Once turn/started delivers the real turnId, graceful close cleanly interrupts that turn and unsubscribes
    (f4Session as unknown as {
      handleNotification: (m: string, p: Record<string, unknown>) => void;
    }).handleNotification("turn/started", { threadId: "f4-thread-1", turn: { id: "late-turn-42" } });
    const finalClose = await f4Mgr.closeSession(f4Session.snapshot.sessionId);
    assert.equal(finalClose.ok, true);
    assert.ok(f4Calls.includes("turn/interrupt:late-turn-42"));
    assert.ok(f4Calls.includes("thread/unsubscribe:"));

    // F5: All three managed drivers (Claude, Pi, Codex) keep the pending approval and return ok:false when stdin write fails
    let resolvedCount = 0;
    const onResolved = () => {
      resolvedCount += 1;
    };
    const deadStdin = { destroyed: true, writableEnded: true, writable: false, write: () => false };

    // 5a: Claude (StreamJsonManagedSession)
    const f5Claude = new StreamJsonManagedSession(
      "claude-code",
      { provider: "claude-code", cwd: process.cwd(), prompt: "hi", permissionMode: "ask" },
      "main",
      { onUpdate: () => {}, onApprovalResolved: onResolved },
      () => undefined,
    );
    (f5Claude as unknown as { proc: unknown }).proc = { stdin: deadStdin };
    (f5Claude as unknown as { handleEvent: (ev: Record<string, unknown>) => void }).handleEvent({
      type: "control_request",
      request_id: "req-cc-1",
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } },
    });
    assert.equal(f5Claude.snapshot.pendingApprovals.length, 1);
    const f5CcRes = await f5Claude.respondApproval(f5Claude.snapshot.pendingApprovals[0].id, "allow");
    assert.equal(f5CcRes.ok, false, "Claude approval must fail when stdin is unwritable (F5)");
    assert.equal(f5Claude.snapshot.pendingApprovals.length, 1, "Claude must retain pending approval on write failure (F5)");

    // 5b: Pi (PiManagedSession)
    const f5Pi = new PiManagedSession(
      { provider: "pi-durable", cwd: process.cwd(), prompt: "hi", permissionMode: "host-write" },
      "main",
      { onUpdate: () => {}, onApprovalResolved: onResolved },
      () => undefined,
    );
    (f5Pi as unknown as { proc: unknown }).proc = { stdin: deadStdin };
    f5Pi.handleEvent({
      type: "extension_ui_request",
      id: "ui-pi-1",
      method: "confirm",
      title: "Continue?",
      message: "Run check",
    });
    assert.equal(f5Pi.snapshot.pendingApprovals.length, 1);
    const f5PiRes = await f5Pi.respondApproval(f5Pi.snapshot.pendingApprovals[0].id, "yes");
    assert.equal(f5PiRes.ok, false, "Pi approval must fail when stdin is unwritable (F5)");
    assert.equal(f5Pi.snapshot.pendingApprovals.length, 1, "Pi must retain pending approval on write failure (F5)");

    // 5c: Codex (CodexManagedSession)
    const f5CodexHost = new CodexAppServerHost();
    f5CodexHost.reply = () => false;
    const f5Codex = new CodexManagedSession(
      f5CodexHost,
      { provider: "codex", cwd: process.cwd(), prompt: "hi", permissionMode: "ask" },
      "main",
      { onUpdate: () => {}, onApprovalResolved: onResolved },
      () => undefined,
    );
    (f5Codex as unknown as {
      handleServerRequest: (id: number, m: string, p: Record<string, unknown>) => void;
    }).handleServerRequest(888, "item/fileChange/requestApproval", {
      threadId: "thr-f5",
      reason: "edit file",
      availableDecisions: ["accept", "decline"],
    });
    assert.equal(f5Codex.snapshot.pendingApprovals.length, 1);
    const f5CxRes = await f5Codex.respondApproval(f5Codex.snapshot.pendingApprovals[0].id, "accept");
    assert.equal(f5CxRes.ok, false, "Codex approval must fail when host.reply returns false (F5)");
    assert.equal(f5Codex.snapshot.pendingApprovals.length, 1, "Codex must retain pending approval on write failure (F5)");
    assert.equal(resolvedCount, 0, "Failed approval writes must not emit onApprovalResolved (F5)");

    // F6: Both Stop buttons in SessionInspector route through handleInterruptManaged and display failure diagnostics
    const inspectorSrc = fs.readFileSync(
      path.resolve(process.cwd(), "web/src/components/SessionInspector.tsx"),
      "utf8",
    );
    const directInterruptCalls = inspectorSrc.match(/onClick=\{\(\) => localBridge\.interruptManagedSession/g) ?? [];
    assert.equal(directInterruptCalls.length, 0, "Stop buttons must not discard interruptManagedSession results (F6)");
    const wiredStopButtons = inspectorSrc.match(/onClick=\{handleInterruptManaged\}/g) ?? [];
    assert.equal(wiredStopButtons.length, 2, "Both header and composer Stop buttons must call handleInterruptManaged (F6)");
    assert.ok(
      inspectorSrc.includes("!res.ok") &&
        inspectorSrc.includes("setJumpFeedback(res.message || copy.bridgeErrInterruptFail)"),
      "handleInterruptManaged must surface failed interrupt diagnostics into jumpFeedback (F6)",
    );

    // F7: Partial Codex CLI CWD resolution (1 of 2 live processes resolved) must not drop the second process's fresh session
    const f7Home = makeTempDir("kanshan-f7-codex-");
    const f7DirA = makeTempDir("kanshan-f7-dirA-");
    const f7DirB = makeTempDir("kanshan-f7-dirB-");
    const prevCodexHomeF7 = process.env.CODEX_HOME;
    process.env.CODEX_HOME = f7Home;
    try {
      const nowF7 = Date.now();
      const dbF7 = new DatabaseSync(path.join(f7Home, "state_5.sqlite"));
      dbF7.exec(`CREATE TABLE threads (
        id TEXT PRIMARY KEY, title TEXT, cwd TEXT, tokens_used INTEGER,
        updated_at_ms INTEGER, created_at_ms INTEGER, model TEXT,
        rollout_path TEXT, git_branch TEXT, originator TEXT, source TEXT, archived INTEGER DEFAULT 0, updated_at INTEGER
      )`);
      const ins = dbF7.prepare(`INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`);
      ins.run("f7-thread-a", "A", f7DirA, 100, nowF7 - 2000, nowF7 - 5000, "gpt-5", null, "main", "codex_cli_rs", "cli", Math.floor(nowF7 / 1000));
      ins.run("f7-thread-b", "B", f7DirB, 100, nowF7 - 1000, nowF7 - 4000, "gpt-5", null, "main", "codex_cli_rs", "cli", Math.floor(nowF7 / 1000));
      dbF7.close();

      // 2 live CLI processes, ONLY pid 7001 has a resolved CWD -> BOTH fresh sessions must be returned (F7)
      const partialSnap = createProcessSnapshot(
        [
          "7001 1 ttys001 codex",
          "7002 1 ttys002 codex",
        ],
        new Map([[7001, f7DirA]]),
      );
      const partialFound = collectCodexSessions(nowF7, 4, partialSnap);
      assert.equal(partialFound.length, 2, `Partial CWD resolution dropped second live CLI session: ${partialFound.map((s) => s.sessionId).join(",")} (F7)`);
      assert.ok(partialFound.some((s) => s.sessionId === "codex:f7-thread-a"));
      assert.ok(partialFound.some((s) => s.sessionId === "codex:f7-thread-b"));

      // Sanity check: when ALL live CLI processes have resolved CWDs (1 of 1), unrelated dirB is still excluded
      const exhaustiveSnap = createProcessSnapshot(
        ["7001 1 ttys001 codex"],
        new Map([[7001, f7DirA]]),
      );
      const exhaustiveFound = collectCodexSessions(nowF7, 4, exhaustiveSnap);
      assert.equal(exhaustiveFound.length, 1);
      assert.equal(exhaustiveFound[0].sessionId, "codex:f7-thread-a");
    } finally {
      if (prevCodexHomeF7 === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHomeF7;
      fs.rmSync(f7Home, { recursive: true, force: true });
      fs.rmSync(f7DirA, { recursive: true, force: true });
      fs.rmSync(f7DirB, { recursive: true, force: true });
    }
  });

  it("closes Round 2 findings F1, F2, F4, F5 and regressions R2-1..R2-5 deterministically", async () => {
    // 1. F1 (Claude transcript head > 60 lines + 128-char long token in custom watcher label)
    const token36 = "f1e2d3c4b5a69788796a5b4c3d2e1f0a1234";
    const claudeHome = makeTempDir("kanshan-r2-f1-cc-");
    const prevHomeCc = process.env.HOME;
    try {
      process.env.HOME = claudeHome;
      const projDir = path.join(claudeHome, ".claude", "projects", "-tmp-proj");
      fs.mkdirSync(projDir, { recursive: true });
      const wsDir = path.join(claudeHome, `project-${token36}`);
      fs.mkdirSync(wsDir, { recursive: true });
      const lines = [
        JSON.stringify({ sessionId: "cc-head-tok-1", cwd: wsDir, timestamp: new Date().toISOString() }),
      ];
      for (let i = 0; i < 70; i++) {
        lines.push(JSON.stringify({ type: "metadata", idx: i, timestamp: new Date().toISOString() }));
      }
      fs.writeFileSync(path.join(projDir, "cc-head-tok-1.jsonl"), `${lines.join("\n")}\n`);
      const ccSessions = collectClaudeCodeSessions(Date.now(), 2, null);
      assert.equal(ccSessions.length, 1);
      const ccOut = sanitizeSessionForPublicSync(ccSessions[0], { authTokens: [token36] });
      const ccDump = JSON.stringify(ccOut);
      assert.ok(!ccDump.includes(token36.slice(0, 12)), `Claude head-cwd leaked token prefix: ${ccDump} (F1)`);
      assert.ok(!ccDump.includes(token36.slice(-12)), `Claude head-cwd leaked token suffix: ${ccDump} (F1)`);
    } finally {
      if (prevHomeCc === undefined) delete process.env.HOME;
      else process.env.HOME = prevHomeCc;
      fs.rmSync(claudeHome, { recursive: true, force: true });
    }

    // F1 (128-char supported pairing token in long custom watcher label) + R2-3 (stable sessionId hash!)
    const longWatchDir = makeTempDir("kanshan-r2-f1-watch-");
    try {
      const logFp = path.join(longWatchDir, "run.log");
      fs.writeFileSync(logFp, "ok\n");
      const token128 = "T".repeat(128).replace(/^T{8}/, "LongTok1").replace(/T{8}$/, "EndTok99");
      assert.equal(token128.length, 128);
      const longLabel = `${"prefix-watcher-label-".repeat(4)}${token128}`;
      const rules = loadCustomWatchRules(["--watch", `${longLabel}=${longWatchDir}`], longWatchDir);
      const sessions = collectGenericDirectorySessions(Date.now(), rules, false, 60_000, null);
      assert.equal(sessions.length, 1);
      const sanitizedLong = sanitizeSessionForPublicSync(sessions[0], { authTokens: [token128] });
      const longDump = JSON.stringify(sanitizedLong);
      assert.ok(!longDump.includes("LongTok1") && !longDump.includes("EndTok99"), `128-char token leaked in watcher: ${longDump} (F1)`);

      // R2-3: Unchanged watcher with label > 24 chars keeps EXACT Round-1 sessionId hash based on redactText(name, 24)
      const stableLabel = "My Super Long Custom Watcher Label Exceeding 24 Chars";
      const stableRules = loadCustomWatchRules(["--watch", `${stableLabel}=${longWatchDir}`], longWatchDir);
      const stableSessions = collectGenericDirectorySessions(Date.now(), stableRules, false, 60_000, null);
      assert.equal(stableSessions.length, 1);
      const expectedR1Hash = crypto
        .createHash("sha256")
        .update(`${redactText(stableLabel, 24)}\0${logFp}`)
        .digest("hex")
        .slice(0, 16);
      assert.equal(
        stableSessions[0].sessionId,
        `custom-${expectedR1Hash}`,
        "Long watcher label must preserve backward-compatible Round 1 sessionId hash (R2-3)",
      );
    } finally {
      fs.rmSync(longWatchDir, { recursive: true, force: true });
    }

    // 2. F2: Windows and POSIX UNC paths WITH SPACES in share names / subdirs are scrubbed completely
    const uncSpaceDir = makeTempDir("kanshan-r2-f2-uncspace-");
    try {
      fs.writeFileSync(path.join(uncSpaceDir, "activity.log"), "ok\n");
      const nowUnc = Date.now();
      const winSpaceRules = loadCustomWatchRules(
        ["--watch", `\\\\fileserver\\Demo Share\\fixture.log=${uncSpaceDir}`],
        uncSpaceDir,
      );
      const posixSpaceRules = loadCustomWatchRules(
        ["--watch", `//fileserver/Demo Share/fixture.log=${uncSpaceDir}`],
        uncSpaceDir,
      );
      const winSess = collectGenericDirectorySessions(nowUnc, winSpaceRules, false, 60_000, null);
      const posixSess = collectGenericDirectorySessions(nowUnc, posixSpaceRules, false, 60_000, null);
      assert.equal(winSess.length, 1);
      assert.equal(posixSess.length, 1);
      const winOut = sanitizeSessionForPublicSync(winSess[0]);
      const posixOut = sanitizeSessionForPublicSync(posixSess[0]);
      const winDump = JSON.stringify(winOut);
      const posixDump = JSON.stringify(posixOut);
      assert.ok(
        !winDump.includes("fileserver") && !winDump.includes("Share") && !winDump.includes("fixture.log"),
        `Windows space UNC leaked: ${winDump} (F2)`,
      );
      assert.ok(
        !posixDump.includes("fileserver") && !posixDump.includes("Share") && !posixDump.includes("fixture.log"),
        `POSIX space UNC leaked: ${posixDump} (F2)`,
      );
      // Verify wrapper punctuation and https:// URLs stay intact
      const wrappedOut = sanitizeSessionForPublicSync({
        ...winSess[0],
        summary: "Watch (//fileserver/Demo Share/fixture.log) ok and https://agentpet.4dgames.space/room/demo",
      });
      assert.ok(wrappedOut.summary.includes("([本地路径已脱敏]) ok"));
      assert.ok(wrappedOut.summary.includes("https://agentpet.4dgames.space/room/demo"));
    } finally {
      fs.rmSync(uncSpaceDir, { recursive: true, force: true });
    }

    // 3. R2-1: Overlapping env short prefix token + longer CLI token in passive Codex workspace basename -> zero suffix leak
    const r21Home = makeTempDir("kanshan-r2-1-codex-");
    const longCliToken = "overlap_secret_prefix_01_suffix99"; // 33 chars
    const shortEnvPrefix = longCliToken.slice(0, 16); // 16 chars
    const r21WsDir = path.join(r21Home, longCliToken);
    fs.mkdirSync(r21WsDir, { recursive: true });
    const prevCodexHomeR21 = process.env.CODEX_HOME;
    const prevEnvTokenR21 = process.env.KANSHAN_BRIDGE_TOKEN;
    process.env.CODEX_HOME = r21Home;
    process.env.KANSHAN_BRIDGE_TOKEN = shortEnvPrefix;
    try {
      const nowR21 = Date.now();
      const dbR21 = new DatabaseSync(path.join(r21Home, "state_5.sqlite"));
      dbR21.exec(`CREATE TABLE threads (
        id TEXT PRIMARY KEY, title TEXT, cwd TEXT, tokens_used INTEGER,
        updated_at_ms INTEGER, created_at_ms INTEGER, model TEXT,
        rollout_path TEXT, git_branch TEXT, originator TEXT, source TEXT, archived INTEGER DEFAULT 0, updated_at INTEGER
      )`);
      dbR21
        .prepare(`INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`)
        .run("r21-thr", "title", r21WsDir, 50, nowR21 - 500, nowR21 - 1000, "gpt-5", null, "main", "codex_cli_rs", "cli", Math.floor(nowR21 / 1000));
      dbR21.close();
      const collectedR21 = collectCodexSessions(nowR21, 2, null);
      assert.equal(collectedR21.length, 1);
      const outR21 = sanitizeSessionForPublicSync(collectedR21[0], { authToken: longCliToken });
      const dumpR21 = JSON.stringify(outR21);
      assert.ok(
        !dumpR21.includes("suffix99") && !dumpR21.includes("prefix_01"),
        `Passive Codex leaked suffix of longer CLI token when env held shorter prefix: ${dumpR21} (R2-1)`,
      );
    } finally {
      if (prevCodexHomeR21 === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHomeR21;
      if (prevEnvTokenR21 === undefined) delete process.env.KANSHAN_BRIDGE_TOKEN;
      else process.env.KANSHAN_BRIDGE_TOKEN = prevEnvTokenR21;
      fs.rmSync(r21Home, { recursive: true, force: true });
    }

    // 4. F4a: Earlier turn's turn/completed MUST NOT clear unconfirmed guard for a pending/timed-out follow-up
    const f4aCalls: string[] = [];
    let rejectFollowup!: (err: Error) => void;
    let turnStartSeq = 0;
    const f4aHost = new CodexAppServerHost();
    f4aHost.ensureStarted = async () => {};
    f4aHost.request = (method, params) => {
      f4aCalls.push(`${method}:${String(params.turnId ?? "")}`);
      if (method === "thread/start") return Promise.resolve({ thread: { id: "f4a-thr", model: "gpt-5" } });
      if (method === "turn/start") {
        turnStartSeq += 1;
        if (turnStartSeq === 1) return Promise.resolve({ turn: { id: "turn-first" } });
        return new Promise((_resolve, reject) => {
          rejectFollowup = reject;
        });
      }
      return Promise.resolve({});
    };
    const f4aSession = new CodexManagedSession(
      f4aHost,
      { provider: "codex", cwd: process.cwd(), prompt: "first", permissionMode: "ask" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    await f4aSession.start("first");
    assert.equal(f4aSession.snapshot.activeTurnId, "turn-first");
    const followupPromise = f4aSession.sendMessage("second").catch(() => "timed_out");
    // Earlier turn completes while follow-up is still pending!
    (f4aSession as unknown as { handleNotification: (m: string, p: Record<string, unknown>) => void }).handleNotification(
      "turn/completed",
      { threadId: "f4a-thr", turn: { id: "turn-first", status: "completed" } },
    );
    // Now follow-up times out without returning its turnId
    rejectFollowup(new Error("Codex RPC 超时：turn/start"));
    assert.equal(await followupPromise, "timed_out");
    assert.equal(f4aSession.snapshot.canInterrupt, true, "Earlier turn/completed must not clear Stop for timed-out follow-up (F4)");
    await assert.rejects(
      () => f4aSession.close({ force: false }),
      /turnId/,
      "Graceful close must refuse to unsubscribe when follow-up timed out after earlier turn completed (F4)",
    );
    assert.ok(!f4aCalls.some((c) => c.startsWith("thread/unsubscribe")), "Must not unsubscribe on failed graceful close (F4)");

    // F4b: Initial prompt timeout inside ManagedRuntimeManager.startSession retains the live session instead of force-closing it
    const f4bBinDir = makeTempDir("kanshan-r2-f4b-bin-");
    const prevPathF4b = process.env.PATH;
    try {
      const fakeCodexPath = path.join(f4bBinDir, "codex");
      fs.writeFileSync(
        fakeCodexPath,
        `#!/usr/bin/env node
const readline = require("node:readline");
if (process.argv.includes("--help") || process.argv.includes("--version")) {
  console.log("codex app-server");
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  try {
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { serverInfo: { name: "fake-codex" } } }) + "\\n");
    }
  } catch {}
});
`,
        { mode: 0o755 },
      );
      process.env.PATH = `${f4bBinDir}${path.delimiter}${prevPathF4b ?? ""}`;
      clearProviderProbeCache();
      await probeManagedProvidersAsync(true);
      const f4bMgr = new ManagedRuntimeManager();
      const f4bHost = (f4bMgr as unknown as { codexHost: CodexAppServerHost }).codexHost;
      const f4bCalls: string[] = [];
      f4bHost.ensureStarted = async () => {};
      f4bHost.request = async (method) => {
        f4bCalls.push(method);
        if (method === "thread/start") return { thread: { id: "f4b-init-thr", model: "gpt-5" } };
        if (method === "turn/start") throw new Error("Codex RPC 超时：turn/start");
        return {};
      };
      await assert.rejects(
        () =>
          f4bMgr.startSession({
            provider: "codex",
            cwd: process.cwd(),
            prompt: "initial slow turn",
            permissionMode: "ask",
          }),
        /超时/,
      );
      assert.equal(f4bMgr.listSnapshots().length, 1, "Initial turn/start timeout must keep live Codex session registered (F4)");
      assert.equal(f4bMgr.listSnapshots()[0].canInterrupt, true);
      assert.ok(!f4bCalls.includes("thread/unsubscribe"), "Must not force-unsubscribe live initial thread on timeout (F4)");
      await f4bMgr.shutdown();
    } finally {
      if (prevPathF4b === undefined) delete process.env.PATH;
      else process.env.PATH = prevPathF4b;
      clearProviderProbeCache();
      fs.rmSync(f4bBinDir, { recursive: true, force: true });
    }

    // 5. F5: Async Writable stream errors (EPIPE via callback) prevent false approval success across Claude, Pi, and Codex
    const makeAsyncFailingStdin = () =>
      new Writable({
        write(_chunk, _enc, cb) {
          setTimeout(() => cb(new Error("EPIPE async write failure")), 12);
        },
      });
    let f5Resolved = 0;
    const f5OnResolved = () => {
      f5Resolved += 1;
    };

    const f5Cc = new StreamJsonManagedSession(
      "claude-code",
      { provider: "claude-code", cwd: process.cwd(), prompt: "hi", permissionMode: "ask" },
      "main",
      { onUpdate: () => {}, onApprovalResolved: f5OnResolved },
      () => undefined,
    );
    (f5Cc as unknown as { proc: unknown }).proc = { stdin: makeAsyncFailingStdin() };
    (f5Cc as unknown as { handleEvent: (ev: Record<string, unknown>) => void }).handleEvent({
      type: "control_request",
      request_id: "req-async-cc",
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo hi" } },
    });
    const ccAsyncRes = await f5Cc.respondApproval(f5Cc.snapshot.pendingApprovals[0].id, "allow");
    assert.equal(ccAsyncRes.ok, false, "Claude approval must await async Writable error and return ok:false (F5)");
    assert.equal(f5Cc.snapshot.pendingApprovals.length, 1);

    const f5PiAsync = new PiManagedSession(
      { provider: "pi-durable", cwd: process.cwd(), prompt: "hi", permissionMode: "host-write" },
      "main",
      { onUpdate: () => {}, onApprovalResolved: f5OnResolved },
      () => undefined,
    );
    (f5PiAsync as unknown as { proc: unknown }).proc = { stdin: makeAsyncFailingStdin() };
    f5PiAsync.handleEvent({
      type: "extension_ui_request",
      id: "ui-async-pi",
      method: "confirm",
      title: "Confirm",
      message: "Proceed?",
    });
    const piAsyncRes = await f5PiAsync.respondApproval(f5PiAsync.snapshot.pendingApprovals[0].id, "yes");
    assert.equal(piAsyncRes.ok, false, "Pi approval must await async Writable error and return ok:false (F5)");
    assert.equal(f5PiAsync.snapshot.pendingApprovals.length, 1);

    const f5CxHost = new CodexAppServerHost();
    (f5CxHost as unknown as { proc: unknown }).proc = { stdin: makeAsyncFailingStdin() };
    const f5CxAsync = new CodexManagedSession(
      f5CxHost,
      { provider: "codex", cwd: process.cwd(), prompt: "hi", permissionMode: "ask" },
      "main",
      { onUpdate: () => {}, onApprovalResolved: f5OnResolved },
      () => undefined,
    );
    (f5CxAsync as unknown as {
      handleServerRequest: (id: number, m: string, p: Record<string, unknown>) => void;
    }).handleServerRequest(991, "item/fileChange/requestApproval", {
      threadId: "thr-async-cx",
      reason: "write file",
      availableDecisions: ["accept", "decline"],
    });
    const cxAsyncRes = await f5CxAsync.respondApproval(f5CxAsync.snapshot.pendingApprovals[0].id, "accept");
    assert.equal(cxAsyncRes.ok, false, "Codex approval must await async Writable error and return ok:false (F5)");
    assert.equal(f5CxAsync.snapshot.pendingApprovals.length, 1);
    assert.equal(f5Resolved, 0, "Async write failures must not fire onApprovalResolved (F5)");

    // 6. R2-2: SessionInspector tracks interruptBusy per sessionId rather than globally across all sessions
    const inspSrc = fs.readFileSync(
      path.resolve(process.cwd(), "web/src/components/SessionInspector.tsx"),
      "utf8",
    );
    assert.ok(
      inspSrc.includes("interruptBusyBySession") &&
        inspSrc.includes("ownGet(interruptBusyBySession, selectedManaged.sessionId)"),
      "SessionInspector must scope interruptBusy per sessionId so stopping A never disables Stop on B (R2-2)",
    );

    // 7. R2-4 & R2-5: Confirmed live-CWD sessions outrank unresolved recency fallbacks, AND deleted-worktree rows never steal resolved slots
    const r24Home = makeTempDir("kanshan-r2-45-codex-");
    const r24DirA = makeTempDir("kanshan-r2-45-dirA-");
    const r24DirB = makeTempDir("kanshan-r2-45-dirB-");
    const r24DirC = makeTempDir("kanshan-r2-45-dirC-");
    const prevCodexHomeR24 = process.env.CODEX_HOME;
    process.env.CODEX_HOME = r24Home;
    try {
      const nowR24 = Date.now();
      const dbR24 = new DatabaseSync(path.join(r24Home, "state_5.sqlite"));
      dbR24.exec(`CREATE TABLE threads (
        id TEXT PRIMARY KEY, title TEXT, cwd TEXT, tokens_used INTEGER,
        updated_at_ms INTEGER, created_at_ms INTEGER, model TEXT,
        rollout_path TEXT, git_branch TEXT, originator TEXT, source TEXT, archived INTEGER DEFAULT 0, updated_at INTEGER
      )`);
      const ins = dbR24.prepare(`INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`);
      // C is newest, B is middle, A is oldest
      ins.run("r24-thr-a", "A", r24DirA, 100, nowR24 - 6000, nowR24 - 9000, "gpt-5", null, "main", "codex_cli_rs", "cli", Math.floor(nowR24 / 1000));
      ins.run("r24-thr-b", "B", r24DirB, 100, nowR24 - 3000, nowR24 - 8000, "gpt-5", null, "main", "codex_cli_rs", "cli", Math.floor(nowR24 / 1000));
      ins.run("r24-thr-c", "C", r24DirC, 100, nowR24 - 1000, nowR24 - 7000, "gpt-5", null, "main", "codex_cli_rs", "cli", Math.floor(nowR24 / 1000));
      dbR24.close();

      // R2-4: 2 resolved processes (A, B) + 1 unresolved -> default limit=2 MUST return B and A (never let unrelated C displace A!)
      const snapR24 = createProcessSnapshot(
        [
          "8101 1 ttys001 codex",
          "8102 1 ttys002 codex",
          "8103 1 ttys003 codex",
        ],
        new Map([
          [8101, r24DirA],
          [8102, r24DirB],
        ]),
      );
      const foundR24 = collectCodexSessions(nowR24, 2, snapR24);
      assert.deepEqual(
        foundR24.map((s) => s.sessionId),
        ["codex:r24-thr-b", "codex:r24-thr-a"],
        "Unresolved-process recency fallback C must not displace confirmed live-CWD session A (R2-4)",
      );

      // R2-5: 2 live processes (1 resolved to dirA, 1 unresolved) + 2 recent rows from deleted worktrees -> emit AT MOST 1 row!
      const dbR25 = new DatabaseSync(path.join(r24Home, "state_5.sqlite"));
      dbR25.exec("DELETE FROM threads");
      const ins25 = dbR25.prepare(`INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`);
      ins25.run("r25-del-1", "D1", "/nonexistent/deleted-worktree-1", 100, nowR24 - 2000, nowR24 - 5000, "gpt-5", null, "main", "codex_cli_rs", "cli", Math.floor(nowR24 / 1000));
      ins25.run("r25-del-2", "D2", "/nonexistent/deleted-worktree-2", 100, nowR24 - 1000, nowR24 - 4000, "gpt-5", null, "main", "codex_cli_rs", "cli", Math.floor(nowR24 / 1000));
      dbR25.close();

      const snapR25 = createProcessSnapshot(
        [
          "8201 1 ttys001 codex",
          "8202 1 ttys002 codex",
        ],
        new Map([[8201, r24DirA]]),
      );
      const foundR25 = collectCodexSessions(nowR24, 4, snapR25);
      assert.equal(
        foundR25.length,
        1,
        `Deleted-worktree rows must fill only the 1 unresolved slot, never steal the resolved process slot (got ${foundR25.length}, R2-5)`,
      );
      assert.equal(foundR25[0].sessionId, "codex:r25-del-2");
    } finally {
      if (prevCodexHomeR24 === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHomeR24;
      fs.rmSync(r24Home, { recursive: true, force: true });
      fs.rmSync(r24DirA, { recursive: true, force: true });
      fs.rmSync(r24DirB, { recursive: true, force: true });
      fs.rmSync(r24DirC, { recursive: true, force: true });
    }
  });

  it("closes Round 1 findings F1–F10 with deterministic regressions", async () => {
    // F1: Home-relative paths (~/Documents/Q4/notes, ~/My Docs, and /Users/alice/... rewritten to ~/...) are scrubbed
    const f1Dir = makeTempDir("kanshan-r1-f1-home-");
    try {
      fs.writeFileSync(path.join(f1Dir, "run.log"), "ok\n");
      const nowF1 = Date.now();
      const tildeRules = loadCustomWatchRules(["--watch", `~/Documents/Q4/notes=${f1Dir}`], f1Dir);
      const absHomeRules = loadCustomWatchRules(["--watch", `/Users/alice/Documents/Q4/secret.md=${f1Dir}`], f1Dir);
      const tildeSess = collectGenericDirectorySessions(nowF1, tildeRules, false, 60_000, null);
      const absSess = collectGenericDirectorySessions(nowF1, absHomeRules, false, 60_000, null);
      assert.equal(tildeSess.length, 1);
      assert.equal(absSess.length, 1);
      const tildeOut = sanitizeSessionForPublicSync(tildeSess[0]);
      const absOut = sanitizeSessionForPublicSync(absSess[0]);
      const tildeDump = JSON.stringify(tildeOut);
      const absDump = JSON.stringify(absOut);
      assert.ok(
        !tildeDump.includes("Documents") && !tildeDump.includes("Q4") && !tildeDump.includes("notes"),
        `Home-relative path survived outbound sync: ${tildeDump} (F1)`,
      );
      assert.ok(
        !absDump.includes("Documents") && !absDump.includes("Q4") && !absDump.includes("secret.md"),
        `Absolute home path survived as ~/... in outbound sync: ${absDump} (F1)`,
      );
      const safeApprox = sanitizeSessionForPublicSync({
        ...tildeSess[0],
        summary: "Processed ~120 tokens via https://example.com/~public/docs cleanly",
      });
      assert.ok(safeApprox.summary.includes("~120 tokens"));
      assert.ok(safeApprox.summary.includes("https://example.com/~public/docs"));
    } finally {
      fs.rmSync(f1Dir, { recursive: true, force: true });
    }

    // F2: SSE writer pauses on backpressure (write() === false) and coalesces updates into one fresh snapshot on drain
    const writtenChunks: string[] = [];
    const drainListeners: Array<() => void> = [];
    let allowWrite = false;
    const fakeRes = {
      writableEnded: false,
      destroyed: false,
      write(chunk: string): boolean {
        writtenChunks.push(chunk);
        return allowWrite;
      },
      once(event: string, listener: (...args: unknown[]) => void) {
        if (event === "drain") drainListeners.push(listener as () => void);
      },
      off(event: string, listener: (...args: unknown[]) => void) {
        if (event === "drain") {
          const idx = drainListeners.indexOf(listener as () => void);
          if (idx >= 0) drainListeners.splice(idx, 1);
        }
      },
    };
    let snapVersion = 1;
    const sse = createSseClientWriter(fakeRes, () => ({ version: snapVersion }));
    sse.sendEvent("snapshot", { version: 0 });
    assert.equal(writtenChunks.length, 1);
    // Emit 5 updates + heartbeat while paused before drain: ZERO extra writes should occur
    for (let i = 1; i <= 5; i++) {
      snapVersion = i;
      sse.sendEvent("session_updated", { version: i });
    }
    sse.sendHeartbeat();
    assert.equal(writtenChunks.length, 1, "Backpressured SSE must not queue intermediate updates before drain (F2)");
    // Drain fires -> emits ONE fresh coalesced snapshot with latest version 5
    allowWrite = true;
    const cb = drainListeners.shift();
    assert.ok(cb, "Expected drain listener while paused");
    cb();
    assert.equal(writtenChunks.length, 2);
    assert.ok(writtenChunks[1].includes("event: snapshot") && writtenChunks[1].includes('"version":5'));
    sse.close();

    // F3: Antigravity startup with immediately failing stdin + forced close produces ZERO unhandled rejections
    const f3BinDir = makeTempDir("kanshan-r1-f3-agy-");
    const prevPathF3 = process.env.PATH;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const fakeAgy = path.join(f3BinDir, "agy");
      fs.writeFileSync(
        fakeAgy,
        `#!/usr/bin/env node
// Exit immediately so stdin breaks before/during initial prompt write
process.exit(1);
`,
        { mode: 0o755 },
      );
      process.env.PATH = `${f3BinDir}${path.delimiter}${prevPathF3 ?? ""}`;
      clearProviderProbeCache();
      const agySess = new StreamJsonManagedSession(
        "antigravity",
        { provider: "antigravity", cwd: process.cwd(), prompt: "hello", permissionMode: "workspace-write" },
        "main",
        { onUpdate: () => {} },
        () => undefined,
      );
      await assert.rejects(() => agySess.start("hello"));
      await agySess.close({ force: true });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(unhandled.length, 0, `Unhandled rejection escaped Antigravity startup cleanup: ${String(unhandled[0])} (F3)`);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      if (prevPathF3 === undefined) delete process.env.PATH;
      else process.env.PATH = prevPathF3;
      clearProviderProbeCache();
      fs.rmSync(f3BinDir, { recursive: true, force: true });
    }

    // F4: StreamJsonManagedSession.sendMessage awaits real async Writable error and does NOT record unsent prompt
    const f4Sess = new StreamJsonManagedSession(
      "claude-code",
      { provider: "claude-code", cwd: process.cwd(), prompt: "init", permissionMode: "ask" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    (f4Sess as unknown as { proc: unknown }).proc = {
      stdin: new Writable({
        write(_c, _e, cb) {
          setTimeout(() => cb(new Error("EPIPE on follow-up")), 12);
        },
      }),
    };
    await assert.rejects(() => f4Sess.sendMessage("follow-up must fail"), /无法写入/);
    assert.equal(f4Sess.snapshot.messages.length, 0, "Failed async sendMessage must not record prompt as sent (F4)");
    assert.equal(f4Sess.snapshot.canInterrupt, false);

    // F5: Overlapping Claude follow-up keeps canInterrupt=true after first turn's result while second turn streams
    const f5Sess = new StreamJsonManagedSession(
      "claude-code",
      { provider: "claude-code", cwd: process.cwd(), prompt: "p1", permissionMode: "ask" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    (f5Sess as unknown as { proc: unknown }).proc = {
      stdin: new Writable({
        write(_c, _e, cb) {
          cb(null);
        },
      }),
    };
    await f5Sess.sendMessage("prompt one");
    await f5Sess.sendMessage("prompt two");
    const f5Handle = (f5Sess as unknown as { handleEvent: (ev: Record<string, unknown>) => void }).handleEvent.bind(f5Sess);
    f5Handle({ type: "result", is_error: false });
    assert.equal(f5Sess.snapshot.canInterrupt, true, "First turn result must not clear Stop while second turn is pending (F5)");
    f5Handle({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "second reply" } },
    });
    assert.equal(f5Sess.snapshot.state, "working");
    assert.equal(f5Sess.snapshot.canInterrupt, true, "Streaming second turn must keep Stop visible (F5)");
    f5Handle({ type: "result", is_error: false });
    assert.equal(f5Sess.snapshot.canInterrupt, false);
    assert.equal(f5Sess.snapshot.state, "complete");

    // F6: Definite Codex turn/start JSON-RPC rejection restores prior terminal state and publishes update
    let f6Updates = 0;
    const f6Host = new CodexAppServerHost();
    f6Host.ensureStarted = async () => {};
    let f6TurnCount = 0;
    f6Host.request = async (method) => {
      if (method === "thread/start") return { thread: { id: "f6-thr", model: "gpt-5" } };
      if (method === "turn/start") {
        f6TurnCount += 1;
        if (f6TurnCount === 1) return { turn: { id: "f6-turn-1" } };
        const err = new Error("Rate limit exceeded") as Error & { codexRpcError?: boolean };
        err.codexRpcError = true;
        throw err;
      }
      return {};
    };
    const f6Codex = new CodexManagedSession(
      f6Host,
      { provider: "codex", cwd: process.cwd(), prompt: "first", permissionMode: "ask" },
      "main",
      { onUpdate: () => { f6Updates += 1; } },
      () => undefined,
    );
    await f6Codex.start("first");
    (f6Codex as unknown as { handleNotification: (m: string, p: Record<string, unknown>) => void }).handleNotification(
      "turn/completed",
      { threadId: "f6-thr", turn: { id: "f6-turn-1", status: "completed" } },
    );
    assert.equal(f6Codex.snapshot.state, "complete");
    const updatesBefore = f6Updates;
    await assert.rejects(() => f6Codex.sendMessage("second fails"), /Rate limit/);
    assert.equal(f6Codex.snapshot.state, "complete", "Definite turn/start rejection must restore prior terminal state instead of sticking in thinking (F6)");
    assert.equal(f6Codex.snapshot.canInterrupt, false);
    assert.ok(f6Updates > updatesBefore + 1, "Definite turn/start rejection must publish state restoration update (F6)");

    // F7: Codex probe checks thread/fork capability: method-not-found yields supportsResume: false; invalid-params yields supportsResume: true
    const f7BinDir = makeTempDir("kanshan-r1-f7-codex-");
    try {
      const noForkBin = path.join(f7BinDir, "codex-nofork");
      fs.writeFileSync(
        noForkBin,
        `#!/usr/bin/env node
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
  else if (msg.method === "thread/fork") process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
});
`,
        { mode: 0o755 },
      );
      const withForkBin = path.join(f7BinDir, "codex-withfork");
      fs.writeFileSync(
        withForkBin,
        `#!/usr/bin/env node
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
  else if (msg.method === "thread/fork") process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32600, message: "Invalid request: missing field threadId" } }) + "\\n");
});
`,
        { mode: 0o755 },
      );
      const noForkProbe = await probeCodexAppServerAsync(noForkBin, 2000);
      assert.equal(noForkProbe.ok, true);
      assert.equal(noForkProbe.supportsFork, false);
      const withForkProbe = await probeCodexAppServerAsync(withForkBin, 2000);
      assert.equal(withForkProbe.ok, true);
      assert.equal(withForkProbe.supportsFork, true);

      const probedNoFork = await probeManagedProvidersAsync(true, {
        resolveBin: (bin) => (bin === "codex" ? noForkBin : undefined),
        runCmd: async () => ({ ok: true, stdout: "Logged in", stderr: "" }),
        probeCodexRpc: (b) => probeCodexAppServerAsync(b, 2000),
      });
      const cxNoForkDesc = probedNoFork.find((p) => p.id === "codex");
      assert.equal(cxNoForkDesc?.available, true);
      assert.equal(cxNoForkDesc?.supportsResume, false, "Codex without thread/fork must not advertise supportsResume (F7)");
    } finally {
      fs.rmSync(f7BinDir, { recursive: true, force: true });
    }

    // F8: Claude probe inspects --include-partial-messages and buildStreamJsonArgs omits it when unsupported
    const probedBasicClaude = await probeManagedProvidersAsync(true, {
      resolveBin: (bin) => (bin === "claude" ? "/fake/claude" : undefined),
      runCmd: async (_bin, args) => {
        if (args[0] === "--help") {
          return { ok: true, stdout: "--input-format --output-format --permission-prompts", stderr: "" };
        }
        return { ok: true, stdout: JSON.stringify({ loggedIn: true }), stderr: "" };
      },
    });
    const basicCc = probedBasicClaude.find((p) => p.id === "claude-code");
    assert.equal(basicCc?.available, true);
    assert.equal(basicCc?.supportsPartialMessages, false);
    const basicArgs = buildStreamJsonArgs("claude-code", "ask", undefined, {
      supportsPermissionPrompts: basicCc?.supportsApprovals,
      supportsPartialMessages: basicCc?.supportsPartialMessages,
    });
    assert.ok(!basicArgs.includes("--include-partial-messages"), "Claude launch must omit --include-partial-messages when not advertised (F8)");
    const partialArgs = buildStreamJsonArgs("claude-code", "ask", undefined, {
      supportsPermissionPrompts: true,
      supportsPartialMessages: true,
    });
    assert.ok(partialArgs.includes("--include-partial-messages"));

    // F9: NewTaskSheet disables header X close button while busy and SessionInspector blocks re-closing / double-start
    const newTaskSrc = fs.readFileSync(
      path.resolve(process.cwd(), "web/src/components/NewTaskSheet.tsx"),
      "utf8",
    );
    assert.ok(
      newTaskSrc.includes("disabled={isBusy}") && newTaskSrc.includes("aria-label={copy.newTaskCloseAria}"),
      "Header close X button must be disabled while Start is pending (F9)",
    );
    const inspF9Src = fs.readFileSync(
      path.resolve(process.cwd(), "web/src/components/SessionInspector.tsx"),
      "utf8",
    );
    assert.ok(
      inspF9Src.includes("startPending={localBridge.startBusy}") &&
        inspF9Src.includes("if (!localBridge.startBusy) setNewTaskOpen(false)") &&
        inspF9Src.includes("disabled={localBridge.startBusy}"),
      "SessionInspector must delegate Start lock to App-level localBridge.startBusy (F9)",
    );
    const bridgeHookSrc = fs.readFileSync(
      path.resolve(process.cwd(), "web/src/hooks/useLocalBridge.ts"),
      "utf8",
    );
    assert.ok(
      bridgeHookSrc.includes("if (startBusyRef.current)") && bridgeHookSrc.includes("startBusy,"),
      "useLocalBridge must hold App-level startBusy lock across Office <-> Workshop unmounts (F9)",
    );

    // F10: Rewritten passive sessionId hashes deterministically and rekeys local target registry
    beginLocalTargetCollection();
    const rawPiId = "pi:2026-12-06_long-session";
    registerLocalTarget({
      sessionId: rawPiId,
      source: "pi-durable",
      cwd: process.cwd(),
      resumeCmd: "pi --session /tmp/2026-12-06_long-session.jsonl",
    });
    const safePiId = sanitizePublicSessionId(rawPiId, { username: "long" });
    assert.match(safePiId, /^pi:[0-9a-f]{16}$/);
    const finalPiId = rekeyLocalTarget(rawPiId, safePiId);
    commitLocalTargetCollection();
    assert.equal(getLocalTarget(rawPiId), undefined, "Old unredacted key must be removed after rekey (F10)");
    assert.equal(getLocalTarget(finalPiId)?.sessionId, finalPiId, "Rekeyed local target must match sanitized public sessionId (F10)");
    clearLocalTargets();
  });

  it("closes Round 2 findings F1, F7, F9 and regressions R2-1..R2-8 deterministically", async () => {
    // F1: Home-relative and absolute home paths with non-ASCII space-containing final components are fully scrubbed
    const f1CjkDir = makeTempDir("kanshan-r2-f1-cjk-");
    try {
      fs.writeFileSync(path.join(f1CjkDir, "run.log"), "ok\n");
      const nowCjk = Date.now();
      const relRules = loadCustomWatchRules(["--watch", `~/Documents/客户 合同=${f1CjkDir}`], f1CjkDir);
      const absRules = loadCustomWatchRules(["--watch", `/Users/alice/Documents/客户 合同=${f1CjkDir}`], f1CjkDir);
      const relSess = collectGenericDirectorySessions(nowCjk, relRules, false, 60_000, null);
      const absSess = collectGenericDirectorySessions(nowCjk, absRules, false, 60_000, null);
      const relOut = sanitizeSessionForPublicSync(relSess[0]);
      const absOut = sanitizeSessionForPublicSync(absSess[0]);
      const directOut = sanitizeSessionForPublicSync({
        ...relSess[0],
        summary: "Tracking ~/Documents/客户 合同 正在写入活动日志",
      });
      for (const dump of [JSON.stringify(relOut), JSON.stringify(absOut), JSON.stringify(directOut)]) {
        assert.ok(
          !dump.includes("客户") && !dump.includes("合同") && !dump.includes("Documents"),
          `Non-ASCII space home path leaked: ${dump} (F1)`,
        );
      }
    } finally {
      fs.rmSync(f1CjkDir, { recursive: true, force: true });
    }

    // F7 + R2-8: Codex fork probe rejects policy-disabled -32000 errors AND waits beyond 600ms within full timeoutMs
    const f7Dir = makeTempDir("kanshan-r2-f7-");
    try {
      const policyBin = path.join(f7Dir, "codex-policy");
      fs.writeFileSync(
        policyBin,
        `#!/usr/bin/env node
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
  else if (msg.method === "thread/fork") process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32000, message: "Thread forking is disabled by policy" } }) + "\\n");
});
`,
        { mode: 0o755 },
      );
      const slowForkBin = path.join(f7Dir, "codex-slowfork");
      fs.writeFileSync(
        slowForkBin,
        `#!/usr/bin/env node
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
  else if (msg.method === "thread/fork") {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32600, message: "Invalid request: missing field threadId" } }) + "\\n");
    }, 680);
  }
});
`,
        { mode: 0o755 },
      );
      const policyRes = await probeCodexAppServerAsync(policyBin, 2000);
      assert.equal(policyRes.ok, true);
      assert.equal(policyRes.supportsFork, false, "Policy-disabled thread/fork must not advertise supportsFork=true (F7)");
      const slowRes = await probeCodexAppServerAsync(slowForkBin, 2500);
      assert.equal(slowRes.ok, true);
      assert.equal(slowRes.supportsFork, true, "Capable slow fork response at 680ms within 2.5s budget must report supportsFork=true (R2-8)");
    } finally {
      fs.rmSync(f7Dir, { recursive: true, force: true });
    }

    // R2-1: Backpressured stdin held past ACK timeout rejects cleanly with ZERO unhandledRejection on Pi & Claude
    const unhandledR21: unknown[] = [];
    const onUnhandledR21 = (reason: unknown) => unhandledR21.push(reason);
    process.on("unhandledRejection", onUnhandledR21);
    try {
      const neverAckStdin = new Writable({
        write(_c, _e, _cb) {
          // Intentionally hold backpressure without calling cb
        },
      });
      const bpPi = new PiManagedSession(
        { provider: "pi-durable", cwd: process.cwd(), prompt: "hi", permissionMode: "host-write" },
        "main",
        { onUpdate: () => {} },
        () => undefined,
      );
      (bpPi as unknown as { proc: unknown }).proc = { stdin: neverAckStdin };
      await assert.rejects(() => bpPi.sendMessage("blocked prompt", 60), /超时/);

      const bpClaude = new StreamJsonManagedSession(
        "claude-code",
        { provider: "claude-code", cwd: process.cwd(), prompt: "hi", permissionMode: "ask" },
        "main",
        { onUpdate: () => {} },
        () => undefined,
      );
      (bpClaude as unknown as { proc: unknown }).proc = {
        stdin: new Writable({
          write(_c, _e, _cb) {
            // Backpressured stdin during interrupt
          },
        }),
      };
      await assert.rejects(() => bpClaude.interrupt(60), /超时/);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(unhandledR21.length, 0, `Backpressured ACK timeout leaked unhandledRejection: ${String(unhandledR21[0])} (R2-1)`);
    } finally {
      process.off("unhandledRejection", onUnhandledR21);
    }

    // R2-2 + R2-5: Idempotent pure-hex sessionId sanitization (even for username "ted") AND non-overwriting rekey collision guard
    const tedRaw = "pi:2026-12-06_ted-session";
    const tedPass1 = sanitizePublicSessionId(tedRaw, { username: "ted" });
    const tedPass2 = sanitizePublicSessionId(tedPass1, { username: "ted" });
    assert.equal(tedPass1, tedPass2, "SessionId sanitization must be strictly idempotent even for username 'ted' (R2-5)");
    assert.ok(!tedPass1.includes("ted"));

    beginLocalTargetCollection();
    const dirOne = makeTempDir("kanshan-r2-2-one-");
    const dirTwo = makeTempDir("kanshan-r2-2-two-");
    try {
      registerLocalTarget({ sessionId: "pi:orig-a", source: "pi-durable", cwd: dirOne });
      registerLocalTarget({ sessionId: "pi:existing-target", source: "pi-durable", cwd: dirTwo });
      const rekeyed = rekeyLocalTarget("pi:orig-a", "pi:existing-target");
      commitLocalTargetCollection();
      assert.notEqual(rekeyed, "pi:existing-target", "Rekey collision must disambiguate instead of overwriting (R2-2)");
      assert.equal(getLocalTarget("pi:existing-target")?.cwd, dirTwo, "Existing local target must remain untouched on collision (R2-2)");
      assert.equal(getLocalTarget(rekeyed)?.cwd, dirOne);
      clearLocalTargets();
    } finally {
      fs.rmSync(dirOne, { recursive: true, force: true });
      fs.rmSync(dirTwo, { recursive: true, force: true });
    }

    // R2-3: Claude pending follow-up write failure after Turn 1 result restores terminal state and hides Stop
    let secondWriteCb!: (err?: Error | null) => void;
    let writeIdx = 0;
    const r23Claude = new StreamJsonManagedSession(
      "claude-code",
      { provider: "claude-code", cwd: process.cwd(), prompt: "p1", permissionMode: "ask" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    (r23Claude as unknown as { proc: unknown }).proc = {
      stdin: new Writable({
        write(_c, _e, cb) {
          writeIdx += 1;
          if (writeIdx === 1) cb(null);
          else secondWriteCb = cb;
        },
      }),
    };
    await r23Claude.sendMessage("first prompt");
    const secondSend = r23Claude.sendMessage("second prompt fails");
    // Turn 1 completes while Turn 2's write callback is still pending
    (r23Claude as unknown as { handleEvent: (ev: Record<string, unknown>) => void }).handleEvent({
      type: "result",
      is_error: false,
    });
    assert.equal(r23Claude.snapshot.state, "thinking");
    // Now Turn 2's write fails asynchronously
    secondWriteCb(new Error("EPIPE on second"));
    await assert.rejects(() => secondSend, /无法写入/);
    assert.equal(r23Claude.snapshot.canInterrupt, false, "Failed provisional follow-up must clear canInterrupt when pendingTurns hits 0 (R2-3)");
    assert.equal(r23Claude.snapshot.state, "complete", "Failed provisional follow-up must restore completed Turn 1 state (R2-3)");

    // R2-4: Backpressured SSE recovery snapshot carries removedSessionIds so closed sessions cannot be reinserted
    const r24Chunks: string[] = [];
    let r24Drain!: () => void;
    let r24Allow = false;
    const r24Sse = createSseClientWriter(
      {
        writableEnded: false,
        destroyed: false,
        write(chunk: string) {
          r24Chunks.push(chunk);
          return r24Allow;
        },
        once(ev: string, fn: (...args: unknown[]) => void) {
          if (ev === "drain") r24Drain = fn as () => void;
        },
      },
      () => ({ sessions: [], pendingApprovals: [], providers: [] }),
    );
    r24Sse.sendEvent("snapshot", { sessions: [] });
    r24Sse.sendEvent("session_updated", { sessionId: "managed:codex:ephemeral1" });
    r24Sse.sendEvent("session_removed", { sessionId: "managed:codex:ephemeral1" });
    r24Allow = true;
    r24Drain();
    assert.equal(r24Chunks.length, 2);
    assert.ok(
      r24Chunks[1].includes('"removedSessionIds":["managed:codex:ephemeral1"]'),
      `Recovery snapshot must propagate removals observed during pause: ${r24Chunks[1]} (R2-4)`,
    );
    r24Sse.close();

    // R2-6: Definite Codex follow-up rejection must not overwrite newer streaming events from Turn A back to needs_action
    let rejectR26!: (err: Error) => void;
    const r26Host = new CodexAppServerHost();
    r26Host.ensureStarted = async () => {};
    let r26Turns = 0;
    r26Host.request = (method) => {
      if (method === "thread/start") return Promise.resolve({ thread: { id: "r26-thr", model: "gpt-5" } });
      if (method === "turn/start") {
        r26Turns += 1;
        if (r26Turns === 1) return Promise.resolve({ turn: { id: "r26-turn-a" } });
        return new Promise((_res, rej) => {
          rejectR26 = rej;
        });
      }
      return Promise.resolve({});
    };
    r26Host.reply = () => true;
    const r26Codex = new CodexManagedSession(
      r26Host,
      { provider: "codex", cwd: process.cwd(), prompt: "turn A", permissionMode: "ask" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    await r26Codex.start("turn A");
    const r26Internal = r26Codex as unknown as {
      handleServerRequest: (id: number, m: string, p: Record<string, unknown>) => void;
      handleNotification: (m: string, p: Record<string, unknown>) => void;
    };
    r26Internal.handleServerRequest(51, "item/fileChange/requestApproval", {
      threadId: "r26-thr",
      reason: "patch",
      availableDecisions: ["accept", "decline"],
    });
    assert.equal(r26Codex.snapshot.state, "needs_action");
    // Submit follow-up B while A is in needs_action
    const followB = r26Codex.sendMessage("follow-up B");
    // Resolve A's approval and stream a text delta from A before B's RPC error arrives
    await r26Codex.respondApproval(r26Codex.snapshot.pendingApprovals[0].id, "accept");
    r26Internal.handleNotification("item/agentMessage/delta", {
      threadId: "r26-thr",
      itemId: "item-a-1",
      delta: "streaming from A",
    });
    assert.equal(r26Codex.snapshot.state, "working");
    const rpcErr = new Error("Busy") as Error & { codexRpcError?: boolean };
    rpcErr.codexRpcError = true;
    rejectR26(rpcErr);
    await assert.rejects(() => followB, /Busy/);
    assert.equal(
      r26Codex.snapshot.state,
      "working",
      "Follow-up rejection must not overwrite active Turn A streaming state back to needs_action (R2-6)",
    );

    // R2-7: Concurrent sends to an idle Pi session classify the first as `prompt` and second as `steer`
    const piWireMsgs: Array<Record<string, unknown>> = [];
    const piWriteCbs: Array<(err?: Error | null) => void> = [];
    const r27Pi = new PiManagedSession(
      { provider: "pi-durable", cwd: process.cwd(), prompt: "", permissionMode: "host-write" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    (r27Pi as unknown as { proc: unknown }).proc = {
      stdin: new Writable({
        write(chunk, _enc, cb) {
          piWireMsgs.push(JSON.parse(chunk.toString("utf8").trim()) as Record<string, unknown>);
          piWriteCbs.push(cb);
        },
      }),
    };
    const pOne = r27Pi.sendMessage("first concurrent", 2000);
    const pTwo = r27Pi.sendMessage("second concurrent", 2000);
    // Flush write callbacks and ACK both commands
    while (piWriteCbs.length > 0) {
      piWriteCbs.shift()?.(null);
    }
    await new Promise((r) => setTimeout(r, 10));
    while (piWriteCbs.length > 0) {
      piWriteCbs.shift()?.(null);
    }
    assert.equal(piWireMsgs.length, 2);
    assert.equal(piWireMsgs[0].type, "prompt");
    assert.equal(piWireMsgs[1].type, "steer", "Second concurrent send to idle Pi must be classified as steer, not prompt (R2-7)");
    for (const m of piWireMsgs) {
      r27Pi.handleEvent({ type: "response", id: m.id, success: true });
    }
    await Promise.all([pOne, pTwo]);
  });

  it("closes Round 1 findings F1–F6 and F12 with deterministic regressions", async () => {
    // F1: Hyphen-prefixed POSIX paths & space-containing POSIX/Windows/file:// paths are scrubbed completely
    const f1Dir = makeTempDir("kanshan-r1-f1-watch-");
    try {
      fs.writeFileSync(path.join(f1Dir, "run.log"), "ok\n");
      const f1Rules = loadCustomWatchRules(
        ["--watch", `label-/var/secret/My Private Folder/client.log=${f1Dir}`],
        f1Dir,
      );
      const f1Sessions = collectGenericDirectorySessions(Date.now(), f1Rules, false, 60_000, null);
      assert.equal(f1Sessions.length, 1);
      const f1Out = sanitizeSessionForPublicSync(f1Sessions[0]);
      const f1Dump = JSON.stringify(f1Out);
      assert.ok(!f1Dump.includes("/var/secret"), `Hyphen-prefixed POSIX path leaked: ${f1Dump} (F1)`);
      assert.ok(!f1Dump.includes("My Private Folder"), `Space-containing POSIX path leaked: ${f1Dump} (F1)`);
      assert.ok(!f1Dump.includes("client.log"), `Trailing POSIX path component leaked: ${f1Dump} (F1)`);

      // Direct outbound sanitizer also scrubs hyphen-prefixed POSIX, space Windows, and space file:// paths while keeping https:// intact
      const directOut = sanitizeSessionForPublicSync({
        ...f1Sessions[0],
        sessionTitle: "Watch label-/var/secret/Alpha Beta/notes.log",
        summary:
          "Run label-/var/secret/My Folder/plan.txt and D:\\Demo Share\\Client Vault\\budget.csv and file:///var/Demo Share/doc.md cleanly with https://agentpet.4dgames.space/room/demo",
      });
      const directDump = JSON.stringify(directOut);
      assert.ok(!directDump.includes("/var/secret"), `Direct hyphen POSIX path leaked: ${directDump} (F1)`);
      assert.ok(!directDump.includes("Alpha Beta") && !directDump.includes("notes.log"), `Direct space POSIX leaked: ${directDump} (F1)`);
      assert.ok(!directDump.includes("My Folder") && !directDump.includes("plan.txt"), `Direct space POSIX summary leaked: ${directDump} (F1)`);
      assert.ok(!directDump.includes("Demo Share") && !directDump.includes("Client Vault") && !directDump.includes("budget.csv"), `Direct space Windows path leaked: ${directDump} (F1)`);
      assert.ok(!directDump.includes("doc.md"), `Direct space file:// path leaked: ${directDump} (F1)`);
      assert.ok(directOut.summary.includes("cleanly"), `Expected prose after path to survive: ${directOut.summary} (F1)`);
    } finally {
      fs.rmSync(f1Dir, { recursive: true, force: true });
    }

    // F2: Pairing token embedding the REAL OS username in passive Codex & managed workspace basename is scrubbed whole without fragment leaks
    const realUser = os.userInfo().username || "alice";
    const embeddedTok = `tok_${realUser}_secret99`;
    const f2CodexHome = makeTempDir("kanshan-r1-f2-codex-");
    const f2WsDir = path.join(f2CodexHome, embeddedTok);
    fs.mkdirSync(f2WsDir, { recursive: true });
    const prevCodexHomeF2 = process.env.CODEX_HOME;
    process.env.CODEX_HOME = f2CodexHome;
    try {
      const nowF2 = Date.now();
      const db = new DatabaseSync(path.join(f2CodexHome, "state_5.sqlite"));
      db.exec(`CREATE TABLE threads (
        id TEXT, title TEXT, cwd TEXT, tokens_used INTEGER,
        updated_at_ms INTEGER, created_at_ms INTEGER, model TEXT,
        archived INTEGER, updated_at INTEGER,
        originator TEXT, thread_source TEXT, source TEXT
      );`);
      db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "f2-thread-1",
        "ignored title",
        f2WsDir,
        100,
        nowF2 - 1000,
        nowF2 - 5000,
        "gpt-5-codex",
        0,
        Math.floor(nowF2 / 1000),
        null,
        "user",
        "cli",
      );
      db.close();
      const collectedF2 = collectCodexSessions(nowF2, 2, null);
      assert.equal(collectedF2.length, 1);
      const syncedF2 = sanitizeSessionForPublicSync(collectedF2[0], {
        authToken: embeddedTok,
        username: realUser,
      });
      const dumpF2 = JSON.stringify(syncedF2);
      assert.ok(!dumpF2.includes(embeddedTok), `Full token leaked: ${dumpF2} (F2)`);
      assert.ok(!dumpF2.includes("tok_"), `Token prefix fragment leaked after username scrub: ${dumpF2} (F2)`);
      assert.ok(!dumpF2.includes("_secret99"), `Token suffix fragment leaked after username scrub: ${dumpF2} (F2)`);
      assert.ok(!dumpF2.toLowerCase().includes(realUser.toLowerCase()), `OS username leaked: ${dumpF2} (F2)`);
      assert.ok(syncedF2.projectName.includes("口令已脱敏"), `Expected redacted projectName: ${syncedF2.projectName} (F2)`);

      // Also verify ManagedRuntimeManager.toRedactedKanshanSessions() defers username scrub when called without explicit tokens
      const mgrF2 = new ManagedRuntimeManager();
      const piF2 = new PiManagedSession(
        { provider: "pi-durable", cwd: f2WsDir, prompt: "hi", permissionMode: "host-write" },
        `feat/${embeddedTok}`,
        { onUpdate: () => {} },
        () => undefined,
      );
      (mgrF2 as unknown as { drivers: Map<string, unknown> }).drivers.set(piF2.snapshot.sessionId, piF2);
      const projF2 = mgrF2.toRedactedKanshanSessions();
      const mgrOutF2 = sanitizeSessionForPublicSync(projF2[0], {
        authToken: embeddedTok,
        username: realUser,
      });
      const mgrDumpF2 = JSON.stringify(mgrOutF2);
      assert.ok(!mgrDumpF2.includes("tok_") && !mgrDumpF2.includes("_secret99"), `Managed projection leaked token fragments: ${mgrDumpF2} (F2)`);
    } finally {
      if (prevCodexHomeF2 === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHomeF2;
      fs.rmSync(f2CodexHome, { recursive: true, force: true });
    }

    // F3: Pi prompts acknowledged with disposition: "handled" do not stay running, and Stop/abort when !turnActive never locks future prompts
    const f3Pi = new PiManagedSession(
      { provider: "pi-durable", cwd: process.cwd(), prompt: "", permissionMode: "host-write" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    const f3Commands: Array<{ id?: string; type: string; message?: string }> = [];
    const releaseHandledAck: { fn: (() => void) | null } = { fn: null };
    (f3Pi as unknown as { proc: unknown }).proc = {
      stdin: new Writable({
        write(chunk, _enc, cb) {
          const cmd = JSON.parse(chunk.toString("utf8").trim()) as { id?: string; type: string; message?: string };
          f3Commands.push(cmd);
          cb(null);
          if (cmd.type === "prompt" && cmd.message === "/ext-immediate") {
            queueMicrotask(() => {
              f3Pi.handleEvent({
                type: "response",
                id: cmd.id,
                command: "prompt",
                success: true,
                disposition: "handled",
              });
            });
          } else if (cmd.type === "prompt" && cmd.message === "/ext-delayed") {
            releaseHandledAck.fn = () => {
              f3Pi.handleEvent({
                type: "response",
                id: cmd.id,
                command: "prompt",
                success: true,
                data: { disposition: "handled" },
              });
            };
          } else if (cmd.type === "abort") {
            queueMicrotask(() => {
              f3Pi.handleEvent({
                type: "response",
                id: cmd.id,
                command: "abort",
                success: true,
              });
            });
          } else if (cmd.type === "clear_queue") {
            queueMicrotask(() => {
              f3Pi.handleEvent({
                type: "response",
                id: cmd.id,
                command: "clear_queue",
                success: true,
              });
            });
          } else if (cmd.type === "prompt") {
            queueMicrotask(() => {
              f3Pi.handleEvent({
                type: "response",
                id: cmd.id,
                command: "prompt",
                success: true,
              });
            });
          }
        },
      }),
    };
    // Case 3a: extension command acknowledged with disposition: "handled" settles immediately as idle, canInterrupt = false
    await f3Pi.sendMessage("/ext-immediate", 2000);
    assert.equal(f3Pi.snapshot.canInterrupt, false, "Handled Pi extension command must not leave canInterrupt=true (F3)");
    assert.equal(f3Pi.snapshot.state, "idle", "Handled Pi extension command must settle to idle (F3)");

    // Case 3b: Stop clicked while handled command is still awaiting ACK, abort acknowledged without agent_end -> follow-up still works
    const delayedPromise = f3Pi.sendMessage("/ext-delayed", 2000);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(f3Pi.snapshot.canInterrupt, true);
    await f3Pi.interrupt();
    await new Promise((r) => setTimeout(r, 15));
    releaseHandledAck.fn?.();
    await delayedPromise;
    assert.equal(f3Pi.snapshot.canInterrupt, false, "Abort ACK without active turn must clear canInterrupt (F3)");
    assert.equal(f3Pi.snapshot.state, "idle", "Abort ACK without active turn must clear state to idle (F3)");
    // Follow-up normal prompt MUST succeed (not throw "正在中止上一轮执行")
    await f3Pi.sendMessage("normal follow-up after handled stop", 2000);
    assert.equal(f3Pi.snapshot.canInterrupt, true, "Normal follow-up prompt after handled stop must run cleanly (F3)");
    // Stale abort response with old id must NOT clobber the active follow-up prompt
    f3Pi.handleEvent({ type: "response", id: "ab-stale-old", command: "abort", success: true });
    assert.equal(f3Pi.snapshot.canInterrupt, true, "Stale abort response must not clobber newer prompt (F3)");

    // F4: Non-coercible copyMap/pokeLines objects never crash validateThemePack OR English localizeTheme
    const nullProtoObj = Object.create(null);
    const uncoercibleObj = { toString: null, valueOf: null };
    const validatedF4 = validateThemePack({
      id: "corrupt-copy-theme",
      name: "Corrupt Copy",
      tagline: nullProtoObj,
      palette: { pageBg: uncoercibleObj },
      zones: { wallScreenTitle: nullProtoObj, wallScreen: { x: nullProtoObj, w: uncoercibleObj } },
      character: { breakItemLabel: uncoercibleObj },
      copyMap: {
        idle: nullProtoObj,
        working: uncoercibleObj,
        thinking: 12345,
        tool: "Using tools",
      },
      pokeLines: [nullProtoObj, uncoercibleObj, "Safe poke line"],
    });
    assert.equal(validatedF4.ok, true, "validateThemePack must coerce non-string fields safely to defaults (F4)");
    if (validatedF4.ok) {
      assert.equal(typeof validatedF4.theme.copyMap.idle, "string");
      assert.equal(typeof validatedF4.theme.copyMap.working, "string");
      assert.equal(validatedF4.theme.copyMap.tool, "Using tools");
      assert.deepEqual(validatedF4.theme.pokeLines, ["Safe poke line"]);
    }
    // Simulate a legacy persisted inactive custom theme containing non-coercible objects directly in storage
    const corruptedPersistedTheme = {
      ...OFFICE_ZHIHU_THEME,
      id: "legacy-corrupt-inactive",
      kind: "custom" as const,
      tagline: nullProtoObj as unknown as string,
      zones: { ...OFFICE_ZHIHU_THEME.zones, wallScreenTitle: uncoercibleObj as unknown as string },
      character: { ...OFFICE_ZHIHU_THEME.character, breakItemLabel: nullProtoObj as unknown as string },
      copyMap: {
        ...OFFICE_ZHIHU_THEME.copyMap,
        idle: nullProtoObj as unknown as string,
        working: uncoercibleObj as unknown as string,
      },
      pokeLines: [nullProtoObj as unknown as string, "Custom English poke"],
    };
    const localizedF4 = localizeTheme(corruptedPersistedTheme, "en");
    assert.equal(typeof localizedF4.copyMap.idle, "string");
    assert.equal(typeof localizedF4.copyMap.working, "string");
    assert.ok(localizedF4.copyMap.idle.length > 0 && localizedF4.copyMap.working.length > 0);
    assert.equal(typeof localizedF4.tagline, "string");
    assert.equal(typeof localizedF4.zones.wallScreenTitle, "string");
    assert.equal(typeof localizedF4.character.breakItemLabel, "string");
    assert.equal(localizedF4.pokeLines[1], "Custom English poke");

    // F5: Upgraded generic watcher carries forward rescue notes & coffee boosts from pinned-base legacy ID via one-way legacySessionIdHash
    const f5Dir = makeTempDir("kanshan-r1-f5-upgrade-");
    try {
      fs.writeFileSync(path.join(f5Dir, "agent-task.jsonl"), '{"event":"working"}\n');
      const f5Rules = loadCustomWatchRules(["--watch", `MyCustomAgent=${f5Dir}`], f5Dir);
      const storageMap = new Map<string, unknown>();
      const fakeDoState = {
        storage: {
          get: async <T,>(key: string) => storageMap.get(key) as T | undefined,
          put: async (key: string, val: unknown) => {
            storageMap.set(key, structuredClone(val));
          },
        },
      } as unknown as DurableObjectState;
      const room = new OfficeRoom(fakeDoState);

      // Step 1: Sync pinned-base (de0983e) legacy session ID
      const legacyId = "custom-mycustomagent-agent-task";
      const legacySyncResp = await room.fetch(
        new Request("https://room.local/bridge/sync?roomId=f5-upgrade", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sources: ["mcp-custom"],
            sessions: [
              {
                sessionId: legacyId,
                source: "mcp-custom",
                sessionTitle: "MyCustomAgent agent-task",
                projectName: "demo",
                state: "working",
                summary: "MyCustomAgent 正在写入活动日志",
                tokensUsed: 1200,
                completedTasks: 0,
                rescuedErrors: 0,
                deskIndex: 0,
                startedAt: Date.now() - 10_000,
                updatedAt: Date.now(),
              },
            ],
          }),
        }),
      );
      assert.equal(legacySyncResp.status, 200);

      // Step 2: Attach rescue note and feed coffee under legacy ID
      const rescueResp = await room.fetch(
        new Request("https://room.local/interact?roomId=f5-upgrade", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "attach_rescue",
            sessionId: legacyId,
            rescueNote: {
              question: "Watcher stuck",
              answer: "Check disk flush interval",
              references: [{ title: "Guide", url: "https://www.zhihu.com/question/1" }],
              createdAt: Date.now(),
            },
          }),
        }),
      );
      assert.equal(rescueResp.status, 200);
      const coffeeResp = await room.fetch(
        new Request("https://room.local/interact?roomId=f5-upgrade", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "feed_coffee", sessionId: legacyId }),
        }),
      );
      assert.equal(coffeeResp.status, 200);

      // Step 3: Collect and sanitize with upgraded bridge, then sync to Worker
      const upgraded = collectGenericDirectorySessions(Date.now(), f5Rules, false, 60_000, null);
      assert.equal(upgraded.length, 1);
      const upgradedPublic = sanitizeSessionForPublicSync(upgraded[0]);
      assert.match(upgradedPublic.sessionId, /^custom-[0-9a-f]{16}$/);
      assert.match(upgradedPublic.legacySessionIdHash || "", /^[0-9a-f]{24}$/);
      assert.ok(!upgradedPublic.sessionId.includes("agent-task"), "Upgraded sessionId must remain hashed (F5 privacy)");

      const upgradedSyncResp = await room.fetch(
        new Request("https://room.local/bridge/sync?roomId=f5-upgrade", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sources: ["mcp-custom"], sessions: [upgradedPublic] }),
        }),
      );
      assert.equal(upgradedSyncResp.status, 200);
      const upgradedState = (await upgradedSyncResp.json()) as {
        room: { sessions: Array<KanshanSession & { legacySessionIdHash?: string }> };
      };
      assert.equal(upgradedState.room.sessions.length, 1);
      const migrated = upgradedState.room.sessions[0];
      assert.equal(migrated.sessionId, upgradedPublic.sessionId);
      assert.equal(
        migrated.rescueNote?.answer,
        "Check disk flush interval",
        "Rescue note must carry forward across generic watcher ID upgrade (F5)",
      );
      assert.ok(
        typeof migrated.coffeeBoostUntil === "number" && migrated.coffeeBoostUntil > Date.now(),
        "Coffee boost must carry forward across generic watcher ID upgrade (F5)",
      );
      assert.equal(migrated.rescuedErrors, 1);
      assert.equal(
        migrated.legacySessionIdHash,
        undefined,
        "Worker must not persist or expose transient legacySessionIdHash in room state (F5)",
      );
      // Verify subsequent sync continues to carry forward via direct match on the upgraded sessionId
      const followSyncResp = await room.fetch(
        new Request("https://room.local/bridge/sync?roomId=f5-upgrade", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sources: ["mcp-custom"], sessions: [upgradedPublic] }),
        }),
      );
      assert.equal(followSyncResp.status, 200);
      const followState = (await followSyncResp.json()) as {
        room: { sessions: KanshanSession[] };
      };
      assert.equal(followState.room.sessions[0]?.rescueNote?.answer, "Check disk flush interval");
    } finally {
      fs.rmSync(f5Dir, { recursive: true, force: true });
    }

    // F6: verify-smoke.mjs asserts against an independent expected MCP tool list, not production MCP_TOOLS
    const smokeSrc = fs.readFileSync(
      path.resolve(process.cwd(), "scripts/verify-smoke.mjs"),
      "utf8",
    );
    assert.ok(
      !/import\s+\{[^}]*MCP_TOOLS/.test(smokeSrc) && !smokeSrc.includes("packages/mcp/src/handler"),
      "verify-smoke.mjs must not import production MCP_TOOLS (F6)",
    );
    assert.ok(
      smokeSrc.includes('"get_theme_schema"') && smokeSrc.includes('"upsert_theme_pack"'),
      "verify-smoke.mjs must hardcode expected MCP tool names independently (F6)",
    );

    // F12: English orbital-bridge shortcut matches starship proceduralStyle without Zhida credentials
    assert.equal(
      synthesizeThemeFromPrompt("Polaris Orbital Bridge").proceduralStyle,
      "starship",
      "English orbital-bridge prompt must synthesize starship style (F12)",
    );

    // Round 2 follow-up regressions (reopened F1/F2/F5 + R2-1, R2-2, R2-3, R2-4):
    // 1. Reopened F1: `watch-/Users/Shared Documents/Client Files/a.log` must not lose trailing components via premature /Users -> ~ rewrite
    const r2F1Dir = makeTempDir("kanshan-r2-f1-users-space-");
    try {
      fs.writeFileSync(path.join(r2F1Dir, "activity.log"), "ok\n");
      const usersSpaceRules = loadCustomWatchRules(
        ["--watch", `watch-/Users/Shared Documents/Client Files/a.log=${r2F1Dir}`],
        r2F1Dir,
      );
      const usersSpaceSess = collectGenericDirectorySessions(Date.now(), usersSpaceRules, false, 60_000, null);
      assert.equal(usersSpaceSess.length, 1);
      const usersSpaceOut = sanitizeSessionForPublicSync(usersSpaceSess[0]);
      const usersSpaceDump = JSON.stringify(usersSpaceOut);
      assert.ok(
        !usersSpaceDump.includes("Shared") &&
          !usersSpaceDump.includes("Documents") &&
          !usersSpaceDump.includes("Client Files") &&
          !usersSpaceDump.includes("a.log"),
        `Space-containing /Users path in watcher leaked trailing segments: ${usersSpaceDump} (reopened F1)`,
      );
      // Direct outbound sanitizer must also scrub `watch-/Users/Shared Documents/Client Files/a.log` completely
      const directUsersOut = sanitizeSessionForPublicSync({
        ...usersSpaceSess[0],
        summary: "Tracking watch-/Users/Shared Documents/Client Files/a.log ok",
      });
      assert.ok(
        !directUsersOut.summary.includes("Documents") &&
          !directUsersOut.summary.includes("Client Files") &&
          !directUsersOut.summary.includes("a.log"),
        `Direct sanitizer leaked trailing /Users space segments: ${directUsersOut.summary} (reopened F1)`,
      );
    } finally {
      fs.rmSync(r2F1Dir, { recursive: true, force: true });
    }

    // 2. Reopened F2: Pairing token embedding username AND hyphen-delimited UUID + suffix in passive Codex cwd basename is scrubbed whole
    const uuidTok = `tok_${realUser}-12345678-1234-1234-1234-123456789abc-tail99`;
    const r2F2Home = makeTempDir("kanshan-r2-f2-uuid-tok-");
    const r2F2Ws = path.join(r2F2Home, uuidTok);
    fs.mkdirSync(r2F2Ws, { recursive: true });
    const prevCodexHomeR2F2 = process.env.CODEX_HOME;
    process.env.CODEX_HOME = r2F2Home;
    try {
      const nowR2F2 = Date.now();
      const db = new DatabaseSync(path.join(r2F2Home, "state_5.sqlite"));
      db.exec(`CREATE TABLE threads (
        id TEXT, title TEXT, cwd TEXT, tokens_used INTEGER,
        updated_at_ms INTEGER, created_at_ms INTEGER, model TEXT,
        archived INTEGER, updated_at INTEGER,
        originator TEXT, thread_source TEXT, source TEXT
      );`);
      db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "r2-f2-uuid-thr",
        "ignored",
        r2F2Ws,
        100,
        nowR2F2 - 1000,
        nowR2F2 - 5000,
        "gpt-5-codex",
        0,
        Math.floor(nowR2F2 / 1000),
        null,
        "user",
        "cli",
      );
      db.close();
      const found = collectCodexSessions(nowR2F2, 2, null);
      assert.equal(found.length, 1);
      const out = sanitizeSessionForPublicSync(found[0], {
        authToken: uuidTok,
        username: realUser,
      });
      const dump = JSON.stringify(out);
      assert.ok(!dump.includes("tail99"), `UUID-embedded token suffix survived in Codex public sync: ${dump} (reopened F2)`);
      assert.ok(!dump.includes("tok_"), `UUID-embedded token prefix survived in Codex public sync: ${dump} (reopened F2)`);
      assert.ok(out.projectName.includes("口令已脱敏") && out.sessionTitle.includes("口令已脱敏"));
    } finally {
      if (prevCodexHomeR2F2 === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHomeR2F2;
      fs.rmSync(r2F2Home, { recursive: true, force: true });
    }

    // 3. Reopened F5: Watcher name > 24 chars (`EngineeringAutomationRunner`) carries forward rescue note & coffee boost from pinned base de0983e
    const r2F5Dir = makeTempDir("kanshan-r2-f5-longname-");
    try {
      fs.writeFileSync(path.join(r2F5Dir, "run.jsonl"), '{"ok":true}\n');
      const longWatcherName = "EngineeringAutomationRunner"; // 27 chars (> 24)
      const pinnedBaseName = redactText(longWatcherName, 24);
      const pinnedLegacyId = redactText(
        `custom-${pinnedBaseName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-run`,
        64,
      );
      const storageMap = new Map<string, unknown>();
      const fakeDoState = {
        storage: {
          get: async <T,>(key: string) => storageMap.get(key) as T | undefined,
          put: async (key: string, val: unknown) => {
            storageMap.set(key, structuredClone(val));
          },
        },
      } as unknown as DurableObjectState;
      const room = new OfficeRoom(fakeDoState);
      await room.fetch(
        new Request("https://room.local/bridge/sync?roomId=r2-f5", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sources: ["mcp-custom"],
            sessions: [
              {
                sessionId: pinnedLegacyId,
                source: "mcp-custom",
                sessionTitle: `${pinnedBaseName} run`,
                projectName: "demo",
                state: "working",
                summary: `${pinnedBaseName} 正在写入活动日志`,
                tokensUsed: 900,
                completedTasks: 0,
                rescuedErrors: 0,
                deskIndex: 0,
                startedAt: Date.now() - 5000,
                updatedAt: Date.now(),
              },
            ],
          }),
        }),
      );
      await room.fetch(
        new Request("https://room.local/interact?roomId=r2-f5", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "attach_rescue",
            sessionId: pinnedLegacyId,
            rescueNote: {
              question: "Long watcher error",
              answer: "Restart runner daemon",
              references: [],
              createdAt: Date.now(),
            },
          }),
        }),
      );
      await room.fetch(
        new Request("https://room.local/interact?roomId=r2-f5", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "feed_coffee", sessionId: pinnedLegacyId }),
        }),
      );

      const upgradedRules = loadCustomWatchRules(["--watch", `${longWatcherName}=${r2F5Dir}`], r2F5Dir);
      const upgradedSess = collectGenericDirectorySessions(Date.now(), upgradedRules, false, 60_000, null);
      assert.equal(upgradedSess.length, 1);
      const upgradedPublic = sanitizeSessionForPublicSync(upgradedSess[0]);
      const syncResp = await room.fetch(
        new Request("https://room.local/bridge/sync?roomId=r2-f5", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sources: ["mcp-custom"], sessions: [upgradedPublic] }),
        }),
      );
      assert.equal(syncResp.status, 200);
      const syncBody = (await syncResp.json()) as { room: { sessions: KanshanSession[] } };
      assert.equal(
        syncBody.room.sessions[0]?.rescueNote?.answer,
        "Restart runner daemon",
        "Rescue note must carry forward for >24-char watcher labels truncated in base de0983e (reopened F5)",
      );
      assert.ok(
        (syncBody.room.sessions[0]?.coffeeBoostUntil ?? 0) > Date.now(),
        "Coffee boost must carry forward for >24-char watcher labels (reopened F5)",
      );
    } finally {
      fs.rmSync(r2F5Dir, { recursive: true, force: true });
    }

    // 4. R2-1 & R2-2: Pi normal prompt held in async input hook stays aborted across early abort ACK, and delayed handled ACK for A cannot clear B
    const r2Pi = new PiManagedSession(
      { provider: "pi-durable", cwd: process.cwd(), prompt: "", permissionMode: "host-write" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    const r2Sent: Array<{ id?: string; type: string; message?: string }> = [];
    const heldHook: { release: (() => void) | null } = { release: null };
    (r2Pi as unknown as { proc: unknown }).proc = {
      stdin: new Writable({
        write(chunk, _enc, cb) {
          const cmd = JSON.parse(chunk.toString("utf8").trim()) as { id?: string; type: string; message?: string };
          r2Sent.push(cmd);
          cb(null);
          if (cmd.type === "prompt" && cmd.message === "held-normal-prompt") {
            heldHook.release = () => {
              r2Pi.handleEvent({ type: "response", id: cmd.id, command: "prompt", success: true });
              r2Pi.handleEvent({ type: "agent_start" });
            };
          } else if (cmd.type === "abort" || cmd.type === "clear_queue") {
            queueMicrotask(() => {
              r2Pi.handleEvent({ type: "response", id: cmd.id, command: cmd.type, success: true });
            });
          } else if (cmd.type === "prompt" && cmd.message === "prompt-B") {
            // Hold prompt B in its input hook too
          }
        },
      }),
    };
    const heldP = r2Pi.sendMessage("held-normal-prompt", 2000);
    await new Promise((r) => setTimeout(r, 10));
    await r2Pi.interrupt();
    // Let initial clear_queue and abort ACKs arrive BEFORE the input hook releases
    await new Promise((r) => setTimeout(r, 15));
    const abortsBeforeRelease = r2Sent.filter((m) => m.type === "abort").length;
    assert.equal(abortsBeforeRelease, 1);
    heldHook.release?.();
    await heldP;
    const abortsAfterRelease = r2Sent.filter((m) => m.type === "abort").length;
    assert.ok(
      abortsAfterRelease > abortsBeforeRelease,
      `Stopped normal prompt released from async input hook must trigger a re-abort on agent_start (R2-1), sent=${JSON.stringify(r2Sent)}`,
    );
    r2Pi.handleEvent({ type: "agent_end", messages: [{ role: "assistant", stopReason: "aborted" }] });
    assert.equal(r2Pi.snapshot.state, "idle");

    // R2-2: Start prompt B, then deliver a delayed `handled` ACK for an unrelated earlier prompt A -> B must stay interruptible
    const promptB = r2Pi.sendMessage("prompt-B", 2000);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(r2Pi.snapshot.canInterrupt, true);
    r2Pi.handleEvent({
      type: "response",
      id: "p-old-command-A",
      command: "prompt",
      success: true,
      disposition: "handled",
    });
    assert.equal(
      r2Pi.snapshot.canInterrupt,
      true,
      "Delayed handled ACK from older command A must not clear prompt B's canInterrupt (R2-2)",
    );
    const promptBCmd = r2Sent.find((m) => m.message === "prompt-B");
    assert.ok(promptBCmd?.id);
    r2Pi.handleEvent({ type: "response", id: promptBCmd.id, command: "prompt", success: true });
    await promptB;

    // 5. R2-3: Long valid CSS color string in palette is never truncated into an invalid color
    const longCssColor = "rgba(10.123456789, 20.123456789, 30.123456789, 0.5)";
    const r23Res = validateThemePack({
      id: "long-rgba-garden",
      name: "Long RGBA Garden",
      proceduralStyle: "garden",
      palette: { floorPrimary: longCssColor },
    });
    assert.equal(r23Res.ok, true);
    if (r23Res.ok) {
      assert.equal(
        r23Res.theme.palette.floorPrimary,
        longCssColor,
        "Valid long CSS color must be stored intact without truncation (R2-3)",
      );
    }

    // 6. P2 hardening: F7 (Claude control_cancel_request & Stop approval clearing), F8 (Codex legacy v1 approval schema), F10 (oversized body drain)
    const f7Claude = new StreamJsonManagedSession(
      "claude-code",
      { provider: "claude-code", cwd: process.cwd(), prompt: "", permissionMode: "ask" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    f7Claude.handleEvent({
      type: "control_request",
      request_id: "req-cancel-1",
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo hi" } },
    });
    assert.equal(f7Claude.snapshot.pendingApprovals.length, 1);
    const canceledApId = f7Claude.snapshot.pendingApprovals[0].id;
    f7Claude.handleEvent({ type: "control_cancel_request", request_id: "req-cancel-1" });
    assert.equal(f7Claude.snapshot.pendingApprovals.length, 0, "control_cancel_request must clear pending approval (F7)");
    const staleReply = await f7Claude.respondApproval(canceledApId, "allow");
    assert.equal(staleReply.ok, false, "Responding to canceled Claude approval must fail (F7)");

    const f8Replies: Array<{ id: string | number; result: Record<string, unknown> }> = [];
    const f8Host = new CodexAppServerHost();
    f8Host.replyAsync = async (id, result) => {
      f8Replies.push({ id, result });
      return true;
    };
    const f8Codex = new CodexManagedSession(
      f8Host,
      { provider: "codex", cwd: process.cwd(), prompt: "", permissionMode: "ask" },
      "main",
      { onUpdate: () => {} },
      () => undefined,
    );
    const f8Internal = f8Codex as unknown as {
      handleServerRequest: (id: string | number, method: string, params: Record<string, unknown>) => void;
    };
    f8Internal.handleServerRequest(77, "execCommandApproval", { command: "ls" });
    assert.equal(f8Codex.snapshot.pendingApprovals.length, 1);
    const f8Res = await f8Codex.respondApproval(f8Codex.snapshot.pendingApprovals[0].id, "accept");
    assert.equal(f8Res.ok, true);
    assert.deepEqual(
      f8Replies[0],
      { id: 77, result: { decision: "approved" } },
      "Legacy execCommandApproval must send v1 decision 'approved' (F8)",
    );

    let drainedAllChunks = false;
    const oversizedReq = Readable.from(
      (async function* () {
        yield Buffer.alloc(40_000, 97);
        yield Buffer.alloc(40_000, 98);
        drainedAllChunks = true;
      })(),
    );
    const oversizedRes = await readJsonBody(oversizedReq as unknown as import("node:http").IncomingMessage, 64 * 1024);
    assert.equal(oversizedRes, null);
    assert.equal(drainedAllChunks, true, "readJsonBody must drain bounded oversized bodies instead of resetting stream (F10)");
  });

  it("closes fresh Round 1 findings F1–F10 with deterministic regressions", async () => {
    // F1: Inherited Object.prototype keys (`toString`, `constructor`, `valueOf`) never resolve to functions in UI maps
    const emptyRec: Record<string, { pendingApprovals: unknown[] }> = {};
    assert.equal(ownGet(emptyRec, "toString"), undefined);
    assert.equal(ownGet(emptyRec, "constructor"), undefined);
    assert.equal(ownGet(emptyRec, "valueOf"), undefined);
    const mergedProto = mergeManagedSnapshot(
      {},
      {
        sessionId: "toString",
        provider: "codex",
        title: "t",
        cwd: "/tmp",
        projectName: "proj",
        state: "working",
        permissionMode: "read-only",
        tokensUsed: 1,
        completedTasks: 0,
        startedAt: 1,
        updatedAt: 10,
        messages: [],
        pendingApprovals: [],
        canInterrupt: true,
        exited: false,
      },
      new Set(),
    );
    assert.equal(ownGet(mergedProto, "toString")?.sessionId, "toString");

    // F2: Relative filesystem paths in `model` (and other public fields) are scrubbed while standard provider/model IDs survive
    const baseSess: KanshanSession = {
      sessionId: "pi:0123456789abcdef",
      source: "pi-durable",
      sessionTitle: "demo",
      projectName: "demo",
      state: "working",
      summary: "using ./models/local.gguf and ../weights/secret.bin",
      model: "./models/local.gguf",
      tokensUsed: 10,
      completedTasks: 0,
      rescuedErrors: 0,
      deskIndex: 0,
      startedAt: 1,
      updatedAt: 2,
    };
    const relDotOut = sanitizeSessionForPublicSync(baseSess);
    assert.ok(!JSON.stringify(relDotOut).includes("local.gguf"), `Relative ./ path leaked: ${JSON.stringify(relDotOut)} (F2)`);
    assert.ok(!JSON.stringify(relDotOut).includes("weights"), `Relative ../ path leaked: ${JSON.stringify(relDotOut)} (F2)`);
    const relBareOut = sanitizeSessionForPublicSync({ ...baseSess, model: "models/local.gguf" });
    assert.ok(!relBareOut.model?.includes("local.gguf"), `Bare relative model file path leaked: ${relBareOut.model} (F2)`);
    const normalModelOut = sanitizeSessionForPublicSync({ ...baseSess, model: "anthropic/claude-sonnet-4" });
    assert.equal(normalModelOut.model, "anthropic/claude-sonnet-4");

    // F3: Manual zhihu-task created while bridge/sync awaits legacy-ID hashing is NOT erased when sync commits
    {
      const storageMap = new Map<string, unknown>();
      const fakeDoState = {
        storage: {
          get: async <T,>(key: string) => storageMap.get(key) as T | undefined,
          put: async (key: string, val: unknown) => {
            storageMap.set(key, structuredClone(val));
          },
        },
      } as unknown as DurableObjectState;
      const room = new OfficeRoom(fakeDoState);
      // Seed an existing legacy watcher session
      await room.fetch(
        new Request("https://room.local/bridge/sync?roomId=f3-race", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sources: ["mcp-custom"],
            sessions: [
              {
                sessionId: "custom-oldtool-run",
                source: "mcp-custom",
                sessionTitle: "OldTool run",
                projectName: "demo",
                state: "working",
                summary: "running",
                tokensUsed: 100,
                completedTasks: 0,
                rescuedErrors: 0,
                deskIndex: 0,
                startedAt: 1,
                updatedAt: 2,
              },
            ],
          }),
        }),
      );
      const origDigest = crypto.subtle.digest.bind(crypto.subtle);
      let releaseDigest: (() => void) | null = null;
      let digestEnteredResolve: (() => void) | null = null;
      const digestEntered = new Promise<void>((resolve) => {
        digestEnteredResolve = resolve;
      });
      let pausedOnce = false;
      (crypto.subtle as unknown as { digest: typeof crypto.subtle.digest }).digest = async (alg, data) => {
        if (!pausedOnce) {
          pausedOnce = true;
          digestEnteredResolve?.();
          await new Promise<void>((resolve) => {
            releaseDigest = resolve;
          });
        }
        return origDigest(alg, data);
      };
      try {
        const legacyHash = crypto.createHash("sha256").update("custom-oldtool-run").digest("hex").slice(0, 24);
        const syncPromise = room.fetch(
          new Request("https://room.local/bridge/sync?roomId=f3-race", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sources: ["mcp-custom"],
              sessions: [
                {
                  sessionId: "custom-0123456789abcdef",
                  legacySessionIdHash: legacyHash,
                  source: "mcp-custom",
                  sessionTitle: "OldTool run",
                  projectName: "demo",
                  state: "working",
                  summary: "running",
                  tokensUsed: 200,
                  completedTasks: 0,
                  rescuedErrors: 0,
                  deskIndex: 0,
                  startedAt: 1,
                  updatedAt: 3,
                },
              ],
            }),
          }),
        );
        await digestEntered;
        // Create a manual zhihu-task WHILE bridge/sync is awaiting digest
        const createResp = await room.fetch(
          new Request("https://room.local/events?roomId=f3-race", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              event: {
                sessionId: "zhihu-manual-task-1",
                source: "zhihu-task",
                sessionTitle: "Manual Task During Sync",
                projectName: "zhihu",
                type: "task_started",
                status: "working",
                summary: "created mid-digest",
              },
            }),
          }),
        );
        assert.equal(createResp.status, 200);
        (releaseDigest as (() => void) | null)?.();
        const syncResp = await syncPromise;
        assert.equal(syncResp.status, 200);
        const stateResp = await room.fetch(new Request("https://room.local/state?roomId=f3-race"));
        const finalState = (await stateResp.json()) as { room: { sessions: KanshanSession[] } };
        assert.ok(
          finalState.room.sessions.some((s) => s.sessionId === "zhihu-manual-task-1"),
          `Manual zhihu-task created during legacy-ID digest was lost: ${JSON.stringify(finalState.room.sessions.map((s) => s.sessionId))} (F3)`,
        );
      } finally {
        (crypto.subtle as unknown as { digest: typeof crypto.subtle.digest }).digest = origDigest;
      }
    }

    // F4: Ambiguous initial-turn timeout returns HTTP 202 with retained live session & resolveMutationOutcome commits it on same pairing
    {
      const f4Tok = "f4_ambiguous_timeout_tok_0123456789";
      const retainedSnap = {
        sessionId: "managed:codex:ambig01",
        provider: "codex" as const,
        title: "Ambiguous Task",
        cwd: process.cwd(),
        projectName: "kanshan-desk",
        state: "thinking" as const,
        permissionMode: "read-only" as const,
        tokensUsed: 0,
        completedTasks: 0,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        messages: [],
        pendingApprovals: [],
        canInterrupt: true,
        exited: false,
      };
      const fakeMgr = {
        getProviders: () => [],
        listSnapshots: () => [retainedSnap],
        listWorkspaces: () => [],
        subscribe: () => () => {},
        startSession: async () => {
          const e = new Error("Codex 初始轮次确认超时，会话仍在运行") as Error & {
            liveSession?: typeof retainedSnap;
          };
          e.liveSession = retainedSnap;
          throw e;
        },
      } as unknown as ManagedRuntimeManager;
      const srv = await bindLocalActionServer(0, { authToken: f4Tok, manager: fakeMgr });
      try {
        const addr = srv.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const resp = await fetch(`http://127.0.0.1:${port}/managed/sessions`, {
          method: "POST",
          headers: {
            Origin: "https://agentpet.4dgames.space",
            "Content-Type": "application/json",
            "X-Bridge-Token": f4Tok,
          },
          body: JSON.stringify({
            provider: "codex",
            cwd: process.cwd(),
            prompt: "do work",
            permissionMode: "read-only",
          }),
        });
        assert.equal(resp.status, 202, "Ambiguous live timeout must return HTTP 202 with retained session (F4)");
        const body = (await resp.json()) as { ok: boolean; session?: { sessionId: string }; message?: string };
        assert.equal(body.ok, false);
        assert.equal(body.session?.sessionId, "managed:codex:ambig01");
        const outcome = resolveMutationOutcome({
          dataOk: body.ok,
          session: body.session,
          message: body.message,
          reqAuthEpoch: 5,
          currentAuthEpoch: 5,
          hasValidToken: true,
          canCommitPrivate: true,
        });
        assert.equal(outcome.ok, false);
        assert.equal(outcome.session?.sessionId, "managed:codex:ambig01");
        assert.equal(outcome.shouldCommit, true);
        const crossPair = resolveMutationOutcome({
          dataOk: body.ok,
          session: body.session,
          message: body.message,
          reqAuthEpoch: 5,
          currentAuthEpoch: 6,
          hasValidToken: true,
          canCommitPrivate: true,
        });
        assert.equal(crossPair.session, undefined);
        assert.equal(crossPair.shouldCommit, false);
      } finally {
        srv.closeAllConnections?.();
        srv.close();
      }
    }

    // F5: Pi prompt ACK + agent_start + agent_end arriving before sendMessage continuation must NOT overwrite state back to thinking
    {
      const f5Pi = new PiManagedSession(
        { provider: "pi-durable", cwd: process.cwd(), prompt: "", permissionMode: "host-write" },
        "main",
        { onUpdate: () => {} },
        () => undefined,
      );
      const sentTypes: string[] = [];
      (f5Pi as unknown as { proc: unknown }).proc = {
        stdin: new Writable({
          write(chunk, _enc, cb) {
            const cmd = JSON.parse(chunk.toString("utf8").trim()) as { id?: string; type: string };
            sentTypes.push(cmd.type);
            if (sentTypes.length === 1) {
              // Deliver response + agent_start + agent_end BEFORE invoking write callback so continuation runs after turn completes
              f5Pi.handleEvent({ type: "response", id: cmd.id, command: "prompt", success: true });
              f5Pi.handleEvent({ type: "agent_start" });
              f5Pi.handleEvent({
                type: "agent_end",
                messages: [{ role: "assistant", stopReason: "end_turn" }],
              });
              setImmediate(() => cb(null));
            } else {
              cb(null);
              queueMicrotask(() => {
                f5Pi.handleEvent({ type: "response", id: cmd.id, command: cmd.type, success: true });
              });
            }
          },
        }),
      };
      await f5Pi.sendMessage("fast turn", 2000);
      assert.equal(f5Pi.snapshot.state, "complete", "Completed Pi turn must not be overwritten back to thinking (F5)");
      assert.equal(f5Pi.snapshot.canInterrupt, false, "Completed Pi turn must not re-enable Stop (F5)");
      await f5Pi.sendMessage("second turn", 2000);
      assert.deepEqual(
        sentTypes,
        ["prompt", "prompt"],
        "Second message after completed fast Pi turn must be sent as `prompt`, not `steer` (F5)",
      );
    }

    // F6: StreamJsonManagedSession spawns the exact probed binaryPath even if PATH precedence changes later
    if (process.platform !== "win32") {
      const f6Root = makeTempDir("kanshan-f6-binpath-");
      const dirA = path.join(f6Root, "dirA");
      const dirB = path.join(f6Root, "dirB");
      const markerFile = path.join(f6Root, "ran-from.txt");
      fs.mkdirSync(dirA, { recursive: true });
      fs.mkdirSync(dirB, { recursive: true });
      const makeStub = (dir: string, tag: string) => {
        const fp = path.join(dir, "claude");
        fs.writeFileSync(
          fp,
          `#!/bin/sh
if [ "$1" = "--help" ]; then
  echo "--input-format --output-format --permission-prompts --resume --fork-session --include-partial-messages"
  exit 0
fi
if [ "$1" = "auth" ]; then
  echo '{"loggedIn":true}'
  exit 0
fi
echo "${tag}" > "${markerFile}"
echo '{"type":"system","subtype":"init","model":"claude-stub"}'
read line
exit 0
`,
          { mode: 0o755 },
        );
        return fp;
      };
      makeStub(dirA, "BIN_A");
      const prevPath = process.env.PATH;
      try {
        clearProviderProbeCache();
        process.env.PATH = `${dirA}${path.delimiter}${prevPath || ""}`;
        const probed = await probeManagedProvidersAsync(true);
        const ccDesc = probed.find((p) => p.id === "claude-code");
        assert.equal(ccDesc?.available, true);
        assert.ok(ccDesc?.binaryPath && ccDesc.binaryPath.startsWith(dirA));

        // Now install a different claude binary earlier in PATH while probe cache is active
        makeStub(dirB, "BIN_B");
        process.env.PATH = `${dirB}${path.delimiter}${dirA}${path.delimiter}${prevPath || ""}`;

        const sess = new StreamJsonManagedSession(
          "claude-code",
          { provider: "claude-code", cwd: f6Root, prompt: "", permissionMode: "ask" },
          "main",
          { onUpdate: () => {} },
          () => undefined,
        );
        await sess.start("");
        await sess.close({ force: true });
        assert.equal(
          fs.readFileSync(markerFile, "utf8").trim(),
          "BIN_A",
          "Driver must launch the probed binaryPath (BIN_A), not newly shadowed BIN_B (F6)",
        );
      } finally {
        clearProviderProbeCache();
        process.env.PATH = prevPath;
        fs.rmSync(f6Root, { recursive: true, force: true });
      }
    }

    // F7: K-Station non-opaque log filename carries forward rescue note & coffee boost across upgrade via legacySessionIdHash
    {
      const ksHome = makeTempDir("kanshan-f7-kstation-");
      const sessDir = path.join(ksHome, "sessions");
      fs.mkdirSync(sessDir, { recursive: true });
      fs.writeFileSync(
        path.join(sessDir, "readable-session.jsonl"),
        JSON.stringify({ type: "assistant", cwd: ksHome }),
      );
      const prevKs = process.env.KSTATION_HOME;
      process.env.KSTATION_HOME = ksHome;
      try {
        const storageMap = new Map<string, unknown>();
        const fakeDoState = {
          storage: {
            get: async <T,>(key: string) => storageMap.get(key) as T | undefined,
            put: async (key: string, val: unknown) => {
              storageMap.set(key, structuredClone(val));
            },
          },
        } as unknown as DurableObjectState;
        const room = new OfficeRoom(fakeDoState);
        const legacyKsId = "kstation:readable-session";
        await room.fetch(
          new Request("https://room.local/bridge/sync?roomId=f7-ks", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sources: ["kstation"],
              sessions: [
                {
                  sessionId: legacyKsId,
                  source: "kstation",
                  sessionTitle: "readable-session",
                  projectName: "demo",
                  state: "working",
                  summary: "working",
                  tokensUsed: 500,
                  completedTasks: 0,
                  rescuedErrors: 0,
                  deskIndex: 0,
                  startedAt: Date.now() - 5000,
                  updatedAt: Date.now(),
                },
              ],
            }),
          }),
        );
        await room.fetch(
          new Request("https://room.local/interact?roomId=f7-ks", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "attach_rescue",
              sessionId: legacyKsId,
              rescueNote: {
                question: "KS issue",
                answer: "KS rescue preserved",
                references: [],
                createdAt: Date.now(),
              },
            }),
          }),
        );
        await room.fetch(
          new Request("https://room.local/interact?roomId=f7-ks", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "feed_coffee", sessionId: legacyKsId }),
          }),
        );

        const upgraded = collectKStationSessions(Date.now(), null).filter((s) =>
          s.sessionId.startsWith("kstation:") && s.legacySessionIdHash,
        );
        assert.equal(upgraded.length, 1);
        const pub = sanitizeSessionForPublicSync(upgraded[0]);
        assert.match(pub.legacySessionIdHash || "", /^[0-9a-f]{24}$/);
        const syncResp = await room.fetch(
          new Request("https://room.local/bridge/sync?roomId=f7-ks", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sources: ["kstation"], sessions: [pub] }),
          }),
        );
        const body = (await syncResp.json()) as { room: { sessions: KanshanSession[] } };
        assert.equal(body.room.sessions[0]?.rescueNote?.answer, "KS rescue preserved", "K-Station rescue note lost on upgrade (F7)");
        assert.ok((body.room.sessions[0]?.coffeeBoostUntil ?? 0) > Date.now(), "K-Station coffee boost lost on upgrade (F7)");
        assert.equal(body.room.sessions[0]?.rescuedErrors, 1);
      } finally {
        if (prevKs === undefined) delete process.env.KSTATION_HOME;
        else process.env.KSTATION_HOME = prevKs;
        fs.rmSync(ksHome, { recursive: true, force: true });
      }
    }

    // F8: Pi collector honors explicit live `pi --session <uuid>` binding even when transcript is older than maxIdleAgeMs
    {
      const piHome = makeTempDir("kanshan-f8-pi-old-");
      const piWork = makeTempDir("kanshan-f8-pi-cwd-");
      const sessDir = path.join(piHome, ".pi", "agent", "sessions", "proj");
      fs.mkdirSync(sessDir, { recursive: true });
      const oldUuid = "11223344-5566-7788-99aa-bbccddeeff00";
      const fp = path.join(sessDir, `2026-12-01_${oldUuid}.jsonl`);
      fs.writeFileSync(fp, `${JSON.stringify({ cwd: piWork, modelId: "gpt-5" })}\n`);
      const oldTime = new Date(Date.now() - 2 * 60 * 60_000);
      fs.utimesSync(fp, oldTime, oldTime);
      const prevHomeF8 = process.env.HOME;
      const prevWb = process.env.PI_WORKBENCH_URL;
      process.env.HOME = piHome;
      process.env.PI_WORKBENCH_URL = "http://127.0.0.1:1"; // offline workbench -> no runningIds
      try {
        const snap = createProcessSnapshot(
          [`4242 1 ttys001 /usr/local/bin/pi --session ${oldUuid}`],
          new Map([[4242, piWork]]),
        );
        const found = await collectPiDurableSessions(Date.now(), 2, 15 * 60_000, snap);
        assert.equal(found.length, 1, "Explicitly resumed older Pi transcript must be collected (F8)");
        const targetF8 = getLocalTarget(found[0].sessionId);
        assert.equal(targetF8?.adoptSpec?.externalId, fp, "Resumed older Pi transcript must register adoption target (F8)");
        assert.equal(targetF8?.adoptSpec?.cwd, piWork, "Resumed older Pi transcript must keep valid local cwd (F8)");

        // Also verify relative-path `--session ./<file>.jsonl` resolved against the live process cwd (F8)
        const relSnap = createProcessSnapshot(
          [`4243 1 ttys002 /usr/local/bin/pi --session ./2026-12-01_${oldUuid}.jsonl`],
          new Map([[4243, sessDir]]),
        );
        const foundRel = await collectPiDurableSessions(Date.now(), 2, 15 * 60_000, relSnap);
        assert.equal(foundRel.length, 1, "Relative-path resumed older Pi transcript must be collected (F8)");
      } finally {
        if (prevHomeF8 === undefined) delete process.env.HOME;
        else process.env.HOME = prevHomeF8;
        if (prevWb === undefined) delete process.env.PI_WORKBENCH_URL;
        else process.env.PI_WORKBENCH_URL = prevWb;
        fs.rmSync(piHome, { recursive: true, force: true });
        fs.rmSync(piWork, { recursive: true, force: true });
      }
    }

    // F9: verify-smoke.mjs asserts a denied workspace write in live read-only smoke
    const smokeText = fs.readFileSync(path.resolve(process.cwd(), "scripts/verify-smoke.mjs"), "utf8");
    assert.ok(
      smokeText.includes("readonly-forbidden.txt") && smokeText.includes("fs.existsSync(readOnlySentinelFile)"),
      "verify-smoke.mjs must exercise and verify a denied write in read-only smoke (F9)",
    );
  });
});
