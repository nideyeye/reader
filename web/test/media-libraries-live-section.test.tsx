// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '../src/shared/ui/render-root.ts';
import { RuntimeContext } from '../src/app/providers/runtime-context.tsx';
import { MediaLibrariesPage } from '../src/features/media/pages/MediaLibrariesPage.tsx';
import { useAuthStore } from '../src/shared/stores/auth.store.ts';

const root = document.createElement('div');
document.body.append(root);
const liveSource = {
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
const runtime = {
  mediaApi: {
    preferenceScope: () => 'manager-test',
    libraries: vi.fn(async () => ({ items: [] })),
    liveSources: vi.fn(async () => ({ items: [liveSource] })),
    request: vi.fn(async () => ({ items: [] })),
    businessSettingsRequest: vi.fn(async () => ({ groups: [] })),
  },
} as any;
function Probe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}</output>;
}
afterEach(() => {
  act(() => render(null, root));
  useAuthStore.setState({ verifiedUser: null });
});

describe('媒体库管理里的直播源', () => {
  it('共用管理列表展示直播源，新建直播源进入统一的新建媒体库表单', async () => {
    useAuthStore.setState({ verifiedUser: { id: 'admin', username: 'admin', role: 'admin' } as any });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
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
    await vi.waitFor(() => expect(root.textContent).toContain('主源'));
    expect(root.textContent).toContain('473 个频道');
    const create = [...root.querySelectorAll('button')].find((node) => node.textContent?.includes('新建直播源'))!;
    await act(async () => create.click());
    expect(root.querySelector('[data-testid=location]')?.textContent).toBe('/media/live/settings/libraries/new');
  });
});
