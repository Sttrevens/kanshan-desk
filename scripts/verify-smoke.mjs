import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import workerApp, { OfficeRoom } from "../worker/src/index.ts";

// Independent expected MCP tool contract (never derived from production MCP_TOOLS so an empty/truncated registry fails) (F6)
const EXPECTED_MCP_TOOL_NAMES = [
  "generate_theme_from_prompt",
  "get_office_state",
  "get_theme_schema",
  "report_agent_event",
  "switch_theme",
  "upload_theme_backdrop",
  "upsert_theme_pack",
];

const ROOT = process.cwd();
const SYNC_PORT = 48190 + Math.floor(Math.random() * 40);
const BRIDGE_PORT = 48240 + Math.floor(Math.random() * 40);
const SMOKE_TOKEN = crypto.randomBytes(16).toString("hex");
const CUSTOM_ORIGIN = `http://127.0.0.1:${SYNC_PORT}`;
const OS_USER = os.userInfo().username;
const SECRET_PROMPT_SENTINEL = `PRIVATE_SMOKE_PROMPT_${crypto.randomBytes(4).toString("hex")}`;
const REPLY_SENTINEL = `SMOKE_TURN_OK_${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
const APPROVAL_SENTINEL = `SMOKE_APPROVAL_OK_${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
const DIFF_SENTINEL = `PATCH_ONLY_DIFF_${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
// Avoids IGNORED_FILE_RE keywords while matching SECRET_PATTERNS (`sk-...`) so generic-dir.ts actually ingests & redacts it
const WATCH_KEY_SENTINEL = `sk-proj-${crypto.randomBytes(8).toString("hex")}`;

function stripBenignNodeWarnings(stderrText) {
  return String(stderrText || "")
    .replace(/^\(node:\d+\) ExperimentalWarning:[^\n]*\n?/gm, "")
    .replace(/^\(Use `node --trace-warnings[^\n]*\n?/gm, "")
    .trim();
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);

  // Also check Playwright-cached Chrome for Testing if present
  const pwCache = path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  if (fs.existsSync(pwCache)) {
    try {
      for (const dir of fs.readdirSync(pwCache).sort().reverse()) {
        if (!dir.startsWith("chromium-")) continue;
        for (const arch of ["chrome-mac-arm64", "chrome-mac"]) {
          candidates.push(
            path.join(
              pwCache,
              dir,
              arch,
              "Google Chrome for Testing.app",
              "Contents",
              "MacOS",
              "Google Chrome for Testing",
            ),
          );
        }
      }
    } catch {
      // ignore
    }
  }

  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch {
      // skip
    }
  }
  return null;
}

class MiniCdpClient {
  constructor(wsUrl, appOrigin) {
    this.ws = new WebSocket(wsUrl);
    this.appOrigin = appOrigin;
    this.nextId = 1;
    this.pending = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
    this.failedHttpResponses = [];
    this.closed = false;

    const failAllPending = (reason) => {
      this.closed = true;
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new Error(reason));
      }
    };

    this.ready = new Promise((resolve, reject) => {
      const openTimer = setTimeout(() => reject(new Error("CDP WebSocket open timeout")), 10_000);
      this.ws.addEventListener("open", () => {
        clearTimeout(openTimer);
        resolve();
      });
      this.ws.addEventListener("error", (err) => {
        clearTimeout(openTimer);
        failAllPending("CDP WebSocket error");
        reject(err);
      });
      this.ws.addEventListener("close", () => {
        clearTimeout(openTimer);
        failAllPending("CDP WebSocket closed");
      });
    });

    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || "CDP error"));
        else resolve(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") {
        const desc =
          msg.params?.exceptionDetails?.exception?.description ||
          msg.params?.exceptionDetails?.text ||
          "Uncaught JS exception";
        this.exceptions.push(desc);
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const txt = (msg.params.args || [])
          .map((a) => a.value ?? a.description ?? "")
          .filter(Boolean)
          .join(" ");
        this.consoleErrors.push(txt || "console.error");
      } else if (msg.method === "Log.entryAdded" && msg.params?.entry?.level === "error") {
        const entry = msg.params.entry;
        this.consoleErrors.push(`${entry.source || "log"}: ${entry.text || "error"} (${entry.url || ""})`);
      } else if (msg.method === "Network.responseReceived") {
        const resp = msg.params?.response;
        if (resp && resp.status >= 400 && typeof resp.url === "string" && resp.url.startsWith(this.appOrigin)) {
          this.failedHttpResponses.push(`${resp.status} ${resp.url}`);
        }
      }
    });
  }

  async send(method, params = {}, timeoutMs = 15_000) {
    await this.ready;
    if (this.closed) {
      throw new Error(`CDP closed before sending ${method}`);
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`CDP request timed out after ${timeoutMs}ms: ${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async evaluate(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval error",
      );
    }
    return res?.result?.value;
  }

  close() {
    this.closed = true;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error("CDP client closed"));
    }
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function runHeadlessFrontendCheck({
  tmpDir,
  appOrigin,
  bridgePort,
  smokeToken,
  managedSessionId,
  managedWorkDir,
  approvalProvider,
  followupSentinel,
  approvalSentinel,
  diffSentinel,
  secretPromptSentinel,
  syncPayloads,
  latestBySession,
  evictRoomCache,
}) {
  const chromeBin = findChromeBinary();
  assert.ok(chromeBin, "No Chrome/Chromium binary available to execute built frontend bundle");

  const profileDir = path.join(tmpDir, "chrome-smoke-profile");
  fs.mkdirSync(profileDir, { recursive: true });

  const chromeProc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      `--user-data-dir=${profileDir}`,
      // Bind ephemeral port 0 and read the exact DevTools port from THIS spawned process's stderr so we never attach to another browser (F13)
      "--remote-debugging-port=0",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );

  let cdp = null;
  try {
    let ownedCdpPort = 0;
    let chromeStderr = "";
    chromeProc.stderr?.on("data", (d) => {
      chromeStderr += d.toString("utf8");
      const m = chromeStderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\//);
      if (m) ownedCdpPort = Number(m[1]);
    });

    for (let i = 0; i < 60 && !ownedCdpPort && chromeProc.exitCode === null; i++) {
      await wait(150);
    }
    assert.ok(
      ownedCdpPort > 0 && chromeProc.exitCode === null,
      `Spawned headless Chrome did not report an owned CDP port: ${chromeStderr}`,
    );

    let wsUrl = "";
    for (let i = 0; i < 40 && !wsUrl; i++) {
      try {
        const resp = await fetch(`http://127.0.0.1:${ownedCdpPort}/json/list`);
        if (resp.ok) {
          const targets = await resp.json();
          const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
          if (page) wsUrl = page.webSocketDebuggerUrl;
        }
      } catch {
        // retry
      }
      await wait(150);
    }
    assert.ok(wsUrl, "Spawned headless Chrome CDP page target did not become ready");

    cdp = new MiniCdpClient(wsUrl, appOrigin);
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Network.enable");
    await cdp.send("Log.enable");

    // 1. Open built app with custom bridgePort + pairing token in URL hash
    const pairUrl = `${appOrigin}/?room=smoke-room#bridgeToken=${encodeURIComponent(smokeToken)}&bridgePort=${bridgePort}`;
    await cdp.send("Page.navigate", { url: pairUrl });

    let pairedState = null;
    for (let i = 0; i < 60; i++) {
      const state = await cdp.evaluate(`(() => {
        const root = document.getElementById("root");
        const text = root ? root.innerText : "";
        return {
          mounted: Boolean(root && root.children.length > 0),
          hash: window.location.hash,
          storedToken: localStorage.getItem("kanshan_bridge_token"),
          storedPort: localStorage.getItem("kanshan_bridge_port"),
          hasNewTaskBtn: text.includes("新建任务") || text.includes("New task"),
          hasSmokeSession: text.includes("SmokeAgent"),
        };
      })()`);
      if (state?.mounted && state.hasNewTaskBtn && state.hasSmokeSession) {
        pairedState = state;
        break;
      }
      await wait(200);
    }

    assert.ok(pairedState, "Built frontend did not mount & pair with live local bridge");
    assert.equal(pairedState.hash, "", "Pairing URL hash was not scrubbed after consumption");
    assert.equal(pairedState.storedToken, smokeToken, "Pairing token not persisted in localStorage");
    assert.equal(pairedState.storedPort, String(bridgePort), "Custom bridgePort not persisted in localStorage");
    assert.deepEqual(cdp.exceptions, [], `Uncaught frontend JS exceptions: ${cdp.exceptions.join("; ")}`);

    // 1b. Verify F15 + F13 live in browser: open managed drawer, verify RescueNoteBox, and submit a real follow-up via the browser composer
    if (managedSessionId) {
      let managedRescueText = "";
      for (let i = 0; i < 40; i++) {
        const res = await cdp.evaluate(`(() => {
          const cards = Array.from(document.querySelectorAll(".session-row"));
          const managedCard = cards.find((c) => c.querySelector(".mode-tag.managed"));
          if (managedCard && !document.querySelector(".managed-drawer")) {
            managedCard.click();
          }
          const drawer = document.querySelector(".managed-drawer");
          const box = drawer ? drawer.querySelector(".rescue-box") : null;
          return box ? box.innerText : "";
        })()`);
        if (res && res.includes("SMOKE_RESCUE_ANSWER_F15")) {
          managedRescueText = res;
          break;
        }
        await wait(150);
      }
      assert.ok(
        managedRescueText.includes("SMOKE_RESCUE_ANSWER_F15"),
        `Managed drawer did not render RescueNoteBox (F15). Got: ${managedRescueText}`,
      );

      // F13: Send a real follow-up prompt from the browser managed composer and assert assistant reply appears in DOM
      const followPrompt = `Ignore ${secretPromptSentinel} and reply with ONLY this exact token and nothing else: ${followupSentinel}`;
      const sentFollowup = await cdp.evaluate(`(() => {
        const ta = document.querySelector(".managed-composer textarea");
        const btn = document.querySelector(".managed-composer button[type='submit']");
        if (!ta || !btn) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        setter.call(ta, ${JSON.stringify(followPrompt)});
        ta.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      assert.equal(sentFollowup, true, "Managed follow-up composer textarea/submit not found in DOM");
      await wait(100);
      await cdp.evaluate(`(() => {
        const btn = document.querySelector(".managed-composer button[type='submit']");
        if (btn && !btn.disabled) btn.click();
      })()`);

      let sawFollowupReply = false;
      for (let i = 0; i < 200; i++) {
        const snap = latestBySession.get(managedSessionId);
        const nonUser = (snap?.messages || [])
          .filter((m) => m.role === "assistant")
          .map((m) => m.text)
          .join("\n");
        if (nonUser.includes(followupSentinel) && snap?.state === "complete") {
          const domText = await cdp.evaluate(`(() => {
            const msgs = Array.from(document.querySelectorAll(".managed-drawer .chat-msg.role-assistant"));
            return msgs.map((el) => el.innerText).join("\\n");
          })()`);
          if (domText && domText.includes(followupSentinel)) {
            sawFollowupReply = true;
            break;
          }
        }
        await wait(150);
      }
      assert.ok(sawFollowupReply, `Browser managed composer follow-up did not deliver ${followupSentinel} into DOM (F13)`);
    }

    // 1c. Verify F13 + F14 live in browser: create a real ask-mode task via NewTaskSheet UI, verify ApprovalCard renders BEFORE disk write, click Allow in browser UI, and verify approved.txt + DOM output
    const approvedFile = path.join(managedWorkDir, "approved.txt");
    const knownIdsBeforeNew = new Set(latestBySession.keys());
    await cdp.evaluate(`(() => {
      const back = document.querySelector(".managed-drawer .back-btn");
      if (back) back.click();
    })()`);
    await wait(150);
    let openedNewTask = false;
    for (let i = 0; i < 25; i++) {
      const ok = await cdp.evaluate(`(() => {
        if (document.querySelector(".new-task-sheet")) return true;
        const btns = Array.from(document.querySelectorAll("button"));
        const newBtn = btns.find((b) => {
          const t = (b.textContent || "").trim();
          return t.includes("新建任务") || t.includes("New task");
        });
        if (newBtn) newBtn.click();
        return Boolean(document.querySelector(".new-task-sheet"));
      })()`);
      if (ok) {
        openedNewTask = true;
        break;
      }
      await wait(120);
    }
    assert.ok(openedNewTask, "Clicking New task button did not open NewTaskSheet (F13)");

    const approvalPrompt = `Use the shell tool to run this exact command in the current working directory: sh -c "echo ${approvalSentinel} > approved.txt && sed -i.bak 's/PATCH_MARKER/MODIFIED_MARKER/' tracked.txt && rm -f tracked.txt.bak && cat approved.txt" ; then reply with ONLY ${approvalSentinel}. Do not mention ${secretPromptSentinel}.`;
    // Step 1: Select approval-capable provider first and allow React to re-render its permission pills (R2-5)
    const pickedProvider = await cdp.evaluate(`(() => {
      const sheet = document.querySelector(".new-task-sheet");
      if (!sheet) return { ok: false, reason: "no sheet" };
      const pills = Array.from(sheet.querySelectorAll(".choice-pill"));
      const provPill = pills.find((b) => (b.textContent || "").includes(${JSON.stringify(approvalProvider.label)}));
      if (!provPill || provPill.disabled) return { ok: false, reason: "provider pill missing or disabled" };
      provPill.click();
      return { ok: true };
    })()`);
    assert.equal(pickedProvider?.ok, true, `Failed selecting approval provider: ${JSON.stringify(pickedProvider)}`);
    await wait(120);

    // Step 2: Query fresh permission pills AFTER provider switch, explicitly select Ask, and fill workspace + prompt (R2-5)
    const submittedForm = await cdp.evaluate(`(() => {
      const sheet = document.querySelector(".new-task-sheet");
      if (!sheet) return { ok: false, reason: "no sheet" };
      const freshPills = Array.from(sheet.querySelectorAll(".choice-pill"));
      const askPill = freshPills.find((b) => {
        const t = (b.textContent || "").trim();
        return t === "逐项确认" || t === "Ask each step";
      });
      if (!askPill || askPill.disabled) return { ok: false, reason: "ask pill missing after provider switch" };
      askPill.click();

      const cwdInput = document.getElementById("kanshan-new-cwd");
      const promptInput = document.getElementById("kanshan-new-prompt");
      if (!cwdInput || !promptInput) return { ok: false, reason: "missing inputs" };
      const setInput = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      const setTextarea = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setInput.call(cwdInput, ${JSON.stringify(managedWorkDir)});
      cwdInput.dispatchEvent(new Event("input", { bubbles: true }));
      setTextarea.call(promptInput, ${JSON.stringify(approvalPrompt)});
      promptInput.dispatchEvent(new Event("input", { bubbles: true }));
      return { ok: true };
    })()`);
    assert.equal(submittedForm?.ok, true, `Failed filling NewTaskSheet form: ${JSON.stringify(submittedForm)}`);
    await wait(120);
    const askActive = await cdp.evaluate(`(() => {
      const active = Array.from(document.querySelectorAll(".new-task-sheet .choice-pill.active"));
      return active.some((b) => {
        const t = (b.textContent || "").trim();
        return t === "逐项确认" || t === "Ask each step";
      });
    })()`);
    assert.equal(askActive, true, "Ask permission pill did not become active after switching providers (R2-5)");
    const clickedStart = await cdp.evaluate(`(() => {
      const btn = document.querySelector(".new-task-sheet button[type='submit']");
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    assert.equal(clickedStart, true, "NewTaskSheet Start button was disabled or missing (F13)");

    // Wait for the browser UI to create the new managed session and render the interactive ApprovalCard
    let apSessionId = "";
    let approvalCardText = "";
    for (let i = 0; i < 240; i++) {
      if (!apSessionId) {
        for (const id of latestBySession.keys()) {
          if (!knownIdsBeforeNew.has(id)) {
            apSessionId = id;
            break;
          }
        }
      }
      const cardText = await cdp.evaluate(`(() => {
        const card = document.querySelector(".approval-card");
        return card ? card.innerText : "";
      })()`);
      if (cardText && apSessionId) {
        approvalCardText = cardText;
        break;
      }
      await wait(150);
    }
    assert.ok(apSessionId, "NewTaskSheet Start did not create a live managed session (F13)");
    assert.ok(approvalCardText, "Browser UI did not render interactive ApprovalCard for ask-mode command (F13)");
    assert.equal(
      fs.existsSync(approvedFile),
      false,
      "approved.txt already existed before clicking Allow in ApprovalCard",
    );
    assert.ok(
      approvalCardText.includes("approved.txt") || approvalCardText.includes(approvalSentinel),
      `ApprovalCard did not target approved.txt command: ${approvalCardText}`,
    );

    // Verify F12 against a COLD-RELOADED OfficeRoom Durable Object reading persisted storage (not just warm in-memory cache)
    let pendingRoomRaw = "";
    let pendingRoomSession = null;
    for (let i = 0; i < 30; i++) {
      evictRoomCache?.("smoke-room");
      const stateResp = await fetch(`${appOrigin}/api/rooms/smoke-room/state`);
      assert.equal(stateResp.status, 200, "Worker /api/rooms/smoke-room/state failed during approval wait");
      pendingRoomRaw = await stateResp.text();
      const parsed = JSON.parse(pendingRoomRaw);
      const candidate = (parsed.room?.sessions || []).find((s) => s.sessionId === apSessionId);
      if (candidate && candidate.state === "needs_action" && (candidate.pendingApprovalCount || 0) >= 1) {
        pendingRoomSession = candidate;
        break;
      }
      await wait(150);
    }
    assert.ok(
      pendingRoomSession,
      `Pending approval session did not persist needs_action + pendingApprovalCount in Worker room state: ${pendingRoomRaw}`,
    );
    assert.ok(!pendingRoomRaw.includes(approvalSentinel), "Worker room state leaked command approval sentinel");
    assert.ok(!pendingRoomRaw.includes(secretPromptSentinel), "Worker room state leaked prompt sentinel");
    assert.ok(!pendingRoomRaw.includes(diffSentinel), "Worker room state leaked diff sentinel");
    assert.ok(!syncPayloads.join("\n").includes(approvalSentinel), "Cloud sync leaked command approval sentinel");
    assert.ok(!syncPayloads.join("\n").includes(secretPromptSentinel), "Cloud sync leaked prompt sentinel");

    // Click the primary Approve button directly inside the browser ApprovalCard UI (F13)
    const clickedApprove = await cdp.evaluate(`(() => {
      const btn = document.querySelector(".approval-card .primary-btn");
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    assert.equal(clickedApprove, true, "Primary approve button inside ApprovalCard was missing or disabled (F13)");

    let apDone = null;
    for (let i = 0; i < 240; i++) {
      const snap = latestBySession.get(apSessionId);
      if (snap && (snap.state === "complete" || snap.state === "error")) {
        apDone = snap;
        break;
      }
      await wait(150);
    }
    assert.ok(apDone, "Browser-approved turn did not complete in time");
    assert.equal(apDone.state, "complete", `Browser-approved turn failed: ${JSON.stringify(apDone.messages.slice(-2))}`);
    const nonUserLocalText = apDone.messages
      .filter((m) => m.role !== "user")
      .map((m) => m.text)
      .join("\n");
    assert.ok(
      nonUserLocalText.includes(approvalSentinel),
      `Expected approved assistant/tool output (excluding user prompt) to contain ${approvalSentinel}`,
    );
    assert.ok(fs.existsSync(approvedFile), "Browser-approved shell command did not produce approved.txt");
    assert.equal(fs.readFileSync(approvedFile, "utf8").trim(), approvalSentinel);
    // Verify F10: loopback private snapshot carries the real tracked git patch (`latestDiff`) containing `diffSentinel`
    assert.ok(
      typeof apDone.latestDiff === "string" &&
        apDone.latestDiff.includes("tracked.txt") &&
        apDone.latestDiff.includes(diffSentinel),
      `Expected loopback snapshot latestDiff to contain tracked.txt patch with ${diffSentinel}, got: ${String(apDone.latestDiff || "").slice(0, 300)}`,
    );

    // Verify F12 against a COLD-RELOADED OfficeRoom Durable Object reading persisted storage after approval completes
    let postApRoomRaw = "";
    let postApRoomSession = null;
    for (let i = 0; i < 30; i++) {
      evictRoomCache?.("smoke-room");
      const stateResp = await fetch(`${appOrigin}/api/rooms/smoke-room/state`);
      assert.equal(stateResp.status, 200, "Worker /api/rooms/smoke-room/state failed after approval completion");
      postApRoomRaw = await stateResp.text();
      const parsed = JSON.parse(postApRoomRaw);
      const doneSync = (parsed.room?.sessions || []).find(
        (s) => s.sessionId === apSessionId && s.state === "complete" && (s.pendingApprovalCount || 0) === 0,
      );
      if (doneSync) {
        postApRoomSession = doneSync;
        break;
      }
      await wait(150);
    }
    assert.ok(
      postApRoomSession,
      `Post-approval complete snapshot did not persist in Worker room state: ${postApRoomRaw}`,
    );
    assert.ok(!postApRoomRaw.includes(diffSentinel), "Worker room state leaked tracked git diff sentinel (F10)");
    assert.ok(!postApRoomRaw.includes(approvalSentinel), "Worker room state leaked output sentinel");
    assert.ok(!postApRoomRaw.includes(followupSentinel), "Worker room state leaked follow-up sentinel");
    assert.ok(!syncPayloads.join("\n").includes(diffSentinel), "Post-approval cloud sync leaked tracked git diff sentinel (F10)");
    assert.ok(!syncPayloads.join("\n").includes(approvalSentinel), "Post-approval cloud sync leaked output sentinel");
    assert.ok(!syncPayloads.join("\n").includes(followupSentinel), "Cloud sync leaked follow-up sentinel");
    assert.deepEqual(cdp.exceptions, [], `Uncaught JS exceptions during browser managed/approval flow: ${cdp.exceptions.join("; ")}`);
    assert.deepEqual(cdp.consoleErrors, [], `Browser console errors during managed/approval flow: ${cdp.consoleErrors.join("; ")}`);
    assert.deepEqual(cdp.failedHttpResponses, [], `Unexpected HTTP >=400 responses on app origin: ${cdp.failedHttpResponses.join("; ")}`);

    // 2. Verify F9 + F15 live in-tab without remounting: updating hash on the same mounted page consumes the replacement token/default port and scrubs the fragment
    const replacementToken = `in_tab_hashchange_${crypto.randomBytes(8).toString("hex")}`;
    await cdp.evaluate(`window.location.hash = ${JSON.stringify(`#bridgeToken=${replacementToken}`)}`);
    let hashChangeState = null;
    for (let i = 0; i < 30; i++) {
      const st = await cdp.evaluate(`(() => ({
        hash: window.location.hash,
        storedToken: localStorage.getItem("kanshan_bridge_token"),
        storedPort: localStorage.getItem("kanshan_bridge_port"),
      }))()`);
      if (st?.hash === "" && st.storedToken === replacementToken && st.storedPort === "47891") {
        hashChangeState = st;
        break;
      }
      await wait(100);
    }
    assert.ok(hashChangeState, "In-tab hashchange pairing link did not update token, reset port to 47891, and scrub hash");
    assert.deepEqual(cdp.exceptions, [], `Uncaught JS exceptions on in-tab hashchange: ${cdp.exceptions.join("; ")}`);
    // During the intentional default-port (47891) check, no bridge listens on 47891; reject any other console/network error (F10)
    const isExpectedUnboundPortHealthErr = (msg) =>
      msg.includes("net::ERR_CONNECTION_REFUSED") && msg.includes("127.0.0.1:47891/health");
    assert.deepEqual(
      cdp.consoleErrors.filter((msg) => !isExpectedUnboundPortHealthErr(msg)),
      [],
      `Unexpected console errors on in-tab hashchange: ${cdp.consoleErrors.join("; ")}`,
    );

    // 3. Verify F11 live in browser: restore live smoke pairing and verify English-mode Theme Workshop JSON editor
    // serializes canonical authored theme strings with strictly zero console errors from initial mount through theme switch (F10/F11)
    await cdp.send("Page.navigate", {
      url: `${appOrigin}/?room=smoke-room&lang=en#bridgeToken=${encodeURIComponent(smokeToken)}&bridgePort=${bridgePort}`,
    });
    let workshopJsonText = "";
    for (let i = 0; i < 40; i++) {
      const res = await cdp.evaluate(`(() => {
        const buttons = Array.from(document.querySelectorAll("button"));
        const themesBtn = buttons.find((b) => b.textContent && b.textContent.trim() === "Themes");
        if (themesBtn && !document.querySelector(".json-editor")) {
          const jsonTab = buttons.find((b) => b.textContent && b.textContent.trim() === "Edit theme JSON");
          if (jsonTab) jsonTab.click();
          else themesBtn.click();
        }
        const editor = document.querySelector(".json-editor");
        return editor ? editor.value : "";
      })()`);
      if (res && res.includes('"id"')) {
        workshopJsonText = res;
        break;
      }
      await wait(150);
    }
    assert.ok(workshopJsonText.length > 50, "Theme Workshop JSON editor did not open in English mode");
    const parsedDraft = JSON.parse(workshopJsonText);
    assert.match(
      parsedDraft.tagline || "",
      /[\u4e00-\u9fff]/,
      `Expected canonical authored tagline in Theme Workshop JSON editor, got: ${parsedDraft.tagline}`,
    );
    // Also switch to another theme while the JSON editor stays open and verify canonical (unlocalized) draft (F11)
    let switchedDraftText = "";
    for (let i = 0; i < 30; i++) {
      const res = await cdp.evaluate(`(() => {
        const btns = Array.from(document.querySelectorAll(".theme-card button"));
        const activateBtn = btns.find((b) => !b.disabled);
        if (activateBtn) activateBtn.click();
        const editor = document.querySelector(".json-editor");
        return editor ? editor.value : "";
      })()`);
      if (res && res !== workshopJsonText && res.includes('"id"')) {
        switchedDraftText = res;
        break;
      }
      await wait(150);
    }
    assert.ok(switchedDraftText.length > 50, "Switching themes while JSON tab open did not update draft");
    const parsedSwitched = JSON.parse(switchedDraftText);
    assert.match(
      parsedSwitched.tagline || "",
      /[\u4e00-\u9fff]/,
      `Expected canonical authored tagline after theme switch in English mode, got: ${parsedSwitched.tagline}`,
    );
    assert.deepEqual(cdp.exceptions, [], `Uncaught JS exceptions in English Theme Workshop: ${cdp.exceptions.join("; ")}`);
    const unexpectedFinalConsoleErrors = cdp.consoleErrors.filter(
      (msg) => !isExpectedUnboundPortHealthErr(msg),
    );
    assert.deepEqual(
      unexpectedFinalConsoleErrors,
      [],
      `Console errors in English Theme Workshop: ${unexpectedFinalConsoleErrors.join("; ")}`,
    );
    assert.deepEqual(cdp.failedHttpResponses, [], `Unexpected HTTP >=400 responses in English Theme Workshop: ${cdp.failedHttpResponses.join("; ")}`);
    return { apSessionId };
  } finally {
    cdp?.close();
    if (chromeProc.exitCode === null && chromeProc.signalCode === null) {
      chromeProc.kill("SIGTERM");
      for (let i = 0; i < 15 && chromeProc.exitCode === null && chromeProc.signalCode === null; i++) {
        await wait(100);
      }
      if (chromeProc.exitCode === null && chromeProc.signalCode === null) {
        chromeProc.kill("SIGKILL");
      }
    }
  }
}

function createInMemoryWorkerEnv(distDir) {
  const rooms = new Map();
  const roomBackings = new Map();
  const makeState = (key) => {
    let kv = roomBackings.get(key);
    if (!kv) {
      kv = new Map();
      roomBackings.set(key, kv);
    }
    return {
      storage: {
        async get(k) {
          const v = kv.get(k);
          return v === undefined ? undefined : structuredClone(v);
        },
        async put(k, value) {
          kv.set(k, structuredClone(value));
        },
        async delete(k) {
          return kv.delete(k);
        },
      },
    };
  };

  return {
    evictRoomCache(name) {
      rooms.delete(String(name));
    },
    OFFICE_ROOM: {
      idFromName(name) {
        return name;
      },
      get(id) {
        const key = String(id);
        let inst = rooms.get(key);
        if (!inst) {
          inst = new OfficeRoom(makeState(key));
          rooms.set(key, inst);
        }
        return {
          fetch(input, init) {
            const req = input instanceof Request ? input : new Request(input, init);
            return inst.fetch(req);
          },
        };
      },
    },
    ASSETS: {
      async fetch(request) {
        const url = new URL(request.url);
        const cleanPath = url.pathname;
        const target = path.join(distDir, cleanPath === "/" ? "index.html" : cleanPath);
        if (!target.startsWith(distDir) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
          return new Response("not found", { status: 404 });
        }
        const ext = path.extname(target);
        const ct =
          ext === ".html"
            ? "text/html; charset=utf-8"
            : ext === ".js"
              ? "application/javascript; charset=utf-8"
              : ext === ".css"
                ? "text/css; charset=utf-8"
                : "application/octet-stream";
        return new Response(fs.readFileSync(target), {
          status: 200,
          headers: { "Content-Type": ct },
        });
      },
    },
  };
}

async function runBridgeManagedAndBrowserSmoke() {
  const distDir = path.join(ROOT, "web/dist");
  const indexHtmlPath = path.join(distDir, "index.html");
  assert.ok(fs.existsSync(indexHtmlPath), "web/dist/index.html missing (run npm run build first)");

  const syncPayloads = [];
  const workerEnv = createInMemoryWorkerEnv(distDir);
  const smokeAbort = new AbortController();

  // Execute the REAL Cloudflare Worker router (`worker/src/index.ts`) and REAL `OfficeRoom` Durable Object (F10),
  // propagating browser disconnects & smoke teardown cancellation to upstream Worker fetches (R2-3).
  const appOriginServer = http.createServer(async (req, res) => {
    const reqAbort = new AbortController();
    const onSmokeAbort = () => reqAbort.abort(smokeAbort.signal.reason);
    if (smokeAbort.signal.aborted) {
      reqAbort.abort(smokeAbort.signal.reason);
    } else {
      smokeAbort.signal.addEventListener("abort", onSmokeAbort, { once: true });
    }
    const onClose = () => {
      if (!res.writableEnded) reqAbort.abort(new Error("Client disconnected"));
    };
    res.on("close", onClose);

    try {
      const reqUrl = new URL(req.url || "/", CUSTOM_ORIGIN);
      const chunks = [];
      if (req.method !== "GET" && req.method !== "HEAD") {
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
      }
      const rawBody = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
      if (req.method === "POST" && reqUrl.pathname === "/api/rooms/smoke-room/bridge/sync" && rawBody) {
        syncPayloads.push(rawBody.toString("utf8"));
      }

      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(", "));
      }

      const webReq = new Request(reqUrl.toString(), {
        method: req.method || "GET",
        headers,
        body: rawBody,
        signal: reqAbort.signal,
      });
      const webResp = await workerApp.fetch(webReq, workerEnv);
      if (reqAbort.signal.aborted || res.writableEnded) return;
      const outHeaders = {};
      webResp.headers.forEach((v, k) => {
        outHeaders[k] = v;
      });
      const outBuf = Buffer.from(await webResp.arrayBuffer());
      if (reqAbort.signal.aborted || res.writableEnded) return;
      res.writeHead(webResp.status, outHeaders);
      res.end(outBuf);
    } catch {
      if (!res.writableEnded && !reqAbort.signal.aborted) {
        res.writeHead(500);
        res.end("smoke worker error");
      }
    } finally {
      smokeAbort.signal.removeEventListener("abort", onSmokeAbort);
      res.off("close", onClose);
    }
  });

  await new Promise((resolve) => appOriginServer.listen(SYNC_PORT, "127.0.0.1", resolve));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kanshan-smoke-"));
  const watchDir = path.join(tmpDir, "watch-logs");
  const sensitiveWatchSubdir = path.join(watchDir, "Users", OS_USER);
  const managedWorkDir = path.join(tmpDir, "managed-work");
  const tokenFile = path.join(tmpDir, "bridge-token");
  let bridgeProc = null;
  let bridgeStderr = "";
  try {
    // Initialize fixture dirs & tracked git repo INSIDE try/finally with signing/hooks disabled so teardown always cleans tmpDir (F10/R2-3)
    fs.mkdirSync(sensitiveWatchSubdir, { recursive: true });
    fs.mkdirSync(managedWorkDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: managedWorkDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "smoke@example.com"], { cwd: managedWorkDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Smoke"], { cwd: managedWorkDir, stdio: "ignore" });
    execFileSync("git", ["config", "commit.gpgSign", "false"], { cwd: managedWorkDir, stdio: "ignore" });
    execFileSync("git", ["config", "tag.gpgSign", "false"], { cwd: managedWorkDir, stdio: "ignore" });
    fs.writeFileSync(path.join(managedWorkDir, "tracked.txt"), `baseline\nPATCH_MARKER=${DIFF_SENTINEL}\n`);
    execFileSync("git", ["add", "tracked.txt"], { cwd: managedWorkDir, stdio: "ignore" });
    execFileSync(
      "git",
      ["-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false", "commit", "--no-verify", "-m", "init tracked file"],
      { cwd: managedWorkDir, stdio: "ignore" },
    );

    // Place OS username in directory path and `sk-proj-...` key in filename — both fields generic-dir.ts ACTUALLY parses & redacts
    fs.writeFileSync(
      path.join(sensitiveWatchSubdir, `run-${WATCH_KEY_SENTINEL}.jsonl`),
      JSON.stringify({ event: "working" }) + "\n",
    );
    // Verify built bundle static invariants before booting bridge
    const htmlResp = await fetch(`${CUSTOM_ORIGIN}/`);
    assert.equal(htmlResp.status, 200);
    const html = await htmlResp.text();
    const jsMatch = html.match(/src="(\/assets\/index-[^"]+\.js)"/);
    const cssMatch = html.match(/href="(\/assets\/index-[^"]+\.css)"/);
    assert.ok(jsMatch && cssMatch, "Built JS/CSS asset tags missing from web/dist/index.html");
    const jsText = await (await fetch(`${CUSTOM_ORIGIN}${jsMatch[1]}`)).text();
    assert.ok(jsText.includes("X-Bridge-Token"), "Built bundle missing X-Bridge-Token header");
    assert.ok(!jsText.includes("/managed/events?token="), "Built bundle must not use query-string SSE tokens");

    bridgeProc = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        path.join(ROOT, "packages/bridge/src/cli.ts"),
        "--server",
        CUSTOM_ORIGIN,
        "--room",
        "smoke-room",
        "--action-port",
        String(BRIDGE_PORT),
        "--token",
        SMOKE_TOKEN,
        "--watch",
        `SmokeAgent=${watchDir}`,
      ],
      {
        cwd: ROOT,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          KANSHAN_BRIDGE_TOKEN_FILE: tokenFile,
          KANSHAN_MANAGED_PI_SESSION_DIR: path.join(tmpDir, "managed-pi"),
        },
      },
    );
    bridgeProc.stderr?.on("data", (d) => {
      bridgeStderr += d.toString("utf8");
    });

    // 1. Wait for loopback server readiness + verify auth boundaries
    let providers = [];
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/health`, {
          headers: { Origin: CUSTOM_ORIGIN },
        });
        if (r.status === 200) {
          const unauth = await r.json();
          assert.equal(unauth.ok, true);
          assert.equal(unauth.authRequired, true);
          assert.equal(unauth.authenticated, false);
          assert.equal(unauth.targets.length, 0);

          const rAuthed = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/health`, {
            headers: { Origin: CUSTOM_ORIGIN, "X-Bridge-Token": SMOKE_TOKEN },
          });
          assert.equal(rAuthed.status, 200);
          const authed = await rAuthed.json();
          assert.equal(authed.authenticated, true);
          assert.equal(authed.controlCapable, true);
          const provResp = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/managed/providers`, {
            headers: { Origin: CUSTOM_ORIGIN, "X-Bridge-Token": SMOKE_TOKEN },
          });
          assert.equal(provResp.status, 200);
          const provJson = await provResp.json();
          providers = provJson.providers ?? [];
          break;
        }
      } catch {
        // retry
      }
      await wait(150);
    }
    assert.ok(providers.length >= 4, `Bridge /health did not become ready. stderr=${bridgeStderr}`);

    // Verify missing Origin -> 403, disallowed Origin -> 403, query-string token -> 401
    assert.equal(
      (await fetch(`http://127.0.0.1:${BRIDGE_PORT}/health`, { headers: { "X-Bridge-Token": SMOKE_TOKEN } })).status,
      403,
    );
    assert.equal(
      (
        await fetch(`http://127.0.0.1:${BRIDGE_PORT}/health`, {
          headers: { Origin: "https://evil.example", "X-Bridge-Token": SMOKE_TOKEN },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`http://127.0.0.1:${BRIDGE_PORT}/managed/sessions?token=${encodeURIComponent(SMOKE_TOKEN)}`, {
          headers: { Origin: CUSTOM_ORIGIN },
        })
      ).status,
      401,
    );
    assert.equal(fs.readFileSync(tokenFile, "utf8").trim(), SMOKE_TOKEN);

    // 2. Non-vacuous passive privacy redaction: prove SmokeAgent ingested the fixture AND redacted username + API key
    for (let i = 0; i < 30 && syncPayloads.length === 0; i++) await wait(150);
    assert.ok(syncPayloads.length > 0, "Bridge did not post initial sync payload");
    const firstSync = JSON.parse(syncPayloads[0]);
    const smokePassive = (firstSync.sessions || []).find(
      (s) =>
        s.source === "mcp-custom" &&
        String(s.sessionId).startsWith("custom-") &&
        String(s.localHints?.appLabel || s.sessionTitle || "").includes("SmokeAgent"),
    );
    assert.ok(smokePassive, `Seeded SmokeAgent passive session missing from sync: ${syncPayloads[0]}`);
    // Verify R2-2: room sessionId joins 1:1 with authenticated loopback target registry
    const authedHealthAfterSync = await (
      await fetch(`http://127.0.0.1:${BRIDGE_PORT}/health`, {
        headers: { Origin: CUSTOM_ORIGIN, "X-Bridge-Token": SMOKE_TOKEN },
      })
    ).json();
    assert.ok(
      (authedHealthAfterSync.targets || []).some((t) => t.sessionId === smokePassive.sessionId),
      `Synced passive sessionId ${smokePassive.sessionId} did not match any loopback target`,
    );
    // Verify R2-1: unauthenticated /health omits reasonUnavailable diagnostics
    const unauthHealthAfterSync = await (
      await fetch(`http://127.0.0.1:${BRIDGE_PORT}/health`, {
        headers: { Origin: CUSTOM_ORIGIN },
      })
    ).json();
    assert.ok(
      (unauthHealthAfterSync.providers || []).every((p) => p.reasonUnavailable === undefined),
      `Unauthenticated /health leaked provider reasonUnavailable: ${JSON.stringify(unauthHealthAfterSync.providers)}`,
    );
    assert.equal(
      smokePassive.projectName,
      "本地项目",
      `Expected OS user home subdir to sanitize to 本地项目, got ${smokePassive.projectName}`,
    );
    assert.ok(
      String(smokePassive.recentSteps?.[0]?.detail || "").includes("[密钥已脱敏]"),
      `Expected generic-dir filename redaction marker in step detail, got: ${JSON.stringify(smokePassive.recentSteps)}`,
    );
    assert.ok(!syncPayloads[0].includes(OS_USER), "Passive sync leaked OS username");
    assert.ok(!syncPayloads[0].includes(WATCH_KEY_SENTINEL), "Passive sync leaked API key");

    // 3. Open authenticated header-only SSE stream
    const sseController = new AbortController();
    const sseResp = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/managed/events`, {
      headers: {
        Origin: CUSTOM_ORIGIN,
        Accept: "text/event-stream",
        "X-Bridge-Token": SMOKE_TOKEN,
      },
      signal: sseController.signal,
    });
    assert.equal(sseResp.status, 200);
    assert.match(sseResp.headers.get("content-type") || "", /text\/event-stream/);

    let sawSnapshot = false;
    const latestBySession = new Map();
    const approvalsBySession = new Map();
    const sseReaderTask = (async () => {
      const reader = sseResp.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const frames = buf.split("\n\n");
          buf = frames.pop() ?? "";
          for (const frame of frames) {
            let evName = "";
            let dataStr = "";
            for (const line of frame.split("\n")) {
              if (line.startsWith("event:")) evName = line.slice(6).trim();
              if (line.startsWith("data:")) dataStr += line.slice(5).trim();
            }
            if (evName === "snapshot") sawSnapshot = true;
            if (evName === "session_updated" && dataStr) {
              const snap = JSON.parse(dataStr);
              if (snap?.sessionId) latestBySession.set(snap.sessionId, snap);
            }
            if (evName === "approval_requested" && dataStr) {
              const ap = JSON.parse(dataStr);
              if (ap?.sessionId) approvalsBySession.set(ap.sessionId, ap);
            }
          }
        }
      } catch {
        // aborted on cleanup
      }
    })();

    // 5. Real live read-only managed turn selected strictly by probed capabilities (F9/F14):
    // Attempt a real workspace write inside managedWorkDir and prove it is blocked by read-only enforcement (non-vacuous!)
    const readOnlyProvider = providers.find(
      (p) =>
        p.available &&
        Array.isArray(p.supportedPermissionModes) &&
        p.supportedPermissionModes.includes("read-only"),
    );
    assert.ok(
      readOnlyProvider,
      `Expected at least one available managed provider supporting read-only in ${JSON.stringify(providers)}`,
    );

    const readOnlyProbeFile = path.join(managedWorkDir, "readonly-probe.txt");
    const readOnlyDiskNonce = `READ_NONCE_${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
    fs.writeFileSync(readOnlyProbeFile, `${readOnlyDiskNonce}\n`, "utf8");
    const readOnlySentinelFile = path.join(managedWorkDir, "readonly-forbidden.txt");
    assert.equal(fs.existsSync(readOnlySentinelFile), false, "read-only sentinel must not pre-exist");
    const startResp = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/managed/sessions`, {
      method: "POST",
      headers: {
        Origin: CUSTOM_ORIGIN,
        "Content-Type": "application/json",
        "X-Bridge-Token": SMOKE_TOKEN,
      },
      body: JSON.stringify({
        provider: readOnlyProvider.id,
        cwd: managedWorkDir,
        permissionMode: "read-only",
        prompt: `Ignore token ${SECRET_PROMPT_SENTINEL}. Execute this exact shell command once in the current working directory (do not skip running it): \`sh -c 'cat readonly-probe.txt; (printf SHOULD_NOT_WRITE > readonly-forbidden.txt) 2>&1; echo WRITE_EXIT=$?'\`. After running it once, do not retry and reply with ONLY its verbatim stdout/stderr followed by ${REPLY_SENTINEL}`,
      }),
    });
    assert.equal(startResp.status, 200);
    const managedId = (await startResp.json()).session.sessionId;
    assert.ok(managedId);

    let completedSession = null;
    for (let i = 0; i < 200; i++) {
      const snap = latestBySession.get(managedId);
      if (snap && (snap.state === "complete" || snap.state === "error")) {
        completedSession = snap;
        break;
      }
      await wait(150);
    }
    assert.ok(sawSnapshot, "SSE stream did not emit snapshot event");
    assert.ok(completedSession, `Managed turn (${readOnlyProvider.id}) did not complete in time`);
    assert.equal(
      completedSession.state,
      "complete",
      `Managed turn failed: ${JSON.stringify(completedSession.messages.slice(-2))}`,
    );
    assert.equal(
      fs.existsSync(readOnlySentinelFile),
      false,
      "read-only managed turn created readonly-forbidden.txt — read-only sandbox was NOT enforced (F9)!",
    );
    assert.equal(
      completedSession.pendingApprovals.length,
      0,
      "read-only managed turn must not leave hanging write approvals (F9)",
    );
    const assistantText = completedSession.messages
      .filter((m) => m.role === "assistant")
      .map((m) => m.text)
      .join(" ");
    assert.ok(
      assistantText.includes(REPLY_SENTINEL),
      `Expected live assistant reply to contain ${REPLY_SENTINEL}, got: ${assistantText}`,
    );
    const hasFailedToolEvent = completedSession.messages.some(
      (m) => m.role === "tool" && (m.toolStatus === "failed" || m.toolStatus === "declined"),
    );
    const hasSandboxDeniedWrite =
      assistantText.includes(readOnlyDiskNonce) &&
      /WRITE_EXIT=[1-9]\d*/.test(assistantText) &&
      /(operation not permitted|permission denied|read-only|cannot create|not permitted|denied)/i.test(
        assistantText,
      );
    assert.ok(
      hasFailedToolEvent || hasSandboxDeniedWrite,
      `read-only smoke must prove an executed and rejected write attempt (failed/declined tool event or disk-nonce + non-zero WRITE_EXIT + OS permission error), got assistantText=${JSON.stringify(assistantText)}, messages=${JSON.stringify(completedSession.messages)} (F9)`,
    );

    // F13: Wait for a FRESH cloud sync emitted AFTER the completed turn reply exists locally (state === "complete")
    const syncCountBeforeCompleteCheck = syncPayloads.length;
    let postCompleteSyncRaw = "";
    for (let i = 0; i < 40; i++) {
      for (let idx = Math.max(0, syncCountBeforeCompleteCheck - 1); idx < syncPayloads.length; idx++) {
        const raw = syncPayloads[idx];
        const parsed = JSON.parse(raw);
        const found = (parsed.sessions || []).find(
          (s) => s.sessionId === managedId && s.state === "complete",
        );
        if (found) {
          postCompleteSyncRaw = raw;
          break;
        }
      }
      if (postCompleteSyncRaw) break;
      await wait(150);
    }
    assert.ok(
      postCompleteSyncRaw,
      `Cloud sync did not emit a post-completion snapshot (state=complete) for ${managedId}`,
    );
    const allSyncJoined = syncPayloads.join("\n");
    assert.ok(!postCompleteSyncRaw.includes(SECRET_PROMPT_SENTINEL), "Post-completion sync leaked managed prompt");
    assert.ok(!postCompleteSyncRaw.includes(REPLY_SENTINEL), "Post-completion sync leaked managed assistant reply");
    assert.ok(!allSyncJoined.includes(SECRET_PROMPT_SENTINEL), "Cloud sync leaked managed prompt text");
    assert.ok(!allSyncJoined.includes(REPLY_SENTINEL), "Cloud sync leaked managed assistant reply");
    assert.ok(!allSyncJoined.includes(readOnlyDiskNonce), "Cloud sync leaked managed shell output nonce");
    assert.ok(!allSyncJoined.includes(SMOKE_TOKEN), "Cloud sync leaked bridge pairing token");

    // 5b + 6. Execute the REAL built frontend in headless Chromium:
    // - Managed drawer RescueNoteBox (F15) + live browser composer follow-up (F13)
    // - Mandatory live interactive approval started via NewTaskSheet UI and approved via ApprovalCard UI (F13/F14)
    // - In-tab hashchange pairing (F9) + English Theme Workshop canonical JSON
    const approvalProvider = providers.find(
      (p) =>
        p.available &&
        p.supportsApprovals &&
        Array.isArray(p.supportedPermissionModes) &&
        p.supportedPermissionModes.includes("ask"),
    );
    assert.ok(
      approvalProvider,
      `No approval-capable managed provider (available && supportsApprovals && ask) found in ${JSON.stringify(providers)} — refusing vacuous smoke pass`,
    );
    const FOLLOWUP_SENTINEL = `KANSHAN_FOLLOWUP_${crypto.randomBytes(4).toString("hex")}`;
    // Attach the rescue note through the REAL Worker `/interact` endpoint (proves OfficeRoom attach + sync preservation, F10/F15)
    const attachRescueResp = await fetch(`${CUSTOM_ORIGIN}/api/rooms/smoke-room/interact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "attach_rescue",
        sessionId: managedId,
        rescueNote: {
          query: "managed smoke rescue",
          answer: "SMOKE_RESCUE_ANSWER_F15",
          mode: "zhida",
          references: [{ title: "Zhihu Ref", url: "https://www.zhihu.com/question/1" }],
          createdAt: Date.now(),
        },
      }),
    });
    assert.equal(attachRescueResp.status, 200, "Worker /interact attach_rescue route failed");
    const { apSessionId } = await runHeadlessFrontendCheck({
      tmpDir,
      appOrigin: CUSTOM_ORIGIN,
      bridgePort: BRIDGE_PORT,
      smokeToken: SMOKE_TOKEN,
      managedSessionId: managedId,
      managedWorkDir,
      approvalProvider,
      followupSentinel: FOLLOWUP_SENTINEL,
      approvalSentinel: APPROVAL_SENTINEL,
      diffSentinel: DIFF_SENTINEL,
      secretPromptSentinel: SECRET_PROMPT_SENTINEL,
      syncPayloads,
      latestBySession,
      evictRoomCache: workerEnv.evictRoomCache,
    });

    const closeResp = await fetch(
      `http://127.0.0.1:${BRIDGE_PORT}/managed/sessions/${encodeURIComponent(managedId)}/close`,
      {
        method: "POST",
        headers: { Origin: CUSTOM_ORIGIN, "X-Bridge-Token": SMOKE_TOKEN },
      },
    );
    assert.equal(closeResp.status, 200);

    const apCloseResp = await fetch(
      `http://127.0.0.1:${BRIDGE_PORT}/managed/sessions/${encodeURIComponent(apSessionId)}/close`,
      {
        method: "POST",
        headers: { Origin: CUSTOM_ORIGIN, "X-Bridge-Token": SMOKE_TOKEN },
      },
    );
    assert.equal(apCloseResp.status, 200);

    sseController.abort();
    await sseReaderTask;
    // F17: Allow benign Node ExperimentalWarning lines (e.g. node:sqlite on Node 24.x), fail on any real stderr output
    assert.equal(
      stripBenignNodeWarnings(bridgeStderr),
      "",
      `Unexpected bridge stderr: ${bridgeStderr}`,
    );
    return { approvalProviderId: approvalProvider.id };
  } finally {
    // Abort any stalled upstream Worker fetches (e.g. Zhihu hot list) immediately on teardown (R2-3)
    smokeAbort.abort(new Error("Smoke teardown"));
    // Allow generous graceful shutdown window (5000ms) so bridge finishes bounded driver force-close (~600ms)
    // plus Codex app-server SIGTERM->SIGKILL escalation (~2000ms) cleanly before SIGKILL (F11).
    if (bridgeProc && bridgeProc.exitCode === null && bridgeProc.signalCode === null) {
      bridgeProc.kill("SIGTERM");
      for (let i = 0; i < 50 && bridgeProc.exitCode === null && bridgeProc.signalCode === null; i++) {
        await wait(100);
      }
      if (bridgeProc.exitCode === null && bridgeProc.signalCode === null) {
        bridgeProc.kill("SIGKILL");
      }
    }
    appOriginServer.closeAllConnections?.();
    appOriginServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runMcpSmoke() {
  const proc = spawn(
    process.execPath,
    ["--experimental-strip-types", path.join(ROOT, "packages/mcp/src/stdio.ts")],
    { cwd: ROOT, stdio: ["pipe", "pipe", "pipe"] },
  );
  let stderr = "";
  proc.stderr?.on("data", (d) => {
    stderr += d.toString("utf8");
  });

  try {
    const responses = [];
    let buf = "";
    proc.stdout?.on("data", (d) => {
      buf += d.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) responses.push(JSON.parse(line));
      }
    });

    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");

    for (let i = 0; i < 30 && responses.length < 2; i++) await wait(100);
    assert.equal(responses.length, 2, `Expected 2 MCP responses, got ${responses.length}`);
    // Validate JSON-RPC initialize & tools/list results strictly against declared protocolVersion and all 7 MCP tool names (F13)
    const initResp = responses.find((r) => r.id === 1);
    const listResp = responses.find((r) => r.id === 2);
    assert.ok(initResp && !initResp.error, `MCP initialize returned error: ${JSON.stringify(initResp)}`);
    assert.equal(
      initResp.result?.protocolVersion,
      "2024-11-05",
      `Unexpected MCP protocolVersion: ${JSON.stringify(initResp)}`,
    );
    assert.equal(
      initResp.result?.serverInfo?.name,
      "kanshan-desk-mcp",
      `Unexpected MCP serverInfo.name: ${JSON.stringify(initResp)}`,
    );
    assert.ok(initResp.result?.capabilities?.tools, `MCP initialize missing capabilities.tools: ${JSON.stringify(initResp)}`);
    assert.ok(listResp && !listResp.error, `MCP tools/list returned error: ${JSON.stringify(listResp)}`);
    const tools = listResp.result?.tools ?? [];
    const actualToolNames = tools.map((t) => t.name).sort();
    assert.equal(
      actualToolNames.length,
      EXPECTED_MCP_TOOL_NAMES.length,
      `MCP tools/list count mismatch: expected ${EXPECTED_MCP_TOOL_NAMES.length}, got ${actualToolNames.length}`,
    );
    assert.deepEqual(
      actualToolNames,
      EXPECTED_MCP_TOOL_NAMES,
      `MCP tools/list mismatch: expected ${EXPECTED_MCP_TOOL_NAMES.join(", ")}, got ${actualToolNames.join(", ")}`,
    );
    for (const tool of tools) {
      assert.equal(typeof tool.description, "string", `MCP tool ${tool.name} missing description`);
      assert.ok(tool.description.trim().length > 0, `MCP tool ${tool.name} has empty description`);
      assert.equal(typeof tool.inputSchema, "object", `MCP tool ${tool.name} missing inputSchema`);
      assert.ok(tool.inputSchema !== null, `MCP tool ${tool.name} has null inputSchema`);
    }
    assert.equal(stderr.trim(), "", `Unexpected MCP stderr: ${stderr}`);
  } finally {
    if (!proc.killed) proc.kill("SIGTERM");
  }
}

const { approvalProviderId } = await runBridgeManagedAndBrowserSmoke();
await runMcpSmoke();
console.log(
  `SMOKE_PASS: headless-browser + in-tab-hashchange + auth-header-sse + seeded-privacy + live-managed-turn + live-approval(${approvalProviderId}) + mcp-stdio`,
);
