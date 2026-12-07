# 看山工位 KanShan Desk

把多 Agent 编排工作台搬进刘看山办公室，做成看山版 T3 Code。你可以在浏览器里直接新建并续写本机 Codex、Pi、Claude Code、Antigravity CLI 会话，查看流式对话、代码改动 Diff 并在网页内点击审批，同时保留零侵入旁观模式，把你在外部终端、Antigravity 和知乎看山工作台里跑着的进程收进同一间办公室。每个工位对应一条真实任务进度，墙上大屏接入知乎热榜、个人收藏、关注与知乎直答，开发卡住时就地查资料。

KanShan Desk is a Liu Kanshan edition of a T3 Code-style dual-mode local agent workbench. Manage local Codex (`codex app-server`), Pi (`pi --mode rpc`), Claude Code, and Antigravity CLI (`agy`) sessions directly from your browser with live streaming turns, unified diffs, and interactive approval cards over authenticated `127.0.0.1` loopback, while keeping zero-intrusion passive observation for external terminals, Antigravity Desktop, and Zhihu K-Station.

- 公网 Demo / Live demo: <https://agentpet.4dgames.space>（[English `?lang=en`](https://agentpet.4dgames.space/?lang=en)，顶栏支持 `中 / EN` 实时切换）
- 迷你桌宠模式 / Mini pet mode: <https://agentpet.4dgames.space/?mode=pet>
- 62 秒演示视频 / Demo videos (1080p30): [中文版 MP4](https://github.com/Sttrevens/kanshan-desk/releases/download/v1.0.0/kanshan-desk-demo.mp4) / [English MP4](https://github.com/Sttrevens/kanshan-desk/releases/download/v1.0.0/kanshan-desk-demo-en.mp4)
- 产品说明计划书 / Product proposal (知乎黑客松 S3 Track 2): [Markdown](docs/PRODUCT_PROPOSAL.md) / [排版 PDF](docs/看山工位_产品说明计划书.pdf)

![看山工位四套 2.5D 主题展示](docs/assets/hackathon-cover.png)

## 功能 / Features

- 双模多 Agent 控制面（托管 + 旁观）：支持通过结构化协议在网页内新建、追问、中止与交互审批本机 Codex、Pi、Claude Code 与 Antigravity CLI，并对已发现的外部会话支持原地接管；同时默认保留零侵入旁观模式跟踪知乎看山工作台、Antigravity、Cursor 等外部进程。
- 本机配对安全与隐私双轨：bridge 启动时自动生成 `0600` 权限配对口令，完整对话、代码改动 Diff 与审批仅走浏览器直连 `127.0.0.1:47891`；同步至公网房间的数据只保留脱敏后的状态、项目名和摘要。
- 墙面知乎热榜、个人频道与直答调研：实时滚动知乎热榜，支持可选知乎 OAuth 登录解锁「收藏 / 关注」频道与个人专属工位，点任一条目即可派刘看山调用知乎直答梳理要点。
- 报错查知乎锦囊：会话报错时结合错误上下文调用知乎搜索与直答，排查要点直接送到对应工位。
- 四套 2.5D 主题与 MCP 主题工坊：内置知乎现代办公室、极地知识大陆营地、深夜京都拉面馆、北极号轨道舰桥，并开放 7 个 MCP 工具让外部 AI 按 4 步工作流生成并热切自定义 2.5D 房间。
- 轻量互动与桌宠：支持迷你桌宠（`?mode=pet`）、递咖啡、戳一戳、token 经验值与办公手账。

## 快速开始 / Quickstart

环境要求：Node.js ≥ 24（使用 `--experimental-strip-types` 与内置 `node:sqlite`）、npm。

```bash
git clone https://github.com/Sttrevens/kanshan-desk.git
cd kanshan-desk
npm install
```

常用命令：

```bash
npm run dev        # Vite 前端开发服务器，http://localhost:5178，/api 代理到 127.0.0.1:8787
npm run worker:dev # wrangler dev 本地跑 Cloudflare Worker + Durable Object
npm test           # node:test 单元测试（shared / bridge / mcp / worker，80 项）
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

环境变量 `KANSHAN_SERVER_URL`、`KANSHAN_ROOM_ID` 可替代命令行参数。桥接对本地日志只读，跳过鉴权文件并在上传前脱敏。

The bridge reads local session logs read-only, redacts secrets before upload, and syncs to the room every 3 seconds by default.

### MCP Server

支持本地 stdio 和线上 `/api/mcp`（JSON-RPC）两种方式接入：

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

可选环境变量 `KANSHAN_SERVER_URL` 与 `KANSHAN_ROOM_ID` 指定目标服务和房间。共暴露 7 个工具：`get_theme_schema`（含 2.5D 生图模板与 4 步工作流）、`upload_theme_backdrop`（上传外部 AI 生成的 16:9 空房间底图至房间资产路由）、`upsert_theme_pack`、`generate_theme_from_prompt`、`switch_theme`、`report_agent_event`、`get_office_state`。

Seven tools are exposed over stdio or HTTP at `/api/mcp`. External AIs follow a 4-step workflow (`get_theme_schema` -> generate 16:9 cutaway room image -> `upload_theme_backdrop` -> `upsert_theme_pack`) to create and hot-swap 2.5D diorama themes without redeploying.

### 知乎开放平台密钥 / Zhihu Access Secret

公网 Demo 已在服务端托管开放平台凭证。自部署时可通过以下两种方式配置：

- 服务端：`wrangler secret put ZHIHU_ACCESS_SECRET`（本地开发写入 `.dev.vars`）。
- 浏览器端：在「接入本机」面板临时填入个人 Secret，仅存于浏览器 `localStorage` 并随 `X-Zhihu-Access-Secret` 请求头发送，服务端不落盘。

未配置密钥时，搜索自动切到实时热榜匹配与知乎站内检索入口，界面标明当前来源。

Without a secret, search falls back to live hot-list matching plus direct Zhihu search links, and the UI labels the active source.

## 隐私 / Privacy

会话文本在本机经过 `packages/shared/src/redaction.ts` 脱敏（替换 Bearer token、`sk-` / `ghp-` 等密钥、邮箱、家目录路径及编码目录名，项目路径只保留末级目录名），服务端入站时再脱敏一次，看山工作台适配器跳过 `auth.json`。

Redaction runs locally before upload (tokens, API keys, emails, home paths) and again server-side on ingest. Auth files are never read.

## 仓库结构 / Layout

- `web/`：React 19 + Vite 前端，2.5D 切面场景、60fps Canvas 刘看山与迷你桌宠
- `worker/`：Cloudflare Worker、`OfficeRoom` Durable Object 与知乎开放平台客户端
- `packages/shared/`：事件模型、Theme Pack Schema 与校验、脱敏逻辑与单元测试
- `packages/bridge/`：本地多 Agent 采集适配器、同步 CLI 与 Pi Durable SQLite 任务账本
- `packages/mcp/`：7 个 MCP 工具、JSON-RPC handler 与 stdio 入口
- `docs/`：产品说明计划书（Markdown / PDF）、四主题封面与官方三视图参考

## License & IP

代码以 MIT 协议开源（见 [LICENSE](LICENSE)），Copyright (c) 2026 Tianjiao Wu (Sttrevens)。刘看山形象及相关视觉 IP 归知乎所有，仓库内官方三视图参考与角色渲染仅用于知乎黑客松 S3 非商业参赛提交，不在 MIT 授权范围内。演示视频配乐使用 Kevin MacLeod "Easy Lemon"（incompetech.com，CC BY 4.0）。

Code is MIT-licensed. The Liu Kanshan IP belongs to Zhihu; official 3-view references and character renderings in this repo are used solely for the non-commercial Zhihu Hackathon S3 submission. Demo video music: "Easy Lemon" by Kevin MacLeod (incompetech.com), licensed under CC BY 4.0.
