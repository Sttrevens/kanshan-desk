# 看山工位 KanShan Desk

把本机正在跑的 AI Agent 会话搬进一间知乎刘看山办公室：定位类似 T3 Code 的跨 Agent 统一壳层——不造新 Agent、不抢执行权，而是站在看山工作台、Claude Code、Codex、Antigravity 与 Pi Durable 之上，提供「一个会话一只刘看山」的空间陪伴面、实时知乎热榜大屏、报错知乎排错锦囊，以及开放给任意外部 AI 的 4 步 2.5D 主题生成 MCP 工作流。

KanShan Desk is a T3 Code-style cross-agent companion shell over your existing coding agents (Zhihu K-Station, Claude Code, Codex, Antigravity, Pi Durable). Instead of building yet another agent runtime, it gives every active session its own Liu Kanshan figurine inside a 2.5D miniature room with a live Zhihu hot-list wall screen, Zhihu-grounded error rescue notes, and a 4-step MCP workflow so any AI can generate and hot-swap custom 2.5D diorama themes.

- 公网 Demo / Live demo: <https://agentpet.4dgames.space>
- 迷你桌宠模式 / Mini pet mode: <https://agentpet.4dgames.space/?mode=pet>
- 62 秒演示视频 / Demo video (1080p30): [下载观看 MP4 (Release v1.0.0)](https://github.com/Sttrevens/kanshan-desk/releases/download/v1.0.0/kanshan-desk-demo.mp4)
- 产品说明计划书 / Product proposal (知乎黑客松 S3 Track 2): [Markdown](docs/PRODUCT_PROPOSAL.md) / [排版 PDF](docs/看山工位_产品说明计划书.pdf)

![看山工位四套 2.5D 主题展示](docs/assets/hackathon-cover.png)

## 版权与 IP 声明 / IP notice

代码以 MIT 协议开源（见 [LICENSE](LICENSE)），Copyright (c) 2026 Tianjiao Wu (Sttrevens)。刘看山形象及相关视觉 IP 归知乎所有：仓库内 `docs/assets/` 的官方三视图参考与角色渲染仅用于知乎黑客松 S3 非商业参赛提交，不在 MIT 授权范围内。超出本次参赛范围的使用需另行获得知乎授权。演示视频背景音乐使用 HoliznaCC0 "Blue Skies"（CC0 公共领域）。

The code is MIT-licensed. The Liu Kanshan character IP belongs to Zhihu. The official 3-view references in `docs/assets/` and derived renderings are used solely for the Zhihu Hackathon S3 non-commercial submission and are not covered by the MIT grant.

## 功能 / Features

- 本地桥接采集看山工作台（Mac 版）、Claude Code、Codex、Antigravity、Pi Durable 的会话状态，每个会话分配一只刘看山，动作随任务状态实时变化。
- 知乎实时热榜上墙；点一条热点可以派刘看山去研究，接知乎直答（zhida）返回结论与参考链接。
- 会话报错时生成知乎排错锦囊：开放平台搜索 + 直答，未配置密钥时降级为实时热榜匹配和站内检索入口，并在界面上如实标注数据来源。
- Theme Pack JSON + MCP Server：`generate_theme_from_prompt` 一句话换整间办公室，`upsert_theme_pack` 校验后热加载配色、工位坐标、配饰与状态文案。
- 迷你桌宠模式（`?mode=pet`）、递咖啡、戳一戳、办公手账。

## 快速开始 / Quickstart

环境要求：Node.js ≥ 24（脚本使用 `--experimental-strip-types` 与内置 `node:sqlite`），npm。

```bash
git clone https://github.com/Sttrevens/kanshan-desk.git
cd kanshan-desk
npm install
```

常用命令（与 `package.json` 一致）：

```bash
npm run dev        # Vite 前端开发服务器，http://localhost:5178，/api 代理到 127.0.0.1:8787
npm run worker:dev # wrangler dev 本地跑 Cloudflare Worker + Durable Object
npm test           # node:test 单元测试（shared / bridge / mcp）
npm run typecheck  # tsc --noEmit
npm run build      # 构建前端到 web/dist
npm run deploy     # npm run build && wrangler deploy
```

### 本地桥接 / Local bridge

把本机 Agent 会话同步到房间（默认每 3 秒采集一次，目标 `https://agentpet.4dgames.space`，房间 `public-demo`）：

```bash
npm run bridge
npm run bridge -- --dry-run --once     # 只打印采集结果，不上传
npm run bridge -- --server http://127.0.0.1:8787 --room my-room --interval 5000
```

环境变量 `KANSHAN_SERVER_URL`、`KANSHAN_ROOM_ID` 可替代 `--server` / `--room`。桥接只读取各 Agent 的本地日志与元数据，跳过鉴权文件，上传前先脱敏（见下文）。

The bridge reads local session logs read-only, redacts secrets before upload, and syncs to the room every 3 seconds by default.

### MCP Server

stdio 方式启动，供 Claude Code、Codex 等 MCP 客户端接入：

```bash
npm run mcp
```

客户端配置示例：

```json
{
  "mcpServers": {
    "kanshan-desk": {
      "command": "node",
      "args": ["--experimental-strip-types", "/path/to/kanshan-desk/packages/mcp/src/stdio.ts"]
    }
  }
}
```

把路径换成你的仓库位置；可选环境变量 `KANSHAN_SERVER_URL` 与 `KANSHAN_ROOM_ID` 指定目标服务器和房间，默认指向公网 Demo 的 public-demo。

提供 7 个工具：`get_theme_schema`（含 2.5D 生图提示词模板与 4 步工作流）、`upload_theme_backdrop`（上传外部 AI 生成的 16:9 切面底图至房间资产路由）、`upsert_theme_pack`、`generate_theme_from_prompt`、`switch_theme`、`report_agent_event`、`get_office_state`。也可以直接 POST JSON-RPC 到 `https://agentpet.4dgames.space/api/mcp`。

Seven tools are exposed over stdio or streamable HTTP at `/api/mcp`. External AIs follow a 4-step workflow (`get_theme_schema` -> generate 16:9 cutaway room image with any image model -> `upload_theme_backdrop` -> `upsert_theme_pack`) to build and hot-swap new 2.5D diorama themes without redeploying.

### 知乎开放平台密钥 / Zhihu Access Secret

热榜有公开实时数据源兜底，搜索与直答需要知乎开放平台 Access Secret：

- 部署侧：`wrangler secret put ZHIHU_ACCESS_SECRET`（本地 `worker:dev` 可写入 `.dev.vars`）。
- 页面侧：在界面里填入 Secret，仅存于浏览器 localStorage，随请求头 `X-Zhihu-Access-Secret` 发送，不落服务端存储。

未配置时功能不假装有数据：搜索降级为实时热榜匹配加知乎站内检索直达链接，界面会标注降级原因。

Without a secret, search falls back to live hot-list matching plus a direct Zhihu search link, and the UI labels the data source honestly.

## 隐私 / Privacy

上传前在本机执行 `packages/shared/src/redaction.ts` 的脱敏：Bearer token、`sk-`/`ghp-` 等密钥、邮箱、`/Users/...` 与 `/home/...` 家目录路径全部替换或截断；项目路径只保留最后一级目录名。服务端入站时再脱敏一次。看山工作台适配器不读取 `auth.json`。

Redaction runs locally before any upload (tokens, API keys, emails, home paths), and again server-side on ingest. Auth files are never read.

## 仓库结构 / Layout

- 前端 `web/`：React 19 + Vite，Canvas 办公室渲染与迷你桌宠
- 后端 `worker/`：Cloudflare Worker 入口、OfficeRoom Durable Object、知乎开放平台客户端
- 共享层 `packages/shared/`：事件模型、主题包 Schema 与校验、脱敏、单元测试
- 桥接 `packages/bridge/`：本地会话采集适配器与同步 CLI、持久任务账本
- 工具层 `packages/mcp/`：MCP 工具定义、JSON-RPC handler、stdio 入口
- 文档 `docs/`：产品说明计划书与刘看山三视图参考（知乎 IP）

## License

MIT © 2026 Tianjiao Wu (Sttrevens). 刘看山 IP 归知乎所有，详见上方声明与 [LICENSE](LICENSE)。
