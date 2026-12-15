# 直播频道（Live TV）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 影音区新增「直播」频道：管理员配置 m3u 订阅，用户按分组浏览频道，web 端经服务端清单改写代理播放 HLS。

**Architecture:** 服务端在 media.db 加独立 `live_*` 表与 `media/live/` 服务（解析/刷新/票据会话），路由挂 `/api/v1/media/live/*` 与 `/api/v1/media/streams/live/*`；web 加第四个频道（导航/路由/频道色 token）、直播页、播放器引擎判定（hls.js→原生 HLS→错误卡）与直播源管理页（复用 manager.css）。

**Tech Stack:** Node 22 + Fastify + node:sqlite（server）；React 19 + Vite(es2020) + React Query + hls.js（web，唯一新依赖）。

**Spec:** `docs/superpowers/specs/2026-12-15-live-tv-channel-design.md`（实测数据与取舍都在 spec 里，先读它）。

## Global Constraints

- media.db schema 只能增量：`CREATE TABLE IF NOT EXISTS`、加列带默认值，不改现有表。
- 直播流地址必须以 `/api/v1/media/streams/live/` 开头（Android 上游契约 + `web/src/features/media/api/media-api.ts` L256 同源校验）。
- 票据：`randomBytes(32).toString('base64url')`（长度落在流路由 schema 40–100 内）、只存哈希、TTL 6 小时（`SESSION_TTL` 同 `playback.ts`）、会话带 `auth_version`，改密码/登出失效。
- 刷新频道：单事务 delete+insert 重建 `live_channels`；刷新失败保留上次数据，错误写 `live_sources.last_refresh_*`。
- 代理 seg 端点：HMAC 签名（key=session token）+ scheme 白名单 `http/https`，拒绝其他一律 403。
- web 基线 `es2020`：禁用 `:has()`、container queries、`Array.at`、`Object.hasOwn`、`AbortSignal.timeout`、WebCodecs、ManagedMediaSource。
- 新 CSS 的 `:hover` 必须包在 `@media (hover: hover) and (pointer: fine)`（`web/test/design-tokens.test.ts` 强制）；颜色只能是 token；图标只能加进 `web/src/ui/icon.tsx` 的 `ICONS`。
- 频道色 `--color-ch-live/-soft/-text`（红橙系）加入 `web/src/styles/theme-tokens.css` 全部 4 个主题块，对比度由 `web/test/theme-tokens.test.ts` 守。
- 界面文案中文：频道「直播」、按钮「立即刷新」「点击播放」、错误卡「当前浏览器内核不支持网页直播播放」。
- 提交走 Conventional Commits（`feat(media): …` / `test(media): …`），每任务至少一提交。

## Review Focus

1. 畸形清单行（`##EXT-X-VERSION`、无名字的 URL 行）→ 解析跳过坏行不抛错。→ Task 1 步骤 1。
2. seg 开放代理/SSRF（伪造 `u=` 指向内网、非 http scheme、错签名）→ 403。→ Task 3 步骤 1。
3. 死链/慢源 → 服务端 502 `LIVE_UPSTREAM_UNAVAILABLE`；web 端 10 秒无起播超时 → 错误卡 + 换台，界面不挂。→ Task 3 / Task 5。
4. 无 MSE 且无原生 HLS 的内核 → 判定 `none`，不加载 hls.js，错误卡；浏览/管理页不受影响。→ Task 5 步骤 1。
5. 撤权后已开播用户 → `onSend` 1 秒重验对 `/streams/live/` 生效断流；`auth_version` 变更使票据失效。→ Task 2 / Task 3。

---

### Task 1: 服务端 — 清单解析 + 直播源存储

**Files:**
- Create: `server/src/media/live/playlist.ts`
- Create: `server/src/media/live/sources.ts`
- Test: `server/test/live-playlist.test.ts`
- Test: `server/test/live-sources.test.ts`

**Interfaces:**
- Consumes: `MediaActor`（`{ id: string; role: 'admin' | 'member' }`，与 `media/libraries.ts` 同形）、`MediaDatabase`（`server/src/media/read-database.ts`）、`AppError/badRequest/notFound`（`server/src/lib/errors.ts`）。
- Produces:
  - `parsePlaylist(text: string): LiveChannelDraft[]`；`interface LiveChannelDraft { name: string; url: string; group: string; logo: string | null; responseMs: number | null }`
  - `class LiveSources { constructor(db: MediaDatabase, accounts = new DatabaseMediaAccounts(db)) }` 方法：`list(actor): LiveSource[]`、`get(actor, id): LiveSource`、`create(actor, input: CreateLiveSource): Promise<LiveSource>`、`update(actor, id, patch: { name?: string; url?: string }): LiveSource`、`remove(actor, id): void`、`setAccess(actor, id, access: 'all'|'restricted', userIds: string[]): void`、`refresh(actor, id): Promise<{ channelCount: number }>`、`channels(actor, q: { sourceId?: string; group?: string }): { items: LiveChannel[]; groups: string[] }`
  - `interface LiveSource { id; name; url; access: 'all'|'restricted'; channelCount: number; lastRefreshAt: number | null; lastRefreshOk: boolean | null; lastRefreshError: string | null; createdAt; updatedAt }`
  - `interface LiveChannel { id; sourceId; name; group; logo: string | null; responseMs: number | null }`
  - `interface CreateLiveSource { name: string; url: string; access: 'all'|'restricted' }`
- 表：`live_sources(id, name, url, access CHECK IN('all','restricted'), last_refresh_at, last_refresh_ok, last_refresh_error, channel_count INTEGER DEFAULT 0, created_at, updated_at)`、`live_source_users(source_id, user_id, PK(source_id,user_id))`、`live_channels(id, source_id REFERENCES live_sources ON DELETE CASCADE, name, url, "group", logo, response_ms, position)`、`live_channels_source` 索引。

- [ ] **Step 1: 写失败测试 `server/test/live-playlist.test.ts`**

用 `node:test` + `assert`（server 侧现有测试跑法）。用例：`解析 EXTINF 提取名称分组台标与 response-time`；`容忍坏行（## 开头、无名字行、空行）`；`无 group-title 归"其他"`；`按 URL 去重`；`解析纯文本"名称,URL"格式`。fixture 直接内联在测试里（从 spec 的实测样例取两行：`#EXTINF:-1 tvg-logo="https://gitee.com/x/CCTV1.png" group-title="央视频道" response-time="120ms",CCTV1` + `http://…/G_CCTV-1-HQ.m3u8`）。

- [ ] **Step 2: 跑测试确认失败** — `cd server && npx tsx --test test/live-playlist.test.ts`，预期 FAIL（模块不存在）。

- [ ] **Step 3: 实现 `playlist.ts`** — 导出 `parsePlaylist`。逐行扫：`#EXTINF` 行抓 `tvg-logo`、`group-title`、`response-time`（正则 `(\w[\w-]*)="([^"]*)"`）与逗号后的台名；紧随的 URL 行产出一条；`##` 开头行跳过；无 `#EXTINF` 的 URL 行按「上一行名，缺省用 URL 末段」处理（纯文本 `名称,URL` 行按首个逗号切）；`group` 缺省 `'其他'`；`Set` 按 URL 去重。

- [ ] **Step 4: 跑测试确认通过** — 同 Step 2，预期 PASS。

- [ ] **Step 5: 写失败测试 `server/test/live-sources.test.ts`** — 参考 `server/test/media-api.test.ts` 建 `MediaDatabase` 的方式（读该文件开头即可）。用例：`管理员创建源后 list 可见、成员不可见`；`refresh 拉取 fixture m3u（注入 fetch：constructor 加可选参数 `fetcher: typeof fetch = fetch`，测试传 stub 返回 playlist 测试的清单文本）单事务重建频道并更新 channel_count/last_refresh_*`；`refresh 失败保留旧频道并写 last_refresh_error`；`channels 按 access 过滤且 response_ms 升序、groups 去重有序`；`setAccess 指定用户后该成员可见`；`非管理员写操作抛 ADMIN_REQUIRED`。

- [ ] **Step 6: 跑测试确认失败** — `cd server && npx tsx --test test/live-sources.test.ts`，预期 FAIL。

- [ ] **Step 7: 实现 `sources.ts`** — 类签名见 Interfaces。SQL/权限过滤照抄 `media/libraries.ts` 的 `list/accessible/setAccess` 形状（把 `media_library_users` 换成 `live_source_users`）。`refresh`：`get` 源 → `fetcher(url)`（10 秒 AbortSignal.timeout 不用，用 `AbortController`+`setTimeout`）→ `parsePlaylist` → 单事务 `DELETE FROM live_channels WHERE source_id=?` + 批量 INSERT（position 按序）→ 更新状态列。`create` 校验：name 1–200 字符、url `^https?://`、access 枚举，坏则 `badRequest('invalid live source configuration')`。

- [ ] **Step 8: 跑测试确认通过**。再跑 `cd server && npx tsx --test test/live-playlist.test.ts test/live-sources.test.ts` 全绿。

- [ ] **Step 9: Commit** — `git add server/src/media/live/ server/test/live-playlist.test.ts server/test/live-sources.test.ts && git commit -m "feat(media): live source storage and m3u playlist parser"`

### Task 2: 服务端 — 直播票据会话

**Files:**
- Create: `server/src/media/live/playback.ts`
- Test: `server/test/live-playback.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `LiveSources`（取频道与 access 校验）、`DatabaseMediaAccounts`（`users.auth_version`、`media_enabled`）。
- Produces:
  - `class LivePlayback { constructor(db: MediaDatabase, sources: LiveSources, accounts = new DatabaseMediaAccounts(db)) }`
  - `create(actor: MediaActor, channelId: string): LiveSessionView`；`authorizeStream(sessionId: string, ticket: string): { session: SessionRow; channel: ChannelRow }`
  - `interface LiveSessionView { id: string; partId: string /* 'live:'+channelId */; itemId?: undefined; streamUrl: string; contentType: 'application/vnd.apple.mpegurl'; expiresAt: number; position: 0; start: 0; end: null; revision: 0; live: true }`
  - `streamUrl = '/api/v1/media/streams/live/' + id + '?ticket=' + token`；TTL 6h（`const SESSION_TTL = 6 * 60 * 60 * 1000`）；token 哈希照抄 `media/playback.ts` 的 `hash()` 实现（读该文件）。
- 表：`live_sessions(id TEXT PRIMARY KEY, channel_id REFERENCES live_channels ON DELETE CASCADE, user_id REFERENCES users ON DELETE CASCADE, token_hash TEXT NOT NULL UNIQUE, auth_version INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)` + `live_sessions_expiry` 索引。

- [ ] **Step 1: 写失败测试 `server/test/live-playback.test.ts`** — 用例：`创建会话返回 Playback 同形对象且 streamUrl 前缀为 /api/v1/media/streams/live/`；`authorizeStream 正确票据通过并返回频道`；`错票据抛 403`；`过期会话抛 404`；`auth_version 升级后票据失效`；`media_enabled=0 用户创建被拒`；`对 restricted 源无权限的成员 create 抛 404`。

- [ ] **Step 2: 跑测试确认失败** — `cd server && npx tsx --test test/live-playback.test.ts`。

- [ ] **Step 3: 实现 `playback.ts`** — `create`：`sources.channels` 层面校验（直接查 `live_channels` + `LiveSources` 的内部 access 校验，可在 `sources.ts` 加包内可见的 `assertChannelVisible(actor, channelId)` 导出）→ 用户校验照抄 `playback.ts` L166-167 → 插会话行（先清过期）→ 返回 `LiveSessionView`。`authorizeStream`：查 `live_sessions` + `expires_at` + `token_hash` 比对 + `auth_version` 对当前用户 + `mediaEnabled` 在路由层查（此处查 `accounts.get`）。抛错码对齐 `playback.ts`（`unauthorized()`/`notFound('playback session expired')`）。

- [ ] **Step 4: 跑测试确认通过**。

- [ ] **Step 5: Commit** — `git commit -m "feat(media): live playback ticket sessions"`

### Task 3: 服务端 — HLS 代理路由 + onSend 分发

**Files:**
- Create: `server/src/media/live/hls.ts`
- Create: `server/src/http/routes/media-live.ts`
- Modify: `server/src/http/routes/media.ts`（L60 附近实例化 live 服务；L63-91 `onSend` 钩子分发；文件末尾 `registerLiveRoutes(app, …)`）
- Test: `server/test/live-hls.test.ts`
- Test: `server/test/live-routes.test.ts`

**Interfaces:**
- Consumes: Task 1/2 的 `LiveSources`、`LivePlayback`；`settings.read('modules').mediaEnabled`（`BusinessSettingsReader`，media.ts L53）。
- Produces:
  - `hls.ts`: `rewriteManifest(manifest: string, upstreamBase: string, makeSegUrl: (uri: string) => string): string`（相对 URI 以 `new URL(uri, upstreamBase)` 解析；逐行处理，非 URI 行原样返回，`#` 行原样）；`signSegmentUrl(ticketToken: string, sessionId: string, absoluteUrl: string): string` → `/api/v1/media/streams/live/<id>/seg?ticket=<token>&u=<base64url(url)>&s=<hmacSha256(token, url) 前 32 hex>`；`verifySegment(token, url, sig): boolean`。
  - `media-live.ts`: `registerLiveRoutes(app: FastifyInstance, ctx: { settings; log }, options: { sources: LiveSources; playback: LivePlayback }): void`，注册：
    - `GET/POST /api/v1/media/live/sources`（admin preHandler 照抄 media.ts 媒体库路由的 admin 判定）、`GET/PATCH/DELETE /api/v1/media/live/sources/:id`、`PUT /api/v1/media/live/sources/:id/access`、`POST /api/v1/media/live/sources/:id/refresh` → 202 `{ state: 'refreshed', channelCount }`（v1 同步刷新：473 条解析 <1s；m3u 拉取在请求内完成）
    - `GET /api/v1/media/live/channels`（auth）→ `{ items: LiveChannel[]; groups: string[] }`（query `sourceId`、`group`）
    - `POST /api/v1/media/live/play`（auth，body `{ channelId }`）→ `LivePlayback.create(...)`
    - `GET /api/v1/media/streams/live/:session`（ticket schema 同 media.ts L1520-1534：`minLength 40, maxLength 100`，`logLevel: 'silent'`）→ 校验 → fetch 上游（redirect:'follow'，超时 10s）→ 非 `#EXTM3U` 开头或非 mpegurl MIME → 502 `{ error: { code: 'LIVE_UNSUPPORTED_SOURCE' } }`；网络失败 → 502 `{ error: { code: 'LIVE_UPSTREAM_UNAVAILABLE' } }`；成功 → `rewriteManifest` 后 `type('application/vnd.apple.mpegurl')` 返回
    - `GET /api/v1/media/streams/live/:session/seg`（同 ticket schema + `u`、`s` query）→ `verifySegment` 失败或 scheme 非 http/https → 403；否则 fetch `u`（follow redirect，10s 超时）→ 透传 status/content-type，`reply.send(上游 body stream)`，`reply.raw.once('close', () => 上游 body.destroy())`
- **`media.ts` onSend 分发**：L66 的正则 `/^\/api\/v1\/media\/streams\/([^/?]+)/` 保持不动，`validate()` 里在 `playback.authorizeStream` 之前加分支：`streamMatch[1] === 'live'` 时改为解析二级路径 `/^\/api\/v1\/media\/streams\/live\/([^/?]+)(\/seg)?/` 调 `livePlayback.authorizeStream(sessionId, ticket)`（1 秒重验 `streams` Map 机制自动复用，因为 validate 闭包会再次执行）。

- [ ] **Step 1: 写失败测试 `server/test/live-hls.test.ts`** — 纯函数测试：`绝对与相对 URI 都被改写为 makeSegUrl 的返回值`；`# 行与非 URI 行原样保留`；`query 参数保留在 u 里`；`verifySegment 对正确签名通过、对篡改 url/签名拒绝`；`file:/javascript: scheme 拒绝`。fixture：`#EXTM3U\n##EXT-X-VERSION:3\n#EXTINF:5,\nlive_1.ts\n#EXTINF:5,\nhttp://other/x.ts?k=1`。

- [ ] **Step 2: 跑测试确认失败** — `cd server && npx tsx --test test/live-hls.test.ts`。

- [ ] **Step 3: 实现 `server/src/media/live/hls.ts`** — 按接口签名，`signSegmentUrl` 用 `node:crypto` `createHmac('sha256', token)`。

- [ ] **Step 4: 跑测试确认通过**。

- [ ] **Step 5: 写失败测试 `server/test/live-routes.test.ts`** — 沿用 `server/test/media-api.test.ts` 构建应用的 fixture 方式（读该文件了解 app 构建与登录 helper）。用例：`管理员创建源后 GET channels 对 all 访问成员可见`；`POST play 返回 Playback 同形对象（含 live:true 与 streamUrl 前缀）`；`GET streamUrl（带 ticket）返回改写后的清单，分片 URI 指回 /streams/live/:id/seg`；`seg 带正确签名透传 200（fetch stub 一个本地 m3u 上游）`；`seg 签名错 403`；`上游不可达 502 LIVE_UPSTREAM_UNAVAILABLE`；`上游非 HLS（text/html）502 LIVE_UNSUPPORTED_SOURCE`；`restricted 源对无权成员 channels 不可见`；`撤权（setAccess 移除用户）后同一 ticket 的流请求被 onSend 重验掐断（403）`。

- [ ] **Step 6: 跑测试确认失败** — `cd server && npx tsx --test test/live-routes.test.ts`。

- [ ] **Step 7: 实现 `media-live.ts` + 改 `media.ts`** — 按接口清单；实例化 `const liveSources = new LiveSources(database)`、`const livePlayback = new LivePlayback(database, liveSources, accounts)`（media.ts L62 旁）；`onSend` 分发见上；`registerLiveRoutes(app, { settings, log: app.log }, { sources: liveSources, playback: livePlayback })`。路由里 fetch 一律 `AbortController` + `setTimeout(10_000)` + `clearTimeout`（不用 `AbortSignal.timeout`）。

- [ ] **Step 8: 跑测试确认通过** + 全量 `cd server && npm test`。

- [ ] **Step 9: Commit** — `git commit -m "feat(media): live hls proxy routes with signed segments"`

### Task 4: Web — 频道脚手架（类型/导航/颜色/路由/图标）

**Files:**
- Modify: `web/src/features/media/api/media-api.ts`（L3 `MediaChannel` 加 `'live'`；新接口 `LiveChannel`、`LiveSource`、`LiveChannelsResult`；`Playback` 加可选 `live?: true`；新方法 `liveChannels(q?, signal?)`、`livePlay(channelId)`、`liveSources()`/`liveSourceCreate`/`liveSourceUpdate`/`liveSourceRemove`/`liveSourceAccess`/`liveSourceRefresh`——全部走现有 `request<T>('…', method, body, signal)` 与 reader 封装）
- Modify: `web/src/features/media/hooks/use-media-channel.ts`（L8 判定加 `'live'`；`channelLabels` 加 `live: '直播'`；`channelCategories` 加 `live: [{ path: '', kind: 'live', label: '频道' }]`——保持 `catalogTabs` 的 flatMap 数学成立）
- Modify: `web/src/features/media/components/channel-navigation.tsx`（`mediaChannels` 数组加 `{ id: 'live', label: '直播', icon: 'live' }`）
- Modify: `web/src/app/AppNav.tsx`（L20 正则加 `|live`；L52 正则加 `|live`）
- Modify: `web/src/ui/icon.tsx`（`ICONS` 加 `live: Tv`，lucide `Tv` 已在依赖里）
- Modify: `web/src/styles/theme-tokens.css`（4 个主题块各加 `--color-ch-live`、`-soft`、`-text`，红橙系，如填充 `#e2734f`、soft/文本按同块相邻频道的明暗关系取值——以 `theme-tokens.test.ts` 对比度通过为准）
- Modify: `web/src/app/shell.css`（L172 旁加 `.app-nav-subitem[data-channel="live"] i { background: var(--color-ch-live) }`）
- Modify: `web/src/app/router/routes.tsx`（L109 旁加 `{ path: 'live', element: <LiveChannelsPage /> }`，静态段优先级高于 `:channel/:category?`，泛路由不用动；`lazy-pages.tsx` 加 deferred 包装导出）
- Modify: `web/src/features/media/pages/MediaLibrariesPage.tsx` L16、`MediaLibraryEditorPages.tsx` L13、`MediaItemManagementPages.tsx` L19、`components/search.tsx` L253、`MediaQueuePage.tsx` L13、`save-playlist.tsx` L7、`MediaDetailPage.tsx` L169、`stores/playback.store.ts` L12 的 `MediaChannel` 数组/联合补 `'live'`（TS 编译器会逐个指出）
- Test: `web/test/media-shell.test.tsx`（navMode 用例补 `/media/live`）

- [ ] **Step 1: 写失败测试** — `web/test/media-shell.test.tsx` 补：`navMode('/media/live') === 'top'`；`navMode('/media/live/player') === 'hidden'`。并新建 `web/test/live-channel-nav.test.tsx`：渲染 `ChannelSegments` 断言出现「直播」且 aria-current 正确。

- [ ] **Step 2: 跑测试确认失败** — `cd web && npx vitest run test/media-shell.test.tsx test/live-channel-nav.test.tsx`。

- [ ] **Step 3: 实现本任务全部 Modify 项** — 按 Files 清单逐项；`LiveChannelsPage` 本步先建占位组件（`MediaPageFrame` + 标题「直播」），Task 5 再充实。

- [ ] **Step 4: 跑测试与类型** — Step 2 的测试 PASS；`cd web && npm run typecheck` PASS（证明所有 `MediaChannel` 触点补齐）。

- [ ] **Step 5: 跑现有守护测试** — `cd web && npx vitest run test/theme-tokens.test.ts test/design-tokens.test.ts test/icons.test.ts`，全绿（频道色/图标合规）。

- [ ] **Step 6: Commit** — `git commit -m "feat(media): live channel scaffolding in web shell"`

### Task 5: Web — 直播页 + 播放器集成

**Files:**
- Modify: `web/src/features/media/pages/LiveChannelsPage.tsx`（Task 4 的占位 → 完整页）
- Create: `web/src/features/media/components/live-channel-grid.tsx`
- Modify: `web/src/features/media/queries/media.queries.ts`（`liveChannelsQuery(runtime, q)`，key 沿 `mediaKeys` 风格）
- Modify: `web/src/features/media/services/player.ts`
- Test: `web/test/live-channels-page.test.tsx`
- Test: `web/test/live-engine.test.ts`

**Interfaces:**
- Consumes: Task 4 的 `mediaApi.liveChannels/livePlay`、`Playback.live`。
- Produces:
  - `selectLiveEngine(video: HTMLVideoElement): 'mse' | 'native' | 'none'`（放 `web/src/features/media/services/live-engine.ts`，纯函数便于测试：`Hls.isSupported()` 需动态 import 后判定——拆成 `async detectLiveEngine(video): Promise<'mse'|'native'|'none'>`，`'mse'` 分支才 import hls.js）
  - player 新公开入口 `playLive(session: Playback): Promise<void>`：设 `this.session`/`title`/`active`（复用 `play()` L889-965 的装配段，跳过 probe/字幕/进度 lease）；引擎判定后 `'mse'` → `new Hls()` `loadSource(streamUrl)` `attachMedia(video)`；`'native'` → `video.src = streamUrl`；`'none'` → `this.error = '当前浏览器内核不支持网页直播播放'`；`play()` reject → 先 `muted=true` 重试 → 仍拒置 `clickToPlay = true`（播放页据此渲染「点击播放」浮层）；起播 10 秒超时（`video 'playing'` 事件前）→ `this.error = '直播源暂时不可用，请换台重试'`
  - `LiveChannelGrid({ channels, onSelect }: { channels: LiveChannel[]; onSelect(c: LiveChannel): void })`：复用现有卡片样式类（读 `MediaItemGrid.tsx` 与 `styles/media.css` 选最接近的磁贴类）；台标 `<img src={logo} alt="" loading="lazy" referrerPolicy="no-referrer">` onError 换首字磁贴（组件内 `useState` 记录失败集合）

- [ ] **Step 1: 写失败测试 `web/test/live-engine.test.ts`** — `detectLiveEngine` 三分支：stub 全局 `window.MediaSource=undefined` + `canPlayType` 返回 `''` → `'none'`；`canPlayType` 返回 `'maybe'` → `'native'`；stub `MediaSource` + mock hls.js 模块（`vi.mock('hls.js', …)`）→ `'mse'` 且确认未 import（`'none'` 断言里不触发 hls.js 加载）。再测 `rewriteManifest` 无需（server 侧已测）。

- [ ] **Step 2: 跑测试确认失败** — `cd web && npx vitest run test/live-engine.test.ts`。

- [ ] **Step 3: 实现 `live-engine.ts`** — 按接口。`npm install hls.js --workspace 根`（在仓库根跑 `npm install hls.js --prefix web`，写入 `web/package.json` 与锁文件；hls.js 版本锁 1.x 最新稳定）。

- [ ] **Step 4: 跑测试确认通过**。

- [ ] **Step 5: 写失败测试 `web/test/live-channels-page.test.tsx`** — mock runtime（照抄 `web/test/media-catalog-page.test.tsx` 的做法）：渲染断言分组标签行、频道磁贴（名称/台标 alt）、点击磁贴调用 `livePlay` 并 navigate 到 `/media/live/player`；`live:true` 会话时播放器页不显示进度条（沿用播放页现有测试的断言方式，读 `web/test/` 里 MediaPlayer 相关测试若无可不写此项——页面级测试以频道列表为主）。

- [ ] **Step 6: 跑测试确认失败**。

- [ ] **Step 7: 实现 `LiveChannelsPage` + `live-channel-grid.tsx` + queries** — 页面：`MediaPageFrame title="直播"` + 分组标签（`?group=` 写 URL，样式复用 `.media-tabs`）+ `LiveChannelGrid`；点击 → `mediaApi.livePlay(c.id)` → `navigate(playerPath(snapshot))`（读 `stores/playback.store.ts` 的 `playerPath`）。player.ts 加 `playLive`（见 Interfaces）；`MediaPlayerPage`/video-controls 对 `session.live` 隐藏进度条与字幕/音轨入口。

- [ ] **Step 8: 跑测试确认通过** + `cd web && npx vitest run`（全量 web 测试）+ `npm run typecheck --prefix web`。

- [ ] **Step 9: Commit** — `git commit -m "feat(media): live channels page and web playback engine"`

### Task 6: Web — 直播源管理

**Files:**
- Create: `web/src/features/media/components/live-manager.tsx`（列表 + 状态卡 + 新建/编辑/删除/刷新入口）
- Create: `web/src/features/media/components/live-source-editor.tsx`（字段：名称、订阅 URL；URL 必填 `^https?://`）
- Create: `web/src/features/media/components/live-permissions.tsx`（照抄 `components/permissions.tsx` 的用户多选，提交走 `liveSourceAccess`）
- Modify: `web/src/features/media/pages/MediaLibrariesPage.tsx`（`channel === 'live'` 时渲染 `LiveManager`；返回路径同现状）
- Modify: `web/src/features/media/pages/MediaLibraryEditorPages.tsx`（live 分支渲染上面两个编辑页）
- Test: `web/test/live-manager.test.tsx`

**Interfaces:**
- Consumes: Task 4 的 `mediaApi.liveSource*` 方法、Task 1 的 `LiveSource` 形状。
- Produces: `LiveManager({ channel }: { channel: 'live' })`；卡片结构对齐 `library-list.tsx`：标题行「N 个直播源」+ 常驻「新建直播源」；每卡：名称、订阅 URL 摘要、受限标「指定用户」、⋯菜单（编辑/访问权限/删除）、状态行（最近刷新时间 + 频道数；失败时警示色错误 +「立即刷新」按钮）。默认订阅 URL 常量 `DEFAULT_LIVE_SOURCE_URL = 'https://raw.githubusercontent.com/best-fan/iptv-sources/main/cn_all.m3u8'` 预填编辑器。

- [ ] **Step 1: 写失败测试 `web/test/live-manager.test.tsx`** — 照 `web/test/media-library-list.test.tsx` 的 mock 方式。用例：`空状态给出"新建直播源"`；`卡片显示最近刷新时间与频道数`；`失败源显示警示与"立即刷新"且点击调用 refresh 后重读`；`编辑器 URL 必填、空提交不调用 API`；`新建后列表重读出现新源`；`删除需确认（现有 Confirm 模式，读 library-list 的删除实现照抄）`。

- [ ] **Step 2: 跑测试确认失败** — `cd web && npx vitest run test/live-manager.test.tsx`。

- [ ] **Step 3: 实现三个组件 + 页面分支** — 样式只用现有 `manager.css` 类与 toolkit 组件；不做新 CSS（确需一处就加进 `manager.css` 并守 hover 规则）。

- [ ] **Step 4: 跑测试确认通过** + `npm run typecheck --prefix web` + `npx vitest run`（全量）。

- [ ] **Step 5: Commit** — `git commit -m "feat(media): live source manager ui"`

### Task 7: 全量验证

**Files:** 无新文件。

- [ ] **Step 1: server 全量** — `cd server && npm run typecheck && npm test && npm run build`，全绿。
- [ ] **Step 2: web 全量** — `cd web && npm run typecheck && npm test && npm run build`，全绿（构建确认 hls.js 进 lazy chunk）。
- [ ] **Step 3: 真实源冒烟（手工验证）** — 起 dev 服务（`BOOKS_DIR=/tmp/reader-dev-books DATA_DIR=/tmp/reader-dev-data npm run dev --prefix server` + `npm run dev --prefix web`），用管理员贴默认订阅 URL 刷新成功、频道出现；用 `curl` 直接请求 `/api/v1/media/streams/live/<session>?ticket=` 确认返回改写清单；挑一个实测可用频道（spec 实测清单里的 `http://203.0.113.10:9901/tsfile/live/0109_1.m3u8?…`）确认 seg 透传 200。
- [ ] **Step 4: Commit（如有修补）+ 汇报**。
