/**
 * 本地测试垫片：把 node:sqlite 包成 Cloudflare D1 的 API 形状
 * ------------------------------------------------------------
 * 只是为了能在本地把 Worker 的接口真跑一遍（语法错误、SQL 错误、逻辑错误都能当场发现），
 * 不参与线上代码。线上是 Cloudflare 真正的 D1。
 *
 * 支持：prepare(sql).bind(...).run()/first()/all()、meta.last_row_id / changes
 */
import { DatabaseSync } from 'node:sqlite';

class Stmt {
  constructor(db, sql, args = []) {
    this.db = db;
    this.sql = sql;
    this.args = args;
  }

  bind(...args) {
    return new Stmt(this.db, this.sql, args);
  }

  _run() {
    const stmt = this.db.prepare(this.sql);
    const isRead = /^\s*(SELECT|PRAGMA|WITH)\b/i.test(this.sql);
    if (isRead) {
      const rows = stmt.all(...this.args);
      return { rows };
    }
    const info = stmt.run(...this.args);
    return { info };
  }

  async run() {
    const { info } = this._run();
    return {
      success: true,
      meta: {
        last_row_id: Number(info.lastInsertRowid || 0),
        changes: Number(info.changes || 0),
      },
      results: [],
    };
  }

  async all() {
    // 混用：INSERT/UPDATE 也能通过 .all() 调（Worker 代码里有几处这么写）
    const { rows, info } = this._run();
    return {
      success: true,
      results: rows || [],
      meta: info ? { last_row_id: Number(info.lastInsertRowid || 0), changes: Number(info.changes || 0) } : {},
    };
  }

  async first(colName) {
    const { rows } = this._run();
    const row = (rows || [])[0];
    if (!row) return null;
    if (colName) return row[colName];
    return row;
  }
}

export class MockD1 {
  constructor(file = ':memory:') {
    this.db = new DatabaseSync(file);
  }

  prepare(sql) {
    return new Stmt(this.db, sql);
  }

  async batch(stmts) {
    return Promise.all(stmts.map((s) => s.run()));
  }

  async exec(sql) {
    this.db.exec(sql);
    return { success: true };
  }

  close() {
    this.db.close();
  }
}

/** 最小可用的 Workers env 构造器 */
export function makeEnv(overrides = {}) {
  return {
    DB: new MockD1(),
    ADMIN_TOKEN: 'test-admin-token',
    BREVO_API_KEY: 'test-brevo-key',
    PUBLIC_BASE_URL: 'https://example.test',
    ...overrides,
  };
}

/* ---------------- 假的 Brevo，避免测试真的发信 ---------------- */
export const sentMails = [];

export function installFetchStub() {
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.includes('api.brevo.com')) {
      let body = {};
      try { body = JSON.parse(init.body); } catch (e) { body = {}; }
      sentMails.push(body);
      return new Response(JSON.stringify({ messageId: '<' + sentMails.length + '@stub>' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return real(input, init);
  };
  return () => { globalThis.fetch = real; };
}

/** 从 stub 收到的邮件里取出链接里的 token */
export function lastMailToken() {
  const mail = sentMails[sentMails.length - 1];
  if (!mail) return null;
  const html = mail.htmlContent || '';
  const m = /[?&](?:token|change)=([A-Za-z0-9_-]+)/.exec(html);
  return m ? m[1] : null;
}
