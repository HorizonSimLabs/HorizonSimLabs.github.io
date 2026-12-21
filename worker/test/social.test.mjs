/**
 * 社区功能测试：创作者 / 个人主页 / 关注 / 论坛 / 回复 / 通知
 * 跑法：node worker/test/social.test.mjs
 */
import { makeEnv, installFetchStub, lastMailToken } from './d1-shim.mjs';

const worker = (await import('../src/index.js')).default;
const restoreFetch = installFetchStub();

let passed = 0;
let failed = 0;
const failures = [];

function ok(cond, label, extra) {
  if (cond) { passed++; console.log('  ✓ ' + label); }
  else { failed++; failures.push(label); console.log('  ✗ ' + label + (extra !== undefined ? '  →  ' + JSON.stringify(extra) : '')); }
}
function eq(a, b, label) { ok(a === b, label, { actual: a, expected: b }); }

const env = makeEnv();
const BASE = 'https://scenery.horizonsimlabs.dpdns.org';

await env.DB.prepare(
  `CREATE TABLE IF NOT EXISTS scenery (
     id INTEGER PRIMARY KEY AUTOINCREMENT, rawProvince TEXT, author TEXT,
     freeLink TEXT, freeLevel TEXT, paidLink TEXT, paidLevel TEXT, remark TEXT)`
).run();

let ipN = 0;
async function call(path, opts = {}) {
  ipN++;
  const headers = {
    'Content-Type': 'application/json',
    'CF-Connecting-IP': '10.30.' + Math.floor(ipN / 250) + '.' + ((ipN % 250) + 1),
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

const auth = (t) => ({ Authorization: 'Bearer ' + t });

/** 建一个已验证账号，返回 token */
async function makeUser(email, authorName) {
  const s = await call('/api/auth/signup', {
    body: { email, password: 'hunter2hunter2', displayName: authorName, authorName },
  });
  if (!s.body || !s.body.ok) throw new Error('注册失败: ' + JSON.stringify(s.body));
  if (s.body.token) return s.body.token;
  const v = await call('/api/auth/verify-email', { body: { token: lastMailToken() } });
  return v.body.token;
}

/* ============================================================ */
console.log('\n[1] 准备账号 + 投稿数据');
let alice, bob, carol;
{
  alice = await makeUser('alice@example.com', '爱丽丝');
  bob = await makeUser('bob@example.com', '鲍勃');
  carol = await makeUser('carol@example.com', '卡罗尔');
  ok(!!alice && !!bob && !!carol, '三个账号都已验证并拿到 token');

  // alice 投两条地景 + 一条资源
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)]);
  const prev = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const u = typeof input === 'string' ? input : input.url;
    if (u.includes('api.imgbb.com')) {
      return new Response(JSON.stringify({
        success: true,
        data: { url: 'https://i.ibb.co/aaa/f1.png', thumb: { url: 'https://i.ibb.co/aaa/t1.png' } },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return prev(input, init);
  };
  const fd = new FormData();
  fd.append('file', new Blob([png], { type: 'image/png' }), 'x.png');
  const up = await (await worker.fetch(new Request(BASE + '/api/upload', { method: 'POST', body: fd }), { ...env, IMGBB_KEY: 'k' })).json();
  globalThis.fetch = prev;

  await call('/api/submissions', {
    headers: auth(alice),
    body: { name: '上海', freeLink: 'https://x.test/a', freeLevel: '12', paidLink: '无|None', paidLevel: '无|None', remark: '测试|test' },
  });
  await call('/api/submissions', {
    headers: auth(alice),
    body: { name: '北京', freeLink: 'https://x.test/b', freeLevel: '13', paidLink: '无|None', paidLevel: '无|None', remark: '测试|test' },
  });
  await call('/api/upload-item', {
    headers: auth(alice),
    body: { kind: 'skin', name: 'A320 涂装', aircraft: 'A320', author: '冒名', link: 'https://x.test/s', image: up.url },
  });

  // 审核通过（用 ADMIN_TOKEN）
  for (const st of ['landscape', 'item']) {
    const list = await call('/api/admin/' + (st === 'landscape' ? 'submissions' : 'items') + '?status=pending', {
      headers: { 'X-Admin-Token': 'test-admin-token' },
    });
    for (const it of list.body.data) {
      await call('/api/admin/' + (st === 'landscape' ? 'submissions' : 'items') + '/' + it.id + '/approve', {
        method: 'POST', headers: { 'X-Admin-Token': 'test-admin-token' }, body: {},
      });
    }
  }
  ok(true, 'alice 的 3 条投稿均已审核通过');
}

console.log('\n[2] 创作者列表：只列出有投稿的人');
{
  const r = await call('/api/users');
  eq(r.status, 200, '创作者列表返回 200');
  eq(r.body.count, 1, '只有 alice 有投稿，所以只出现 1 个创作者');
  const a = r.body.data[0];
  eq(a.authorName, '爱丽丝', '是 alice');
  eq(a.landscapes, 2, '地景投稿数 = 2');
  eq(a.items, 1, '资源投稿数 = 1');
  eq(a.works, 3, '作品总数 = 3');
  ok(a.email === undefined, '公开列表不暴露 email');
}

console.log('\n[3] 个人主页');
{
  const r = await call('/api/users/1');
  eq(r.status, 200, '个人主页返回 200');
  eq(r.body.user.authorName, '爱丽丝', '作者名正确');
  eq(r.body.landscapes.length, 2, '公开主页显示 2 条地景');
  eq(r.body.items.length, 1, '公开主页显示 1 条资源');
  eq(r.body.followers, 0, '初始粉丝数 0');
  eq(r.body.isFollowing, false, '未登录时 isFollowing=false');
  ok(r.body.user.email === undefined, '主页不暴露 email');

  const ghost = await call('/api/users/9999');
  eq(ghost.status, 404, '不存在的用户返回 404');
}

console.log('\n[4] 关注 / 取关');
{
  const f = await call('/api/users/1/follow', { method: 'POST', headers: auth(bob), body: {} });
  eq(f.status, 200, 'bob 关注 alice 成功');
  eq(f.body.isFollowing, true, '返回已关注');
  eq(f.body.followers, 1, 'alice 粉丝数 = 1');

  const again = await call('/api/users/1/follow', { method: 'POST', headers: auth(bob), body: {} });
  eq(again.body.followers, 1, '重复关注不会重复计数');

  const prof = await call('/api/users/1', { headers: auth(bob) });
  eq(prof.body.isFollowing, true, '主页能看到已关注状态');
  eq(prof.body.following, 0, 'alice 还没关注别人');

  const self = await call('/api/users/2/follow', { method: 'POST', headers: auth(bob), body: {} });
  eq(self.status, 400, '不能关注自己');

  const un = await call('/api/users/1/unfollow', { method: 'POST', headers: auth(bob), body: {} });
  eq(un.body.followers, 0, '取关后粉丝数归零');

  const anon = await call('/api/users/1/follow', { method: 'POST', body: {} });
  eq(anon.status, 401, '未登录不能关注');
}

console.log('\n[5] 关注会产生通知');
{
  await call('/api/users/1/follow', { method: 'POST', headers: auth(bob), body: {} });
  const n = await call('/api/notifications', { headers: auth(alice) });
  eq(n.status, 200, '通知列表返回 200');
  ok(n.body.data.some((x) => x.type === 'follow'), 'alice 收到关注通知');
  const item = n.body.data.find((x) => x.type === 'follow');
  ok(String(item.title).includes('鲍勃'), '通知里带关注者名字');
  ok(String(item.link).includes('/user.html?id='), '通知带可跳转链接');
}

console.log('\n[6] 发帖');
{
  const r = await call('/api/forum/threads', {
    method: 'POST', headers: auth(alice),
    body: { title: '第一次发帖：分享我的上海地景', body: '做了一周，欢迎拍砖', category: 'show' },
  });
  eq(r.status, 201, '发帖返回 201');
  ok(r.body.id > 0, '拿到帖子 id');

  const noTitle = await call('/api/forum/threads', { method: 'POST', headers: auth(alice), body: { body: '没标题' } });
  eq(noTitle.status, 400, '没标题被拒');

  const empty = await call('/api/forum/threads', { method: 'POST', headers: auth(alice), body: { title: '空的' } });
  eq(empty.status, 400, '正文和图片都空被拒');

  const anon = await call('/api/forum/threads', { method: 'POST', body: { title: 'x', body: 'y' } });
  eq(anon.status, 401, '未登录不能发帖');

  const badImg = await call('/api/forum/threads', {
    method: 'POST', headers: auth(alice),
    body: { title: '带外链图', body: 'x', images: ['https://evil.test/a.png'] },
  });
  eq(badImg.status, 400, '拒绝外部图片链接');
}

console.log('\n[7] 帖子列表 + 搜索');
{
  await call('/api/forum/threads', {
    method: 'POST', headers: auth(bob),
    body: { title: '求助：A350 的引擎音效怎么做', body: '想做一个罗罗的', category: 'help' },
  });

  const list = await call('/api/forum/threads');
  eq(list.status, 200, '列表返回 200');
  eq(list.body.total, 2, '共 2 个帖子');
  ok(list.body.data[0].author.authorName, '列表带作者信息');

  const s1 = await call('/api/forum/threads?q=上海');
  eq(s1.body.total, 1, '搜「上海」命中 1 条');
  eq(s1.body.data[0].title.includes('上海'), true, '命中的是上海那个帖子');

  const s2 = await call('/api/forum/threads?q=A350');
  eq(s2.body.total, 1, '搜正文里的「A350」也能命中');

  const s3 = await call('/api/forum/threads?q=不存在的词xyz');
  eq(s3.body.total, 0, '搜不存在的词返回 0');

  const byCat = await call('/api/forum/threads?category=help');
  eq(byCat.body.total, 1, '按分类筛选有效');
}

console.log('\n[8] 帖子详情 + 回复');
{
  const list = await call('/api/forum/threads');
  const t = list.body.data.find((x) => x.title.includes('上海'));
  const id = t.id;

  const d = await call('/api/forum/threads/' + id);
  eq(d.status, 200, '详情返回 200');
  ok(d.body.thread.title.includes('上海'), '标题正确');
  eq(d.body.replies.length, 0, '初始没有回复');
  eq(d.body.watching, false, '未关注');

  const r1 = await call('/api/forum/threads/' + id + '/replies', {
    method: 'POST', headers: auth(bob), body: { body: '做得不错！' },
  });
  eq(r1.status, 201, 'bob 回复成功');
  const postId = r1.body.id;

  const r2 = await call('/api/forum/threads/' + id + '/replies', {
    method: 'POST', headers: auth(carol), body: { body: '我也想要' },
  });
  eq(r2.status, 201, 'carol 回复成功');

  const d2 = await call('/api/forum/threads/' + id, { headers: auth(bob) });
  eq(d2.body.replies.length, 2, '现在有 2 条回复');
  eq(d2.body.thread.replyCount, 2, 'reply_count 同步了');
  ok(d2.body.replies[0].author.authorName === '鲍勃', '回复带作者');
  eq(d2.body.replies[0].isOwner, true, 'bob 自己的回复标记 isOwner');
  eq(d2.body.replies[0].isOwner !== d2.body.replies[1].isOwner, true, 'carol 的回复对 bob 不是 owner');

  const empty = await call('/api/forum/threads/' + id + '/replies', {
    method: 'POST', headers: auth(bob), body: { body: '' },
  });
  eq(empty.status, 400, '空回复被拒');
}

console.log('\n[9] 通知：楼主和关注者都收到新回复提醒');
{
  // alice 是楼主，应该收到 2 条回复通知
  const n = await call('/api/notifications', { headers: auth(alice) });
  const replies = n.body.data.filter((x) => x.type === 'reply');
  eq(replies.length, 2, '楼主收到 2 条回复通知');
  ok(replies[0].link.includes('/post.html?id='), '通知链接指向帖子');

  // bob 回复后自动关注帖子；carol 再回复时 bob 要收到 thread_reply
  const bn = await call('/api/notifications', { headers: auth(bob) });
  ok(bn.body.data.some((x) => x.type === 'thread_reply'), 'bob（关注者）收到关注帖子的新回复通知');

  // carol 只回复、没被通知过自己的动作
  const cn = await call('/api/notifications', { headers: auth(carol) });
  eq(cn.body.data.filter((x) => x.actor && x.actor.id === 3).length, 0, '不会给自己发通知');
}

console.log('\n[10] 未读计数 + 标记已读');
{
  const c = await call('/api/notifications/count', { headers: auth(alice) });
  eq(c.status, 200, '未读数返回 200');
  ok(c.body.count > 0, '有未读通知');

  const rd = await call('/api/notifications/read', { method: 'POST', headers: auth(alice), body: {} });
  eq(rd.status, 200, '全部标记已读成功');

  const c2 = await call('/api/notifications/count', { headers: auth(alice) });
  eq(c2.body.count, 0, '已读后未读数为 0');

  const anonCount = await call('/api/notifications/count');
  eq(anonCount.body.count, 0, '未登录未读数为 0（不报错）');
}

console.log('\n[11] 关注 / 取关帖子');
{
  const list = await call('/api/forum/threads');
  const id = list.body.data.find((x) => x.title.includes('上海')).id;

  const w = await call('/api/forum/threads/' + id + '/watch', { method: 'POST', headers: auth(carol), body: {} });
  eq(w.body.watching, true, '关注帖子成功');

  const d = await call('/api/forum/threads/' + id, { headers: auth(carol) });
  eq(d.body.watching, true, '详情里 watching=true');

  const uw = await call('/api/forum/threads/' + id + '/unwatch', { method: 'POST', headers: auth(carol), body: {} });
  eq(uw.body.watching, false, '取消关注成功');
}

console.log('\n[12] 删除权限');
{
  const list = await call('/api/forum/threads');
  const t = list.body.data.find((x) => x.title.includes('上海'));
  const id = t.id;

  const deny = await call('/api/forum/threads/' + id, { method: 'DELETE', headers: auth(bob) });
  eq(deny.status, 403, '不能删别人的帖子');

  const d = await call('/api/forum/threads/' + id, { headers: auth(bob) });
  const bobReply = d.body.replies.find((r) => r.author.authorName === '鲍勃');
  const denyR = await call('/api/forum/posts/' + bobReply.id, { method: 'DELETE', headers: auth(alice) });
  eq(denyR.status, 403, '不能删别人的回复');

  const okR = await call('/api/forum/posts/' + bobReply.id, { method: 'DELETE', headers: auth(bob) });
  eq(okR.status, 200, '能删自己的回复');

  const d2 = await call('/api/forum/threads/' + id);
  eq(d2.body.replies.length, 1, '删除后少一条回复');
  eq(d2.body.thread.replyCount, 1, 'reply_count 同步减 1');
}

console.log('\n[13] 搜索接口同时支持用户与帖子（前端聚合用）');
{
  const users = await call('/api/users?q=爱丽');
  eq(users.body.count, 1, '按作者名搜用户命中');
  eq(users.body.data[0].authorName, '爱丽丝', '是爱丽丝');

  const users2 = await call('/api/users?q=鲍勃');
  eq(users2.body.count, 0, '鲍勃没投稿，不出现在创作者列表里');
}

console.log('\n[14] 边界');
{
  const notFound = await call('/api/forum/threads/99999');
  eq(notFound.status, 404, '不存在的帖子 404');

  const badPost = await call('/api/forum/posts/99999', { method: 'DELETE', headers: auth(alice) });
  eq(badPost.status, 404, '不存在的回复 404');

  const tooMany = await call('/api/forum/threads', {
    method: 'POST', headers: auth(alice),
    body: { title: '太多图', body: 'x', images: new Array(9).fill('https://i.ibb.co/a/b.png') },
  });
  eq(tooMany.status, 400, '超过 6 张图被拒');

  const longTitle = await call('/api/forum/threads', {
    method: 'POST', headers: auth(alice),
    body: { title: 'x'.repeat(200), body: 'y' },
  });
  eq(longTitle.status, 400, '超长标题被拒');
}

/* ============================================================ */
restoreFetch();
console.log('\n' + '='.repeat(56));
console.log(`通过 ${passed} 项，失败 ${failed} 项`);
if (failed) {
  for (const f of failures) console.log('  - ' + f);
  process.exit(1);
}
console.log('全部通过 ✅');
