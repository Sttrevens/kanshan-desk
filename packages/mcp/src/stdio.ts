import readline from "node:readline";
import { handleMcpJsonRpc, type JsonRpcRequest, type McpRoomBridge } from "./handler.ts";

const serverUrl = (process.env.KANSHAN_SERVER_URL || "https://agentpet.4dgames.space").replace(/\/$/, "");
const defaultRoomId = process.env.KANSHAN_ROOM_ID || "public-demo";

const bridge: McpRoomBridge = {
  async getState(roomId) {
    const resp = await fetch(`${serverUrl}/api/rooms/${encodeURIComponent(roomId)}/state`);
    return resp.json();
  },
  async upsertTheme(roomId, theme, activate) {
    const resp = await fetch(`${serverUrl}/api/rooms/${encodeURIComponent(roomId)}/themes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ theme, activate, createdBy: "mcp" }),
    });
    return resp.json();
  },
  async activateTheme(roomId, themeId) {
    const resp = await fetch(`${serverUrl}/api/rooms/${encodeURIComponent(roomId)}/themes/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ themeId }),
    });
    return resp.json();
  },
  async reportEvent(roomId, event) {
    const resp = await fetch(`${serverUrl}/api/rooms/${encodeURIComponent(roomId)}/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event }),
    });
    return resp.json();
  },
  async uploadBackdrop(roomId, input) {
    const resp = await fetch(`${serverUrl}/api/rooms/${encodeURIComponent(roomId)}/assets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    return (await resp.json()) as { ok: boolean; assetId?: string; backdropUrl?: string; error?: string };
  },
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return;
  try {
    const req = JSON.parse(trimmed) as JsonRpcRequest;
    const res = await handleMcpJsonRpc(req, bridge, defaultRoomId);
    if (res) {
      process.stdout.write(`${JSON.stringify(res)}\n`);
    }
  } catch (err) {
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: err instanceof Error ? err.message : "Parse error" },
      })}\n`,
    );
  }
});
