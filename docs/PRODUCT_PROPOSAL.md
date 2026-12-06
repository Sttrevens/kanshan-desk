# 看山工位产品说明计划书

知乎黑客松 S3 参赛作品 · Track 2 社区 × 数字伙伴：AI × 陪伴与交互

| 项目 | 信息 |
| --- | --- |
| 作品名称 | 看山工位（KanShan Desk） |
| 公网 Demo | <https://agentpet.4dgames.space> |
| 迷你桌宠模式 | <https://agentpet.4dgames.space/?mode=pet> |
| 开源仓库 | <https://github.com/Sttrevens/kanshan-desk> |
| 作者 | Tianjiao Wu（Sttrevens） |
| 代码协议 | MIT（刘看山 IP 归知乎，见文末合规说明） |

## 核心创作思路与真实痛点

这个作品来自作者自己的日常工作流。我在 Mac 上同时跑多个 AI Agent：知乎看山工作台、Claude Code、Codex、Antigravity，还有 Pi Durable 的后台持久任务。它们各自占据一个终端或日志文件，跑起来之后是黑盒。想知道谁在干活、谁卡在报错、谁在等我确认，只能挨个切窗口看。任务一多，这种轮询式查看会反复打断手头的事。

另一处麻烦是报错处理。Agent 卡住时，我的习惯动作是复制报错去知乎或搜索引擎查，再回来贴给它。这个来回本身不复杂，但每次都要离开当前上下文，而且查到的讨论质量参差，需要自己筛。

长任务还缺存在感。一个后台调研跑二十分钟，期间没有任何反馈，token 花了多少也不知道，完成与否要主动去问。

产品身位上，看山工位对标 T3 Code 这类跨 Agent 统一交互壳，不做“再造一个新 Agent”的重投入：底层执行仍然交给用户本机已有的看山工作台、Claude Code、Codex、Antigravity 或 Pi Durable，看山工位只做它们之上的可视化陪伴层、状态观测面与知乎知识副驾驶。同时为了评委打开网页即可零安装体验，公网 Demo 内置了知乎直答派活入口与演示会话。

看山工位的做法是把这些黑盒会话搬进一间可见的 2.5D 微缩办公室：每个会话对应一只刘看山，状态直接映射成动作，敲键盘、托腮看文档、举牌等确认、卡在报错。墙上的大屏滚动知乎实时热榜，休息间隙抬头就能看。会话报错时，系统拿着错误上下文去查知乎搜索和直答，把排错锦囊连同原帖链接直接挂到对应工位上，省去手动检索的来回。等待和陪伴的部分交给互动：递咖啡、戳一戳、办公手账、迷你桌宠，以及内置的四套 2.5D 切面主题（主打现代办公室 + 极地营地、深夜京都拉面馆、北极号轨道舰桥三套热切主题）。

选刘看山做主角，因为它本来就是知乎社区里陪伴感最强的形象，而知乎的检索和直答能力恰好能补上报错排查这一环。两者组合后，社区内容消费和开发工作流在同一个画面里发生。

以上问题来自作者本人的使用记录，作品目前没有外部用户规模数据，本文不引用任何未经验证的用户量或转化数字。

## 目标用户

- 并行使用多个 AI 编程 Agent 的开发者。他们是本地桥接的主要使用者，作者本人就在用。
- 知乎技术内容的读者。热榜上墙加直答研判，把刷热榜变成工作场景里的一个动作，报错锦囊的每条参考都带回知乎原帖。
- 喜欢刘看山形象的爱好者和轻度用户。公网 Demo 零安装可看，迷你桌宠模式适合挂在浏览器角落当陪伴挂件。

## 核心体验与使用步骤

作品有三个入口：公网 Demo、本地桥接、迷你桌宠。

1. 打开 <https://agentpet.4dgames.space>，进入默认房间 public-demo。房间预置了明确标记为演示数据（isDemo）的会话，方便评委和访客直接看到完整画面，可随时一键重置。
2. 点墙上热榜的任一话题，派一只刘看山去研究，或直接输入问题。公网 Demo 服务端已加密配置知乎开放平台凭证，评委打开即可直接体验真实知乎热榜、站内搜索与知乎直答；自部署或切换个人额度时，也可在页面填入 Access Secret（只存浏览器本地）；未配置密钥时降级为实时热榜匹配加站内检索入口，界面如实标注来源。
3. 在本机克隆仓库并运行 `npm install && npm run bridge`。桥接每 3 秒采集一次看山工作台、Claude Code、Codex、Antigravity、Pi Durable 的本地会话，脱敏后同步进房间，真实会话替换演示会话，每个会话分到一只刘看山。
4. 与工位互动：递咖啡触发 45 秒专注状态，戳一戳有随机小动作，报错会话收到知乎排错锦囊，交付和排错事件写进办公手账。
5. 切到 `?mode=pet` 进入迷你桌宠模式；或者运行 `npm run mcp` 把你自己的 Agent 接进来，让它上报进度、用一句话给整间办公室换主题。

本地开发验证路径：`npm run worker:dev` 起后端，`npm run dev` 起前端（5178 端口，API 代理到本地 Worker），`npm test` 跑共享逻辑、桥接与 MCP 的单元测试。

## 整体技术架构

```
本机（只读采集，上传前脱敏）
  bridge 适配器: kstation / claude-code / codex / antigravity / pi-durable
  Pi Durable 任务账本: node:sqlite WAL，崩溃可恢复
      |
      | HTTP，默认每 3 秒同步
      v
Cloudflare Worker
OfficeRoom Durable Object: 每房间一实例，事件归约 + 状态持久化
知乎客户端: hot_list / zhihu_search / global_search / zhida
/api/mcp: JSON-RPC，MCP 工具直连
      ^
      | JSON-RPC
本机 MCP stdio Server（6 个工具）
前端 React 19 + Canvas，作为 Worker 静态资产分发
```

几个设计要点：

- 单向事件账本。所有会话变化都表达为 AgentEvent（task_started、thinking、tool_started、error、task_completed 等 13 种），由纯函数 reduceEventIntoSessions 归约成会话状态；办公手账 JournalEntry 只追加不改写，上限 40 条。前端只读状态快照，不直接改数据。归约逻辑在 packages/shared 里与前端、Worker 共用，并有单元测试覆盖。
- 前置脱敏。桥接上传前在本机执行 redactText 与 sanitizeProjectName：Bearer token、sk- / ghp- 等密钥、邮箱、家目录路径全部替换，项目路径只留最后一级目录名。Worker 入站时再脱敏一次，双重兜底。工作台适配器跳过 auth.json 等鉴权文件。
- Pi Durable 持久任务。packages/bridge/src/durable-runner.ts 用 node:sqlite（WAL + synchronous FULL）实现崩溃可恢复的任务账本，参照 @earendil-works/pi-durable 的所有权与终态回执契约；适配器同时读取 ~/.pi/agent/sessions 的会话元数据，后台任务在工位上有自己的刘看山。
- Cloudflare Durable Object。每个房间一个 OfficeRoom 实例，状态存 DO storage，事件写入在单实例内串行执行，避免并发写冲突。房间 ID 隔离，公网 Demo 与本地开发互不干扰。
- Theme Pack JSON + MCP 四步 2.5D 主题生成工作流。画面采用轻量的三层 2.5D 方案：高角度建筑切面底图 + 像素级校准的原生 HTML 墙面大屏 + 透明 60fps Canvas 黏土质感刘看山。MCP 暴露 7 个工具（`get_theme_schema`、`upload_theme_backdrop`、`upsert_theme_pack`、`generate_theme_from_prompt`、`switch_theme`、`report_agent_event`、`get_office_state`），支持 stdio 和 `/api/mcp` 两种接法。外部 AI 只需按四步即可复现同等精致度：先调 `get_theme_schema` 拿到结构化 Schema 和锁死构图锚点的 `dioramaPromptTemplate`；用任意生图模型出 16:9 无人物无文字的切面空房间；调 `upload_theme_backdrop` 把底图存进当前房间的 Durable Object 资产路由（无需重新部署）；最后调 `upsert_theme_pack` 热切换配色、大屏框坐标、角色配饰和七种状态文案。`validateThemePack` 会对坐标和图片链接做边界校验。
- 诚实降级。热榜依次尝试开放平台 hot_list、知乎公开实时热榜接口、本地缓存，全部失败时显示空态提示而不是编造榜单。直答失败时可选走配置的外部 LLM，再不行就用真实检索结果做摘要。每条数据带 source 字段（zhihu_open_api / zhihu_hot_live / fallback），界面标注降级原因。

## 使用的知乎开放能力及其作用

- 热榜 `developer.zhihu.com/api/v1/content/hot_list`：办公室墙面大屏的数据源，180 秒缓存；无密钥或接口异常时降级到知乎公开实时热榜。
- 站内搜索 `developer.zhihu.com/api/v1/content/zhihu_search`：报错排错锦囊与看山研究的参考检索，返回标题、摘要、作者、赞同数并保留原帖链接。
- 全网搜索 `developer.zhihu.com/api/v1/content/global_search`：`scope=global` 时补充站外线索，与站内结果对照。
- 直答接口 `developer.zhihu.com/v1/chat/completions`，模型支持 zhida-fast-1p5、zhida-agent 和 zhida-thinking-1p5。fast 用于快速问答与主题包 JSON 生成，agent 用于报错和热点问题的深度研判。
- 原生适配 Mac 版看山工作台：本地适配器读取 `~/.box-agent-kanshan` 与 `~/Library/Application Support/raccoon-enterprise-zhihu` 的会话日志，识别工作台在线、运行时准备、报错等状态，工作台会话在房间里优先展示，与第三方 Agent 同屏。
- 官方刘看山 IP 三视图 `docs/assets/kanshan_view_1.jpg` 至 `kanshan_view_3.jpg`：作为 Canvas 程序化绘制的造型规范，白色梨形身体、双尖耳、黑鼻头、细黑四肢、绒球尾巴，角色由代码逐帧绘制而非贴图。

直答生成的主题 JSON 会先过 validateThemePack 校验再应用，模型输出不合法时回退到确定性的关键词模板，保证换主题这个动作永远有结果。

## 与知乎社区生态的契合度与实际价值

契合点在于消费场景。热榜、搜索、直答这些能力平时散落在手机 App 和网页里，这个作品把它们放进开发者每天盯着的工作画面：热榜是墙上的屏，搜索是报错时自动送来的参考，直答是派出去做研究的那只刘看山。每条参考都保留知乎原帖 URL、作者和赞同数，点击直接回流到知乎站内，作品本身不做内容缓存展示之外的二次分发。

对参赛主题的回答是具体的：陪伴感来自会话状态到角色动作的实时映射，交互来自递咖啡、戳一戳、桌宠模式和 MCP 主题工坊，社区连接来自热榜与检索参考的回流链接。作为知乎官方 IP，刘看山让这三件事在视觉上成立。

实际价值目前只能给出机制层面的判断和作者自用的证据：报错锦囊省去了复制报错、切窗口检索、再切回来的动作；热榜上墙让休息间隙的信息消费有了固定入口。作品尚未经过规模化用户验证，这里不写增长率或留存数字，验证计划见下一节。

## 未来落地规划

赛后短期先补三件事：

- 给房间加鉴权与私有模式。当前 public-demo 是公开可写的演示房间，正式使用前需要房间令牌和写入限流。
- 桥接断线重连与增量同步，减少全量快照上传。
- 补充更多 Agent 适配器，接入方式沿用现有只读采集加前置脱敏的约定。

中期方向有两个：

- 主题包的导入导出与社区分享，让 MCP 生成的主题可以存成可复用的 JSON 文件。
- 迷你桌宠从网页模式走向独立常驻窗口。

验证假设与停止条件：这个作品赌的是开发者愿意让一只刘看山长期常驻在自己的工作流里。赛后开放试用时，观察两个信号：桥接进程是否被连续多日保持运行，以及排错锦囊和热榜点击是否真实发生。若试用者在两周内普遍关掉桥接、只留演示页面看热闹，说明陪伴假设不成立，就把方向收缩为纯桌宠挂件，砍掉桥接的维护投入。所有指标以实际日志为准，本文不预设任何数字。

## 隐私与 IP 合规说明

隐私方面的约定：

- 会话数据在本机脱敏后才上传，密钥、token、邮箱、家目录路径不出本机；服务端入站再脱敏一次。
- 桥接对各 Agent 目录只读，不写不改，不读取鉴权文件。
- Access Secret 两种存放方式：部署侧 wrangler secret（服务端环境变量），或页面填入后仅存浏览器 localStorage 并随请求头发送，服务端不落盘。
- 公开房间的状态对所有访客可见，界面提示不要上传敏感项目信息；演示会话带 isDemo 标记，与真实数据明确区分。
- 部分适配器在日志缺少 usage 字段时按行数估算 token 消耗，界面数值是活跃度参考，不是精确计费数据。

IP 与内容合规的边界：

- 刘看山形象及相关视觉 IP 归知乎所有。仓库内的官方三视图参考与派生的程序化角色渲染，仅用于本次知乎黑客松 S3 非商业参赛提交。
- 代码以 MIT 协议开源，MIT 授权不覆盖上述知乎 IP 资产；任何超出本次参赛范围的使用需另行获得知乎授权。若未来走向商业产品，需先取得 IP 许可或替换为原创角色。
- 热榜与检索结果展示标题、摘要和原帖链接，来源字段如实标注，降级与缓存状态对用户可见。
