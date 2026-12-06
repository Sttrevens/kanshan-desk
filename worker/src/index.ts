import { OfficeRoom } from "./room-do.ts";
import {
  askKanshanWithZhihu,
  fetchZhihuHotList,
  generateThemeWithZhida,
  searchZhihuContent,
  type ZhihuEnv,
} from "./zhihu.ts";
import { handleMcpJsonRpc, MCP_TOOLS, type JsonRpcRequest } from "../../packages/mcp/src/handler.ts";
import { THEME_PACK_JSON_SCHEMA } from "../../packages/shared/src/index.ts";

export { OfficeRoom };

export interface Env extends ZhihuEnv {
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

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(),
    },
  });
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
        mcpTools: MCP_TOOLS.map((t) => t.name),
      });
    }

    // 1. Live Zhihu Hot List
    if (url.pathname === "/api/zhihu/hot" && request.method === "GET") {
      const limit = Number(url.searchParams.get("limit") || 18);
      const force = url.searchParams.get("refresh") === "1";
      const data = await fetchZhihuHotList(env, overrideSecret, limit, force);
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
