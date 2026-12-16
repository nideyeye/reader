# 直播源二级页面 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/media/live` 变为直播源选择页，选择后进入 `/media/live/:sourceId` 的该源频道页。

**Architecture:** 纯 web 改动。新 `LiveSourcesPage` 承接 `/media/live`；现有 `LiveChannelsPage` 挂到新路由 `live/:sourceId` 并按源过滤（`liveChannelsQuery` 加 sourceId 参数）。服务端 `GET /live/channels?sourceId` 与 `GET /live/sources` 已支持，零后端改动。

**Tech Stack:** React 19 + react-router（hash 路由）+ TanStack Query；测试 Vitest（jsdom）。

**Spec:** `docs/superpowers/specs/2026-12-16-live-source-two-level-design.md`

## Global Constraints

- 仅改 `web/src/**` 与 `web/test/**`；不碰 server / android。
- **不碰用户未提交的 WIP 文件**（工作区已有改动）：`server/src/media/live/sources.ts`、`server/test/live-*.test.ts`、`web/src/features/media/components/{live-manager,library-create,video-controls}.tsx`、`web/src/features/media/services/player.ts`、`web/src/features/media/styles/{presentation,v2}.css`、`web/src/styles/glass.css`、`web/test/media-video-states.test.tsx`。
- 无新依赖、无新 CSS：复用 `media-grid` / `media-tile` / `media-tabs` / `media-empty` / `media-cover`。
- 中文文案；链接一律 react-router `Link`/`navigate`（hash 路由，不写裸 `<a href>`）。
- Prettier：单引号，行宽 120。
- 频道页播放流不变：点频道 → `runtime.mediaApi.livePlay(id)` → `navigate('/media/live/player', { replace: true })`。
- 懒加载新页面走 `app/router/lazy-pages.tsx` 的 deferred 模式（照抄 LiveChannelsPage 三行）。

## Review Focus

| 输入/故障 | 期望 | 测试归属 |
|---|---|---|
| `/media/live/{history,queue,favorites,player,settings/*}` 被新动态路由吞掉 | 仍路由到原页面（平分先声明者胜） | Task 1 `matchRoutes` 断言 |
| 未知/已删 sourceId 深链 | 重定向回 `/media/live`，不是空白死胡同 | Task 2 |
| 源存在但 0 频道 | 空态文案「直播源还没有频道…」 | Task 2 |
| `liveSources` 请求失败但 channels 可用 | 页面照常渲染频道，不误重定向 | Task 2 |
| 单源 / 刷新失败的源卡片 | 不自动跳过；卡片 `small` 显示「N 个频道 · 刷新失败」 | Task 1 |

---

### Task 1: 直播源选择页 + 二级路由

**Files:**
- Create: `web/src/features/media/pages/LiveSourcesPage.tsx`
- Modify: `web/src/app/router/routes.tsx`、`web/src/app/router/lazy-pages.tsx`
- Test: `web/test/live-sources-page.test.tsx`（新建）

**Interfaces:**
- Consumes: `liveSourcesQuery(runtime)`（`web/src/features/media/queries/media.queries.ts:49`，返回 `{ items: LiveSource[] }`）；`MediaPageFrame`。
- Produces: 路由 `/media/live` → `LiveSourcesPage`；`/media/live/:sourceId` → `LiveChannelsPage`；`lazy-pages.tsx` 导出 `LiveSourcesPage` 组件。

过渡态说明：本任务后频道页仍未按源过滤（Task 2 做），属已知的提交间状态。

- [ ] **Step 1: 写失败测试 `web/test/live-sources-page.test.tsx`**

```tsx
// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '../src/shared/ui/render-root.ts';
import { RuntimeContext } from '../src/app/providers/runtime-context.tsx';
import { LiveSourcesPage } from '../src/features/media/pages/LiveSourcesPage.tsx';
import { matchRoutes } from 'react-router-dom';
import { routes } from '../src/app/router/routes.tsx';

// fixture：完整 LiveSource 形状
const source = (over: Partial<LiveSource> = {}) => ({ id: 's1', name: '聚合源', url: 'https://example.com/cn.m3u8', access: 'all', channelCount: 282, lastRefreshAt: 1, lastRefreshOk: true, lastRefreshError: null, createdAt: 0, updatedAt: 0, ...over });
```

用例（复用 live-channels-page.test.tsx 的 mount/settle 骨架，`runtime.mediaApi` 只 mock `liveSources` + `preferenceScope`）：

1. 渲染源卡片：两个源（其一 `channelCount: 0, lastRefreshOk: false`）→ `.media-grid .media-tile` 2 个；文本含 `聚合源`、`282 个频道`、`0 个频道 · 刷新失败`；无 img（源无 logo，走首字磁贴）。
2. 点击源卡片 → location 为 `/media/live/s1`。
3. `liveSources` 返回 `{ items: [] }` → `.media-empty` 文案「还没有可用的直播源，先在直播源管理里添加。」。
4. `liveSources` reject → 「直播源加载失败，下拉重试。」。
5. 路由优先级（不渲染，纯 `matchRoutes`）：

```ts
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
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd web && npx vitest run test/live-sources-page.test.tsx`
Expected: FAIL（`LiveSourcesPage.tsx` 模块不存在 / matchRoutes 命中 `live` 而非 `live/:sourceId`）。

- [ ] **Step 3: 实现**

`LiveSourcesPage.tsx`：`useQuery(liveSourcesQuery(runtime))` + `useNavigate`；`<MediaPageFrame title="直播" className="media-catalog-page">`；源卡片为 `<button className="media-tile">`（结构照抄 `live-channel-grid.tsx`：`media-cover` 首字降级 + `<strong title={name}>`），外加 `<small>{channelCount} 个频道{lastRefreshOk === false ? ' · 刷新失败' : ''}</small>`；点击 `navigate(\`/media/live/${source.id}\`)`。空态/错误态用 `p.media-empty.muted`（文案见测试）。

`lazy-pages.tsx`：照抄 LiveChannelsPage 的三行（import 工厂 → `deferred(…, 'LiveSourcesPage')` → 导出 wrapper 组件）。

`routes.tsx`：`{ path: 'live', element: <LiveSourcesPage /> }` 保持在原位置（`:channel/:category?` 之前），紧随其后加 `{ path: 'live/:sourceId', element: <LiveChannelsPage /> }`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd web && npx vitest run test/live-sources-page.test.tsx`
Expected: PASS（5 个用例全绿）。

- [ ] **Step 5: Commit**

```bash
git add web/src/features/media/pages/LiveSourcesPage.tsx web/test/live-sources-page.test.tsx web/src/app/router/routes.tsx web/src/app/router/lazy-pages.tsx
git commit -m "feat(media): add live source picker entry page"
```

### Task 2: 频道页按源过滤

**Files:**
- Modify: `web/src/features/media/queries/media.queries.ts`、`web/src/features/media/pages/LiveChannelsPage.tsx`
- Test: `web/test/live-channels-page.test.tsx`

**Interfaces:**
- Produces: `liveChannelsQuery(runtime: AppRuntime, sourceId: string, group?: string)`（queryKey `[...scope(runtime), 'live', sourceId, group ?? '']`，queryFn 传 `{ sourceId, ...(group ? { group } : {}) }`）；`LiveChannelsPage` 从 `useParams()` 读 `sourceId`。
- Consumes: `liveSourcesQuery`（源名校验 + 标题）；`Navigate`（未知 id 重定向）。

- [ ] **Step 1: 改写测试 `web/test/live-channels-page.test.tsx`**

改动点（保持 mount/settle/Probe 骨架）：

- runtime mock 增加 `liveSources`（返回上面的 `source()` fixture，name `聚合源`）。
- 挂载路由改为 `/media/live/:sourceId`、`/media/live`（stub `<div data-testid="picker" />`）、`/media/live/player`（stub）。
- 用例：
  1. 按源过滤渲染：mount `/media/live/s1` → `liveChannels.mock.calls[0][0]` `toMatchObject({ sourceId: 's1' })`；磁贴渲染如旧；`h1` 文本为 `聚合源`；tabs 行首有 `‹ 聚合源` 链接且 `href` 以 `#/media/live` 结尾（无 query）。
  2. 点击频道请求 play 并跳到播放页（原用例，改挂载路径）。
  3. 分组过滤带源路径：点 `卫视频道` 标签 → location 为 `/media/live/s1?group=%E5%8D%AB%E8%A7%86%E9%A2%91%E9%81%93`。
  4. 未知 sourceId：mount `/media/live/bogus` → location 变为 `/media/live`（settle 等待重定向）。
  5. 源无频道：`liveChannels` 返回 `{ items: [], groups: [] }` → `.media-empty` 文案「直播源还没有频道，先在直播源管理里刷新。」。
  6. `liveSources` reject（一次）→ 磁贴照常渲染、location 停留在 `/media/live/s1`（不误重定向）。
  7. 点播失败给错误提示（原用例，改挂载路径）。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd web && npx vitest run test/live-channels-page.test.tsx`
Expected: FAIL（页面未读 sourceId，断言 sourceId 传参 / h1 / 重定向均不过）。

- [ ] **Step 3: 实现**

`media.queries.ts`：`liveChannelsQuery` 签名改为 `(runtime, sourceId, group?)`（见 Interfaces）。

`LiveChannelsPage.tsx`：

- `const { sourceId = '' } = useParams();`
- `const sources = useQuery(liveSourcesQuery(runtime)); const source = sources.data?.items.find((item) => item.id === sourceId);`
- 所有 hooks 之后：`if (sources.data && !source) return <Navigate to="/media/live" replace />;`（源未加载/加载失败时不重定向）。
- `useLive` 改为 `useQuery(liveChannelsQuery(runtime, sourceId, group))`。
- tabs nav 在 `source` 存在时始终渲染，行首加 `<Link className="media-tab-link" to="/media/live">‹ {source.name}</Link>`；「全部」/分组链接改为 `/media/live/${sourceId}`（与 `?group=` 组合）。分组标签本身仍只在 `groups.length > 1` 时渲染。
- `<MediaPageFrame title={source?.name ?? '直播'} …>`（catalog 页 title 是隐藏 h1）。
- play 流与错误处理不动。

- [ ] **Step 4: 跑测试 + 全量校验**

Run: `cd web && npx vitest run test/live-channels-page.test.tsx test/live-sources-page.test.tsx`
Expected: PASS。Run: `npm run typecheck --prefix web && npm test --prefix web`
Expected: 全绿。

- [ ] **Step 5: Commit**

```bash
git add web/src/features/media/queries/media.queries.ts web/src/features/media/pages/LiveChannelsPage.tsx web/test/live-channels-page.test.tsx
git commit -m "feat(media): scope live channels page to selected source"
```
