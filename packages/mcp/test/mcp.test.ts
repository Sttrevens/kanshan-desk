import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MCP_TOOLS,
  handleMcpJsonRpc,
  type JsonRpcResponse,
  type McpRoomBridge,
} from "../src/handler.ts";
import type { AgentEvent, ThemePack } from "../../shared/src/index.ts";

interface Recorded {
  upserts: Array<{ roomId: string; theme: ThemePack; activate: boolean }>;
  activations: Array<{ roomId: string; themeId: string }>;
  events: Array<{ roomId: string; event: Partial<AgentEvent> }>;
  uploads: Array<{ roomId: string; mimeType: string; name?: string }>;
  stateCalls: string[];
}

function makeBridge(fail = false): { bridge: McpRoomBridge; calls: Recorded } {
  const calls: Recorded = { upserts: [], activations: [], events: [], uploads: [], stateCalls: [] };
  const guard = () => {
    if (fail) throw new Error("bridge offline");
    return { ok: true };
  };
  const bridge: McpRoomBridge = {
    getState: async (roomId) => {
      calls.stateCalls.push(roomId);
      guard();
      return { roomId, sessions: [] };
    },
    upsertTheme: async (roomId, theme, activate) => {
      calls.upserts.push({ roomId, theme, activate });
      return guard();
    },
    activateTheme: async (roomId, themeId) => {
      calls.activations.push({ roomId, themeId });
      return guard();
    },
    reportEvent: async (roomId, event) => {
      calls.events.push({ roomId, event });
      return guard();
    },
    uploadBackdrop: async (roomId, input) => {
      calls.uploads.push({ roomId, mimeType: input.mimeType, name: input.name });
      guard();
      return { ok: true, assetId: "test-1", backdropUrl: `/api/rooms/${roomId}/assets/test-1` };
    },
  };
  return { bridge, calls };
}

function textOf(res: JsonRpcResponse | null): string {
  assert.ok(res);
  const content = (res.result as { content: Array<{ type: string; text: string }> }).content;
  return content.map((c) => c.text).join("\n");
}

describe("MCP JSON-RPC handler", () => {
  it("initialize returns server info and tools capability", async () => {
    const { bridge } = makeBridge();
    const res = await handleMcpJsonRpc({ jsonrpc: "2.0", id: 1, method: "initialize" }, bridge);
    assert.ok(res);
    assert.equal(res.jsonrpc, "2.0");
    assert.equal(res.id, 1);
    const result = res.result as { protocolVersion: string; serverInfo: { name: string } };
    assert.equal(result.protocolVersion, "2024-11-05");
    assert.equal(result.serverInfo.name, "kanshan-desk-mcp");
  });

  it("notifications/initialized returns null", async () => {
    const { bridge } = makeBridge();
    const res = await handleMcpJsonRpc({ method: "notifications/initialized" }, bridge);
    assert.equal(res, null);
  });

  it("tools/list exposes all seven tools", async () => {
    const { bridge } = makeBridge();
    const res = await handleMcpJsonRpc({ id: 2, method: "tools/list" }, bridge);
    assert.ok(res);
    const tools = (res.result as { tools: typeof MCP_TOOLS }).tools;
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      [
        "generate_theme_from_prompt",
        "get_office_state",
        "get_theme_schema",
        "report_agent_event",
        "switch_theme",
        "upload_theme_backdrop",
        "upsert_theme_pack",
      ],
    );
  });

  it("get_theme_schema returns schema, workflow, dioramaPromptTemplate and builtin examples", async () => {
    const { bridge } = makeBridge();
    const res = await handleMcpJsonRpc(
      { id: 3, method: "tools/call", params: { name: "get_theme_schema", arguments: {} } },
      bridge,
    );
    const parsed = JSON.parse(textOf(res)) as {
      schema: { type: string };
      workflow: string[];
      dioramaPromptTemplate: string;
      examples: ThemePack[];
    };
    assert.equal(parsed.schema.type, "object");
    assert.equal(parsed.workflow.length, 4);
    assert.ok(parsed.dioramaPromptTemplate.includes("2.5D"));
    assert.ok(parsed.examples.length >= 4);
    assert.ok(parsed.examples.some((t) => t.id === "office-zhihu"));
    assert.ok(parsed.examples.some((t) => t.id === "rpg-arctic"));
    assert.ok(parsed.examples.some((t) => t.id === "ramen-kyoto"));
    assert.ok(parsed.examples.some((t) => t.id === "starship-bridge"));
  });

  it("upload_theme_backdrop validates mimeType and returns backdropUrl", async () => {
    const { bridge, calls } = makeBridge();
    const res = await handleMcpJsonRpc(
      {
        id: 31,
        method: "tools/call",
        params: {
          name: "upload_theme_backdrop",
          arguments: { roomId: "r-up", dataBase64: "AQID", mimeType: "image/jpeg", name: "ramen" },
        },
      },
      bridge,
    );
    const parsed = JSON.parse(textOf(res)) as { ok: boolean; backdropUrl: string };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.backdropUrl, "/api/rooms/r-up/assets/test-1");
    assert.equal(calls.uploads.length, 1);

    const bad = await handleMcpJsonRpc(
      {
        id: 32,
        method: "tools/call",
        params: {
          name: "upload_theme_backdrop",
          arguments: { dataBase64: "AQID", mimeType: "image/svg+xml" },
        },
      },
      bridge,
    );
    assert.equal((bad?.result as { isError?: boolean }).isError, true);
  });

  it("upsert_theme_pack validates, stamps mcp creator and defaults activate=true", async () => {
    const { bridge, calls } = makeBridge();
    const res = await handleMcpJsonRpc(
      {
        id: 4,
        method: "tools/call",
        params: {
          name: "upsert_theme_pack",
          arguments: { roomId: "room-a", theme: { id: "My Pack", name: "我的主题" } },
        },
      },
      bridge,
    );
    const parsed = JSON.parse(textOf(res)) as { ok: boolean; themeId: string };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.themeId, "my-pack");
    assert.equal(calls.upserts.length, 1);
    assert.equal(calls.upserts[0].roomId, "room-a");
    assert.equal(calls.upserts[0].theme.createdBy, "mcp");
    assert.equal(calls.upserts[0].activate, true);
  });

  it("upsert_theme_pack rejects invalid packs without touching the bridge", async () => {
    const { bridge, calls } = makeBridge();
    const res = await handleMcpJsonRpc(
      { id: 5, method: "tools/call", params: { name: "upsert_theme_pack", arguments: { theme: {} } } },
      bridge,
    );
    assert.ok(res);
    assert.equal((res.result as { isError: boolean }).isError, true);
    assert.equal(calls.upserts.length, 0);
  });

  it("generate_theme_from_prompt synthesizes and applies a matching style", async () => {
    const { bridge, calls } = makeBridge();
    const res = await handleMcpJsonRpc(
      {
        id: 6,
        method: "tools/call",
        params: {
          name: "generate_theme_from_prompt",
          arguments: { prompt: "深夜京都拉面馆", activate: false },
        },
      },
      bridge,
    );
    const parsed = JSON.parse(textOf(res)) as { ok: boolean; theme: ThemePack };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.theme.proceduralStyle, "ramen_shop");
    assert.equal(calls.upserts[0].activate, false);
    assert.equal(calls.upserts[0].roomId, "public-demo");
  });

  it("generate_theme_from_prompt rejects an empty prompt", async () => {
    const { bridge, calls } = makeBridge();
    const res = await handleMcpJsonRpc(
      { id: 7, method: "tools/call", params: { name: "generate_theme_from_prompt", arguments: { prompt: "  " } } },
      bridge,
    );
    assert.ok(res);
    assert.equal((res.result as { isError: boolean }).isError, true);
    assert.equal(calls.upserts.length, 0);
  });

  it("switch_theme activates the requested theme", async () => {
    const { bridge, calls } = makeBridge();
    const res = await handleMcpJsonRpc(
      { id: 8, method: "tools/call", params: { name: "switch_theme", arguments: { themeId: "rpg-arctic" } } },
      bridge,
    );
    const parsed = JSON.parse(textOf(res)) as { ok: boolean; themeId: string };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.themeId, "rpg-arctic");
    assert.deepEqual(calls.activations, [{ roomId: "public-demo", themeId: "rpg-arctic" }]);
  });

  it("report_agent_event forwards defaults and token counts", async () => {
    const { bridge, calls } = makeBridge();
    const res = await handleMcpJsonRpc(
      {
        id: 9,
        method: "tools/call",
        params: {
          name: "report_agent_event",
          arguments: { sessionId: "ext-1", type: "token_usage", summary: "推进中", tokensDelta: 120 },
        },
      },
      bridge,
    );
    const parsed = JSON.parse(textOf(res)) as { ok: boolean };
    assert.equal(parsed.ok, true);
    assert.equal(calls.events.length, 1);
    const event = calls.events[0].event;
    assert.equal(event.sessionId, "ext-1");
    assert.equal(event.source, "mcp-custom");
    assert.equal(event.type, "token_usage");
    assert.equal(event.tokensDelta, 120);
    assert.equal(event.tokensTotal, undefined);
  });

  it("get_office_state returns the room state JSON", async () => {
    const { bridge, calls } = makeBridge();
    const res = await handleMcpJsonRpc(
      { id: 10, method: "tools/call", params: { name: "get_office_state", arguments: { roomId: "room-b" } } },
      bridge,
    );
    const parsed = JSON.parse(textOf(res)) as { roomId: string };
    assert.equal(parsed.roomId, "room-b");
    assert.deepEqual(calls.stateCalls, ["room-b"]);
  });

  it("unknown tool returns JSON-RPC -32601", async () => {
    const { bridge } = makeBridge();
    const res = await handleMcpJsonRpc(
      { id: 11, method: "tools/call", params: { name: "no_such_tool", arguments: {} } },
      bridge,
    );
    assert.ok(res);
    assert.equal(res.error?.code, -32601);
    assert.match(res.error?.message ?? "", /Unknown tool/);
  });

  it("unknown method returns JSON-RPC -32601", async () => {
    const { bridge } = makeBridge();
    const res = await handleMcpJsonRpc({ id: 12, method: "resources/list" }, bridge);
    assert.ok(res);
    assert.equal(res.error?.code, -32601);
  });

  it("bridge failures surface as isError tool results", async () => {
    const { bridge } = makeBridge(true);
    const res = await handleMcpJsonRpc(
      { id: 13, method: "tools/call", params: { name: "get_office_state", arguments: {} } },
      bridge,
    );
    assert.ok(res);
    assert.equal((res.result as { isError: boolean }).isError, true);
    assert.match(textOf(res), /bridge offline/);
  });
});
