import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { ThemePack, ZhihuHotItem } from "../../../packages/shared/src/index.ts";
import { useI18n } from "../i18n.tsx";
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

function formatHeatText(heatText: string, lang: "zh" | "en"): string {
  if (lang === "zh") return heatText;
  const rankMatch = heatText.match(/热榜第\s*(\d+)/);
  if (rankMatch) return `#${rankMatch[1]}`;
  const wanMatch = heatText.match(/([\d.]+)\s*万热度/);
  if (wanMatch) {
    const val = Number(wanMatch[1]);
    if (Number.isFinite(val)) {
      return val >= 100 ? `${(val / 100).toFixed(1)}M` : `${Math.round(val * 10)}K`;
    }
  }
  return heatText;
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
  const { lang, copy } = useI18n();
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
            <div className="wall-channel-tabs" role="tablist" aria-label={copy.wallChannelAria}>
              <button
                type="button"
                role="tab"
                aria-selected={channel === "hot"}
                className={`wall-tab-btn ${channel === "hot" ? "active" : ""}`}
                onClick={() => switchChannel("hot")}
              >
                {copy.wallTabHot}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={channel === "collections"}
                className={`wall-tab-btn ${channel === "collections" ? "active" : ""}`}
                onClick={() => switchChannel("collections")}
              >
                {copy.wallTabCollections}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={channel === "followees"}
                className={`wall-tab-btn ${channel === "followees" ? "active" : ""}`}
                onClick={() => switchChannel("followees")}
              >
                {copy.wallTabFollowees}
              </button>
            </div>
          ) : (
            <div className="wall-channel-tabs">
              <span className="wall-tab-btn active">{copy.wallTabHot}</span>
              <span className="wall-source-tag">
                {hotList.source === "zhihu_open_api"
                  ? copy.wallScreenSourceOpenApi
                  : hotList.source === "zhihu_hot_live"
                    ? copy.wallScreenSourceLive
                    : copy.wallScreenSourceFallback}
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
          aria-label={copy.wallScreenRefresh}
          title={copy.wallScreenRefresh}
        >
          <RefreshCw size={10} />
        </button>
      </div>

      {channel === "hot" ? (
        hotList.items.length === 0 ? (
          <div className="wall-screen-empty">{hotList.notice || copy.wallScreenEmpty}</div>
        ) : (
          <ul className="wall-hot-list">
            {hotList.items.slice(0, 12).map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  className="wall-hot-item"
                  onClick={() => onPickTopic(item)}
                  title={`${copy.wallPickTopicPrefix}${item.title}`}
                >
                  <span className={rankClass(item.rank)}>{item.rank}</span>
                  <span className="wall-item-title">{item.title}</span>
                  <span className="wall-item-heat tabular">{formatHeatText(item.heatText, lang)}</span>
                </button>
              </li>
            ))}
          </ul>
        )
      ) : personalItems.length === 0 ? (
        <div className="wall-screen-empty">
          {personalFeed.loading
            ? copy.wallPersonalSyncing
            : personalFeed.notice || copy.wallPersonalEmpty}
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
