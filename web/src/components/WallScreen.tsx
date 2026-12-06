import { RefreshCw } from "lucide-react";
import type { ThemePack, ZhihuHotItem } from "../../../packages/shared/src/index.ts";
import { COPY } from "../copy.ts";
import type { HotListPayload } from "../hooks/useOfficeRoom.ts";

interface WallScreenProps {
  theme: ThemePack;
  hotList: HotListPayload;
  loading: boolean;
  onRefresh: () => void;
  onPickTopic: (item: ZhihuHotItem) => void;
}

export function WallScreen({
  theme,
  hotList,
  loading,
  onRefresh,
  onPickTopic,
}: WallScreenProps) {
  const ws = theme.zones.wallScreen;
  const sourceLabel =
    hotList.source === "zhihu_open_api"
      ? "官方热榜"
      : hotList.source === "zhihu_hot_live"
        ? "实时热榜"
        : COPY.wallScreenSourceFallback;

  return (
    <section
      className="wall-screen"
      aria-label={theme.zones.wallScreenTitle}
      style={{
        left: `${ws.x * 100}%`,
        top: `${ws.y * 100}%`,
        width: `${ws.w * 100}%`,
        height: `${ws.h * 100}%`,
      }}
    >
      <div className="wall-screen-head">
        <div className="wall-screen-title">
          <span className="wall-live-dot" aria-hidden="true" />
          <span>{theme.zones.wallScreenTitle}</span>
          <span className="wall-source-tag">{sourceLabel}</span>
        </div>
        <div className="wall-screen-actions">
          <button
            type="button"
            className="wall-refresh-btn"
            onClick={onRefresh}
            aria-busy={loading}
            disabled={loading}
          >
            <RefreshCw size={10} />
            <span>{COPY.wallScreenRefresh}</span>
          </button>
        </div>
      </div>

      {hotList.items.length === 0 ? (
        <div className="wall-screen-empty">{hotList.notice || COPY.wallScreenEmpty}</div>
      ) : (
        <ul className="wall-hot-list">
          {hotList.items.slice(0, 12).map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className="wall-hot-item"
                onClick={() => onPickTopic(item)}
                title={`${item.title} — 点击派一只刘看山拆解`}
              >
                <span className={`wall-rank tabular ${item.rank <= 3 ? "top" : ""}`}>
                  {item.rank}
                </span>
                <span className="wall-item-title">{item.title}</span>
                <span className="wall-item-heat tabular">{item.heatText}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
