import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import {
  loadOrCreateBridgeToken,
  removeBridgeRuntimeInfo,
  writeBridgeRuntimeInfo,
} from "../src/bridge-auth.ts";
import { collectAllLocalSessions, sanitizeSessionForPublicSync } from "../src/cli.ts";
import {
  getHooksStatus,
  installHooks,
  KANSHAN_HOOK_MARKER,
  resolveHookReporterPath,
  uninstallHooks,
} from "../src/hook-installer.ts";
import { HookPresenceStore, normalizeHookPayload } from "../src/hook-presence.ts";
import { extractSafeHookMetadata, reportHookEvent } from "../src/hook-reporter.mjs";
import { bindLocalActionServer } from "../src/local-actions.ts";
import { buildCanonicalSpawnEnv } from "../src/runtime/providers-probe.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runNodeAsync(
  args: string[],
  options: { input?: string; env?: NodeJS.ProcessEnv },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
    if (options.input !== undefined) {
      child.stdin.end(options.input);
    } else {
      child.stdin.end();
    }
  });
}

describe("authoritative lifecycle hooks (HookPresenceStore, /hooks/event, reporter, installer)", () => {
  const workDir = makeTempDir("kanshan-hooks-test-");
  const tokenFile = path.join(workDir, "bridge-token");
  const runtimeFile = path.join(workDir, "bridge-runtime.json");
  const token = loadOrCreateBridgeToken({ tokenFile });
  const hookPresence = new HookPresenceStore();
  let syncTriggers = 0;

  after(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it("extracts strictly non-sensitive metadata and strips prompts/tool inputs", () => {
    const meta = extractSafeHookMetadata(
      {
        session_id: "sess-abc-123",
        hook_event_name: "PreToolUse",
        cwd: workDir,
        tool_name: "Bash",
        prompt: "TOP_SECRET_USER_PROMPT",
        tool_input: { command: "cat ~/.ssh/id_rsa" },
        tool_response: "PRIVATE_KEY_DATA",
      },
      { source: "claude-code", resolvePid: false },
    );
    assert.equal(meta.source, "claude-code");
    assert.equal(meta.event, "PreToolUse");
    assert.equal(meta.sessionId, "sess-abc-123");
    assert.equal(meta.toolName, "Bash");
    assert.equal("prompt" in meta, false);
    assert.equal("tool_input" in meta, false);
    assert.equal("tool_response" in meta, false);
  });

  it("tracks full start/working/tool/idle/end lifecycle, blocks passive ghost resurrection, and reaps dead PIDs", () => {
    const store = new HookPresenceStore();
    const now = Date.now();

    // 1. Session starts & works
    const r1 = store.recordEvent(
      {
        source: "codex",
        event: "SessionStart",
        session_id: "codex-live-001",
        cwd: workDir,
        pid: 424242,
      },
      now,
    );
    assert.equal(r1.ok, true);
    assert.equal(r1.ended, false);

    store.recordEvent(
      {
        source: "codex",
        event: "PreToolUse",
        session_id: "codex-live-001",
        tool_name: "exec_command",
        cwd: workDir,
        pid: 424242,
      },
      now + 1000,
    );

    const active = store.toKanshanSessions(now + 2000, undefined, (pid) => pid === 424242);
    assert.equal(active.length, 1);
    assert.equal(active[0].source, "codex");
    assert.equal(active[0].state, "tool");
    assert.ok(store.getExcludedExternalIds(now + 2000).has("codex-live-001"));

    // 2. Explicit SessionEnd deletes active session AND keeps tombstone to block passive ghosts
    const rEnd = store.recordEvent(
      {
        source: "codex",
        event: "SessionEnd",
        session_id: "codex-live-001",
        cwd: workDir,
      },
      now + 3000,
    );
    assert.equal(rEnd.ok, true);
    assert.equal(rEnd.ended, true);
    assert.equal(store.toKanshanSessions(now + 3500, undefined, () => true).length, 0);
    assert.equal(store.getExcludedExternalIds(now + 3500).has("codex-live-001"), true);

    // 3. Re-resuming the same session ID clears tombstone cleanly
    store.recordEvent(
      {
        source: "codex",
        event: "UserPromptSubmit",
        session_id: "codex-live-001",
        cwd: workDir,
        pid: 555555,
      },
      now + 4000,
    );
    assert.equal(store.toKanshanSessions(now + 4500, undefined, (pid) => pid === 555555).length, 1);

    // 4. Hard crash (SIGKILL) without SessionEnd is reaped when PID disappears AND tombstoned
    const afterCrash = store.toKanshanSessions(now + 5000, undefined, () => false);
    assert.equal(afterCrash.length, 0);
    assert.equal(store.getExcludedExternalIds(now + 5000).has("codex-live-001"), true);

    // 5. Generic third-party custom agent (second example — no hardcoded tool branch)
    const customNorm = normalizeHookPayload({
      source: "my-custom-agent",
      event: "working",
      session_id: "custom-job-99",
      cwd: workDir,
    });
    assert.ok(customNorm);
    assert.equal(customNorm.source, "mcp-custom");
    assert.equal(customNorm.sourceLabel, "my-custom-agent");
  });

  it("enforces X-Bridge-Token + Origin security on POST /hooks/event and drives end-to-end CLI hook-reporter + tombstone suppression", async () => {
    const server = await bindLocalActionServer(0, {
      authToken: token,
      hookPresence,
      onTriggerSync: () => {
        syncTriggers += 1;
      },
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const port = addr.port;
    writeBridgeRuntimeInfo(port, { runtimeFile });

    // Create a temp CODEX_HOME with a matching thread so we verify SessionEnd blocks passive resurrection
    const tmpCodexHome = makeTempDir("kanshan-hooks-codex-");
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
      `INSERT INTO threads (id, title, cwd, tokens_used, updated_at, updated_at_ms, created_at_ms, model, archived, originator, thread_source, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'user', ?)`,
    ).run("hook-codex-thread-77", "secret prompt", workDir, 250, Math.floor(now / 1000), now, now - 5000, "gpt-5", "Codex Desktop", "vscode");
    db.close();

    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = tmpCodexHome;

    try {
      // Unauthenticated POST /hooks/event is rejected with 401
      const unauth = await fetch(`http://127.0.0.1:${port}/hooks/event`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "codex", event: "working", session_id: "x" }),
      });
      assert.equal(unauth.status, 401);

      // Untrusted browser Origin is rejected with 403 even with valid token
      const badOrigin = await fetch(`http://127.0.0.1:${port}/hooks/event`, {
        method: "POST",
        headers: {
          Origin: "https://evil.example.com",
          "Content-Type": "application/json",
          "X-Bridge-Token": token,
        },
        body: JSON.stringify({ source: "codex", event: "working", session_id: "x" }),
      });
      assert.equal(badOrigin.status, 403);

      // Bridge-managed child env suppresses hooks cleanly
      const managedEnv = buildCanonicalSpawnEnv();
      assert.equal(managedEnv.KANSHAN_MANAGED_CHILD, "1");
      const reporterPath = resolveHookReporterPath();
      const skippedRun = await runNodeAsync(
        [reporterPath, "--source", "codex", "--event", "working"],
        {
          input: JSON.stringify({ session_id: "managed-child-should-skip", cwd: workDir }),
          env: {
            ...process.env,
            KANSHAN_MANAGED_CHILD: "1",
            KANSHAN_BRIDGE_TOKEN_FILE: tokenFile,
            KANSHAN_BRIDGE_RUNTIME_FILE: runtimeFile,
          },
        },
      );
      assert.equal(skippedRun.status, 0);
      assert.equal(skippedRun.stdout, "");
      assert.equal(hookPresence.getActiveCount(), 0);

      // Real CLI hook-reporter invocation for arbitrary third-party tool (fixed second example)
      const customRun = await runNodeAsync(
        [reporterPath, "--source", "my-custom-agent", "--event", "working", "--pid", String(process.pid)],
        {
          input: JSON.stringify({
            session_id: "custom-cli-42",
            cwd: workDir,
            prompt: "NEVER_LEAK_THIS_PROMPT",
          }),
          env: {
            ...process.env,
            KANSHAN_MANAGED_CHILD: "0",
            KANSHAN_BRIDGE_TOKEN_FILE: tokenFile,
            KANSHAN_BRIDGE_RUNTIME_FILE: runtimeFile,
          },
        },
      );
      assert.equal(customRun.status, 0);
      assert.equal(customRun.stdout, "");
      assert.ok(syncTriggers >= 1);

      // Report Codex SessionStart then SessionEnd via reportHookEvent
      const startRes = await reportHookEvent(
        { source: "codex", event: "SessionStart", session_id: "hook-codex-thread-77", cwd: workDir, pid: process.pid },
        { tokenFile, runtimeFile, resolvePid: false, ignoreManagedGuard: true },
      );
      assert.equal(startRes.ok, true);

      const collectedLive = await collectAllLocalSessions([], undefined, [token], { hookPresence });
      const livePublic = collectedLive.sessions.map((s) =>
        sanitizeSessionForPublicSync(s, { authTokens: [token] }),
      );
      assert.ok(livePublic.some((s) => s.source === "mcp-custom" && s.sessionTitle.includes("my-custom-agent")));
      assert.ok(!JSON.stringify(livePublic).includes("NEVER_LEAK_THIS_PROMPT"));
      assert.ok(!JSON.stringify(livePublic).includes(token));
      // Only 1 codex desk (from hook), NOT duplicated by passive sqlite adapter
      assert.equal(livePublic.filter((s) => s.source === "codex").length, 1);

      // End Codex session -> tombstone removes active hook AND blocks passive sqlite resurrection
      const endRes = await reportHookEvent(
        { source: "codex", event: "SessionEnd", session_id: "hook-codex-thread-77", cwd: workDir },
        { tokenFile, runtimeFile, resolvePid: false, ignoreManagedGuard: true },
      );
      assert.equal(endRes.ok, true);
      const afterEnd = await collectAllLocalSessions([], undefined, [token], { hookPresence });
      assert.equal(
        afterEnd.sessions.filter((s) => s.source === "codex").length,
        0,
        "Ended Codex session must not resurrect from passive sqlite scanner",
      );

      // Authenticated /health reports active hookCount
      const healthResp = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { Origin: "https://agentpet.4dgames.space", "X-Bridge-Token": token },
      });
      assert.equal(healthResp.status, 200);
      const healthBody = (await healthResp.json()) as { hookCount?: number };
      assert.equal(healthBody.hookCount, 1);
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      removeBridgeRuntimeInfo({ runtimeFile });
      server.closeAllConnections?.();
      server.close();
      fs.rmSync(tmpCodexHome, { recursive: true, force: true });
    }
  });

  it("serves authenticated /hooks/status, /hooks/install, /hooks/uninstall with strict token + Origin and temp home isolation", async () => {
    const fakeHome = makeTempDir("kanshan-hooks-http-home-");
    fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".pi", "agent"), { recursive: true });

    const server = await bindLocalActionServer(0, {
      authToken: token,
      hooksHomeDir: fakeHome,
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const port = addr.port;
    const goodOrigin = "https://agentpet.4dgames.space";
    const base = `http://127.0.0.1:${port}`;

    type HookStatusBody = {
      ok?: boolean;
      hooks?: Array<{ tool: string; label: string; displayPath: string; detected: boolean; installed: boolean }>;
      results?: Array<{ tool: string; action: string }>;
    };

    try {
      // Unauthenticated GET /hooks/status is rejected with 401
      const unauth = await fetch(`${base}/hooks/status`, {
        headers: { Origin: goodOrigin },
      });
      assert.equal(unauth.status, 401);

      // Untrusted browser Origin is rejected with 403 even with a valid token
      const badOrigin = await fetch(`${base}/hooks/status`, {
        headers: { Origin: "https://evil.example.com", "X-Bridge-Token": token },
      });
      assert.equal(badOrigin.status, 403);

      // Missing Origin header is rejected with 403
      const noOrigin = await fetch(`${base}/hooks/status`, {
        headers: { "X-Bridge-Token": token },
      });
      assert.equal(noOrigin.status, 403);

      const statusResp = await fetch(`${base}/hooks/status`, {
        headers: { Origin: goodOrigin, "X-Bridge-Token": token },
      });
      assert.equal(statusResp.status, 200);
      const statusBody = (await statusResp.json()) as HookStatusBody;
      assert.equal(statusBody.ok, true);
      assert.equal(statusBody.hooks?.length, 3);
      assert.ok(statusBody.hooks!.every((h) => h.displayPath.startsWith("~/")));
      assert.ok(statusBody.hooks!.every((h) => h.detected && !h.installed));

      // Invalid tool id is rejected with 400
      const badTools = await fetch(`${base}/hooks/install`, {
        method: "POST",
        headers: {
          Origin: goodOrigin,
          "X-Bridge-Token": token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ tools: ["not-a-tool"] }),
      });
      assert.equal(badTools.status, 400);

      const installResp = await fetch(`${base}/hooks/install`, {
        method: "POST",
        headers: {
          Origin: goodOrigin,
          "X-Bridge-Token": token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      });
      assert.equal(installResp.status, 200);
      const installBody = (await installResp.json()) as HookStatusBody;
      assert.equal(installBody.ok, true);
      assert.equal(installBody.results?.length, 3);
      assert.ok(installBody.hooks!.every((h) => h.installed));
      assert.equal(fs.existsSync(path.join(fakeHome, ".claude", "settings.json")), true);

      // Unauthenticated install/uninstall are rejected
      const unauthInstall = await fetch(`${base}/hooks/install`, {
        method: "POST",
        headers: { Origin: goodOrigin, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(unauthInstall.status, 401);
      const unauthUninstall = await fetch(`${base}/hooks/uninstall`, {
        method: "POST",
        headers: { Origin: goodOrigin, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(unauthUninstall.status, 401);

      const uninstallResp = await fetch(`${base}/hooks/uninstall`, {
        method: "POST",
        headers: {
          Origin: goodOrigin,
          "X-Bridge-Token": token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ tools: ["claude-code"] }),
      });
      assert.equal(uninstallResp.status, 200);
      const uninstallBody = (await uninstallResp.json()) as HookStatusBody;
      assert.equal(uninstallBody.results?.length, 1);
      const claude = uninstallBody.hooks!.find((h) => h.tool === "claude-code");
      assert.equal(claude?.installed, false);
      assert.equal(
        uninstallBody.hooks!.find((h) => h.tool === "codex")?.installed,
        true,
      );
    } finally {
      server.closeAllConnections?.();
      server.close();
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("installs and uninstalls Claude Code, Codex, and Pi hooks non-destructively while preserving existing user hooks", () => {
    const fakeHome = makeTempDir("kanshan-hooks-home-");
    const claudeDir = path.join(fakeHome, ".claude");
    const codexDir = path.join(fakeHome, ".codex");
    const piDir = path.join(fakeHome, ".pi", "agent", "extensions");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(piDir, { recursive: true });

    const claudeSettingsPath = path.join(claudeDir, "settings.json");
    const codexHooksPath = path.join(codexDir, "hooks.json");
    const existingPiExtPath = path.join(piDir, "jev-assistance.js");

    fs.writeFileSync(
      claudeSettingsPath,
      JSON.stringify(
        {
          theme: "dark",
          hooks: {
            SessionStart: [
              { hooks: [{ type: "command", command: "python3 ~/.claude/session_start.py", timeout: 10 }] },
            ],
          },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      codexHooksPath,
      JSON.stringify(
        {
          hooks: {
            UserPromptSubmit: [
              { hooks: [{ type: "command", command: "node /opt/jev_codex_hook.mjs", timeout: 12 }] },
            ],
          },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(existingPiExtPath, "export default function() {}\n");

    try {
      // Dry-run does not modify files
      const dryRes = installHooks({ homeDir: fakeHome, dryRun: true });
      assert.equal(dryRes.length, 3);
      assert.ok(dryRes.every((r) => r.action === "installed" && r.dryRun === true));
      assert.ok(getHooksStatus({ homeDir: fakeHome }).every((s) => s.detected && !s.installed));

      // Real install merges cleanly without disturbing existing hooks or unrelated keys
      const instRes = installHooks({ homeDir: fakeHome });
      assert.ok(instRes.every((r) => r.action === "installed"));
      assert.ok(getHooksStatus({ homeDir: fakeHome }).every((s) => s.installed));

      // Re-running install is idempotent (unchanged)
      const secondRun = installHooks({ homeDir: fakeHome });
      assert.ok(secondRun.every((r) => r.action === "unchanged"));

      const claudeJson = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
      assert.equal(claudeJson.theme, "dark");
      assert.equal(claudeJson.hooks.SessionStart.length, 2);
      assert.ok(JSON.stringify(claudeJson.hooks.SessionStart[0]).includes("session_start.py"));
      assert.ok(JSON.stringify(claudeJson.hooks.SessionStart[1]).includes(KANSHAN_HOOK_MARKER));
      assert.equal(claudeJson.hooks.SessionEnd.length, 1);

      const codexJson = JSON.parse(fs.readFileSync(codexHooksPath, "utf8"));
      assert.equal(codexJson.hooks.UserPromptSubmit.length, 2);
      assert.ok(JSON.stringify(codexJson.hooks.UserPromptSubmit[0]).includes("jev_codex_hook.mjs"));
      assert.ok(JSON.stringify(codexJson.hooks.UserPromptSubmit[1]).includes(KANSHAN_HOOK_MARKER));

      const piHookFile = path.join(piDir, `${KANSHAN_HOOK_MARKER}.mjs`);
      assert.equal(fs.existsSync(piHookFile), true);
      assert.equal(fs.existsSync(existingPiExtPath), true);

      // Uninstall removes ONLY KanShan hooks and leaves existing hooks byte-for-byte intact
      const uninstRes = uninstallHooks({ homeDir: fakeHome });
      assert.ok(uninstRes.every((r) => r.action === "uninstalled"));
      assert.ok(getHooksStatus({ homeDir: fakeHome }).every((s) => !s.installed));

      const claudeAfter = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
      assert.equal(claudeAfter.theme, "dark");
      assert.equal(claudeAfter.hooks.SessionStart.length, 1);
      assert.ok(JSON.stringify(claudeAfter.hooks.SessionStart[0]).includes("session_start.py"));
      assert.equal(claudeAfter.hooks.SessionEnd, undefined);

      const codexAfter = JSON.parse(fs.readFileSync(codexHooksPath, "utf8"));
      assert.equal(codexAfter.hooks.UserPromptSubmit.length, 1);
      assert.ok(JSON.stringify(codexAfter.hooks.UserPromptSubmit[0]).includes("jev_codex_hook.mjs"));

      assert.equal(fs.existsSync(piHookFile), false);
      assert.equal(fs.existsSync(existingPiExtPath), true);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
