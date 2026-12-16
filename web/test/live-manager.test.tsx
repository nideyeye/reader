// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from '../src/shared/ui/render-root.ts';
import { LiveManager } from '../src/features/media/components/live-manager.tsx';
import { LiveSourceEditor, defaultLiveSourceUrl } from '../src/features/media/components/live-source-editor.tsx';
import type { LiveSource } from '../src/features/media/api/media-api.ts';

const root = document.createElement('div');
document.body.append(root);
afterEach(() => act(() => render(null, root)));
const button = (label: string) =>
  [...root.querySelectorAll('button')].find((node) => node.textContent!.includes(label))!;

const healthy: LiveSource = {
  id: 's1',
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
const broken: LiveSource = {
  ...healthy,
  id: 's2',
  name: '坏源',
  lastRefreshOk: false,
  lastRefreshError: 'upstream responded 403',
};

describe('LiveManager', () => {
  it('空状态给出新建直播源入口', async () => {
    const onCreate = vi.fn();
    await act(async () =>
      render(
        <LiveManager
          sources={[]}
          busy={false}
          onCreate={onCreate}
          onEdit={vi.fn()}
          onPermissions={vi.fn()}
          onRefresh={vi.fn()}
          onRemove={vi.fn()}
        />,
        root,
      ),
    );
    expect(root.textContent).toContain('还没有直播源');
    await act(async () => button('新建直播源').click());
    expect(onCreate).toHaveBeenCalled();
  });

  it('卡片显示频道数与最近刷新时间，⋯菜单可编辑', async () => {
    const onEdit = vi.fn();
    await act(async () =>
      render(
        <LiveManager
          sources={[healthy]}
          busy={false}
          onCreate={vi.fn()}
          onEdit={onEdit}
          onPermissions={vi.fn()}
          onRefresh={vi.fn()}
          onRemove={vi.fn()}
        />,
        root,
      ),
    );
    expect(root.textContent).toContain('473 个频道');
    expect(root.textContent).toContain('1 个直播源');
    await act(async () => root.querySelector<HTMLButtonElement>('[aria-label="直播源操作 主源"]')!.click());
    await act(async () => button('编辑直播源').click());
    expect(onEdit).toHaveBeenCalledWith(healthy);
  });

  it('失败源显示警示与立即刷新', async () => {
    const onRefresh = vi.fn();
    await act(async () =>
      render(
        <LiveManager
          sources={[broken]}
          busy={false}
          onCreate={vi.fn()}
          onEdit={vi.fn()}
          onPermissions={vi.fn()}
          onRefresh={onRefresh}
          onRemove={vi.fn()}
        />,
        root,
      ),
    );
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('403');
    await act(async () => button('立即刷新').click());
    expect(onRefresh).toHaveBeenCalledWith(broken);
  });

  it('只有刷新中的卡片显示刷新中，其余卡仍可各自刷新', async () => {
    const onRefresh = vi.fn();
    await act(async () =>
      render(
        <LiveManager
          sources={[healthy, broken]}
          busy={false}
          refreshingIds={new Set(['s1'])}
          onCreate={vi.fn()}
          onEdit={vi.fn()}
          onPermissions={vi.fn()}
          onRefresh={onRefresh}
          onRemove={vi.fn()}
        />,
        root,
      ),
    );
    const buttons = [...root.querySelectorAll('button')].filter((node) =>
      /立即刷新|刷新中…/.test(node.textContent ?? ''),
    );
    expect(buttons).toHaveLength(2);
    expect(buttons[0]!.textContent).toContain('刷新中…');
    expect((buttons[0] as HTMLButtonElement).disabled).toBe(true);
    expect(buttons[1]!.textContent).toContain('立即刷新');
    expect((buttons[1] as HTMLButtonElement).disabled).toBe(false);
    await act(async () => buttons[1]!.click());
    expect(onRefresh).toHaveBeenCalledWith(broken);
  });

  it('删除需要确认', async () => {
    const onRemove = vi.fn();
    await act(async () =>
      render(
        <LiveManager
          sources={[healthy]}
          busy={false}
          onCreate={vi.fn()}
          onEdit={vi.fn()}
          onPermissions={vi.fn()}
          onRefresh={vi.fn()}
          onRemove={onRemove}
        />,
        root,
      ),
    );
    await act(async () => root.querySelector<HTMLButtonElement>('[aria-label="直播源操作 主源"]')!.click());
    await act(async () => button('删除直播源').click());
    expect(onRemove).not.toHaveBeenCalled();
    await act(async () => button('确认删除').click());
    expect(onRemove).toHaveBeenCalledWith(healthy);
  });
});

describe('LiveSourceEditor', () => {
  it('URL 必填，空提交不调用保存；新建时预填默认订阅地址', async () => {
    const onSubmit = vi.fn();
    await act(async () =>
      render(<LiveSourceEditor initial={null} busy={false} error="" onSubmit={onSubmit} onCancel={vi.fn()} />, root),
    );
    const url = root.querySelector<HTMLInputElement>('input[type="url"]')!;
    expect(url.value).toBe(defaultLiveSourceUrl);
    // 清空地址后提交：必填校验拦住，不触发保存。
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(url, '');
      url.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      (root.querySelector('form')! as HTMLFormElement).requestSubmit();
    });
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(url, 'https://mirror.example.com/list.m3u8');
      url.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      (root.querySelector('form')! as HTMLFormElement).requestSubmit();
    });
    expect(onSubmit).toHaveBeenCalledWith({ name: '', url: 'https://mirror.example.com/list.m3u8' });
  });
});
