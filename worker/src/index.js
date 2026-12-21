/**
 * HorizonSimLabs 地景数据接口（Cloudflare Worker）
 *
 * 职责只有一件事：把 D1 里 scenery 表的数据以 JSON 返回，供前端（GitHub Pages）读取。
 * 不包含任何 Twikoo 相关逻辑。
 *
 * 路由：
 *   GET /api/landscapes              返回全部地景条目
 *   GET /api/landscapes?id=<id>      返回单条
 *   GET /api/landscapes?country=丹麦 按 country 字段过滤（仅当表里有该字段）
 *   OPTIONS *                        CORS 预检
 *   GET / 或 /api                    健康检查，确认 DB 绑定正常
 *
 * 返回格式（与原来 done.json 的每一行一一对应）：
 *   { "ok": true, "count": 66, "data": [
 *       { "id": 1, "rawProvince": "比隆", "author": "...",
 *         "freeLink": "...", "freeLevel": "...",
 *         "paidLink": "...", "paidLevel": "...", "remark": "..." }, ... ] }
 *
 * 表结构自适应：
 *   - 分列写法（rawProvince/author/freeLink/… 或 raw_province/free_link/…）→ 直接按列名取；
 *   - 整行原文写法（line/text/content）→ 按 `省名;作者;免费链接;免费版本;付费链接;付费版本;备注` 拆开。
 */

import {
  isAuthPath,
  handleAuthRoutes,
  getSessionUser,
  isAdminSession,
  resolveAuthor,
} from './auth.js';

// HttpError 只有一份（放在 lib/http.js），否则跨模块的 instanceof 判断会失效，
// 400/401 会被统一吞成 500。
import { HttpError } from './lib/http.js';
import { T } from './lib/db.js';
import { isSocialPath, handleSocialRoutes } from './social.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Token, X-Auth-Token',
  'Access-Control-Max-Age': '86400',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS },
  });
}

/* ============================================================
 * 通用工具：字符串清洗、分号校验、限流、口令校验
 * ============================================================ */

const LIMITS = {
  name: 60, author: 60, link: 300, level: 40, remark: 500,
};

/** 去掉控制字符、首尾空白，并在超过 max 时返回错误 */
function clean(value, max, label) {
  const s = String(value === null || value === undefined ? '' : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
  if (s.length > max) throw new HttpError(400, `${label}太长了（最多 ${max} 个字符）`);
  return s;
}

/** 字段里不能出现分号：scenery 表的旧格式用分号分隔，写了会污染整行 */
function noSemicolon(label) {
  return (v) => (v.indexOf(';') >= 0 || v.indexOf('；') >= 0)
    ? `${label}里不能包含分号（; 或 ；），请用逗号代替`
    : null;
}

/**
 * 「无」的规范写法是「无|None」（中文|英文），与 done.json 历史数据一致。
 * 这里仍宽容识别「无」「none」「-」等旧写法，但入口会把它们统一规范成「无|None」再入库，
 * 保证数据库里只有一种写法，前端渲染不用再判两套。
 */
const NONE_RE = /^(无|沒有|没有|none|-|—|－|n\/a|na|null|空)(\s*[|｜/]\s*(none|无)|)$/i;

/** 规范化：任何「表示没有」的写法 → '无|None'；其它原样返回 */
function normalizeNone(v) {
  const s = String(v === null || v === undefined ? '' : v).trim();
  return NONE_RE.test(s) ? '无|None' : s;
}

function isNoneValue(v) {
  return !v || NONE_RE.test(String(v).trim());
}

/** 链接字段：必填，允许填「无|None」；真填了链接就必须 http(s) 开头 */
function checkLink(label) {
  return (v) => {
    if (!v) return `${label}是必填项，没有就填「无|None」`;
    if (NONE_RE.test(v)) return null;
    if (!/^https?:\/\/\S+$/i.test(v)) return `${label}必须以 http:// 或 https:// 开头，没有请填「无|None」`;
    return null;
  };
}

/** 等级字段：必填，允许填「无|None」，不能带分号 */
function checkLevel(label) {
  return (v) => {
    if (!v) return `${label}是必填项，没有就填「无|None」`;
    return noSemicolon(label)(v);
  };
}

function checkRequired(label) {
  return (v) => v ? null : `${label}是必填项，没有就填「无|None」`;
}

/** 校验提交内容；返回清洗后的对象，不合法时抛 HttpError */
function validateSubmission(body) {
  const src = body && typeof body === 'object' ? body : {};
  const name = clean(src.name, LIMITS.name, '地景名称');
  const author = clean(src.author, LIMITS.author, '作者');
  const freeLink = clean(src.freeLink, LIMITS.link, '免费版链接');
  const freeLevel = clean(src.freeLevel, LIMITS.level, '免费版等级');
  const paidLink = clean(src.paidLink, LIMITS.link, '付费版链接');
  const paidLevel = clean(src.paidLevel, LIMITS.level, '付费版等级');
  const remark = clean(src.remark, LIMITS.remark, '备注');

  const rules = [
    [name, checkRequired('地景名称'), '地景名称'],
    [name, noSemicolon('地景名称'), '地景名称'],
    [author, checkRequired('作者'), '作者'],
    [author, noSemicolon('作者'), '作者'],
    [freeLink, checkLink('免费版链接'), '免费版链接'],
    [freeLevel, checkLevel('免费版等级'), '免费版等级'],
    [paidLink, checkLink('付费版链接'), '付费版链接'],
    [paidLevel, checkLevel('付费版等级'), '付费版等级'],
    [remark, checkRequired('备注'), '备注'],
    [remark, noSemicolon('备注'), '备注'],
  ];
  for (const [value, rule] of rules) {
    const err = rule(value);
    if (err) throw new HttpError(400, err);
  }
  // 地图上点了必须有东西可下：两个链接不能都是「无」
  if (isNoneValue(freeLink) && isNoneValue(paidLink)) {
    throw new HttpError(400, '免费版链接和付费版链接至少要有一个真实的链接，不能都填「无|None」');
  }

  // 入库前统一规范成「无|None」，与 done.json 历史数据一致
  return {
    name,
    author: normalizeNone(author),
    freeLink: normalizeNone(freeLink),
    freeLevel: normalizeNone(freeLevel),
    paidLink: normalizeNone(paidLink),
    paidLevel: normalizeNone(paidLevel),
    remark: normalizeNone(remark),
  };
}

/**
 * 简单的内存限流：每 IP 每小时 N 次（Worker 实例级，重启即清零，够用）
 *
 * 注意：不同接口要分开计数。以前所有接口共用一个桶，导致
 * 「传几张图 → 投稿就被挡住」，这里改成按 scope 分桶。
 */
const RATE_WINDOW_MS = 3600 * 1000;
const RATE_LIMITS = {
  submit: 5,    // 地景提交：一小时内 5 条
  item: 20,     // 飞机资源投稿：一小时内 20 条
  upload: 120,  // 图片上传：一小时内 120 张（每张图都会调一次）
};
const rateBuckets = new Map(); // key: `${scope}:${ip}` → { start, count }

function checkRate(ip, scope) {
  scope = scope || 'submit';
  const max = RATE_LIMITS[scope] || 5;
  const now = Date.now();

  if (rateBuckets.size > 2000) {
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

/** SHA-256，用来比对 Admin Token，避免明文比较 */
async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sameSecret(a, b) {
  if (!a || !b) return false;
  const [ha, hb] = await Promise.all([sha256(a), sha256(b)]);
  return ha === hb;
}

function readToken(request, url) {
  const auth = request.headers.get('Authorization') || '';
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  const h = request.headers.get('X-Admin-Token');
  if (h) return h.trim();
  return (url.searchParams.get('token') || '').trim();
}

/**
 * 审核接口鉴权：两种方式都认
 *   1. 管理员口令 ADMIN_TOKEN（原来的方式，脚本 / curl 用）
 *   2. 管理员账号登录后的 Authorization: Bearer <token>
 * 任一种通过即可。
 */
async function requireAdmin(request, env, url) {
  const token = readToken(request, url);
  if (token && env.ADMIN_TOKEN && (await sameSecret(token, env.ADMIN_TOKEN))) {
    return { via: 'admin-token' };
  }

  // 口令没配或不对，再看是不是管理员账号登录了
  const session = await getSessionUser(request, env);
  if (session && isAdminSession(session, env)) return { via: 'account', user: session.user };

  if (!env.ADMIN_TOKEN) {
    throw new HttpError(
      503,
      '还没有配置管理员口令：请运行 npx wrangler secret put ADMIN_TOKEN；或者用管理员账号登录'
    );
  }
  throw new HttpError(401, '口令不正确');
}

/** submissions 表（首次提交时自动建） */
let submissionsReady = false;

async function ensureSubmissions(db) {
  if (submissionsReady) return;
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS submissions (
       id         INTEGER PRIMARY KEY AUTOINCREMENT,
       name       TEXT NOT NULL,
       author     TEXT,
       free_link  TEXT,
       free_level TEXT,
       paid_link  TEXT,
       paid_level TEXT,
       remark     TEXT,
       status     TEXT NOT NULL DEFAULT 'pending',
       ip         TEXT,
       user_id    INTEGER,
       review_note TEXT,
       created_at TEXT DEFAULT (datetime('now'))
     )`
  ).run();
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_submissions_status ON submissions(status, id)').run();
  submissionsReady = true;
}

/**
 * 老表补列：submissions / item_submissions 可能是账号系统之前就建好的，
 * 这里按需 ALTER TABLE 加上 user_id（投稿人）/ review_note（审核备注）。
 * 失败就跳过，不阻断老流程。
 */
const COLUMN_CHECKED = new Set();

async function ensureAuthorColumn(db) {
  for (const table of ['submissions', 'item_submissions']) {
    if (COLUMN_CHECKED.has(table)) continue;
    try {
      const info = await db.prepare(`PRAGMA table_info(${table})`).all();
      const cols = (info.results || []).map((r) => String(r.name));
      if (!cols.length) continue;   // 表还没建，等 ensure*Tables 建完下次再补
      if (!cols.includes('user_id')) {
        await db.prepare(`ALTER TABLE ${table} ADD COLUMN user_id INTEGER`).run();
      }
      if (!cols.includes('review_note')) {
        await db.prepare(`ALTER TABLE ${table} ADD COLUMN review_note TEXT`).run();
      }
      COLUMN_CHECKED.add(table);
    } catch (e) {
      console.warn(`ensureAuthorColumn(${table}) failed:`, e && e.message);
    }
  }
}

function submissionOut(row) {
  return {
    id: row.id,
    name: row.name,
    author: row.author || '',
    freeLink: row.free_link || '',
    freeLevel: row.free_level || '',
    paidLink: row.paid_link || '',
    paidLevel: row.paid_level || '',
    remark: row.remark || '',
    status: row.status,
    createdAt: row.created_at,
    userId: row.user_id || null,
    reviewNote: row.review_note || '',
  };
}

/* ============================================================
 * 路由处理
 * ============================================================ */

/** POST /api/submissions —— 用户提交（公开；登录后作者栏自动用账号的作者名） */
async function handleSubmit(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const waitMin = checkRate(ip, 'submit');
  if (waitMin !== null) throw new HttpError(429, `提交太频繁了，请 ${waitMin} 分钟后再试`);

  let body;
  try { body = await request.json(); }
  catch (e) { throw new HttpError(400, '请求体不是合法的 JSON'); }

  // 先解析登录状态：登录了就以账号里的作者名为准（服务端说了算，前端改 JS 也冒不了名）
  const who = await resolveAuthor(request, env, body && body.author);
  const incoming = body && typeof body === 'object' ? { ...body } : {};
  if (who.user) incoming.author = who.author;

  const v = validateSubmission(incoming);
  await ensureSubmissions(env.DB);
  await ensureAuthorColumn(env.DB);

  const res = await env.DB.prepare(
    `INSERT INTO submissions (name, author, free_link, free_level, paid_link, paid_level, remark, status, ip, user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
  ).bind(
    v.name, v.author, v.freeLink, v.freeLevel, v.paidLink, v.paidLevel, v.remark,
    ip, who.userId || null
  ).run();

  return json({ ok: true, id: res.meta && res.meta.last_row_id, message: '提交成功，等待管理员审核' }, 201);
}

/** GET /api/admin/submissions?status=pending —— 审核列表（需口令） */
async function handleAdminList(env, url) {
  await ensureSubmissions(env.DB);
  const status = (url.searchParams.get('status') || 'pending').trim();
  const allowed = ['pending', 'approved', 'rejected', 'all'];
  const st = allowed.indexOf(status) >= 0 ? status : 'pending';
  const sql = st === 'all'
    ? 'SELECT * FROM submissions ORDER BY id DESC LIMIT 500'
    : 'SELECT * FROM submissions WHERE status = ? ORDER BY id DESC LIMIT 500';
  const res = st === 'all' ? await env.DB.prepare(sql).all() : await env.DB.prepare(sql).bind(st).all();
  const data = (res.results || []).map(submissionOut);
  return json({ ok: true, count: data.length, data });
}

/** POST /api/admin/submissions/:id/approve —— 通过并写进 scenery 表 */
async function handleApprove(env, id, note) {
  await ensureSubmissions(env.DB);
  await ensureAuthorColumn(env.DB);
  const row = await env.DB.prepare('SELECT * FROM submissions WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, '这条提交不存在');
  if (row.status !== 'pending') throw new HttpError(409, `这条提交已经处理过了（当前状态：${row.status}）`);

  const insert = await env.DB.prepare(
    `INSERT INTO scenery (rawProvince, author, freeLink, freeLevel, paidLink, paidLevel, remark)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(row.name, row.author || '', row.free_link || '', row.free_level || '', row.paid_link || '', row.paid_level || '', row.remark || '').run();

  await env.DB.prepare(
    "UPDATE submissions SET status = 'approved', review_note = ? WHERE id = ?"
  ).bind(note || '', id).run();

  notifySubmissionAuthor(env, row, 'approve', note);

  return json({ ok: true, id, landscapeId: insert.meta && insert.meta.last_row_id });
}

/** POST /api/admin/submissions/:id/reject —— 拒绝 */
async function handleReject(env, id, note) {
  await ensureSubmissions(env.DB);
  await ensureAuthorColumn(env.DB);
  const row = await env.DB.prepare('SELECT * FROM submissions WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, '这条提交不存在');
  if (row.status !== 'pending') throw new HttpError(409, `这条提交已经处理过了（当前状态：${row.status}）`);
  await env.DB.prepare(
    "UPDATE submissions SET status = 'rejected', review_note = ? WHERE id = ? AND status = 'pending'"
  ).bind(note || '', id).run();

  notifySubmissionAuthor(env, row, 'reject', note);

  return json({ ok: true, id });
}

/**
 * 审核结果通知投稿人（投稿时登录了才发）。
 * 邮件失败不能影响审核结果，所以这里 fire-and-forget，不 await 到主流程里报错。
 */
function notifySubmissionAuthor(env, row, action, note) {
  if (!row || !row.user_id) return;
  const title = row.name || '（未命名）';
  const kind = row.kind || 'landscape';
  // 用 waitUntil 语义：Workers 里直接不 await 也可以，但显式包一层更稳
  const task = (async () => {
    try {
      const user = await env.DB.prepare(`SELECT * FROM ${T.users} WHERE id = ?`).bind(row.user_id).first();
      if (!user || !user.email || user.status === 'banned') return;
      const { sendTemplateMail, publicBase } = await import('./lib/mail.js');
      await sendTemplateMail(env, env.DB, 'submission_reviewed', {
        email: user.email,
        name: user.display_name || user.author_name,
        title,
        kind,
        action,
        reason: note || '',
        base: publicBase(env),
      });
    } catch (e) {
      console.warn('notifySubmissionAuthor failed:', e && e.message);
    }
  })();
  if (typeof globalThis.waitUntil === 'function') globalThis.waitUntil(task);
}

/** POST /api/admin/backup —— 把 scenery 表导出成 SQL，方便随时备份 */
async function handleBackup(env) {
  await ensureSubmissions(env.DB);
  const res = await env.DB.prepare('SELECT * FROM scenery ORDER BY id').all();
  const rows = res.results || [];
  const q = (v) => "'" + String(v === null || v === undefined ? '' : v).replace(/'/g, "''") + "'";
  const lines = ['-- scenery 表备份 ' + new Date().toISOString(), 'DELETE FROM scenery;'];
  for (const r of rows) {
    lines.push('INSERT INTO scenery (id, rawProvince, author, freeLink, freeLevel, paidLink, paidLevel, remark) VALUES (' +
      [r.id, r.rawProvince, r.author, r.freeLink, r.freeLevel, r.paidLink, r.paidLevel, r.remark].map(q).join(', ') + ');');
  }
  return json({ ok: true, count: rows.length, sql: lines.join('\n') });
}

/** GET /admin —— 审核界面（自带登录，静态 HTML） */
function adminPage() {
  return new Response(ADMIN_HTML, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/** 审核时可选填一句备注，拒绝时尤其有用（会写进邮件通知投稿人） */
async function readReviewNote(request) {
  try {
    const body = await request.json();
    return String((body && body.note) || '').slice(0, 300);
  } catch (e) {
    return '';
  }
}

/**
 * GET /api/my/submissions —— 当前登录用户投过的东西（地景 + 飞机资源）
 * 前端「我的账号」页面用，能看审核状态和审核备注。
 */
async function handleMySubmissions(request, env, url) {
  const session = await getSessionUser(request, env);
  if (!session) throw new HttpError(401, '请先登录');

  const db = env.DB;
  await ensureSubmissions(db);
  await ensureItemTables(db);
  await ensureAuthorColumn(db);

  const userId = session.user.id;
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));

  const landscapes = [];
  const items = [];

  try {
    const r = await db
      .prepare('SELECT * FROM submissions WHERE user_id = ? ORDER BY id DESC LIMIT ?')
      .bind(userId, limit)
      .all();
    for (const row of r.results || []) landscapes.push(submissionOut(row));
  } catch (e) {
    console.warn('my submissions (landscape) failed:', e && e.message);
  }

  try {
    const r = await db
      .prepare('SELECT * FROM item_submissions WHERE user_id = ? ORDER BY id DESC LIMIT ?')
      .bind(userId, limit)
      .all();
    for (const row of r.results || []) {
      items.push({
        id: row.id,
        kind: row.kind,
        name: row.name,
        aircraft: row.aircraft || '',
        airline: row.airline || '',
        category: row.category || '',
        author: row.author || '',
        link: row.link || '',
        description: row.description || '',
        image: row.image || '',
        status: row.status,
        createdAt: row.created_at,
        reviewNote: row.review_note || '',
      });
    }
  } catch (e) {
    console.warn('my submissions (item) failed:', e && e.message);
  }

  return json({ ok: true, landscapes, items });
}

const ADMIN_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>地景提交审核</title>
<style>
:root{--bg:#0b1220;--panel:#131d31;--line:rgba(140,170,220,.16);--text:#e8eefb;--dim:#9fb0cc;--brand:#4d8dff;--green:#25b25f;--red:#e5484d;--amber:#d99b1e}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:radial-gradient(900px 500px at 15% -10%,rgba(77,141,255,.18),transparent),radial-gradient(700px 400px at 90% 0%,rgba(168,85,247,.13),transparent),var(--bg);color:var(--text);font:14px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
.wrap{max-width:1080px;margin:0 auto;padding:32px 20px 80px}
h1{font-size:22px;margin:0 0 4px;letter-spacing:.5px}
.sub{color:var(--dim);font-size:13px;margin-bottom:22px}
.muted{color:var(--dim)}
.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:16px 18px;margin-bottom:18px}
.login{max-width:420px;margin:80px auto}
.login h1{font-size:20px}
label{display:block;font-size:12px;color:var(--dim);margin:12px 0 6px;letter-spacing:.4px}
input,select,textarea{width:100%;padding:10px 12px;border-radius:10px;border:1px solid var(--line);background:#0c1526;color:var(--text);font:inherit;outline:none}
input:focus,select:focus,textarea:focus{border-color:var(--brand)}
button{font:inherit;cursor:pointer;border-radius:10px;border:1px solid var(--line);background:#1a2540;color:var(--text);padding:9px 16px;transition:.15s}
button:hover{background:#22304f}
button.primary{background:linear-gradient(120deg,#4d8dff,#7b6cff);border-color:transparent;font-weight:600}
button.ok{background:var(--green);border-color:transparent;color:#06240f;font-weight:600}
button.no{background:transparent;border-color:rgba(229,72,77,.55);color:#ff9a9d}
button:disabled{opacity:.45;cursor:not-allowed}
.bar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:14px}
.tabs{display:flex;gap:6px;background:#0c1526;border:1px solid var(--line);border-radius:10px;padding:4px}
.tabs button{background:transparent;border:none;padding:7px 14px;border-radius:8px;color:var(--dim)}
.tabs button.on{background:#22304f;color:var(--text)}
.spacer{flex:1}
.msg{padding:10px 14px;border-radius:10px;margin-bottom:14px;display:none}
.msg.err{display:block;background:rgba(229,72,77,.12);border:1px solid rgba(229,72,77,.45);color:#ffb3b5}
.msg.ok{display:block;background:rgba(37,178,95,.12);border:1px solid rgba(37,178,95,.45);color:#8ff0b4}
.item{border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin-bottom:12px;background:#101928}
.item-head{display:flex;gap:10px;align-items:baseline;flex-wrap:wrap;margin-bottom:10px}
.name{font-size:16px;font-weight:700;color:#fff}
.tag{font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid var(--line);color:var(--dim)}
.tag.pending{color:var(--amber);border-color:rgba(217,155,30,.45)}
.tag.approved{color:var(--green);border-color:rgba(37,178,95,.45)}
.tag.rejected{color:var(--red);border-color:rgba(229,72,77,.45)}
.grid{display:grid;grid-template-columns:110px 1fr;gap:6px 14px;font-size:13px}
.grid .k{color:var(--dim)}
.grid .v{word-break:break-all}
.grid .v a{color:var(--brand);text-decoration:none}
.grid .v a:hover{text-decoration:underline}
.acts{display:flex;gap:10px;margin-top:14px}
.empty{text-align:center;color:var(--dim);padding:40px 0}
@media(max-width:560px){.grid{grid-template-columns:1fr}.grid .k{margin-top:8px}}
</style>
</head>
<body>
<div class="wrap" id="loginView">
  <div class="card login">
    <h1>地景提交审核</h1>
    <div class="sub muted">输入管理员口令后进入审核队列。</div>
    <div class="msg" id="loginMsg"></div>
    <label for="token">口令</label>
    <input id="token" type="password" autocomplete="current-password" placeholder="ADMIN_TOKEN">
    <div style="margin-top:16px"><button class="primary" id="loginBtn" style="width:100%">进入</button></div>
  </div>
</div>

<div class="wrap" id="mainView" style="display:none">
  <h1 id="pageTitle">地景提交审核</h1>
  <div class="sub" id="pageSub">提交内容只有在点「通过」之后才会写入 scenery 表并出现在地图上。</div>
  <div class="msg" id="msg"></div>
  <div class="bar">
    <div class="tabs" id="kinds">
      <button data-kind="landscape" class="on">地景</button>
      <button data-kind="skin">涂装</button>
      <button data-kind="function">功能</button>
      <button data-kind="sound">音效</button>
      <button data-kind="building">建筑</button>
      <button data-kind="users">用户</button>
    </div>
    <div class="tabs" id="tabs">
      <button data-st="pending" class="on">待审核</button>
      <button data-st="approved">已通过</button>
      <button data-st="rejected">已拒绝</button>
    </div>
    <div class="spacer"></div>
    <button id="refreshBtn">刷新</button>
    <button id="backupBtn">备份 scenery</button>
    <button id="logoutBtn">退出</button>
  </div>
  <div id="list"></div>
</div>

<script>
(function () {
  var BASE = location.origin;
  var KEY = 'hsl-admin-token';
  var token = sessionStorage.getItem(KEY) || '';
  var status = 'pending';
  var kindTab = 'landscape';   // landscape | skin | function | sound

  var $ = function (id) { return document.getElementById(id); };

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function showMsg(text, ok) {
    var el = $('msg');
    el.textContent = text;
    el.className = 'msg ' + (ok ? 'ok' : 'err');
    clearTimeout(showMsg.t);
    showMsg.t = setTimeout(function () { el.className = 'msg'; }, 4000);
  }

  function api(path, method) {
    return apiWithToken(path, method, token);
  }

  /** 用指定口令发一次请求（登录时口令还没写进 token 变量，得单独传） */
  function apiWithToken(path, method, tk) {
    var body = null;
    // 第三个参数偶尔当成 body 传进来（比如审核备注）
    if (method && typeof method === 'object') { body = method; method = body.method || 'POST'; }
    return fetch(BASE + path, {
      method: method || 'GET',
      headers: Object.assign(
        { 'X-Admin-Token': tk },
        body ? { 'Content-Type': 'application/json' } : {}
      ),
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (r) {
      return r.json().catch(function () { return { ok: false, error: 'HTTP ' + r.status }; })
        .then(function (b) { return { status: r.status, body: b }; });
    });
  }

  /** 带 body 的 POST */
  function apiPost(path, body) {
    return fetch(BASE + path, {
      method: 'POST',
      headers: { 'X-Admin-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(function (r) {
      return r.json().catch(function () { return { ok: false, error: 'HTTP ' + r.status }; })
        .then(function (b) { return { status: r.status, body: b }; });
    });
  }

  function login() {
    var t = $('token').value.trim();
    if (!t) return;
    var m = $('loginMsg');
    m.className = 'msg';
    m.textContent = '正在验证…';

    apiWithToken('/api/admin/submissions?status=pending', 'GET', t)
      .then(function (res) {
        if (res.status !== 200 || !res.body || !res.body.ok) {
          m.textContent = (res.body && res.body.error) || ('HTTP ' + res.status);
          m.className = 'msg err';
          return;
        }
        token = t;
        try { sessionStorage.setItem(KEY, t); } catch (e) {}
        $('loginView').style.display = 'none';
        $('mainView').style.display = 'block';
        // 统一走 load()，让它按当前 kindTab 决定渲染哪一类数据
        load();
      })
      .catch(function (e) {
        m.textContent = '请求失败：' + (e && e.message ? e.message : e);
        m.className = 'msg err';
      });
  }

  var cache = [];

  function render(list) {
    cache = list || [];
    var box = $('list');
    if (!cache.length) {
      box.innerHTML = '<div class="empty">这里还没有内容</div>';
      return;
    }
    box.innerHTML = cache.map(function (it) {
      var link = function (u) {
        if (!u) return '<span class="muted">无|None</span>';
        // 「无|None」这类占位符不要在审核页显示成链接
        if (/^(无|none|-|—)(\s*[|｜]\s*(none|无))?$/i.test(u.trim())) return '<span class="muted">' + esc(u) + '</span>';
        return '<a href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">' + esc(u) + '</a>';
      };
      var acts = status === 'pending'
        ? '<div class="acts">' +
            '<button class="ok" data-act="approve" data-id="' + it.id + '">通过</button>' +
            '<button class="no" data-act="reject" data-id="' + it.id + '">拒绝</button>' +
          '</div>'
        : '';
      return '<div class="item">' +
        '<div class="item-head">' +
          '<span class="name">' + esc(it.name) + '</span>' +
          '<span class="tag ' + esc(it.status) + '">' + esc(it.status) + '</span>' +
          '<span class="tag">#' + esc(it.id) + '</span>' +
          '<span class="tag">' + esc(it.createdAt || '') + '</span>' +
        '</div>' +
        '<div class="grid">' +
          '<div class="k">作者</div><div class="v">' + (esc(it.author) || '<span class="muted">未填</span>') + '</div>' +
          '<div class="k">免费版</div><div class="v">' + link(it.freeLink) + ' <span class="muted">等级 ' + (esc(it.freeLevel) || '-') + '</span></div>' +
          '<div class="k">付费版</div><div class="v">' + link(it.paidLink) + ' <span class="muted">等级 ' + (esc(it.paidLevel) || '-') + '</span></div>' +
          '<div class="k">备注</div><div class="v">' + (esc(it.remark) || '<span class="muted">无|None</span>') + '</div>' +
        '</div>' + acts +
      '</div>';
    }).join('');
  }

  /* ---------- 飞机资源（涂装 / 功能 / 音效）卡片 ---------- */
  var KIND_LABEL = { skin: '涂装', function: '功能', sound: '音效', building: '建筑' };

  /**
   * 数据库里存的是上传那一刻拼出来的代理地址，域名有可能不对
   * （早期版本用的是前端页面的 Origin）。这里统一改写成当前 Worker 主机，
   * 只要 url 参数本身合法就能正常显示。
   */
  function fixProxy(u) {
    if (!u) return '';
    // 注意：这里不能用正则字面量 —— 反斜杠在模板字符串里会被吃掉，
    // 变成 // 开头的注释，导致整段脚本语法错误。用 indexOf 最稳。
    var key = '/api/image-proxy?url=';
    var i = String(u).indexOf(key);
    if (i < 0) return u;
    return BASE + key + String(u).slice(i + key.length);
  }

  function itemCard(it) {
    var link = function (u) {
      if (!u) return '<span class="muted">-</span>';
      return '<a href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">' + esc(u) + '</a>';
    };
    var img = function (u) {
      if (!u) return '';
      var fixed = fixProxy(u);
      return '<a href="' + esc(fixed) + '" target="_blank" rel="noopener noreferrer">' +
        '<img src="' + esc(fixed) + '" alt="" loading="lazy" ' +
        'style="width:180px;height:110px;object-fit:cover;border-radius:8px;border:1px solid var(--line);display:block"></a>';
    };
    var acts = status === 'pending'
      ? '<div class="acts">' +
          '<button class="ok" data-act="approve" data-id="' + it.id + '">通过</button>' +
          '<button class="no" data-act="reject" data-id="' + it.id + '">拒绝</button>' +
        '</div>'
      : '';

    var gallery = (it.images || [])
      .map(fixProxy)
      .filter(function (u) { return u && u !== fixProxy(it.image); });

    return '<div class="item">' +
      '<div class="item-head">' +
        '<span class="name">' + esc(it.name) + '</span>' +
        '<span class="tag">' + esc(KIND_LABEL[it.kind] || it.kind) + '</span>' +
        '<span class="tag ' + esc(it.status) + '">' + esc(it.status) + '</span>' +
        '<span class="tag">#' + esc(it.id) + '</span>' +
        '<span class="tag">' + esc(it.createdAt || '') + '</span>' +
      '</div>' +
      (it.image ? '<div style="margin-bottom:12px">' + img(it.image) + '</div>' : '') +
      '<div class="grid">' +
        '<div class="k">' + (it.kind === 'building' ? '国家' : '机型') + '</div><div class="v">' + (esc(it.aircraft) || '<span class="muted">未填</span>') + '</div>' +
        (it.airline ? '<div class="k">航司</div><div class="v">' + esc(it.airline) + '</div>' : '') +
        (it.category ? '<div class="k">分类</div><div class="v">' + esc(it.category) + '</div>' : '') +
        '<div class="k">作者</div><div class="v">' + (esc(it.author) || '<span class="muted">未填</span>') + '</div>' +
        '<div class="k">下载链接</div><div class="v">' + link(it.link) + '</div>' +
        '<div class="k">介绍</div><div class="v">' + (esc(it.description) || '<span class="muted">无</span>') + '</div>' +
        (gallery.length ? '<div class="k">详情图</div><div class="v">' +
          gallery.map(function (u) { return img(u); }).join('') +
        '</div>' : '') +
      '</div>' + acts +
    '</div>';
  }

  function renderItems(data) {
    if (!data.length) {
      $('list').innerHTML = '<div class="empty">这个分类下没有' + (status === 'pending' ? '待审核' : status === 'approved' ? '已通过' : '已拒绝') + '的投稿</div>';
      return;
    }
    $('list').innerHTML = data.map(itemCard).join('');
  }

  function load() {
    if (kindTab === 'users') { loadUsers(); return; }
    var url = kindTab === 'landscape'
      ? '/api/admin/submissions?status=' + status
      : '/api/admin/items?kind=' + kindTab + '&status=' + status;
    api(url).then(function (res) {
      if (res.status === 401) { logout(true); return; }
      if (!res.body.ok) { showMsg(res.body.error || '加载失败', false); return; }
      if (kindTab === 'landscape') render(res.body.data);
      else renderItems(res.body.data);
    }).catch(function (e) { showMsg('请求失败：' + e.message, false); });
  }

  /* ---------- 用户管理 ---------- */
  var USER_STATUS_TEXT = { active: '正常', pending: '待验证', banned: '已封禁' };

  function userCard(u) {
    var st = u.status || 'active';
    var acts = '';
    if (st === 'banned') {
      acts += '<button class="ok" data-uact="active" data-uid="' + u.id + '">解封</button>';
    } else {
      acts += '<button class="no" data-uact="banned" data-uid="' + u.id + '">封禁</button>';
    }
    if (st === 'pending') {
      acts += '<button data-uact="verify" data-uid="' + u.id + '">标记为已验证</button>';
    }
    acts += '<button data-uact="role" data-uid="' + u.id + '" data-role="' +
      (u.role === 'admin' ? 'user' : 'admin') + '">' +
      (u.role === 'admin' ? '取消管理员' : '设为管理员') + '</button>';
    acts += '<button class="no" data-uact="delete" data-uid="' + u.id + '">删除</button>';

    return '<div class="item">' +
      '<div class="item-head">' +
        '<span class="name">' + esc(u.authorName) + '</span>' +
        '<span class="tag ' + (st === 'active' ? 'approved' : st === 'pending' ? 'pending' : 'rejected') + '">' +
          esc(USER_STATUS_TEXT[st] || st) + '</span>' +
        (u.role === 'admin' ? '<span class="tag" style="color:#a78bfa">管理员</span>' : '') +
        '<span class="tag">#' + esc(u.id) + '</span>' +
        '<span class="tag">投稿 ' + esc(u.submissions || 0) + '</span>' +
      '</div>' +
      '<div class="grid">' +
        '<div class="k">登录邮箱</div><div class="v">' + esc(u.email) + '</div>' +
        '<div class="k">昵称</div><div class="v">' + esc(u.displayName) + '</div>' +
        '<div class="k">注册时间</div><div class="v">' + esc(u.createdAt || '') + '</div>' +
        '<div class="k">最近登录</div><div class="v">' + (esc(u.lastLoginAt) || '<span class="muted">从未登录</span>') + '</div>' +
      '</div>' +
      '<div class="acts">' + acts + '</div>' +
    '</div>';
  }

  function loadUsers() {
    api('/api/admin/users').then(function (res) {
      if (res.status === 401) { logout(true); return; }
      if (!res.body.ok) { $('list').innerHTML = '<div class="empty">' + esc(res.body.error || '加载失败') + '</div>'; return; }
      var data = res.body.data || [];
      if (!data.length) { $('list').innerHTML = '<div class="empty">还没有注册用户</div>'; return; }
      $('list').innerHTML = data.map(userCard).join('');
    }).catch(function (e) { showMsg('请求失败：' + e.message, false); });
  }

  function userAct(id, act, role) {
    var body = act === 'status' ? { status: role }
      : act === 'role' ? { role: role }
      : {};
    var path = act === 'delete' ? '/api/admin/users/' + id + '/delete'
      : act === 'verify' ? '/api/admin/users/' + id + '/verify'
      : '/api/admin/users/' + id + '/' + (act === 'delete' ? 'delete' : 'status');

    // 封禁 / 解封都走 status
    if (act === 'banned' || act === 'active') {
      path = '/api/admin/users/' + id + '/status';
      body = { status: act };
    }
    if (act === 'role') path = '/api/admin/users/' + id + '/role';

    if (act === 'delete' && !confirm('确定要删除这个账号？删除后无法登录，投稿记录会保留。')) return;

    apiPost(path, body).then(function (res) {
      if (!res.body.ok) { showMsg(res.body.error || '操作失败', false); return; }
      showMsg('已处理', true);
      loadUsers();
    }).catch(function (e) { showMsg('请求失败：' + e.message, false); });
  }

  function act(id, kind) {
    var btns = document.querySelectorAll('[data-id="' + id + '"]');
    for (var i = 0; i < btns.length; i++) btns[i].disabled = true;
    // 拒绝时问一句原因：会写进给投稿人的邮件里
    var note = '';
    if (kind === 'reject') {
      note = prompt('拒绝原因（可留空，会写进通知邮件里）：') || '';
    }
    var url = kindTab === 'landscape'
      ? '/api/admin/submissions/' + id + '/' + kind
      : '/api/admin/items/' + id + '/' + kind;
    apiPost(url, { note: note }).then(function (res) {
      if (res.body.ok) {
        var msg = kind === 'approve'
          ? (kindTab === 'landscape' ? '已通过，已写入 scenery 表' : '已通过，已写入 item_rows 表')
          : '已拒绝';
        if (res.body.warning) msg += '（注意：' + res.body.warning + '）';
        showMsg(msg, true);
        load();
      } else {
        showMsg(res.body.error || '操作失败', false);
        for (var j = 0; j < btns.length; j++) btns[j].disabled = false;
      }
    }).catch(function (e) { showMsg('请求失败：' + e.message, false); });
  }

  function backup() {
    api('/api/admin/backup', 'POST').then(function (res) {
      if (!res.body.ok) { showMsg(res.body.error || '备份失败', false); return; }
      var blob = new Blob([res.body.sql], { type: 'text/plain;charset=utf-8' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'scenery-backup-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.sql';
      document.body.appendChild(a); a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      showMsg('已导出 ' + res.body.count + ' 条记录', true);
    }).catch(function (e) { showMsg('请求失败：' + e.message, false); });
  }

  function logout(silent) {
    token = '';
    sessionStorage.removeItem(KEY);
    $('mainView').style.display = 'none';
    $('loginView').style.display = 'block';
    if (!silent) showMsg('已退出', true);
  }

  $('loginBtn').addEventListener('click', login);
  $('token').addEventListener('keydown', function (e) { if (e.key === 'Enter') login(); });
  $('refreshBtn').addEventListener('click', load);
  $('backupBtn').addEventListener('click', backup);
  $('logoutBtn').addEventListener('click', function () { logout(false); });
  $('tabs').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-st]');
    if (!b) return;
    status = b.getAttribute('data-st');
    var all = $('tabs').querySelectorAll('button');
    for (var i = 0; i < all.length; i++) all[i].classList.toggle('on', all[i] === b);
    load();
  });
  $('kinds').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-kind]');
    if (!b) return;
    kindTab = b.getAttribute('data-kind');
    var all = $('kinds').querySelectorAll('button');
    for (var i = 0; i < all.length; i++) all[i].classList.toggle('on', all[i] === b);
    // 备份按钮只对 scenery 有意义
    $('backupBtn').style.display = kindTab === 'landscape' ? '' : 'none';
    // 用户管理没有「待审核/已通过/已拒绝」这一层
    $('tabs').style.display = kindTab === 'users' ? 'none' : '';
    var title = $('pageTitle');
    if (title) {
      title.textContent = kindTab === 'users'
        ? '用户管理'
        : kindTab === 'landscape' ? '地景提交审核' : KIND_LABEL[kindTab] + '投稿审核';
    }
    var sub = $('pageSub');
    if (sub) {
      sub.textContent = kindTab === 'users'
        ? '这里能看到所有注册账号，可以封禁、标记已验证、设成管理员。'
        : kindTab === 'landscape'
        ? '提交内容只有在点「通过」之后才会写入 scenery 表并出现在地图上。'
        : '提交内容只有在点「通过」之后才会写入 item_rows 表并出现在' + KIND_LABEL[kindTab] + '列表里。';
    }
    load();
  });
  $('list').addEventListener('click', function (e) {
    var u = e.target.closest('button[data-uact]');
    if (u) {
      userAct(u.getAttribute('data-uid'), u.getAttribute('data-uact'), u.getAttribute('data-role'));
      return;
    }
    var b = e.target.closest('button[data-act]');
    if (!b) return;
    act(b.getAttribute('data-id'), b.getAttribute('data-act'));
  });

  if (token) {
    $('loginView').style.display = 'none';
    $('mainView').style.display = 'block';
    load();
  }
})();
<\/script>
</body>
</html>`;

/* ============================================================
 * 图床上传（ImgBB）+ 图片反代
 * ------------------------------------------------------------
 * 设计要点：
 *   1. 前端传的 MIME / 扩展名不可信，按「文件头魔数」再校验一次。
 *   2. 图片流式转给 ImgBB，不落盘。
 *   3. 绝不把 i.ibb.co 直链返回给前端，只返回
 *        <当前请求 Origin>/api/image-proxy?url=<encodeURIComponent(直链)>
 *      浏览器只访问我们自己的域名，国内不会被阻断。
 *   4. 反代严格白名单 i.ibb.co，避免变成开放代理被滥用。
 *   5. 反代流式透传 upstream.body（不能 await arrayBuffer()）。
 *
 * 环境变量：
 *   IMGBB_KEY   ImgBB API key（必需）
 *   上传与投稿接口公开开放，不要求用户 Token；靠按 IP 分桶的限流 + 图片魔数校验防滥用。
 * 可选绑定：
 *   DB          配了会额外把每次上传记到 image_uploads 表，方便审计
 * ============================================================ */

const IMGBB_ENDPOINT = 'https://api.imgbb.com/1/upload';

// 只允许这两个域名被反代。i.ibb.co 是 ImgBB 的直链域，thumb.ibb.co 是缩略图域。
const PROXY_ALLOWED_HOSTS = new Set(['i.ibb.co', 'thumb.ibb.co']);

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;   // 前端限 5MB，这里放宽到 8MB 容忍边界
const MAX_PROXY_BYTES = 12 * 1024 * 1024;   // 反代单图上限，防带宽被拖垮

const IMG_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
const IMG_REFERER = 'https://imgbb.com/';

const UPLOADABLE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const PROXYABLE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);

/** 读前 16 字节按魔数判断真实图片类型 */
async function sniffMime(file) {
  let head;
  try {
    head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  } catch (e) {
    return null;
  }
  if (head.length < 12) return null;

  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';

  if (
    head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 &&
    head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a
  ) return 'image/png';

  const tag4 = String.fromCharCode(head[0], head[1], head[2], head[3]);
  if (tag4 === 'GIF8') return 'image/gif';

  const tag8 = String.fromCharCode(head[8], head[9], head[10], head[11]);
  if (tag4 === 'RIFF' && tag8 === 'WEBP') return 'image/webp';

  return null;
}

function mimeToExt(mime) {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/webp') return 'webp';
  return 'jpg';
}

/* --- 下面的上传/投稿接口不要求 USER_TOKEN --- */


/**
 * 生成代理地址时要用的主机 —— 必须以 Worker 自己的主机为准。
 *
 * 绝对不能优先用 Origin：页面可能部署在另一个域名（GitHub Pages），
 * 那样拼出来的地址指向一个根本没有 /api/image-proxy 的主机，图片就 404/405。
 * Worker 只要还在同一个自定义域名下，Host 就是正确的。
 */
function requestOrigin(request) {
  const h = request.headers;
  const proto = h.get('X-Forwarded-Proto') || 'https';
  let host = h.get('Host') || '';
  if (!host) {
    // 某些运行环境（比如本地 node 直接构造的 Request）不带 Host 头，退回 URL 里的 host
    try { host = new URL(request.url).host; } catch (e) { host = ''; }
  }
  if (!host) return '';
  return proto + '://' + host;
}

function buildProxyUrl(origin, directUrl) {
  return origin + '/api/image-proxy?url=' + encodeURIComponent(directUrl);
}

/* --- 可选的上传记录（依赖 D1；失败不影响上传） --- */
let uploadTableReady = false;

async function ensureUploadTable(db) {
  if (uploadTableReady) return;
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS image_uploads (
       id         INTEGER PRIMARY KEY AUTOINCREMENT,
       direct_url TEXT NOT NULL,
       proxy_url  TEXT NOT NULL,
       mime       TEXT,
       bytes      INTEGER,
       thumb_url  TEXT,
       ip         TEXT,
       user_agent TEXT,
       created_at TEXT DEFAULT (datetime('now'))
     )`
  ).run();
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_image_uploads_created ON image_uploads(created_at)').run();
  uploadTableReady = true;
}

async function recordUpload(env, row) {
  if (!env || !env.DB) return;
  try {
    await ensureUploadTable(env.DB);
    await env.DB.prepare(
      `INSERT INTO image_uploads (direct_url, proxy_url, mime, bytes, thumb_url, ip, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      row.directUrl, row.proxyUrl, row.mime || '', row.bytes || 0,
      row.thumbUrl || '', row.ip || '', String(row.ua || '').slice(0, 300)
    ).run();
  } catch (e) {
    console.warn('recordUpload failed:', e && e.message);
  }
}

/** POST /api/upload —— 接收 file，转发 ImgBB，返回代理地址（不要求 USER_TOKEN） */
async function handleUpload(request, env) {
  if (request.method !== 'POST') {
    return json({ ok: false, error: 'Method Not Allowed' }, 405);
  }
  if (!env || !env.IMGBB_KEY) {
    return json({ ok: false, error: '上传服务未配置：Worker 缺少环境变量 IMGBB_KEY' }, 503);
  }

  let form;
  try {
    form = await request.formData();
  } catch (e) {
    return json({ ok: false, error: '请求格式错误：请用 multipart/form-data 提交' }, 400);
  }

  // 限流：没有 token 之后这是主要防线
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const waitMin = checkRate(ip, 'upload');
  if (waitMin !== null) {
    return json({ ok: false, error: `上传太频繁了，请 ${waitMin} 分钟后再试` }, 429);
  }

  // 2. 文件
  const file = form.get('file');
  if (!file || typeof file === 'string' || typeof file.stream !== 'function') {
    return json({ ok: false, error: '没有收到文件字段 file' }, 400);
  }
  if (!file.size) return json({ ok: false, error: '文件是空的' }, 400);
  if (file.size > MAX_UPLOAD_BYTES) {
    return json({
      ok: false,
      error: `文件太大（${(file.size / 1024 / 1024).toFixed(2)}MB），最多 ${MAX_UPLOAD_BYTES / 1024 / 1024}MB`,
    }, 413);
  }

  // 3. 魔数
  const realMime = await sniffMime(file);
  if (!realMime) return json({ ok: false, error: '不是有效的图片文件（读不到图片文件头）' }, 400);
  if (!UPLOADABLE_MIME.has(realMime)) {
    return json({ ok: false, error: `不支持的图片类型：${realMime}` }, 415);
  }

  // 4. 转发 ImgBB（字段名必须是 image）
  const upForm = new FormData();
  upForm.append('image', file, 'upload.' + mimeToExt(realMime));

  let upstream;
  try {
    upstream = await fetch(`${IMGBB_ENDPOINT}?key=${encodeURIComponent(env.IMGBB_KEY)}`, {
      method: 'POST',
      body: upForm,
      headers: { 'Accept': 'application/json', 'User-Agent': IMG_UA },
    });
  } catch (e) {
    return json({ ok: false, error: '图床连接失败：' + (e && e.message ? e.message : String(e)) }, 502);
  }

  let payload = null;
  try { payload = await upstream.json(); } catch (e) { payload = null; }

  if (!upstream.ok || !payload || payload.success === false || !payload.data) {
    const detail =
      (payload && payload.error && (payload.error.message || payload.error.code)) ||
      `HTTP ${upstream.status}`;
    return json({ ok: false, error: '图床上传失败：' + detail }, 502);
  }

  const data = payload.data;
  const directUrl = data.url || data.display_url;
  if (!directUrl || !/^https:\/\/i\.ibb\.co\//i.test(directUrl)) {
    return json({ ok: false, error: '图床返回的直链不合法，已拒绝' }, 502);
  }

  // 5. 拼代理地址
  const origin = requestOrigin(request);
  if (!origin) return json({ ok: false, error: '读不到请求的 Origin，无法生成代理地址' }, 500);

  const proxyUrl = buildProxyUrl(origin, directUrl);
  const thumbDirect = (data.thumb && data.thumb.url) || '';
  const thumbProxy = /^https:\/\/i\.ibb\.co\//i.test(thumbDirect)
    ? buildProxyUrl(origin, thumbDirect)
    : proxyUrl;

  await recordUpload(env, {
    directUrl,
    proxyUrl,
    mime: realMime,
    bytes: file.size,
    thumbUrl: thumbProxy,
    ip,
    ua: request.headers.get('User-Agent') || '',
  });

  return json({
    ok: true,
    url: proxyUrl,       // ← 前端存这个
    thumb: thumbProxy,   // ← 列表用，更省流量
    direct: directUrl,   // ← 仅供调试，前端不要直接展示
    size: file.size,
    mime: realMime,
  });
}

/** GET /api/image-proxy?url=<i.ibb.co 直链> —— 白名单反代，流式透传 */
async function handleImageProxy(request, url) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS },
    });
  }

  const target = url.searchParams.get('url');
  if (!target) {
    return new Response('缺少 url 参数', {
      status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS },
    });
  }

  // 白名单：必须 https + i.ibb.co 开头，且不能带认证信息或非常规端口
  let parsed;
  try { parsed = new URL(target); } catch (e) { parsed = null; }
  const errPlain = (msg, status) => new Response(msg, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS },
  });

  if (!parsed) return errPlain('url 参数不是合法网址', 400);
  if (parsed.protocol !== 'https:') return errPlain('只允许 https 链接', 400);
  if (!PROXY_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) {
    return errPlain('不允许代理该域名（白名单只含 i.ibb.co）', 403);
  }
  if (parsed.username || parsed.password || (parsed.port && parsed.port !== '443')) {
    return errPlain('不允许代理带认证信息或非标准端口的链接', 403);
  }

  // 回源
  let upstream;
  try {
    upstream = await fetch(parsed.toString(), {
      method: 'GET',
      headers: {
        'User-Agent': IMG_UA,
        'Referer': IMG_REFERER,
        'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      redirect: 'follow',
    });
  } catch (e) {
    return errPlain('图片回源失败：' + (e && e.message ? e.message : String(e)), 502);
  }

  if (!upstream.ok || !upstream.body) {
    return errPlain(
      `图片回源失败：图床返回 HTTP ${upstream.status}` +
        (upstream.status === 404 ? '（图片已被删除或链接失效）' : ''),
      502
    );
  }

  // 体积保护
  const len = Number(upstream.headers.get('Content-Length') || 0);
  if (len && len > MAX_PROXY_BYTES) {
    return errPlain(
      `图片太大（${(len / 1024 / 1024).toFixed(1)}MB），超过 ${MAX_PROXY_BYTES / 1024 / 1024}MB 限制`,
      502
    );
  }

  // Content-Type：优先回源值（必须是认识的图片类型），否则按魔数兜底
  let contentType = (upstream.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (!PROXYABLE_MIME.has(contentType)) {
    let sniffed = null;
    try {
      const head = new Uint8Array(await upstream.clone().slice(0, 16).arrayBuffer());
      if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) sniffed = 'image/jpeg';
      else if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) sniffed = 'image/png';
      else if (String.fromCharCode(head[0], head[1], head[2], head[3]) === 'GIF8') sniffed = 'image/gif';
      else if (
        String.fromCharCode(head[0], head[1], head[2], head[3]) === 'RIFF' &&
        String.fromCharCode(head[8], head[9], head[10], head[11]) === 'WEBP'
      ) sniffed = 'image/webp';
    } catch (e) { /* 读不到就放弃 */ }
    if (!sniffed) {
      return errPlain('回源内容不是图片（Content-Type: ' + (contentType || '未知') + '）', 502);
    }
    contentType = sniffed;
  }

  // 流式透传（关键：不能 await arrayBuffer()）
  return new Response(upstream.body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
    },
  });
}

/** GET /api/landscapes 等 老逻辑（保持原样） */

/* ============================================================
 * 飞机资源（涂装 / 功能 / 音效）投稿
 * ------------------------------------------------------------
 *   item_submissions  用户投稿（图片存的是代理地址）
 *   item_rows         审核通过后的成品行，供页面读取
 *
 * 环境变量：无（公开接口，按 IP 限流）
 * 可选绑定：ITEM_DB（没配就用 DB）
 * ============================================================ */

const ITEM_KINDS = new Set(['skin', 'function', 'sound', 'building']);
const KIND_LABEL = { skin: '涂装', function: '功能', sound: '音效', building: '建筑' };

const ITEM_LIMITS = {
  name: 80, aircraft: 60, airline: 60, category: 40,
  author: 60, link: 300, description: 800,
};

const MAX_ITEM_IMAGES = 6;

let itemTableReady = false;

async function ensureItemTables(db) {
  if (itemTableReady) return;
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS item_submissions (
       id          INTEGER PRIMARY KEY AUTOINCREMENT,
       kind        TEXT NOT NULL,
       name        TEXT NOT NULL,
       aircraft    TEXT,
       airline     TEXT,
       category    TEXT,
       author      TEXT,
       link        TEXT,
       description TEXT,
       image       TEXT,
       images      TEXT,
       ip          TEXT,
       status      TEXT NOT NULL DEFAULT 'pending',
       user_id     INTEGER,
       review_note TEXT,
       created_at  TEXT DEFAULT (datetime('now'))
     )`
  ).run();
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_item_submissions_status ON item_submissions(kind, status, id)').run();
  itemTableReady = true;
}


/** 投稿表可能在独立库里，用 ITEM_DB 绑定可以单独指向 */
function itemDb(env) {
  return (env && (env.ITEM_DB || env.DB)) || null;
}

function cleanField(value, max, label, required) {
  const s = String(value === null || value === undefined ? '' : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
  if (required && !s) throw new HttpError(400, `${label}是必填项`);
  if (s.length > max) throw new HttpError(400, `${label}太长了（最多 ${max} 个字符）`);
  return s;
}

/** 只接受我们自己的代理地址 / 站内相对路径 / 已知图床直链 */
function checkImageUrl(url, label) {
  const s = String(url || '').trim();
  if (!s) return '';
  if (/^\/api\/image-proxy\?url=https(%3A|:)/i.test(s)) return s;
  if (/^https?:\/\/[^/]+\/api\/image-proxy\?url=/i.test(s)) return s;
  if (/^\.{0,2}\/[^\s:]+$/i.test(s)) return s;                 // ./image/xxx.jpg
  if (/^https:\/\/i\.ibb\.co\/[^\s]+$/i.test(s)) return s;     // 兼容历史直链
  throw new HttpError(400, `${label}的链接不合法`);
}

/** POST /api/upload-item —— 用户投稿（公开，靠限流 + 字段校验防滥用） */
async function handleUploadItem(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'Method Not Allowed' }, 405);

  const db = itemDb(env);
  if (!db) return json({ ok: false, error: '投稿服务未配置：缺少 D1 绑定' }, 503);

  let body;
  try { body = await request.json(); }
  catch (e) { return json({ ok: false, error: '请求体不是合法的 JSON' }, 400); }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

  const waitMin = checkRate(ip, 'item');
  if (waitMin !== null) throw new HttpError(429, `提交太频繁了，请 ${waitMin} 分钟后再试`);

  const kind = String(body.kind || '').trim();
  if (!ITEM_KINDS.has(kind)) {
    return json({ ok: false, error: 'kind 必须是 skin / function / sound / building 之一' }, 400);
  }

  // 登录了就以账号里的作者名为准，前端传什么都不算数
  const who = await resolveAuthor(request, env, body.author);

  const v = {
    kind,
    name: cleanField(body.name, ITEM_LIMITS.name, '名称', true),
    // 建筑分类没有「机型」，用 aircraft 这一列存「国家」，省得再加字段
    aircraft: cleanField(body.aircraft, ITEM_LIMITS.aircraft, kind === 'building' ? '国家' : '机型', true),
    airline: kind === 'skin' ? cleanField(body.airline, ITEM_LIMITS.airline, '航司', false) : '',
    category: kind === 'sound' ? cleanField(body.category, ITEM_LIMITS.category, '分类', false) : '',
    author: who.author,
    link: cleanField(body.link, ITEM_LIMITS.link, '下载链接', true),
    description: cleanField(body.description, ITEM_LIMITS.description, '介绍', false),
  };

  if (!/^https?:\/\/\S+$/i.test(v.link)) {
    throw new HttpError(400, '下载链接必须以 http:// 或 https:// 开头');
  }

  const image = checkImageUrl(body.image, '封面图');
  if (!image) throw new HttpError(400, '请先上传一张封面图');

  const rawImages = Array.isArray(body.images) ? body.images : [];
  if (rawImages.length > MAX_ITEM_IMAGES) {
    throw new HttpError(400, `详情截图最多 ${MAX_ITEM_IMAGES} 张`);
  }
  const images = rawImages.map(function (u, i) {
    return checkImageUrl(u, '第 ' + (i + 1) + ' 张详情截图');
  }).filter(Boolean);

  await ensureItemTables(db);
  await ensureAuthorColumn(db);

  const res = await db.prepare(
    `INSERT INTO item_submissions
       (kind, name, aircraft, airline, category, author, link, description, image, images, ip, status, user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
  ).bind(
    v.kind, v.name, v.aircraft, v.airline, v.category,
    v.author, v.link, v.description, image, JSON.stringify(images), ip,
    who.userId || null
  ).run();

  return json({
    ok: true,
    id: res.meta && res.meta.last_row_id,
    author: v.author,
    message: '提交成功，等待管理员审核',
  }, 201);
}

/** GET /api/admin/items?kind=skin&status=pending —— 投稿审核列表 */
async function handleAdminItems(env, url) {
  const db = itemDb(env);
  if (!db) throw new HttpError(503, '没有绑定 D1');
  await ensureItemTables(db);

  const kind = (url.searchParams.get('kind') || 'all').trim();
  const status = (url.searchParams.get('status') || 'pending').trim();

  const where = [];
  const args = [];
  if (ITEM_KINDS.has(kind)) { where.push('kind = ?'); args.push(kind); }
  if (status !== 'all') { where.push('status = ?'); args.push(status); }

  const sql = 'SELECT * FROM item_submissions' +
    (where.length ? ' WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY id DESC LIMIT 300';

  const res = await db.prepare(sql).bind(...args).all();
  const data = (res.results || []).map(function (r) {
    let imgs = [];
    try { imgs = JSON.parse(r.images || '[]'); } catch (e) { imgs = []; }
    return {
      id: r.id, kind: r.kind, name: r.name,
      aircraft: r.aircraft || '', airline: r.airline || '', category: r.category || '',
      author: r.author || '', link: r.link || '', description: r.description || '',
      image: r.image || '', images: imgs,
      status: r.status, createdAt: r.created_at,
    };
  });
  return json({ ok: true, count: data.length, data });
}

/** 审核通过时转成页面能直接读的一行（字段名对齐各页 JSON） */
function itemRowFor(kind, row) {
  const imgs = (function () {
    try { return JSON.parse(row.images || '[]'); } catch (e) { return []; }
  })();
  if (kind === 'skin') {
    return { name: row.name, aircraft: row.aircraft, airline: row.airline, author: row.author, image: row.image, link: row.link };
  }
  if (kind === 'sound') {
    return { name: row.name, aircraft: row.aircraft, category: row.category, author: row.author, image: row.image, link: row.link };
  }
  if (kind === 'building') {
    // 建筑只按国家 + 作者分类；aircraft 列里存的其实是国家
    return { name: row.name, country: row.aircraft, author: row.author, image: row.image, link: row.link, description: row.description };
  }
  return {
    name: row.name, aircraft: row.aircraft, author: row.author,
    image: row.image, images: imgs.length ? imgs : [row.image],
    link: row.link, description: row.description,
  };
}

/** GET /api/items?kind=skin|function|sound —— 页面读取审核通过的数据（公开） */
async function handlePublicItems(request, env, url) {
  if (request.method !== 'GET') {
    return json({ ok: false, error: 'Method Not Allowed' }, 405);
  }
  const db = itemDb(env);
  if (!db) return json({ ok: false, error: '没有绑定 D1' }, 503);

  const kind = String(url.searchParams.get('kind') || '').trim();
  if (kind && !ITEM_KINDS.has(kind)) {
    return json({ ok: false, error: 'kind 必须是 skin / function / sound 之一', data: [] }, 400);
  }

  await ensureItemTables(db);
  const sql = kind
    ? 'SELECT payload FROM item_rows WHERE kind = ? ORDER BY id DESC'
    : 'SELECT payload FROM item_rows ORDER BY id DESC';
  const r = kind
    ? await db.prepare(sql).bind(kind).all()
    : await db.prepare(sql).all();

  const rows = r.results || [];
  const data = [];
  for (const row of rows) {
    try {
      data.push(JSON.parse(row.payload));
    } catch (e) {
      // 单行坏数据不该拖垮整个列表
    }
  }
  return json({ ok: true, count: data.length, data });
}

/** POST /api/admin/items/:id/approve|reject —— 审核 */
async function handleAdminItemAction(env, id, action, note) {
  const db = itemDb(env);
  if (!db) throw new HttpError(503, '没有绑定 D1');
  await ensureItemTables(db);
  await ensureAuthorColumn(db);

  const row = await db.prepare('SELECT * FROM item_submissions WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, '这条投稿不存在');
  if (row.status !== 'pending') throw new HttpError(409, `这条投稿已经处理过了（当前状态：${row.status}）`);

  if (action === 'reject') {
    await db.prepare(
      "UPDATE item_submissions SET status = 'rejected', review_note = ? WHERE id = ? AND status = 'pending'"
    ).bind(note || '', id).run();
    notifySubmissionAuthor(env, row, 'reject', note);
    return json({ ok: true, id, status: 'rejected' });
  }

  // 通过：先落进 item_rows（页面数据源），再改状态
  let wrote = false;
  let warn = '';
  try {
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS item_rows (
         id         INTEGER PRIMARY KEY AUTOINCREMENT,
         kind       TEXT NOT NULL,
         payload    TEXT NOT NULL,
         created_at TEXT DEFAULT (datetime('now'))
       )`
    ).run();
    await db.prepare('INSERT INTO item_rows (kind, payload) VALUES (?, ?)')
      .bind(row.kind, JSON.stringify(itemRowFor(row.kind, row))).run();
    wrote = true;
  } catch (e) {
    warn = '已标记通过，但写入 item_rows 失败：' + (e && e.message ? e.message : String(e));
  }

  await db.prepare(
    "UPDATE item_submissions SET status = 'approved', review_note = ? WHERE id = ?"
  ).bind(note || '', id).run();

  notifySubmissionAuthor(env, row, 'approve', note);

  return json({ ok: true, id, status: 'approved', wroteItemRow: wrote, warning: warn });
}

/** 表结构探测结果缓存，避免每次请求都 PRAGMA */
let schemaCache = null;

async function getSchema(db) {
  const now = Date.now();
  if (schemaCache && now - schemaCache.at < 60000) return schemaCache;
  const info = await db.prepare('PRAGMA table_info(scenery)').all();
  const rows = info.results || [];
  if (!rows.length) throw new Error('scenery 表不存在或没有字段');
  // 注意：早期版本这里取了 r.name（列名），导致 cols 被当成「名字集合」而实际是「一列叫 name」，
  // 所有字段都被错位解析成整行原文。这里改成取列名本身，并顺带兼容那种把列名存进 name 列的结构。
  const list = rows.map(r => String(r.name));
  if (list.length === 1 && list[0] === 'name') {
    const probe = await db.prepare('SELECT * FROM scenery ORDER BY id LIMIT 1').all();
    const first = (probe.results || [])[0];
    if (first && typeof first.name === 'string' && first.name.indexOf(';') >= 0) {
      schemaCache = { at: now, columns: ['name'], set: new Set(['name']) };
      return schemaCache;
    }
  }
  schemaCache = { at: now, columns: list, set: new Set(list) };
  return schemaCache;
}

/** 把一行 D1 记录整理成前端需要的形状 */
function normalizeRow(row, cols) {
  const pick = (...names) => {
    for (const n of names) {
      if (cols.has(n) && row[n] !== null && row[n] !== undefined && String(row[n]) !== '') return String(row[n]);
    }
    return '';
  };

  // 1) 已经是分列的写法
  if (cols.has('rawProvince') || cols.has('raw_province') || cols.has('name')) {
    return {
      id: row.id ?? null,
      rawProvince: pick('rawProvince', 'raw_province', 'name', 'province', 'city'),
      author: pick('author'),
      freeLink: pick('freeLink', 'free_link'),
      freeLevel: pick('freeLevel', 'free_level'),
      paidLink: pick('paidLink', 'paid_link'),
      paidLevel: pick('paidLevel', 'paid_level'),
      remark: pick('remark', 'note', 'description'),
    };
  }

  // 2) 整行原文的写法：'省名;作者;免费链接;免费版本;付费链接;付费版本;备注'
  const line = pick('line', 'text', 'content', 'data', 'value');
  const parts = line.replace(/；/g, ';').split(';');
  return {
    id: row.id ?? null,
    rawProvince: (parts[0] || '').trim(),
    author: parts[1] || '',
    freeLink: parts[2] || '',
    freeLevel: parts[3] || '',
    paidLink: parts[4] || '',
    paidLevel: parts[5] || '',
    remark: parts.length > 6 ? parts.slice(6).join(';') : (parts[6] || ''),
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    // 图片相关：这两个路由不依赖 D1，放在最前面，别被下面的 DB 校验挡住
    if (path === '/api/upload') {
      try {
        return await handleUpload(request, env);
      } catch (e) {
        return json({ ok: false, error: (e && e.message) || String(e) }, 500);
      }
    }
    if (path === '/api/image-proxy') {
      try {
        return await handleImageProxy(request, url);
      } catch (e) {
        return new Response('图片代理内部错误：' + ((e && e.message) || String(e)), {
          status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS },
        });
      }
    }

    // 审核界面与提交接口走统一的错误包装（把 HttpError 变成 JSON）
    try {
      if (path === '/admin' || path === '/admin/') {
        return adminPage();
      }

      // 账号系统：注册 / 登录 / 邮箱验证 / 找回密码 / 个人资料（自带 D1 检查，放在最前面）
      if (isAuthPath(path)) {
        return await handleAuthRoutes(request, env, url, path, method);
      }

      // 社区：创作者 / 个人主页 / 关注 / 论坛 / 通知
      if (isSocialPath(path)) {
        return await handleSocialRoutes(request, env, url, path, method);
      }

      if (!env || !env.DB) {
        return json({ ok: false, error: 'Worker 没有绑定 D1：请确认 wrangler.toml 里 [[d1_databases]] binding = "DB"' }, 500);
      }

      if (path === '/api/submissions') {
        if (method !== 'POST') return json({ ok: false, error: 'Method Not Allowed' }, 405);
        return await handleSubmit(request, env);
      }

      if (path === '/api/upload-item') {
        return await handleUploadItem(request, env);
      }

      // 「我的投稿」：登录后看自己投过什么、审核到哪一步了
      if (path === '/api/my/submissions' && method === 'GET') {
        return await handleMySubmissions(request, env, url);
      }

      if (path.startsWith('/api/admin/')) {
        if (method !== 'GET' && method !== 'POST') return json({ ok: false, error: 'Method Not Allowed' }, 405);
        const admin = await requireAdmin(request, env, url);

        if (path === '/api/admin/submissions' && method === 'GET') {
          return await handleAdminList(env, url);
        }
        const m = path.match(/^\/api\/admin\/submissions\/(\d+)\/(approve|reject)$/);
        if (m && method === 'POST') {
          const id = Number(m[1]);
          const note = await readReviewNote(request);
          return m[2] === 'approve'
            ? await handleApprove(env, id, note)
            : await handleReject(env, id, note);
        }

        // 飞机资源投稿审核
        if (path === '/api/admin/items' && method === 'GET') {
          return await handleAdminItems(env, url);
        }
        const mi = path.match(/^\/api\/admin\/items\/(\d+)\/(approve|reject)$/);
        if (mi && method === 'POST') {
          const note = await readReviewNote(request);
          return await handleAdminItemAction(env, Number(mi[1]), mi[2], note);
        }

        if (path === '/api/admin/backup') {
          return await handleBackup(env);
        }
        return json({ ok: false, error: 'Not Found' }, 404);
      }
    } catch (e) {
      if (e instanceof HttpError) return json({ ok: false, error: e.message }, e.status);
      return json({ ok: false, error: (e && e.message) || String(e) }, 500);
    }

    if (!env || !env.DB) {
      return json({ ok: false, error: 'Worker 没有绑定 D1：请确认 wrangler.toml 里 [[d1_databases]] binding = "DB"' }, 500);
    }

    // 健康检查：顺便列出库里现有的表，方便对表名
    if (path === '/' || path === '/api') {
      let tables = [];
      try {
        const r = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
        tables = (r.results || []).map(x => x.name);
      } catch (e) {
        return json({ ok: false, error: 'D1 绑定不可用：' + e.message, tables: [] }, 500);
      }
      return json({
        ok: true,
        service: 'horizonsimlabs-api',
        routes: [
          'GET  /api/landscapes',
          'GET  /api/items?kind=skin|function|sound',
          'POST /api/submissions',
          'POST /api/upload',
          'GET  /api/image-proxy?url=',
          'POST /api/upload-item',
          'GET  /api/auth/status',
          'POST /api/auth/signup',
          'POST /api/auth/signin',
          'POST /api/auth/signout',
          'GET  /api/auth/me',
          'PATCH /api/auth/profile',
          'POST /api/auth/change-password',
          'POST /api/auth/change-email',
          'POST /api/auth/confirm-email-change',
          'POST /api/auth/verify-email',
          'POST /api/auth/resend-verification',
          'POST /api/auth/forgot-password',
          'POST /api/auth/reset-password',
          'GET  /api/my/submissions',
          'GET  /api/admin/users',
          'POST /api/admin/users/:id/status|role|verify|delete',
          'GET  /api/admin/items?kind=skin|function|sound&status=pending|approved|rejected|all',
          'POST /api/admin/items/:id/approve',
          'POST /api/admin/items/:id/reject',
          'GET  /api/admin/submissions?status=pending|approved|rejected|all',
          'POST /api/admin/submissions/:id/approve',
          'POST /api/admin/submissions/:id/reject',
          'POST /api/admin/backup',
        ],
        mail: !!env.BREVO_API_KEY,
        tables,
      });
    }

    if (path === '/api/items') {
      return handlePublicItems(request, env, url);
    }

    if (path !== '/api/landscapes') {
      return json({ ok: false, error: 'Not Found' }, 404);
    }

    if (method !== 'GET') {
      return json({ ok: false, error: 'Method Not Allowed' }, 405);
    }

    try {
      const schema = await getSchema(env.DB);
      const cols = schema.set;

      const id = url.searchParams.get('id');
      let sql, args = [];
      if (id !== null) {
        sql = 'SELECT * FROM scenery WHERE id = ?';
        args = [id];
      } else {
        const country = url.searchParams.get('country');
        if (country && cols.has('country')) {
          sql = 'SELECT * FROM scenery WHERE country = ? ORDER BY id';
          args = [country];
        } else {
          sql = 'SELECT * FROM scenery ORDER BY id';
        }
      }

      const res = await env.DB.prepare(sql).bind(...args).all();
      const data = (res.results || []).map(r => normalizeRow(r, cols));
      return json({ ok: true, count: data.length, data });
    } catch (e) {
      return json({ ok: false, error: e && e.message ? e.message : String(e) }, 500);
    }
  },
};
