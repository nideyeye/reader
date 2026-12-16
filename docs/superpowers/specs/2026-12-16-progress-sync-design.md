# 阅读进度多端协同合并 — 设计文档

日期：2026-12-16
状态：待确认

## 意图与为什么

线上进度同步是纯 `updatedAt` 最后写入者胜（LWW，`server/src/services/sync.ts` `upsertProgress`）。LWW 把"坏写入"和"好写入"同权，因此自建用户的进度**动不动被清空重读**：

1. 一台设备打开书时 locator 恢复失败，落在第 1 页；几秒后它上报 0%，因其 `updatedAt` 最新，直接覆盖另一台设备的 80%。
2. 时钟偏快的设备永远赢，且败者的位置永久丢失（`reading_progress_history` 只能手动找回）。
3. 设备离线 reading 一段时间，重连后旧快照以更新的 `updatedAt` 到达，倒退覆盖。

业界（Kindle Whispersync 双轨制、微信读书等云端权威做法）的共识是：**进度不是单一标量，要分维度合并**。本设计把进度拆成三个维度，对应用户提出的三点：

1. **最远读到哪**（high-water mark）— 结构上永不清零；
2. **在当前位置的真实停留时长** — 区分"真实重读"与"恢复失败的事故写入"；
3. **端云缓存差距** — 打开书时以服务器最远进度为基准做恢复决策。

## 目标 / 非目标 / 反目标

**目标**

- 任何设备、任何故障模式下，都不丢失"这本书读到过的最远位置"。
- 显著倒退的写入必须附带真实性证据（停留时长 / 用户显式跳转）才能生效。
- 旧设备重放的过期写入可被识别并忽略。
- 老版本客户端继续可用（只发旧字段），且其倒退写入同样被守门拦截（立即止血线上问题）。
- 多用户完全隔离：所有规则按 `(user_id, book_id)` 生效，用户之间永不互相影响。

**非目标**

- 不改书的身份规则（book id 仍为 `identifier + 内容哈希`，文件换了字节+identifier 就是新书——那是上一个话题，另行处理）。
- 不做设备间实时推送（无 WebSocket 变更），恢复仍发生在"打开书"时。
- 不动 media 侧的播放进度（`media/user-state` 是另一套体系）。
- 不引入完整版本向量/CRDT 库。

**反目标**

- 引入需要全端同时升级才能用的协议（自建用户升级很晚，schema 必须增量、协议必须向后兼容）。
- 让"跳回前面看一眼"变得困难——正常小步回退、目录跳转必须畅通。

## 方案对比（已与需求方确认）

| 方案 | 内容 | 结论 |
|------|------|------|
| A. Kindle 双轨制 | 每本书存 `furthest`（最远进度，max 合并）+ `current`（当前位置） | ✅ 采纳：furthest 是"永不清零"的结构性保证 |
| B. 服务端守门 | 显著倒退的写入需停留时长证据 / 显式跳转标记才接受 | ✅ 采纳：拦截恢复失败的 0% 写入 |
| C. 版本向量 CRDT | 每设备单调计数，精确区分重放与并发 | ⚠️ 采纳轻量切片：`clientId + 单调 seq` 做重放检测。全套不要——进度按用户隔离，多用户不产生跨用户冲突；单读者场景向量时钟收益配不上协议复杂度 |

需求方原话选择："全部都要，既有多用户使用，同时也有单用户多设备场景"。多用户隔离已由现有主键 `(user_id, book_id)` 结构性满足，本设计不为此增加任何机制。

## 数据模型（全部增量，符合 schema 的 additive 约束）

`server/src/db/schema.ts` `reading_progress` 新列（带默认值 + 迁移回填）：

```sql
ALTER TABLE reading_progress ADD COLUMN furthest_percentage REAL NOT NULL DEFAULT 0;
ALTER TABLE reading_progress ADD COLUMN furthest_locator TEXT NOT NULL DEFAULT '';
ALTER TABLE reading_progress ADD COLUMN furthest_chapter_title TEXT NOT NULL DEFAULT '';
ALTER TABLE reading_progress ADD COLUMN furthest_device TEXT NOT NULL DEFAULT '';
ALTER TABLE reading_progress ADD COLUMN furthest_at INTEGER NOT NULL DEFAULT 0;
-- C-lite：写入设备与该设备的单调序号，用于重放检测
ALTER TABLE reading_progress ADD COLUMN client_id TEXT NOT NULL DEFAULT '';
ALTER TABLE reading_progress ADD COLUMN device_seq INTEGER NOT NULL DEFAULT 0;
```

迁移回填：存量行 `furthest_* = 现有 locator/percentage/chapter_title/device`，`furthest_at = updated_at`。

每设备的当前位置不需要新表：`reading_progress_history` 已经按设备维护"该设备最新一条会话记录"（`recordHistory` 的 continues 合并逻辑），每设备 current 可从它派生。

## 协议变更

**push**（`POST /api/sync` 的 `progress[]` 项）新增可选字段：

| 字段 | 含义 | 缺省（老客户端） |
|------|------|------|
| `clientId` | 设备安装 id（复用 `reader.clientId.v1`，时长统计已在用） | `''` |
| `seq` | 该设备单调递增序号，每次进度写入 +1 | `0` |
| `sessionSeconds` | 本次打开书的**主动阅读**累计秒数（时长统计已在统计同类数据） | `0` |
| `explicit` | 用户显式指令：目录跳转 / 笔记跳转 / 进度历史恢复 / 进度条拖动 | `false` |

**pull**：progress 行附带 `furthest_*` 字段；`device_seq` 不下发（纯服务器用途）。

## 核心合并算法（`upsertProgress` 重写）

常量（集中在 sync.ts 顶部，可后续调）：`EPS = 0.5`（浮点抖动容差，百分点）、`REG = 5.0`（显著倒退门槛，与现有 `HISTORY_JUMP` 一致）、`DWELL_MIN = 120`（秒）。

```
合并(incoming, stored):
  # 1. 最远进度：max 合并，任何情况下只增不减
  if incoming.percentage > stored.furthest_percentage + EPS:
      furthest_* ← incoming（locator/chapter/device/at）

  # 2. 重放检测（C-lite）。显式指令绕过：用户明确下的命令绝不被静默吞掉
  if not incoming.explicit
     且 incoming.clientId 非空 且 incoming.clientId == stored.client_id
     且 incoming.seq <= stored.device_seq
     且 incoming.percentage <= stored.percentage:
      仅记 history；不动 current/furthest；return
  # seq 计数器存安装级 kv（与 reader.clientId.v1 同层），换账号不清零。
  # 残留风险：整站数据被清后 seq 归零，该设备的过期重放会退回由内容规则裁决
  # （furthest 完好、停留门槛仍在）——伤害有界，接受。

  # 3. current 接受判定
  delta = incoming.percentage - stored.percentage
  if delta >= -EPS:                      # 前进（含持平）
      接受为 current                        # 注意：不看时钟——内容因果优先于设备时钟
  elif delta > -REG:                     # 小步回退（翻回一两页）
      接受为 current
  else:                                  # 显著倒退（> 5 个百分点）
      if incoming.explicit 或 incoming.sessionSeconds >= DWELL_MIN:
          接受为 current                    # 真实重读 / 用户明确要求
      else:
          拒绝：只记 history，行不动        # 恢复失败的事故写入，线上痛点在此被杀死
          # 静默：响应计数器不计入 accepted 也不计入 rejected
          # （rejected 仅指格式非法）；无用户可见 toast。继续阅读满 DWELL_MIN
          # 后下一次写入自然通过，自愈。

  # 4. 接受 current 时同步更新 client_id / device_seq / updated_at
```

要点：

- **前进不看时钟**：`updatedAt` 只在同向写入的平局裁决中用。前进的写入即使设备时钟慢也接受——这直接修复时钟偏快设备永久霸榜的问题。
- **被拒绝的写入也进 history**（schema 注释已承诺"Every valid progress write lands here too"），用户永远可以在进度历史里找回。
- 多设备并发前进：两次都接受，后到者覆盖，两者都前进，无害。

## 恢复算法（客户端 `restorePosition` 改造）

```
打开书:
  拉 server progress（含 furthest）+ 本地 offline current（现有时序保留）
  # 目标 = 三个候选中百分比最高者；本地领先（离线读到更远、push 未落地）时
  # 直接开本地位置，不弹任何指向过去的选项
  目标 = argmax(本地 current, server current, server furthest) by percentage
  if 目标 == 本地 current:
      直接开本地；不弹窗（随后的正常 push 会把服务器水位推上来）
  elif 本地 current 与目标差距 > EPS:
      弹双选项："跳到最远（80%）"（默认高亮）/ "从本设备位置（23%）继续"
      # 双方百分比都写在按钮上，点击即知情同意
  else:
      直接跳目标（现行为，toast 文案保留）
  选"从本设备继续" = 显式指令：立即以 explicit=true 推送（一次点击即生效，
      不等停留时长积累——否则同一弹窗每次打开都会重现）
  locator 解析失败时:
      依次尝试：章节引用回退（现有 goToChapterRef）→ furthest 的章节引用 → 第 1 页
      从第 1 页起步时，在用户真实翻页/滚动前 **不 flush 进度**（客户端第二道防线）
```

现有"已跳到其他设备上更新的阅读位置"toast 升级为上述双选项（仅在差距明显时出现；同书多设备正常接力不弹窗）。

## 客户端改造点

- `ui/reader-screen.tsx` `flushProgress`：附带 `clientId / seq / sessionSeconds / explicit`；`seq` 计数器持久化在**安装级 kv**（与 `reader.clientId.v1` 同层，键如 `reader.deviceSeq.v1`——换账号不清零，防重放检测被 seq 重置击穿）；`sessionSeconds` 复用时长统计的会话秒数来源；目录/笔记/进度历史/进度条跳转置 `explicit`；恢复弹窗选"从本设备继续"也置 `explicit` 并立即推送。
- `store/offline.ts`：progress 记录新增 furthest 相关字段的存取（additive）。
- `restorePosition`：按上述算法改。
- Android：进度经 web 桥走同一链路；`android/contract.md` 契约如需新增桥方法，实现时核对 `android/scripts/check-shell.sh` 约束（预计不需要——Android 走 WebView 内的同一 JS 逻辑）。

## 老客户端兼容

- 老客户端 push 不带新字段 → `clientId='' / seq=0 / sessionSeconds=0 / explicit=false`：前进写入照常接受；显著倒退因无证据被拒 → **老设备的"开书即清零"bug 立即止血**，无需等全端升级。
- 老客户端 pull 多收 furthest 字段：JSON 宽松解析，多余字段被忽略，无影响。

## 边界情况

- **显式跳转回前面**：`explicit` 直接放行 current 倒退，furthest 不动——"跳回去查一个设定"零摩擦。
- **重读全书**：倒退 + 停留 2 分钟以上即放行；之后正常前进会刷新 current，furthest 保持旧值（Kindle 同行为）。
- **parse_version 升级导致全书重解析**：章节结构若平移，百分比小偏差被 `EPS` 吸收；大偏差走"显著倒退需证据"，最坏情况是那次重解析后的正常阅读头几分钟被当作重读证据积累——不影响 furthest。
- **新书的首次写入**：无存量行时直接插入，furthest = 该写入；0% 是合法 furthest（书确实没读过）。
- **漫画/PDF**：percentage 为页码线性比例，序关系成立，规则通用。
- **同一书两份副本**：不同 book id，各自独立走本规则（书身份问题不在本设计范围）。

## 测试要求

- 服务器合并单测（`sync.ts`）：前进/持平/小步回退/显著倒退有证据/显著倒退无证据/重放检测（含 explicit 绕过、seq 重置后的退化路径）/furthest 只增不减/时钟偏慢的前进写入/多设备并发/老客户端无新字段/守门拒绝不计入 accepted 或 rejected。
- 迁移回填测试：存量行 furthest 回填正确。
- web 端：`restorePosition` 三分支（本地领先开本地不弹窗/本地落后弹双选项/差距小直接跳）、零写入抑制、seq 单调递增且换账号不清零、explicit 标记的设置点（含恢复弹窗选择）。

## 留给实现者的决定

- 常量数值微调（EPS/REG/DWELL_MIN）与是否做成经营设置。
- 双选项恢复 UI 的具体形态（遵循 `ui/sheet.tsx`/`ui/dialog.tsx` 既有组件）。
- `sessionSeconds` 的具体来源字段（时长统计会话里的活跃秒数）。
- `seq` 在 Android 多进程下的持久化细节。
