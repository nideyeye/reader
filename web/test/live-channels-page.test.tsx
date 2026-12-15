// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '../src/shared/ui/render-root.ts';
import { RuntimeContext } from '../src/app/providers/runtime-context.tsx';
import { LiveChannelsPage } from '../src/features/media/pages/LiveChannelsPage.tsx';

const root = document.createElement('div');
document.body.append(root);

const liveChannels = vi.fn(async () => ({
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
  mediaApi: { preferenceScope: () => 'live-page-test', liveChannels, livePlay },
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
              <Route path="/media/live" element={<LiveChannelsPage />} />
              <Route path="/media/live/player" element={<LiveChannelsPage />} />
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
  it('渲染分组标签与频道磁贴（台标缺失降级为首字）', async () => {
    mount('/media/live');
    await settle(() => root.querySelectorAll('.media-grid .media-tile').length === 2);
    const text = root.textContent ?? '';
    for (const label of ['央视频道', '卫视频道', 'CCTV1', '湖南卫视', '湖']) expect(text).toContain(label);
    expect(root.querySelector('img[loading="lazy"]')).toBeTruthy();
  });

  it('点击频道请求 play 并跳到播放页', async () => {
    mount('/media/live');
    await settle(() => root.querySelectorAll('.media-grid .media-tile').length === 2);
    const tile = Array.from(root.querySelectorAll('button')).find((el) => el.textContent === 'CCTV1')!;
    await act(async () => {
      tile.click();
      await Promise.resolve();
    });
    expect(livePlay).toHaveBeenCalledWith('c1');
    expect(where()).toBe('/media/live/player');
  });

  it('按分组过滤写进 URL', async () => {
    mount('/media/live');
    await settle(() => root.querySelectorAll('.media-grid .media-tile').length === 2);
    const tab = Array.from(root.querySelectorAll('a')).find((el) => el.textContent === '卫视频道')!;
    await act(async () => {
      tab.click();
      await Promise.resolve();
    });
    expect(where()).toContain('group=');
  });

  it('点播失败时给出错误提示而不是未捕获异常', async () => {
    livePlay.mockRejectedValueOnce(new Error('直播源暂时不可用'));
    mount('/media/live');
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
