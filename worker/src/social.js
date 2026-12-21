/**
 * 社区功能：公开用户主页、创作者列表、关注、论坛、站内通知
 * ------------------------------------------------------------
 * 路由分组：
 *   GET    /api/users                        创作者列表（有投稿的人）
 *   GET    /api/users/:id                    某人的公开主页
 *   POST   /api/users/:id/follow             关注
 *   POST   /api/users/:id/unfollow           取消关注
 *
 *   GET    /api/forum/threads                帖子列表（支持 ?q= 搜索、?page=）
 *   POST   /api/forum/threads                发帖
 *   GET    /api/forum/threads/:id            帖子详情 + 回复
 *   DELETE /api/forum/threads/:id            删自己的帖子
 *   POST   /api/forum/threads/:id/replies    回复
 *   DELETE /api/forum/posts/:id              删自己的回复
 *   POST   /api/forum/threads/:id/watch      关注帖子（有回复就通知）
 *   POST   /api/forum/threads/:id/unwatch    取消关注
 *
 *   GET    /api/notifications                我的通知
 *   GET    /api/notifications/count          未读数（前端轮询红点）
 *   POST   /api/notifications/read           标记已读
 */

import { HttpError, json, readJson, cleanStr, getIp } from './lib/http.js';
import { ensureAuthTables, T, userOut } from './lib/db.js';
import {
  S,
  ensureSocialTables,
  follow,
  unfollow,
  isFollowing,
  countFollowers,
  countFollowing,
  pushNotify,
  watchThread,
  unwatchThread,
  isWatching,
  setWatchSeen,
} from './lib/social.js';
import { requireUser, getSessionUser } from './auth.js';

/* ============================================================
 * 工具
 * ============================================================ */

const MAX_TITLE = 100;
const MAX_BODY = 5000;
const MAX_IMAGES = 6;
const PAGE_SIZE = 20;

/** 只接受本站反代 / i.ibb.co 直链 / 站内相对路径，和头像同一套规则 */
export function checkImageUrl(raw, label) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const proxyPath = '/api/image-proxy?url=';
  const at = s.indexOf(proxyPath);
  if (at >= 0) {
    let direct = '';
    try { direct = decodeURIComponent(s.slice(at + proxyPath.length)); } catch (e) { direct = ''; }
    if (!/^https:\/\/i\.ibb\.co\//i.test(direct)) {
      throw new HttpError(400, `${label}不合法（只支持本站上传的图片）`);
    }
    return '/api/image-proxy?url=' + encodeURIComponent(direct);
  }
  if (/^\.{0,2}\/[^\s:]+$/i.test(s)) return s;
  if (/^https:\/\/i\.ibb\.co\/[^\s]+$/i.test(s)) {
    return '/api/image-proxy?url=' + encodeURIComponent(s);
  }
  throw new HttpError(400, `${label}不合法：请用上传按钮，不要贴外部链接`);
}

function parseImages(body, label) {
  const raw = Array.isArray(body.images) ? body.images : [];
  if (raw.length > MAX_IMAGES) throw new HttpError(400, `最多 ${MAX_IMAGES} 张图片`);
  return raw.map((u, i) => checkImageUrl(u, `${label}第 ${i + 1} 张`)).filter(Boolean);
}

function imagesOut(raw) {
  if (!raw) return [];
  try {
    const a = JSON.parse(raw);
    return Array.isArray(a) ? a : [];
  } catch (e) {
    return [];
  }
}

/** 公开用户信息：绝不带 email / 密码 / 登录记录 */
function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    displayName: row.display_name,
    authorName: row.author_name,
    avatarUrl: row.avatar_url || '',
    bio: row.bio || '',
    role: row.role || 'user',
    createdAt: row.created_at,
  };
}

/* ============================================================
 * 创作者列表 / 个人主页
 * ============================================================ */

/**
 * GET /api/users —— 有投稿的人（「创作者」）
 * 投稿数 = 地景 submissions + 资源 item_submissions（都按 user_id 归属）
 */
async function handleListCreators(request, env, url) {
  const db = env.DB;
  await ensureAuthTables(db);
  await ensureSocialTables(db);

  const q = (url.searchParams.get('q') || '').trim().toLowerCase();
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 60));

  // 一次查出两个投稿表的计数，避免 N+1
  let rows;
  try {
    const res = await db
      .prepare(
        `SELECT u.id, u.display_name, u.author_name, u.avatar_url, u.bio, u.role, u.created_at,
                COALESCE(l.n, 0) AS landscapes,
                COALESCE(i.n, 0) AS items
           FROM ${T.users} u
           LEFT JOIN (SELECT user_id, COUNT(*) AS n FROM submissions
                       WHERE user_id IS NOT NULL GROUP BY user_id) l ON l.user_id = u.id
           LEFT JOIN (SELECT user_id, COUNT(*) AS n FROM item_submissions
                       WHERE user_id IS NOT NULL GROUP BY user_id) i ON i.user_id = u.id
          WHERE u.deleted_at IS NULL
            AND u.status <> 'banned'
            AND (COALESCE(l.n, 0) + COALESCE(i.n, 0)) > 0
          ORDER BY (COALESCE(l.n, 0) + COALESCE(i.n, 0)) DESC, u.id
          LIMIT ${limit}`
      )
      .all();
    rows = res.results || [];
  } catch (e) {
    // 老库可能还没 user_id 列
    rows = [];
  }

  let list = rows.map((r) => ({
    ...publicUser(r),
    landscapes: r.landscapes || 0,
    items: r.items || 0,
    works: (r.landscapes || 0) + (r.items || 0),
  }));

  if (q) {
    list = list.filter(
      (u) =>
        String(u.displayName).toLowerCase().includes(q) ||
        String(u.authorName).toLowerCase().includes(q) ||
        String(u.bio).toLowerCase().includes(q)
    );
  }

  // 顺带带上关注数（一次查完，别在循环里查）
  try {
    const f = await db.prepare(`SELECT target_id, COUNT(*) AS n FROM ${S.follows} GROUP BY target_id`).all();
    const map = {};
    for (const r of f.results || []) map[r.target_id] = r.n;
    for (const u of list) u.followers = map[u.id] || 0;
  } catch (e) { /* 忽略 */ }

  return json({ ok: true, count: list.length, data: list });
}

/** GET /api/users/:id —— 公开主页：资料 + 关注状态 + 投稿 */
async function handleUserProfile(request, env, id) {
  const db = env.DB;
  await ensureAuthTables(db);
  await ensureSocialTables(db);

  const row = await db
    .prepare(`SELECT * FROM ${T.users} WHERE id = ? AND deleted_at IS NULL`)
    .bind(id)
    .first();
  if (!row) throw new HttpError(404, '这个用户不存在');
  if (row.status === 'banned') throw new HttpError(403, '这个用户的账号已被封禁');

  const session = await getSessionUser(request, env);
  const viewerId = session ? session.user.id : 0;

  const [followers, following, followed] = await Promise.all([
    countFollowers(db, id),
    countFollowing(db, id),
    viewerId ? isFollowing(db, viewerId, id) : Promise.resolve(false),
  ]);

  // 他投过的东西（只给审核通过的公开内容，pending / rejected 不对外）
  const landscapes = [];
  const items = [];
  try {
    const l = await db
      .prepare(
        `SELECT id, name, author, free_link, free_level, paid_link, paid_level, remark, created_at
           FROM submissions WHERE user_id = ? AND status = 'approved'
          ORDER BY id DESC LIMIT 50`
      )
      .bind(id)
      .all();
    for (const r of l.results || []) {
      landscapes.push({
        id: r.id,
        name: r.name,
        author: r.author || '',
        freeLink: r.free_link || '',
        freeLevel: r.free_level || '',
        paidLink: r.paid_link || '',
        paidLevel: r.paid_level || '',
        remark: r.remark || '',
        createdAt: r.created_at,
      });
    }
  } catch (e) { /* 忽略 */ }

  try {
    const i = await db
      .prepare(
        `SELECT * FROM item_submissions WHERE user_id = ? AND status = 'approved'
          ORDER BY id DESC LIMIT 50`
      )
      .bind(id)
      .all();
    for (const r of i.results || []) {
      items.push({
        id: r.id,
        kind: r.kind,
        name: r.name,
        aircraft: r.aircraft || '',
        airline: r.airline || '',
        category: r.category || '',
        image: r.image || '',
        images: imagesOut(r.images),
        description: r.description || '',
        link: r.link || '',
        createdAt: r.created_at,
      });
    }
  } catch (e) { /* 忽略 */ }

  // 他发过的帖子
  let threads = [];
  try {
    const t = await db
      .prepare(
        `SELECT id, title, reply_count, last_reply_at, created_at
           FROM ${S.threads} WHERE user_id = ? AND deleted_at IS NULL
          ORDER BY id DESC LIMIT 20`
      )
      .bind(id)
      .all();
    threads = (t.results || []).map((r) => ({
      id: r.id,
      title: r.title,
      replyCount: r.reply_count || 0,
      lastReplyAt: r.last_reply_at || '',
      createdAt: r.created_at,
    }));
  } catch (e) { /* 忽略 */ }

  return json({
    ok: true,
    user: publicUser(row),
    followers,
    following,
    isFollowing: followed,
    isSelf: viewerId === id,
    landscapes,
    items,
    threads,
  });
}

async function handleFollowToggle(request, env, targetId, action) {
  const session = await requireUser(request, env);
  const db = env.DB;
  await ensureSocialTables(db);

  if (targetId === session.user.id) throw new HttpError(400, '不能关注自己');

  const target = await db
    .prepare(`SELECT id, status FROM ${T.users} WHERE id = ? AND deleted_at IS NULL`)
    .bind(targetId)
    .first();
  if (!target) throw new HttpError(404, '这个用户不存在');
  if (target.status === 'banned') throw new HttpError(403, '这个用户已被封禁');

  if (action === 'follow') {
    await follow(db, session.user.id, targetId);
    await pushNotify(db, {
      userId: targetId,
      type: 'follow',
      actorId: session.user.id,
      title: `${session.user.author_name || session.user.display_name} 关注了你`,
      body: '',
      link: `/user.html?id=${session.user.id}`,
    });
  } else {
    await unfollow(db, session.user.id, targetId);
  }

  const [followers, following] = await Promise.all([
    countFollowers(db, targetId),
    countFollowing(db, session.user.id),
  ]);
  return json({ ok: true, isFollowing: action === 'follow', followers, following });
}

/* ============================================================
 * 论坛
 * ============================================================ */

/**
 * 分类：只保留「普通帖」和「求助」两种。
 * 之前有 5 个分类（综合/求助/展示/交易/其它），实际用不上反而让人选择困难，砍掉。
 * 老数据里的 show/trade/other 仍能正常显示（读的时候不校验），
 * 只是新建帖子只接受这两个。
 */
const CATEGORIES = new Set(['general', 'help']);
const CATEGORY_LABEL = { general: '普通帖', help: '求助' };

function threadOut(row, user) {
  return {
    id: row.id,
    title: row.title,
    body: row.body || '',
    images: imagesOut(row.images),
    category: row.category || 'general',
    // 老数据里可能有 show / trade / other，给个兜底标签，别显示成空白
    categoryLabel: CATEGORY_LABEL[row.category] || '普通帖',
    pinned: !!row.pinned,
    locked: !!row.locked,
    views: row.views || 0,
    replyCount: row.reply_count || 0,
    lastReplyAt: row.last_reply_at || row.created_at,
    createdAt: row.created_at,
    author: user
      ? { id: user.id, displayName: user.display_name, authorName: user.author_name, avatarUrl: user.avatar_url || '' }
      : null,
  };
}

/**
 * GET /api/forum/threads —— 列表 / 搜索
 * ?q= 关键词（标题 + 正文）  ?category=  ?page=  ?user_id=
 */
async function handleThreadList(request, env, url) {
  const db = env.DB;
  await ensureSocialTables(db);

  const q = (url.searchParams.get('q') || '').trim();
  const cat = (url.searchParams.get('category') || '').trim();
  const userId = Number(url.searchParams.get('user_id') || 0);
  const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
  const size = Math.min(50, Math.max(1, Number(url.searchParams.get('size')) || PAGE_SIZE));

  const where = ['t.deleted_at IS NULL'];
  const args = [];
  if (q) {
    where.push('(t.title LIKE ? OR t.body LIKE ?)');
    const like = '%' + q + '%';
    args.push(like, like);
  }
  if (CATEGORIES.has(cat)) {
    where.push('t.category = ?');
    args.push(cat);
  }
  if (userId) {
    where.push('t.user_id = ?');
    args.push(userId);
  }

  const sql =
    `SELECT t.*, u.display_name, u.author_name, u.avatar_url
       FROM ${S.threads} t
       JOIN ${T.users} u ON u.id = t.user_id
      WHERE ${where.join(' AND ')}
      ORDER BY t.pinned DESC, COALESCE(t.last_reply_at, t.created_at) DESC, t.id DESC
      LIMIT ${size} OFFSET ${(page - 1) * size}`;

  const res = await db.prepare(sql).bind(...args).all();
  const rows = res.results || [];

  const data = rows.map((r) => ({
    ...threadOut(r, r),
    author: {
      id: r.user_id,
      displayName: r.display_name,
      authorName: r.author_name,
      avatarUrl: r.avatar_url || '',
    },
  }));

  let total = 0;
  try {
    const c = await db
      .prepare(`SELECT COUNT(*) AS n FROM ${S.threads} t WHERE ${where.join(' AND ')}`)
      .bind(...args)
      .first();
    total = (c && c.n) || 0;
  } catch (e) { /* 忽略 */ }

  return json({ ok: true, count: data.length, total, page, size, categories: CATEGORY_LABEL, data });
}

/** POST /api/forum/threads —— 发帖 */
async function handleCreateThread(request, env) {
  const session = await requireUser(request, env);
  const db = env.DB;
  await ensureSocialTables(db);

  const body = await readJson(request);
  const title = cleanStr(body.title, MAX_TITLE, '标题');
  if (!title) throw new HttpError(400, '标题不能为空');
  const text = cleanStr(body.body, MAX_BODY, '正文');
  const images = parseImages(body, '图片');
  if (!text && !images.length) throw new HttpError(400, '正文和图片至少要有一样');

  const category = CATEGORIES.has(String(body.category)) ? String(body.category) : 'general';

  const res = await db
    .prepare(
      `INSERT INTO ${S.threads} (user_id, title, body, images, category, last_reply_at)
       VALUES (?, ?, ?, ?, ?, ${"strftime('%Y-%m-%dT%H:%M:%fZ','now')"})`
    )
    .bind(session.user.id, title, text, JSON.stringify(images), category)
    .run();

  const id = res.meta && res.meta.last_row_id;
  return json({ ok: true, id, message: '发布成功' }, 201);
}

/** GET /api/forum/threads/:id —— 详情 + 回复 */
async function handleThreadDetail(request, env, id) {
  const db = env.DB;
  await ensureSocialTables(db);

  const row = await db
    .prepare(
      `SELECT t.*, u.display_name, u.author_name, u.avatar_url
         FROM ${S.threads} t JOIN ${T.users} u ON u.id = t.user_id
        WHERE t.id = ? AND t.deleted_at IS NULL`
    )
    .bind(id)
    .first();
  if (!row) throw new HttpError(404, '帖子不存在或已删除');

  // 浏览数 +1（失败不影响主流程）
  db.prepare(`UPDATE ${S.threads} SET views = views + 1 WHERE id = ?`).bind(id).run().catch(() => {});

  const session = await getSessionUser(request, env);
  const viewerId = session ? session.user.id : 0;

  const replies = await db
    .prepare(
      `SELECT p.*, u.display_name, u.author_name, u.avatar_url
         FROM ${S.posts} p JOIN ${T.users} u ON u.id = p.user_id
        WHERE p.thread_id = ? AND p.deleted_at IS NULL
        ORDER BY p.id ASC LIMIT 500`
    )
    .bind(id)
    .all();

  const watch = viewerId ? await isWatching(db, viewerId, id) : { watching: false, lastSeenId: 0 };
  // 进来看了就算已读，避免自己每次刷新都算新回复
  if (watch.watching && replies.results && replies.results.length) {
    const lastId = replies.results[replies.results.length - 1].id;
    if (lastId > watch.lastSeenId) await setWatchSeen(db, viewerId, id, lastId);
  }

  return json({
    ok: true,
    thread: {
      ...threadOut(row, row),
      author: {
        id: row.user_id,
        displayName: row.display_name,
        authorName: row.author_name,
        avatarUrl: row.avatar_url || '',
      },
      isOwner: viewerId === row.user_id,
    },
    replies: (replies.results || []).map((r) => ({
      id: r.id,
      body: r.body || '',
      images: imagesOut(r.images),
      replyTo: r.reply_to || null,
      createdAt: r.created_at,
      isOwner: viewerId === r.user_id,
      author: {
        id: r.user_id,
        displayName: r.display_name,
        authorName: r.author_name,
        avatarUrl: r.avatar_url || '',
      },
    })),
    watching: watch.watching,
    signedIn: !!session,
  });
}

/** POST /api/forum/threads/:id/replies —— 回复 */
async function handleCreateReply(request, env, threadId) {
  const session = await requireUser(request, env);
  const db = env.DB;
  await ensureSocialTables(db);

  const thread = await db
    .prepare(`SELECT * FROM ${S.threads} WHERE id = ? AND deleted_at IS NULL`)
    .bind(threadId)
    .first();
  if (!thread) throw new HttpError(404, '帖子不存在');
  if (thread.locked) throw new HttpError(403, '这个帖子已关闭回复');

  const body = await readJson(request);
  const text = cleanStr(body.body, MAX_BODY, '回复内容');
  const images = parseImages(body, '图片');
  if (!text && !images.length) throw new HttpError(400, '回复不能为空');

  const res = await db
    .prepare(`INSERT INTO ${S.posts} (thread_id, user_id, body, images, reply_to) VALUES (?, ?, ?, ?, ?)`)
    .bind(threadId, session.user.id, text, JSON.stringify(images), Number(body.replyTo) || null)
    .run();
  const postId = res.meta && res.meta.last_row_id;

  await db.prepare(
    `UPDATE ${S.threads}
        SET reply_count = reply_count + 1,
            last_reply_at = ${"strftime('%Y-%m-%dT%H:%M:%fZ','now')"}
      WHERE id = ?`
  ).bind(threadId).run();

  // 回复者自动关注这个帖子
  await watchThread(db, session.user.id, threadId);
  await setWatchSeen(db, session.user.id, threadId, postId);

  // 通知：① 楼主（如果不是自己回复自己） ② 关注了这个帖子的人
  const actorName = session.user.author_name || session.user.display_name;
  const snippet = (text || '[图片]').slice(0, 80);
  const link = `/post.html?id=${threadId}#p${postId}`;

  if (thread.user_id !== session.user.id) {
    await pushNotify(db, {
      userId: thread.user_id,
      type: 'reply',
      actorId: session.user.id,
      threadId,
      postId,
      title: `${actorName} 回复了你的帖子「${String(thread.title).slice(0, 40)}」`,
      body: snippet,
      link,
    });
  }

  try {
    const watchers = await db
      .prepare(`SELECT user_id FROM ${S.watch} WHERE thread_id = ? AND user_id <> ? LIMIT 100`)
      .bind(threadId, session.user.id)
      .all();
    for (const w of watchers.results || []) {
      if (w.user_id === thread.user_id) continue;   // 楼主上面已经通知过
      await pushNotify(db, {
        userId: w.user_id,
        type: 'thread_reply',
        actorId: session.user.id,
        threadId,
        postId,
        title: `你关注的帖子「${String(thread.title).slice(0, 40)}」有新回复`,
        body: snippet,
        link,
      });
    }
  } catch (e) {
    console.warn('notify watchers failed:', e && e.message);
  }

  return json({ ok: true, id: postId, message: '回复成功' }, 201);
}

/** DELETE /api/forum/threads/:id —— 软删除（本人或管理员） */
async function handleDeleteThread(request, env, id) {
  const session = await requireUser(request, env);
  const db = env.DB;
  await ensureSocialTables(db);

  const row = await db.prepare(`SELECT * FROM ${S.threads} WHERE id = ?`).bind(id).first();
  if (!row) throw new HttpError(404, '帖子不存在');
  if (row.user_id !== session.user.id && session.user.role !== 'admin') {
    throw new HttpError(403, '只能删除自己的帖子');
  }
  await db
    .prepare(`UPDATE ${S.threads} SET deleted_at = ${"strftime('%Y-%m-%dT%H:%M:%fZ','now')"} WHERE id = ?`)
    .bind(id)
    .run();
  return json({ ok: true });
}

/** DELETE /api/forum/posts/:id —— 软删除回复 */
async function handleDeletePost(request, env, id) {
  const session = await requireUser(request, env);
  const db = env.DB;
  await ensureSocialTables(db);

  const row = await db.prepare(`SELECT * FROM ${S.posts} WHERE id = ?`).bind(id).first();
  if (!row) throw new HttpError(404, '回复不存在');
  if (row.user_id !== session.user.id && session.user.role !== 'admin') {
    throw new HttpError(403, '只能删除自己的回复');
  }
  await db
    .prepare(`UPDATE ${S.posts} SET deleted_at = ${"strftime('%Y-%m-%dT%H:%M:%fZ','now')"} WHERE id = ?`)
    .bind(id)
    .run();
  await db.prepare(`UPDATE ${S.threads} SET reply_count = MAX(0, reply_count - 1) WHERE id = ?`)
    .bind(row.thread_id)
    .run();
  return json({ ok: true });
}

/* ============================================================
 * 通知
 * ============================================================ */

async function handleNotifications(request, env, url) {
  const session = await requireUser(request, env);
  const db = env.DB;
  await ensureSocialTables(db);

  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 30));
  const onlyUnread = url.searchParams.get('unread') === '1';

  const sql =
    `SELECT n.*, u.display_name, u.author_name, u.avatar_url
       FROM ${S.notify} n LEFT JOIN ${T.users} u ON u.id = n.actor_id
      WHERE n.user_id = ?${onlyUnread ? ' AND n.read_at IS NULL' : ''}
      ORDER BY n.id DESC LIMIT ${limit}`;

  const res = await db.prepare(sql).bind(session.user.id).all();
  const data = (res.results || []).map((r) => ({
    id: r.id,
    type: r.type,
    title: r.title || '',
    body: r.body || '',
    link: r.link || '',
    read: !!r.read_at,
    createdAt: r.created_at,
    actor: r.actor_id
      ? { id: r.actor_id, displayName: r.display_name, authorName: r.author_name, avatarUrl: r.avatar_url || '' }
      : null,
  }));

  return json({ ok: true, count: data.length, data });
}

async function handleNotifyCount(request, env) {
  const session = await getSessionUser(request, env);
  if (!session) return json({ ok: true, count: 0 });
  const db = env.DB;
  await ensureSocialTables(db);
  const r = await db
    .prepare(`SELECT COUNT(*) AS n FROM ${S.notify} WHERE user_id = ? AND read_at IS NULL`)
    .bind(session.user.id)
    .first();
  return json({ ok: true, count: (r && r.n) || 0 });
}

async function handleNotifyRead(request, env) {
  const session = await requireUser(request, env);
  const db = env.DB;
  await ensureSocialTables(db);

  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }

  if (body && body.id) {
    await db
      .prepare(`UPDATE ${S.notify} SET read_at = ${"strftime('%Y-%m-%dT%H:%M:%fZ','now')"} WHERE id = ? AND user_id = ?`)
      .bind(Number(body.id), session.user.id)
      .run();
  } else {
    await db
      .prepare(`UPDATE ${S.notify} SET read_at = ${"strftime('%Y-%m-%dT%H:%M:%fZ','now')"} WHERE user_id = ? AND read_at IS NULL`)
      .bind(session.user.id)
      .run();
  }
  return json({ ok: true });
}

/* ============================================================
 * 路由分发
 * ============================================================ */

export function isSocialPath(path) {
  return (
    path === '/api/users' ||
    /^\/api\/users\/\d+(\/follow|\/unfollow)?$/.test(path) ||
    path.startsWith('/api/forum/') ||
    path === '/api/notifications' ||
    path === '/api/notifications/count' ||
    path === '/api/notifications/read'
  );
}

export async function handleSocialRoutes(request, env, url, path, method) {
  if (!env || !env.DB) return json({ ok: false, error: '没有绑定 D1' }, 500);

  /* ---- 创作者 / 个人主页 ---- */
  if (path === '/api/users' && method === 'GET') return handleListCreators(request, env, url);

  let m = path.match(/^\/api\/users\/(\d+)$/);
  if (m && method === 'GET') return handleUserProfile(request, env, Number(m[1]));

  m = path.match(/^\/api\/users\/(\d+)\/(follow|unfollow)$/);
  if (m && method === 'POST') return handleFollowToggle(request, env, Number(m[1]), m[2]);

  /* ---- 论坛 ---- */
  if (path === '/api/forum/threads' && method === 'GET') return handleThreadList(request, env, url);
  if (path === '/api/forum/threads' && method === 'POST') return handleCreateThread(request, env);

  m = path.match(/^\/api\/forum\/threads\/(\d+)$/);
  if (m && method === 'GET') return handleThreadDetail(request, env, Number(m[1]));
  if (m && method === 'DELETE') return handleDeleteThread(request, env, Number(m[1]));

  m = path.match(/^\/api\/forum\/threads\/(\d+)\/replies$/);
  if (m && method === 'POST') return handleCreateReply(request, env, Number(m[1]));

  m = path.match(/^\/api\/forum\/threads\/(\d+)\/watch$/);
  if (m && method === 'POST') {
    const s = await requireUser(request, env);
    await ensureSocialTables(env.DB);
    await watchThread(env.DB, s.user.id, Number(m[1]));
    return json({ ok: true, watching: true });
  }

  m = path.match(/^\/api\/forum\/threads\/(\d+)\/unwatch$/);
  if (m && method === 'POST') {
    const s = await requireUser(request, env);
    await ensureSocialTables(env.DB);
    await unwatchThread(env.DB, s.user.id, Number(m[1]));
    return json({ ok: true, watching: false });
  }

  m = path.match(/^\/api\/forum\/posts\/(\d+)$/);
  if (m && method === 'DELETE') return handleDeletePost(request, env, Number(m[1]));

  /* ---- 通知 ---- */
  if (path === '/api/notifications' && method === 'GET') return handleNotifications(request, env, url);
  if (path === '/api/notifications/count' && method === 'GET') return handleNotifyCount(request, env);
  if (path === '/api/notifications/read' && method === 'POST') return handleNotifyRead(request, env);

  return json({ ok: false, error: 'Not Found' }, 404);
}
