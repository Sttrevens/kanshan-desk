import {
  BUILTIN_THEMES,
  DIORAMA_PROMPT_TEMPLATE,
  MCP_THEME_WORKFLOW_STEPS,
  THEME_PACK_JSON_SCHEMA,
  synthesizeThemeFromPrompt,
  validateThemePack,
  type AgentEvent,
  type ThemePack,
} from "../../shared/src/index.ts";

export interface McpRoomBridge {
  getState: (roomId: string) => Promise<unknown>;
  upsertTheme: (roomId: string, theme: ThemePack, activate: boolean) => Promise<unknown>;
  activateTheme: (roomId: string, themeId: string) => Promise<unknown>;
  reportEvent: (roomId: string, event: Partial<AgentEvent>) => Promise<unknown>;
  uploadBackdrop?: (
    roomId: string,
    input: { dataBase64: string; mimeType: string; name?: string },
  ) => Promise<{ ok: boolean; assetId?: string; backdropUrl?: string; error?: string }>;
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export const MCP_TOOLS = [
  {
    name: "get_theme_schema",
    description:
      "获取看山工位（KanShan Desk）的结构化主题包 JSON Schema、2.5D 微缩场景生图提示词模板（dioramaPromptTemplate）与 4 步创建工作流。",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "upload_theme_backdrop",
    description:
      "将外部 AI 按 dioramaPromptTemplate 生成的 16:9 2.5D 房间底图（base64 JPEG/PNG/WebP，≤450KB）上传至当前房间资产空间，返回可直接填入 upsert_theme_pack.backdropImage 的 URL。",
    inputSchema: {
      type: "object",
      required: ["dataBase64", "mimeType"],
      properties: {
        roomId: { type: "string", description: "房间 ID，默认 public-demo" },
        dataBase64: { type: "string", description: "不含 data URL 前缀的纯 base64 图片字节" },
        mimeType: {
          type: "string",
          enum: ["image/jpeg", "image/png", "image/webp"],
        },
        name: { type: "string", description: "可选短文件名标识" },
      },
    },
  },
  {
    name: "upsert_theme_pack",
    description:
      "校验并将结构化主题包 JSON 热加载到指定看山工位房间，支持即时切换整个办公室场景、色调、工位坐标、配饰与状态文案。",
    inputSchema: {
      type: "object",
      required: ["theme"],
      properties: {
        roomId: { type: "string", description: "房间 ID，默认 public-demo" },
        activate: { type: "boolean", description: "写入后是否立即切换，默认 true" },
        theme: THEME_PACK_JSON_SCHEMA,
      },
    },
  },
  {
    name: "generate_theme_from_prompt",
    description:
      "根据一句场景描述（如“深夜京都拉面馆”“北极号轨道舰桥”“玻璃花房”）生成结构化主题包并直接应用到房间。",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        roomId: { type: "string", description: "房间 ID，默认 public-demo" },
        prompt: { type: "string", description: "目标主题的场景描述" },
        activate: { type: "boolean", description: "是否立即启用，默认 true" },
      },
    },
  },
  {
    name: "switch_theme",
    description: "切换指定房间的当前主题（如 office-zhihu、rpg-arctic 或已创建的自定义主题 ID）。",
    inputSchema: {
      type: "object",
      required: ["themeId"],
      properties: {
        roomId: { type: "string", description: "房间 ID，默认 public-demo" },
        themeId: { type: "string", description: "主题 ID" },
      },
    },
  },
  {
    name: "report_agent_event",
    description:
      "向看山工位上报任意 Agent 会话的实时进度与 Token 消耗，房间里会自动为该 Session 分配一只刘看山并同步动作。",
    inputSchema: {
      type: "object",
      required: ["sessionId", "type", "summary"],
      properties: {
        roomId: { type: "string", description: "房间 ID，默认 public-demo" },
        source: {
          type: "string",
          enum: ["kstation", "claude-code", "codex", "antigravity", "pi-durable", "zhihu-task", "mcp-custom"],
        },
        sessionId: { type: "string" },
        sessionTitle: { type: "string" },
        projectName: { type: "string" },
        type: {
          type: "string",
          enum: [
            "task_started",
            "thinking",
            "tool_started",
            "patch_applied",
            "token_usage",
            "needs_action",
            "error",
            "task_completed",
            "task_stopped",
          ],
        },
        summary: { type: "string" },
        tokensDelta: { type: "number" },
        tokensTotal: { type: "number" },
        errorHint: { type: "string" },
      },
    },
  },
  {
    name: "get_office_state",
    description: "查询当前看山工位房间内所有刘看山会话状态、Token 经验值与当前激活主题。",
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string", description: "房间 ID，默认 public-demo" },
      },
    },
  },
] as const;

export async function handleMcpJsonRpc(
  req: JsonRpcRequest,
  bridge: McpRoomBridge,
  defaultRoomId = "public-demo",
): Promise<JsonRpcResponse | null> {
  const id = req.id ?? null;

  if (req.method === "notifications/initialized") {
    return null;
  }

  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: {
          name: "kanshan-desk-mcp",
          version: "1.0.0",
        },
      },
    };
  }

  if (req.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOLS },
    };
  }

  if (req.method === "tools/call") {
    const toolName = String(req.params?.name || "");
    const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
    const roomId = String(args.roomId || defaultRoomId);

    try {
      if (toolName === "get_theme_schema") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    workflow: MCP_THEME_WORKFLOW_STEPS,
                    dioramaPromptTemplate: DIORAMA_PROMPT_TEMPLATE,
                    schema: THEME_PACK_JSON_SCHEMA,
                    examples: BUILTIN_THEMES,
                  },
                  null,
                  2,
                ),
              },
            ],
          },
        };
      }

      if (toolName === "upload_theme_backdrop") {
        if (!bridge.uploadBackdrop) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: "当前连接不支持底图上传，请直接在 theme.backdropImage 中传公开 HTTPS 图片链接。" }],
            },
          };
        }
        const dataBase64 = String(args.dataBase64 || "").replace(/^data:[^;]+;base64,/, "").trim();
        const mimeType = String(args.mimeType || "image/jpeg").trim();
        if (!dataBase64) {
          return {
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text: "dataBase64 不能为空。" }] },
          };
        }
        if (!["image/jpeg", "image/png", "image/webp"].includes(mimeType)) {
          return {
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text: "mimeType 必须是 image/jpeg、image/png 或 image/webp。" }] },
          };
        }
        const uploaded = await bridge.uploadBackdrop(roomId, {
          dataBase64,
          mimeType,
          name: typeof args.name === "string" ? args.name : undefined,
        });
        if (!uploaded.ok) {
          return {
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text: uploaded.error || "底图上传失败。" }] },
          };
        }
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(uploaded, null, 2) }],
          },
        };
      }

      if (toolName === "upsert_theme_pack") {
        const validated = validateThemePack(args.theme);
        if (!validated.ok) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: validated.error }],
            },
          };
        }
        const theme: ThemePack = { ...validated.theme, createdBy: "mcp" };
        const res = await bridge.upsertTheme(roomId, theme, args.activate !== false);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({ ok: true, themeId: theme.id, name: theme.name, state: res }, null, 2),
              },
            ],
          },
        };
      }

      if (toolName === "generate_theme_from_prompt") {
        const prompt = String(args.prompt || "").trim();
        if (!prompt) {
          return {
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text: "prompt 不能为空。" }] },
          };
        }
        const theme = synthesizeThemeFromPrompt(prompt, "mcp");
        const res = await bridge.upsertTheme(roomId, theme, args.activate !== false);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({ ok: true, theme, state: res }, null, 2),
              },
            ],
          },
        };
      }

      if (toolName === "switch_theme") {
        const themeId = String(args.themeId || "").trim();
        const res = await bridge.activateTheme(roomId, themeId);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ ok: true, themeId, state: res }, null, 2) }],
          },
        };
      }

      if (toolName === "report_agent_event") {
        const res = await bridge.reportEvent(roomId, {
          source: (args.source as AgentEvent["source"]) || "mcp-custom",
          sessionId: String(args.sessionId || `mcp-${Date.now()}`),
          sessionTitle: String(args.sessionTitle || "MCP 外部 Agent"),
          projectName: String(args.projectName || "external-agent"),
          type: (args.type as AgentEvent["type"]) || "task_started",
          summary: String(args.summary || "处理任务中"),
          tokensDelta: typeof args.tokensDelta === "number" ? args.tokensDelta : undefined,
          tokensTotal: typeof args.tokensTotal === "number" ? args.tokensTotal : undefined,
          errorHint: typeof args.errorHint === "string" ? args.errorHint : undefined,
        });
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ ok: true, state: res }, null, 2) }],
          },
        };
      }

      if (toolName === "get_office_state") {
        const res = await bridge.getState(roomId);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
          },
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : "MCP 工具执行失败",
            },
          ],
        },
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  };
}
