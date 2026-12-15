# 直播频道（Live TV）设计 v2

日期：2026-12-15 · 状态：待评审 · v2 按三点新约束重设计：①仅 web（Android 属上游基础设施，本仓库零改动）②直播源固定为 [best-fan/iptv-sources](https://github.com/best-fan/iptv-sources) 并完成连通性/性能实测 ③前端降级优先、主流程保通。

## 实测数据（2026-12-15，cn_all.m3u8，本机网络 curl 实测）

- 清单 110KB、**473 个频道**；分组：卫视频道 282 / 央视频道 171 / 杂组（卫视台/卡通/News…）20；`tvg-logo` 覆盖 462/473（多为 gitee 图床）；EXTINF 带 `response-time` 排序元数据。
- 流地址 **462/473 为 http** → https 部署下浏览器直连被混合内容策略拦截。
- 抽样 10 频道连通性：5 通（40–100ms，标准直播清单）、2 个 302 跳转（播放器需跟随）、3 个超时——**清单常驻约三成死链是数据源常态**。
- **CORS：10 中仅 1 个回 `Access-Control-Allow-Origin`** → hls.js 浏览器直连基本不可行。
- 分片吞吐：1.7MB / 2.1s ≈ **0.8MB/s（约 2.9GB/小时/观众）**；清单为滚动 `MEDIA-SEQUENCE`、无 `ENDLIST`、TARGETDURATION 6s 的标准直播形态。
- 清单含 `##EXT-X-VERSION:3` 坏行 → 解析必须容错。

**结论：web 主流程必须在服务端做清单改写代理；直连 307 从主路径降级为不采用。**

## 意图

影音区第四个频道「直播」（侧栏影视之下）。管理员配置 m3u 订阅（默认预填 best-fan `cn_all.m3u8` raw 地址，镜像前缀 gh.bravetimes.cn 可编辑）；用户按分组浏览频道、点击即播。配置与样式完全对齐媒体库管理，视觉遵循 `docs/ui.md`。

## 目标 / 非目标 / 反目标

**目标**：直播源管理（新建/编辑/删除/访问权限/手动刷新/状态卡）；直播页（分组分类标签 + 频道磁贴 + 点击即播）；web 端 HLS 播放，CORS/混合内容/死链/坏清单全部有降级路径；默认订阅预填。

**非目标（一期不做）**：EPG、回看/时移、录制、多线路自动切换、收藏频道、观看进度、定时自动刷新、逐频道健康预检（473 频道常驻探测成本过高，靠播放失败反馈兜底）、**Android 端任何改动**（上游自建；服务端保持流地址在 `/api/v1/media/streams/live/` 前缀之下，兼容其现有契约与本仓库 web 端 `media-api.ts` 的同源校验）。

**反目标**：不把频道伪装成影视目录条目（不进 `media_items` 等目录表，不走扫描/发布管线）；不转码。

## 方案取舍

- **A. 复用 `media_libraries` 加 `kind='live'`**：CHECK 约束需重建表、与扫描语义纠缠。否。
- **B. 独立 `live_*` 表，管理 UI 与权限模式照搬媒体库**（选定）：隔离、增量 schema。
- **C. 307 直连为主路径**：被实测否掉（CORS 9/10 缺失 + http 462/473，浏览器直连基本全灭）。
- **D. 服务端清单改写代理为主路径**（选定）：CORS、混合内容、客户端差异全部消失；代价是全部流量过服务器。

## 服务端设计

**schema（media.db，全部增量）**

- `live_sources(id, name, url, access DEFAULT 'all', last_refresh_at, last_refresh_ok, last_refresh_error, channel_count, created_at, updated_at)`
- `live_source_users(source_id, user_id)` —— 权限模式对齐 `media_library_users`
- `live_channels(id, source_id, name, url, "group", logo, response_ms, position)` —— 刷新时单事务 delete+insert 重建
- `live_sessions(id, channel_id, token_hash, user_id, auth_version, created_at, expires_at)` —— 对齐 `media_playback_sessions`（token 只存哈希；TTL 6 小时；无 renew 端点；票长沿用流路由 40–100 校验）

**m3u 解析**（`server/src/media/live/playlist.ts`）

- 支持 `#EXTINF`（`tvg-logo`、`group-title`、`response-time`）与「名称,URL」纯文本；**容忍坏行**（`##` 开头跳过）；分组缺省「其他」；按 URL 去重；一频道一 URL（该仓库无 `#` 备选源写法）。

**路由**（worker 侧新文件 `http/routes/media-live.ts`）

- `GET/POST /api/v1/media/live/sources`（admin；POST 后立即首刷）；`GET/PATCH/DELETE .../sources/:id`；`PUT .../access`；`POST .../refresh` → 202。
- `GET /api/v1/media/live/channels?sourceId&group` → 按 access 过滤，`response_ms` 升序。
- `POST /api/v1/media/live/play { channelId }` → 建 session，返回与 web `Playback` 会话同形的对象（`streamUrl: /api/v1/media/streams/live/:session?ticket=…` + 合成队列：`partId=live:<channelId>`、`title=台名`、`position:0`、`end:null`、`revision`、`expiresAt`）+ `live: true`——player.ts 建立在 `Playback` 类型之上，web 侧靠它复用播放器 UI。
- `GET /api/v1/media/streams/live/:session?ticket=` → 校验票据/用户/`mediaEnabled`/源 access/`auth_version` → 服务端拉上游清单（follow 302）→ **把清单内全部 URI（绝对+相对）改写为 `…/streams/live/:session/seg?ticket=…&u=<base64url>&s=<HMAC(token,u)>`** → 200 返回。上游非 HLS（MIME 探测）→ 502 `LIVE_UNSUPPORTED_SOURCE`；上游死 → 502 `LIVE_UPSTREAM_UNAVAILABLE`。
- `GET .../seg` → 验 HMAC（防开放代理/SSRF）+ scheme 白名单 http/https → 流式透传分片（透传 Range/206）。
- **必须改的现有钩子**：`registerMediaRoutes` 的 `onSend` 流监控钩子对 `/streams/live/` 要分发给直播校验器（含活跃流 1 秒重验），否则直播流会在响应头后被掐断。代理路径下 1 秒重验**真实生效**（流量过服务器，撤权换台立即断流）。

**容量注记**：每观众 ~0.8MB/s；seg 透传不加限速，并发保护沿用 `media-proxy.ts` 的 `MEDIA_BUSY` 思路（阈值 builder 定）。

## Web 设计

- 导航/频道/路由/颜色同 v1：`mediaChannels` 加 `{ id:'live', label:'直播', icon:'live' }`，`MediaChannel` 联合类型、`useMediaChannel`、`AppNav` 正则、各处 `channels` 数组同步；`ICONS` 加 `live: Tv`；4 个主题块加 `--color-ch-live/-soft/-text`（红橙系）；routes 加 `live` 索引重定向；新页面进 `lazy-pages.tsx`。
- **直播页**：复用 `MediaPageFrame` + 分类标签（分组），频道磁贴用现有卡片样式（台标 + 台名，`response_ms` 升序排序）；台标 `<img refererPolicy="no-referrer">`，加载失败降级为首字磁贴。
- **播放**：hls.js（web 唯一新依赖，跟随 player.ts 的 lazy-load 模式）挂现有 `<video>`；播放一律走服务端代理地址。hls.js 容错：网络错误自动重试（限次）、fatal 错误→错误卡（原因 + 重试 + 换台）。直播隐藏进度条、字幕/音轨抽屉；`live:true` 会话跳过进度保存、资产探测、renew、background-grants。**10 秒无起播超时 → 错误卡提示换台**（死链不卡住界面）。

## 浏览器兼容（现场存在精简版/老版本内核）

- **基线 = 应用现有构建目标 `es2020`**（`web/vite.config.ts` target）。直播功能不引入超出该基线的平台能力；应用本身跑不起来的浏览器不在范围内（直播不把应用基线拉低，也不为其单独优化）。
- **播放引擎三级选择，一律 feature-detect、不做 UA 嗅探**：
  1. `Hls.isSupported()`（MSE 可用）→ hls.js 播代理清单。有 MSE 的精简版/老 Chromium 内核都落在这级。
  2. 否则 `video.canPlayType('application/vnd.apple.mpegurl')` → 原生 HLS 直接把代理清单 URL 喂给 `<video>`（iOS Safari 等）。
  3. 都没有 → 错误卡「当前浏览器内核不支持网页直播播放」。**频道浏览、分组切换、直播源管理页零 MSE 依赖**——浏览与管理这条主流程在任何能跑应用的浏览器上完整可用，只有"播放"这一步降级。
- **hls.js 版本**：选 1.x 里对新内核兼容最好的稳定版，版本锁定并在构建产物里确认；hls.js 自带 MSE 检测，`isSupported()` 为假时绝不加载引擎（老内核少拉一个大包）。
- **自动播放被拒**（精简版浏览器普遍禁有声自动播放）：`play()` reject → 先试静音自动播放 → 仍拒则显示「点击播放」浮层（现有 toolkit 组件），任何内核都有出路。
- **API 卫生**：新代码禁用超出基线的 API 与 CSS——`:has()`、container queries、`Array.at`/`Object.hasOwn`/`AbortSignal.timeout`、WebCodecs、ManagedMediaSource 一律不用（构建器只转语法不补 API）；组件与图标全走现有 toolkit；`:hover` 媒体查询规则照旧。
- **管理**：`MediaLibrariesPage` 在 `channel==='live'` 时渲染「直播源管理」，同一套 `manager.css` 卡片/空状态/新建；编辑器字段为 名称 + 订阅 URL（默认值预填 best-fan `cn_all.m3u8` raw 地址）；访问权限页照搬 `permissions.tsx`；状态卡 = 最近刷新时间 / 频道数 / 失败原因 +「立即刷新」。

**降级阶梯（主流程 = 贴 URL → 看到频道 → 点开能播）**

| 情况 | 行为 |
|---|---|
| http 源 + https 部署 | 代理路径天然无感 |
| 无 CORS 头的源 | 同上 |
| 上游死链/超时 | 错误卡（`LIVE_UPSTREAM_UNAVAILABLE`）+ 重试 + 换台；10 秒无起播同样触发 |
| 非 HLS 直链 | 错误卡（`LIVE_UNSUPPORTED_SOURCE`） |
| 无 MSE 且无原生 HLS 的内核 | 错误卡「内核不支持」，浏览/管理不受影响 |
| 清单刷新失败 | 保留上次成功频道，状态卡报错 |
| 台标加载失败 | 首字磁贴 |
| 影音模块关闭 | 现有未启用提示（live 无独立开关） |

## 已知取舍

- **全部直播流量过服务器**（~2.9GB/小时/观众）——换来 CORS/混合内容/客户端差异归零与撤权即时生效（代理路径 1 秒重验真实断流）。
- 约三成死链是数据源常态，不预检，靠错误卡兜底。
- 老前端碰新后端：全部 schema 增量；`MediaChannel` 为联合类型，TS 编译器强制各处补齐 `'live'`。

## 测试

- server：清单改写 fixture（绝对/相对 URI、query 保留、HMAC 验签、scheme 白名单、坏行容错）、seg 防开放代理、上游 302 跟随、`LIVE_*` 错误码、`onSend` 分发、合成 Playback 含 web player 依赖的全部必填键、增量迁移。
- web：直播页渲染/分组切换/点击跳转、**播放引擎三级选择的判定测试**（stub `Hls.isSupported`/`canPlayType` 三种组合 → hls.js / 原生 src / 不支持卡）、播放错误卡降级、台标降级、直播源编辑器（URL 必填、保存后重读）、`media-shell.test` 加 live 路径、token 对比度（现有测试自动覆盖）。
- `ui:review` 场景后补。
