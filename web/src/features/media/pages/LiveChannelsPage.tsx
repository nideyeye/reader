import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useRuntime } from '../../../app/providers/runtime-context.tsx';
import { MediaPageFrame } from '../components/MediaPageFrame.tsx';
import { LiveChannelGrid } from '../components/live-channel-grid.tsx';
import { liveChannelsQuery } from '../queries/media.queries.ts';
import type { AppRuntime } from '../../../app/runtime.ts';
import type { LiveChannel } from '../api/media-api.ts';

function useLive(runtime: AppRuntime, group: string) {
  return useQuery(liveChannelsQuery(runtime, group || undefined));
}

/** 直播频道：分组标签（写进 ?group=）+ 频道磁贴，点击即播（经服务端代理）。 */
export function LiveChannelsPage() {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const { search } = useLocation();
  const group = new URLSearchParams(search).get('group') ?? '';
  const query = useLive(runtime, group);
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
  return (
    <MediaPageFrame title="直播" className="media-catalog-page">
      {query.data && query.data.groups.length > 1 && (
        <nav className="media-tabs" aria-label="直播分组">
          <Link className="media-tab-link" to="/media/live" aria-current={group === '' ? 'page' : undefined}>
            全部
          </Link>
          {query.data.groups.map((name) => (
            <Link
              key={name}
              className="media-tab-link"
              to={`/media/live?group=${encodeURIComponent(name)}`}
              aria-current={group === name ? 'page' : undefined}
            >
              {name}
            </Link>
          ))}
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
