/**
 * 邮件发送（Brevo）+ 邮件模板
 * ------------------------------------------------------------
 * 走 Brevo 的 HTTP API v3：POST https://api.brevo.com/v3/smtp/email
 * 只用一个 fetch，不装 SDK —— Workers 里最省 CPU，也最好排查。
 *
 * 需要的环境变量 / Secret：
 *   BREVO_API_KEY    ← 必填，Brevo 后台「SMTP & API → API Keys」新建一个 v3 key
 *   MAIL_FROM        ← 选填，默认 "HorizonSimLabs <no-reply@horizonsimlabs.dpdns.org>"
 *   MAIL_FROM_NAME   ← 选填，默认 "HorizonSimLabs"
 *   MAIL_REPLY_TO    ← 选填，用户回信时收件的地址
 *   PUBLIC_BASE_URL  ← 选填，邮件里链接用的站点地址，默认 https://horizonsimlabs.dpdns.org
 *
 * 注意：Brevo 要求发件域名先在后台完成认证（Domains → 添加域名 → 加 SPF/DKIM 记录），
 * 否则接口会返回 400 "sender … is not valid"。详见 README-AUTH.md。
 */

import { logEmail } from './db.js';

const BREVO_ENDPOINT = 'https://api.brevo.com/v3/smtp/email';

const DEFAULT_FROM = 'HorizonSimLabs <no-reply@horizonsimlabs.dpdns.org>';
const DEFAULT_BASE = 'https://horizonsimlabs.dpdns.org';

/** 把 "名字 <邮箱>" 或纯邮箱解析成 { name, email } */
export function parseAddress(input) {
  const s = String(input || '').trim();
  const m = /^(.*?)\s*<\s*([^>]+)\s*>$/.exec(s);
  if (m) return { name: m[1].replace(/^["']|["']$/g, '').trim(), email: m[2].trim() };
  return { name: '', email: s };
}

export function publicBase(env) {
  return String((env && env.PUBLIC_BASE_URL) || DEFAULT_BASE).replace(/\/+$/, '');
}

export function mailConfigured(env) {
  return !!(env && env.BREVO_API_KEY);
}

/* ============================================================
 * 邮件外壳（深色主题，和站点风格一致）
 * ============================================================ */

function shell({ title, preheader, bodyHtml, footerNote }) {
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:#0b1220;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${esc(preheader || '')}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#0b1220;padding:28px 12px;">
  <tr><td align="center">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
           style="max-width:560px;background:#131d31;border:1px solid #22304f;border-radius:16px;overflow:hidden;">
      <tr><td style="padding:26px 30px 8px 30px;font:700 20px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;color:#ffffff;">
        Horizon<span style="color:#4d8dff;">Sim</span>Labs
      </td></tr>
      <tr><td style="padding:0 30px 26px 30px;font:400 14px/1.75 -apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;color:#dbe4f5;">
        ${bodyHtml}
      </td></tr>
      <tr><td style="padding:16px 30px 24px 30px;border-top:1px solid #22304f;font:400 12px/1.7 -apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;color:#8496b6;">
        ${footerNote || '如果你没有发起过这个操作，可以忽略这封邮件，你的账号不会有任何变化。'}
        <br>If you didn't request this, you can safely ignore this email.
      </td></tr>
    </table>
    <div style="max-width:560px;padding:14px 8px 0;font:400 11px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#5d6e8c;text-align:center;">
      HorizonSimLabs · 模拟飞行资源站
    </div>
  </td></tr>
</table>
</body></html>`;
}

function esc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function button(url, label) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:22px 0;">
  <tr><td style="border-radius:10px;background:#3b82f6;">
    <a href="${esc(url)}" target="_blank" rel="noopener"
       style="display:inline-block;padding:13px 26px;font:600 15px/1 -apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;color:#ffffff;text-decoration:none;border-radius:10px;">
      ${esc(label)}
    </a>
  </td></tr></table>`;
}

function fallbackLink(url) {
  return `<p style="margin:14px 0 0;font-size:12px;line-height:1.7;color:#8496b6;word-break:break-all;">
按钮点不动就把下面这条链接复制到浏览器里打开：<br>
<span style="color:#7ea8ff;">${esc(url)}</span></p>`;
}

/* ============================================================
 * 模板
 * ============================================================ */

export const TEMPLATES = {
  /** 注册后验证邮箱 */
  verify_email(ctx) {
    const url = `${ctx.base}/verify.html?token=${encodeURIComponent(ctx.token)}`;
    return {
      subject: '请验证你的 HorizonSimLabs 邮箱 / Verify your email',
      template: 'verify_email',
      html: shell({
        title: '验证你的邮箱',
        preheader: `你好 ${ctx.name}，点一下确认这是你的邮箱。`,
        bodyHtml: `
          <p style="margin:0 0 14px;">你好 <strong style="color:#fff;">${esc(ctx.name)}</strong>：</p>
          <p style="margin:0 0 6px;">感谢注册 HorizonSimLabs。点下面的按钮确认这是你的邮箱，账号就正式启用了，之后就能上传资源、管理自己的投稿。</p>
          ${button(url, '验证邮箱 / Verify email')}
          <p style="margin:0;font-size:12px;color:#8496b6;">这条链接 <strong>${esc(ctx.expiresLabel || '24 小时')}</strong> 内有效，且只能用一次。</p>
          ${fallbackLink(url)}
          <p style="margin:18px 0 0;font-size:12px;color:#8496b6;">
            <em>Thanks for signing up. Confirm your email to activate your account and start uploading resources.</em>
          </p>`,
      }),
      text: `你好 ${ctx.name}：\n\n请打开下面的链接验证你的邮箱（${ctx.expiresLabel || '24 小时'}内有效，只能使用一次）：\n${url}\n\n如果这不是你本人操作，忽略本邮件即可。\n\nHorizonSimLabs`,
    };
  },

  /** 忘记密码 */
  reset_password(ctx) {
    const url = `${ctx.base}/reset-password.html?token=${encodeURIComponent(ctx.token)}`;
    return {
      subject: '重置你的 HorizonSimLabs 密码 / Reset your password',
      template: 'reset_password',
      html: shell({
        title: '重置密码',
        preheader: '点这里重设你的密码。',
        bodyHtml: `
          <p style="margin:0 0 14px;">你好 <strong style="color:#fff;">${esc(ctx.name)}</strong>：</p>
          <p style="margin:0 0 6px;">我们收到了重置密码的请求。点下面的按钮设置一个新密码：</p>
          ${button(url, '重设密码 / Reset password')}
          <p style="margin:0;font-size:12px;color:#8496b6;">这条链接 <strong>${esc(ctx.expiresLabel || '1 小时')}</strong> 内有效，且只能用一次。重设成功后，其它设备上的登录会被强制退出。</p>
          ${fallbackLink(url)}
          <p style="margin:18px 0 0;font-size:12px;color:#8496b6;">
            <em>If you didn't ask to reset your password, no action is needed — your current password still works.</em>
          </p>`,
      }),
      text: `你好 ${ctx.name}：\n\n请打开下面的链接设置新密码（${ctx.expiresLabel || '1 小时'}内有效，只能使用一次）：\n${url}\n\n如果这不是你本人操作，忽略本邮件即可，现有密码不会变。\n\nHorizonSimLabs`,
    };
  },

  /** 邮箱验证完成，欢迎 */
  welcome(ctx) {
    const url = `${ctx.base}/account.html`;
    return {
      subject: '欢迎加入 HorizonSimLabs / Welcome aboard',
      template: 'welcome',
      html: shell({
        title: '欢迎加入',
        preheader: '账号已启用，随时可以上传资源。',
        bodyHtml: `
          <p style="margin:0 0 14px;">欢迎，<strong style="color:#fff;">${esc(ctx.name)}</strong>！</p>
          <p style="margin:0 0 6px;">你的账号已经启用。以后投稿时，「作者」一栏会自动用你的作者名
            <strong style="color:#fff;">${esc(ctx.authorName || ctx.name)}</strong>，别人也能在作者筛选里找到你的作品。</p>
          ${button(url, '进入我的账号 / My account')}
          <p style="margin:0;font-size:12px;color:#8496b6;">作者名可以在账号页里改，改完对之后的新投稿生效。</p>`,
      }),
      text: `欢迎，${ctx.name}！\n\n你的账号已经启用，作者名是「${ctx.authorName || ctx.name}」。\n个人中心：${url}\n\nHorizonSimLabs`,
    };
  },

  /** 换邮箱：发到「新邮箱」，点链接才生效 */
  confirm_email_change(ctx) {
    const url = `${ctx.base}/verify.html?change=${encodeURIComponent(ctx.token)}`;
    return {
      subject: '确认修改 HorizonSimLabs 登录邮箱 / Confirm your new email',
      template: 'confirm_email_change',
      html: shell({
        title: '确认新邮箱',
        preheader: '点一下把这个邮箱设为登录邮箱。',
        bodyHtml: `
          <p style="margin:0 0 14px;">你好 <strong style="color:#fff;">${esc(ctx.name)}</strong>：</p>
          <p style="margin:0 0 6px;">有人（希望是你本人）申请把 HorizonSimLabs 账号的登录邮箱从
            <strong style="color:#fff;">${esc(ctx.currentEmail || '原邮箱')}</strong> 改成这个邮箱。
            点下面的按钮确认：</p>
          ${button(url, '确认新邮箱 / Confirm')}
          <p style="margin:0;font-size:12px;color:#8496b6;">这条链接 <strong>${esc(ctx.expiresLabel || '1 小时')}</strong> 内有效。点之前，登录邮箱不会变。</p>
          ${fallbackLink(url)}
        `,
        footerNote: '如果不是你本人申请修改，忽略这封邮件即可，原邮箱继续有效。',
      }),
      text: `你好 ${ctx.name}：\n\n确认把这个邮箱设为 HorizonSimLabs 的登录邮箱（${ctx.expiresLabel || '1 小时'}内有效）：\n${url}\n\n如果不是你本人申请，忽略本邮件即可。\n\nHorizonSimLabs`,
    };
  },

  /** 邮箱变更通知（发到旧邮箱） */
  email_changed(ctx) {    return {
      subject: '你的 HorizonSimLabs 账号邮箱已修改 / Email address changed',
      template: 'email_changed',
      html: shell({
        title: '邮箱已修改',
        preheader: '如果不是你操作的，请立即改密码。',
        bodyHtml: `
          <p style="margin:0 0 14px;">你好 <strong style="color:#fff;">${esc(ctx.name)}</strong>：</p>
          <p style="margin:0 0 6px;">你账号的登录邮箱已经改成 <strong style="color:#fff;">${esc(ctx.newEmail)}</strong>。</p>
          <p style="margin:0;">如果这不是你本人操作，请立刻用「忘记密码」重置密码，并联系我们。</p>`,
      }),
      text: `你好 ${ctx.name}：\n\n你账号的登录邮箱已改为 ${ctx.newEmail}。\n如果不是你操作的，请立刻重置密码。\n\nHorizonSimLabs`,
    };
  },

  /** 密码已修改通知 */
  password_changed(ctx) {
    const url = `${ctx.base}/forgot-password.html`;
    return {
      subject: '你的 HorizonSimLabs 密码已修改 / Password changed',
      template: 'password_changed',
      html: shell({
        title: '密码已修改',
        preheader: '如果不是你操作的，请立即重置密码。',
        bodyHtml: `
          <p style="margin:0 0 14px;">你好 <strong style="color:#fff;">${esc(ctx.name)}</strong>：</p>
          <p style="margin:0 0 6px;">你的账号密码刚刚被修改，其它设备上的登录已经退出。</p>
          <p style="margin:0;">如果这不是你本人操作，请马上点下面的按钮重置密码。</p>
          ${button(url, '重置密码 / Reset password')}`,
      }),
      text: `你好 ${ctx.name}：\n\n你的账号密码刚刚被修改。\n如果不是你操作的，请立刻重置：${url}\n\nHorizonSimLabs`,
    };
  },

  /** 投稿审核结果 */
  submission_reviewed(ctx) {
    const url = `${ctx.base}/${ctx.kind === 'landscape' ? 'index.html' : ''}`;
    const passed = ctx.action === 'approve';
    return {
      subject: passed
        ? `你的投稿「${ctx.title}」已通过审核 / Approved`
        : `你的投稿「${ctx.title}」未通过审核 / Not approved`,
      template: 'submission_reviewed',
      html: shell({
        title: passed ? '投稿已通过' : '投稿未通过',
        preheader: passed ? '已经上线了。' : '看看具体原因。',
        bodyHtml: `
          <p style="margin:0 0 14px;">你好 <strong style="color:#fff;">${esc(ctx.name)}</strong>：</p>
          <p style="margin:0 0 6px;">
            你提交的 <strong style="color:#fff;">${esc(ctx.title)}</strong>
            ${passed ? '已经通过审核，现在可以在站内看到了。谢谢你的贡献！' : '这次没有通过审核。'}
          </p>
          ${ctx.reason ? `<p style="margin:10px 0 0;padding:12px 14px;background:#0c1526;border:1px solid #22304f;border-radius:10px;font-size:13px;color:#c7d2e6;">审核备注：${esc(ctx.reason)}</p>` : ''}
          ${button(url, passed ? '去看看 / View it' : '重新投稿 / Submit again')}`,
      }),
      text: `你好 ${ctx.name}：\n\n你的投稿「${ctx.title}」${passed ? '已通过审核。' : '未通过审核。'}\n${ctx.reason ? '审核备注：' + ctx.reason + '\n' : ''}\nHorizonSimLabs`,
    };
  },
};

/** 渲染模板；找不到就抛错 */
export function renderTemplate(name, ctx) {
  const t = TEMPLATES[name];
  if (!t) throw new Error(`未知邮件模板：${name}`);
  return t(ctx);
}

/* ============================================================
 * 发送
 * ============================================================ */

/**
 * 用 Brevo 发一封邮件，并写进 email_outbox（成功 / 失败都记，方便日后排查）
 *
 * @returns {Promise<{ok:boolean, skipped?:boolean, id?:string, error?:string}>}
 *          注意：接口返回 ok:true 只代表 Brevo 收下了，不代表已经进对方收件箱。
 */
export async function sendMail(env, db, { to, toName, template, payload, subject, html, text }) {
  const base = {
    toEmail: to, toName: toName || '', subject, template, payload,
  };

  if (!mailConfigured(env)) {
    // 没配置 key 不算错误：注册流程照常走，只是收不到信。后台会看到这条待发记录。
    await logEmail(db, { ...base, status: 'skipped', error: '未配置 BREVO_API_KEY' });
    return { ok: false, skipped: true, error: '邮件服务未配置（缺少 BREVO_API_KEY）' };
  }

  const from = parseAddress(env.MAIL_FROM || DEFAULT_FROM);
  const fromName = env.MAIL_FROM_NAME || from.name || 'HorizonSimLabs';
  const replyTo = env.MAIL_REPLY_TO ? parseAddress(env.MAIL_REPLY_TO) : null;

  const body = {
    sender: { name: fromName, email: from.email },
    to: [{ email: to, name: toName || to }],
    subject,
    htmlContent: html,
    textContent: text,
    // 营销邮件才需要 tag，这里留着方便在 Brevo 后台按类型统计
    tags: [template],
  };
  if (replyTo && replyTo.email) body.replyTo = replyTo;

  let res;
  try {
    res = await fetch(BREVO_ENDPOINT, {
      method: 'POST',
      headers: {
        'api-key': env.BREVO_API_KEY,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify(body),
    });
  } catch (e) {
    const error = '连不上 Brevo：' + (e && e.message ? e.message : String(e));
    await logEmail(db, { ...base, status: 'failed', error });
    return { ok: false, error };
  }

  let raw = null;
  try { raw = await res.json(); } catch (e) { raw = null; }

  if (!res.ok) {
    const detail =
      (raw && (raw.message || (raw.error && raw.error.message))) ||
      `HTTP ${res.status}`;
    const hint =
      res.status === 401 ? '（BREVO_API_KEY 无效或已被删除）'
      : res.status === 400 && /sender/i.test(String(detail)) ? '（发件域名还没在 Brevo 完成认证）'
      : res.status === 403 ? '（账号被限制或额度用完了）'
      : '';
    const error = `Brevo 返回 ${res.status}：${detail}${hint}`;
    await logEmail(db, { ...base, status: 'failed', error });
    return { ok: false, error };
  }

  const messageId = (raw && (raw.messageId || (raw.messageIds && raw.messageIds[0]))) || '';
  // 注意：Brevo 这里是**异步投递**。接口返回 201 只代表「已收下」，
  // 发件人没验证这种情况它照样先收，过几秒才在事件日志里标成 blocked / 拒绝。
  // 所以 outbox 记 sent 不等于送到了，真正的失败要看后台 Events。
  await logEmail(db, { ...base, status: 'sent', providerId: String(messageId) });
  return { ok: true, id: String(messageId) };
}

/* ============================================================
 * 发件人 / 域名验证体检
 * ------------------------------------------------------------
 * Brevo 的「发件人被拒」是**异步**的，接口先返回 201，几秒后才在事件里标失败。
 * 于是用户看到的现象是「注册成功、邮件说发出去了、但收件箱里没有」，
 * 代码这边还记着 sent —— 非常难查。
 *
 * 这里直接问 Brevo 两个接口，把真实情况摊开：
 *   GET /v3/senders          已激活的发件人
 *   GET /v3/senders/domains  已认证的域名
 * 用 /api/auth/mail-check 就能看到，不用去 Brevo 后台翻。
 * ============================================================ */

async function brevoGet(env, path) {
  const res = await fetch('https://api.brevo.com/v3' + path, {
    method: 'GET',
    headers: { 'api-key': env.BREVO_API_KEY, Accept: 'application/json' },
  });
  let body = null;
  try { body = await res.json(); } catch (e) { body = null; }
  return { status: res.status, ok: res.ok, body };
}

/**
 * @returns {Promise<{ok:boolean, from:string, senderVerified:boolean, domainVerified:boolean,
 *                    senders:Array, domains:Array, hint:string}>}
 */
export async function checkSender(env) {
  const from = parseAddress(env.MAIL_FROM || DEFAULT_FROM);
  const result = {
    ok: false,
    from: from.email,
    senderVerified: false,
    domainVerified: false,
    senders: [],
    domains: [],
    hint: '',
  };

  if (!mailConfigured(env)) {
    result.hint = '没有配置 BREVO_API_KEY';
    return result;
  }

  const [senders, domains] = await Promise.all([
    brevoGet(env, '/senders').catch(() => null),
    brevoGet(env, '/senders/domains').catch(() => null),
  ]);

  const domain = from.email.split('@')[1] || '';

  if (senders && senders.ok && senders.body) {
    const list = senders.body.senders || senders.body || [];
    result.senders = (Array.isArray(list) ? list : []).map((s) => ({
      email: s.email || '',
      active: !!s.active,
    }));
    result.senderVerified = result.senders.some(
      (s) => s.email.toLowerCase() === from.email.toLowerCase() && s.active
    );
  }

  if (domains && domains.ok && domains.body) {
    const list = domains.body.domains || [];
    result.domains = (Array.isArray(list) ? list : []).map((d) => ({
      domain: d.domain_name || d.domain || '',
      verified: !!(d.verified ?? d.is_verified ?? d.authenticated),
    }));
    result.domainVerified = result.domains.some(
      (d) => d.domain.toLowerCase() === domain.toLowerCase() && d.verified
    );
  }

  result.ok = result.senderVerified || result.domainVerified;

  if (!result.ok) {
    result.hint =
      `发件地址 ${from.email} 还没有在 Brevo 验证。` +
      `两种办法：① 到 Brevo 后台 Senders & IPs → Senders 验证这个邮箱（会发确认邮件）；` +
      `② 到 Senders & IPs → Domains 验证 ${domain}（要加 SPF/DKIM 到 DNS，通过后可以发任意 @${domain} 地址）。`;
  } else if (!result.domainVerified) {
    result.hint = `发件地址已作为单个 Sender 验证，但域名 ${domain} 还没认证，SPF/DKIM 不完整，容易进垃圾箱。`;
  } else {
    result.hint = `域名 ${domain} 已认证，可以正常发信。`;
  }

  return result;
}

/**
 * 渲染 + 发送 + 记录，业务代码只需要调这个。
 * 邮件失败不应该让注册 / 改密失败，所以这里永远不抛错，只返回结果。
 */
export async function sendTemplateMail(env, db, templateName, ctx) {
  try {
    const rendered = renderTemplate(templateName, ctx);
    return await sendMail(env, db, {
      to: ctx.email,
      toName: ctx.name,
      template: templateName,
      payload: { to: ctx.email },
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });
  } catch (e) {
    console.warn('sendTemplateMail failed:', e && e.message);
    return { ok: false, error: (e && e.message) || String(e) };
  }
}
