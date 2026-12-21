/**
 * 账号系统的数据层（Cloudflare D1）
 * ------------------------------------------------------------
 * 和前面地景 / 投稿功能一样，表在第一次用的时候自动建，不需要手动跑 migrate。
 *
 * ⚠️ 表名为什么都带 hsl_ 前缀
 * ------------------------------------------------------------
 * 这个 D1 库（twikoo）是**好几个项目共用**的。实际部署时发现库里已经有一张
 * 别的项目建的 `users` 表：
 *
 *     CREATE TABLE users (email TEXT PRIMARY KEY, password_hash TEXT,
 *                         created_at INTEGER, nick TEXT);
 *     CREATE TABLE sessions (token TEXT PRIMARY KEY, email TEXT, expires_at INTEGER);
 *
 * 而 CREATE TABLE IF NOT EXISTS 遇到同名表是**静默跳过**的，
 * 结果就是：表建不出来，但代码以为建好了，之后每一条查询都会
 * 「no such column: display_name」——AND 那张已有表里还有真实数据，动不得。
 *
 * 所以本项目的账号表统一加 hsl_ 前缀，跟别的项目彻底隔开：
 *   hsl_users            用户主表（账号、密码哈希、作者名、角色、封禁）
 *   hsl_sessions         登录会话（只存 token 的 SHA-256）
 *   hsl_email_tokens     邮箱验证 / 重置密码 / 更换邮箱 的一次性令牌
 *   hsl_email_outbox     发信记录 + 投递状态 + 失败原因
 *
 * 投稿相关的表（submissions / item_submissions / item_rows / scenery）是本项目自己的，
 * 保持原名不动，只按需补 user_id / review_note 两列。
 *
 * 约定：
 *   - 时间统一用 ISO 字符串（UTC），前端自己转本地时区；
 *   - 所有「软删除」都用 deleted_at，不物理删行，方便审计。
 */

export const T = {
  users: 'hsl_users',
  sessions: 'hsl_sessions',
  emailTokens: 'hsl_email_tokens',
  emailOutbox: 'hsl_email_outbox',
};


// 按「数据库实例」缓存建表结果。只按表名缓存的话，
// D1 绑定换了一个库（或本地测试新建库）就会误以为表已经建过了。
const READY = new WeakMap();

/**
 * @param {D1Database} db
 * @param {string} name
 */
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

export async function ensureAuthTables(db) {
  if (!db) throw new Error('缺少 D1 绑定');
  await once(db, T.users, async () => {
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS ${T.users} (
         id               INTEGER PRIMARY KEY AUTOINCREMENT,
         email            TEXT NOT NULL UNIQUE,
         password_hash    TEXT NOT NULL,
         display_name     TEXT NOT NULL,
         author_name      TEXT NOT NULL,
         avatar_url       TEXT,
         bio              TEXT,
         role             TEXT NOT NULL DEFAULT 'user',
         status           TEXT NOT NULL DEFAULT 'pending',
         email_verified_at TEXT,
         last_login_at    TEXT,
         last_login_ip    TEXT,
         failed_attempts  INTEGER NOT NULL DEFAULT 0,
         locked_until     TEXT,
         created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
         updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
         deleted_at       TEXT
       )`
    ).run();
    // 作者名唯一：上传功能里「作者」一栏直接用它，重名会分不清是谁的东西
    await db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS idx_hsl_users_author ON ${T.users}(author_name)`).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_hsl_users_status ON ${T.users}(status, id)`).run();
  });

  await once(db, T.sessions, async () => {
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS ${T.sessions} (
         id          INTEGER PRIMARY KEY AUTOINCREMENT,
         user_id     INTEGER NOT NULL,
         token_hash  TEXT NOT NULL UNIQUE,
         ip          TEXT,
         user_agent  TEXT,
         created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
         expires_at  TEXT NOT NULL,
         revoked_at  TEXT
       )`
    ).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_hsl_sessions_user ON ${T.sessions}(user_id, expires_at)`).run();
  });

  await once(db, T.emailTokens, async () => {
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS ${T.emailTokens} (
         id          INTEGER PRIMARY KEY AUTOINCREMENT,
         user_id     INTEGER NOT NULL,
         purpose     TEXT NOT NULL,
         token_hash  TEXT NOT NULL,
         payload     TEXT,
         created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
         expires_at  TEXT NOT NULL,
         used_at     TEXT
       )`
    ).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_hsl_email_tokens ON ${T.emailTokens}(purpose, token_hash)`).run();
  });

  await once(db, T.emailOutbox, async () => {
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS ${T.emailOutbox} (
         id            INTEGER PRIMARY KEY AUTOINCREMENT,
         to_email      TEXT NOT NULL,
         to_name       TEXT,
         subject       TEXT NOT NULL,
         template      TEXT NOT NULL,
         payload       TEXT,
         status        TEXT NOT NULL DEFAULT 'queued',
         provider_id   TEXT,
         error         TEXT,
         attempts      INTEGER NOT NULL DEFAULT 0,
         created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
         sent_at       TEXT
       )`
    ).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_hsl_email_outbox_status ON ${T.emailOutbox}(status, id)`).run();
  });
}

/* ============================================================
 * users
 * ============================================================ */

export function userOut(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    authorName: row.author_name,
    avatarUrl: row.avatar_url || '',
    bio: row.bio || '',
    role: row.role || 'user',
    status: row.status || 'pending',
    emailVerified: !!row.email_verified_at,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at || '',
  };
}

export function findUserById(db, id) {
  return db.prepare(`SELECT * FROM ${T.users} WHERE id = ? AND deleted_at IS NULL`).bind(id).first();
}

export function findUserByEmail(db, email) {
  return db.prepare(`SELECT * FROM ${T.users} WHERE email = ? AND deleted_at IS NULL`).bind(email).first();
}

export function findUserByAuthor(db, authorName) {
  return db.prepare(`SELECT * FROM ${T.users} WHERE author_name = ? AND deleted_at IS NULL`).bind(authorName).first();
}

export async function touchLogin(db, userId, ip) {
  await db
    .prepare(
      `UPDATE ${T.users}
          SET last_login_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
              last_login_ip = ?,
              failed_attempts = 0,
              locked_until = NULL,
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE id = ?`
    )
    .bind(ip || '', userId)
    .run();
}

export async function bumpFailedAttempts(db, userId) {
  await db
    .prepare(
      `UPDATE ${T.users}
          SET failed_attempts = failed_attempts + 1,
              locked_until = CASE
                WHEN failed_attempts + 1 >= 10
                  THEN strftime('%Y-%m-%dT%H:%M:%fZ','now','+15 minutes')
                ELSE locked_until
              END,
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE id = ?`
    )
    .bind(userId)
    .run();
}

/* ============================================================
 * sessions
 * ============================================================ */

export async function createSession(db, userId, tokenHash, expiresAt, ip, userAgent) {
  const res = await db
    .prepare(
      `INSERT INTO ${T.sessions} (user_id, token_hash, ip, user_agent, expires_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(userId, tokenHash, ip || '', String(userAgent || '').slice(0, 400), expiresAt)
    .run();
  return res.meta && res.meta.last_row_id;
}

export async function findSessionByHash(db, tokenHash) {
  return db
    .prepare(
      `SELECT s.*, u.email, u.display_name, u.author_name, u.avatar_url, u.bio,
              u.role, u.status, u.email_verified_at, u.created_at AS user_created_at
         FROM ${T.sessions} s
         JOIN ${T.users} u ON u.id = s.user_id
        WHERE s.token_hash = ?
          AND s.revoked_at IS NULL
          AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
          AND u.deleted_at IS NULL`
    )
    .bind(tokenHash)
    .first();
}

export async function revokeSession(db, tokenHash) {
  await db
    .prepare(`UPDATE ${T.sessions} SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE token_hash = ?`)
    .bind(tokenHash)
    .run();
}

export async function revokeAllSessions(db, userId, exceptTokenHash) {
  if (exceptTokenHash) {
    await db
      .prepare(
        `UPDATE ${T.sessions} SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE user_id = ? AND revoked_at IS NULL AND token_hash <> ?`
      )
      .bind(userId, exceptTokenHash)
      .run();
  } else {
    await db
      .prepare(`UPDATE ${T.sessions} SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE user_id = ? AND revoked_at IS NULL`)
      .bind(userId)
      .run();
  }
}

/* ============================================================
 * email_tokens
 * ============================================================ */

export async function createEmailToken(db, userId, purpose, tokenHash, ttlMinutes, payload) {
  // 同一用途的老令牌先作废，避免同时存在多个可用链接
  await db.prepare(`DELETE FROM ${T.emailTokens} WHERE user_id = ? AND purpose = ? AND used_at IS NULL`).bind(userId, purpose).run();
  // 注意：这里必须用 strftime 输出和别处一致的 ISO 格式。
  // 用 datetime('now','+60 minutes') 会得到 "2026-12-21 11:30:00"（空格分隔、无 Z），
  // 和 "2026-12-21T11:05:00.000Z" 按字符串比较时，空格 < 'T'，会被判成「已过期」。
  const res = await db
    .prepare(
      `INSERT INTO ${T.emailTokens} (user_id, purpose, token_hash, payload, expires_at)
       VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now', ?))`
    )
    .bind(userId, purpose, tokenHash, payload ? JSON.stringify(payload) : null, `+${Number(ttlMinutes) || 60} minutes`)
    .run();
  return res.meta && res.meta.last_row_id;
}

export async function findEmailToken(db, purpose, tokenHash) {
  return db
    .prepare(
      `SELECT * FROM ${T.emailTokens}
        WHERE purpose = ?
          AND token_hash = ?
          AND used_at IS NULL
          AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
        ORDER BY id DESC LIMIT 1`
    )
    .bind(purpose, tokenHash)
    .first();
}

export async function consumeEmailToken(db, id) {
  await db.prepare(`UPDATE ${T.emailTokens} SET used_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`).bind(id).run();
}

/* ============================================================
 * email_outbox
 * ============================================================ */

export async function logEmail(db, row) {
  try {
    const res = await db
      .prepare(
        `INSERT INTO ${T.emailOutbox} (to_email, to_name, subject, template, payload, status, provider_id, error, attempts, sent_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
      )
      .bind(
        row.toEmail,
        row.toName || '',
        row.subject,
        row.template,
        row.payload ? JSON.stringify(row.payload) : null,
        row.status,
        row.providerId || '',
        row.error || '',
        row.status === 'sent' ? new Date().toISOString() : null
      )
      .run();
    return res.meta && res.meta.last_row_id;
  } catch (e) {
    console.warn('logEmail failed:', e && e.message);
    return null;
  }
}
