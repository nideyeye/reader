import { Link, Navigate, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useRuntime } from '../../../app/providers/runtime-context.tsx';
import { MediaPageFrame } from '../components/MediaPageFrame.tsx';
import { LiveChannelGrid } from '../components/live-channel-grid.tsx';
import { liveChannelsQuery, liveSourcesQuery } from '../queries/media.queries.ts';
import type { AppRuntime } from '../../../app/runtime.ts';
import type { LiveChannel } from '../api/media-api.ts';

function useLive(runtime: AppRuntime, sourceId: string, group: string) {
  return useQuery(liveChannelsQuery(runtime, sourceId, group || undefined));
}

/** 某一直播源的频道页：分组标签（写进 ?group=）+ 频道磁贴，点击即播（经服务端代理）。 */
export function LiveChannelsPage() {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const { sourceId = '' } = useParams();
  const { search } = useLocation();
  const group = new URLSearchParams(search).get('group') ?? '';
  const sources = useQuery(liveSourcesQuery(runtime));
  const source = sources.data?.items.find((item) => item.id === sourceId);
  const query = useLive(runtime, sourceId, group);
  const [error, setError] = useState('');
  const play = async (channel: LiveChannel) => {
    setError('');
    try {
      const session = await runtime.mediaApi.livePlay(channel.id);
      await runtime.player.playLive(session, channel.name);
      navigate('/media/live/player', { replace: true });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法开始播放，请稍后重试。');
    }
  };
  // 源列表已加载却不认识这个 id（深链过期/源已删）：回源选择页，不给空白死胡同。
  if (sources.data && !source) return <Navigate to="/media/live" replace />;
  return (
    <MediaPageFrame title={source?.name ?? '直播'} className="media-catalog-page">
      {source && (
        <nav className="media-tabs" aria-label="直播分组">
          <Link className="media-tab-link" to="/media/live">
            ‹ {source.name}
          </Link>
          {query.data && query.data.groups.length > 1 && (
            <>
              <Link
                className="media-tab-link"
                to={`/media/live/${sourceId}`}
                aria-current={group === '' ? 'page' : undefined}
              >
                全部
              </Link>
              {query.data.groups.map((name) => (
                <Link
                  key={name}
                  className="media-tab-link"
                  to={`/media/live/${sourceId}?group=${encodeURIComponent(name)}`}
                  aria-current={group === name ? 'page' : undefined}
                >
                  {name}
                </Link>
              ))}
            </>
          )}
        </nav>
      )}
      {error && (
        <p className="media-error" role="alert">
          {error}
        </p>
      )}
      {query.data ? (
        query.data.items.length ? (
          <LiveChannelGrid channels={query.data.items} onSelect={(channel) => void play(channel)} />
        ) : (
          <p className="media-empty muted">直播源还没有频道，先在直播源管理里刷新。</p>
        )
      ) : query.isError ? (
        <p className="media-empty muted">直播列表加载失败，下拉重试。</p>
      ) : null}
    </MediaPageFrame>
  );
}
