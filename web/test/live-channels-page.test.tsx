// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '../src/shared/ui/render-root.ts';
import { RuntimeContext } from '../src/app/providers/runtime-context.tsx';
import { LiveChannelsPage } from '../src/features/media/pages/LiveChannelsPage.tsx';
import type { LiveSource } from '../src/features/media/api/media-api.ts';

const root = document.createElement('div');
document.body.append(root);

const source: LiveSource = {
  id: 's1',
  name: '聚合源',
  url: 'https://example.com/cn.m3u8',
  access: 'all',
  channelCount: 2,
  lastRefreshAt: 1,
  lastRefreshOk: true,
  lastRefreshError: null,
  createdAt: 0,
  updatedAt: 0,
};
const liveSources = vi.fn(async () => ({ items: [source] }));
const liveChannels = vi.fn(async (_query?: { sourceId?: string; group?: string }) => ({
  items: [
    { id: 'c1', sourceId: 's1', name: 'CCTV1', group: '央视频道', logo: 'http://logo/cctv1.png', responseMs: 80 },
    { id: 'c2', sourceId: 's1', name: '湖南卫视', group: '卫视频道', logo: null, responseMs: 120 },
  ],
  groups: ['央视频道', '卫视频道'],
}));
const livePlay = vi.fn(async (channelId: string) => ({
  id: 'sess',
  partId: `live:${channelId}`,
  streamUrl: `/api/v1/media/streams/live/sess?ticket=${'t'.repeat(43)}`,
  contentType: 'application/vnd.apple.mpegurl',
  expiresAt: Date.now() + 3600_000,
  position: 0,
  start: 0,
  end: null,
  revision: 0,
  live: true,
}));
const runtime = {
  mediaApi: { preferenceScope: () => 'live-page-test', liveChannels, livePlay, liveSources },
  player: { playLive: vi.fn() },
} as any;

function Probe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}
const where = () => root.querySelector('[data-testid=location]')!.textContent;

function mount(entry: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() =>
    render(
      <RuntimeContext.Provider value={runtime}>
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={[entry]}>
            <Routes>
              <Route path="/media/live/:sourceId" element={<LiveChannelsPage />} />
              <Route path="/media/live/player" element={<main data-testid="player" />} />
              <Route path="/media/live" element={<main data-testid="picker" />} />
            </Routes>
            <Probe />
          </MemoryRouter>
        </QueryClientProvider>
      </RuntimeContext.Provider>,
      root,
    ),
  );
}

afterEach(() => {
  act(() => render(null, root));
  vi.clearAllMocks();
});

async function settle(done: () => boolean) {
  const deadline = Date.now() + 4000;
  while (!done() && Date.now() < deadline)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  expect(done()).toBe(true);
}

describe('LiveChannelsPage', () => {
  it('按 sourceId 过滤：标题为源名，tabs 行首返回源列表链接', async () => {
    mount('/media/live/s1');
    await settle(() => root.querySelectorAll('.media-grid .media-tile').length === 2);
    expect(liveChannels.mock.calls[0]?.[0]).toMatchObject({ sourceId: 's1' });
    const text = root.textContent ?? '';
    for (const label of ['央视频道', '卫视频道', 'CCTV1', '湖南卫视', '湖']) expect(text).toContain(label);
    expect(root.querySelector('h1')?.textContent).toBe('聚合源');
    const back = Array.from(root.querySelectorAll('a')).find((el) => el.textContent === '‹ 聚合源');
    expect(back?.getAttribute('href')).toBe('/media/live');
  });

  it('点击频道请求 play 并跳到播放页', async () => {
    mount('/media/live/s1');
    await settle(() => root.querySelectorAll('.media-grid .media-tile').length === 2);
    const tile = Array.from(root.querySelectorAll('button')).find((el) => el.textContent === 'CCTV1')!;
    await act(async () => {
      tile.click();
      await Promise.resolve();
    });
    expect(livePlay).toHaveBeenCalledWith('c1');
    expect(where()).toBe('/media/live/player');
  });

  it('按分组过滤写进带源路径的 URL', async () => {
    mount('/media/live/s1');
    await settle(() => root.querySelectorAll('.media-grid .media-tile').length === 2);
    const tab = Array.from(root.querySelectorAll('a')).find((el) => el.textContent === '卫视频道')!;
    await act(async () => {
      tab.click();
      await Promise.resolve();
    });
    expect(where()).toBe('/media/live/s1?group=%E5%8D%AB%E8%A7%86%E9%A2%91%E9%81%93');
  });

  it('未知 sourceId 重定向回源列表', async () => {
    mount('/media/live/bogus');
    await settle(() => where() === '/media/live');
  });

  it('源还没有频道时空态文案', async () => {
    liveChannels.mockResolvedValueOnce({ items: [], groups: [] });
    mount('/media/live/s1');
    await settle(() => root.querySelector('.media-empty') !== null);
    expect(root.querySelector('.media-empty')?.textContent).toContain('直播源还没有频道');
  });

  it('liveSources 加载失败不影响频道渲染，也不误重定向', async () => {
    liveSources.mockRejectedValueOnce(new Error('network'));
    mount('/media/live/s1');
    await settle(() => root.querySelectorAll('.media-grid .media-tile').length === 2);
    expect(where()).toBe('/media/live/s1');
  });

  it('点播失败时给出错误提示而不是未捕获异常', async () => {
    livePlay.mockRejectedValueOnce(new Error('直播源暂时不可用'));
    mount('/media/live/s1');
    await settle(() => root.querySelectorAll('.media-grid .media-tile').length === 2);
    const tile = Array.from(root.querySelectorAll('button')).find((el) => el.textContent === 'CCTV1')!;
    await act(async () => {
      tile.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('直播源暂时不可用');
  });
});
