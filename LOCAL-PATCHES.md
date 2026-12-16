# 本地补丁分支维护说明

本仓库 fork 自 [hectorqin/reader](https://github.com/hectorqin/reader)，用于阿里云上的自部署阅读器。

## 分支模型

- `main` — 与上游完全一致，**永不直接提交**。升级 = 从上游快进：
  ```sh
  git fetch upstream && git checkout main && git merge --ff-only upstream/main && git push origin main
  ```
- `local-patches` — 本地补丁分支（本分支）。所有自有修改都在这里，以补丁提交的形式
  叠在 `main` 之上。

## 升级流程（只从上游获取更新）

```sh
git fetch upstream
git checkout main && git merge --ff-only upstream/main && git push origin main
git checkout local-patches && git rebase upstream/main
# 有冲突时按提交逐个解决；解决后：
git push --force-with-lease origin local-patches
```

之后按上游 `server/Dockerfile` 重新构建镜像部署（或继续用原 reader-slim + 挂载补丁的
旧方案直到切换）。

## 补丁清单

1. `fix(web): keep footnote marker icons inline and let alignment override book typography`
   对应旧部署方案里 volume 挂载的 `web-patch/v4-client.js` / `v4-sw.js` /
   `ReaderPage-fix3-note-align.js` 两个修复：
   - 脚注角标图标保持行内，不再被章节插图规则 `display: block` 拉出去独占一行
     （`web/src/ui/shadow.ts`）；
   - 阅读设置的对齐选项通过 host 上的 `data-align` 属性盖过原书自带排版；
     选「跟随原书」时完全不动原书样式（`shadow.ts` + `reader-view.ts`）。

2. `feat(web): desktop paged reading becomes a WeRead-style two-column spread`
   桌面翻页模式改为微信读书式的双栏对页（仅 ≥60rem 且 reflowable；漫画/PDF 与
   48–60rem 窗口保持原桌面形态——footer 卡 + 页码滑杆不受影响）：
   - ≥60rem 时 paged 模式 `column-count: 2`（`web/src/ui/shadow.ts`），一个页 = 一个
     对页；桌面页边距翻倍（`2 × 页边距`）、中缝 `4 × 页边距`（≈96px），保持中缝
     = 2×栏内边距的精确铺排关系；步进边界恒为 clientWidth（`reader-view.ts`：
     `columnCount` 用 ceil 计半满末对页、`columnStride` 恒取 clientWidth——多栏
     条带以半页宽铺排时，末对页半满会使闭式解 stride 偏移到栏中间）；
   - `reader-screen[data-view]` + `[data-layout]`（`reader-screen.tsx` patch 写入）驱动
     `--desktop-page-width` 加宽到 `min(100rem, 100vw - 2×clamp(4rem,10vw,15rem))`，
     纸面/顶栏/页脚/右栏/阅读信息一起自适应宽高（`web/src/styles/reader.css`）；
     纸面上下悬浮（顶部贴顶栏下沿、底部留 4rem 背景空隙），顶部阅读信息的章节
     字段不再入纸（顶栏书名下已有章节行）、底部阅读信息以纯文字落背景；
   - 纸面内部预留常驻部件留白（上 2.25rem 作纸面内上边距——清顶栏的让位由纸面
     自身的 inset 承担、下 3.25rem 清翻页按钮，`shadow.ts`），
     `ReaderView.screenHeight` 扣除该留白后对齐行网格（`reader-view.ts`）——
     续栏首行不再被顶栏盖住半行；
   - 纸面底部两角新增「上一页/下一页」胶囊按钮（`reader-chrome.tsx` +
     `.reader-pager`），与键盘方向键同一条翻页路径，可跨章，随工具栏显隐；
   - 翻页模式下底部工具卡隐藏，其控件（工具/目录/朗读/外观/设置）以圆形
     RailButton 移入右侧悬浮栏，悬在纸缘外边距、垂直居中（`rail-action` 类 +
     桌面块 CSS），滚动模式底部工具卡不变；显隐规则用 `display: grid`（而非
     flex）——按钮自身的居中是 grid + place-items，flex 会丢水平居中使图标
     左偏 12px；
   - 点击区域翻页不再顺手收起工具栏（桌面宽度 ≥48rem 且翻页模式，
     `reader-screen.tsx` `desktopTapKeepsChrome`）：上游「点击翻页自动隐藏
     工具栏」是手机向规则（点击是主要翻页方式、工具栏盖字），桌面工具栏悬在
     正文之外，翻页时消失反而像 bug；中格「菜单」仍是显隐开关，手机端不变；
   - 阅读设置新增「分栏方式」（单页/双栏，默认双栏，按设备保存，仅翻页 +
     可重排版书籍时显示，位于「翻页方式」「翻页动画」之间）：reader-screen 写
     `data-columns`、reader-view 写 host `data-columns`，双栏对页的全部规则
     （shadow.ts 双栏几何、reader.css 纸面加宽/悬浮/footer 收起/右栏/翻页钮/
     读数重排）都以 `[data-columns="spread"]` 为门控；「单页」在所有桌面宽度
     回到原版形态（52rem 单栏 + 底部工具卡，无右栏动作/翻页钮），并补了页内
     常驻留白（`shadow.ts` ≥48rem 单页规则，3.5rem/3.25rem）——首行不再被
     悬浮顶栏盖住（48–60rem 区间的既有问题一并修复）；
   - 翻页/换章点击 400ms 消抖（`TURN_TAP_COOLDOWN_MS`，冷却内同列点击整体
     忽略），并取消翻页列里双击/三击的原生选词（`mousedown detail≥2` 才取消，
     拖拽选字不受影响；「菜单/无操作」列保留双击选词）——「点快了连点两次」
     不会再翻一页同时选中正文；
   - 桌面设备首次打开默认翻页模式（`store/settings.ts`，已存过设置的不受影响）；
   - 规范记录在 `docs/ui.md` §3.10.1。

3. `fix(web): open and close the reader outside React's flush`
   阅读器的 chrome 是命令式 React root，每次 `patch()` 都以 `flushSync` 同步落
   DOM；而 `ReaderPage` 的挂载/清理 effect 本身可能运行在 React 的 flush 里
   （任意一处 `flushSync` 都会把待处理的 passive effect 一并冲刷），于是嵌套
   flush/unmount 在控制台刷出成排警告（不影响行为，但淹没真实报错）：
   - `ReaderPage.tsx`：`screen.open()` 与 `screen.dispose()` 里的
     `this.ui.unmount()` 改到微任务执行（先取 `openAt` 再清空，cleanup 置
     `cancelled` 防重复挂载）；微任务仍先于浏览器绘制，打开无闪空；
   - `reader-screen.tsx`：`patch()` 开头对 `disposed` 早退（dispose 置位提前
     到方法首行，其内部 `closeAlternatives` 不再给已移除的容器渲染）；
     `renderChrome(sync = true)`，构造函数传 `false`——初始树只是占位，
     `open()` 的首个同步 patch 会在绘制前重画完整 chrome；
   - `shared/ui/render-root.ts`：`render(value, container, sync = true)`，
     `player.ts` 构造函数里的关闭图标绘制传 `false`（懒加载 `getPlayer` 首次
     访问发生在 App 外壳 effect 里）。
   实测：整页刷新 + SPA 往返 + 翻页/面板交互，控制台 0 条 React 警告。

4. `fix(web): the 字号 dial pulls inline font sizes into the scale`
   商业 EPUB（如中信版《适度不敬》）用**行内** `style="font-size:16px"` 的
   span 包裹正文——行内声明不会被任何继承字号移动，阅读器的字号缩放只撑大了
   容器：用户看到行距变宽、字纹丝不动。修复（`shadow.ts` +
   `reader-view.ts`）：
   - `fontScale ≠ 1`（用户明确调整字号）时 host 写
     `data-font-scale="on"`，规则
     `[style*='font-size:' i] { font-size: inherit !important }` 把行内字号
     拉回继承链，随阅读器缩放；
   - `fontScale = 1` 时规则关闭，原书排版（含版权页小字）逐字保留；
   - 书自带 `<style>` 的类规则**不覆盖**：类字号走继承/em 已随缩放，标题的
     相对排版（2em 等）保持形状。
   实测（注入行内 16px span）：scale=1 → 16px 原样；scale=1.4 → 22.4px；
   拨回 1 → 16px 恢复。

5. `fix(web): anchor typography changes on the words, not the strip fraction`
   在章节中部调行距/字号时，`applySettings` 保存的是**滚动比例**
   （`sectionOffset`），重排后按比例换算回页码——而同一 1.8 倍行距下每页容纳
   的字数完全不同，同一比例指向了别的句子：用户一拉滑杆，读的内容就变了。
   修复（`reader-view.ts`）：
   - 排版变化前（行距、字号、字体、页边距、缩进、段距、对齐）用**文字锚点**
     记录读者正在看的第一行：遍历本章文本节点、按视口顶带内的**逐行 rect**
     取最高的一行（`caret*FromPoint` 在窗口左上角会落在页边距或点按层上，
     必须先几何找行），再对该行做 caret 采样得到精确字符；
   - 重排后（rAF）把包含锚定字符的**栏**翻到窗口最前（翻页模式）或把该行提回
     视口顶部（滚动模式）——滚动模式恢复的是锚定行**原来的视口偏移**而非 y=0：
     翻页可能让顶行被裁掉上半截，每次都提到 0 会让位置逐次偏移 20px；无 caret API / 页首无文字时回退原有的比例恢复；
   - 锚点**跨连续调整保留**：只要锚定行仍在屏幕上，下一步调整继续用它。否则
     每一步都按"新的顶行"重采——重排后锚定行常落在栏中部，栏首是更早的句子，
     读者会被一步步往回拉半页。翻页离开后锚点自动失效（仅在仍可见时使用），
     视口变化不会把人拽回旧页。
   - 行首字符用**行内二分查找**定位（对锚定行的文本节点逐字符问"画在哪一行"）：
     早期的 `caretRangeFromPoint` 探针在真实应用里**永远失效**——正文在 Shadow
     DOM 内，document 级命中测试只会返回宿主元素，锚点退化为节点首字符。
   - 断栏重排（`break-before: column`）：翻页模式下把锚定行所在块在该字符处
     一分为二（Range 切分保留内联标记与高亮），后半段按"同段落续行"处理（去
     顶部边距/首行缩进，折叠前半段底边距），并在其前强制分栏——页面从此**从
     读者正在读的那一行开始**，微信读书式重排。同一时刻只保留一个断栏；下次
     测量前先撤销，自然分页是重切的基础；章节 DOM 重建时断栏随之消失。
   - 分页几何放宽到**整栏边界**（双栏下为半屏步长的倍数）：`scrollToColumnAt`
     与滚动吸附按栏距取整，翻页/拖拽从当前对齐位置整页步进，页码索引向读者
     所在的跨页取整。断栏栏若是全章最后一栏，自动追加一个空尾栏，否则 strip
     滚不到该栏起点，锚定行只能落在末屏右半。
   实测（生产书同款商业 EPUB）：行距 原书→1.8→原书 顶行与栏偏移逐字复原；
   字号 105%→130%→105% 同样精确；第二次 1.8 与第一次落点完全一致，无累积
   漂移。单测覆盖翻页/滚动/连续调整/失效锚点/断栏与撤销路径。

6. `fix(web): anchor viewport resizes on the visible line, not the strip fraction`
   用户反馈：反复拖拽改变窗口大小，每次内容都自动往后跳一大段。根因是
   resize 走 `restoreOffset` 的**比例回退**，而这条回退有两个互相放大的缺陷：
   - `measureWithin` 的比例分母是 `scrollWidth − clientWidth`（含尾部空隙、
     永远滚不到的幻影页边界），restore 却把比例乘以 `columnCount−1` 取整到
     **跨页边界**——断栏造成的「半跨页起始页」（奇数栏）无法被表达，四舍五
     入固定向上越过锚定栏，每次 restore 都前跳半跨页；
   - 每次 restore 落点又被 `measureWithin` 存回比例，误差**逐次累积**成棘轮，
     直到比例饱和在 1.0（末页）后随重排摆动。实测起点第 2 页，一个来回缩放
     序列后落到第 4 页。
   修复（`reader-view.ts`）：
   - **锚点常青**：`emitPosition` 在每个稳定页首（滚动停在整栏边界、非翻页
     动画中、旧锚不可见）自动采集当前首行为锚点——从没调过行距的读者 resize
     也有精确锚点。翻页动画（`.book-flow` 200ms `translateX` transform）期间
     不采样（rect 是被平移的几何，采到的是错误页的行），动画结束回调补采。
   - **resize 信任锚点**：`restoreOffset(resize=true)` 跳过可见性门（锚点至
     多比一次重排老，采自上一个稳定页首；门是为「翻页遗弃的旧锚」设的），
     直接走 `restoreReflowAnchor` 按字符级锚定 + 断栏重排；动画进行中的
     resize 例外（几何被 transform 污染，回退 px 对齐）。
   - **无锚回退改为 px 对齐**：`scrollToColumnAt(当前 scrollLeft)`——浏览器
     在重排时保住了像素偏移，把包含它的栏翻到最前即可，向下取整绝不前跳；
     每次 resize 都从「当前屏幕上的内容」重新出发，不再复利。
   - `anchorStartsColumn` 改按**栏归属**判定（行的中点落在锚字符同一对栏界
     之间），不再用锚字符自身 8px 宽的小矩形做水平重叠——重排把锚字符挤出
     窗口左缘几十像素时，旧判定扫描空转返回 true，跳过断栏手术，首行停在
     栏自然首行（锚定行上方 1–7 行），表现为「翻页后第一次缩放跳几行」。
   - `lineStartOffset` 的行谓词改为**阅读顺序**（更高，或同顶且完全在锚行左
     侧=前一栏）：页面首行若是段落续行，其文本节点的前几个字符排在前一栏
     **同一高度**，纯纵向测试认不出，锚点退化为节点首字符（前一行尾部）。
   - **block 断栏补 `margin-top: 0`**（split 路径原本就有）：断栏块的段落顶
     距使其首行比右栏首行低 ~14px，「最高行」采集于是采到**右栏**的顶行，
     锚点逐栏前漂；这是生产中文书（段落 margin 大）才暴露的路径，英文书多
     走 split 所以不触发。
   实测（dev，中英文两本商业 EPUB）：第 2 页 13 步缩放往返（1466→980→1466）
   首行零漂移；调行距后同样零漂移；章节末页（原「比例饱和摆动」重灾区）零
   漂移；翻页后首次缩放零漂移；滚动模式行为不变。单测 +3：resize 信任不可
   见锚、无锚 px 对齐且幂等、稳定页首自动补锚。

7. `feat(auth): two-step verification (TOTP) passwordless login`
   两步验证：开启后可用验证器 App 的 6 位动态码免密登录；密码登录降为第一步，
   通过后必须再补一次动态码（真双因素，不是快捷方式）。改动全在新文件，上游
   文件只做加行式接线，rebase 时冲突面最小：
   - 后端 `server/src/services/totp.ts`（新）：secret AES-256-GCM 加密存
     `user_totp` 表（密钥 `DATA_DIR/totp.key`，`READER_TOTP_SECRET` 可覆盖），
     ±1 时间窗、重放保护（`last_step`）、8 个 SHA256 恢复码（一次一用）、
     `auth_version+1` + 撤销全部会话。
   - `server/src/http/routes/totp.ts`（新）：setup/enable/disable/status/
     admin reset/免密登录 6 个端点；`auth-protection.ts` 把免密登录并入
     login 的限流预算，并加一层与 IP 无关的账号级配额（20 次失败/15 分，
     密码登录共用）——只有 10^6 码空间，只按 IP 记账时换 IP 就能线性放大。
     密码登录在 `routes/auth.ts` 签发后即弃并抛
     `TOTP_REQUIRED`，客户端再带着动态码调 `/auth/login/totp`。
   - 前端 `web/src/features/totp/TotpSettings.tsx`（新，账号页）：
     二维码用懒加载的 `uqr`（唯一的 web 新依赖）在本地从 otpauth URI 生成，
     手输密钥兜底；恢复码一次性展示（复制/下载）。登录页在 `/instance`
     的 `features.totp` 为真时才显示「使用验证器登录」，新旧两端错配安全。
   - 找回：恢复码自助登录，或管理员在「用户管理」里重置（admin 行不显示，
     自救走账号页关闭）。
   - 2FA 管理端点把「输入错了」当 400（不是 401）：否则客户端会把输错密码
     当成会话失效，一秒钟踢人回登录页。
     设计与威胁分析见 `docs/two-step-verification.md`。

8. `feat(media): live tv channel`（直播频道，2026-12-15 上线，当前镜像 `reader-patched:20261215-6`）
    影音区第四频道「直播」，配置与样式对齐媒体库管理，仅 web（Android 属上游自建）：
   - 服务端：media.db 增量表 `live_sources/live_source_users/live_channels/live_sessions`；
     容错 m3u 解析（坏行、畸形 `%`、纯文本清单）；直播源 CRUD / 访问权限 / 刷新 / 频道列表 /
     票据播放；`/api/v1/media/streams/live/:session` 改写清单代理（按最终 URL 解析相对分片、
     嵌套清单与 `EXT-X-KEY/MAP` URI 二次改写、HMAC 分片签名、Range/206 透传、10s 超时、错误统一
     502 `LIVE_UPSTREAM_UNAVAILABLE`/`LIVE_UNSUPPORTED_SOURCE`）；`onSend` 流监控对直播分片生效
     （撤权约 1 秒断流）。
   - Web：侧栏第四频道 + 直播页（分组标签、频道磁贴，台标失败首字降级）+ 直播源管理页
     （新建预填 best-fan `cn_all.m3u8`，编辑/权限/删除/立即刷新/状态卡）。播放引擎能力三级降级：
     MSE→hls.js（独立按需 chunk）、原生 HLS→`video.src`、都没有→错误卡（浏览/管理零 MSE 依赖）；
     自动播放被拒→静音重试→「点击播放」浮层；起播 10s 超时错误卡；hls.js 网络/媒质错误各限重试 2 次。
   - 新增入口并入「新建媒体库」表单（`5a95b34`）：内容类型选「直播」时接入方式变为「URL 地址」，
     填名称与 m3u/m3u8 订阅地址后「创建并刷新」，不再有单独的「新建直播源」页面；默认预填
     jsDelivr 镜像地址（阿里云无法直连 raw.githubusercontent.com）；直播源同时展示在共用媒体库
     管理列表里（可编辑/权限/立即刷新/删除）。
   - 实测：best-fan `cn_all.m3u8` 473 频道、刷新 713ms；抽测 10 频道 5 通/2 跳转/3 超时，仅 1 个给
     CORS 头、462/473 为 http——故播放主路径是服务端代理而非浏览器直连。
   - 刷新校验（`reader-patched:20261215-5`）：线上实测外链清单 473 条中约四成已死，且清单标注的
     `response-time` 过期，UI 按它排序把死链排在最前（央视频道前 12 全挂，点到的 4 个频道全是死链或
     超时）。刷新改为并发探测每个频道清单（4s 超时、48 并发，仅保留返回 `#EXTM3U` 的频道），以实测
     延迟替换标注并排序；全部探测失败时保留旧频道并报错。线上实测刷新 17.7s，保留 285/473 个频道，
     公网经代理选集播放通过（只校验清单，极少数分片级死链仍可能起播失败）。
   - 播放修复（`reader-patched:20261215-6`，经用户 Edge 真实页面排查）：公网经代理下载单个 TS 分片
     仅约 450KB/s（CCTV14 5.5MB 首片超 10s），而直播起播 10s 兜底直接把仍在下载的频道判失败；
     失败后 `VideoControls` 未订阅 `player.error`，页面停在无限加载而非错误卡。修复：起播兜底放宽到
     30s（hls.js 分片超时 45s，超时文案区分加载超时）；`VideoControls` 订阅 error 实时渲染错误卡；
     刷新校验追加首分片 Range 探测，过滤死分片与 <300kbps 音频线，并按实测码率升序排列（低码率频道
     优先，适配阿里云小带宽）。线上刷新 25.7s 保留 275 个频道；浏览器实测湖南卫视 ~2.4s 起播并连续
     播放 10s+（1280×720，无错误卡）。PWA 旧缓存的浏览器需点「新版本已准备好 → 立即更新」才加载新代码。
     注意：高码率 HD 频道仍可能因服务器出口带宽不足而缓冲/失败。
   - 测试：服务端直播 37 项、Web 直播相关 39 项；全量相对基线无新增失败（预存环境失败未修）。
   - 设计与计划：`docs/superpowers/specs/2026-12-15-live-tv-channel-design.md`、
     `docs/superpowers/plans/2026-12-15-live-tv-channel.md`。

9. `feat(media): two-level live page by source`（直播源二级页，2026-12-16 上线，当前镜像 `reader-patched:20261216-1`）
    直播页从「所有源频道合并」改为两级：`/media/live` 是直播源选择页（源卡片：名称 + 频道数 +
    刷新失败标记，单源不自动跳过——按用户要求先选择）；`/media/live/:sourceId` 是该源频道页
    （分组标签 + 磁贴照旧，tabs 行首「‹ 源名」返回链接，未知/已删 sourceId 重定向回选择页）。
    纯 web 改动——服务端 `GET /live/channels?sourceId` 与 `GET /live/sources` 已支持。路由
    `live/:sourceId` 声明在 `:channel/{history,queue,favorites,player,settings}` 之后（react-router
    平分时先声明者胜，`matchRoutes` 测试钉死）；`liveChannelsQuery` 的 key 增 sourceId，切源自动重取。
    同批 `style(web)`：视频舞台卡片化 + glass 主题视频工作区。测试：直播相关新增/改写 12 项全绿，
    全量相对基线无新增失败。设计与计划：`docs/superpowers/specs/2026-12-16-live-source-two-level-design.md`、
    `docs/superpowers/plans/2026-12-16-live-source-two-level.md`。

10. `fix(media): live sources join the library list; per-source refresh`（直播源并入媒体库列表 + 按源刷新，2026-12-16）
    媒体库管理页两处修正：①直播源不再是页面底部的独立区块——与媒体库共用同一条管理条
    （「N 个媒体库 · M 个直播源」）和同一张 `media-library-list` 列表；「还没有媒体库」空状态只在
    媒体库与直播源都为空时出现（live 查询进行中也不闪现）。②「立即刷新」此前整表共享一个 busy
    标志，点任一卡全部卡都显示「刷新中…」且互相阻塞（服务端本就按 id 刷新，纯前端状态问题）；
    改为 `busyIds` 按源单飞：只有被点的卡进入「刷新中…」，不同源可同时各自刷新，编辑/删除仍在
    任一动作进行时禁用；刷新失败也重读列表（`last_refresh_*` 要上卡）。`LiveManager` 拆出
    `LiveSourceCard` 单卡组件（删除确认随卡）。测试：live-manager 新增按卡刷新断言，
    media-libraries-live-section 新增合并列表/无假空状态/并发按源刷新断言；全量相对基线无新增失败。

## 构建与部署（aliyun）

**日常部署用 `scripts/deploy-aliyun.sh`（~15MB 传输），300MB 整镜像只在依赖变化时重建。**

原理：基础镜像（node:24-alpine + ffmpeg + node_modules，`WITH_CHROMIUM=false`）常驻服务器，
# /home/chengshi/reader-app/<tag>/{dist,web} 存放每次的代码产物，
# /home/chengshi/reader-app/live 是指向当前版本的
# symlink（2026-12-16 已切换上线；不用 /srv/reader/app 是因为 /srv 归 root，
# ssh 用户 chengshi 无免密 sudo），容器以只读挂载 `live/dist → /app/dist`、`live/web → /app/web`。rsync 只传变化文件；
重建容器（`--force-recreate`）时 Docker 才重新解析 symlink，这是版本切换生效的机制。

```sh
# 日常（改完代码后）：build 两包 → rsync ~15MB → 切 symlink → 重建容器 → 健康检查
./scripts/deploy-aliyun.sh            # deploy；版本目录保留最近 3 个，更旧的自动清理
./scripts/deploy-aliyun.sh rollback 20261216-1010   # 回滚 = symlink 指回旧目录

# 仅当 server/package-lock.json 或 web/package-lock.json 变了：
./scripts/deploy-aliyun.sh base       # buildx 构建 reader-base:latest → docker save | ssh docker load
```

服务器 `/home/chengshi/reader-deploy/aliyun-compose.yml` 一次性改动（首次切换时）：

```yaml
image: reader-base:latest
volumes:
  - /srv/books:/books:ro
  - /srv/reader/data:/data
  - /home/chengshi/reader-app/live/dist:/app/dist:ro
  - /home/chengshi/reader-app/live/web:/app/web:ro
```

注意：
- `WEB_DIR=/app/web` 是镜像内默认值，指向挂载点，无需在 compose 里重复设置。
- 挂载目录属 chengshi、默认 644，容器内 unprivileged `reader` 用户可读；勿改成像 600 的私有权限。
- PWA 客户端会停在旧 bundle，需点「新版本已准备好 → 立即更新」才加载新代码。
- `docker save` 整镜像流式传输仅剩 base 这一条路径；历史方案（`reader-patched:<tag>`
  每次全量 save/load）已被本方案取代。

备份 = 整个 `/srv/reader/data` 目录：`reader.db`、`media.db`、`token.secret` 与
两步验证密钥 `totp.key` 缺一不可（丢了 `totp.key`，已验证用户的动态码全部失效，
但恢复码还能登录，登录后关闭再重开两步验证即可）。

上游若已修复同类问题，rebase 时丢弃对应提交即可。
