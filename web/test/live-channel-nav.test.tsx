// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { render } from '../src/shared/ui/render-root.ts';
import { ChannelSegments } from '../src/features/media/components/channel-navigation.tsx';

const root = document.createElement('div');
document.body.append(root);

afterEach(() => act(() => render(null, root)));

describe('channel segments', () => {
  it('列出四个频道并在当前频道标 aria-current', () => {
    act(() =>
      render(
        <MemoryRouter initialEntries={['/media/live']}>
          <ChannelSegments current="live" />
        </MemoryRouter>,
        root,
      ),
    );
    const links = Array.from(root.querySelectorAll('a'));
    const labels = links.map((el) => el.textContent);
    for (const label of ['影视', '音乐', '有声书', '直播']) expect(labels).toContain(label);
    const current = links.filter((el) => el.getAttribute('aria-current') === 'page');
    expect(current.map((el) => el.textContent)).toEqual(['直播']);
  });
});
