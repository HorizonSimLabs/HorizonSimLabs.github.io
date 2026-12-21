/**
 * 社区功能的数据层：关注、论坛、消息通知
 * ------------------------------------------------------------
 * 和账号系统一样，表名统一 hsl_ 前缀 —— 这个 D1 被多个项目共用，
 * 裸的 users / sessions 已经撞过车，这里不再冒险。
 *
 * 表：
 *   hsl_follows      关注关系（关注人 / 被关注的人），复合主键防重复
 *   hsl_threads      论坛帖子
 *   hsl_posts        帖子回复（parent_id 指向帖子，帖子本身也是 hsl_threads 一行）
 *   hsl_notify       站内通知（谁、什么类型、指向哪、读没读）
 *   hsl_thread_watch 关注了哪些帖子（有新回复就发通知）
 */

export const S = {
  follows: 'hsl_follows',
  threads: 'hsl_threads',
  posts: 'hsl_posts',
  notify: 'hsl_notify',
  watch: 'hsl_thread_watch',
};

const READY = new WeakMap();

async function once(db, name, fn) {
  let set = READY.get(db);
  if (!set) {
    set = new Set();
    READY.set(db, set);
  }
  if (set.has(name)) return;
  await fn();
  set.add(name);
}

const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

export async function ensureSocialTables(db) {
  if (!db) throw new Error('缺少 D1 绑定');

  await once(db, S.follows, async () => {
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS ${S.follows} (
         follower_id INTEGER NOT NULL,
         target_id   INTEGER NOT NULL,
         created_at  TEXT NOT NULL DEFAULT (${now}),
         PRIMARY KEY (follower_id, target_id)
       )`
    ).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_hsl_follows_target ON ${S.follows}(target_id)`).run();
  });

  await once(db, S.threads, async () => {
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS ${S.threads} (
         id          INTEGER PRIMARY KEY AUTOINCREMENT,
         user_id     INTEGER NOT NULL,
         title       TEXT NOT NULL,
         body        TEXT,
         images      TEXT,
         category    TEXT NOT NULL DEFAULT 'general',
         pinned      INTEGER NOT NULL DEFAULT 0,
         locked      INTEGER NOT NULL DEFAULT 0,
         views       INTEGER NOT NULL DEFAULT 0,
         reply_count INTEGER NOT NULL DEFAULT 0,
         last_reply_at TEXT,
         deleted_at  TEXT,
         created_at  TEXT NOT NULL DEFAULT (${now}),
         updated_at  TEXT NOT NULL DEFAULT (${now})
       )`
    ).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_hsl_threads_recent ON ${S.threads}(deleted_at, last_reply_at, id)`).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_hsl_threads_user ON ${S.threads}(user_id, id)`).run();
  });

  await once(db, S.posts, async () => {
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS ${S.posts} (
         id         INTEGER PRIMARY KEY AUTOINCREMENT,
         thread_id  INTEGER NOT NULL,
         user_id    INTEGER NOT NULL,
         body       TEXT,
         images     TEXT,
         reply_to   INTEGER,
         deleted_at TEXT,
         created_at TEXT NOT NULL DEFAULT (${now})
       )`
    ).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_hsl_posts_thread ON ${S.posts}(thread_id, id)`).run();
  });

  await once(db, S.notify, async () => {
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS ${S.notify} (
         id         INTEGER PRIMARY KEY AUTOINCREMENT,
         user_id    INTEGER NOT NULL,
         type       TEXT NOT NULL,
         actor_id   INTEGER,
         thread_id  INTEGER,
         post_id    INTEGER,
         title      TEXT,
         body       TEXT,
         link       TEXT,
         read_at    TEXT,
         created_at TEXT NOT NULL DEFAULT (${now})
       )`
    ).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_hsl_notify_user ON ${S.notify}(user_id, read_at, id)`).run();
  });

  await once(db, S.watch, async () => {
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS ${S.watch} (
         user_id     INTEGER NOT NULL,
         thread_id   INTEGER NOT NULL,
         last_seen_id INTEGER NOT NULL DEFAULT 0,
         created_at  TEXT NOT NULL DEFAULT (${now}),
         PRIMARY KEY (user_id, thread_id)
       )`
    ).run();
  });
}

/* ============================================================
 * 关注
 * ============================================================ */

export async function follow(db, followerId, targetId) {
  await db
    .prepare(`INSERT OR IGNORE INTO ${S.follows} (follower_id, target_id) VALUES (?, ?)`)
    .bind(followerId, targetId)
    .run();
}

export async function unfollow(db, followerId, targetId) {
  await db
    .prepare(`DELETE FROM ${S.follows} WHERE follower_id = ? AND target_id = ?`)
    .bind(followerId, targetId)
    .run();
}

export async function isFollowing(db, followerId, targetId) {
  const r = await db
    .prepare(`SELECT 1 AS x FROM ${S.follows} WHERE follower_id = ? AND target_id = ?`)
    .bind(followerId, targetId)
    .first();
  return !!r;
}

export async function countFollowers(db, targetId) {
  const r = await db.prepare(`SELECT COUNT(*) AS n FROM ${S.follows} WHERE target_id = ?`).bind(targetId).first();
  return (r && r.n) || 0;
}

export async function countFollowing(db, followerId) {
  const r = await db.prepare(`SELECT COUNT(*) AS n FROM ${S.follows} WHERE follower_id = ?`).bind(followerId).first();
  return (r && r.n) || 0;
}

/* ============================================================
 * 通知
 * ============================================================ */

export async function pushNotify(db, n) {
  try {
    await db
      .prepare(
        `INSERT INTO ${S.notify} (user_id, type, actor_id, thread_id, post_id, title, body, link)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        n.userId,
        n.type,
        n.actorId || null,
        n.threadId || null,
        n.postId || null,
        String(n.title || '').slice(0, 200),
        String(n.body || '').slice(0, 300),
        n.link || ''
      )
      .run();
  } catch (e) {
    console.warn('pushNotify failed:', e && e.message);
  }
}

/** 关注帖子：新回复时提醒 */
export async function watchThread(db, userId, threadId) {
  await db
    .prepare(`INSERT OR IGNORE INTO ${S.watch} (user_id, thread_id) VALUES (?, ?)`)
    .bind(userId, threadId)
    .run();
}

export async function unwatchThread(db, userId, threadId) {
  await db
    .prepare(`DELETE FROM ${S.watch} WHERE user_id = ? AND thread_id = ?`)
    .bind(userId, threadId)
    .run();
}

export async function isWatching(db, userId, threadId) {
  const r = await db
    .prepare(`SELECT last_seen_id FROM ${S.watch} WHERE user_id = ? AND thread_id = ?`)
    .bind(userId, threadId)
    .first();
  return r ? { watching: true, lastSeenId: r.last_seen_id || 0 } : { watching: false, lastSeenId: 0 };
}

export async function setWatchSeen(db, userId, threadId, postId) {
  await db
    .prepare(`UPDATE ${S.watch} SET last_seen_id = ? WHERE user_id = ? AND thread_id = ?`)
    .bind(postId, userId, threadId)
    .run();
}
