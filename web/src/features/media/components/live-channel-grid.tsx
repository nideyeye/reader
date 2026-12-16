import { useState } from 'react';
import type { LiveChannel } from '../api/media-api.ts';

/** 频道磁贴：与目录磁贴同款样式（media-grid/media-tile），台标加载失败降级为首字。 */
export function LiveChannelGrid({ channels, onSelect }: { channels: LiveChannel[]; onSelect(c: LiveChannel): void }) {
  const [failed, setFailed] = useState<Record<string, true>>({});
  return (
    <div className="media-grid">
      {channels.map((channel) => (
        <button key={channel.id} type="button" className="media-tile" onClick={() => onSelect(channel)}>
          <span className="media-cover media-logo">
            {channel.logo && !failed[channel.id] ? (
              <img
                src={channel.logo}
                alt=""
                loading="lazy"
                referrerPolicy="no-referrer"
                onError={() => setFailed((prev) => ({ ...prev, [channel.id]: true }))}
              />
            ) : (
              <span aria-hidden="true">{channel.name.slice(0, 1)}</span>
            )}
          </span>
          <strong title={channel.name}>{channel.name}</strong>
        </button>
      ))}
    </div>
  );
}
