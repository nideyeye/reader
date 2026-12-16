// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, matchRoutes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '../src/shared/ui/render-root.ts';
import { RuntimeContext } from '../src/app/providers/runtime-context.tsx';
import { LiveSourcesPage } from '../src/features/media/pages/LiveSourcesPage.tsx';
import { routes } from '../src/app/router/routes.tsx';
import type { LiveSource } from '../src/features/media/api/media-api.ts';

const root = document.createElement('div');
document.body.append(root);

const source = (over: Partial<LiveSource> = {}): LiveSource => ({
  id: 's1',
  name: '聚合源',
  url: 'https://example.com/cn.m3u8',
  access: 'all',
  channelCount: 282,
  lastRefreshAt: 1,
  lastRefreshOk: true,
  lastRefreshError: null,
  createdAt: 0,
  updatedAt: 0,
  ...over,
});
const liveSources = vi.fn(async () => ({
  items: [source(), source({ id: 's2', name: '备用源', channelCount: 0, lastRefreshOk: false })],
}));
const runtime = {
  mediaApi: { preferenceScope: () => 'live-sources-test', liveSources },
} as any;

function Probe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}
const where = () => root.querySelector('[data-testid=location]')!.textContent;

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() =>
    render(
      <RuntimeContext.Provider value={runtime}>
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={['/media/live']}>
            <Routes>
              <Route path="/media/live" element={<LiveSourcesPage />} />
              <Route path="/media/live/:sourceId" element={<main data-testid="channels" />} />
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

describe('LiveSourcesPage', () => {
  it('渲染源卡片：名称、频道数、刷新失败状态，无台标走首字磁贴', async () => {
    mount();
    await settle(() => root.querySelectorAll('.media-grid .media-tile').length === 2);
    const text = root.textContent ?? '';
    for (const label of ['聚合源', '备用源', '282 个频道', '0 个频道 · 刷新失败']) expect(text).toContain(label);
    expect(root.querySelector('.media-grid img')).toBeNull();
    expect(root.querySelector('.media-grid .media-tile .media-cover')?.textContent).toBe('聚');
  });

  it('点击源卡片进入该源频道页', async () => {
    mount();
    await settle(() => root.querySelectorAll('.media-grid .media-tile').length === 2);
    const tile = Array.from(root.querySelectorAll<HTMLElement>('button.media-tile')).find((el) =>
      el.textContent?.includes('聚合源'),
    )!;
    await act(async () => {
      tile.click();
      await Promise.resolve();
    });
    expect(where()).toBe('/media/live/s1');
  });

  it('没有源时空态文案', async () => {
    liveSources.mockResolvedValueOnce({ items: [] });
    mount();
    await settle(() => root.querySelector('.media-empty') !== null);
    expect(root.querySelector('.media-empty')?.textContent).toContain('还没有可用的直播源');
  });

  it('加载失败给出错误文案', async () => {
    liveSources.mockRejectedValueOnce(new Error('network'));
    mount();
    await settle(() => root.querySelector('.media-empty') !== null);
    expect(root.querySelector('.media-empty')?.textContent).toContain('直播源加载失败');
  });
});

describe('live 路由优先级', () => {
  it('既有二级路径不被 live/:sourceId 吞掉', () => {
    const cases = [
      ['/media/live/history', ':channel/history'],
      ['/media/live/queue', ':channel/queue'],
      ['/media/live/favorites', ':channel/favorites'],
      ['/media/live/player', ':channel/player'],
      ['/media/live/settings/libraries', ':channel/settings/libraries'],
      ['/media/live/s1', 'live/:sourceId'],
      ['/media/live', 'live'],
    ] as const;
    for (const [pathname, expected] of cases)
      expect(matchRoutes(routes, pathname)?.at(-1)?.route.path).toBe(expected);
  });
});
