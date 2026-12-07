import type { SessionLifecycleState } from "./events.ts";

export type ProceduralRoomStyle =
  | "office"
  | "arctic_camp"
  | "ramen_shop"
  | "bookstore"
  | "starship"
  | "garden";

export type CharacterAccessory =
  | "lanyard"
  | "explorer_scarf"
  | "chef_headband"
  | "glasses"
  | "astronaut_visor"
  | "leaf_sprout"
  | "none";

export interface PointNorm {
  /** Normalized 0..1 horizontal coordinate inside the 16:9 stage */
  x: number;
  /** Normalized 0..1 vertical coordinate inside the 16:9 stage */
  y: number;
}

export interface RectNorm {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ThemePack {
  id: string;
  name: string;
  tagline: string;
  kind: "primary" | "lightweight" | "custom";
  proceduralStyle: ProceduralRoomStyle;
  backdropImage?: string;
  palette: {
    pageBg: string;
    surface: string;
    surfaceMuted: string;
    border: string;
    ink: string;
    inkSecondary: string;
    accent: string;
    floorPrimary: string;
    floorSecondary: string;
    wallPrimary: string;
    wallTrim: string;
    ambientGlow: string;
  };
  zones: {
    wallScreen: RectNorm;
    wallScreenTitle: string;
    desks: PointNorm[];
    breakSpot: PointNorm;
    loungeSpot: PointNorm;
    screenWatchSpot: PointNorm;
  };
  character: {
    accessory: CharacterAccessory;
    breakItemLabel: string;
    workProp: "laptop" | "grimoire" | "wok" | "terminal" | "book";
  };
  copyMap: Record<SessionLifecycleState, string>;
  pokeLines: string[];
  createdBy?: "builtin" | "mcp" | "ai-workshop";
}

export const OFFICE_ZHIHU_THEME: ThemePack = {
  id: "office-zhihu",
  name: "知乎现代办公室",
  tagline: "阳光木地板、工位看山与墙上实时知乎热榜大屏",
  kind: "primary",
  proceduralStyle: "office",
  backdropImage: "/themes/office-bg.jpg",
  palette: {
    pageBg: "#F4F0E8",
    surface: "#FFFDF9",
    surfaceMuted: "#ECE6DA",
    border: "#DDD4C4",
    ink: "#1E2430",
    inkSecondary: "#5A6270",
    accent: "#0066FF",
    floorPrimary: "#E7D5B8",
    floorSecondary: "#DFC8A4",
    wallPrimary: "#F8F4EC",
    wallTrim: "#D9CEBC",
    ambientGlow: "rgba(255, 214, 153, 0.28)",
  },
  zones: {
    wallScreen: { x: 0.368, y: 0.132, w: 0.273, h: 0.224 },
    wallScreenTitle: "知乎实时热榜",
    desks: [
      { x: 0.432, y: 0.568 },
      { x: 0.618, y: 0.568 },
      { x: 0.432, y: 0.758 },
      { x: 0.618, y: 0.758 },
      { x: 0.295, y: 0.645 },
    ],
    breakSpot: { x: 0.775, y: 0.525 },
    loungeSpot: { x: 0.225, y: 0.725 },
    screenWatchSpot: { x: 0.505, y: 0.425 },
  },
  character: {
    accessory: "lanyard",
    breakItemLabel: "递杯咖啡",
    workProp: "laptop",
  },
  copyMap: {
    idle: "在茶水间晃悠",
    working: "在工位敲键盘",
    thinking: "托腮看文档",
    tool: "跑命令检查输出",
    needs_action: "举牌等你确认",
    error: "卡在报错，已查知乎参考",
    complete: "刚交付完这轮任务",
  },
  pokeLines: [
    "耳朵抖了一下，把桌面上的便利贴理整齐了。",
    "抬头看了一眼墙上的知乎热榜，顺手记了条笔记。",
    "伸了个懒腰，把键盘往屏幕前推了半寸。",
    "端起杯子抿了一口，继续盯着终端进度。",
  ],
  createdBy: "builtin",
};

export const RPG_ARCTIC_THEME: ThemePack = {
  id: "rpg-arctic",
  name: "极地知识大陆营地",
  tagline: "轻量热切主题：每个会话是一支刘看山探险队，热榜化作悬赏榜",
  kind: "lightweight",
  proceduralStyle: "arctic_camp",
  backdropImage: "/themes/rpg-bg.jpg",
  palette: {
    pageBg: "#151E2E",
    surface: "#1E293D",
    surfaceMuted: "#28354D",
    border: "#364766",
    ink: "#F1F5F9",
    inkSecondary: "#A3B4CE",
    accent: "#F59E0B",
    floorPrimary: "#2D3B55",
    floorSecondary: "#243147",
    wallPrimary: "#1B263B",
    wallTrim: "#415576",
    ambientGlow: "rgba(245, 158, 11, 0.24)",
  },
  zones: {
    wallScreen: { x: 0.278, y: 0.198, w: 0.28, h: 0.172 },
    wallScreenTitle: "知识大陆悬赏榜",
    desks: [
      { x: 0.398, y: 0.575 },
      { x: 0.612, y: 0.568 },
      { x: 0.405, y: 0.785 },
      { x: 0.618, y: 0.785 },
      { x: 0.505, y: 0.675 },
    ],
    breakSpot: { x: 0.785, y: 0.615 },
    loungeSpot: { x: 0.225, y: 0.755 },
    screenWatchSpot: { x: 0.435, y: 0.445 },
  },
  character: {
    accessory: "explorer_scarf",
    breakItemLabel: "递碗热可可",
    workProp: "grimoire",
  },
  copyMap: {
    idle: "围着篝火休整",
    working: "在营地锻造装备",
    thinking: "展开极地星图侦查",
    tool: "吟唱工具法阵",
    needs_action: "点燃求援信号弹",
    error: "遭遇迷雾陷阱，召唤直答先知",
    complete: "插下领地旗帜，清点战利品",
  },
  pokeLines: [
    "拉紧了探险围巾，把提灯往前照了照。",
    "看了一眼悬赏榜上的新委托，往背包里塞了块干粮。",
    "敲了敲营地木桌，标记出下一处待探索区域。",
  ],
  createdBy: "builtin",
};

export const RAMEN_KYOTO_THEME: ThemePack = {
  id: "ramen-kyoto",
  name: "深夜京都拉面馆",
  tagline: "轻量热切主题：暖红纸灯笼、铜汤锅吧台与黑板知乎热榜招牌",
  kind: "lightweight",
  proceduralStyle: "ramen_shop",
  backdropImage: "/themes/ramen-bg.jpg",
  palette: {
    pageBg: "#221814",
    surface: "#2E201A",
    surfaceMuted: "#3E2B22",
    border: "#593E31",
    ink: "#FAF3E8",
    inkSecondary: "#CBB6A4",
    accent: "#E86A33",
    floorPrimary: "#4A3327",
    floorSecondary: "#3B281E",
    wallPrimary: "#2E2019",
    wallTrim: "#7D4E38",
    ambientGlow: "rgba(232, 106, 51, 0.28)",
  },
  zones: {
    wallScreen: { x: 0.3721, y: 0.1647, w: 0.2551, h: 0.2016 },
    wallScreenTitle: "今日热榜招牌",
    desks: [
      { x: 0.425, y: 0.575 },
      { x: 0.575, y: 0.575 },
      { x: 0.425, y: 0.765 },
      { x: 0.575, y: 0.765 },
      { x: 0.695, y: 0.645 },
    ],
    breakSpot: { x: 0.695, y: 0.565 },
    loungeSpot: { x: 0.185, y: 0.725 },
    screenWatchSpot: { x: 0.5, y: 0.465 },
  },
  character: {
    accessory: "chef_headband",
    breakItemLabel: "加块叉烧",
    workProp: "wok",
  },
  copyMap: {
    idle: "在吧台擦碗歇脚",
    working: "大火翻炒出餐中",
    thinking: "尝汤底调配方",
    tool: "按单切菜备料",
    needs_action: "喊老板确认口味",
    error: "灶台冒烟，去知乎翻菜谱救急",
    complete: "热腾腾端上桌",
  },
  pokeLines: [
    "扶正头上的头巾，又往铜锅里加了一勺高汤。",
    "抬头看了眼黑板上的知乎热榜，顺手记下食客新话题。",
    "把刚擦干净的拉面碗摆回吧台，继续盯着出餐单。",
  ],
  createdBy: "builtin",
};

export const STARSHIP_BRIDGE_THEME: ThemePack = {
  id: "starship-bridge",
  name: "北极号轨道舰桥",
  tagline: "轻量热切主题：复古未来陶瓷控制台、深空舷窗与全息热榜主屏",
  kind: "lightweight",
  proceduralStyle: "starship",
  backdropImage: "/themes/starship-bg.jpg",
  palette: {
    pageBg: "#0E1624",
    surface: "#152136",
    surfaceMuted: "#1E2E4A",
    border: "#2D456B",
    ink: "#EDF4FF",
    inkSecondary: "#95ADC9",
    accent: "#38BDF8",
    floorPrimary: "#1B2942",
    floorSecondary: "#142034",
    wallPrimary: "#111B2E",
    wallTrim: "#315382",
    ambientGlow: "rgba(56, 189, 248, 0.24)",
  },
  zones: {
    wallScreen: { x: 0.3669, y: 0.1383, w: 0.2647, h: 0.2279 },
    wallScreenTitle: "轨道热榜星图",
    desks: [
      { x: 0.398, y: 0.568 },
      { x: 0.602, y: 0.568 },
      { x: 0.398, y: 0.768 },
      { x: 0.602, y: 0.768 },
      { x: 0.765, y: 0.605 },
    ],
    breakSpot: { x: 0.765, y: 0.555 },
    loungeSpot: { x: 0.205, y: 0.735 },
    screenWatchSpot: { x: 0.5, y: 0.465 },
  },
  character: {
    accessory: "astronaut_visor",
    breakItemLabel: "补给能量棒",
    workProp: "terminal",
  },
  copyMap: {
    idle: "在观景窗看星云",
    working: "校准曲速引擎参数",
    thinking: "推演星图航线",
    tool: "执行外舱机械臂指令",
    needs_action: "等待舰长授权发射",
    error: "舱段告警，连线知乎地球库排障",
    complete: "顺利抵达目标轨道",
  },
  pokeLines: [
    "敲了两下面罩，舱内重力指示灯闪了一下。",
    "调出主屏里的知乎热榜信号，记录进航行日志。",
    "看了一眼窗外行星弧线，顺手扶正控制台上的水杯。",
  ],
  createdBy: "builtin",
};

export const BUILTIN_THEMES: ThemePack[] = [
  OFFICE_ZHIHU_THEME,
  RPG_ARCTIC_THEME,
  RAMEN_KYOTO_THEME,
  STARSHIP_BRIDGE_THEME,
];

const STYLE_DEFAULTS: Partial<Record<ProceduralRoomStyle, { backdropImage: string; zones: ThemePack["zones"] }>> = {
  office: { backdropImage: OFFICE_ZHIHU_THEME.backdropImage!, zones: OFFICE_ZHIHU_THEME.zones },
  arctic_camp: { backdropImage: RPG_ARCTIC_THEME.backdropImage!, zones: RPG_ARCTIC_THEME.zones },
  ramen_shop: { backdropImage: RAMEN_KYOTO_THEME.backdropImage!, zones: RAMEN_KYOTO_THEME.zones },
  starship: { backdropImage: STARSHIP_BRIDGE_THEME.backdropImage!, zones: STARSHIP_BRIDGE_THEME.zones },
};

export const DIORAMA_PROMPT_TEMPLATE = [
  "Generate a clean, charming 16:9 (1600x900) straight-on 2.5D 3/4 high-angle architectural cutaway diorama for theme: {{THEME_NAME}} ({{THEME_MOOD}}).",
  "STRICT LAYOUT CONTRACT (required so animated Liu Kanshan figurines & live Zhihu wall screen align cleanly):",
  "- Viewpoint: straight-on cozy 3/4 high-angle miniature room cutaway, soft matte tactile shading, NO characters, NO people, NO animals, NO text, NO numbers, NO watermarks.",
  "- Upper-center back wall (x: 35% to 65%, y: 12% to 36%): one flat forward-facing blank dark-slate/navy display board frame (100% empty dark surface, zero text/icons inside) for live Zhihu Hot List overlay.",
  "- Center floor (2x2 grid near x 42% & 60%, y 56% & 76%): 4 neat workstations/tables with chairs and clear open floor around each seat.",
  "- Right corner (x 75% to 92%, y 34% to 64%): L-shaped beverage/break counter matching the theme.",
  "- Bottom-left corner (x 8% to 28%, y 62% to 86%): cozy lounge/rest corner matching the theme.",
].join("\n");

export const MCP_THEME_WORKFLOW_STEPS = [
  "1. 调用 get_theme_schema 获取 ThemePack JSON Schema 与 2.5D 微缩场景生图模板（dioramaPromptTemplate）。",
  "2. 用任意生图模型（GPT Image / Gemini / Flux 等）按模板生成 16:9 无角色、无文字、正上方留空暗色屏幕框的 2.5D 房间底图，压缩至 450KB 以内 JPEG/WebP。",
  "3. 调用 upload_theme_backdrop 上传 base64 底图到当前房间，获取可访问的 backdropUrl（同时可填入检测到的暗色屏幕框 wallScreen 坐标，默认自动匹配标准 2x2 构图框）。",
  "4. 调用 upsert_theme_pack 提交包含 backdropImage、palette、character.accessory 与 copyMap 的结构化主题包 JSON，房间立刻热切换生效。",
] as const;

export const THEME_PACK_JSON_SCHEMA = {
  type: "object",
  required: ["id", "name", "tagline", "proceduralStyle", "palette", "zones", "character", "copyMap"],
  properties: {
    id: { type: "string", pattern: "^[a-z0-9-]+$", description: "Unique theme slug" },
    name: { type: "string", description: "Display title in Chinese or English" },
    tagline: { type: "string", description: "One-line factual description of the room" },
    proceduralStyle: {
      type: "string",
      enum: ["office", "arctic_camp", "ramen_shop", "bookstore", "starship", "garden"],
    },
    backdropImage: { type: "string", description: "Optional image URL for custom background" },
    palette: {
      type: "object",
      required: ["pageBg", "surface", "surfaceMuted", "border", "ink", "inkSecondary", "accent"],
    },
    zones: {
      type: "object",
      required: ["wallScreen", "wallScreenTitle", "desks", "breakSpot", "loungeSpot", "screenWatchSpot"],
    },
    character: {
      type: "object",
      required: ["accessory", "breakItemLabel", "workProp"],
    },
    copyMap: {
      type: "object",
      required: ["idle", "working", "thinking", "tool", "needs_action", "error", "complete"],
    },
    pokeLines: { type: "array", items: { type: "string" } },
  },
} as const;

export function validateThemePack(raw: unknown): { ok: true; theme: ThemePack } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object") {
    return { ok: false, error: "主题包必须是 JSON 对象。" };
  }
  const obj = raw as Record<string, unknown>;
  const id = (typeof obj.id === "string" ? obj.id : "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const name = (typeof obj.name === "string" ? obj.name : "").trim();
  if (!id || !name) {
    return { ok: false, error: "主题包缺少有效的 id 或 name。" };
  }

  const validStyles: ProceduralRoomStyle[] = [
    "office",
    "arctic_camp",
    "ramen_shop",
    "bookstore",
    "starship",
    "garden",
  ];
  const proceduralStyle = validStyles.includes(obj.proceduralStyle as ProceduralRoomStyle)
    ? (obj.proceduralStyle as ProceduralRoomStyle)
    : "office";

  const base = OFFICE_ZHIHU_THEME;
  const p = (obj.palette && typeof obj.palette === "object" ? obj.palette : {}) as Record<string, unknown>;
  const z = (obj.zones && typeof obj.zones === "object" ? obj.zones : {}) as Record<string, unknown>;
  const c = (obj.character && typeof obj.character === "object" ? obj.character : {}) as Record<string, unknown>;
  const m = (obj.copyMap && typeof obj.copyMap === "object" ? obj.copyMap : {}) as Record<string, unknown>;

  const safeStr = (v: unknown, fallback: string, maxLen?: number): string => {
    const clean = typeof v === "string" ? v.trim() : "";
    const out = clean || fallback;
    return maxLen !== undefined ? out.slice(0, maxLen) : out;
  };

  // Never slice CSS color strings mid-token (which breaks CanvasGradient.addColorStop); reject invalid/overlong values by falling back cleanly (R2-3)
  const safeColor = (v: unknown, fallback: string): string => {
    if (typeof v !== "string") return fallback;
    const clean = v.trim();
    if (!clean || clean.length > 120 || /[;{}\r\n]|url\s*\(/i.test(clean)) return fallback;
    return clean;
  };

  const toFiniteNum = (v: unknown): number =>
    typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;

  const clamp01 = (v: unknown, fallback: number) => {
    const n = toFiniteNum(v);
    return Number.isFinite(n) ? Math.min(0.95, Math.max(0.05, n)) : fallback;
  };

  const styleDefault = STYLE_DEFAULTS[proceduralStyle];
  const baseZones = styleDefault?.zones ?? base.zones;
  const desksRaw = Array.isArray(z.desks) && z.desks.length >= 3 ? z.desks : baseZones.desks;
  const desks: PointNorm[] = desksRaw.slice(0, 6).map((pt, idx) => {
    const item = (pt && typeof pt === "object" ? pt : {}) as Record<string, unknown>;
    const fb = baseZones.desks[idx % baseZones.desks.length];
    return { x: clamp01(item.x, fb.x), y: clamp01(item.y, fb.y) };
  });

  const wsRaw = (z.wallScreen && typeof z.wallScreen === "object" ? z.wallScreen : {}) as Record<string, unknown>;
  const wsW = toFiniteNum(wsRaw.w);
  const wsH = toFiniteNum(wsRaw.h);
  const wallScreen: RectNorm = {
    x: clamp01(wsRaw.x, baseZones.wallScreen.x),
    y: clamp01(wsRaw.y, baseZones.wallScreen.y),
    w: Math.min(0.6, Math.max(0.24, Number.isFinite(wsW) && wsW > 0 ? wsW : baseZones.wallScreen.w)),
    h: Math.min(0.35, Math.max(0.16, Number.isFinite(wsH) && wsH > 0 ? wsH : baseZones.wallScreen.h)),
  };

  const pt = (val: unknown, fb: PointNorm): PointNorm => {
    const o = (val && typeof val === "object" ? val : {}) as Record<string, unknown>;
    return { x: clamp01(o.x, fb.x), y: clamp01(o.y, fb.y) };
  };

  const validAcc: CharacterAccessory[] = [
    "lanyard",
    "explorer_scarf",
    "chef_headband",
    "glasses",
    "astronaut_visor",
    "leaf_sprout",
    "none",
  ];
  const accessory = validAcc.includes(c.accessory as CharacterAccessory)
    ? (c.accessory as CharacterAccessory)
    : "lanyard";

  const validProps = ["laptop", "grimoire", "wok", "terminal", "book"] as const;
  const workProp = validProps.includes(c.workProp as (typeof validProps)[number])
    ? (c.workProp as (typeof validProps)[number])
    : "laptop";

  const validPokeLines = Array.isArray(obj.pokeLines)
    ? obj.pokeLines
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .map((x) => x.trim().slice(0, 60))
        .slice(0, 6)
    : [];

  const surface = safeColor(p.surface, base.palette.surface);
  const surfaceMuted = safeColor(p.surfaceMuted, base.palette.surfaceMuted);
  const border = safeColor(p.border, base.palette.border);

  const theme: ThemePack = {
    id,
    name: name.slice(0, 32),
    tagline: safeStr(obj.tagline, `${name}陪伴主题`, 80),
    kind: "custom",
    proceduralStyle,
    backdropImage:
      typeof obj.backdropImage === "string" &&
      (obj.backdropImage.startsWith("/") || obj.backdropImage.startsWith("https://"))
        ? obj.backdropImage
        : styleDefault?.backdropImage,
    palette: {
      pageBg: safeColor(p.pageBg, base.palette.pageBg),
      surface,
      surfaceMuted,
      border,
      ink: safeColor(p.ink, base.palette.ink),
      inkSecondary: safeColor(p.inkSecondary, base.palette.inkSecondary),
      accent: safeColor(p.accent, base.palette.accent),
      floorPrimary: safeColor(p.floorPrimary, safeColor(p.surfaceMuted, base.palette.floorPrimary)),
      floorSecondary: safeColor(p.floorSecondary, safeColor(p.border, base.palette.floorSecondary)),
      wallPrimary: safeColor(p.wallPrimary, safeColor(p.surface, base.palette.wallPrimary)),
      wallTrim: safeColor(p.wallTrim, safeColor(p.border, base.palette.wallTrim)),
      ambientGlow: safeColor(p.ambientGlow, base.palette.ambientGlow),
    },
    zones: {
      wallScreen,
      wallScreenTitle: safeStr(z.wallScreenTitle, baseZones.wallScreenTitle, 24),
      desks,
      breakSpot: pt(z.breakSpot, baseZones.breakSpot),
      loungeSpot: pt(z.loungeSpot, baseZones.loungeSpot),
      screenWatchSpot: pt(z.screenWatchSpot, baseZones.screenWatchSpot),
    },
    character: {
      accessory,
      breakItemLabel: safeStr(c.breakItemLabel, "递杯热饮", 12),
      workProp,
    },
    copyMap: {
      idle: safeStr(m.idle, base.copyMap.idle, 80),
      working: safeStr(m.working, base.copyMap.working, 80),
      thinking: safeStr(m.thinking, base.copyMap.thinking, 80),
      tool: safeStr(m.tool, base.copyMap.tool, 80),
      needs_action: safeStr(m.needs_action, base.copyMap.needs_action, 80),
      error: safeStr(m.error, base.copyMap.error, 80),
      complete: safeStr(m.complete, base.copyMap.complete, 80),
    },
    pokeLines: validPokeLines.length > 0 ? validPokeLines : base.pokeLines,
    createdBy:
      obj.createdBy === "mcp" || obj.createdBy === "ai-workshop" ? obj.createdBy : "mcp",
  };

  return { ok: true, theme };
}

export function synthesizeThemeFromPrompt(prompt: string, createdBy: "mcp" | "ai-workshop" = "ai-workshop"): ThemePack {
  const lower = prompt.toLowerCase();
  if (/拉面|面馆|居酒屋|食堂|厨房|咖啡馆|茶馆|ramen|cafe/.test(lower)) {
    return {
      ...RAMEN_KYOTO_THEME,
      id: `ramen-${Date.now().toString(36).slice(-4)}`,
      name: prompt.trim().slice(0, 14) || RAMEN_KYOTO_THEME.name,
      kind: "custom",
      createdBy,
    };
  }

  if (/太空|星舰|飞船|宇宙|赛博|空间站|轨道|舰桥|space|starship|orbital|cyber/.test(lower)) {
    return {
      ...STARSHIP_BRIDGE_THEME,
      id: `starship-${Date.now().toString(36).slice(-4)}`,
      name: prompt.trim().slice(0, 14) || STARSHIP_BRIDGE_THEME.name,
      kind: "custom",
      createdBy,
    };
  }

  if (/花园|花房|温室|植物|森林|露营|海岛|garden|greenhouse|forest/.test(lower)) {
    return {
      id: `garden-${Date.now().toString(36).slice(-4)}`,
      name: prompt.trim().slice(0, 14) || "玻璃花房工作室",
      tagline: "阳光绿植玻璃房、木质花架与知乎热榜生态窗",
      kind: "custom",
      proceduralStyle: "garden",
      palette: {
        pageBg: "#EDF3EB",
        surface: "#FBFDF9",
        surfaceMuted: "#E0EBDD",
        border: "#C4D6BF",
        ink: "#1E2E22",
        inkSecondary: "#526957",
        accent: "#2E8B57",
        floorPrimary: "#DCE5D4",
        floorSecondary: "#CBD9C1",
        wallPrimary: "#F5FAF2",
        wallTrim: "#B5CBAF",
        ambientGlow: "rgba(134, 239, 172, 0.24)",
      },
      zones: {
        ...OFFICE_ZHIHU_THEME.zones,
        wallScreenTitle: "花房知乎热榜窗",
      },
      character: {
        accessory: "leaf_sprout",
        breakItemLabel: "递杯花果茶",
        workProp: "book",
      },
      copyMap: {
        idle: "给窗台多肉浇水",
        working: "在木桌上整理标本",
        thinking: "对着日照图做记录",
        tool: "修剪枝叶并校准湿度",
        needs_action: "举起花铲等你点头",
        error: "叶片发蔫，去知乎查养护方案",
        complete: "新芽冒头，收好记录本",
      },
      pokeLines: [
        "头顶的小嫩叶晃了两下，转身闻了闻迷迭香。",
        "瞄了眼花房窗上的知乎热榜，夹了一枚书签。",
      ],
      createdBy,
    };
  }

  // Default: Cozy Late-Night Bookstore
  return {
    id: `bookstore-${Date.now().toString(36).slice(-4)}`,
    name: prompt.trim().slice(0, 14) || "深夜知乎书房",
    tagline: "胡桃木书架、暖黄台灯与壁挂知乎热榜阅读板",
    kind: "custom",
    proceduralStyle: "bookstore",
    palette: {
      pageBg: "#F3EDE2",
      surface: "#FCF8F1",
      surfaceMuted: "#E9DFCF",
      border: "#D5C6AE",
      ink: "#2A221B",
      inkSecondary: "#6B5B4B",
      accent: "#B45309",
      floorPrimary: "#D7C2A3",
      floorSecondary: "#C8AF8B",
      wallPrimary: "#F5EFE4",
      wallTrim: "#C9B79C",
      ambientGlow: "rgba(217, 119, 6, 0.22)",
    },
    zones: {
      ...OFFICE_ZHIHU_THEME.zones,
      wallScreenTitle: "书房热榜导读板",
    },
    character: {
      accessory: "glasses",
      breakItemLabel: "续杯红茶",
      workProp: "book",
    },
    copyMap: {
      idle: "在书架前翻目录",
      working: "在台灯下批注手稿",
      thinking: "扶眼镜对照索引",
      tool: "检索文献与卡片盒",
      needs_action: "合上书等你做决定",
      error: "遇到疑难出处，已去知乎核对",
      complete: "整理完章节放回书架",
    },
    pokeLines: [
      "推了推圆框眼镜，翻到夹着书签的那一页。",
      "把热榜上的讨论抄进卡片盒，留给待会复盘。",
    ],
    createdBy,
  };
}
