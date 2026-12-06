# 看山工位产品说明计划书

知乎黑客松 S3 参赛作品（赛道二：AI × 陪伴与交互）

| 项目 | 信息 |
| --- | --- |
| 作品名称 | 看山工位（KanShan Desk） |
| 公网 Demo | <https://agentpet.4dgames.space> |
| 迷你桌宠模式 | <https://agentpet.4dgames.space/?mode=pet> |
| 开源仓库 | <https://github.com/Sttrevens/kanshan-desk> |
| 作者 | Tianjiao Wu（Sttrevens） |
| 协议 | 代码 MIT，刘看山 IP 仅限本次参赛使用 |

## 创作思路与解决的问题

这个作品来自日常同时开着多个 AI 编程 Agent 的真实困扰。我在 Mac 上常驻着知乎看山工作台、Claude Code、Codex、Antigravity，还有 Pi Durable 后台任务。它们各自占一个终端或日志文件，跑起来之后互不相通，想知道谁在干活、谁卡在报错、谁在等确认，只能一个个切窗口轮询，工作流反复被打断。

报错排查同样割裂。Agent 卡住时，通常要复制报错去知乎或搜索引擎查，再把结果贴回去。一个后台调研跑十几二十分钟，期间没有任何视觉反馈，token 消耗和进度全靠主动去问。

在产品定位上，看山工位对标 T3 Code 这类跨 Agent 统一交互壳：不重新造一个 Agent，底层执行继续留给本机已有的看山工作台、Claude Code、Codex、Antigravity 和 Pi Durable，在它们之上叠一层空间陪伴界面、实时状态面板和知乎知识副驾驶。公网 Demo 预置了 5 个演示会话与知乎直答派活入口，打开网页即可直接体验。

核心做法是把黑盒会话搬进一间 2.5D 微缩办公室：每个会话对应一只刘看山，任务状态直接映射成工位动作（敲键盘、托腮读文档、举牌等确认、报错求助）。墙上大屏滚动知乎实时热榜，等任务跑完的间隙抬头就能刷。遇到报错时，系统带着错误上下文调知乎搜索和直答，把排查结论和原帖链接挂到对应工位上。陪伴感交给递咖啡、戳一戳、办公手账、迷你桌宠，以及四套可热切换的 2.5D 切面主题（知乎现代办公室、极地知识大陆营地、深夜京都拉面馆、北极号轨道舰桥）。

选刘看山做主角，既因为它是知乎社区最具辨识度的陪伴形象，也因为知乎的搜索与直答刚好补齐报错排查这一环，让内容消费和开发工作流落在同一个画面里。

## 目标用户

- 并行使用多个 AI 编程 Agent 的开发者：通过本地桥接把多终端黑盒会话收拢到同一间办公室。
- 知乎技术内容的常驻读者：墙面热榜和报错锦囊让刷知乎自然嵌入开发间隙，每条参考都带回知乎原帖。
- 喜欢刘看山与桌面挂件的轻度用户：公网页面打开就能看，切到 `?mode=pet` 可以当浏览器角落里的迷你桌宠。

## 核心体验与使用步骤

作品提供公网体验、本地桥接和迷你桌宠三个入口。

1. 打开 <https://agentpet.4dgames.space> 进入默认房间 `public-demo`，房间预置 5 个演示会话，随时可在工作手账里重置。
2. 点击墙面热榜的任意话题派一只刘看山研究，或在底栏直接提问。公网服务端已加密配置知乎开放平台凭证，打开即可直接体验真实热榜、站内搜索与知乎直答；自部署或切换个人额度时，可在页面填入自己的 Access Secret（仅存浏览器本地），未填密钥时自动切到热榜匹配与知乎站内检索入口。
3. 在任意终端目录粘贴接入本机页的一行零依赖命令（Node ≥ 24），每 4 秒通过系统进程快照（`ps`）判定存活并采集知乎看山工作台、Claude Code、Codex、Antigravity、Pi Durable 以及自定义 `--watch` 目录的真实会话，脱敏后同步进房间。
4. 工位下钻与本机跳转：点任意一只刘看山展开二级抽屉，查看最近多步工具调用轨迹与 Git 分支；本机桥接同时监听 `127.0.0.1:47891` 并扫描已安装 `.app` 的 URL Scheme，按真实能力提供 Codex GUI 深链（`codex://threads/<id>`）、终端恢复、Finder 打开、Cursor / VS Code 打开或唤起应用。
5. 陪伴互动与知乎连接：递咖啡触发 45 秒专注状态，戳一戳触发随机小动作，报错会话直接挂出知乎排错锦囊与原讨论链接，交付与排错记录写入办公手账；登录后墙面大屏解锁「热榜 / 收藏 / 关注」三频道，切到 `?mode=pet` 可作迷你桌宠，也可通过 MCP 接入外部 Agent。

本地开发验证路径：`npm run worker:dev` 起后端，`npm run dev` 起前端（5178 端口代理到本地 Worker），`npm test` 跑 78 项共享层、桥接、MCP 与 OAuth 单元测试。

## 整体技术架构

```
本机（只读采集 + 进程存活门禁 + 本机回环跳转）
  bridge 适配器: kstation / claude-code / codex / antigravity / pi-durable / generic-dir (--watch)
  runtime-liveness: 统一 ps 进程快照，过滤已退出工具的历史残留日志
  local-actions: 127.0.0.1:47891，扫描 Info.plist URL Scheme 与编辑器能力，原始路径不出本机
  Pi Durable 任务账本: node:sqlite WAL，崩溃可恢复
      |
      | HTTP，默认每 4 秒同步
      v
Cloudflare Worker
OfficeRoom Durable Object: 每房间一实例，事件归约 + OAuth 会话隔离存储
知乎客户端: hot_list / zhihu_search / global_search / zhida / OAuth (collections & followees)
/api/mcp: JSON-RPC，MCP 工具直连
      ^
      | JSON-RPC
本机 MCP stdio Server（7 个工具）
前端 React 19 + Canvas，作为 Worker 静态资产分发
```

核心工程设计：

- 单向事件账本。所有会话状态变化都表达为 `AgentEvent`（涵盖 `task_started`、`thinking`、`tool_started`、`error`、`task_completed` 等 13 种事件），由纯函数 `reduceEventIntoSessions` 归约为房间快照；办公手账只追加不改写，上限 40 条。前后端共享 `packages/shared` 中的归约逻辑。
- 统一进程存活门禁与运行时能力探测。`packages/bridge/src/runtime-liveness.ts` 每次采集先取系统进程快照（`ps`），已退出 CLI/桌面端的旧磁盘日志自动归零，避免幽灵会话；`local-actions.ts` 仅监听回环地址 `127.0.0.1:47891` 并校验 Origin，动态探测已安装应用的 `CFBundleURLSchemes` 与编辑器，让原始目录路径始终留在本机。
- 前置脱敏。本机桥接上传前先做 `redactText` 和 `sanitizeProjectName`，替换 Bearer token、`sk-` / `ghp-` 等密钥、邮箱、家目录路径和编码目录名，项目路径只保留最后一级目录名；Worker 入站时再次脱敏，适配器跳过 `auth.json` 等鉴权文件。
- Pi Durable 持久任务。`packages/bridge/src/durable-runner.ts` 基于 `node:sqlite`（WAL + synchronous FULL）实现崩溃可恢复的任务账本，适配 `@earendil-works/pi-durable` 的所有权与终态回执契约，并读取 `~/.pi/agent/sessions` 元数据，让长跑后台任务在工位上有独立角色。
- Cloudflare Durable Object。每个房间对应一个独立的 `OfficeRoom` 实例，状态持久化在 DO storage，事件写入单实例串行，避免并发冲突；房间号隔离，公网演示与个人自用互不干扰。
- Theme Pack JSON 与 4 步 MCP 2.5D 主题工作流。视觉采用轻量三层方案：高角度建筑切面底图、像素校准的原生 HTML 墙面大屏、透明 60fps Canvas 黏土质感刘看山。MCP 暴露 7 个工具（`get_theme_schema`、`upload_theme_backdrop`、`upsert_theme_pack`、`generate_theme_from_prompt`、`switch_theme`、`report_agent_event`、`get_office_state`），支持本地 stdio 与线上 `/api/mcp`。外部 AI 按四步即可复现同等精致度：先调 `get_theme_schema` 拿到结构化 Schema 和固定构图锚点的 `dioramaPromptTemplate`；用任意生图模型出 16:9 无人物无文字的切面空房间；调 `upload_theme_backdrop` 上传至当前房间的 Durable Object 资产路由（无需重新部署）；最后调 `upsert_theme_pack` 热切配色、大屏框坐标、角色配饰与七种状态文案。
- 降级兜底。热榜依次尝试开放平台 `hot_list`、知乎公开热榜接口与本地缓存，全部不可用时显示空态提示。直答接口超时或额度用尽时自动以真实检索结果生成摘要，界面标明当前来源。

## 使用的知乎开放能力

- 知乎热榜 `developer.zhihu.com/api/v1/content/hot_list`：墙面大屏数据源，180 秒缓存，异常时回落至知乎公开热榜。
- 站内搜索 `developer.zhihu.com/api/v1/content/zhihu_search`：报错排错锦囊与热点整理的检索来源，返回标题、摘要、作者、赞同数并保留原帖链接。
- 全网搜索 `developer.zhihu.com/api/v1/content/global_search`：支持 `scope=global` 补充站外线索，与站内讨论对照。
- 知乎直答 `developer.zhihu.com/v1/chat/completions`：支持 `zhida-fast-1p5`、`zhida-agent` 和 `zhida-thinking-1p5`，分别用于快速问答、主题 JSON 生成以及报错与热点深度研判。模型生成的主题 JSON 经 `validateThemePack` 校验后生效，不合法时回落到确定性模板。
- 知乎 OAuth 与个人频道（`openapi.zhihu.com/user`、`/api/v1/user/collections`、`/api/v1/user/followees`）：支持可选知乎登录（不拦截免登体验），登录后自动分配个人专属工位并展示知乎头像与昵称，同时在墙面大屏解锁「热榜 / 收藏 / 关注」三频道切换；OAuth Token 仅托管在服务端 Durable Object，退出或失效即清理。
- Mac 版看山工作台原生适配：读取 `~/.box-agent-kanshan` 与 `~/Library/Application Support/raccoon-enterprise-zhihu` 会话日志，识别在线、运行时准备、报错等状态，在工位中优先展示并与第三方 Agent 同屏。
- 官方刘看山 IP 三视图（`docs/assets/kanshan_view_1.jpg` 至 `kanshan_view_3.jpg`）：作为 Canvas 程序化绘制的造型依据，白色梨形身体、双尖耳、黑鼻头、细黑四肢与绒球尾巴全部由代码逐帧绘制。

## 与知乎社区的契合度与使用价值

契合点在于使用场景的自然衔接。热榜、搜索、直答平时分散在手机 App 和网页标签里，看山工位把它们放进开发者每天盯着的工作画面：热榜是墙上的屏幕，搜索是报错时自动送来的参考，直答是派出去做调研的那只刘看山。每条参考都保留知乎原帖 URL、作者和赞同数，点击直接回到知乎站内阅读。

回到赛道二「AI × 陪伴与交互」：陪伴感来自会话状态到刘看山动作的实时映射，交互来自递咖啡、戳一戳、迷你桌宠和 MCP 主题工坊，社区连接来自热榜大屏和排错参考的站内回流。

在日常开发中，这套交互直接省掉两处打断：报错锦囊把“复制报错 → 切窗口查资料 → 贴回终端”缩成工位上的一次点击；热榜大屏让等 Agent 跑任务的碎片时间变成顺手逛知乎的入口。

## 赛后演进计划

短期先完善三项体验：

- 私有房间与鉴权：为个人房间补上访问令牌和写入限流，区分公开体验与个人常驻。
- 增量同步与断线重连：降低本地桥接的上行频次和体积。
- 扩展更多 Agent 适配器，沿用只读采集加前置脱敏约定。

中期推进两个方向：

- Theme Pack 分享与社区主题广场：让 MCP 生成的 2.5D 房间配置可以直接导入导出、互相复用。
- 独立常驻桌宠窗口：把 `?mode=pet` 从网页挂件延伸成轻量桌面常驻小窗。

赛后开放公测后，会重点观察两个使用信号：开发者是否愿意连续多日挂着本机桥接，以及报错锦囊和热榜链接是否会被频繁点开，再据此决定把更多精力投入到多 Agent 协同调度还是轻量桌宠形态。

## 隐私与 IP 说明

- 本机前置脱敏：会话文本在本地替换密钥、token、邮箱和家目录路径后再同步，服务端入站二次脱敏；桥接目录只读，跳过鉴权文件。
- 密钥隔离：Access Secret 通过 Cloudflare Worker Secret 加密托管，页面手动填入的个人 Secret 只存在浏览器 `localStorage`，服务端不落盘。
- 公开房间状态对访客可见，接入本机后真实会话会自动替换演示会话；不记录精确 token 的工具按日志增量估算工位活跃度。
- 代码以 MIT 协议开源。刘看山形象及相关视觉 IP 归知乎所有，仓库内三视图参考与程序化角色渲染仅用于本次知乎黑客松 S3 非商业参赛提交，不在 MIT 授权范围内；后续如需商业化，将另行申请授权或更换为原创角色。
