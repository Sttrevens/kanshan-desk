import assert from "node:assert/strict";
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
import { collectCodexSessions } from "../src/adapters/codex.ts";
import {
  collectGenericDirectorySessions,
  loadCustomWatchRules,
} from "../src/adapters/generic-dir.ts";
import { collectKStationSessions } from "../src/adapters/kstation.ts";
import {
  clearLocalTargets,
  getLocalTarget,
  registerLocalTarget,
  startLocalActionServer,
} from "../src/local-actions.ts";
import { loadOrCreateBridgeToken } from "../src/bridge-auth.ts";
import { ManagedRuntimeManager } from "../src/runtime/manager.ts";
import { createProcessSnapshot, filterLiveSessions } from "../src/runtime-liveness.ts";
import { sanitizeProjectName, type KanshanSession } from "../../shared/src/index.ts";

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
    assert.equal(byTitle.sessionTitle, "修复登录问题");
    assert.ok(byTitle.projectName.includes("kanshan-desk"));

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
      const desk = sessions.find((s) => s.sessionTitle === "桌面端主任务");
      const cli = sessions.find((s) => s.sessionTitle === "终端 TUI 任务");
      assert.ok(desk && cli);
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

  it("keeps explicit titles but redacts paths inside them", () => {
    const sessDir = path.join(ksHome, "sessions2");
    fs.mkdirSync(sessDir, { recursive: true });
    const fp = path.join(sessDir, "readable-session.jsonl");
    fs.writeFileSync(
      fp,
      JSON.stringify({ type: "assistant", title: "修复 /Users/bob/secret 的构建", cwd: "/Users/bob/secret/proj-x" }),
    );

    const sessions = collectKStationSessions(Date.now());
    const mine = sessions.find((s) => s.sessionId === "kstation:readable-session");
    assert.ok(mine);
    assert.ok(mine.sessionTitle.includes("修复"));
    assert.ok(!mine.sessionTitle.includes("bob"));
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
  const server = startLocalActionServer(47991);
  after(() => {
    clearLocalTargets();
    server?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("keeps raw cwd local, exposes hints safely, and blocks disallowed origins", async () => {
    const hints = registerLocalTarget({
      sessionId: "codex:abc123",
      source: "codex",
      cwd: dir,
      appName: "Terminal",
      appLabel: "Terminal",
      resumeCmd: "codex resume abc123",
    });
    assert.equal(hints.canOpenFolder, true);
    assert.equal(hints.canResumeTerminal, true);
    assert.ok(!JSON.stringify(hints).includes(dir));
    assert.equal(getLocalTarget("codex:abc123")?.cwd, dir);

    const okResp = await fetch("http://127.0.0.1:47991/health", {
      headers: { Origin: "https://agentpet.4dgames.space" },
    });
    assert.equal(okResp.status, 200);
    const body = (await okResp.json()) as { ok: boolean; targets: Array<{ sessionId: string }> };
    assert.equal(body.ok, true);
    assert.ok(body.targets.some((t) => t.sessionId === "codex:abc123"));

    const evilResp = await fetch("http://127.0.0.1:47991/health", {
      headers: { Origin: "https://evil.example" },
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
    } finally {
      fs.rmSync(repoA, { recursive: true, force: true });
      fs.rmSync(repoB, { recursive: true, force: true });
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
});
