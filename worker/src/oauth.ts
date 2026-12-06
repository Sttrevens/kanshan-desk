export interface ZhihuOAuthEnv {
  ZHIHU_OAUTH_APP_ID?: string;
  ZHIHU_OAUTH_APP_KEY?: string;
  ZHIHU_OAUTH_REDIRECT_URI?: string;
}

export interface ZhihuOAuthPublicUser {
  uid: string;
  hashId: string;
  fullname: string;
  avatarPath: string;
  headline: string;
  url: string;
  personalRoomId: string;
}

export interface ZhihuOAuthSessionRecord {
  accessToken: string;
  expiresAt: number;
  createdAt: number;
  user: ZhihuOAuthPublicUser;
}

export interface ZhihuPersonalFeedItem {
  id: string;
  kind: "collections" | "followees";
  title: string;
  subtitle: string;
  url: string;
  metaText: string;
}

export const OAUTH_SESSION_COOKIE = "kanshan_sid";
export const OAUTH_STATE_COOKIE = "kanshan_oauth_state";

export function hasZhihuOAuthConfig(env: ZhihuOAuthEnv): boolean {
  return Boolean(env.ZHIHU_OAUTH_APP_ID?.trim() && env.ZHIHU_OAUTH_APP_KEY?.trim());
}

export function resolveOAuthRedirectUri(env: ZhihuOAuthEnv, requestUrl: string): string {
  const configured = env.ZHIHU_OAUTH_REDIRECT_URI?.trim();
  if (configured) return configured;
  const origin = new URL(requestUrl).origin;
  return `${origin}/api/oauth/callback`;
}

export function buildZhihuAuthorizeUrl(params: {
  appId: string;
  redirectUri: string;
  state: string;
}): string {
  const url = new URL("https://openapi.zhihu.com/authorize");
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("app_id", params.appId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", params.state);
  return url.toString();
}

export function extractCallbackAuthCode(searchParams: URLSearchParams): string | null {
  // Zhihu Hackathon live callback uses authorization_code; also accept standard code as fallback
  const primary = searchParams.get("authorization_code")?.trim();
  if (primary) return primary;
  const fallback = searchParams.get("code")?.trim();
  return fallback || null;
}

export function parseCookieHeader(cookieHeader: string | null): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

export function serializeCookie(
  name: string,
  value: string,
  opts: { maxAge: number; secure: boolean; httpOnly?: boolean; sameSite?: "Lax" | "Strict" },
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    `Max-Age=${Math.max(0, Math.floor(opts.maxAge))}`,
    `SameSite=${opts.sameSite ?? "Lax"}`,
  ];
  if (opts.httpOnly !== false) parts.push("HttpOnly");
  if (opts.secure) parts.push("Secure");
  return parts.join("; ");
}

export function randomTokenHex(bytes = 24): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function buildPersonalRoomId(hashId: string, uid: string): string {
  const seed = (hashId || uid || "user").replace(/[^a-zA-Z0-9_-]/g, "").toLowerCase();
  const short = seed.slice(0, 14) || "member";
  return `zhihu-${short}`;
}

/**
 * Lossless JSON parser for Zhihu /user responses where int64 uid exceeds Number.MAX_SAFE_INTEGER.
 * Also supports both direct user payloads and wrapped { code: 20000, data: { ... } } payloads.
 */
export function parseZhihuUserJson(rawText: string): ZhihuOAuthPublicUser | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  // Preserve 15+ digit numeric uid fields as strings before JSON.parse
  const lossless = trimmed.replace(/"uid"\s*:\s*(\d{15,})/g, '"uid":"$1"');
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(lossless) as Record<string, unknown>;
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object") return null;

  // Historical error shape: HTTP 200 + {"code": 404, "data": "User don't exist"}
  if (typeof parsed.code === "number" && parsed.code !== 0 && parsed.code !== 20000) {
    return null;
  }

  const candidate =
    parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
      ? (parsed.data as Record<string, unknown>)
      : parsed;

  const uid = candidate.uid !== undefined && candidate.uid !== null ? String(candidate.uid).trim() : "";
  const hashId = typeof candidate.hash_id === "string" ? candidate.hash_id.trim() : "";
  if (!uid && !hashId) return null;

  const fullname =
    typeof candidate.fullname === "string" && candidate.fullname.trim()
      ? candidate.fullname.trim().slice(0, 40)
      : "知乎用户";
  const avatarPath = typeof candidate.avatar_path === "string" ? candidate.avatar_path.trim() : "";
  const headline = typeof candidate.headline === "string" ? candidate.headline.trim().slice(0, 80) : "";
  const url =
    typeof candidate.url === "string" && candidate.url.trim()
      ? candidate.url.trim()
      : "https://www.zhihu.com";

  return {
    uid,
    hashId,
    fullname,
    avatarPath,
    headline,
    url,
    personalRoomId: buildPersonalRoomId(hashId, uid),
  };
}

export async function exchangeZhihuOAuthCode(params: {
  code: string;
  appId: string;
  appKey: string;
  redirectUri: string;
  fetchImpl?: typeof fetch;
}): Promise<{ accessToken: string; expiresInSec: number } | { error: string }> {
  const doFetch = params.fetchImpl ?? fetch;
  const body = new URLSearchParams({
    app_id: params.appId,
    app_key: params.appKey,
    grant_type: "authorization_code",
    redirect_uri: params.redirectUri,
    code: params.code,
  });

  try {
    const resp = await doFetch("https://openapi.zhihu.com/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    const text = await resp.text();
    if (!resp.ok) {
      return { error: `知乎令牌交换失败（HTTP ${resp.status}）` };
    }
    const json = JSON.parse(text) as Record<string, unknown>;
    const container =
      json.data && typeof json.data === "object" && !Array.isArray(json.data)
        ? (json.data as Record<string, unknown>)
        : json;
    const accessToken =
      typeof container.access_token === "string" ? container.access_token.trim() : "";
    if (!accessToken) {
      const msg = typeof json.message === "string" ? json.message : "未返回有效 access_token";
      return { error: `知乎授权换票失败：${msg}` };
    }
    const rawExpires = Number(container.expires_in);
    const expiresInSec =
      Number.isFinite(rawExpires) && rawExpires > 60 ? Math.min(rawExpires, 30 * 86400) : 3600;
    return { accessToken, expiresInSec };
  } catch {
    return { error: "连接知乎 OAuth 令牌接口失败。" };
  }
}

export async function fetchZhihuOAuthUser(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ user: ZhihuOAuthPublicUser } | { error: string; expired?: boolean }> {
  try {
    const resp = await fetchImpl("https://openapi.zhihu.com/user", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });
    const text = await resp.text();
    if (resp.status === 401 || resp.status === 403) {
      return { error: "知乎登录授权已过期，请重新登录。", expired: true };
    }
    if (!resp.ok) {
      return { error: `获取知乎用户信息失败（HTTP ${resp.status}）` };
    }
    const user = parseZhihuUserJson(text);
    if (!user) {
      return { error: "知乎用户信息响应无效或用户不存在。", expired: true };
    }
    return { user };
  } catch {
    return { error: "连接知乎用户信息接口失败。" };
  }
}

export async function fetchZhihuUserFeed(params: {
  kind: "collections" | "followees";
  accessSecret: string;
  oauthToken: string;
  limit?: number;
  fetchImpl?: typeof fetch;
}): Promise<{
  items: ZhihuPersonalFeedItem[];
  expired?: boolean;
  notice?: string;
}> {
  const doFetch = params.fetchImpl ?? fetch;
  if (!params.oauthToken.trim()) {
    return { items: [], expired: true, notice: "请先登录知乎后再查看个人频道。" };
  }
  if (!params.accessSecret.trim()) {
    return { items: [], notice: "服务端暂未配置知乎开放平台凭证，无法拉取个人收藏与关注。" };
  }

  const limit = Math.min(20, Math.max(5, params.limit ?? 12));
  const endpoint =
    params.kind === "followees"
      ? `https://developer.zhihu.com/api/v1/user/followees?Limit=${limit}`
      : `https://developer.zhihu.com/api/v1/user/collections?Limit=${limit}`;

  try {
    const resp = await doFetch(endpoint, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${params.accessSecret.trim()}`,
        "X-OAuth-Token": params.oauthToken.trim(),
        "X-Request-Timestamp": String(Math.floor(Date.now() / 1000)),
        "Content-Type": "application/json",
      },
    });

    if (resp.status === 401 || resp.status === 403) {
      return { items: [], expired: true, notice: "知乎登录授权已过期，请重新登录。" };
    }
    if (!resp.ok) {
      return { items: [], notice: `读取知乎个人频道失败（HTTP ${resp.status}）。` };
    }

    const json = (await resp.json()) as {
      Code?: number;
      Message?: string;
      Data?: { Items?: Array<Record<string, unknown>> };
    };

    if (json.Code === 20001) {
      return { items: [], expired: true, notice: "知乎登录授权已失效，请重新登录。" };
    }
    if (json.Code !== 0 || !Array.isArray(json.Data?.Items)) {
      return {
        items: [],
        notice: json.Message ? `暂未拉取到内容：${json.Message}` : "暂未拉取到个人频道内容。",
      };
    }

    if (params.kind === "followees") {
      const items: ZhihuPersonalFeedItem[] = json.Data.Items.map((row, idx) => {
        const name = String(row.Fullname || "知乎答主");
        const headline = String(row.Headline || "").trim().slice(0, 72);
        const followers = Number(row.FollowerCount);
        const metaText =
          Number.isFinite(followers) && followers > 0
            ? followers >= 10_000
              ? `${(followers / 10_000).toFixed(1)}万关注`
              : `${followers} 关注`
            : "已关注";
        return {
          id: String(row.UrlToken || `followee-${idx + 1}`),
          kind: "followees",
          title: name,
          subtitle: headline || "点击派刘看山梳理近期观点与相关讨论",
          url: String(row.Url || "https://www.zhihu.com"),
          metaText,
        };
      });
      return {
        items,
        notice: items.length === 0 ? "你的公开关注列表为空。" : undefined,
      };
    }

    const items: ZhihuPersonalFeedItem[] = json.Data.Items.map((row, idx) => {
      const title = String(row.Title || "知乎收藏内容");
      const summary = String(row.Summary || "").trim().slice(0, 120);
      const authorObj =
        row.Author && typeof row.Author === "object"
          ? (row.Author as Record<string, unknown>)
          : null;
      const authorName = authorObj && typeof authorObj.Name === "string" ? authorObj.Name : "";
      const likes = Number(row.LikeCount);
      const metaText =
        authorName
          ? authorName.slice(0, 12)
          : Number.isFinite(likes) && likes > 0
            ? `${likes} 赞`
            : "近期收藏";
      return {
        id: `col-${idx + 1}-${String(row.CreatedAt || idx)}`,
        kind: "collections",
        title,
        subtitle: summary,
        url: String(row.Url || "https://www.zhihu.com/collections/mine"),
        metaText,
      };
    });

    return {
      items,
      notice: items.length === 0 ? "最近还没有公开收藏条目。" : undefined,
    };
  } catch {
    return { items: [], notice: "连接知乎个人数据接口超时，稍后重试。" };
  }
}
