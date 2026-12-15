# 两步验证(TOTP)免密登录 — 设计文档

日期:2026-12-15
状态:已实现（2026-12-15，随补丁 7 上线）
范围:server + web,Android 零改动

## 1. 意图与动机

自部署实例的登录入口在手机/平板上频繁使用,输长密码既慢又容易错。本功能让开启两步验证的账号用
**验证器 App 的 6 位动态码直接登录**(免密),同时让密码登录升级为真正的双因素(需补一次码),
而不是沦为"可选快捷方式"。

四项硬性设计约束(用户指定):

1. **方便性** — 验证器直登一步到位;数字键盘输入;扫码添加验证器。
2. **安全性** — 开启 2FA 后密码泄露无法登录;防重放、防枚举、限流、密钥加密存储。
3. **自身演进便捷** — 2FA 逻辑集中在新增文件,后续扩展(如 WebAuthn)不动旧代码。
4. **上游同步** — 本仓库 `local-patches` 分支定期 rebase 上游 `hectorqin/reader`;认证代码当前
   **完全来自上游未被本地补丁触碰**,因此本功能的改动必须以"新文件为主 + 上游文件少量加行",
   让 rebase 冲突一眼可解。

## 2. 已确认的方案决策(与用户逐条确认过)

| 分叉点 | 决策 |
|---|---|
| 开 2FA 后密码登录 | **被挡,要求补码**(401 `TOTP_REQUIRED`)→ 2FA 真正生效 |
| 验证器添加方式 | web 端引入 `uqr`(纯 ESM、无依赖、~4KB,懒加载)生成二维码 + 保留手输 secret 兜底 |
| 丢验证器 | **8 个一次性恢复码**(SHA256 哈希存储)+ admin 后台重置 |

以下为我的裁量项(非用户指定):

- **secret 加密存储**:AES-256-GCM,密钥为 `DATA_DIR/totp.key`(复用 `loadOrCreateSecret`
  惯例)。理由:库文件备份/导出泄漏时 TOTP secret 不随之泄漏;恢复码哈希不加密,密钥丢失后
  仍可自救(见 §7 降级)。
- **启用/禁用/重置 2FA 时全端登出**(`auth_version+1` + `revokeAll`,复用 `changePassword`
  模式):安全敏感变更应踢掉既有会话;自部署场景可接受重新登录一次。
- **补码复用免密端点**:密码登录被挡后,客户端直接切到"输验证码"状态提交 `{username, code}`
  到免密端点 — 码本身就是充分凭证,无需带密码二次提交,端点最少。

## 3. 目标 / 非目标 / 反目标

### 目标

- TOTP:RFC 6238(SHA-1、6 位、30s 步长、±1 窗容忍),零新 server 依赖。
- 免密登录:`POST /api/v1/auth/login/totp {username, code}`(码 = TOTP 码或恢复码)→ 完整 session。
- 密码登录升级:2FA 用户密码验证通过后返回 401 `TOTP_REQUIRED`,不签发 session。
- 启用流程:账号页发起 → 展示二维码/secret → 输一次有效码确认启用 → 一次性展示 8 个恢复码。
- admin 可重置任意用户的 2FA(用户下次密码登录即恢复单因素)。
- Android 零改动:登录本就在 WebView 内完成,契约(`android/contract.md`)不动。

### 非目标

- WebAuthn/passkey、短信/邮箱 OTP(将来可作为并列的验证器类型,见 §9)。
- OPDS(HTTP Basic)与 MCP 令牌体系 — 独立凭证,不受影响。
- 强制全员启用 2FA — 用户自愿开启。
- 已登录会话内的二次确认(如支付级敏感操作)— 只管登录时。
- media worker:沿用 access token,登录流程改动不影响它(已确认 `media-runtime` 鉴权完全复用)。

### 反目标(即便技术上做成了也算失败)

- rebase 上游时 2FA 补丁的冲突面大(目标:上游文件改动 ≤ 8 处、全部是加行/小段抽取)。
- server 引入任何新 npm 依赖(破坏 scrypt 同款"免原生编译、零依赖"取向)。
- 丢验证器 = 永久锁死(恢复码 + admin 重置双保险;单 admin 丢 totp.key 也有降级路径)。
- 客户端把 `TOTP_REQUIRED` 当会话失效踢回登录页(`errors.ts` `isAuthFailure` 排除)。

## 4. 协议与算法细节

- **TOTP**:`T = floor(unix / 30)`,HMAC-SHA1(secret, T as 8-byte big-endian) → RFC 4226
  dynamic truncation → 6 位十进制。验证时对 `T-1, T, T+1` 三个候选逐一比较,`timingSafeEqual`。
- **secret**:20 字节 `randomBytes` → base32(32 字符)。`otpauth://totp/<instance名>:<username>?secret=…&issuer=<instance名>&algorithm=SHA1&digits=6&period=30`(issuer 用站点名,可在实现时取固定 "Reader" 或实例配置,实现者定,不影响协议)。
- **防重放**:表存 `last_step`;一次成功验证后记下命中的步进,下一次成功的步进必须严格大于它。
  效果:同一个码 30 秒窗内及前一窗都不可重用。
- **恢复码**:8 个,格式 `xxxx-xxxx-xxxx`(12 hex,`randomBytes(6)` 每个),只存 SHA-256 哈希
  (数组 JSON);使用一次即从数组移除。免密端点按**长度/字符集**区分输入:6 位纯数字 → TOTP
  路径,否则 → 恢复码路径。
- **暴力破解面**(免密端点只有 10^6 码空间):三层配额 —— per-IP 60/分、per-IP+账号 10 次/分、
  以及**与来源地址无关的账号级 20 次失败/15 分**(密码登录共用同一账号级配额)。IP 无关的那层
  是关键:码空间只有 10^6、任一时刻 3 个有效码(命中率 3e-6),只按 IP 计量时换 IP 就能线性放大;
  账号级配额把持续穷举推到百天量级,且 429 会写进请求日志。代价:定向攻击可把某个账号锁在
  登录页 15 分钟 —— 已有会话不受影响,管理员可重置。
- **重放**:`last_step` 单调递增按用户记账,同一个码(含前一窗)只能成功一次;校验与写回在同一
  个同步片段里完成(中间无 `await`),并发请求无法同时通过。
- **防枚举/防时序**:免密端点对不存在的用户名也执行一次 dummy HMAC 比较再返回 401,错误码与
  密码错误一致(`BAD_CREDENTIALS`),无法区分"用户不存在/码错"。密码登录对不存在用户跑 dummy
  scrypt 是既有行为,不动。

## 5. 数据模型(纯增量)

新表进 `SCHEMA_SQL`(尾部追加,`CREATE TABLE IF NOT EXISTS`,老 build 无感知):

```sql
CREATE TABLE IF NOT EXISTS user_totp (
  user_id         TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_encrypted TEXT NOT NULL,            -- 'v1:<nonceB64>:<ctB64>:<tagB64>',AES-256-GCM,AAD=user_id
  enabled         INTEGER NOT NULL DEFAULT 0,-- 0=setup 进行中,1=已启用
  recovery_hashes TEXT NOT NULL DEFAULT '[]',-- JSON:sha256(恢复码) hex 数组,用后即删
  last_step       INTEGER NOT NULL DEFAULT 0,-- 防重放:最近一次成功的 TOTP 步进
  created_at      INTEGER NOT NULL,
  confirmed_at    INTEGER
);
```

- 外键与全库惯例一致(`REFERENCES users(id) ON DELETE CASCADE`,全库 34 处同款);当前无删
  用户代码路径,纯防御。
- 无 `MIGRATIONS_SQL` 改动(不需要给 `users` 加列 — `user_totp` 独立行,`enabled` 即状态)。
- **加密密钥** `DATA_DIR/totp.key`:`loadOrCreateSecret` 复用(48 字节随机,0600)。AAD 绑定
  `user_id`,防库内跨用户挪用 secret。备份清单更新:reader.db + media.db + `token.secret` +
  **`totp.key`**(CLAUDE.md / LOCAL-PATCHES.md 的备份语句同步补一句)。

## 6. 服务端结构

### 新文件 `server/src/services/totp.ts`(全部 2FA 核心逻辑,唯一非标准库依赖是 node:crypto)

- `generateSecret()`:20B → base32;`buildOtpauthUri(username, secret)`。
- `encryptSecret/decryptSecret(userId, …)`:AES-256-GCM,格式见上表。
- `verifyCode(secret, code, lastStep)`:三窗候选 + timingSafeEqual + 返回命中步进。
- `setup(userId)`(登录态,upsert `enabled=0` 行,覆盖旧未启用行)、
  `enable(userId, code)`(验证通过 → `enabled=1` + 生成恢复码,返回明文恢复码一次)、
  `disable(userId, password)`(验密码后删行)、
  `adminReset(targetUserId)`、
  `isEnabled(userId)`、
  `consumeRecoveryCode(userId, code)`。
- 启用/禁用/admin 重置均执行 `auth_version+1` + `revokeAll`(走 `UserService` 既有公开方法,
  见 users.ts `changePassword` 的同款调用方式)。

### 新文件 `server/src/http/routes/totp.ts`(全部新端点)

| 端点 | 鉴权 | 说明 |
|---|---|---|
| `POST /api/v1/auth/login/totp` | 无 | `{username, code}` → session(免密;码可为恢复码)。防枚举 + 限流同 login |
| `POST /api/v1/me/totp/setup` | Bearer | 生成 secret,返回 `{secret, otpauthUri}`(不启用) |
| `POST /api/v1/me/totp/enable` | Bearer | `{code}` 验证一次 → 启用,返回 `{recoveryCodes: string[8]}`(唯一一次明文) |
| `POST /api/v1/me/totp/disable` | Bearer | `{password}` → 删行,恢复单因素 |
| `POST /api/v1/admin/users/:id/totp/reset` | admin | 删目标行(`SELF_LOCKOUT` 同款防自锁不适用 — 重置自己=自救,允许) |

### 上游文件改动清单(全部加行式,rebase 冲突面最小)

| 文件 | 改动 | 量 |
|---|---|---|
| `server/src/db/schema.ts` | SCHEMA_SQL 尾部加 `user_totp` 表 | ~13 行纯加 |
| `server/src/http/app.ts` | `registerTotpRoutes(app, ctx)` | 1 行 |
| `server/src/http/routes/auth.ts` | login handler:`login()` 完整执行后按 `session.user.id` 检查,启用则 `revokeByToken` 撤销刚签发的会话并抛 401 `TOTP_REQUIRED`(签发后即弃:`login` 公开契约与 scrypt 防时序完全不动);`GET /api/v1/instance` 的 `features` 加 `totp: true` | ~7 行 |
| `server/src/services/users.ts` | 把 login 尾部"签发 access+resource+插 refresh 行"抽成 `issueSession(row, device)`;login 内部调用(不改行为),totp 免密登录复用 | ~10 行段内移动 |
| `server/src/http/auth-protection.ts` | `/api/v1/auth/login/totp` 加入 login 级限流(IP 60/分 + per-IP 账号 10/分),并新增与 IP 无关的账号级失败配额 20 次/15 分 | ~12 行 |
| `server/src/http/context.ts` | `AppContext` 加 `totp: TotpService` | ~2 行 |
| `server/src/main.ts` | ctx 接线 `new TotpService(db, config)` | ~2 行 |
| `web/src/api/errors.ts` | `isAuthFailure` 排除 `TOTP_REQUIRED` | 1 行 |
| `web/src/api/client.ts` | `loginTotp` / `totpSetup` / `totpEnable` / `totpDisable` / `adminResetTotp` 方法 | ~20 行 |
| `web/src/features/auth/pages/LoginPage.tsx` | 验证器登录模式 + 密码登录被挡后切"输码"状态 | ~70 行 |
| `web/src/features/account/pages/AccountPages.tsx` | 挂 `TotpSettings` 一节 | ~5 行 |
| `web/src/ui/system-settings.tsx` | admin 用户表加"重置两步验证"操作(与"重置密码"同款) | ~10 行 |

新文件合计:`services/totp.ts`、`routes/totp.ts`、`test/totp.test.ts`、
`web/src/features/totp/TotpSettings.tsx`、web 依赖 `uqr`。

### 关键决策:为什么抽 `issueSession` 而不是复制签发逻辑

免密登录必须签发完整 session(access + resource + refresh 行)。复制这 ~30 行会造成两份安全
关键路径,上游改签发逻辑(如加 claim)时本地副本漂移 — 这是安全债。抽成 `users.ts` 内部方法
是唯一对 users.ts 的结构性改动,冲突时语义清晰好解。

### Builder 审查后定稿的三个补充决策(2026-12-15)

1. **挡截实现 = 路由签发后即弃**:`UserService.login` 完整执行(scrypt 防时序保持),路由拿
   `session.user.id` 检查后撤销刚插入的 refresh 行(`revokeByToken`)再抛 `TOTP_REQUIRED`。
   不改 `login` 公开签名,不注入 TotpService 进 UserService(零循环依赖);register 自动登录
   无需处理(新用户必无 user_totp 行)。
2. **`features.totp` 错配防护**:`GET /api/v1/instance` 的 `features` 加 `totp: true`,登录页
   仅在探测到该标志时显示「使用验证器登录」切换。新前端 + 旧服务端 → 切换隐藏(端点 404 的
   死路防住);旧前端 + 新服务端 → 忽略新字段。`TOTP_REQUIRED` 原位切换天然错配安全。
3. **admin 重置 UI 从简**:不加"谁开了 2FA"状态列(避免碰 `routes/library.ts` 与
   `ManagedUser`,重置操作幂等无副作用);admin 自己的行不显示重置按钮(沿用
   `user.id !== self` 守卫,自救走账号页的关闭流程)。
4. **enable/disable/admin reset 的会话撤销**由 TotpService 直接执行内联 SQL
   (`auth_version+1` + 撤销全部 refresh,与 `setDisabled` 同款写法),不借道 UserService。

### 错误码

- `TOTP_REQUIRED`:密码对但 2FA 已启用(web 侧**不算**会话失效,驱动登录页切输码状态)。
- 免密登录失败一律 `BAD_CREDENTIALS`(与密码登录同码,防枚举)。
- setup/enable/disable 的参数错误用既有 `ApiError` 风格(实现时跟随 routes/auth.ts 现有写法)。

## 7. 失效与降级路径

| 场景 | 行为 |
|---|---|
| 丢验证器 App | 恢复码登录(免密端点接受)→ 账号页重新设置;或 admin 重置 |
| 恢复码也丢 | admin 重置 2FA;单 admin 实例见下 |
| `totp.key` 丢失/损坏 | secret 解密失败 → 该用户 TOTP 验证必失败;**恢复码哈希无需解密仍可登录** → 登录后禁用再重开 2FA。单 admin 自救成立 |
| 上游未来自带 2FA | rebase 时整个丢弃本补丁(LOCAL-PATCHES.md 惯例:"上游若已修复同类问题,rebase 时丢弃对应提交即可"),数据表字段与上游设计不冲突时用户无感迁移 |
| 老版本 server 跑新库 | `user_totp` 是新表,老 build 不读它,行为不变;`SCHEMA_SQL` 建表幂等 |
| 新版本 server 跑旧库 | `CREATE TABLE IF NOT EXISTS` 首次启动自动建表,零手工迁移 |

## 8. Web 端交互

### 登录页(LoginPage.tsx)

```
┌─ 登录 ──────────────────┐   ┌─ 登录 ──────────────────┐
│ 服务地址  [__________]   │   │ 服务地址  [__________]   │
│ 用户名    [__________]   │   │ 用户名    [__________]   │
│ 密码      [__________]   │   │ 验证码    [______]  ←数字│
│        [ 登录 ]          │   │        [ 登录 ]          │
│        使用验证器登录 →   │   │   ← 使用密码登录         │
└─────────────────────────┘   └─────────────────────────┘
     密码模式                     验证器模式(免密)
```

- 验证器模式:仅用户名 + 验证码(`inputMode="numeric"`),提交 `loginTotp`。
- 密码模式提交后收到 `TOTP_REQUIRED`:表单**原位切换**为验证码输入(保留用户名,自动聚焦),
  再次提交走 `loginTotp` — 对用户是自然的"第二步"。
- 注册流程不变(新用户必然未开 2FA,自动登录不受影响)。

### 账号页(TotpSettings.tsx,挂 `/me/account`)

1. 未启用:说明文案 + 「开启两步验证」→ `setup`。
2. 设置视图:二维码(`uqr` 动态 import 生成 SVG)+ 分组显示的 secret(手输兜底)+ 验证码输入
   → `enable`。
3. 启用成功:一次性展示 8 个恢复码 + 复制/下载 + 「我已保存」确认;错过不再显示。
4. 已启用:状态 + 「关闭两步验证」(输密码)。

### admin 用户表(system-settings.tsx)

用户行操作区加「重置两步验证」(与既有「重置密码」同款交互),确认后调 `adminReset`。

### token/会话

session 存储与续期(`reader.session.v1` @ IndexedDB、单飞 refresh)完全不动 — 免密登录返回的
就是同一形状的 Session 对象。

## 9. 未来演进

- 代码集中:2FA 服务/路由/页面全是新文件,改 2FA 不碰旧代码。
- WebAuthn 等:可按"验证器类型"并列扩展(user_totp 加 `method` 列或并列表),登录端点按
  用户启用的方法分发 — 本次不预埋任何 `method` 字段(YAGNI,加列是纯增量随时可做)。
- 账号锁定等更严限流:auth-protection 集中改,一处生效。

## 10. 测试计划

- `server/test/totp.test.ts`(node:test,`user-management.test.ts` 的 buildApp 范式,测试内
  用 node:crypto 手写 RFC 6238 ~15 行生成真实码):
  - setup → enable(真实码)→ 密码登录被挡 `TOTP_REQUIRED` → 免密登录成功;
  - 错码 401 `BAD_CREDENTIALS`;不存在的用户名同错误码(枚举防护);
  - 同一码 30s 窗内重放被拒;前一窗码被拒(`last_step`);
  - 恢复码登录成功 + 第二次使用被拒(用后即删);
  - enable 后旧 session 失效(`auth_version` 断言,同 user-management.test 断言改密 401 的写法);
  - disable(密码)→ 密码登录恢复直登;admin reset → 目标用户恢复;
  - `totp.key` 缺失时 TOTP 失败但恢复码仍可登录(删 key 文件模拟)。
- `web/test/login-totp.test.tsx`(Vitest,`login-theme.test.tsx` 范式):`TOTP_REQUIRED` 切换
  输码状态、验证器模式提交走 `loginTotp`、`isAuthFailure('TOTP_REQUIRED') === false`。
- 手工验收:真实验证器 App 扫码 → 免密登录 → 断网输恢复码。

## 11. 交付物清单

server:2 新文件 + 7 处上游小改;web:1 新页面组件 + LoginPage/账号页/设置页/客户端接线 +
`uqr` 依赖;schema:1 新表;测试:2 个新测试文件;文档:LOCAL-PATCHES.md 补第 7 条补丁记录 +
备份清单加 `totp.key`。Android、OPDS、MCP、media worker:零改动。
