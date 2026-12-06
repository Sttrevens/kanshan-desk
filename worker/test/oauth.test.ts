import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildPersonalRoomId,
  buildZhihuAuthorizeUrl,
  exchangeZhihuOAuthCode,
  extractCallbackAuthCode,
  fetchZhihuOAuthUser,
  fetchZhihuUserFeed,
  parseCookieHeader,
  parseZhihuUserJson,
  serializeCookie,
} from "../src/oauth.ts";

describe("Zhihu OAuth helpers", () => {
  it("preserves lossless int64 uid beyond Number.MAX_SAFE_INTEGER", () => {
    const raw = JSON.stringify({
      uid: 969570047710216200,
      hash_id: "0e4f7a99bc",
      fullname: "刘看山测试号",
      headline: "极地架构师",
      avatar_path: "https://picx.zhimg.com/example.jpg",
      url: "https://openapi.zhihu.com/users/969570047710216200",
    }).replace("969570047710216200", "969570047710216234");
    const user = parseZhihuUserJson(raw);
    assert.ok(user);
    assert.equal(user.uid, "969570047710216234");
    assert.equal(user.hashId, "0e4f7a99bc");
    assert.equal(user.fullname, "刘看山测试号");
    assert.equal(user.personalRoomId, "zhihu-0e4f7a99bc");
  });

  it("treats code=20000 wrapped user responses as success and rejects 404 errors", () => {
    const ok = parseZhihuUserJson(
      '{"code":20000,"data":{"uid":969570047710216234,"hash_id":"abc123","fullname":"看山"}}',
    );
    assert.ok(ok);
    assert.equal(ok.uid, "969570047710216234");

    const missing = parseZhihuUserJson('{"code":404,"data":"User don\'t exist"}');
    assert.equal(missing, null);
  });

  it("prefers authorization_code and falls back to code on callback", () => {
    assert.equal(
      extractCallbackAuthCode(new URLSearchParams("authorization_code=zh_code_1&code=fallback")),
      "zh_code_1",
    );
    assert.equal(extractCallbackAuthCode(new URLSearchParams("code=std_code_2")), "std_code_2");
    assert.equal(extractCallbackAuthCode(new URLSearchParams("")), null);
  });

  it("builds authorize url and cookie headers cleanly", () => {
    const authUrl = buildZhihuAuthorizeUrl({
      appId: "app_123",
      redirectUri: "https://agentpet.4dgames.space/api/oauth/callback",
      state: "st_abc",
    });
    const parsed = new URL(authUrl);
    assert.equal(parsed.origin, "https://openapi.zhihu.com");
    assert.equal(parsed.pathname, "/authorize");
    assert.equal(parsed.searchParams.get("app_id"), "app_123");
    assert.equal(parsed.searchParams.get("response_type"), "code");

    const cookieStr = serializeCookie("kanshan_sid", "tok_999", { maxAge: 3600, secure: true });
    assert.match(cookieStr, /HttpOnly/);
    assert.match(cookieStr, /Secure/);
    assert.equal(parseCookieHeader("foo=1; kanshan_sid=tok_999")["kanshan_sid"], "tok_999");
    assert.equal(buildPersonalRoomId("A-B_123456789012345", ""), "zhihu-a-b_1234567890");
  });

  it("exchanges authorization code and handles code=20000 token responses", async () => {
    let seenBody = "";
    const mockFetch: typeof fetch = async (_input, init) => {
      seenBody = String(init?.body || "");
      return new Response(
        JSON.stringify({ code: 20000, access_token: "oauth_tok_xyz", expires_in: 7200 }),
        { status: 200 },
      );
    };
    const res = await exchangeZhihuOAuthCode({
      code: "auth_code_1",
      appId: "id1",
      appKey: "key1",
      redirectUri: "https://agentpet.4dgames.space/api/oauth/callback",
      fetchImpl: mockFetch,
    });
    assert.ok("accessToken" in res);
    assert.equal(res.accessToken, "oauth_tok_xyz");
    assert.equal(res.expiresInSec, 7200);
    assert.match(seenBody, /grant_type=authorization_code/);
    assert.match(seenBody, /code=auth_code_1/);
  });

  it("sends both Access Secret and X-OAuth-Token for user feeds and marks 20001 expired", async () => {
    let capturedHeaders: Record<string, string> = {};
    const okFetch: typeof fetch = async (_input, init) => {
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(
        JSON.stringify({
          Code: 0,
          Message: "success",
          Data: {
            Items: [
              {
                Title: "如何设计多 Agent 空间 UI",
                Summary: "按会话映射视觉状态",
                Url: "https://www.zhihu.com/question/123",
                LikeCount: 42,
                Author: { Name: "知乎盐选" },
              },
            ],
          },
        }),
        { status: 200 },
      );
    };

    const feed = await fetchZhihuUserFeed({
      kind: "collections",
      accessSecret: "sec_123",
      oauthToken: "usr_tok_456",
      fetchImpl: okFetch,
    });
    assert.equal(capturedHeaders["Authorization"], "Bearer sec_123");
    assert.equal(capturedHeaders["X-OAuth-Token"], "usr_tok_456");
    assert.equal(feed.items.length, 1);
    assert.equal(feed.items[0].title, "如何设计多 Agent 空间 UI");

    const expiredFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ Code: 20001, Message: "auth failed" }), { status: 200 });
    const expired = await fetchZhihuUserFeed({
      kind: "followees",
      accessSecret: "sec_123",
      oauthToken: "bad_tok",
      fetchImpl: expiredFetch,
    });
    assert.equal(expired.expired, true);
    assert.equal(expired.items.length, 0);

    const userExpired = await fetchZhihuOAuthUser("bad_tok", async () => new Response("{}", { status: 401 }));
    assert.ok("expired" in userExpired && userExpired.expired === true);
  });
});
