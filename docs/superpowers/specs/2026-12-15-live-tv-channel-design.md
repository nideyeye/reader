# 直播频道（Live TV）设计

日期：2026-12-15 · 状态：待评审

## 意图

在影音区新增第四个频道「直播」，位置在侧栏「影视」之下。管理员配置 m3u 直播源订阅；用户按分组浏览频道、点击即播。**配置项与样式完全对齐媒体库管理**（名称、访问权限、状态卡），视觉遵循 `docs/ui.md`（频道色 token、hover 媒体查询、44px 命中区、图标走 `ui/icon.tsx`）。

## 目标 / 非目标 / 反目标

**目标**

- 直播源管理（参照媒体库管理页）：新建（名称 + m3u 订阅 URL）、编辑、删除、访问权限（全部 / 指定用户）、手动刷新、刷新状态卡（最近刷新时间、频道数、失败原因 + 重试）。
- 直播页（参照影视频道）：分类标签 = 频道分组（`group-title`，如 央视/卫视/付费），频道磁贴网格（台标 + 台名），点击播放。
- 播放：Android 原生（Media3）完整支持 HLS——**前提是给 `android/app/build.gradle.kts` 补上 `media3-exoplayer-hls`（当前没有，现状连 m3u8 都放不了）**；web 端用 hls.js 播 m3u8，Safari 走原生 HLS；一期一律 307 直连上游（不做代理）。
- 权限：沿用 `mediaEnabled`（全站 + 用户开关）+ 源级 access，不做新全局开关。

**非目标（一期不做）**

- EPG 节目单、回看/时移、录制、多线路备选与清晰度切换、收藏频道、观看进度/继续观看、定时自动刷新（先手动；后续可挂 automation）。
- **代理播放与 m3u8 清单改写（二期）**：一期的直播流一律 307 直连，不读全局 playback.mode（那是 OpenList 的开关）；无改写的代理是假可用——清单里相对分片 URL 会打回本服务 404（web 和 Android 都如此），所以代理必须连同清单改写一起做。

**反目标**

- 不把频道伪装成影视目录条目（不进 `media_items` / `media_editions` / `media_parts`，不走扫描器/发布快照）。
- 不做转码、不引入转码器。

## 方案取舍

- **A. 复用 `media_libraries` 加 `kind='live'`**：权限与管理 UI 复用最大化，但 CHECK 约束要重建表、与扫描/目录语义纠缠。否。
- **B. 独立 `live_*` 表，管理 UI 与权限模式照搬媒体库**（选定）：隔离、增量 schema，不动现有目录与扫描管线；UI 复用 `manager.css` 与编辑器布局。
- **C. 塞进影视频道当伪条目**：与元数据/进度模型冲突。否。

## 约束（改这块之前必须知道）

- reader.db / media.db schema 只能增量（`CREATE TABLE IF NOT EXISTS`、加列带默认值）；老前端可能跑在新后端上。
- **Android 原生播放器要求流地址以 `/api/v1/media/streams/` 开头**（`MediaPlaybackService.kt` 的 `require`），所以直播票据路由必须是 `/api/v1/media/streams/live/:session`；`media-api.ts` 的同源前缀校验也因此天然满足。
- web `<video>` 带 `crossOrigin='anonymous'`：307 到无 CORS 头的 http 流会被浏览器拦截。web 播放是尽力而为（Safari 原生 HLS、带 CORS 的源可用）；Android 不受影响。清单改写代理是二期。
- 频道色必须 token 化：4 个主题块各加 `--color-ch-live/-soft/-text`，对比度由 `theme-tokens.test.ts` 守；新 CSS 的 `:hover` 必须包在 `@media (hover: hover) and (pointer: fine)` 里（`design-tokens.test.ts`）；新图标只能加进 `ui/icon.tsx` 的 `ICONS`。
- 直播随影音 worker 启停，不新建进程；`MEDIA_DISABLED` / `MEDIA_STARTING` / `MEDIA_UNAVAILABLE` 语义沿用现有 `request()` 门。

## 服务端设计

**schema（media.db，全部增量）**

- `live_sources(id, name, url, access DEFAULT 'all', last_refresh_at, last_refresh_ok, last_refresh_error, channel_count, created_at, updated_at)`
- `live_source_users(source_id, user_id)` —— 权限模式对齐 `media_library_users`
- `live_channels(id, source_id, name, url, "group", logo, position)` —— 刷新时单事务 delete+insert 重建
- `live_sessions(id, channel_id, token_hash, user_id, auth_version, created_at, expires_at)` —— 票据模式对齐 `media_playback_sessions`（token 只存哈希；TTL 6 小时；带 `auth_version`，改密码/登出即失效；无 renew 端点，票长沿用现有流路由的 40–100 校验）

**m3u 解析**（`server/src/media/live/playlist.ts`）

- 支持 `#EXTM3U/#EXTINF`（取 `tvg-logo`、`group-title`）与中文圈常见的「名称,URL」纯文本两种格式；同 URL 去重；分组缺省「其他」。

**路由**（worker 侧，新文件 `http/routes/media-live.ts`，挂 `/api/v1/media/live/*` 与 `/api/v1/media/streams/live/*`）

- `GET/POST /api/v1/media/live/sources`（admin；POST 成功后立即首刷）
- `GET/PATCH/DELETE .../sources/:id`；`PUT .../sources/:id/access`
- `POST .../sources/:id/refresh` → 202（拉取 + 解析 + 单事务重建频道，结果写状态列）
- `GET /api/v1/media/live/channels?sourceId&group` → 按 access 过滤后的频道列表（普通用户）
- `POST /api/v1/media/live/play { channelId }` → 建 session，返回一个**与现有 `Playback` 会话同形**的对象（`streamUrl: /api/v1/media/streams/live/:session?ticket=…`，外加合成队列：单条目 `partId=live:<channelId>`、`title=台名`、`position: 0`、`end: null`、`revision`、`expiresAt`，并带 `live: true` 标记）——现有 Android `CONFIGURE` 对这些键是硬要求（缺了直接抛错）。
- `GET /api/v1/media/streams/live/:session?ticket=` → 校验票据 + 用户 + `mediaEnabled` + 源 access + `auth_version` → **一律 307 上游 URL**（一期不读 playback.mode，见非目标）。
- **必须改的现有钩子**：`registerMediaRoutes` 里 `/api/v1/media/streams/` 的 `onSend` 流监控钩子会对每个流调 `playback.authorizeStream(match[1])`——对直播路径它拿到的是字面量 `'live'` → 404 → 流在响应头之后被掐断。该钩子必须学会把 `/streams/live/` 分发给直播校验器（含活跃流 1 秒重验）。

## Web 设计

- **导航/频道**：`mediaChannels` 加 `{ id: 'live', label: '直播', icon: 'live' }`；`MediaChannel` 联合类型、`useMediaChannel`（含 `'video'` 兜底）、`AppNav` 两个正则、`MediaLibrariesPage` / 编辑器 / 管理页 / 搜索里的 `channels` 数组同步加 `'live'`。`ICONS` 加 `live: Tv`。
- **频道色**：4 个主题块加 `--color-ch-live/-soft/-text`（红橙系），`shell.css` 加 `[data-channel="live"]`。
- **路由**：`media` 下加 `live` 索引重定向；泛路由 `:channel/:category?` 在 `channel === 'live'` 时渲染 `LiveChannelsPage`；新页面进 `lazy-pages.tsx`。
- **直播页**：复用 `MediaPageFrame` + 分类标签（分组），频道磁贴用现有卡片样式（台标 + 台名），点击 → `live/play` → 跳 `:channel/player`。空状态沿用 `emptyChannel` 规则。
- **播放**：复用 `MediaPlayerPage` / `player.ts`；m3u8 内容在 web 用 hls.js 挂到现有 `<video>`（`Hls.isSupported()` 判断，Safari 直接 `src`），直播隐藏进度条、字幕/音轨抽屉，倍速保留。**新增依赖 hls.js（web 唯一新依赖）**。会话带 `live: true` 时，player 跳过进度保存、资产探测、renew 与 background-grants（这些端点对直播 id 都是 404，不跳过会误报播放失败）。

## Android 设计（一期必须动）

- `android/app/build.gradle.kts` 加 `media3-exoplayer-hls`——现状没有这个模块，m3u8 完全放不了；这是「Android 能看直播」的前提而非可选项。
- 播放计划带 `live: true` 时：`MediaProgressSync` 跳过 renew 与进度上报，`background-grants` 不带 `live:` 前缀的 partId；播放本身交给 Media3 原生 HLS。
- JS 桥合同无新增 `@JavascriptInterface` 方法，`android/scripts/check-shell.sh` 应保持绿色；`OPEN_LIVE` 桌面快捷方式列为后续可选。
- **管理**：`MediaLibrariesPage` 在 `channel === 'live'` 时渲染「直播源管理」——同一套卡片列表 / 空状态 / 新建按钮（`manager.css`）；编辑器复用媒体库编辑器布局，字段为 名称 + 订阅 URL（替代目录路径）；访问权限页照搬 `permissions.tsx`；状态卡显示最近刷新时间 / 频道数 / 失败原因 +「立即刷新」（文案模式对齐 `scan-feedback`）。
- **纯阅读模式**：无新开关，直播随 `mediaEnabled` 整体启停；关闭影音后旧直播链接走现有未启用提示。

## 已知取舍（向用户明示）

- web 端直连时，无 CORS 头的 http 直播源放不出来（浏览器拦截，Android 不受影响）。要 web 全量可播需要二期做清单改写代理（把清单里的分片 URL 改写回签名代理路由，~200 行 + SSRF 防护）。
- 307 直连下撤权无法立即切断已开始的播放（与现有 direct 播放同样的限制，`media-features.md` 已有此条边界）。

## 测试

- server：live 路由测试（建源、fixture m3u 解析、权限过滤、票据校验 + 307、跨源拒绝、`onSend` 钩子正确分发 `/streams/live/`、`live/play` 返回的合成 Playback 含 Android 依赖的全部必填键）；schema 增量迁移测试。
- web：`media-shell.test` 加 live 路径；`LiveChannelsPage` 渲染/分组切换/点击跳转；直播源编辑器测试（URL 必填、保存后重读）；token 对比度由现有测试自动覆盖。
- `ui:review` 场景一期不加，后补。

## 留给 builder 的决定

- 分组只有一个时是否隐藏分类条（建议沿用 emptyChannel 同思路）。
- hls.js 引入方式（建议跟随 `player.ts` 现有的 lazy-load 模式）。
- Android `MediaVideoActivity` 对单条目、无进度上报的 live plan 的行为验证。
