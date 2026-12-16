# 直播源二级页面设计

日期：2026-12-16 · 状态：已批准（对话中确认）

## 意图

`/media/live` 目前把所有直播源的频道合并成一个列表。改为两级：先选直播源，再看该源的频道。后端已就绪（`GET /live/channels?sourceId` 支持按源过滤、`GET /live/sources` 普通用户可访问且按权限过滤），改动全在 web 端。

## 设计

- **路由**：`/media/live` → 新的直播源选择页；`/media/live/:sourceId` → 现有频道页（分组标签 + 频道磁贴），按源过滤。`live/:sourceId` 声明在 `:channel/history|queue|favorites|player` 之后，这些既有路径不受影响（react-router 平分时先声明者胜）。
- **源选择页**：源卡片（名称 + 频道数 + 刷新失败标记），复用 `media-grid`/`media-tile` 样式，点击进入该源频道页。单个源不自动跳过——按用户要求先选择。
- **频道页**：`liveChannelsQuery` 带上 `sourceId`（key 含 sourceId，切换源重取）；tabs 行首加「‹ 源名」返回链接；h1 为源名；sourceId 未知（源已删/深链过期）→ 重定向回源列表。
- **播放流不变**：点击频道 → `livePlay` → `/media/live/player`。

## 非目标

源排序/搜索、自动跳过单源、服务端与 Android 改动、新 CSS 或新依赖。

## 测试

源选择页（渲染/点击跳转/空态/错误态）、频道页按源过滤（传参/分组链接带源路径/未知 sourceId 重定向/空源文案/liveSources 失败不误伤）、`matchRoutes` 断言既有路径优先级。
