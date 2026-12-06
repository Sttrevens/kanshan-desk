import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { ThemePack, ZhihuHotItem } from "../../../packages/shared/src/index.ts";
import { COPY } from "../copy.ts";
import type {
  HotListPayload,
  OAuthUser,
  PersonalFeedItem,
  PersonalFeedState,
} from "../hooks/useOfficeRoom.ts";

export type WallChannel = "hot" | "collections" | "followees";

interface WallScreenProps {
  theme: ThemePack;
  hotList: HotListPayload;
  loading: boolean;
  oauthUser: OAuthUser | null;
  personalFeed: PersonalFeedState;
  onRefresh: () => void;
  onRefreshPersonal: (kind: "collections" | "followees") => void;
  onPickTopic: (item: ZhihuHotItem) => void;
  onPickPersonalItem: (item: PersonalFeedItem) => void;
}

function rankClass(rank: number): string {
  if (rank === 1) return "wall-rank tabular rank-1";
  if (rank === 2) return "wall-rank tabular rank-2";
  if (rank === 3) return "wall-rank tabular rank-3";
  return "wall-rank tabular";
}

export function WallScreen({
  theme,
  hotList,
  loading,
  oauthUser,
  personalFeed,
  onRefresh,
  onRefreshPersonal,
  onPickTopic,
  onPickPersonalItem,
}: WallScreenProps) {
  const [channel, setChannel] = useState<WallChannel>("hot");

  useEffect(() => {
    if (!oauthUser && channel !== "hot") {
      setChannel("hot");
    }
  }, [oauthUser, channel]);

  const ws = theme.zones.wallScreen;
  const isLightScreen = theme.id === "office-zhihu";

  const switchChannel = (next: WallChannel) => {
    setChannel(next);
    if (next === "collections" || next === "followees") {
      onRefreshPersonal(next);
    }
  };

  const handleRefresh = () => {
    if (channel === "hot") onRefresh();
    else onRefreshPersonal(channel);
  };

  const isBusy = channel === "hot" ? loading : personalFeed.loading;
  const personalItems = channel === "collections" ? personalFeed.collections : personalFeed.followees;

  return (
    <section
      className={`wall-screen ${isLightScreen ? "zhihu-light" : "zhihu-dark"}`}
      aria-label={theme.zones.wallScreenTitle}
      style={{
        left: `${ws.x * 100}%`,
        top: `${ws.y * 100}%`,
        width: `${ws.w * 100}%`,
        height: `${ws.h * 100}%`,
      }}
    >
      <div className="wall-screen-head">
        <div className="wall-head-left">
          <span className="zhihu-mark" aria-hidden="true">
            知
          </span>
          {oauthUser ? (
            <div className="wall-channel-tabs" role="tablist" aria-label="知乎频道切换">
              <button
                type="button"
                role="tab"
                aria-selected={channel === "hot"}
                className={`wall-tab-btn ${channel === "hot" ? "active" : ""}`}
                onClick={() => switchChannel("hot")}
              >
                {COPY.wallTabHot}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={channel === "collections"}
                className={`wall-tab-btn ${channel === "collections" ? "active" : ""}`}
                onClick={() => switchChannel("collections")}
              >
                {COPY.wallTabCollections}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={channel === "followees"}
                className={`wall-tab-btn ${channel === "followees" ? "active" : ""}`}
                onClick={() => switchChannel("followees")}
              >
                {COPY.wallTabFollowees}
              </button>
            </div>
          ) : (
            <div className="wall-channel-tabs">
              <span className="wall-tab-btn active">{COPY.wallTabHot}</span>
              <span className="wall-source-tag">
                {hotList.source === "zhihu_open_api"
                  ? "官方实时"
                  : hotList.source === "zhihu_hot_live"
                    ? "实时"
                    : "离线"}
              </span>
            </div>
          )}
        </div>

        <button
          type="button"
          className="wall-refresh-btn"
          onClick={handleRefresh}
          aria-busy={isBusy}
          disabled={isBusy}
          aria-label={COPY.wallScreenRefresh}
          title={COPY.wallScreenRefresh}
        >
          <RefreshCw size={10} />
        </button>
      </div>

      {channel === "hot" ? (
        hotList.items.length === 0 ? (
          <div className="wall-screen-empty">{hotList.notice || COPY.wallScreenEmpty}</div>
        ) : (
          <ul className="wall-hot-list">
            {hotList.items.slice(0, 12).map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  className="wall-hot-item"
                  onClick={() => onPickTopic(item)}
                  title={`点击派刘看山拆解：${item.title}`}
                >
                  <span className={rankClass(item.rank)}>{item.rank}</span>
                  <span className="wall-item-title">{item.title}</span>
                  <span className="wall-item-heat tabular">{item.heatText}</span>
                </button>
              </li>
            ))}
          </ul>
        )
      ) : personalItems.length === 0 ? (
        <div className="wall-screen-empty">
          {personalFeed.loading
            ? "同步中"
            : personalFeed.notice || "暂无公开条目，点击刷新重试。"}
        </div>
      ) : (
        <ul className="wall-hot-list">
          {personalItems.slice(0, 12).map((item, idx) => (
            <li key={item.id}>
              <button
                type="button"
                className="wall-hot-item"
                onClick={() => onPickPersonalItem(item)}
                title={`${item.title} ${item.subtitle}`}
              >
                <span className={rankClass(idx + 1)}>{idx + 1}</span>
                <span className="wall-item-title">{item.title}</span>
                <span className="wall-item-heat tabular">{item.metaText}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
