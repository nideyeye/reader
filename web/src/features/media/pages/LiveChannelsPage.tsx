import { useQuery } from '@tanstack/react-query';
import { useRuntime } from '../../../app/providers/runtime-context.tsx';
import { MediaPageFrame } from '../components/MediaPageFrame.tsx';
import { liveChannelsQuery } from '../queries/media.queries.ts';

/** 直播频道：分组标签 + 频道磁贴。Task 5 will replace this placeholder content. */
export function LiveChannelsPage() {
  const runtime = useRuntime();
  const query = useQuery(liveChannelsQuery(runtime));
  return (
    <MediaPageFrame title="直播">
      <p>直播频道建设中：{query.data?.items.length ?? 0} 个频道。</p>
    </MediaPageFrame>
  );
}
