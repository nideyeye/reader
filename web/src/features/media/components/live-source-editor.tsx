import { useState } from 'react';
import type { LiveSource } from '../api/media-api.ts';

/** best-fan/iptv-sources 的国内清单地址（jsDelivr 镜像：阿里云服务器无法直连 raw.githubusercontent.com）。 */
export const defaultLiveSourceUrl = 'https://cdn.jsdelivr.net/gh/best-fan/iptv-sources@main/cn_all.m3u8';

/** 直播源编辑器：名称 + 订阅 URL。URL 必填且必须是 http(s)。 */
export function LiveSourceEditor({
  initial,
  busy,
  error,
  onSubmit,
  onCancel,
}: {
  initial: LiveSource | null;
  busy: boolean;
  error: string;
  onSubmit(input: { name: string; url: string }): void;
  onCancel(): void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [url, setUrl] = useState(initial?.url ?? defaultLiveSourceUrl);
  const valid = /^https?:\/\//i.test(url.trim());
  return (
    <form
      className="media-form"
      aria-label="直播源配置"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || !valid) return;
        onSubmit({ name: name.trim(), url: url.trim() });
      }}
    >
      <label>
        名称
        <input
          type="text"
          value={name}
          maxLength={200}
          onChange={(event) => setName(event.currentTarget.value)}
          placeholder="直播源名称"
        />
      </label>
      <label>
        订阅地址
        <input type="url" value={url} required onChange={(event) => setUrl(event.currentTarget.value)} />
      </label>
      {error && (
        <p className="media-error" role="alert">
          {error}
        </p>
      )}
      <div className="media-form-actions">
        <button type="button" disabled={busy} onClick={onCancel}>
          取消
        </button>
        <button type="submit" className="media-primary" disabled={busy || !valid}>
          保存
        </button>
      </div>
    </form>
  );
}
