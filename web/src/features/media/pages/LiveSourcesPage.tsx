import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useRuntime } from '../../../app/providers/runtime-context.tsx';
import { MediaPageFrame } from '../components/MediaPageFrame.tsx';
import { liveSourcesQuery } from '../queries/media.queries.ts';
import type { AppRuntime } from '../../../app/runtime.ts';

function useSources(runtime: AppRuntime) {
  return useQuery(liveSourcesQuery(runtime));
}

/** 直播源选择页：先选源，再进对应源的频道页（/media/live/:sourceId）。 */
export function LiveSourcesPage() {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const query = useSources(runtime);
  return (
    <MediaPageFrame title="直播" className="media-catalog-page">
      {query.data ? (
        query.data.items.length ? (
          <div className="media-grid">
            {query.data.items.map((source) => (
              <button
                key={source.id}
                type="button"
                className="media-tile"
                onClick={() => navigate(`/media/live/${source.id}`)}
              >
                <span className="media-cover">
                  <span aria-hidden="true">{source.name.slice(0, 1)}</span>
                </span>
                <strong title={source.name}>{source.name}</strong>
                <small>
                  {source.channelCount} 个频道{source.lastRefreshOk === false ? ' · 刷新失败' : ''}
                </small>
              </button>
            ))}
          </div>
        ) : (
          <p className="media-empty muted">还没有可用的直播源，先在直播源管理里添加。</p>
        )
      ) : query.isError ? (
        <p className="media-empty muted">直播源加载失败，下拉重试。</p>
      ) : null}
    </MediaPageFrame>
  );
}
