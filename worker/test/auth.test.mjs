/**
 * 账号系统端到端测试（本地 SQLite 模拟 D1，Brevo 用桩）
 *
 * 跑法：node worker/test/auth.test.mjs
 * 覆盖：注册 → 验证邮箱 → 登录 → 改资料 → 上传投稿（作者自动） → 审核 →
 *      我的投稿 → 改密码 → 忘记密码 → 换邮箱 → 管理员用户管理 → 各种越权/参数错误
 */
import { makeEnv, installFetchStub, sentMails, lastMailToken } from './d1-shim.mjs';

const worker = (await import('../src/index.js')).default;

const restoreFetch = installFetchStub();

let passed = 0;
let failed = 0;
const failures = [];

function ok(cond, label, extra) {
  if (cond) {
    passed++;
    console.log('  ✓ ' + label);
  } else {
    failed++;
    failures.push(label);
    console.log('  ✗ ' + label + (extra !== undefined ? '  →  ' + JSON.stringify(extra) : ''));
  }
}

function eq(actual, expected, label) {
  ok(actual === expected, label, { actual, expected });
}

const env = makeEnv();
const BASE = 'https://scenery.horizonsimlabs.dpdns.org';

// 生产库里有 scenery 表（账号系统会顺带同步作者名），本地建一个同样是空表
await env.DB.prepare(
  `CREATE TABLE IF NOT EXISTS scenery (
     id INTEGER PRIMARY KEY AUTOINCREMENT, rawProvince TEXT, author TEXT,
     freeLink TEXT, freeLevel TEXT, paidLink TEXT, paidLevel TEXT, remark TEXT)`
).run();

// 每次请求换一个假 IP：真实环境下不同用户本来就不同 IP，
// 这样也避免同一个 IP 的限流把测试自己挡住。需要测限流时用 opts.ip 固定 IP。
let ipCounter = 0;
function nextIp() {
  ipCounter += 1;
  return '10.0.' + Math.floor(ipCounter / 250) + '.' + ((ipCounter % 250) + 1);
}

async function call(path, opts = {}) {
  const headers = {
    'Content-Type': 'application/json',
    'CF-Connecting-IP': opts.ip || nextIp(),
    ...(opts.headers || {}),
  };
  const req = new Request(BASE + path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const res = await worker.fetch(req, opts.env || env);
  let body = null;
  try { body = await res.json(); } catch (e) { body = null; }
  return { status: res.status, body };
}

function authHeader(token) {
  return { Authorization: 'Bearer ' + token };
}

/* ============================================================ */
console.log('\n[1] 健康检查 / 表结构');
{
  const r = await call('/');
  eq(r.status, 200, '/ 返回 200');
  ok(r.body && r.body.ok, '健康检查 ok');
  ok(r.body.routes.some((x) => x.includes('/api/auth/signup')), '路由表里有账号接口');
  eq(r.body.mail, true, 'health.mail 反映 BREVO_API_KEY');
}

console.log('\n[2] 注册（需要验证邮箱）');
let userToken = '';
let userEmail = 'pilot@example.com';
{
  const r = await call('/api/auth/signup', {
    body: { email: userEmail, password: 'hunter2hunter2', displayName: '老机长', authorName: '老机长' },
  });
  eq(r.status, 201, '注册返回 201');
  ok(r.body.ok, '注册成功');
  eq(r.body.requiresVerification, true, '需要验证邮箱');
  eq(r.body.user.status, 'pending', '账号状态是 pending');
  eq(r.body.user.authorName, '老机长', '作者名已保存');
  ok(!r.body.token, '未验证前不发会话 token');
  eq(sentMails.length, 1, 'Brevo 收到 1 封验证邮件');
  ok(sentMails[0].to[0].email === userEmail, '验证邮件发给注册邮箱');
  ok(sentMails[0].sender.email.includes('@'), '发件人有邮箱');
  ok(sentMails[0].htmlContent.includes('验证邮箱'), '邮件正文是中文');
}

console.log('\n[3] 注册的各种错误分支');
{
  const dup = await call('/api/auth/signup', {
    body: { email: userEmail, password: 'hunter2hunter2', displayName: '别人' },
  });
  eq(dup.status, 409, '重复邮箱返回 409');

  const badPw = await call('/api/auth/signup', {
    body: { email: 'a@b.com', password: 'short', displayName: '短密码' },
  });
  eq(badPw.status, 400, '弱密码返回 400');

  const noDigit = await call('/api/auth/signup', {
    body: { email: 'b@b.com', password: 'abcdefghij', displayName: '没数字' },
  });
  eq(noDigit.status, 400, '纯字母密码返回 400');

  const badEmail = await call('/api/auth/signup', {
    body: { email: 'not-an-email', password: 'hunter2hunter2', displayName: '张三' },
  });
  eq(badEmail.status, 400, '邮箱格式错误返回 400');

  const reserved = await call('/api/auth/signup', {
    body: { email: 'c@b.com', password: 'hunter2hunter2', displayName: 'admin' },
  });
  eq(reserved.status, 400, '保留名称（admin）被拒');

  const sep = await call('/api/auth/signup', {
    body: { email: 'd@b.com', password: 'hunter2hunter2', displayName: 'a;b' },
  });
  eq(sep.status, 400, '名字里带分号被拒');
}

console.log('\n[4] 未验证时不能登录');
{
  const r = await call('/api/auth/signin', { body: { email: userEmail, password: 'hunter2hunter2' } });
  eq(r.status, 403, '未验证登录返回 403');
  ok(/验证/.test(r.body.error), '提示去验证邮箱');
}

console.log('\n[5] 验证邮箱 → 自动登录');
{
  const token = lastMailToken();
  ok(!!token, '能从邮件里取出验证 token');

  const r = await call('/api/auth/verify-email', { body: { token } });
  eq(r.status, 200, '验证接口返回 200');
  ok(r.body.ok, '验证成功');
  eq(r.body.user.status, 'active', '账号变成 active');
  ok(!!r.body.token, '验证后直接给了会话 token');
  userToken = r.body.token;

  const reuse = await call('/api/auth/verify-email', { body: { token } });
  eq(reuse.status, 400, '同一个验证链接不能用第二次');

  const me = await call('/api/auth/me', { headers: authHeader(userToken) });
  eq(me.status, 200, '/me 返回 200');
  eq(me.body.user.email, userEmail, '/me 拿到当前用户');
}

console.log('\n[6] 登录 / 密码错误 / 退出');
{
  const bad = await call('/api/auth/signin', { body: { email: userEmail, password: 'wrongpass123' } });
  eq(bad.status, 401, '密码错误返回 401');

  const good = await call('/api/auth/signin', { body: { email: userEmail, password: 'hunter2hunter2' } });
  eq(good.status, 200, '正确密码返回 200');
  ok(!!good.body.token, '拿到 token');
  eq(good.body.user.authorName, '老机长', 'token 对应的作者名正确');

  const noAuth = await call('/api/auth/me');
  eq(noAuth.status, 200, '/me 未登录也返回 200');
  eq(noAuth.body.user, null, '/me 未登录时 user 为 null');

  // 退出
  const out = await call('/api/auth/signout', { method: 'POST', headers: authHeader(good.body.token) });
  eq(out.status, 200, '退出返回 200');
  const after = await call('/api/auth/me', { headers: authHeader(good.body.token) });
  eq(after.body.user, null, '退出后 token 失效');
}

console.log('\n[7] 上传投稿：作者自动取账号');
{
  // 先造一张假 PNG（魔数正确即可）
  const png = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...new Array(64).fill(0),
  ]);
  const fd = new FormData();
  fd.append('file', new Blob([png], { type: 'image/png' }), 'cover.png');
  const req = new Request(BASE + '/api/upload', { method: 'POST', body: fd });
  const stubEnv = { ...env, IMGBB_KEY: 'imgbb-test' };
  // 在现有的 Brevo 桩外面再包一层 imgbb 桩（注意保留 Brevo 那一层的链式调用）
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const u = typeof input === 'string' ? input : input.url;
    if (u.includes('api.imgbb.com')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: { url: 'https://i.ibb.co/abc123/cover.png', thumb: { url: 'https://i.ibb.co/thumb/cover.png' } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return prevFetch(input, init);
  };
  const upRes = await worker.fetch(req, stubEnv);
  globalThis.fetch = prevFetch;
  const up = await upRes.json();
  ok(up.ok, '图片上传返回 ok');
  ok(String(up.url).includes('/api/image-proxy?url='), '返回的是自己域名的代理地址');

  // 未登录投稿 → 401
  const anon = await call('/api/upload-item', {
    body: {
      kind: 'skin', name: '未登录投稿', aircraft: 'A320', author: '冒名', link: 'https://x.test/a', image: up.url,
    },
  });
  eq(anon.status, 401, '未登录投稿被拒（UPLOAD_REQUIRE_LOGIN 默认开）');

  // 登录后投稿，作者应该等于账号作者名，即使前端传了别的
  const r = await call('/api/upload-item', {
    headers: authHeader(userToken),
    body: {
      kind: 'skin', name: 'A350 国航彩绘', aircraft: 'A350', airline: '国航',
      author: '我是冒名的', link: 'https://x.test/skin1', image: up.url,
    },
  });
  eq(r.status, 201, '登录后投稿返回 201');
  eq(r.body.author, '老机长', '服务端用账号作者名覆盖了前端传入的作者');

  // 地景投稿同样
  const land = await call('/api/submissions', {
    headers: authHeader(userToken),
    body: {
      name: '上海', author: '冒名的', freeLink: 'https://x.test/free', freeLevel: '12',
      paidLink: '无|None', paidLevel: '无|None', remark: '测试|test',
    },
  });
  eq(land.status, 201, '登录后地景投稿返回 201');
}

console.log('\n[8] 我的投稿 + 管理员审核 + 邮件通知');
{
  const mine = await call('/api/my/submissions', { headers: authHeader(userToken) });
  eq(mine.status, 200, '我的投稿返回 200');
  eq(mine.body.landscapes.length, 1, '有 1 条地景投稿');
  eq(mine.body.items.length, 1, '有 1 条资源投稿');
  if (mine.body.items.length) {
    eq(mine.body.items[0].author, '老机长', '资源投稿作者是账号作者名');
    eq(mine.body.items[0].status, 'pending', '状态是 pending');
  }

  const itemId = mine.body.items[0].id;
  const mailBefore = sentMails.length;

  // 口令鉴权（老方式）审核通过
  const ap = await call('/api/admin/items/' + itemId + '/approve', {
    method: 'POST',
    headers: { 'X-Admin-Token': 'test-admin-token' },
    body: { note: '做得不错' },
  });
  eq(ap.status, 200, '用 ADMIN_TOKEN 审核通过');
  eq(ap.body.wroteItemRow, true, '写进了 item_rows');

  await new Promise((r) => setTimeout(r, 30));
  ok(sentMails.length > mailBefore, '审核后给投稿人发了通知邮件');
  const last = sentMails[sentMails.length - 1];
  ok(/已通过审核/.test(last.subject), '邮件标题是「已通过审核」');
  ok(last.to[0].email === userEmail, '通知邮件发给投稿人');

  // 公开列表能看到
  const pub = await call('/api/items?kind=skin');
  ok(pub.body.data.some((x) => x.name === 'A350 国航彩绘'), '公开列表里出现了审核通过的内容');

  const again = await call('/api/admin/items/' + itemId + '/approve', {
    method: 'POST',
    headers: { 'X-Admin-Token': 'test-admin-token' },
  });
  eq(again.status, 409, '重复审核返回 409');
}

console.log('\n[9] 改资料 / 作者名唯一性 / 历史投稿同步改名');
{
  // 造第二个人
  await call('/api/auth/signup', {
    body: { email: 'second@example.com', password: 'hunter2hunter2', displayName: '二号' },
  });
  const t2 = lastMailToken();
  await call('/api/auth/verify-email', { body: { token: t2 } });

  const clash = await call('/api/auth/profile', {
    method: 'PATCH',
    headers: authHeader(userToken),
    body: { authorName: '二号' },
  });
  eq(clash.status, 409, '作者名撞车返回 409');

  const r = await call('/api/auth/profile', {
    method: 'PATCH',
    headers: authHeader(userToken),
    body: { authorName: '机长老王', bio: '十年老飞' },
  });
  eq(r.status, 200, '改作者名成功');
  eq(r.body.user.authorName, '机长老王', '作者名已更新');
  ok(r.body.renamedSubmissions >= 1, '历史投稿的作者名同步改了');

  const pub = await call('/api/items?kind=skin');
  const row = pub.body.data.find((x) => x.name === 'A350 国航彩绘');
  eq(row.author, '机长老王', 'item_rows 里的作者也改了');

  const mine = await call('/api/my/submissions', { headers: authHeader(userToken) });
  eq(mine.body.landscapes[0].author, '机长老王', 'submissions 里的作者也改了');
}

console.log('\n[10] 管理员账号登录后也能审核（不用口令）');
{
  const env2 = { ...env };
  // 把第一个用户提成管理员
  await env.DB.prepare("UPDATE hsl_users SET role = 'admin' WHERE email = ?").bind(userEmail).run();

  const r = await call('/api/admin/submissions', { headers: authHeader(userToken) }, env2);
  eq(r.status, 200, '管理员账号能读审核列表');

  const pending = r.body.data.find((x) => x.status === 'pending');
  ok(!!pending, '有待审核的地景');

  const rej = await call('/api/admin/submissions/' + pending.id + '/reject', {
    method: 'POST',
    headers: authHeader(userToken),
    body: { note: '链接打不开' },
  });
  eq(rej.status, 200, '拒绝成功');

  const list = await call('/api/admin/submissions?status=rejected', { headers: authHeader(userToken) });
  ok(list.body.data.some((x) => x.id === pending.id), '拒绝后的记录出现在 rejected 列表');
  ok(list.body.data.find((x) => x.id === pending.id).reviewNote === '链接打不开', '审核备注存下来了');

  // 普通用户不能审核
  const t2 = (await call('/api/auth/signin', { body: { email: 'second@example.com', password: 'hunter2hunter2' } })).body.token;
  const denied = await call('/api/admin/submissions', { headers: authHeader(t2) });
  eq(denied.status, 401, '普通用户读审核列表被拒');
}

console.log('\n[11] 管理员用户管理');
{
  const r = await call('/api/admin/users', { headers: authHeader(userToken) });
  eq(r.status, 200, '用户列表返回 200');
  ok(r.body.data.length >= 2, '列出至少 2 个用户');
  const second = r.body.data.find((u) => u.email === 'second@example.com');
  ok(second && typeof second.submissions === 'number', '带上投稿数');

  const ban = await call('/api/admin/users/' + second.id + '/status', {
    method: 'POST',
    headers: authHeader(userToken),
    body: { status: 'banned' },
  });
  eq(ban.status, 200, '封禁用户成功');

  const login = await call('/api/auth/signin', { body: { email: 'second@example.com', password: 'hunter2hunter2' } });
  eq(login.status, 403, '被封禁的账号登录返回 403');

  await call('/api/admin/users/' + second.id + '/status', {
    method: 'POST',
    headers: authHeader(userToken),
    body: { status: 'active' },
  });
  const login2 = await call('/api/auth/signin', { body: { email: 'second@example.com', password: 'hunter2hunter2' } });
  eq(login2.status, 200, '解封后能登录');

  const bad = await call('/api/admin/users/' + second.id + '/status', {
    method: 'POST',
    headers: authHeader(userToken),
    body: { status: 'whatever' },
  });
  eq(bad.status, 400, '非法 status 返回 400');
}

console.log('\n[12] 改密码 / 旧密码失效 / 其它会话踢出');
{
  const otherSession = await call('/api/auth/signin', { body: { email: userEmail, password: 'hunter2hunter2' } });
  const otherToken = otherSession.body.token;

  const wrongCurrent = await call('/api/auth/change-password', {
    method: 'POST',
    headers: authHeader(userToken),
    body: { currentPassword: 'nope12345', newPassword: 'newpass12345' },
  });
  eq(wrongCurrent.status, 400, '当前密码错返回 400');

  const r = await call('/api/auth/change-password', {
    method: 'POST',
    headers: authHeader(userToken),
    body: { currentPassword: 'hunter2hunter2', newPassword: 'newpass12345' },
  });
  eq(r.status, 200, '改密码成功');

  const kicked = await call('/api/auth/me', { headers: authHeader(otherToken) });
  eq(kicked.body.user, null, '其它设备的会话被踢下线');

  const still = await call('/api/auth/me', { headers: authHeader(userToken) });
  ok(still.body.user, '当前设备仍然登录');

  const oldPw = await call('/api/auth/signin', { body: { email: userEmail, password: 'hunter2hunter2' } });
  eq(oldPw.status, 401, '旧密码不能登录');

  const newPw = await call('/api/auth/signin', { body: { email: userEmail, password: 'newpass12345' } });
  eq(newPw.status, 200, '新密码可以登录');
  userToken = newPw.body.token;
}

console.log('\n[13] 忘记密码 / 重置 / 一次性');
{
  const r = await call('/api/auth/forgot-password', { body: { email: userEmail } });
  eq(r.status, 200, '忘记密码返回 200');
  const token = lastMailToken();
  ok(!!token, '邮件里有重置 token');

  const unknown = await call('/api/auth/forgot-password', { body: { email: 'nobody@example.com' } });
  eq(unknown.status, 200, '不存在的邮箱也返回 200（防探测）');

  const reset = await call('/api/auth/reset-password', { body: { token, newPassword: 'resetpass999' } });
  eq(reset.status, 200, '重置密码成功');

  const reuse = await call('/api/auth/reset-password', { body: { token, newPassword: 'resetpass999' } });
  eq(reuse.status, 400, '重置链接不能重复使用');

  const login = await call('/api/auth/signin', { body: { email: userEmail, password: 'resetpass999' } });
  eq(login.status, 200, '用新密码登录成功');
  userToken = login.body.token;
}

console.log('\n[14] 换邮箱（需要新邮箱点确认）');
{
  const r = await call('/api/auth/change-email', {
    method: 'POST',
    headers: authHeader(userToken),
    body: { newEmail: 'newmail@example.com', password: 'resetpass999' },
  });
  eq(r.status, 200, '申请换邮箱返回 200');

  const tok = lastMailToken();
  ok(!!tok, '拿到确认 token');

  const still = await call('/api/auth/me', { headers: authHeader(userToken) });
  eq(still.body.user.email, userEmail, '点确认前邮箱没变');

  const done = await call('/api/auth/confirm-email-change', { body: { token: tok } });
  eq(done.status, 200, '确认换邮箱成功');
  eq(done.body.user.email, 'newmail@example.com', '邮箱已更新');
  userEmail = 'newmail@example.com';
}

console.log('\n[15] 未配置 Brevo 时降级：注册直接可用');
{
  const envNoMail = makeEnv({ BREVO_API_KEY: '' });
  const r = await call('/api/auth/signup', {
    env: envNoMail,
    body: { email: 'nomail@example.com', password: 'hunter2hunter2', displayName: '无邮件用户' },
  });
  eq(r.status, 201, '没配邮件也能注册');
  eq(r.body.requiresVerification, false, '自动跳过邮箱验证');
  eq(r.body.mailConfigured, false, '响应里说明邮件没配');
  ok(!!r.body.token, '直接给了登录 token');

  const me = await call('/api/auth/me', { env: envNoMail, headers: authHeader(r.body.token) });
  eq(me.body.user && me.body.user.status, 'active', '账号直接是 active');

  const st = await call('/api/auth/status', { env: envNoMail });
  eq(st.body.mailConfigured, false, '/api/auth/status 报告邮件未配置');
}

console.log('\n[16] 其它边界');
{
  const notFound = await call('/api/auth/whatever');
  eq(notFound.status, 404, '未知账号接口返回 404');

  const badJson = await worker.fetch(
    new Request(BASE + '/api/auth/signin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{oops' }),
    env
  );
  eq(badJson.status, 400, '坏 JSON 返回 400');

  const opt = await worker.fetch(new Request(BASE + '/api/auth/signup', { method: 'OPTIONS' }), env);
  eq(opt.status, 204, 'OPTIONS 预检 204');

  const noTokenReset = await call('/api/auth/reset-password', { body: { newPassword: 'x12345678' } });
  eq(noTokenReset.status, 400, '重置缺 token 返回 400');

  const weakReset = await call('/api/auth/reset-password', { body: { token: 'abc', newPassword: '1' } });
  eq(weakReset.status, 400, '重置弱密码返回 400');
}

console.log('\n[18] 免费版降级档（AUTH_FREE_TIER=1）');
{
  const envFree = makeEnv({ AUTH_FREE_TIER: '1' });
  const email = 'free@example.com';
  const s = await call('/api/auth/signup', {
    env: envFree,
    body: { email, password: 'hunter2hunter2', displayName: '免费版用户' },
  });
  eq(s.status, 201, '免费档也能注册');

  const row = await envFree.DB.prepare('SELECT password_hash FROM hsl_users WHERE email = ?').bind(email).first();
  const parts = String(row.password_hash).split('$');
  eq(Number(parts[2]), 30000, '免费档注册用 3 万次迭代（付费档是 6 万）');

  await call('/api/auth/verify-email', { env: envFree, body: { token: lastMailToken() } });
  await envFree.DB.prepare("UPDATE hsl_users SET status='active' WHERE email=?").bind(email).run();

  const login = await call('/api/auth/signin', { env: envFree, body: { email, password: 'hunter2hunter2' } });
  eq(login.status, 200, '免费档能登录');

  const after = await envFree.DB.prepare('SELECT password_hash FROM hsl_users WHERE email = ?').bind(email).first();
  eq(Number(String(after.password_hash).split('$')[2]), 30000, '免费档登录后不会升级回 10 万次');

  // 假邮箱路径必须真的跑一次 PBKDF2（否则响应时间能区分邮箱是否存在）
  const t0 = process.hrtime.bigint();
  const ghost = await call('/api/auth/signin', {
    env: envFree,
    body: { email: 'nobody-free@example.com', password: 'x' },
  });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  eq(ghost.status, 401, '不存在的邮箱返回 401');
  ok(ms > 3, `假邮箱也跑了等价哈希（耗时 ${ms.toFixed(1)}ms，不是 instantly 返回）`);

  const wrong = await call('/api/auth/signin', {
    env: envFree,
    body: { email, password: 'wrongpassword1' },
  });
  eq(wrong.status, 401, '免费档的哈希用错密码照样拒绝');
}

console.log('\n[19] 共用库里已经有别人的 users / sessions 表时不受影响');
{
  // 复刻线上真实情况：同一个 D1 被别的项目占用了 users / sessions，
  // 而且表里还有数据。我们的账号表必须另起炉灶（hsl_ 前缀），不能去动它们。
  const envShared = makeEnv();
  await envShared.DB.prepare(
    `CREATE TABLE users (
       email TEXT PRIMARY KEY,
       password_hash TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       nick TEXT
     )`
  ).run();
  await envShared.DB.prepare(
    `CREATE TABLE sessions (token TEXT PRIMARY KEY, email TEXT NOT NULL, expires_at INTEGER NOT NULL)`
  ).run();
  // 塞一条「别人的数据」，跑完之后必须原样还在
  await envShared.DB.prepare(
    "INSERT INTO users (email, password_hash, created_at, nick) VALUES (?, ?, ?, ?)"
  ).bind('other-project@example.com', 'not-our-hash', Date.now(), '别的项目').run();
  await envShared.DB.prepare(
    "INSERT INTO sessions (token, email, expires_at) VALUES (?, ?, ?)"
  ).bind('tok-other', 'other-project@example.com', Date.now() + 86400000).run();

  const email = 'shared@example.com';
  const s = await call('/api/auth/signup', {
    env: envShared,
    body: { email, password: 'hunter2hunter2', displayName: '共用库用户' },
  });
  eq(s.status, 201, '有别人的同名表时，注册照样成功');

  await call('/api/auth/verify-email', { env: envShared, body: { token: lastMailToken() } });
  await envShared.DB.prepare("UPDATE hsl_users SET status='active' WHERE email=?").bind(email).run();

  const login = await call('/api/auth/signin', { env: envShared, body: { email, password: 'hunter2hunter2' } });
  eq(login.status, 200, '有别人的同名表时，登录照样成功');

  // 关键：别人的数据一点没动
  const other = await envShared.DB.prepare('SELECT * FROM users WHERE email = ?')
    .bind('other-project@example.com').first();
  ok(!!other, '别人的 users 表数据还在');
  eq(other.password_hash, 'not-our-hash', '别人的密码哈希没被改');
  eq(other.nick, '别的项目', '别人的 nick 列没被动');

  const otherSess = await envShared.DB.prepare('SELECT * FROM sessions WHERE token = ?').bind('tok-other').first();
  ok(!!otherSess, '别人的 sessions 表数据还在');

  // 我们自己的表也确实是独立的
  const mine = await envShared.DB.prepare('SELECT COUNT(*) AS n FROM hsl_users').first();
  ok(mine.n >= 1, '我们的账号建在 hsl_users 里');
  const otherCount = await envShared.DB.prepare('SELECT COUNT(*) AS n FROM users').first();
  eq(otherCount.n, 1, '别人的 users 表还是只有 1 行');
}

{
  // 用一个全新的库，避免拿到前面被「登录成功自动升级」过的哈希
  const envFresh = makeEnv();
  await call('/api/auth/signup', {
    env: envFresh,
    body: { email: 'hash@example.com', password: 'hunter2hunter2', displayName: '哈希用户' },
  });

  const row = await envFresh.DB.prepare('SELECT password_hash FROM hsl_users ORDER BY id LIMIT 1').first();
  const parts = String(row.password_hash).split('$');
  eq(parts[0], 'pbkdf2', '哈希前缀 pbkdf2');
  eq(parts[1], 'sha256', '哈希算法 sha256');
  eq(Number(parts[2]), 60000, '注册用 6 万次迭代');
  ok(parts[3] && parts[3].length > 10, '有随机盐');
  ok(parts[4] && parts[4].length > 30, '有哈希值');

  // 相同密码两次注册，盐必须不同
  for (const email of ['salt1@example.com', 'salt2@example.com']) {
    await call('/api/auth/signup', {
      env: envFresh,
      body: { email, password: 'samepassword1', displayName: email.split('@')[0] },
    });
  }
  const salts = new Set();
  const rows = await envFresh.DB.prepare("SELECT password_hash FROM hsl_users WHERE email LIKE 'salt%'").all();
  for (const r of rows.results) salts.add(String(r.password_hash).split('$')[3]);
  eq(salts.size, 2, '相同密码得到不同盐（说明盐是随机的）');

  // 登录成功后，6 万次的哈希会被自动升级到 10 万次
  await envFresh.DB.prepare("UPDATE hsl_users SET status='active' WHERE email = ?").bind('hash@example.com').run();
  const login = await call('/api/auth/signin', { env: envFresh, body: { email: 'hash@example.com', password: 'hunter2hunter2' } });
  eq(login.status, 200, '登录成功');
  const upgraded = await envFresh.DB.prepare('SELECT password_hash FROM hsl_users WHERE email = ?').bind('hash@example.com').first();
  eq(Number(String(upgraded.password_hash).split('$')[2]), 100000, '登录后哈希自动升级到 10 万次');
}

/* ============================================================ */

console.log('\n[20] 头像上传的地址校验');
{
  const me = await call('/api/auth/me', { headers: authHeader(userToken) });
  ok(me.body.user, '当前有登录用户');

  // 1) 本站反代地址：接受，原样保存
  const direct = 'https://i.ibb.co/abc123/avatar.png';
  const proxy = '/api/image-proxy?url=' + encodeURIComponent(direct);
  const ok1 = await call('/api/auth/profile', {
    method: 'PATCH',
    headers: authHeader(userToken),
    body: { avatarUrl: proxy },
  });
  eq(ok1.status, 200, '接受本站反代地址');
  eq(ok1.body.user.avatarUrl, proxy, '反代地址原样保存');

  // 2) 裸的 i.ibb.co 直链：自动转成反代地址（不让浏览器直连）
  const ok2 = await call('/api/auth/profile', {
    method: 'PATCH',
    headers: authHeader(userToken),
    body: { avatarUrl: direct },
  });
  eq(ok2.status, 200, '接受 i.ibb.co 直链');
  ok(String(ok2.body.user.avatarUrl).indexOf('/api/image-proxy?url=') === 0, '直链被转成反代地址');

  // 3) 别人家的外链：拒绝（防止塞追踪像素 / 盗用图片）
  const bad1 = await call('/api/auth/profile', {
    method: 'PATCH',
    headers: authHeader(userToken),
    body: { avatarUrl: 'https://evil.example.com/track.gif' },
  });
  eq(bad1.status, 400, '拒绝任意外部 https 链接');

  // 4) 假装是反代、实际指向别的域名：拒绝
  const fake = '/api/image-proxy?url=' + encodeURIComponent('https://evil.example.com/x.png');
  const bad2 = await call('/api/auth/profile', {
    method: 'PATCH',
    headers: authHeader(userToken),
    body: { avatarUrl: fake },
  });
  eq(bad2.status, 400, '拒绝反代参数里塞非 i.ibb.co 域名');

  // 5) 站内相对路径：接受（兼容历史数据）
  const ok3 = await call('/api/auth/profile', {
    method: 'PATCH',
    headers: authHeader(userToken),
    body: { avatarUrl: './image/avatar.png' },
  });
  eq(ok3.status, 200, '接受站内相对路径');

  // 6) 移除头像
  const clear = await call('/api/auth/profile', {
    method: 'PATCH',
    headers: authHeader(userToken),
    body: { avatarUrl: '' },
  });
  eq(clear.status, 200, '可以清空头像');
  eq(clear.body.user.avatarUrl, '', '清空后 avatarUrl 是空串');

  // 7) 头像要能通过 /me 读回来（前端靠它渲染）
  await call('/api/auth/profile', {
    method: 'PATCH',
    headers: authHeader(userToken),
    body: { avatarUrl: proxy },
  });
  const back = await call('/api/auth/me', { headers: authHeader(userToken) });
  eq(back.body.user.avatarUrl, proxy, '/me 能读回头像地址');
}

restoreFetch();

console.log('\n' + '='.repeat(56));
console.log(`通过 ${passed} 项，失败 ${failed} 项`);
if (failed) {
  console.log('失败项：');
  for (const f of failures) console.log('  - ' + f);
  process.exit(1);
}
console.log('全部通过 ✅');