# Brevo 发件人配置

> 状态：当前用 `ksygslp@outlook.com` 顶着（已在 Brevo 验证为单个 Sender）。
> 目标：改为 `no-reply@horizonsimlabs.dpdns.org`，需要先认证域名。

---

## 为什么发件人是个人邮箱

Brevo 只允许用**已验证**的地址发信，两种验证方式：

| 方式 | 能发哪些地址 | 需要做什么 | 收件箱观感 |
| --- | --- | --- | --- |
| 单个 Sender | 只有验证过的那一个 | 点确认邮件 | `HorizonSimLabs <ksygslp@outlook.com>` |
| 域名认证 | `@horizonsimlabs.dpdns.org` 任意地址 | 加 4 条 DNS 记录 | `HorizonSimLabs <no-reply@horizonsimlabs.dpdns.org>` |

**显示名已经是 `HorizonSimLabs` 了**，收件箱列表里用户看到的就是这行字。
差别在于点开详情后的地址，以及能否避开垃圾箱——用 `outlook.com` 地址代发，
SPF 对不上，进垃圾箱的概率不低。

---

## 域名认证步骤

### 1. Brevo 后台添加域名

`Senders & IPs` → `Domains` → `Add a domain` → 填 `horizonsimlabs.dpdns.org`

Brevo 会给出一组记录，通常是这 4 条（**以你后台显示的为准**，DKIM 的 `p=` 值每个账号不同）：

```
TXT    @                    v=spf1 include:spf.sendinblue.com mx ~all
TXT    brevo1._domainkey    k=rsa; p=MIGfMA0GCSq...（很长）
TXT    brevo2._domainkey    k=rsa; p=MIGfMA0GCSq...（很长）
CNAME  brevo.bounces        <Brevo 给你的目标>
```

### 2. 加到 dpdns.org 的 DNS 面板

逐条添加，注意：

- **SPF 只能有一条**。如果 `@` 已经有 TXT 记录（比如 Google / 腾讯企业邮的 SPF），
  不要新增第二条，而是把 `include:spf.sendinblue.com` **合并进现有那条**。
  两条 SPF 同时存在会导致 SPF 校验失败。
- 主机名填 `brevo1._domainkey`，不要写成 `brevo1._domainkey.horizonsimlabs.dpdns.org`。
- DKIM 的 `p=` 值很长，复制时别截断、别加多余空格或引号。

### 3. 等生效后回 Brevo 点验证

DNS 一般几分钟到几小时生效。可以这样先自查：

```powershell
Resolve-DnsName -Name horizonsimlabs.dpdns.org -Type TXT
Resolve-DnsName -Name brevo1._domainkey.horizonsimlabs.dpdns.org -Type TXT
Resolve-DnsName -Name brevo2._domainkey.horizonsimlabs.dpdns.org -Type TXT
Resolve-DnsName -Name brevo.bounces.horizonsimlabs.dpdns.org -Type CNAME
```

四条都能查出来，再回 Brevo 点验证。

### 4. 改回发件人地址

`wrangler.toml`：

```toml
MAIL_FROM = "HorizonSimLabs <no-reply@horizonsimlabs.dpdns.org>"
```

然后 `npx wrangler deploy`。

---

## 怎么确认配好了

```bash
curl -H "Authorization: Bearer <管理员会话token>" \
  https://scenery.horizonsimlabs.dpdns.org/api/auth/mail-check
```

返回里看两个字段：

- `senderVerified` —— 当前发件地址是否在 Brevo 已验证
- `domainVerified` —— 域名是否已认证
- `hint` —— 中文说明该怎么修

**为什么要专门查**：Brevo 的「发件人无效」是**异步**的——接口先返回 201，
几秒后才在事件日志里标成拒绝。所以页面上会显示「验证邮件已发出」，
但用户收不到。这是最容易白等的一种情况，光看接口返回值查不出来。

---

## 中间那个坑（记一下，别再踩）

现象：注册后提示「邮件已发出」，收件箱里什么都没有，代码日志也是 `sent`。

原因：`MAIL_FROM` 写的是 `no-reply@horizonsimlabs.dpdns.org`，
但 Brevo 里验证通过的是 `ksygslp@outlook.com` —— 两个地址不一致，
Brevo 先收下请求（201），几秒后在 Events 里标成：

> 发送被拒绝，因为您 no-reply@horizonsimlabs.dpdns.org 的发件人无效。验证您的发送者或验证您的域名。

教训：**改 `MAIL_FROM` 时必须和 Brevo 后台已验证的那个地址逐字一致**，
尖括号外的显示名可以随便写，尖括号里的邮箱不能错。
