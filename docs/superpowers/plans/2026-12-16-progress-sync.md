# 阅读进度多端协同合并 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把进度从单一 LWW 改为"furthest 水位线 + 回退守门 + 重放检测 + 端云差距恢复决策"，使任何设备的故障写入都不能清空阅读进度。

**Architecture:** 服务器 `reading_progress` 增量加 furthest 五列与 `client_id`/`device_seq` 两列；`SyncService.upsertProgress` 从 LWW 改为按内容因果（前进/小步回退放行，显著倒退需停留时长或显式跳转证据）合并；客户端上报附带 `clientId/seq/sessionSeconds/explicit` 证据字段，恢复流程改为三候选取最大并支持双选项弹窗。

**Tech Stack:** Node 22 + Fastify + node:sqlite（server，`tsx --test`）；React 19 + Vitest（web）。

**Spec:** `docs/superpowers/specs/2026-12-16-progress-sync-design.md`（执行者必须同时读；本文以它为准，含四个已裁决问题：弹窗选择=explicit、explicit 绕过重放检测、恢复目标=三候选 argmax、守门拒绝静默）。

## Global Constraints

- percentage 全链路是 **0..1 小数**（`clampPercentage`，sync.ts:546），不是 0-100。
- 常量（sync.ts 顶部，与 `HISTORY_*` 并列）：`PROGRESS_EPSILON = 0.005`、`PROGRESS_REGRESSION = 0.05`、`PROGRESS_DWELL_MIN_SECONDS = 120`。
- schema 只增不改：新列全部带默认值（`server/src/db/schema.ts` 顶部注释的约束）。
- 老客户端 push 不带新字段必须继续工作，且其无证据倒退写入被守门拦截。
- 守门拒绝的写入：进 `reading_progress_history`，**不计入** push 响应的 `accepted` 也不计入 `rejected`（`rejected` 仍仅指格式非法）。
- 提交遵循 Conventional Commits；Prettier width 120 单引号（pre-commit 会跑）。
- 命令一律在仓库根跑：`npm run typecheck --prefix server`、`cd server && npx tsx --test test/<file>`、`npm run typecheck --prefix web`、`cd web && npx vitest run test/<file>`。

## Review Focus

按规范隐含但单测最易漏的输入排序；每条已钉进对应任务的测试步骤。

1. 时钟偏慢设备的前进写入必须被接受（内容因果优先于设备时钟）→ Task 2 步骤 1 的 `clock behind forward write accepted`。
2. explicit 写入必须绕过重放检测（清缓存/换账号后不被吞）→ Task 2 的 `explicit bypasses replay detection`。
3. 旧客户端 PUT `/api/v1/sync/progress/:bookId` 不带新字段不得清空已存 `client_id`/`device_seq` → Task 3 的路由测试。
4. furthest 更新必须 bump `sync_revision`，否则其他设备永远拉不到新水位 → Task 1 步骤 1 的触发器断言。
5. 恢复失败落在第 1 页后、用户未真实翻页前，不得 flush 0% 写入（客户端第二道防线）→ Task 5 步骤 3 实现 + Task 6 步骤 3 冒烟验证（hold 是组件内一个 if，不值组件级测试，风险已在冒烟步骤点名）。

---

### Task 1: Schema — furthest 与证据列（含迁移回填、同步触发器）

**Files:**
- Modify: `server/src/db/schema.ts`
- Test: `server/test/sync-progress-merge.test.ts`（新建，本任务先建骨架）

**Interfaces:**
- Produces: 导出常量 `PROGRESS_FURTHEST_BACKFILL_SQL: string`（被 `MIGRATIONS_SQL` 模板内插，也可在测试里单独执行）。
- Produces: `reading_progress` 新列 `furthest_percentage REAL NOT NULL DEFAULT 0`、`furthest_locator TEXT NOT NULL DEFAULT ''`、`furthest_chapter_title TEXT NOT NULL DEFAULT ''`、`furthest_device TEXT NOT NULL DEFAULT ''`、`furthest_at INTEGER NOT NULL DEFAULT 0`、`client_id TEXT NOT NULL DEFAULT ''`、`device_seq INTEGER NOT NULL DEFAULT 0`。Task 2 依赖这些列名。

- [ ] **Step 1: 写失败测试**（`server/test/sync-progress-merge.test.ts`，仿 `server/test/sync-cursor.test.ts` 的 `new Db(':memory:')` + `seed()` 骨架）

```ts
test('furthest backfill converges and is idempotent', () => {
  const db = new Db(':memory:');
  seed(db); // 复制 sync-cursor.test.ts 的 seed：users + books 两行
  db.run(
    `INSERT INTO reading_progress(user_id,book_id,locator,percentage,chapter_title,device,updated_at)
     VALUES('user','book','ch5',0.8,'five','phone',1000)`,
  );
  db.run(PROGRESS_FURTHEST_BACKFILL_SQL);
  db.run(PROGRESS_FURTHEST_BACKFILL_SQL); // 幂等：每次启动都会重跑
  const row = db.get<{ furthest_percentage: number; furthest_locator: string; furthest_at: number }>(
    'SELECT furthest_percentage, furthest_locator, furthest_at FROM reading_progress',
  );
  assert.equal(row!.furthest_percentage, 0.8);
  assert.equal(row!.furthest_locator, 'ch5');
  assert.equal(row!.furthest_at, 1000);
});

test('furthest update bumps sync_revision so other devices pull it', () => {
  const db = new Db(':memory:');
  seed(db);
  const sync = new SyncService(db, new ShelfService(db));
  sync.push('user', { progress: [progress('book', 1000)] });
  const before = sync.pull('user', 0);
  db.run(`UPDATE reading_progress SET furthest_percentage = 0.9, furthest_locator = 'ch9' WHERE user_id='user' AND book_id='book'`);
  const after = sync.pull('user', before.serverTime);
  assert.equal(after.progress.length, 1); // 触发器已因 furthest 列更新而 bump revision
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd server && npx tsx --test test/sync-progress-merge.test.ts`
Expected: FAIL（`PROGRESS_FURTHEST_BACKFILL_SQL` 未导出 / 无 furthest 列）

- [ ] **Step 3: 改 `server/src/db/schema.ts` 三处**

1. `SCHEMA_SQL` 的 `CREATE TABLE reading_progress` 定义里追加上述 7 列（新装库直接有）。
2. `MIGRATIONS_SQL` 末尾追加 7 条 `ALTER TABLE reading_progress ADD COLUMN ...`（老库升级路径），然后内插导出的回填语句：

```ts
export const PROGRESS_FURTHEST_BACKFILL_SQL = `
UPDATE reading_progress SET
  furthest_percentage = percentage, furthest_locator = locator,
  furthest_chapter_title = chapter_title, furthest_device = device, furthest_at = updated_at
WHERE furthest_at = 0 AND percentage > 0`;
```

（`MIGRATIONS_SQL = \`...${PROGRESS_FURTHEST_BACKFILL_SQL};\``；Applier 按分号拆分逐条执行，duplicate-column 静默跳过，回填语句靠 WHERE 收敛幂等。）

3. `SYNC_TRACKING_SQL` 中 `reading_progress` 触发器的 `fields` 数组追加五个 furthest 列（`UPDATE OF` 列表决定 furthest 写入是否 bump revision）。

- [ ] **Step 4: 跑测试确认通过 + 回归**

Run: `cd server && npx tsx --test test/sync-progress-merge.test.ts test/sync-cursor.test.ts`
Expected: PASS（含存量 sync-cursor 全部用例）

- [ ] **Step 5: Commit**

```bash
git add server/src/db/schema.ts server/test/sync-progress-merge.test.ts
git commit -m "feat(server): reading_progress 增加 furthest 水位线与设备证据列"
```

---

### Task 2: 服务器合并算法（upsertProgress 重写 + pull/progressFor 带出 furthest）

**Files:**
- Modify: `server/src/services/sync.ts`
- Test: `server/test/sync-progress-merge.test.ts`

**Interfaces:**
- Consumes: Task 1 的列名。
- Produces: `ProgressRecord` 增加可选字段 `clientId?: string; seq?: number; sessionSeconds?: number; explicit?: boolean;`（push 入参）与 `furthestPercentage?: number; furthestLocator?: string; furthestChapterTitle?: string; furthestDevice?: string; furthestAt?: number;`（仅 pull/progressFor 出参；**upsertProgress 忽略入参里的 furthest 字段**，furthest 只由服务器计算）。
- Produces: `upsertProgress` 私有方法返回 `'applied' | 'gate-dropped'`；`push()` 的 `accepted` 只统计 `'applied'`，`'gate-dropped'` 两个计数器都不进（`rejected` 语义不变）。
- Produces: 常量 `PROGRESS_EPSILON = 0.005`、`PROGRESS_REGRESSION = 0.05`、`PROGRESS_DWELL_MIN_SECONDS = 120`（sync.ts 顶部导出，web 端 Task 5 的 0.005 与之对应）。

- [ ] **Step 1: 写失败测试**（全部走 `sync.push('user', { progress: [...] })` 服务层，仿 sync-cursor.test.ts 的 `progress()` 工厂扩展为可传证据字段）

```ts
const pct = (sync: SyncService) => sync.progressFor('user', 'book')!;

test('forward write accepted regardless of device clock', () => {
  // 存量 current updatedAt=2000；新写入 percentage 更高但 updatedAt=1000
  sync.push('user', { progress: [{ ...progress('book', 2000) }] });
  sync.push('user', { progress: [{ ...progress('book', 1000), percentage: 0.9 }] });
  assert.equal(pct(sync).percentage, 0.9);
});

test('gate: big regression without evidence keeps current, records history', () => {
  sync.push('user', { progress: [{ ...progress('book', 2000), percentage: 0.8 }] });
  sync.push('user', { progress: [{ ...progress('book', 3000), percentage: 0.01 }] });
  const row = pct(sync);
  assert.equal(row.percentage, 0.8);       // current 不动
  assert.equal(row.updatedAt, 2000);       // 行未更新
  assert.ok(sync.progressHistory('user', 'book').length >= 1); // 拒绝的写入仍在历史
});

test('gate: big regression with dwell evidence accepted, furthest untouched', () => {
  sync.push('user', { progress: [{ ...progress('book', 2000), percentage: 0.8 }] });
  sync.push('user', { progress: [{ ...progress('book', 3000), percentage: 0.2, sessionSeconds: 130 }] });
  assert.equal(pct(sync).percentage, 0.2);
  assert.equal(pct(sync).furthestPercentage, 0.8);
});

test('gate: explicit regression accepted', () => {
  sync.push('user', { progress: [{ ...progress('book', 2000), percentage: 0.8 }] });
  sync.push('user', { progress: [{ ...progress('book', 3000), percentage: 0.2, explicit: true }] });
  assert.equal(pct(sync).percentage, 0.2);
});

test('small step back accepted without evidence', () => {
  sync.push('user', { progress: [{ ...progress('book', 2000), percentage: 0.8 }] });
  sync.push('user', { progress: [{ ...progress('book', 3000), percentage: 0.76 }] });
  assert.equal(pct(sync).percentage, 0.76);
});

test('furthest is the max across devices and never decreases', () => {
  sync.push('user', { progress: [{ ...progress('book', 1000), percentage: 0.8 }] });
  sync.push('user', { progress: [{ ...progress('book', 2000), percentage: 0.3 }] });
  sync.push('user', { progress: [{ ...progress('book', 3000), percentage: 0.95 }] });
  const row = pct(sync);
  assert.equal(row.furthestPercentage, 0.95);
  assert.equal(row.percentage, 0.95);
});

test('replay: same clientId older seq with lower-or-equal percentage dropped', () => {
  sync.push('user', { progress: [{ ...progress('book', 2000), percentage: 0.8, clientId: 'c1', seq: 5 }] });
  sync.push('user', { progress: [{ ...progress('book', 1000), percentage: 0.6, clientId: 'c1', seq: 3 }] });
  assert.equal(pct(sync).percentage, 0.8);
  assert.equal(pct(sync).deviceSeq ?? undefined, undefined); // seq 不出现在出参
  // 直接查库确认 device_seq 未回退：
  // SELECT device_seq FROM reading_progress → 5
});

test('explicit bypasses replay detection', () => {
  sync.push('user', { progress: [{ ...progress('book', 2000), percentage: 0.8, clientId: 'c1', seq: 5 }] });
  sync.push('user', { progress: [{ ...progress('book', 3000), percentage: 0.2, clientId: 'c1', seq: 3, explicit: true }] });
  assert.equal(pct(sync).percentage, 0.2);
});

test('gate-dropped writes count in neither accepted nor rejected', () => {
  sync.push('user', { progress: [{ ...progress('book', 2000), percentage: 0.8 }] });
  const result = sync.push('user', { progress: [{ ...progress('book', 3000), percentage: 0.01 }] });
  assert.equal(result.accepted, 0);
  assert.equal(result.rejected, 0);
});

test('old client (no evidence fields) regression is gate-dropped, forward works', () => {
  sync.push('user', { progress: [{ ...progress('book', 2000), percentage: 0.8 }] });
  assert.equal(sync.push('user', { progress: [{ ...progress('book', 3000), percentage: 0.01 }] }).accepted, 0);
  assert.equal(sync.push('user', { progress: [{ ...progress('book', 3000), percentage: 0.85 }] }).accepted, 1);
});

test('pull and progressFor expose furthest fields', () => {
  sync.push('user', { progress: [{ ...progress('book', 1000), percentage: 0.8 }] });
  const pulled = sync.pull('user', 0).progress[0]!;
  assert.equal(pulled.furthestPercentage, 0.8);
  assert.equal(sync.progressFor('user', 'book')!.furthestLocator, 'chapter1');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd server && npx tsx --test test/sync-progress-merge.test.ts`
Expected: FAIL（ProgressRecord 无新字段、合并仍是 LWW）

- [ ] **Step 3: 实现合并**（`server/src/services/sync.ts`）

1. `ProgressRecord` 接口加 Task 2 Interfaces 列出的可选字段；`SYNC_STRING_LIMITS` 加 `clientId: 128`；`validateSyncRecord` 对 `explicit`/`seq`/`sessionSeconds` 做可选类型校验（boolean / 非负安全整数 / 非负有限数），非法即 `badRequest`（格式错误才进 `rejected`）。
2. 三个常量按 Global Constraints 落在 `HISTORY_*` 旁。
3. `upsertProgress` 按规范伪代码重写（单 SQL 拆成先 `SELECT` 存量行再分支写，行数优先于单语句技巧）：
   - 无存量行 → INSERT，furthest = 该写入，`device_seq = seq ?? 0`，返回 `'applied'`。
   - 重放检测：`!explicit && clientId && clientId === stored.client_id && (seq ?? 0) <= stored.device_seq && percentage <= stored.percentage` → 只 `recordHistory`，返回 `'gate-dropped'`。
   - furthest：`percentage > stored.furthest_percentage + EPSILON` → UPDATE furthest 五列（`furthest_at` 用服务器 `Date.now()`）。
   - current 判定：`delta >= -EPSILON` → 接受（不看 updatedAt；`updatedAt` 仍在接受时写入并存 `MAX`，供排序展示）；`-REGRESSION < delta < -EPSILON` → 接受；否则按证据（`explicit || sessionSeconds >= DWELL_MIN_SECONDS`）接受或 `'gate-dropped'`。接受时同步写 `client_id`/`device_seq`。
   - 每条有效写入（含 gate-dropped）都 `recordHistory`（现状保留）。
4. `push()`：`upsertProgress` 返回 `'applied'` 才 `accepted += 1`。
5. `pullPage`/`progressFor` 的 SELECT 与映射加五个 furthest 列。

- [ ] **Step 4: 跑测试确认通过 + 全量回归**

Run: `cd server && npx tsx --test test/sync-progress-merge.test.ts test/sync-cursor.test.ts test/api.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add server/src/services/sync.ts server/test/sync-progress-merge.test.ts
git commit -m "feat(server): 进度合并改为 furthest 水位线+回退守门+重放检测"
```

---

### Task 3: HTTP 路由 — PUT progress 透传证据字段

**Files:**
- Modify: `server/src/http/routes/sync.ts`
- Test: `server/test/api.test.ts`（追加用例，用文件里现成的 `createUser` helper 与 app 实例）

**Interfaces:**
- Consumes: Task 2 的 `ProgressRecord` 新字段。
- Produces: PUT `/api/v1/sync/progress/:bookId` 转发 `body.clientId/seq/sessionSeconds/explicit`（缺省字段由服务层按"缺失即无证据/无重放信息"处理，**已存的 `client_id`/`device_seq` 不被清空**——`upsertProgress` 只在接受 current 时覆写这两列，且缺失时写 `stored` 原值）。

- [ ] **Step 1: 写失败测试**（api.test.ts 风格：`createUser` 拿 token → PUT 两次）

```ts
test('PUT progress keeps stored client_id and device_seq when fields absent', async () => {
  const session = await createUser('putprogress');
  await app.inject({ method: 'PUT', url: `/api/v1/sync/progress/book`, headers: authHeader(session),
    payload: { locator: 'ch1', percentage: 0.8, chapterTitle: 'one', device: 'a', updatedAt: 1000, clientId: 'c1', seq: 7 } });
  const second = await app.inject({ method: 'PUT', url: `/api/v1/sync/progress/book`, headers: authHeader(session),
    payload: { locator: 'ch2', percentage: 0.85, chapterTitle: 'two', device: 'a', updatedAt: 2000 } });
  assert.equal(second.statusCode, 200);
  // 直接查服务器 DB：client_id 仍 'c1'、device_seq 仍 7
});
```

（`authHeader` / app 变量名以 api.test.ts 现有写法为准——执行者照该文件相邻用例的注入方式抄。）

- [ ] **Step 2: 跑测试确认失败**

Run: `cd server && npx tsx --test test/api.test.ts --test-name-pattern="PUT progress keeps"`
Expected: FAIL（PUT 路由丢弃新字段）

- [ ] **Step 3: 改 PUT 路由**（`http/routes/sync.ts` 的 PUT handler，progress 数组项追加）

```ts
...(body.clientId !== undefined ? { clientId: body.clientId } : {}),
...(body.seq !== undefined ? { seq: body.seq } : {}),
...(body.sessionSeconds !== undefined ? { sessionSeconds: body.sessionSeconds } : {}),
...(body.explicit !== undefined ? { explicit: body.explicit } : {}),
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd server && npx tsx --test test/api.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add server/src/http/routes/sync.ts server/test/api.test.ts
git commit -m "feat(server): PUT progress 透传客户端证据字段"
```

---

### Task 4: web 上报链路 — 证据字段装配

**Files:**
- Modify: `web/src/api/types.ts`（`Progress` 加可选 `clientId?/seq?/sessionSeconds?/explicit?` 与五个 furthest 可选字段）
- Create: `web/src/core/device-seq.ts`
- Modify: `web/src/features/stats/reading-time.ts`（`sessionSeconds(bookId)` + 暴露 `installId`）
- Modify: `web/src/ui/reader-screen.tsx`（`flushProgress` 装配证据 + explicit 标记点）
- Modify: `web/src/app/runtime.ts`（向 ReaderScreen options 注入证据提供者；ReaderPage 处按现有 options 传递方式接线）
- Test: `web/test/device-seq.test.ts`（新建）、`web/test/reading-time-session.test.ts`（新建；reading-time.ts 已在 Vitest 范围，见 `vite.config.ts` 无排除）

**Interfaces:**
- Produces: `nextDeviceSeq(kv: { get(key: string): Promise<string|undefined>; set(key: string, value: string): Promise<void> }): Promise<number>` — 读 `reader.deviceSeq.v1`（十进制字符串），+1 写回并返回；键缺失从 0 起。
- Produces: `ReadingTimeTracker.sessionSeconds(bookId: string): number` — 本次 `start(bookId)` 以来的活跃秒数（整数；book 不符返回 0）。
- Produces: `ReadingTimeTracker.installId: string` — 现有 `clientId` 字段的只读暴露。
- Produces: ReaderScreen options 新增 `evidence: { installId(): string; nextSeq(): Promise<number>; sessionSeconds(bookId: string): number }`。

- [ ] **Step 1: 写失败测试**

```ts
// web/test/device-seq.test.ts
test('device seq increments and persists', async () => {
  const kv = memoryKv(); // 测试内 5 行假实现
  assert.equal(await nextDeviceSeq(kv), 1);
  assert.equal(await nextDeviceSeq(kv), 2);
  assert.equal(await nextDeviceSeq(memoryKvFrom(kv)), 3); // 同一存储续接
});

// web/test/reading-time-session.test.ts（reading-time.ts 现有测试文件的写法为准；tracker 可注入 now）
test('sessionSeconds accumulates active ticks and resets on start', () => {
  const tracker = makeTracker(); // 仿现有测试的 fake now/visibility
  tracker.start('book'); advance(30_000); tracker.tick();
  assert.ok(tracker.sessionSeconds('book') >= 29);
  tracker.start('other');
  assert.equal(tracker.sessionSeconds('book'), 0);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd web && npx vitest run test/device-seq.test.ts test/reading-time-session.test.ts`
Expected: FAIL（模块/方法不存在）

- [ ] **Step 3: 实现**

1. `web/src/core/device-seq.ts`：按 Produces 签名实现（~15 行）。
2. `reading-time.ts`：`tick()` 里在计入时长的分支累加 `sessionMs += end - from`（复用现有早退逻辑，未计入不加）；`start()` 清零；`sessionSeconds(bookId)` = `bookId === this.bookId ? Math.floor(this.sessionMs / 1000) : 0`；`get installId()` 返回现有 `clientId`。
3. `runtime.ts` + ReaderPage：组装 `evidence` 对象（`nextSeq` 调 `nextDeviceSeq(kv)`，kv 用运行时已有的 kv 实现——与 `reader.clientId.v1` 同一存储层）传入 ReaderScreen options。
4. `reader-screen.tsx` `flushProgress`：`setProgress` 的对象加 `clientId: this.options.evidence.installId()`、`seq: await this.options.evidence.nextSeq()`、`sessionSeconds: this.options.evidence.sessionSeconds(book.id)`、`explicit: this.pendingExplicit`（取后清 false）。`pendingExplicit` 在 `goToChapter`、`restoreHistory`、笔记跳转（`openLocator` 来自 note 的路径）、页码滑条 seek 处置 true；普通翻页/滚动不置。
5. `api/types.ts`：`Progress` 加上述可选字段（furthest 五字段 camelCase）。

- [ ] **Step 4: 跑测试确认通过 + web 全量回归**

Run: `cd web && npx vitest run && npx tsx --test test/api.test.ts`
Expected: PASS（node:test 的 api 套件不受类型可选字段影响）

- [ ] **Step 5: Commit**

```bash
git add web/src/api/types.ts web/src/core/device-seq.ts web/src/features/stats/reading-time.ts web/src/ui/reader-screen.tsx web/src/app/runtime.ts web/test/device-seq.test.ts web/test/reading-time-session.test.ts
git commit -m "feat(web): 进度上报附带设备证据字段"
```

---

### Task 5: 恢复流程 — 三候选 argmax + 双选项弹窗 + 零写入抑制

**Files:**
- Create: `web/src/ui/restore-target.ts`
- Modify: `web/src/ui/reader-screen.tsx`（`restorePosition` 改造、hold 标记、弹窗状态）
- Test: `web/test/restore-target.test.ts`（新建）

**Interfaces:**
- Consumes: Task 4 的 evidence/explicit；服务端 `getProgress` 返回的 `furthestPercentage/furthestLocator`。
- Produces:

```ts
export interface RestoreCandidate { locator: string; percentage: number; updatedAt: number }
export interface RestoreDecision {
  target: RestoreCandidate | null;      // null = 无任何候选，开第 1 页
  askUser: boolean;                     // target 在服务器侧且本地落后 > eps
  localBehind: boolean;                 // 弹窗文案用：目标领先于本地
}
export function chooseRestoreTarget(
  local: RestoreCandidate | undefined,
  server: RestoreCandidate | undefined,
  furthest: RestoreCandidate | undefined,
  eps?: number, // 默认 0.005，与服务端 PROGRESS_EPSILON 一致
): RestoreDecision;
```

规则：目标 = 三候选按 percentage 最大者（并列取 updatedAt 新者）；目标 === 本地 → 不弹窗；目标是服务器侧且 `target.percentage - local.percentage > eps` → `askUser = true`。

- [ ] **Step 1: 写失败测试**（`web/test/restore-target.test.ts`）

```ts
test('local ahead opens locally without dialog', () => {
  const d = chooseRestoreTarget(
    { locator: 'l1', percentage: 0.9, updatedAt: 2 },
    { locator: 'l2', percentage: 0.8, updatedAt: 1 },
    { locator: 'l2', percentage: 0.8, updatedAt: 1 },
  );
  assert.equal(d.target!.locator, 'l1');
  assert.equal(d.askUser, false);
});

test('server ahead asks user', () => {
  const d = chooseRestoreTarget(
    { locator: 'l1', percentage: 0.23, updatedAt: 2 },
    { locator: 'l2', percentage: 0.8, updatedAt: 1 },
    { locator: 'l2', percentage: 0.8, updatedAt: 1 },
  );
  assert.equal(d.target!.percentage, 0.8);
  assert.equal(d.askUser, true);
});

test('no candidates opens page one', () => {
  assert.deepEqual(chooseRestoreTarget(undefined, undefined, undefined).target, null);
});

test('no dialog when gap within epsilon', () => {
  const d = chooseRestoreTarget(
    { locator: 'l1', percentage: 0.798, updatedAt: 2 },
    { locator: 'l2', percentage: 0.8, updatedAt: 1 },
    { locator: 'l2', percentage: 0.8, updatedAt: 1 },
  );
  assert.equal(d.askUser, false);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd web && npx vitest run test/restore-target.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现**

1. `restore-target.ts` 按规则实现（纯函数 ~30 行）。
2. `restorePosition` 改造：取 `remote = await api.getProgress(...)`（含 furthest）、`local = offline.getProgress(...)`；调 `chooseRestoreTarget`；`askUser` 时挂起打开动作并渲染双选项弹窗（用 `ui/dialog.tsx` 现有组件，两个动作："跳到最远（{Math.round(target.percentage*100)}%）" 默认高亮 / "从本设备位置（{Math.round(local.percentage*100)}%）继续"；双方百分比都写在按钮上）；选服务器 → `openLocator(target.locator)`；选本设备 → `openLocator(local.locator)` 并**立即**以 `explicit: true` 写一条本地进度（updatedAt 取当下，走 Task 4 的 flush 链路）触发同步。无弹窗路径保持现有 toast 文案（"已恢复到上次阅读位置"/"已跳到其他设备上更新的阅读位置"）。
3. 零写入抑制：恢复失败最终落到 `open(0, 0)` 时置 `this.holdProgressUntilNavigation = true`；`turnPage`/滚动/跳章处理处清 flag；`flushProgress` 开头 `if (this.holdProgressUntilNavigation) return;`（注释一行：防恢复失败后 0% 覆盖服务器进度）。现有"章节引用回退链"（`goToChapterRef` → furthest 章节 → 第 1 页）原样保留。
4. 弹窗挂起期间用户手动退出（返回键/关闭）→ 默认执行服务器目标（Kindle 行为）。

- [ ] **Step 4: 跑测试确认通过 + web 全量回归 + ui:review**

Run: `cd web && npx vitest run && npm run build --prefix web`
Run: `npm run ui:review --prefix web`（打开一本书看恢复提示/弹窗截图无布局破损；遵循 CLAUDE.md 的 UI review 要求）
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add web/src/ui/restore-target.ts web/src/ui/reader-screen.tsx web/test/restore-target.test.ts
git commit -m "feat(web): 恢复进度按 furthest 三候选决策并支持双选项"
```

---

### Task 6: 收尾验证（合并前门禁）

**Files:** 无新改动；只跑验证与 Android 契约检查。

- [ ] **Step 1: 全量门禁**

Run: `npm run typecheck --prefix server && npm test --prefix server && npm run build --prefix server`
Run: `npm run typecheck --prefix web && npm test --prefix web && npm run build --prefix web`
Expected: 全 PASS

- [ ] **Step 2: Android 契约未破坏**

Run: `sh android/scripts/check-shell.sh`
Expected: PASS（本设计无新桥方法；Android 走 WebView 内同一 JS 逻辑）

- [ ] **Step 3: 手工冒烟（本地双端场景）**

`BOOKS_DIR=/tmp/reader-dev-books DATA_DIR=/tmp/reader-dev-data npm run dev --prefix server` + `npm run dev --prefix web`：读一本 epub 到 30% → 用第二个浏览器 profile 读到 50% → 回第一个 profile 重开书：应弹"跳到最远（50%）/从本设备（30%）继续"；选"从本设备"后立即刷新书架，进度应停在 30% 且 furthest 保持 50%。

- [ ] **Step 4: Commit（如有手工冒烟修正）+ 汇报**

```bash
git add -A && git commit -m "fix: 冒烟修正"
```
