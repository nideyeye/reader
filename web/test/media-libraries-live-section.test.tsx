// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '../src/shared/ui/render-root.ts';
import { RuntimeContext } from '../src/app/providers/runtime-context.tsx';
import { MediaLibrariesPage } from '../src/features/media/pages/MediaLibrariesPage.tsx';
import { useAuthStore } from '../src/shared/stores/auth.store.ts';
import type { LiveSource } from '../src/features/media/api/media-api.ts';

const root = document.createElement('div');
document.body.append(root);
const liveSource: LiveSource = {
  id: 'src1',
  name: '主源',
  url: 'https://example.com/cn_all.m3u8',
  access: 'all',
  channelCount: 473,
  lastRefreshAt: 1765000000000,
  lastRefreshOk: true,
  lastRefreshError: null,
  createdAt: 0,
  updatedAt: 0,
};
function Probe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}</output>;
}
afterEach(() => {
  act(() => render(null, root));
  useAuthStore.setState({ verifiedUser: null });
});

describe('媒体库管理里的直播源', () => {
  const sources = (items: LiveSource[]) => vi.fn(async () => ({ items }));
  const pending = new Map<string, () => void>();
  const makeRuntime = (items: LiveSource[]) =>
    ({
      mediaApi: {
        preferenceScope: () => 'manager-test',
        libraries: vi.fn(async () => ({ items: [] })),
        liveSources: sources(items),
        liveSourceRefresh: vi.fn((id: string) => new Promise<void>((resolve) => pending.set(id, resolve))),
        liveSourceRemove: vi.fn(async () => undefined),
        request: vi.fn(async () => ({ items: [] })),
        businessSettingsRequest: vi.fn(async () => ({ groups: [] })),
      },
    }) as any;

  function mount(runtime: ReturnType<typeof makeRuntime>) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return act(async () => {
      render(
        <RuntimeContext.Provider value={runtime}>
          <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={['/media/video/settings/libraries']}>
              <Routes>
                <Route path="/media/:channel/settings/libraries" element={<MediaLibrariesPage />} />
                <Route path="/media/:channel/settings/libraries/new" element={<output>new</output>} />
              </Routes>
              <Probe />
            </MemoryRouter>
          </QueryClientProvider>
        </RuntimeContext.Provider>,
        root,
      );
    });
  }

  it('共用管理列表展示直播源，新建直播源进入统一的新建媒体库表单', async () => {
    useAuthStore.setState({ verifiedUser: { id: 'admin', username: 'admin', role: 'admin' } as any });
    await mount(makeRuntime([liveSource]));
    await vi.waitFor(() => expect(root.textContent).toContain('主源'));
    expect(root.textContent).toContain('473 个频道');
    // 直播源属于媒体库列表的一部分：不出现"还没有媒体库"的假空状态。
    expect(root.textContent).not.toContain('还没有媒体库');
    expect(root.querySelector('.media-library-list .media-library-row[data-kind="live"]')).toBeTruthy();
    const create = [...root.querySelectorAll('button')].find((node) => node.textContent?.includes('新建直播源'))!;
    await act(async () => create.click());
    expect(root.querySelector('[data-testid=location]')?.textContent).toBe('/media/live/settings/libraries/new');
  });

  it('立即刷新只作用于被点击的源，其他源不受影响仍可刷新', async () => {
    useAuthStore.setState({ verifiedUser: { id: 'admin', username: 'admin', role: 'admin' } as any });
    const second = { ...liveSource, id: 'src2', name: '备用源' };
    const runtime = makeRuntime([liveSource, second]);
    await mount(runtime);
    const refreshButtons = () =>
      [...root.querySelectorAll('button')].filter((node) => /立即刷新|刷新中…/.test(node.textContent ?? ''));
    await vi.waitFor(() => expect(refreshButtons()).toHaveLength(2));
    await act(async () => refreshButtons()[0]!.click());
    expect(runtime.mediaApi.liveSourceRefresh).toHaveBeenCalledTimes(1);
    expect(runtime.mediaApi.liveSourceRefresh).toHaveBeenCalledWith('src1');
    expect(refreshButtons()[0]!.textContent).toContain('刷新中…');
    expect((refreshButtons()[0] as HTMLButtonElement).disabled).toBe(true);
    // 另一张卡不受牵连：既不变「刷新中」，也不被禁用。
    expect(refreshButtons()[1]!.textContent).toContain('立即刷新');
    expect((refreshButtons()[1] as HTMLButtonElement).disabled).toBe(false);
    await act(async () => refreshButtons()[1]!.click());
    expect(runtime.mediaApi.liveSourceRefresh).toHaveBeenCalledWith('src2');
    await act(async () => {
      pending.get('src1')?.();
      pending.get('src2')?.();
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(refreshButtons().every((node) => node.textContent!.includes('立即刷新'))).toBe(true),
      );
    });
  });
});
