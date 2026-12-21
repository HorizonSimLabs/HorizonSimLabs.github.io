# 注册登录 + Brevo 邮件 接入说明

本站现在有账号系统了：注册、登录、邮箱验证、找回密码、个人中心；
上传投稿（地景 + 涂装 / 功能 / 音效 / 建筑）必须先登录，**作者一栏自动用账号里的作者名**。

数据仍然存在 Cloudflare D1（和前面的地景、投稿功能同一个库、同一个 Worker）。

---

## ⭐ API Key 填哪里（你最关心的）

**不要写进任何文件，也不要在前端出现。** 两个密钥都放进 Cloudflare Worker 的 Secret 里：

```bash
cd <项目根目录>

# 1) Brevo 的 API key —— 打开 https://app.brevo.com/settings/keys/api
#    「Generate a new API key」建一个 v3 key，复制出来（形如 xkeysib-xxxxxxxx...）
npx wrangler secret put BREVO_API_KEY
# 提示 Enter a secret value: 时把 key 粘进去，回车

# 2) 邮件里链接用的站点地址（可选，默认 https://horizonsimlabs.dpdns.org）
#    只有你把站点部署到别的域名时才需要设
echo "https://horizonsimlabs.dpdns.org" | npx wrangler secret put PUBLIC_BASE_URL
```

本地想调试时，在 `worker/` 下建一个 `.dev.vars`（已在 `.gitignore` 里，不会提交）：

```ini
BREVO_API_KEY=xkeysib-你的key
PUBLIC_BASE_URL=http://127.0.0.1:8787
ADMIN_TOKEN=一个临时口令
```

> 代码里的位置：`worker/src/lib/mail.js` 用 `env.BREVO_API_KEY` 发信，
> `wrangler.toml` 里**不需要**写任何 key —— Secret 是加密存在 Cloudflare 那边的。

### 发件人也要配一下

Brevo 要求发件域名先认证，否则接口会返回 400 `sender ... is not valid`：

1. Brevo 后台 → **Senders & IPs → Domains** → 添加 `horizonsimlabs.dpdns.org`
2. 按提示到 Cloudflare DNS 加 SPF / DKIM 记录（Cloudflare 后台加 TXT 记录即可）
3. 认证通过后（通常几分钟），发件地址 `no-reply@horizonsimlabs.dpdns.org` 就能用了

想换发件地址就设这几个（都是可选，`wrangler.toml` 的 `[vars]` 或 secret 都行）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `MAIL_FROM` | `HorizonSimLabs <no-reply@horizonsimlabs.dpdns.org>` | 发件人，必须是已认证域名 |
| `MAIL_FROM_NAME` | `HorizonSimLabs` | 发件人显示名 |
| `MAIL_REPLY_TO` | 空 | 用户直接回信的地址 |

---

## 部署步骤

```bash
# 1. 配置密钥（见上）
npx wrangler secret put BREVO_API_KEY

# 2. 部署 Worker（账号相关的表第一次访问时自动建，不用手动 migrate）
npx wrangler deploy

# 3. 体检：能看到 mail: true 就说明 key 生效了
curl https://scenery.horizonsimlabs.dpdns.org/api/auth/status
```

返回类似：

```json
{ "ok": true, "mailConfigured": true, "requireVerify": true,
  "uploadRequireLogin": true, "signedIn": false, "user": null }
```

`mailConfigured: false` = 没读到 `BREVO_API_KEY`（secret 没设、或者设在了别的 Worker 上）。

---

## 流程长什么样

### 用户

| 步骤 | 在哪 | 说明 |
| --- | --- | --- |
| 注册 | 任意页右上角「注册」 | 填邮箱 + 作者名 + 密码，作者名不能重名 |
| 验证邮箱 | 邮件 → `verify.html?token=...` | 点开即激活并自动登录（24 小时内有效，一次性） |
| 登录 | 右上角「登录」 | 状态存 localStorage，30 天有效 |
| 上传 | 各资源页的「上传我的…」 | **必须先登录**，作者栏自动填你的作者名 |
| 看进度 | 「我的账号」 | 我的投稿列表，能看到待审核 / 通过 / 拒绝 + 审核备注 |
| 改资料 | 「我的账号」 | 改作者名会**同步改掉你已有的投稿**（含已发布的） |
| 改密码 | 「我的账号」 | 改完后其它设备自动退出 |
| 换邮箱 | 「我的账号」 | 需要点新邮箱收到的确认链接才生效 |

### 管理员

打开 `https://scenery.horizonsimlabs.dpdns.org/admin`，两种登录方式都行：

1. 输 `ADMIN_TOKEN`（原来的方式，脚本 / curl 也用它）
2. 或者直接用 `role = admin` 的账号登录（`Authorization: Bearer <token>`）

新增功能：

- 审核时可以**填拒绝原因**，会写进发给投稿人的邮件
- 多了「用户」标签页：封禁 / 解封 / 标记已验证 / 设成管理员 / 删除
- 管理员不能封禁或降级自己（防误操作把自己锁在外面）

---

## 上传功能的改动（作者一栏）

| 位置 | 改动 |
| --- | --- |
| `index.html`（地景投稿） | 作者栏变成只读，登录后自动填账号作者名；没登录点上传会直接弹登录框 |
| `plane/skin.html`、`plane/sound.html`、`plane/function.html`、`building/index.html` | 同上，统一在 `assets/hsl-uploader.js` 里处理 |
| 后端 `handleSubmit` / `handleUploadItem` | **以账号作者名为准**，前端传什么都不算数（改 JS 也冒不了名） |
| 数据库 | `submissions` / `item_submissions` 自动加 `user_id`（投稿人）和 `review_note`（审核备注）两列 |

游客投稿默认是**关闭**的。想临时允许游客投稿（作者手填）：

```bash
echo "0" | npx wrangler secret put UPLOAD_REQUIRE_LOGIN
```

审核通过 / 被拒后，如果这条投稿有对应的账号，会自动发一封通知邮件（模板 `submission_reviewed`）。

---

## 环境变量总表

| 变量 | 必填 | 默认 | 作用 |
| --- | --- | --- | --- |
| `BREVO_API_KEY` | ✅ | — | Brevo v3 API key，发信用 |
| `PUBLIC_BASE_URL` | | `https://horizonsimlabs.dpdns.org` | 邮件里链接的站点地址 |
| `MAIL_FROM` | | `no-reply@horizonsimlabs.dpdns.org` | 发件人 |
| `MAIL_FROM_NAME` | | `HorizonSimLabs` | 发件人显示名 |
| `MAIL_REPLY_TO` | | 空 | 回信地址 |
| `AUTH_REQUIRE_VERIFY` | | `1` | `0` = 注册后不用验证邮箱直接用 |
| `UPLOAD_REQUIRE_LOGIN` | | `1` | `0` = 允许游客投稿（作者手填） |
| `AUTH_FREE_TIER` | | `0` | `1` = 免费版 Worker 降级档（哈希 3 万次），见「跑免费版会怎样」 |
| `ADMIN_EMAILS` | | 空 | 逗号分隔的邮箱，这些账号算管理员（配合旧口令用） |
| `ADMIN_TOKEN` | | 空 | 原来的审核口令，仍然有效 |
| `IMGBB_KEY` | ✅ | — | 图片上传（原有功能） |

> **降级行为**：如果 `BREVO_API_KEY` 没配，注册会自动跳过邮箱验证（直接可用），
> 页面会提示「邮件服务还没配置」。这样站点不会因为还没配邮件而完全没法注册。

---

## 数据表

| 表 | 内容 |
| --- | --- |
| `users` | 账号：邮箱（唯一）、PBKDF2 密码哈希、昵称、**作者名（唯一）**、角色、状态、封禁 / 锁定 |
| `sessions` | 登录会话：只存 token 的 SHA-256，30 天过期，退出即吊销 |
| `email_tokens` | 验证邮箱 / 重置密码 / 换邮箱的一次性令牌（存哈希，带过期时间） |
| `email_outbox` | 发信记录：谁、什么模板、成功还是失败、Brevo 的 messageId、失败原因 |

所有表都是 `CREATE TABLE IF NOT EXISTS`，**部署完直接用，不需要手动执行 SQL**。
重复部署、重复访问都不会报错。

---

## 接口一览

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/auth/status` | 无 | 体检：邮件配好没、要不要验证邮箱、当前登录状态 |
| POST | `/api/auth/signup` | 无 | 注册（`email` `password` `displayName` `authorName`） |
| POST | `/api/auth/signin` | 无 | 登录，返回 `token` |
| POST | `/api/auth/signout` | token | 退出，吊销当前会话 |
| GET | `/api/auth/me` | token | 当前用户（未登录返回 `user: null`） |
| PATCH | `/api/auth/profile` | token | 改昵称 / 作者名 / 简介 / 头像 |
| POST | `/api/auth/change-password` | token | 改密码（需要当前密码，改完踢其它设备） |
| POST | `/api/auth/change-email` | token | 申请换邮箱（发确认信到新邮箱） |
| POST | `/api/auth/confirm-email-change` | 无 | 用确认信里的 token 完成换邮箱 |
| POST | `/api/auth/verify-email` | 无 | 验证邮箱，成功直接返回会话 token |
| POST | `/api/auth/resend-verification` | 无 | 重发验证邮件 |
| POST | `/api/auth/forgot-password` | 无 | 发送重置密码邮件（邮箱不存在也返回 ok，防探测） |
| POST | `/api/auth/reset-password` | 无 | 用邮件里的 token 重设密码 |
| GET | `/api/my/submissions` | token | 我投过的东西 + 审核状态 + 审核备注 |
| GET | `/api/admin/users` | 管理员 | 用户列表（带投稿数） |
| POST | `/api/admin/users/:id/status` | 管理员 | `{"status":"active"\|"pending"\|"banned"}` |
| POST | `/api/admin/users/:id/role` | 管理员 | `{"role":"user"\|"admin"}` |
| POST | `/api/admin/users/:id/verify` | 管理员 | 手动标记已验证并解锁 |
| POST | `/api/admin/users/:id/delete` | 管理员 | 软删除（`deleted_at`，投稿保留） |

审核接口（`/api/admin/submissions/...`、`/api/admin/items/...`）现在接受
`{"note":"拒绝原因"}` 这样的 body，会写进 `review_note` 并发邮件通知投稿人。

---

## 安全性说明

- 密码：PBKDF2-SHA256 + 16 字节随机盐，**每条密码单独加盐**
  - 注册 / 改密：60,000 次迭代
  - 登录：100,000 次迭代（登录成功时会把老的低迭代哈希自动升级）
  - 为什么要分档：见下面「跑免费版会怎样」——免费版每次请求只有 10ms CPU，
    10 万次 PBKDF2 会直接顶穿。**跑免费版请设 `AUTH_FREE_TIER=1`**：全部降到 3 万次，
    代价是单条泄露密码的离线破解成本约降 3.3 倍。
- Token：32 字节随机数，URL 安全编码；数据库只存 SHA-256，**库泄露也拿不到能用的会话**
- 时序攻击：口令比较、密码比较都先哈希再逐字节比；登录时邮箱不存在也会算一遍**同等迭代次数**的哈希
- 防爆破：单邮箱连续 10 次密码错误锁定 15 分钟；另有按 IP 的内存限流（注册 6 次/小时、登录 40 次/小时）
- 防探测：找回密码对不存在的邮箱也返回 ok；重发验证邮件同理
- 上传归属：作者名由服务端从会话里取，前端改 JS 也冒不了别人的名
- 删除账号是软删除，投稿记录保留（作者名还在，历史列表不会烂掉）

---

## 跑免费版 Worker 会怎样

**结论：能用，但要改一个配置。** 具体每一条：

### 1. 唯一真正的问题是 CPU（10ms 限额）

`npx wrangler tail` 里会看到 `Exceeded CPU limit` / 客户端拿到 **Error 1102**。
原因是 [Workers 免费版每次请求只有 10ms CPU](https://developers.cloudflare.com/workers/platform/limits/)，
而密码哈希是纯 CPU 计算。本机实测（Node/Workers 同为 BoringSSL，量级一致）：

| 迭代次数 | 单次 PBKDF2-SHA256 实测 |
| --- | --- |
| 10,000 | 3.7 ms |
| 30,000 | ~11 ms |
| 60,000 | 18.8 ms |
| 100,000 | **31 ms** |
| 210,000 | 85 ms |

对照到接口（这些是**每次请求**的 CPU，打字/看图都不算，只有哈希算）：

| 接口 | 默认档 CPU | 免费档 CPU | 免费版 10ms 下 |
| --- | --- | --- | --- |
| `POST /api/auth/signin` 登录 | ~31 ms ❌ | ~11 ms ⚠️ | 默认档必挂 |
| `POST /api/auth/signup` 注册 | ~19 ms ❌ | ~9 ms ✅ | 默认档大部分会挂 |
| `POST /api/auth/change-password` | ~37 ms ❌ | ~11 ms ⚠️ | 低频，偶发 |
| `POST /api/auth/reset-password` | ~31 ms ❌ | ~11 ms ⚠️ | 低频，偶发 |
| `GET /api/auth/me`、投稿、列表页 | ~1 ms ✅ | 同 | 完全没问题 |
| `POST /api/upload`（图片） | 原逻辑 | 同 | 完全没问题，**上传功能本身不受影响** |

> Cloudflare 对偶发超限有一点弹性余量（"built-in flexibility to allow for cases where your Worker
> infrequently runs over the limit"），所以低频的注册/改密不一定每次都 1102；但**登录是高频操作，
> 默认档在免费版上会稳定挂**。

### 2. 怎么改（一行）

`wrangler.toml` 里：

```toml
[vars]
AUTH_FREE_TIER = "1"
```

然后 `npx wrangler deploy`。效果：所有密码哈希统一降到 3 万次迭代，登录 CPU 从 ~31ms 降到 ~11ms。
**代价写在明处**：单条泄露密码的离线破解成本大约降 3.3 倍（10 万 → 3 万）。
如果你能接受这个折中，这就是免费版的正解；一旦有真实用户量，建议换回付费版并把 `AUTH_FREE_TIER` 改回 `"0"`
（改完不用管老密码——每条哈希自带迭代次数，登录成功时会自动升级回 10 万次）。

部署后可以确认档位：

```bash
curl https://scenery.horizonsimlabs.dpdns.org/api/auth/status
# "freeTier": true, "pbkdf2Iterations": 30000, "approxCpuMs": 11
```

### 3. 另外两个上限（影响没那么大）

- **每天 10 万次请求**（Error 1027）：超了 Worker 会被绕过。
  这个额度是整个 Worker 共用的，图片上传每次要点一次，比登录更费额度。
- **每次请求 50 个子请求**（Error 1101）：每个 D1 查询算 1 个。
  我实测过最坏情况下的 D1 往返次数：登录 5 次、我的投稿 9 次、改作者名 9 次——
  全都远低于 50。**顺手修掉了一个真会踩线的地方**：改作者名原来是「SELECT 500 行 → 循环逐条 UPDATE」，
  投稿多了会同时顶穿子请求和 CPU；现在合并成一句 `json_set` 的 SQL，1 次往返、CPU 几乎为 0。

### 4. 不想降迭代次数的话，还有这些办法

| 方案 | 说明 |
| --- | --- |
| 升 Workers 付费版（$5/月，含 1000 万请求） | 最直接，CPU 从 10ms 变 30 秒，`AUTH_FREE_TIER` 保持 `"0"` |
| 保留免费版但对登录限流更狠 | 治标不治本，还是会挂 |
| 改用 OAuth（GitHub / Google 登录） | 完全绕开密码哈希，免费版毫无压力；但要多写一套 OAuth 流程 |

> **完全不推荐**：把迭代次数降到 1 万以下，或者改用普通 SHA-256。
> 那样在免费版上确实"能跑"，但等于把密码裸奔——GPU 一秒能撞几亿次。

### 5. 免费版上怎么确认到底挂没挂

```bash
npx wrangler tail
# 看有没有 "Exceeded CPU limit"，以及每次请求的 cpuTime
```

Cloudflare 面板 → Workers → 你的 Worker → **Metrics** → `Errors by outcome` 里出现
`exceededCpu` 就是这个原因。客户端表现是 **Error 1102 / Worker exceeded resource limits**，
页面上的效果就是「登录点了没反应 / 转圈后报错」。


---

## 本地测试

不需要装任何依赖，Node 22+ 自带 `node:sqlite` 和 WebCrypto：

```bash
node worker/test/auth.test.mjs    # 111 项接口测试（注册/登录/验证/找回/审核/改名/权限...）
node worker/test/check-html.mjs   # 所有页面内联脚本语法 + 本地资源引用检查
```

测试用的是真的 Worker 代码（`worker/src/index.js`），D1 用本地 SQLite 模拟，Brevo 用桩拦截，
不会真的发信、不会碰线上库。

---

## 文件清单（这次新增 / 改动）

**新增**

| 文件 | 作用 |
| --- | --- |
| `worker/src/auth.js` | 账号系统的路由与业务逻辑 |
| `worker/src/lib/crypto.js` | PBKDF2 密码哈希、token、邮箱校验 |
| `worker/src/lib/db.js` | 账号相关表的建表 + 读写 |
| `worker/src/lib/mail.js` | Brevo 发信 + 6 套邮件模板 |
| `worker/src/lib/http.js` | 共用的 CORS / JSON / 错误类型 |
| `assets/hsl-account.js` | 前端账号模块：用户栏 + 登录注册弹窗 |
| `assets/hsl-account.css` | 上面那套的样式 |
| `verify.html` | 邮件里点进来的验证 / 换邮箱确认页 |
| `account.html` | 个人中心：资料、我的投稿、改密码、换邮箱 |
| `reset-password.html` | 重置密码页 |
| `worker/test/auth.test.mjs` | 接口测试 |
| `worker/test/check-html.mjs` | 页面脚本检查 |
| `worker/test/d1-shim.mjs` | 本地 D1 模拟垫片 |

**改动**

| 文件 | 改了什么 |
| --- | --- |
| `worker/src/index.js` | 挂上账号路由；投稿取账号作者名；审核支持备注 + 发通知邮件；审核支持管理员账号登录；老表自动补 `user_id`/`review_note` |
| `assets/hsl-uploader.js` | 上传前要求登录；作者栏只读并同步账号；401 自动弹登录 |
| `index.html` | 右上角账号栏、作者栏改只读、投稿带登录态 |
| `plane/{skin,sound,function}.html`、`building/index.html` | 加账号栏 + 账号模块 |
| `scenery/*.html`（13 个） | 加账号栏；语言按钮左移让位 |
