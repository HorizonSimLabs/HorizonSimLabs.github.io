/**
 * 账号系统：注册 / 登录 / 邮箱验证 / 找回密码 / 个人资料 / 管理员用户管理
 * ------------------------------------------------------------
 * 会话方案：
 *   登录成功 → 生成 32 字节随机 token（URL 安全）返回给前端
 *   前端存在 localStorage，每次请求带 `Authorization: Bearer <token>`
 *   数据库里只存这个 token 的 SHA-256，默认 30 天过期，退出即作废
 *
 * 环境变量 / Secret：
 *   BREVO_API_KEY        必填（否则注册会自动跳过邮箱验证，见 AUTH_REQUIRE_VERIFY）
 *   AUTH_REQUIRE_VERIFY  '0' = 注册后直接可用；默认 '1' = 需要点邮件里的链接
 *   UPLOAD_REQUIRE_LOGIN '0' = 允许未登录投稿（作者手填）；默认 '1' = 必须登录
 *   PUBLIC_BASE_URL      邮件里链接用的站点地址
 */

import { HttpError, json, readJson, cleanStr, getIp } from './lib/http.js';
import {
  iterationsFor,
  cpuEstimateMs,
  checkPasswordStrength,
  hashPassword,
  hashToken,
  isValidEmail,
  maskEmail,
  normalizeEmail,
  randomToken,
  safeEqual,
  verifyPassword,
} from './lib/crypto.js';
import {
  T,
  ensureAuthTables,
  findUserByEmail,
  findSessionByHash,
  createSession,
  revokeSession,
  revokeAllSessions,
  touchLogin,
  bumpFailedAttempts,
  findUserById,
  userOut,
  createEmailToken,
  findEmailToken,
  consumeEmailToken,
} from './lib/db.js';
import { mailConfigured, publicBase, sendTemplateMail, checkSender } from './lib/mail.js';

/* ============================================================
 * 常量 & 小工具
 * ============================================================ */

const SESSION_DAYS = 30;
const VERIFY_TTL_MIN = 60 * 24;      // 邮箱验证链接 24 小时
const RESET_TTL_MIN = 60;            // 重置密码链接 1 小时
const CHANGE_EMAIL_TTL_MIN = 60;     // 换邮箱 1 小时

const NAME_MAX = 24;
const AUTHOR_MAX = 30;

/* ---- 内存限流（Worker 实例级，重启清零；和投稿限流同一个思路） ---- */
const RATE_WINDOW_MS = 3600 * 1000;
const RATE_LIMITS = {
  signup: 6,
  signin: 40,
  forgot: 6,
  resend: 6,
  profile: 40,
};
const rateBuckets = new Map();

function checkRate(ip, scope) {
  const max = RATE_LIMITS[scope] || 20;
  const now = Date.now();
  if (rateBuckets.size > 3000) {
    for (const [k, v] of rateBuckets) if (now - v.start > RATE_WINDOW_MS) rateBuckets.delete(k);
  }
  const key = scope + ':' + ip;
  const rec = rateBuckets.get(key);
  if (!rec || now - rec.start > RATE_WINDOW_MS) {
    rateBuckets.set(key, { start: now, count: 1 });
    return null;
  }
  rec.count += 1;
  if (rec.count > max) return Math.ceil((RATE_WINDOW_MS - (now - rec.start)) / 60000);
  return null;
}

function assertRate(ip, scope, label) {
  const waitMin = checkRate(ip, scope);
  if (waitMin !== null) throw new HttpError(429, `${label}太频繁了，请 ${waitMin} 分钟后再试`);
}

/** 显示名 / 作者名的公共校验：不能有分号（scenery 旧格式用分号分隔），不能是保留词 */
const RESERVED_NAMES = /^(无|none|admin|administrator|root|管理员|官方|official|horizonsimlabs|system)$/i;

function checkName(raw, label, { min = 2, max = NAME_MAX } = {}) {
  const v = cleanStr(raw, max, label);
  if (!v) throw new HttpError(400, `${label}是必填项`);
  if (v.length < min) throw new HttpError(400, `${label}至少要 ${min} 个字`);
  if (/[;；<>]/.test(v)) throw new HttpError(400, `${label}里不能包含分号或尖括号`);
  if (RESERVED_NAMES.test(v)) throw new HttpError(400, `「${v}」是保留名称，换一个吧`);
  return v;
}

function checkAuthorName(raw) {
  return checkName(raw, '作者名', { min: 2, max: AUTHOR_MAX });
}

/** 作者名唯一性检查（忽略大小写；作者名会直接出现在投稿列表的作者筛选里） */
async function authorTaken(db, name, exceptUserId) {
  const row = await db
    .prepare(`SELECT id FROM ${T.users} WHERE author_name = ? COLLATE NOCASE AND deleted_at IS NULL AND id <> ?`)
    .bind(name, exceptUserId || 0)
    .first();
  return !!row;
}

function readTokenFromRequest(request) {
  const auth = request.headers.get('Authorization') || '';
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  const h = request.headers.get('X-Auth-Token');
  if (h) return h.trim();
  return '';
}

/** 从 token 解析出会话 + 用户；无效返回 null（不抛错，方便「可选登录」场景） */
export async function getSessionUser(request, env) {
  const token = readTokenFromRequest(request);
  if (!token || !env || !env.DB) return null;
  try {
    await ensureAuthTables(env.DB);
    const hash = await hashToken(token);
    const row = await findSessionByHash(env.DB, hash);
    if (!row) return null;
    if (row.status === 'banned') return null;
    return {
      tokenHash: hash,
      user: {
        id: row.user_id,
        email: row.email,
        display_name: row.display_name,
        author_name: row.author_name,
        avatar_url: row.avatar_url,
        bio: row.bio,
        role: row.role,
        status: row.status,
        email_verified_at: row.email_verified_at,
        created_at: row.user_created_at,
      },
    };
  } catch (e) {
    console.warn('getSessionUser failed:', e && e.message);
    return null;
  }
}

/** 必须登录，否则 401 */
export async function requireUser(request, env) {
  const s = await getSessionUser(request, env);
  if (!s) throw new HttpError(401, '请先登录');
  return s;
}

/** 必须是管理员（role=admin，且账号已启用） */
export async function requireAuthAdmin(request, env) {
  const s = await requireUser(request, env);
  if (s.user.role !== 'admin') throw new HttpError(403, '需要管理员账号');
  return s;
}

function isAdminSession(session, env) {
  if (!session) return false;
  if (session.user.role === 'admin') return true;
  // 兜底：配置了 ADMIN_EMAILS（逗号分隔）时，这些邮箱也算管理员
  const list = String((env && env.ADMIN_EMAILS) || '')
    .split(',').map((s) => normalizeEmail(s)).filter(Boolean);
  return list.length > 0 && list.includes(normalizeEmail(session.user.email));
}

function sessionExpiryIso() {
  return new Date(Date.now() + SESSION_DAYS * 86400 * 1000).toISOString();
}

/* ============================================================
 * 注册
 * ============================================================ */

async function handleSignup(request, env) {
  const ip = getIp(request);
  assertRate(ip, 'signup', '注册');

  const body = await readJson(request);
  const email = normalizeEmail(body.email);
  if (!isValidEmail(email)) throw new HttpError(400, '邮箱格式不对');

  const pwErr = checkPasswordStrength(body.password);
  if (pwErr) throw new HttpError(400, pwErr);

  const displayName = checkName(body.displayName || body.authorName || email.split('@')[0], '昵称', { min: 2, max: NAME_MAX });
  const authorName = body.authorName ? checkAuthorName(body.authorName) : checkAuthorName(displayName);

  const db = env.DB;
  await ensureAuthTables(db);

  const exists = await findUserByEmail(db, email);
  if (exists) {
    throw new HttpError(409, '这个邮箱已经注册过了，直接登录就行；忘记密码可以点「忘记密码」');
  }
  if (await authorTaken(db, authorName)) {
    throw new HttpError(409, `作者名「${authorName}」已经被别人用了，换一个`);
  }

  // 邮件服务没配 / 明确关闭验证时，注册后直接可用，避免站点还没配 Brevo 就完全没法用
  const needVerify = mailConfigured(env) && String(env.AUTH_REQUIRE_VERIFY || '1') !== '0';

  const passwordHash = await hashPassword(body.password, iterationsFor(env, 'signup'));
  const status = needVerify ? 'pending' : 'active';

  let userId;
  try {
    const res = await db
      .prepare(
        `INSERT INTO ${T.users} (email, password_hash, display_name, author_name, status, email_verified_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(email, passwordHash, displayName, authorName, status, needVerify ? null : new Date().toISOString())
      .run();
    userId = res.meta && res.meta.last_row_id;
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/UNIQUE/i.test(msg)) {
      if (/author/i.test(msg)) throw new HttpError(409, `作者名「${authorName}」已经被别人用了，换一个`);
      throw new HttpError(409, '这个邮箱已经注册过了');
    }
    throw e;
  }

  const user = await findUserById(db, userId);

  if (!needVerify) {
    // 不需要验证：直接给一个会话，注册完就是登录状态
    const { token } = await issueSession(env, db, user, request);
    return json(
      {
        ok: true,
        user: userOut(user),
        token,
        requiresVerification: false,
        mailConfigured: mailConfigured(env),
        message: mailConfigured(env) ? '注册成功，已登录' : '注册成功，已登录（邮件服务还没配置，所以跳过了邮箱验证）',
      },
      201
    );
  }

  const sendResult = await sendVerifyEmail(env, db, user);
  return json(
    {
      ok: true,
      user: userOut(user),
      requiresVerification: true,
      mailSent: !!sendResult.ok,
      mailError: sendResult.ok ? '' : sendResult.error || '',
      message: sendResult.ok
        ? `注册成功，验证邮件已发到 ${maskEmail(email)}，点开里面的链接就能启用账号`
        : `注册成功，但验证邮件没发出去（${sendResult.error || '未知原因'}）。可以稍后在登录页点「重新发验证邮件」`,
    },
    201
  );
}

async function issueSession(env, db, user, request) {
  const token = 'hsl_' + randomToken(32);
  const tokenHash = await hashToken(token);
  await createSession(
    db,
    user.id,
    tokenHash,
    sessionExpiryIso(),
    getIp(request),
    request.headers.get('User-Agent') || ''
  );
  await touchLogin(db, user.id, getIp(request));
  return { token, tokenHash };
}

async function sendVerifyEmail(env, db, user) {
  const token = randomToken(32);
  await createEmailToken(db, user.id, 'verify_email', await hashToken(token), VERIFY_TTL_MIN);
  return sendTemplateMail(env, db, 'verify_email', {
    email: user.email,
    name: user.display_name,
    token,
    base: publicBase(env),
    expiresLabel: '24 小时',
  });
}

/* ============================================================
 * 邮箱验证
 * ============================================================ */

async function handleVerifyEmail(request, env) {
  const body = await readJson(request);
  const token = String(body.token || '').trim();
  if (!token) throw new HttpError(400, '缺少 token');

  const db = env.DB;
  await ensureAuthTables(db);

  const hash = await hashToken(token);
  const row = await findEmailToken(db, 'verify_email', hash);
  if (!row) throw new HttpError(400, '这个验证链接无效或已经过期了，请重新发一封');

  const user = await findUserById(db, row.user_id);
  if (!user) throw new HttpError(404, '账号不存在');
  if (user.status === 'banned') throw new HttpError(403, '这个账号已被封禁');

  await db
    .prepare(
      `UPDATE ${T.users} SET status = 'active',
              email_verified_at = COALESCE(email_verified_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE id = ?`
    )
    .bind(user.id)
    .run();
  await consumeEmailToken(db, row.id);

  // 验证完直接登录，省得再输一遍密码
  const fresh = await findUserById(db, user.id);
  const { token: sessionToken } = await issueSession(env, db, fresh, request);

  sendTemplateMail(env, db, 'welcome', {
    email: fresh.email,
    name: fresh.display_name,
    authorName: fresh.author_name,
    base: publicBase(env),
  });

  return json({ ok: true, user: userOut(fresh), token: sessionToken, message: '邮箱已验证，已自动登录' });
}

async function handleResendVerification(request, env) {
  const ip = getIp(request);
  assertRate(ip, 'resend', '重新发送');

  const body = await readJson(request);
  const email = normalizeEmail(body.email);
  if (!isValidEmail(email)) throw new HttpError(400, '邮箱格式不对');

  const db = env.DB;
  await ensureAuthTables(db);

  const user = await findUserByEmail(db, email);
  // 无论账号是否存在都返回成功，避免被用来探测哪些邮箱注册过
  if (user && user.status === 'pending') {
    await sendVerifyEmail(env, db, user);
  }
  return json({ ok: true, message: '如果这个邮箱有待验证的账号，验证邮件已经重新发出，注意查收（也看看垃圾箱）' });
}

/* ============================================================
 * 登录 / 退出
 * ============================================================ */

async function handleSignin(request, env) {
  const ip = getIp(request);
  assertRate(ip, 'signin', '登录');

  const body = await readJson(request);
  const email = normalizeEmail(body.email);
  const password = String(body.password || '');
  if (!email || !password) throw new HttpError(400, '请填写邮箱和密码');

  const db = env.DB;
  await ensureAuthTables(db);

  const user = await findUserByEmail(db, email);
  if (!user) {
    // 走一遍等价的哈希计算，避免通过响应时间判断邮箱是否注册。
    // 迭代次数必须和这个环境（免费版 / 付费版）真正用的一致，否则时间差会给攻击者线索。
    // 注意拼接：不要再套模板字符串里的 $ 转义，直接数组合并最稳。
    const fakeHash = [
      'pbkdf2', 'sha256', String(iterationsFor(env, 'signin')),
      btoa('0000000000000000'),      // 假盐
      btoa('\0'.repeat(32)),         // 假哈希，格式对就行
    ].join('$');
    await verifyPassword(password, fakeHash);
    throw new HttpError(401, '邮箱或密码不正确');
  }

  if (user.status === 'banned') throw new HttpError(403, '这个账号已被封禁，如有疑问请联系管理员');
  if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
    const mins = Math.max(1, Math.ceil((new Date(user.locked_until).getTime() - Date.now()) / 60000));
    throw new HttpError(429, `密码错误次数太多，账号已临时锁定，请 ${mins} 分钟后再试`);
  }

  const v = await verifyPassword(password, user.password_hash);
  if (!v.ok) {
    await bumpFailedAttempts(db, user.id);
    throw new HttpError(401, '邮箱或密码不正确');
  }

  if (user.status === 'pending') {
    throw new HttpError(
      403,
      '这个账号还没验证邮箱。请到邮箱里点开验证链接；没收到的话在登录页点「重新发验证邮件」'
    );
  }

  // 密码哈希迭代次数升级
  if (v.needsRehash) {
    try {
      const upgraded = await hashPassword(password, iterationsFor(env, 'signin'));
      await db.prepare(`UPDATE ${T.users} SET password_hash = ? WHERE id = ?`).bind(upgraded, user.id).run();
    } catch (e) { /* 升级失败不影响登录 */ }
  }

  const { token } = await issueSession(env, db, user, request);
  const fresh = await findUserById(db, user.id);
  return json({ ok: true, token, user: userOut(fresh), message: '登录成功' });
}

async function handleSignout(request, env) {
  const s = await getSessionUser(request, env);
  if (s) await revokeSession(env.DB, s.tokenHash);
  return json({ ok: true, message: '已退出登录' });
}

/* ============================================================
 * 当前用户
 * ============================================================ */

async function handleMe(request, env) {
  const s = await getSessionUser(request, env);
  if (!s) return json({ ok: true, user: null });
  const user = await findUserByEmail(env.DB, s.user.email);
  return json({ ok: true, user: userOut(user) });
}

/* ============================================================
 * 头像地址校验
 * ============================================================ */

/** 头像一律走图片上传（ImgBB + 本站反代），只接受这几种形式 */
function checkAvatarUrl(raw, request) {
  const s = String(raw || '').trim();
  if (!s) return '';

  // 1) 本站反代地址：/api/image-proxy?url=<百度编码过的 i.ibb.co 直链>
  const proxyPath = '/api/image-proxy?url=';
  const at = s.indexOf(proxyPath);
  if (at >= 0) {
    const encoded = s.slice(at + proxyPath.length);
    let direct = '';
    try { direct = decodeURIComponent(encoded); } catch (e) { direct = ''; }
    // 必须是 i.ibb.co 的 https 直链，反代那边也只放行这个域名
    if (!/^https:\/\/i\.ibb\.co\//i.test(direct)) {
      throw new HttpError(400, '头像地址里的图片链接不合法（只支持本站上传的图片）');
    }
    // 统一重写成当前 Worker 主机，避免存的是别的域名
    return '/api/image-proxy?url=' + encodeURIComponent(direct);
  }

  // 2) 站内相对路径（历史数据 / 手工填的 ./xxx.png）
  if (/^\.{0,2}\/[^\s:]+$/i.test(s)) return s;

  // 3) 裸的 i.ibb.co 直链：转成反代地址，别让浏览器直连（国内会被墙）
  if (/^https:\/\/i\.ibb\.co\/[^\s]+$/i.test(s)) {
    return '/api/image-proxy?url=' + encodeURIComponent(s);
  }

  throw new HttpError(400, '头像地址不合法：请用「上传头像」按钮上传，不要贴外部链接');
}

async function handleUpdateProfile(request, env) {
  const ip = getIp(request);
  assertRate(ip, 'profile', '修改资料');

  const s = await requireUser(request, env);
  const db = env.DB;
  const body = await readJson(request);

  const user = await findUserById(db, s.user.id);
  if (!user) throw new HttpError(404, '账号不存在');

  const nextDisplay = body.displayName !== undefined ? checkName(body.displayName, '昵称', { min: 2, max: NAME_MAX }) : user.display_name;
  const nextAuthor = body.authorName !== undefined ? checkAuthorName(body.authorName) : user.author_name;
  const nextBio = body.bio !== undefined ? cleanStr(body.bio, 200, '简介') : (user.bio || '');

  let nextAvatar = user.avatar_url || '';
  if (body.avatarUrl !== undefined) {
    nextAvatar = cleanStr(body.avatarUrl, 500, '头像地址');
    if (nextAvatar) nextAvatar = checkAvatarUrl(nextAvatar, request);
  }

  const authorChanged = nextAuthor !== user.author_name;
  if (authorChanged) {
    if (await authorTaken(db, nextAuthor, user.id)) {
      throw new HttpError(409, `作者名「${nextAuthor}」已经被别人用了，换一个`);
    }
  }

  await db
    .prepare(
      `UPDATE ${T.users} SET display_name = ?, author_name = ?, bio = ?, avatar_url = ?,
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE id = ?`
    )
    .bind(nextDisplay, nextAuthor, nextBio, nextAvatar, user.id)
    .run();

  let renamed = 0;
  if (authorChanged) renamed = await renameAuthorEverywhere(db, user.id, user.author_name, nextAuthor);

  const fresh = await findUserById(db, user.id);
  return json({
    ok: true,
    user: userOut(fresh),
    renamedSubmissions: renamed,
    message: authorChanged
      ? `资料已更新，作者名改成「${nextAuthor}」${renamed ? `，同步更新了 ${renamed} 条历史投稿的作者` : ''}`
      : '资料已更新',
  });
}

/**
 * 改作者名时，把这个人已有的投稿一起改掉 —— 否则列表里会出现同一个人的两个名字。
 * 只动属于这个用户的记录（user_id 匹配），历史无主数据不动。
 */
async function renameAuthorEverywhere(db, userId, oldName, newName) {
  let total = 0;

  const jobs = [
    ['submissions', 'user_id'],
    ['item_submissions', 'user_id'],
  ];
  for (const [table, _col] of jobs) {
    try {
      const r = await db
        .prepare(`UPDATE ${table} SET author = ? WHERE user_id = ? AND author = ?`)
        .bind(newName, userId, oldName)
        .run();
      total += (r.meta && r.meta.changes) || 0;
    } catch (e) {
      // 老库可能还没有 user_id 列，忽略即可
      console.warn(`rename ${table} skipped:`, e && e.message);
    }
  }

  // scenery 是老表（无 user_id），作者名唯一的前提下按名字改；失败不影响主流程
  try {
    const r = await db.prepare('UPDATE scenery SET author = ? WHERE author = ?').bind(newName, oldName).run();
    total += (r.meta && r.meta.changes) || 0;
  } catch (e) {
    console.warn('rename scenery skipped:', e && e.message);
  }

  // 已经发布的 item_rows 存的是 JSON 快照，用 SQL 里的 json_set 一次性改掉。
  //
  // 以前是「SELECT 500 行 → 循环里逐条 UPDATE」，有两个问题：
  //   1. 每条 UPDATE 都是一次 D1 往返，免费版每次请求只允许 50 个子请求，
  //      投稿一多就会 Subrequest 超限（Error 1101）；
  //   2. 500 次 JSON.parse + JSON.stringify 是实打实的 CPU，
  //      免费版 10ms 预算直接顶穿（Error 1102）。
  // 现在改成一句 SQL，往返 1 次、CPU 几乎为 0。
  try {
    const r = await db
      .prepare(
        `UPDATE item_rows
            SET payload = json_set(payload, '$.author', ?1)
          WHERE json_extract(payload, '$.author') = ?2`
      )
      .bind(newName, oldName)
      .run();
    total += (r.meta && r.meta.changes) || 0;
  } catch (e) {
    console.warn('rename item_rows skipped:', e && e.message);
  }

  return total;
}

/* ============================================================
 * 改密码 / 忘记密码
 * ============================================================ */

async function handleChangePassword(request, env) {
  const ip = getIp(request);
  assertRate(ip, 'profile', '修改密码');

  const s = await requireUser(request, env);
  const body = await readJson(request);

  const current = String(body.currentPassword || '');
  const next = String(body.newPassword || '');
  if (!current) throw new HttpError(400, '请填写当前密码');

  const db = env.DB;
  const user = await findUserById(db, s.user.id);
  if (!user) throw new HttpError(404, '账号不存在');

  const v = await verifyPassword(current, user.password_hash);
  if (!v.ok) throw new HttpError(400, '当前密码不正确');

  const pwErr = checkPasswordStrength(next);
  if (pwErr) throw new HttpError(400, pwErr);
  if (await safeEqual(current, next)) throw new HttpError(400, '新密码不能和当前密码一样');

  const hash = await hashPassword(next, iterationsFor(env, 'change'));
  await db
    .prepare(`UPDATE ${T.users} SET password_hash = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`)
    .bind(hash, user.id)
    .run();

  // 其它设备的会话全部作废，只留当前这条
  await revokeAllSessions(db, user.id, s.tokenHash);

  sendTemplateMail(env, db, 'password_changed', {
    email: user.email,
    name: user.display_name,
    base: publicBase(env),
  });

  return json({ ok: true, message: '密码已修改，其它设备上的登录已经退出' });
}

async function handleForgotPassword(request, env) {
  const ip = getIp(request);
  assertRate(ip, 'forgot', '找回密码');

  const body = await readJson(request);
  const email = normalizeEmail(body.email);
  if (!isValidEmail(email)) throw new HttpError(400, '邮箱格式不对');

  const db = env.DB;
  await ensureAuthTables(db);

  const user = await findUserByEmail(db, email);
  if (user && user.status !== 'banned') {
    const token = randomToken(32);
    await createEmailToken(db, user.id, 'reset_password', await hashToken(token), RESET_TTL_MIN);
    const r = await sendTemplateMail(env, db, 'reset_password', {
      email: user.email,
      name: user.display_name,
      token,
      base: publicBase(env),
      expiresLabel: '1 小时',
    });
    if (!r.ok && !r.skipped) {
      return json(
        { ok: false, error: '重置邮件发送失败：' + (r.error || '未知原因') },
        502
      );
    }
  }

  return json({
    ok: true,
    message: '如果这个邮箱注册过，重置密码的链接已经发出，请查收（1 小时内有效，也看看垃圾箱）',
  });
}

async function handleResetPassword(request, env) {
  const body = await readJson(request);
  const token = String(body.token || '').trim();
  const next = String(body.newPassword || '');
  if (!token) throw new HttpError(400, '缺少 token');

  const pwErr = checkPasswordStrength(next);
  if (pwErr) throw new HttpError(400, pwErr);

  const db = env.DB;
  await ensureAuthTables(db);

  const row = await findEmailToken(db, 'reset_password', await hashToken(token));
  if (!row) throw new HttpError(400, '这个重置链接无效或已经过期了，请重新申请');

  const user = await findUserById(db, row.user_id);
  if (!user) throw new HttpError(404, '账号不存在');
  if (user.status === 'banned') throw new HttpError(403, '这个账号已被封禁');

  const hash = await hashPassword(next, iterationsFor(env, 'change'));
  await db
    .prepare(
      `UPDATE ${T.users} SET password_hash = ?, status = CASE WHEN status = 'pending' THEN 'active' ELSE status END,
              failed_attempts = 0, locked_until = NULL,
              email_verified_at = COALESCE(email_verified_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE id = ?`
    )
    .bind(hash, user.id)
    .run();
  await consumeEmailToken(db, row.id);
  await revokeAllSessions(db, user.id);

  sendTemplateMail(env, db, 'password_changed', {
    email: user.email,
    name: user.display_name,
    base: publicBase(env),
  });

  return json({ ok: true, message: '密码已重设，现在可以用新密码登录了' });
}

/* ============================================================
 * 换邮箱
 * ============================================================ */

async function handleRequestEmailChange(request, env) {
  const ip = getIp(request);
  assertRate(ip, 'profile', '修改邮箱');

  const s = await requireUser(request, env);
  const body = await readJson(request);

  const newEmail = normalizeEmail(body.newEmail);
  const password = String(body.password || '');
  if (!isValidEmail(newEmail)) throw new HttpError(400, '新邮箱格式不对');
  if (!password) throw new HttpError(400, '请填写当前密码');

  const db = env.DB;
  const user = await findUserById(db, s.user.id);
  if (!user) throw new HttpError(404, '账号不存在');

  const v = await verifyPassword(password, user.password_hash);
  if (!v.ok) throw new HttpError(400, '当前密码不正确');
  if (newEmail === user.email) throw new HttpError(400, '新邮箱和现在的邮箱一样');

  const taken = await findUserByEmail(db, newEmail);
  if (taken) throw new HttpError(409, '这个邮箱已经被别的账号用了');

  const token = randomToken(32);
  await createEmailToken(db, user.id, 'change_email', await hashToken(token), CHANGE_EMAIL_TTL_MIN, { newEmail });

  const r = await sendTemplateMail(env, db, 'confirm_email_change', {
    email: newEmail,
    name: user.display_name,
    token,
    base: publicBase(env),
    currentEmail: user.email,
    expiresLabel: '1 小时',
  });
  if (!r.ok) {
    throw new HttpError(502, '确认邮件没发出去：' + (r.error || '未知原因') + (r.skipped ? '（还没配置 BREVO_API_KEY）' : ''));
  }

  return json({ ok: true, message: `确认邮件已发到 ${maskEmail(newEmail)}，点开里面的链接后才会生效` });
}

async function handleConfirmEmailChange(request, env) {
  const body = await readJson(request);
  const token = String(body.token || '').trim();
  if (!token) throw new HttpError(400, '缺少 token');

  const db = env.DB;
  await ensureAuthTables(db);

  const row = await findEmailToken(db, 'change_email', await hashToken(token));
  if (!row) throw new HttpError(400, '这个链接无效或已经过期了，请重新申请');

  let newEmail = '';
  try { newEmail = (JSON.parse(row.payload || '{}') || {}).newEmail || ''; } catch (e) { newEmail = ''; }
  if (!isValidEmail(newEmail)) throw new HttpError(400, '链接里的邮箱格式不对，请重新申请');

  const user = await findUserById(db, row.user_id);
  if (!user) throw new HttpError(404, '账号不存在');

  const taken = await findUserByEmail(db, newEmail);
  if (taken && taken.id !== user.id) throw new HttpError(409, '这个邮箱已经被别的账号用了');

  const oldEmail = user.email;
  await db
    .prepare(
      `UPDATE ${T.users} SET email = ?, email_verified_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE id = ?`
    )
    .bind(newEmail, user.id)
    .run();
  await consumeEmailToken(db, row.id);

  sendTemplateMail(env, db, 'email_changed', {
    email: oldEmail,
    name: user.display_name,
    newEmail,
    base: publicBase(env),
  });

  const fresh = await findUserById(db, user.id);
  return json({ ok: true, user: userOut(fresh), message: '邮箱已更新，下次用新邮箱登录' });
}

/* ============================================================
 * 管理员：用户管理
 * ============================================================ */

async function handleAdminUsers(env, url) {
  const db = env.DB;
  await ensureAuthTables(db);

  const status = (url.searchParams.get('status') || 'all').trim();
  const q = (url.searchParams.get('q') || '').trim();
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 100));

  const where = ['deleted_at IS NULL'];
  const args = [];
  if (['pending', 'active', 'banned'].includes(status)) { where.push('status = ?'); args.push(status); }
  if (q) {
    where.push('(email LIKE ? OR author_name LIKE ? OR display_name LIKE ?)');
    const like = '%' + q + '%';
    args.push(like, like, like);
  }

  const sql = `SELECT * FROM ${T.users} WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${limit}`;
  const res = await db.prepare(sql).bind(...args).all();
  const users = (res.results || []).map(userOut);

  // 顺手带上每个人的投稿数，审核时能一眼看出是不是马甲
  const counts = {};
  try {
    const c = await db
      .prepare(
        `SELECT user_id, COUNT(*) AS n FROM item_submissions
          WHERE user_id IS NOT NULL GROUP BY user_id`
      )
      .all();
    for (const row of c.results || []) counts[row.user_id] = row.n;
    const c2 = await db
      .prepare(`SELECT user_id, COUNT(*) AS n FROM submissions WHERE user_id IS NOT NULL GROUP BY user_id`)
      .all();
    for (const row of c2.results || []) counts[row.user_id] = (counts[row.user_id] || 0) + row.n;
  } catch (e) { /* 老库没有 user_id 列就跳过 */ }

  for (const u of users) u.submissions = counts[u.id] || 0;

  return json({ ok: true, count: users.length, data: users });
}

async function handleAdminUserAction(env, id, action, body, actor) {
  const db = env.DB;
  await ensureAuthTables(db);

  const user = await findUserById(db, id);
  if (!user) throw new HttpError(404, '这个用户不存在');

  const self = actor && actor.id === id;
  if (self && (action === 'status' || action === 'delete')) {
    throw new HttpError(400, '不能对自己的账号做这个操作，换个管理账号来处理');
  }
  if (self && action === 'role' && String((body && body.role) || '') !== 'admin') {
    throw new HttpError(400, '不能撤销自己的管理员权限，换个管理账号来处理');
  }

  if (action === 'status') {
    const status = String((body && body.status) || '').trim();
    if (!['active', 'pending', 'banned'].includes(status)) {
      throw new HttpError(400, 'status 只能是 active / pending / banned');
    }
    await db
      .prepare(`UPDATE ${T.users} SET status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`)
      .bind(status, id)
      .run();
    if (status === 'banned') await revokeAllSessions(db, id);
    return json({ ok: true, id, status });
  }

  if (action === 'role') {
    const role = String((body && body.role) || '').trim();
    if (!['user', 'admin'].includes(role)) throw new HttpError(400, 'role 只能是 user / admin');
    await db
      .prepare(`UPDATE ${T.users} SET role = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`)
      .bind(role, id)
      .run();
    return json({ ok: true, id, role });
  }

  if (action === 'verify') {
    await db
      .prepare(
        `UPDATE ${T.users} SET status = 'active',
                email_verified_at = COALESCE(email_verified_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
                locked_until = NULL, failed_attempts = 0,
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE id = ?`
      )
      .bind(id)
      .run();
    return json({ ok: true, id, status: 'active' });
  }

  if (action === 'delete') {
    await db
      .prepare(
        `UPDATE ${T.users} SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), status = 'banned',
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE id = ?`
      )
      .bind(id)
      .run();
    await revokeAllSessions(db, id);
    return json({ ok: true, id, deleted: true });
  }

  throw new HttpError(400, '未知操作：' + action);
}

/* ============================================================
 * 路由分发
 * ============================================================ */

/** 返回 true 表示这个路径归账号系统管 */
export function isAuthPath(path) {
  return path === '/api/auth' || path.startsWith('/api/auth/') || path === '/api/admin/users' ||
    /^\/api\/admin\/users\/\d+\//.test(path);
}

export async function handleAuthRoutes(request, env, url, path, method) {
  if (!env || !env.DB) {
    return json({ ok: false, error: 'Worker 没有绑定 D1，账号系统不可用' }, 500);
  }

  /* ---- 公开接口 ---- */
  if (path === '/api/auth/signup' && method === 'POST') return handleSignup(request, env);
  if (path === '/api/auth/signin' && method === 'POST') return handleSignin(request, env);
  if (path === '/api/auth/signout' && method === 'POST') return handleSignout(request, env);
  if (path === '/api/auth/verify-email' && method === 'POST') return handleVerifyEmail(request, env);
  if (path === '/api/auth/resend-verification' && method === 'POST') return handleResendVerification(request, env);
  if (path === '/api/auth/forgot-password' && method === 'POST') return handleForgotPassword(request, env);
  if (path === '/api/auth/reset-password' && method === 'POST') return handleResetPassword(request, env);
  if (path === '/api/auth/confirm-email-change' && method === 'POST') return handleConfirmEmailChange(request, env);

  /* ---- 需要登录 ---- */
  if (path === '/api/auth/me' && method === 'GET') return handleMe(request, env);
  if (path === '/api/auth/profile' && (method === 'PATCH' || method === 'POST')) return handleUpdateProfile(request, env);
  if (path === '/api/auth/change-password' && method === 'POST') return handleChangePassword(request, env);
  if (path === '/api/auth/change-email' && method === 'POST') return handleRequestEmailChange(request, env);

  /* ---- 账号系统的配置体检（部署后先看这个） ---- */
  if (path === '/api/auth/status' && method === 'GET') {
    await ensureAuthTables(env.DB);
    const s = await getSessionUser(request, env);
    const freeTier = String(env.AUTH_FREE_TIER || '') === '1';
    return json({
      ok: true,
      mailConfigured: mailConfigured(env),
      requireVerify: String(env.AUTH_REQUIRE_VERIFY || '1') !== '0',
      uploadRequireLogin: String(env.UPLOAD_REQUIRE_LOGIN || '1') !== '0',
      // 密码哈希强度：免费版 3 万次 / 付费版 10 万次（登录时用的那一档）
      freeTier,
      pbkdf2Iterations: iterationsFor(env, 'signin'),
      approxCpuMs: cpuEstimateMs(iterationsFor(env, 'signin')),
      signedIn: !!s,
      user: s ? s.user : null,
    });
  }

  /* ---- 发件人验证体检（配 Brevo 时最容易踩的坑） ---- */
  if (path === '/api/auth/mail-check' && method === 'GET') {
    await requireAuthAdmin(request, env);
    const r = await checkSender(env);
    return json({ ok: true, ...r });
  }

  /* ---- 管理员：用户管理 ---- */
  if (path === '/api/admin/users' && method === 'GET') {
    await requireAuthAdmin(request, env);
    return handleAdminUsers(env, url);
  }
  const m = path.match(/^\/api\/admin\/users\/(\d+)\/(status|role|verify|delete)$/);
  if (m && method === 'POST') {
    const s = await requireAuthAdmin(request, env);
    let body = {};
    try { body = await request.json(); } catch (e) { body = {}; }
    return handleAdminUserAction(env, Number(m[1]), m[2], body, s.user);
  }

  return json({ ok: false, error: 'Not Found' }, 404);
}

/**
 * 投稿接口用的「可选登录」：拿到就返回会话，拿不到返回 null。
 * 顺带决定「作者」到底是谁 —— 登录了就以账号里的作者名为准，防止冒名。
 */
export async function resolveAuthor(request, env, clientAuthor) {
  const s = await getSessionUser(request, env);
  const requireLogin = String((env && env.UPLOAD_REQUIRE_LOGIN) || '1') !== '0';

  if (s) {
    return { user: s.user, author: s.user.author_name, userId: s.user.id };
  }
  if (requireLogin) {
    throw new HttpError(401, '请先登录再投稿：投稿会自动带上你的作者名，也方便在「我的账号」里管理');
  }
  return { user: null, author: clientAuthor, userId: null };
}

export { isAdminSession };
