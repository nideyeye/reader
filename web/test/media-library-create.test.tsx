import { render } from '../src/shared/ui/render-root.ts';
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act } from 'react';

import { MediaLibraryCreate } from '../src/features/media/components/library-create.tsx';
import type { MediaApi } from '../src/features/media/api/media-api.ts';
import { defaultLiveSourceUrl } from '../src/features/media/components/live-source-editor.tsx';

const root = document.createElement('div');
document.body.append(root);
const library = { id: 'new-lib', name: '新音乐', kind: 'music', access: 'restricted' };
afterEach(() => act(() => render(null, root)));
const button = (name: string) => [...root.querySelectorAll('button')].find((item) => item.textContent === name)!;
async function submit() {
  await act(async () => {
    root.querySelector<HTMLInputElement>('[name=name]')!.value = '新音乐';
    root.querySelector<HTMLInputElement>('[name=root]')!.value = '/music';
    root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await vi.waitFor(() => expect(root.querySelector('[role=alert]')).not.toBeNull());
}

it('reuses the request id after losing a creation response and changes it for a changed form', async () => {
  const request = vi.fn().mockRejectedValue(new Error('response lost'));
  await act(async () =>
    render(
      <MediaLibraryCreate
        api={{ request } as unknown as MediaApi}
        channel="music"
        disabled={false}
        onCreated={() => {}}
        onJobs={async () => {}}
      />,
      root,
    ),
  );
  await submit();
  const first = request.mock.calls[0]![2].requestId;
  await submit();
  expect(request.mock.calls[1]![2].requestId).toBe(first);
  await act(async () => {
    root.querySelector<HTMLInputElement>('[name=name]')!.value = '另一个库';
    root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
  expect(request.mock.calls[2]![2].requestId).not.toBe(first);
});

it('retains the created library and retries only scanning after a scan request fails', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(library)
    .mockRejectedValueOnce(new Error('扫描请求失败'))
    .mockResolvedValue({});
  const onCreated = vi.fn(),
    onJobs = vi.fn(async () => {});
  await act(async () =>
    render(
      <MediaLibraryCreate
        api={{ request } as unknown as MediaApi}
        channel="music"
        disabled={false}
        onCreated={onCreated}
        onJobs={onJobs}
      />,
      root,
    ),
  );
  await submit();
  expect(onCreated).toHaveBeenCalledTimes(1);
  expect(root.querySelector('form')).toBeNull();
  expect(root.textContent).toContain('已创建');
  await act(async () => button('启动此库扫描').click());
  await vi.waitFor(() => expect(onJobs).toHaveBeenCalledWith('new-lib'));
  expect(request.mock.calls.map((call) => call[0])).toEqual([
    'libraries',
    'libraries/new-lib/scan',
    'libraries/new-lib/scan',
  ]);
});

it('retries reading jobs without recreating or rescanning after a confirmed scan submission', async () => {
  const request = vi.fn().mockResolvedValueOnce(library).mockResolvedValue({});
  const onJobs = vi.fn().mockRejectedValueOnce(new Error('任务读取失败')).mockResolvedValue(undefined);
  await act(async () =>
    render(
      <MediaLibraryCreate
        api={{ request } as unknown as MediaApi}
        channel="music"
        disabled={false}
        onCreated={() => {}}
        onJobs={onJobs}
      />,
      root,
    ),
  );
  await submit();
  expect(root.textContent).toContain('扫描请求已提交');
  expect(button('启动此库扫描')).toBeUndefined();
  await act(async () => button('查看此库任务').click());
  await vi.waitFor(() => expect(onJobs).toHaveBeenCalledTimes(2));
  expect(request.mock.calls.map((call) => call[0])).toEqual(['libraries', 'libraries/new-lib/scan']);
});

it('creates an OpenList library with its remote directory and credentials', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce({ ...library, storage: 'openlist' })
    .mockResolvedValue({});
  await act(async () =>
    render(
      <MediaLibraryCreate
        api={{ request } as unknown as MediaApi}
        channel="video"
        disabled={false}
        onCreated={() => {}}
        onJobs={async () => {}}
      />,
      root,
    ),
  );
  await act(async () => {
    const source = root.querySelector<HTMLSelectElement>('select[aria-label="接入方式"]')!;
    source.value = 'openlist';
    source.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await act(async () => {
    for (const [name, value] of Object.entries({
      name: '云端影视',
      root: '/影视/电影',
      baseUrl: 'https://openlist.example.com',
      token: 'private-token',
      password: 'directory-password',
    }))
      root.querySelector<HTMLInputElement>(`input[name=${name}]`)!.value = value;
    root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  expect(request.mock.calls[0]).toEqual([
    'libraries',
    'POST',
    expect.objectContaining({
      name: '云端影视',
      kind: 'video',
      storage: 'openlist',
      root: '/影视/电影',
      access: 'restricted',
      openlist: { baseUrl: 'https://openlist.example.com', token: 'private-token', password: 'directory-password' },
    }),
    expect.any(AbortSignal),
  ]);
  expect(request.mock.calls[1]![0]).toBe('libraries/new-lib/scan');
});

it('drops OpenList-only fields when switching back to a local library', async () => {
  const request = vi.fn().mockRejectedValue(new Error('response lost'));
  await act(async () =>
    render(
      <MediaLibraryCreate
        api={{ request } as unknown as MediaApi}
        channel="music"
        disabled={false}
        onCreated={() => {}}
        onJobs={async () => {}}
      />,
      root,
    ),
  );
  const change = async (value: string) =>
    act(async () => {
      const source = root.querySelector<HTMLSelectElement>('select[aria-label="接入方式"]')!;
      source.value = value;
      source.dispatchEvent(new Event('change', { bubbles: true }));
    });
  await change('openlist');
  expect(root.querySelector('input[name=token]')).not.toBeNull();
  await change('local');
  expect(root.querySelector('input[name=token]')).toBeNull();
  await submit();
  expect(request.mock.calls[0]![2].storage).toBe('local');
  expect(request.mock.calls[0]![2]).not.toHaveProperty('openlist');
});

it('选择直播内容类型时接入方式变为 URL 地址并创建直播源', async () => {
  const liveSource = {
    id: 'src1',
    name: '国内直播',
    url: 'https://example.com/cn_all.m3u8',
    access: 'restricted',
    channelCount: 473,
    lastRefreshAt: 1,
    lastRefreshOk: true,
    lastRefreshError: null,
    createdAt: 0,
    updatedAt: 0,
  };
  const liveSourceCreate = vi.fn().mockResolvedValue(liveSource);
  const request = vi.fn();
  const onLiveCreated = vi.fn();
  await act(async () =>
    render(
      <MediaLibraryCreate
        api={{ request, liveSourceCreate } as unknown as MediaApi}
        channel="video"
        disabled={false}
        onCreated={() => {}}
        onJobs={async () => {}}
        onLiveCreated={onLiveCreated}
      />,
      root,
    ),
  );
  const changeKind = (value: string) =>
    act(async () => {
      const kind = root.querySelector<HTMLSelectElement>('select[aria-label="内容类型"]')!;
      kind.value = value;
      kind.dispatchEvent(new Event('change', { bubbles: true }));
    });
  await changeKind('live');
  const storage = root.querySelector<HTMLSelectElement>('select[aria-label="接入方式"]')!;
  expect([...storage.options].map((option) => option.textContent)).toEqual(['URL 地址']);
  expect(root.querySelector('[name=root]')).toBeNull();
  const url = root.querySelector<HTMLInputElement>('input[name=url]')!;
  expect(url.value).toBe(defaultLiveSourceUrl);
  await changeKind('video');
  expect(
    [...root.querySelectorAll<HTMLOptionElement>('select[aria-label="接入方式"] option')].map((o) => o.textContent),
  ).toEqual(['服务器目录', 'OpenList']);
  expect(root.querySelector('input[name=root]')).not.toBeNull();
  expect(root.querySelector('input[name=url]')).toBeNull();
  await changeKind('live');
  await act(async () => {
    root.querySelector<HTMLInputElement>('[name=name]')!.value = '国内直播';
    const input = root.querySelector<HTMLInputElement>('input[name=url]')!;
    input.value = 'https://example.com/cn_all.m3u8';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await vi.waitFor(() => expect(liveSourceCreate).toHaveBeenCalled());
  expect(liveSourceCreate).toHaveBeenCalledWith({
    name: '国内直播',
    url: 'https://example.com/cn_all.m3u8',
    access: 'restricted',
  });
  expect(request).not.toHaveBeenCalled();
  expect(onLiveCreated).toHaveBeenCalledWith(liveSource);
  const status = root.querySelector('[role=status]')?.textContent ?? '';
  expect(status).toContain('国内直播');
  expect(status).toContain('473 个频道');
});

it('直播订阅地址必须是 http(s)，校验失败不调用创建', async () => {
  const liveSourceCreate = vi.fn();
  await act(async () =>
    render(
      <MediaLibraryCreate
        api={{ request: vi.fn(), liveSourceCreate } as unknown as MediaApi}
        channel="video"
        disabled={false}
        onCreated={() => {}}
        onJobs={async () => {}}
      />,
      root,
    ),
  );
  await act(async () => {
    const kind = root.querySelector<HTMLSelectElement>('select[aria-label="内容类型"]')!;
    kind.value = 'live';
    kind.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await act(async () => {
    root.querySelector<HTMLInputElement>('[name=name]')!.value = '坏地址';
    const input = root.querySelector<HTMLInputElement>('input[name=url]')!;
    input.value = 'ftp://example.com/cn_all.m3u8';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await vi.waitFor(() => expect(root.querySelector('[role=alert]')).not.toBeNull());
  expect(root.querySelector('[role=alert]')?.textContent).toContain('http');
  expect(liveSourceCreate).not.toHaveBeenCalled();
});

it('直播源首次刷新失败仍提示已创建并给出失败原因', async () => {
  const liveSourceCreate = vi.fn().mockResolvedValue({
    id: 'src2',
    name: '国内直播',
    url: 'https://example.com/cn_all.m3u8',
    access: 'all',
    channelCount: 0,
    lastRefreshAt: 1,
    lastRefreshOk: false,
    lastRefreshError: 'upstream responded 403',
    createdAt: 0,
    updatedAt: 0,
  });
  await act(async () =>
    render(
      <MediaLibraryCreate
        api={{ request: vi.fn(), liveSourceCreate } as unknown as MediaApi}
        channel="live"
        disabled={false}
        onCreated={() => {}}
        onJobs={async () => {}}
      />,
      root,
    ),
  );
  await act(async () => {
    root.querySelector<HTMLInputElement>('[name=name]')!.value = '国内直播';
    root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await vi.waitFor(() => expect(root.querySelector('[role=status]')?.textContent).toContain('403'));
  const status = root.querySelector('[role=status]')?.textContent ?? '';
  expect(status).toContain('已创建');
  expect(status).toContain('首次刷新失败');
});
