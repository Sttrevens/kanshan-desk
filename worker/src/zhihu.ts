import {
  synthesizeThemeFromPrompt,
  validateThemePack,
  type ThemePack,
  type ZhihuHotItem,
  type ZhihuReferenceItem,
  type ZhihuRescueNote,
} from "../../packages/shared/src/index.ts";

export interface ZhihuEnv {
  ZHIHU_ACCESS_SECRET?: string;
  LLM_API_KEY?: string;
  LLM_BASE_URL?: string;
  LLM_MODEL?: string;
}

interface HotCache {
  fetchedAt: number;
  items: ZhihuHotItem[];
  source: "zhihu_open_api" | "zhihu_hot_live" | "fallback";
  degraded: boolean;
  notice?: string;
}

let hotCache: HotCache | null = null;
const HOT_CACHE_TTL_MS = 180_000;

function zhihuHeaders(secret: string): Record<string, string> {
  return {
    Authorization: `Bearer ${secret.trim()}`,
    "X-Request-Timestamp": String(Math.floor(Date.now() / 1000)),
    "Content-Type": "application/json",
  };
}

function resolveSecret(env: ZhihuEnv, override?: string | null): string {
  return (override?.trim() || env.ZHIHU_ACCESS_SECRET?.trim() || "").trim();
}

function createUpstreamSignal(
  timeoutMs: number,
  outerSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(outerSignal?.reason);
  if (outerSignal) {
    if (outerSignal.aborted) {
      controller.abort(outerSignal.reason);
    } else {
      outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    controller.abort(new Error("Upstream fetch timeout"));
  }, timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      outerSignal?.removeEventListener("abort", onOuterAbort);
    },
  };
}

export async function fetchZhihuHotList(
  env: ZhihuEnv,
  overrideSecret?: string | null,
  limit = 18,
  forceRefresh = false,
  signal?: AbortSignal,
): Promise<{
  items: ZhihuHotItem[];
  source: "zhihu_open_api" | "zhihu_hot_live" | "fallback";
  degraded: boolean;
  notice?: string;
  hasAccessSecret: boolean;
}> {
  const secret = resolveSecret(env, overrideSecret);
  const hasAccessSecret = Boolean(secret);

  if (!forceRefresh && hotCache && Date.now() - hotCache.fetchedAt < HOT_CACHE_TTL_MS) {
    if (!hasAccessSecret || hotCache.source === "zhihu_open_api") {
      return { ...hotCache, hasAccessSecret };
    }
  }

  // 1. Official Zhihu Open Platform hot_list API when Access Secret is configured
  if (secret && !signal?.aborted) {
    const upstream = createUpstreamSignal(5000, signal);
    try {
      const resp = await fetch(
        `https://developer.zhihu.com/api/v1/content/hot_list?Limit=${Math.min(30, Math.max(5, limit))}`,
        { headers: zhihuHeaders(secret), signal: upstream.signal },
      );
      if (resp.ok) {
        const json = (await resp.json()) as {
          Code?: number;
          Message?: string;
          Data?: {
            Items?: Array<{
              Title?: string;
              Url?: string;
              ThumbnailUrl?: string;
              Summary?: string;
            }>;
          };
        };
        if (json.Code === 0 && Array.isArray(json.Data?.Items) && json.Data.Items.length > 0) {
          const items: ZhihuHotItem[] = json.Data.Items.slice(0, limit).map((it, idx) => ({
            id: `open-hot-${idx + 1}`,
            rank: idx + 1,
            title: String(it.Title || "知乎热榜话题"),
            url: String(it.Url || "https://www.zhihu.com/hot"),
            summary: String(it.Summary || ""),
            heatText: `热榜第 ${idx + 1}`,
            thumbnailUrl: it.ThumbnailUrl || undefined,
            source: "zhihu_open_api",
          }));
          hotCache = {
            fetchedAt: Date.now(),
            items,
            source: "zhihu_open_api",
            degraded: false,
          };
          return { ...hotCache, hasAccessSecret };
        }
      }
    } catch {
      // Fall through to live public Zhihu hot feed
    } finally {
      upstream.cleanup();
    }
  }

  // 2. Public live Zhihu hot-list feed (real-time Zhihu data without secret)
  if (!signal?.aborted) {
    const upstream = createUpstreamSignal(5000, signal);
    try {
      const resp = await fetch(
        `https://api.zhihu.com/topstory/hot-list?limit=${Math.min(30, Math.max(8, limit))}`,
        {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
            Accept: "application/json",
          },
          signal: upstream.signal,
        },
      );
    if (resp.ok) {
      const json = (await resp.json()) as {
        data?: Array<{
          id?: string;
          detail_text?: string;
          children?: Array<{ thumbnail?: string }>;
          target?: {
            id?: string | number;
            title?: string;
            type?: string;
            excerpt?: string;
            answer_count?: number;
          };
        }>;
      };
      if (Array.isArray(json.data) && json.data.length > 0) {
        const items: ZhihuHotItem[] = json.data.slice(0, limit).map((row, idx) => {
          const t = row.target ?? {};
          const isArticle = t.type === "article";
          const url = t.id
            ? isArticle
              ? `https://zhuanlan.zhihu.com/p/${t.id}`
              : `https://www.zhihu.com/question/${t.id}`
            : "https://www.zhihu.com/hot";
          return {
            id: String(t.id ?? row.id ?? `live-hot-${idx + 1}`),
            rank: idx + 1,
            title: String(t.title || "知乎热榜话题"),
            url,
            summary: String(t.excerpt || "").slice(0, 180),
            heatText: String(row.detail_text || `热榜第 ${idx + 1}`),
            answerCount: typeof t.answer_count === "number" ? t.answer_count : undefined,
            thumbnailUrl: row.children?.[0]?.thumbnail || undefined,
            source: "zhihu_hot_live",
          };
        });
        hotCache = {
          fetchedAt: Date.now(),
          items,
          source: "zhihu_hot_live",
          degraded: false,
          notice: secret
            ? "开放平台热榜接口暂不可用，已自动切至实时知乎热榜数据源。"
            : undefined,
        };
        return { ...hotCache, hasAccessSecret };
      }
    }
    } catch {
      // Fall through to honest degraded snapshot
    } finally {
      upstream.cleanup();
    }
  }

  if (hotCache) {
    return {
      ...hotCache,
      degraded: true,
      notice: "知乎热榜上游暂时超时，当前显示最近一次缓存。",
      hasAccessSecret,
    };
  }

  return {
    items: [],
    source: "fallback",
    degraded: true,
    notice: "暂时无法拉取知乎热榜，请稍后刷新或配置知乎开放平台 Access Secret。",
    hasAccessSecret,
  };
}

export async function searchZhihuContent(
  query: string,
  env: ZhihuEnv,
  overrideSecret?: string | null,
  scope: "zhihu" | "global" = "zhihu",
  count = 6,
): Promise<{
  items: ZhihuReferenceItem[];
  source: "zhihu_open_api" | "zhihu_hot_live" | "fallback";
  degraded: boolean;
  notice?: string;
}> {
  const cleanQuery = query.trim().slice(0, 120);
  if (!cleanQuery) {
    return { items: [], source: "fallback", degraded: false };
  }

  const secret = resolveSecret(env, overrideSecret);
  if (secret) {
    const endpoint =
      scope === "global"
        ? "https://developer.zhihu.com/api/v1/content/global_search"
        : "https://developer.zhihu.com/api/v1/content/zhihu_search";
    try {
      const url = new URL(endpoint);
      url.searchParams.set("Query", cleanQuery);
      url.searchParams.set("Count", String(Math.min(10, Math.max(1, count))));
      const resp = await fetch(url.toString(), { headers: zhihuHeaders(secret) });
      if (resp.ok) {
        const json = (await resp.json()) as {
          Code?: number;
          Message?: string;
          Data?: {
            Items?: Array<{
              Title?: string;
              Url?: string;
              ContentText?: string;
              AuthorName?: string;
              VoteUpCount?: number;
              CommentCount?: number;
            }>;
          };
        };
        if (json.Code === 0 && Array.isArray(json.Data?.Items)) {
          const items: ZhihuReferenceItem[] = json.Data.Items.map((it) => ({
            title: String(it.Title || cleanQuery),
            url: String(it.Url || `https://www.zhihu.com/search?type=content&q=${encodeURIComponent(cleanQuery)}`),
            excerpt: String(it.ContentText || "")
              .replace(/<\/?em>/gi, "")
              .slice(0, 220),
            author: it.AuthorName || undefined,
            voteUpCount: it.VoteUpCount,
            commentCount: it.CommentCount,
            source: "zhihu_open_api",
          }));
          return { items, source: "zhihu_open_api", degraded: false };
        }
        return {
          items: [],
          source: "fallback",
          degraded: true,
          notice: `知乎搜索返回错误码 ${json.Code ?? "未知"}：${json.Message ?? "请检查 Access Secret 或当日额度"}。`,
        };
      }
    } catch {
      return {
        items: [],
        source: "fallback",
        degraded: true,
        notice: "知乎开放搜索请求超时，已保留站内检索直达链接。",
      };
    }
  }

  // Transparent fallback when Access Secret is not set yet: match live hot list + direct search entry
  const hot = await fetchZhihuHotList(env, undefined, 20);
  const tokens = cleanQuery
    .toLowerCase()
    .split(/[\s,，、。？！?:：/]+/)
    .filter((w) => w.length >= 2);
  const matched = hot.items
    .filter((item) => {
      const hay = `${item.title} ${item.summary}`.toLowerCase();
      return tokens.some((tk) => hay.includes(tk));
    })
    .slice(0, 3)
    .map<ZhihuReferenceItem>((item) => ({
      title: item.title,
      url: item.url,
      excerpt: item.summary || `实时热榜第 ${item.rank} 位（${item.heatText}）`,
      source: item.source,
    }));

  matched.push({
    title: `在知乎站内搜索「${cleanQuery}」`,
    url: `https://www.zhihu.com/search?type=content&q=${encodeURIComponent(cleanQuery)}`,
    excerpt: "当前尚未填入知乎开放平台 Access Secret，点击可直接跳转知乎查看完整讨论。",
    source: "fallback",
  });

  return {
    items: matched,
    source: matched.length > 1 ? "zhihu_hot_live" : "fallback",
    degraded: true,
    notice: "未配置 Access Secret，已使用实时热榜匹配并附知乎站内检索入口。",
  };
}

export async function askKanshanWithZhihu(params: {
  query: string;
  context?: string;
  model?: "zhida-fast-1p5" | "zhida-thinking-1p5" | "zhida-agent";
  env: ZhihuEnv;
  overrideSecret?: string | null;
}): Promise<ZhihuRescueNote> {
  const { query, context, env, overrideSecret } = params;
  const model = params.model ?? "zhida-fast-1p5";
  const secret = resolveSecret(env, overrideSecret);
  const searchResult = await searchZhihuContent(query, env, overrideSecret, "zhihu", 4);

  // 1. Official Zhihu Zhida API when Access Secret is configured
  if (secret) {
    try {
      const userContent = context
        ? `背景：${context}\n\n请围绕以下问题给出简洁、可操作的中文结论与排查要点：${query}`
        : query;
      const resp = await fetch("https://developer.zhihu.com/v1/chat/completions", {
        method: "POST",
        headers: zhihuHeaders(secret),
        body: JSON.stringify({
          model,
          stream: false,
          messages: [
            {
              role: "user",
              content: userContent,
            },
          ],
        }),
      });
      if (resp.ok) {
        const json = (await resp.json()) as {
          choices?: Array<{
            message?: { content?: string; reasoning_content?: string };
          }>;
        };
        const content = json.choices?.[0]?.message?.content?.trim();
        if (content) {
          return {
            query,
            createdAt: Date.now(),
            answer: content,
            mode: "zhida_api",
            references: searchResult.items,
          };
        }
      }
    } catch {
      // Fall through to search/hot grounded fallback
    }
  }

  // 2. Optional external LLM fallback if configured in Worker secrets
  if (env.LLM_API_KEY && env.LLM_BASE_URL) {
    try {
      const refText = searchResult.items
        .map((r, i) => `${i + 1}. ${r.title}: ${r.excerpt}`)
        .join("\n");
      const resp = await fetch(`${env.LLM_BASE_URL.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.LLM_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: env.LLM_MODEL || "gpt-4o-mini",
          messages: [
            {
              role: "system",
              content:
                "你是知乎刘看山工位助手。用简洁、克制的中文回答，给出具体判断或排查步骤，不写客套话。",
            },
            {
              role: "user",
              content: `问题：${query}\n${context ? `上下文：${context}\n` : ""}参考线索：\n${refText}`,
            },
          ],
        }),
      });
      if (resp.ok) {
        const json = (await resp.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const content = json.choices?.[0]?.message?.content?.trim();
        if (content) {
          return {
            query,
            createdAt: Date.now(),
            answer: content,
            mode: "hot_grounded",
            references: searchResult.items,
          };
        }
      }
    } catch {
      // Fall through
    }
  }

  // 3. Honest grounded summary using live Zhihu data (zero fabricated claims)
  const matchedReal = searchResult.items.filter((i) => i.source !== "fallback");
  const lines: string[] = [];
  if (matchedReal.length > 0) {
    lines.push(`刘看山在实时知乎数据里找到 ${matchedReal.length} 条相关线索：`);
    matchedReal.slice(0, 2).forEach((item, idx) => {
      lines.push(`${idx + 1}. ${item.title}${item.excerpt ? `：${item.excerpt.slice(0, 90)}` : ""}`);
    });
  } else if (/报错|error|failed|exception|timeout|econn|cors|403|500|依赖|build|test/i.test(query)) {
    lines.push(`已整理该异常的排查方向：先核对触发报错的最后一条命令退出码与环境配置，再对照知乎站内同类报错讨论确认版本差异。`);
  } else {
    lines.push(`已为「${query}」生成知乎站内检索入口。`);
  }
  lines.push("填入知乎开放平台 Access Secret 后，此处会自动切换为知乎直答（zhida-agent）实时深度研判。");

  return {
    query,
    createdAt: Date.now(),
    answer: lines.join("\n"),
    mode: matchedReal.length > 0 ? "hot_grounded" : "unconfigured",
    references: searchResult.items,
  };
}

export async function generateThemeWithZhida(params: {
  prompt: string;
  env: ZhihuEnv;
  overrideSecret?: string | null;
  createdBy?: "mcp" | "ai-workshop";
}): Promise<ThemePack> {
  const { prompt, env, overrideSecret, createdBy = "ai-workshop" } = params;
  const fallback = synthesizeThemeFromPrompt(prompt, createdBy);
  const secret = resolveSecret(env, overrideSecret);
  if (!secret) return fallback;

  try {
    const sysPrompt = [
      "你是看山工位主题包生成器。请根据用户描述的场景，只输出一段严格合法的 JSON 对象（不要 markdown 代码块，不要额外解释）。",
      "JSON 必须包含字段：id(小写英文短横线), name(中文12字内), tagline(中文28字内), proceduralStyle(只能是 office|arctic_camp|ramen_shop|bookstore|starship|garden 之一),",
      "palette({pageBg,surface,surfaceMuted,border,ink,inkSecondary,accent,floorPrimary,floorSecondary,wallPrimary,wallTrim,ambientGlow} 均为合理高对比十六进制色),",
      "zones({wallScreenTitle:中文10字内}),",
      "character({accessory: lanyard|explorer_scarf|chef_headband|glasses|astronaut_visor|leaf_sprout|none 之一, breakItemLabel:中文6字内, workProp: laptop|grimoire|wok|terminal|book 之一}),",
      "copyMap({idle,working,thinking,tool,needs_action,error,complete} 均为具体的中文短动作，不含感叹号),",
      "pokeLines(3条短中文互动动作描写，不含感叹号)。",
      `用户想要的场景：${prompt}`,
    ].join("\n");

    const resp = await fetch("https://developer.zhihu.com/v1/chat/completions", {
      method: "POST",
      headers: zhihuHeaders(secret),
      body: JSON.stringify({
        model: "zhida-fast-1p5",
        stream: false,
        messages: [{ role: "user", content: sysPrompt }],
      }),
    });
    if (!resp.ok) return fallback;
    const json = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const rawText = json.choices?.[0]?.message?.content?.trim() || "";
    const match = rawText.match(/\{[\s\S]*\}/);
    if (!match) return fallback;
    const parsed = JSON.parse(match[0]) as Record<string, unknown>;
    parsed.createdBy = createdBy;
    const validated = validateThemePack(parsed);
    return validated.ok ? validated.theme : fallback;
  } catch {
    return fallback;
  }
}
