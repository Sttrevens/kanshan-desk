import { OfficeRoom } from "./room-do.ts";
import {
  askKanshanWithZhihu,
  fetchZhihuHotList,
  generateThemeWithZhida,
  searchZhihuContent,
  type ZhihuEnv,
} from "./zhihu.ts";
import {
  buildZhihuAuthorizeUrl,
  exchangeZhihuOAuthCode,
  extractCallbackAuthCode,
  fetchZhihuOAuthUser,
  fetchZhihuUserFeed,
  hasZhihuOAuthConfig,
  OAUTH_SESSION_COOKIE,
  OAUTH_STATE_COOKIE,
  parseCookieHeader,
  randomTokenHex,
  resolveOAuthRedirectUri,
  serializeCookie,
  type ZhihuOAuthEnv,
  type ZhihuOAuthSessionRecord,
} from "./oauth.ts";
import { handleMcpJsonRpc, MCP_TOOLS, type JsonRpcRequest } from "../../packages/mcp/src/handler.ts";
import { THEME_PACK_JSON_SCHEMA } from "../../packages/shared/src/index.ts";

export { OfficeRoom };

export interface Env extends ZhihuEnv, ZhihuOAuthEnv {
  ASSETS: Fetcher;
  OFFICE_ROOM: DurableObjectNamespace;
}

function corsHeaders(origin = "*"): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization,X-Zhihu-Access-Secret",
  };
}

function jsonResponse(data: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    ...corsHeaders(),
  });
  if (extraHeaders) {
    new Headers(extraHeaders).forEach((val, key) => headers.append(key, val));
  }
  return new Response(JSON.stringify(data), { status, headers });
}

function oauthStoreStub(env: Env): DurableObjectStub {
  return env.OFFICE_ROOM.get(env.OFFICE_ROOM.idFromName("__oauth_sessions__"));
}

async function getOAuthSession(env: Env, sid: string | undefined): Promise<ZhihuOAuthSessionRecord | null> {
  if (!sid) return null;
  const resp = await oauthStoreStub(env).fetch(
    `https://room.internal/oauth/session?sid=${encodeURIComponent(sid)}`,
  );
  if (!resp.ok) return null;
  const data = (await resp.json().catch(() => null)) as { session?: ZhihuOAuthSessionRecord } | null;
  return data?.session ?? null;
}

async function saveOAuthSession(env: Env, sid: string, session: ZhihuOAuthSessionRecord): Promise<void> {
  await oauthStoreStub(env).fetch("https://room.internal/oauth/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sid, session }),
  });
}

async function deleteOAuthSession(env: Env, sid: string | undefined): Promise<void> {
  if (!sid) return;
  await oauthStoreStub(env).fetch(
    `https://room.internal/oauth/session?sid=${encodeURIComponent(sid)}`,
    { method: "DELETE" },
  );
}

function roomStub(env: Env, roomId: string): DurableObjectStub {
  const safeId = roomId.trim().slice(0, 48).replace(/[^a-zA-Z0-9_-]/g, "") || "public-demo";
  return env.OFFICE_ROOM.get(env.OFFICE_ROOM.idFromName(safeId));
}

async function callRoom(
  env: Env,
  roomId: string,
  path: string,
  method: "GET" | "POST" = "GET",
  body?: unknown,
): Promise<Response> {
  const stub = roomStub(env, roomId);
  const url = `https://room.internal${path}?roomId=${encodeURIComponent(roomId)}`;
  return stub.fetch(url, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const overrideSecret = request.headers.get("X-Zhihu-Access-Secret");

    if (url.pathname === "/api/health") {
      return jsonResponse({
        ok: true,
        service: "kanshan-desk",
        hasServerZhihuSecret: Boolean(env.ZHIHU_ACCESS_SECRET),
        hasOAuthConfig: hasZhihuOAuthConfig(env),
        mcpTools: MCP_TOOLS.map((t) => t.name),
      });
    }

    // 0. Optional Zhihu OAuth Login / Callback / Session / Logout
    const isHttps = url.protocol === "https:";
    const cookies = parseCookieHeader(request.headers.get("Cookie"));

    if (url.pathname === "/api/oauth/me" && request.method === "GET") {
      const configured = hasZhihuOAuthConfig(env);
      const sid = cookies[OAUTH_SESSION_COOKIE];
      const session = await getOAuthSession(env, sid);
      if (!session) {
        const extra = sid
          ? { "Set-Cookie": serializeCookie(OAUTH_SESSION_COOKIE, "", { maxAge: 0, secure: isHttps }) }
          : undefined;
        return jsonResponse({ configured, authenticated: false, user: null }, 200, extra);
      }
      return jsonResponse({ configured, authenticated: true, user: session.user });
    }

    if (url.pathname === "/api/oauth/login" && request.method === "GET") {
      if (!hasZhihuOAuthConfig(env)) {
        return jsonResponse({ error: "知乎 OAuth 尚未配置，请先在服务端设置 app_id 与 app_key。" }, 503);
      }
      const state = randomTokenHex(16);
      const redirectUri = resolveOAuthRedirectUri(env, request.url);
      const authUrl = buildZhihuAuthorizeUrl({
        appId: env.ZHIHU_OAUTH_APP_ID!.trim(),
        redirectUri,
        state,
      });
      const headers = new Headers({
        Location: authUrl,
        "Cache-Control": "no-store",
      });
      headers.append(
        "Set-Cookie",
        serializeCookie(OAUTH_STATE_COOKIE, state, { maxAge: 600, secure: isHttps }),
      );
      return new Response(null, { status: 302, headers });
    }

    if (url.pathname === "/api/oauth/callback" && request.method === "GET") {
      const failRedirect = (reason: string) => {
        const headers = new Headers({
          Location: `/?oauth=error&reason=${encodeURIComponent(reason)}`,
          "Cache-Control": "no-store",
        });
        headers.append(
          "Set-Cookie",
          serializeCookie(OAUTH_STATE_COOKIE, "", { maxAge: 0, secure: isHttps }),
        );
        return new Response(null, { status: 302, headers });
      };

      if (!hasZhihuOAuthConfig(env)) {
        return failRedirect("oauth_not_configured");
      }

      const expectedState = cookies[OAUTH_STATE_COOKIE];
      const returnedState = url.searchParams.get("state")?.trim();
      if (!expectedState || (returnedState && returnedState !== expectedState)) {
        return failRedirect("invalid_state");
      }

      const authCode = extractCallbackAuthCode(url.searchParams);
      if (!authCode) {
        return failRedirect("missing_code");
      }

      const redirectUri = resolveOAuthRedirectUri(env, request.url);
      const tokenResult = await exchangeZhihuOAuthCode({
        code: authCode,
        appId: env.ZHIHU_OAUTH_APP_ID!.trim(),
        appKey: env.ZHIHU_OAUTH_APP_KEY!.trim(),
        redirectUri,
      });
      if ("error" in tokenResult) {
        return failRedirect("token_exchange_failed");
      }

      const userResult = await fetchZhihuOAuthUser(tokenResult.accessToken);
      if ("error" in userResult) {
        return failRedirect("profile_fetch_failed");
      }

      const sid = randomTokenHex(24);
      const now = Date.now();
      await saveOAuthSession(env, sid, {
        accessToken: tokenResult.accessToken,
        createdAt: now,
        expiresAt: now + tokenResult.expiresInSec * 1000,
        user: userResult.user,
      });

      const headers = new Headers({
        Location: `/?room=${encodeURIComponent(userResult.user.personalRoomId)}&oauth=ok`,
        "Cache-Control": "no-store",
      });
      headers.append(
        "Set-Cookie",
        serializeCookie(OAUTH_STATE_COOKIE, "", { maxAge: 0, secure: isHttps }),
      );
      headers.append(
        "Set-Cookie",
        serializeCookie(OAUTH_SESSION_COOKIE, sid, {
          maxAge: tokenResult.expiresInSec,
          secure: isHttps,
        }),
      );
      return new Response(null, { status: 302, headers });
    }

    if (url.pathname === "/api/oauth/logout" && request.method === "POST") {
      const sid = cookies[OAUTH_SESSION_COOKIE];
      await deleteOAuthSession(env, sid);
      return jsonResponse(
        { ok: true },
        200,
        {
          "Set-Cookie": serializeCookie(OAUTH_SESSION_COOKIE, "", { maxAge: 0, secure: isHttps }),
          "Cache-Control": "no-store",
        },
      );
    }

    if (url.pathname === "/api/zhihu/me/feed" && request.method === "GET") {
      const sid = cookies[OAUTH_SESSION_COOKIE];
      const session = await getOAuthSession(env, sid);
      if (!session) {
        const extra = sid
          ? { "Set-Cookie": serializeCookie(OAUTH_SESSION_COOKIE, "", { maxAge: 0, secure: isHttps }) }
          : undefined;
        return jsonResponse(
          { items: [], expired: true, notice: "请先登录知乎后再查看个人收藏与关注。" },
          401,
          extra,
        );
      }
      const kind = url.searchParams.get("kind") === "followees" ? "followees" : "collections";
      const secret = (overrideSecret?.trim() || env.ZHIHU_ACCESS_SECRET?.trim() || "").trim();
      const result = await fetchZhihuUserFeed({
        kind,
        accessSecret: secret,
        oauthToken: session.accessToken,
        limit: Number(url.searchParams.get("limit") || 12),
      });
      if (result.expired) {
        await deleteOAuthSession(env, sid);
        return jsonResponse(
          { kind, ...result },
          401,
          { "Set-Cookie": serializeCookie(OAUTH_SESSION_COOKIE, "", { maxAge: 0, secure: isHttps }) },
        );
      }
      return jsonResponse({ kind, ...result });
    }

    // 1. Live Zhihu Hot List
    if (url.pathname === "/api/zhihu/hot" && request.method === "GET") {
      const limit = Number(url.searchParams.get("limit") || 18);
      const force = url.searchParams.get("refresh") === "1";
      const data = await fetchZhihuHotList(env, overrideSecret, limit, force, request.signal);
      return jsonResponse(data);
    }

    // 2. Zhihu Search / Global Search
    if (url.pathname === "/api/zhihu/search" && request.method === "GET") {
      const q = url.searchParams.get("q") || "";
      const scope = url.searchParams.get("scope") === "global" ? "global" : "zhihu";
      const data = await searchZhihuContent(q, env, overrideSecret, scope);
      return jsonResponse(data);
    }

    // 3. Zhida Agent / Liu Kanshan Task Dispatch & Error Rescue
    if (url.pathname === "/api/zhihu/ask" && request.method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        query?: string;
        context?: string;
        model?: "zhida-fast-1p5" | "zhida-thinking-1p5" | "zhida-agent";
        roomId?: string;
        sessionId?: string;
        dispatchNewSession?: boolean;
      } | null;

      const query = String(body?.query || "").trim();
      if (!query) return jsonResponse({ error: "请输入需要刘看山研究的问题。" }, 400);

      const roomId = body?.roomId || "public-demo";
      const sessionId =
        body?.sessionId ||
        (body?.dispatchNewSession ? `zhihu-task-${Date.now().toString(36)}` : undefined);

      if (body?.dispatchNewSession && sessionId) {
        await callRoom(env, roomId, "/events", "POST", {
          event: {
            source: "zhihu-task",
            sessionId,
            sessionTitle: query.slice(0, 26),
            projectName: "知乎热榜与直答",
            type: "task_started",
            status: "thinking",
            summary: `正在检索知乎讨论并分析：${query.slice(0, 40)}`,
            tokensDelta: 1200,
          },
        });
      }

      const rescueNote = await askKanshanWithZhihu({
        query,
        context: body?.context,
        model: body?.model,
        env,
        overrideSecret,
      });

      if (sessionId) {
        if (body?.dispatchNewSession) {
          await callRoom(env, roomId, "/events", "POST", {
            event: {
              source: "zhihu-task",
              sessionId,
              sessionTitle: query.slice(0, 26),
              projectName: "知乎热榜与直答",
              type: "task_completed",
              status: "complete",
              summary: rescueNote.answer.split("\n")[0].slice(0, 72),
              tokensDelta: 3600,
            },
          });
        }
        await callRoom(env, roomId, "/interact", "POST", {
          action: "attach_rescue",
          sessionId,
          rescueNote,
        });
      }

      const stateResp = await callRoom(env, roomId, "/state", "GET");
      const stateData = (await stateResp.json()) as Record<string, unknown>;
      return jsonResponse({ rescueNote, ...stateData });
    }

    // 4. Room state & event endpoints
    const roomMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)(\/.*)?$/);
    if (roomMatch) {
      const roomId = decodeURIComponent(roomMatch[1]);
      const subpath = roomMatch[2] || "/state";
      let body = request.method === "POST" ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : undefined;
      if (
        request.method === "POST" &&
        subpath === "/themes" &&
        body &&
        !body.theme &&
        typeof body.prompt === "string" &&
        body.prompt.trim()
      ) {
        const generated = await generateThemeWithZhida({
          prompt: body.prompt.trim(),
          env,
          overrideSecret,
          createdBy: body.createdBy === "mcp" ? "mcp" : "ai-workshop",
        });
        body = { ...body, theme: generated };
      }
      const resp = await callRoom(
        env,
        roomId,
        subpath === "/" ? "/state" : subpath,
        request.method === "POST" ? "POST" : "GET",
        body,
      );
      if (request.method === "GET" && subpath.startsWith("/assets/") && resp.ok) {
        const headers = new Headers(resp.headers);
        headers.set("Access-Control-Allow-Origin", "*");
        return new Response(resp.body, { status: resp.status, headers });
      }
      const data = await resp.json();
      return jsonResponse(data, resp.status);
    }

    // 5. Public Theme Pack JSON Schema endpoint
    if (url.pathname === "/api/theme-schema" && request.method === "GET") {
      return jsonResponse({ schema: THEME_PACK_JSON_SCHEMA, mcpTools: MCP_TOOLS });
    }

    // 6. Streamable HTTP JSON-RPC MCP endpoint (usable directly by AI Agents!)
    if (url.pathname === "/api/mcp" && request.method === "POST") {
      const rpc = (await request.json().catch(() => null)) as JsonRpcRequest | null;
      if (!rpc || !rpc.method) {
        return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC" } }, 400);
      }
      const defaultRoom = url.searchParams.get("roomId") || "public-demo";
      const result = await handleMcpJsonRpc(
        rpc,
        {
          getState: async (rid) => (await callRoom(env, rid, "/state", "GET")).json(),
          upsertTheme: async (rid, theme, activate) =>
            (await callRoom(env, rid, "/themes", "POST", { theme, activate, createdBy: "mcp" })).json(),
          activateTheme: async (rid, themeId) =>
            (await callRoom(env, rid, "/themes/activate", "POST", { themeId })).json(),
          reportEvent: async (rid, event) =>
            (await callRoom(env, rid, "/events", "POST", { event })).json(),
          uploadBackdrop: async (rid, input) =>
            (await callRoom(env, rid, "/assets", "POST", input)).json() as Promise<{
              ok: boolean;
              assetId?: string;
              backdropUrl?: string;
              error?: string;
            }>,
        },
        defaultRoom,
      );
      if (!result) return new Response(null, { status: 204, headers: corsHeaders() });
      return jsonResponse(result);
    }

    // 7. Static assets (Vite React SPA)
    return env.ASSETS.fetch(request);
  },
};
