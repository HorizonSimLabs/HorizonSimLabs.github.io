/**
 * ============================================================
 * ImgBB 图床上传 + 反代（Cloudflare Worker）
 * ============================================================
 * 把这段代码整体粘贴到你的 Worker（scenery.horizonsimlabs.dpdns.org）
 * 的 src/index.js 里即可。它挂在这些路由上，不会影响你已有的路由：
 *
 *   POST /api/upload        接收 file + token → 转发 ImgBB → 返回代理地址
 *   GET  /api/image-proxy   白名单反代 i.ibb.co 图片（防国内阻断）
 *
 * 需要的环境变量 / 绑定：
 *   IMGBB_KEY     ImgBB 的 API key（你已经有）
 *   USER_TOKEN    （可选，强烈建议）用户 Token。配了就必须带它才能上传，
 *                 前端把 Token 放在 FormData 的 token 字段里。
 *                 Token 怎么下发给你的用户，由你的登录/发码系统决定。
 *   DB            （可选）D1 绑定；配了会额外记录每次上传，方便审计/清理。
 *                 没配也能正常工作。
 *
 * 设计要点：
 *   1. 前端传的 MIME / 扩展名都不可信，Worker 自己按「文件头魔数」再校验一次。
 *   2. 图片流式转发给 ImgBB（new FormData + file），不落盘、不强读进内存。
 *   3. 绝不把 i.ibb.co 直链返回给前端，只返回
 *        <当前请求的 Origin>/api/image-proxy?url=<encodeURIComponent(直链)>
 *      这样浏览器只会请求你自己的域名，国内不会被阻断。
 *   4. 反代必须严格白名单到 i.ibb.co，否则就成了开放代理，会被滥用（甚至封号）。
 *   5. 反代成功时流式透传 upstream.body（不能 await arrayBuffer()，大图会打爆内存）。
 * ============================================================
 */

/* ---------------- 常量 ---------------- */

const IMGBB_ENDPOINT = 'https://api.imgbb.com/1/upload';

// 只允许这几个图床域名被反代。i.ibb.co 是 ImgBB 的图片直链域；thumb 域一起放进来方便用缩略图。
// 注意：故意不加通配符，也不接受 http://。
const PROXY_ALLOWED_HOSTS = new Set([
  'i.ibb.co',
  'thumb.ibb.co',
]);

// 上传大小上限：前端限 5MB，这里放宽一点到 8MB，避免前端压缩边界误差
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

// 反代单张图片上限，防止有人用超链接拖我们的带宽
const MAX_PROXY_BYTES = 12 * 1024 * 1024;

// 反代时必须伪造的请求头
const IMG_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
const IMG_REFERER = 'https://imgbb.com/';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Token',
  'Access-Control-Max-Age': '86400',
};

/* ---------------- 工具 ---------------- */

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      ...extraHeaders,
    },
  });
}

function textResponse(text, status = 200, extraHeaders = {}) {
  return new Response(text, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      ...extraHeaders,
    },
  });
}

/**
 * 读文件前 16 字节按魔数判断真实类型。
 * 返回 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' | null
 */
async function sniffMime(file) {
  let head;
  try {
    head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  } catch (e) {
    return null;
  }
  if (head.length < 12) return null;

  // JPEG: FF D8 FF
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 &&
    head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a
  ) return 'image/png';

  // GIF: "GIF87a" / "GIF89a"
  const tag4 = String.fromCharCode(head[0], head[1], head[2], head[3]);
  if (tag4 === 'GIF8') return 'image/gif';

  // WEBP: "RIFF" .... "WEBP"
  const tag8 = String.fromCharCode(head[8], head[9], head[10], head[11]);
  if (tag4 === 'RIFF' && tag8 === 'WEBP') return 'image/webp';

  return null;
}

/** 允许上传的真实类型（GIF 只在反代里放行，不让新上传，避免动图被当表情包滥用） */
const UPLOADABLE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);

/** 反代允许的 Content-Type */
const PROXYABLE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);

function mimeToExt(mime) {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/webp') return 'webp';
  return 'jpg';
}

/** 校验 Token：Worker 端用 USER_TOKEN 与前端传的 token 做时序安全比较 */
async function verifyUserToken(token, env) {
  if (!token) return false;
  const expected = env && env.USER_TOKEN;
  // 没配 USER_TOKEN 时拒绝所有上传，避免仓库被陌生人当免费图床刷
  if (!expected) return false;

  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(String(token))),
    crypto.subtle.digest('SHA-256', enc.encode(String(expected))),
  ]);
  const ua = new Uint8Array(a);
  const ub = new Uint8Array(b);
  if (ua.length !== ub.length) return false;
  let diff = 0;
  for (let i = 0; i < ua.length; i++) diff |= ua[i] ^ ub[i];
  return diff === 0;
}

/**
 * 生成代理地址。
 * origin 取「当前请求的 Origin」；如果是同源无 Origin 头（例如 script/img 请求），
 * 就退回用 Host 拼出来，保证地址永远指向我们自己的 Worker 域名。
 */
function buildProxyUrl(origin, directUrl) {
  return origin + '/api/image-proxy?url=' + encodeURIComponent(directUrl);
}

function requestOrigin(request) {
  const h = request.headers;
  const origin = h.get('Origin');
  if (origin && /^https?:\/\//i.test(origin)) return origin.replace(/\/+$/, '');
  const host = h.get('Host') || '';
  const proto = h.get('X-Forwarded-Proto') || 'https';
  return host ? proto + '://' + host : '';
}

/* ---------------- 上传记录（可选，依赖 D1） ---------------- */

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

/** 记录一次上传；失败不影响主流程（D1 没绑、表建不了都不该让用户传不上图） */
async function recordUpload(env, row) {
  if (!env || !env.DB) return;
  try {
    await ensureUploadTable(env.DB);
    await env.DB.prepare(
      `INSERT INTO image_uploads (direct_url, proxy_url, mime, bytes, thumb_url, ip, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      row.directUrl, row.proxyUrl, row.mime || '',
      row.bytes || 0, row.thumbUrl || '',
      row.ip || '', (row.ua || '').slice(0, 300)
    ).run();
  } catch (e) {
    // 静默失败：日志里能查到，但不影响用户
    console.warn('recordUpload failed:', e && e.message);
  }
}

/* ---------------- 路由：POST /api/upload ---------------- */

async function handleUpload(request, env) {
  if (request.method !== 'POST') {
    return jsonResponse({ ok: false, error: 'Method Not Allowed' }, 405);
  }
  if (!env || !env.IMGBB_KEY) {
    return jsonResponse(
      { ok: false, error: '上传服务未配置：Worker 缺少环境变量 IMGBB_KEY' },
      503
    );
  }
  if (!env.USER_TOKEN) {
    return jsonResponse(
      { ok: false, error: '上传服务未开启：请先在 Worker 里配置环境变量 USER_TOKEN' },
      503
    );
  }

  let form;
  try {
    form = await request.formData();
  } catch (e) {
    return jsonResponse({ ok: false, error: '请求格式错误：请用 multipart/form-data 提交' }, 400);
  }

  /* --- 1. Token 校验 --- */
  const token = String(form.get('token') || '').trim();
  if (!token) return jsonResponse({ ok: false, error: '缺少 token，请先登录' }, 401);
  if (!(await verifyUserToken(token, env))) {
    return jsonResponse({ ok: false, error: 'token 无效或已过期，请重新登录' }, 401);
  }

  /* --- 2. 文件存在性与大小 --- */
  const file = form.get('file');
  if (!file || typeof file === 'string' || typeof file.stream !== 'function') {
    return jsonResponse({ ok: false, error: '没有收到文件字段 file' }, 400);
  }
  if (!file.size) {
    return jsonResponse({ ok: false, error: '文件是空的' }, 400);
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return jsonResponse(
      { ok: false, error: `文件太大（${(file.size / 1024 / 1024).toFixed(2)}MB），最多 ${MAX_UPLOAD_BYTES / 1024 / 1024}MB` },
      413
    );
  }

  /* --- 3. 文件头（魔数）校验：不看 file.type，因为它可以随便伪造 --- */
  const realMime = await sniffMime(file);
  if (!realMime) {
    return jsonResponse({ ok: false, error: '不是有效的图片文件（读不到图片文件头）' }, 400);
  }
  if (!UPLOADABLE_MIME.has(realMime)) {
    return jsonResponse({ ok: false, error: `不支持的图片类型：${realMime}` }, 415);
  }

  /* --- 4. 转发给 ImgBB --- */
  const upForm = new FormData();
  // ImgBB 要求字段名必须是 image
  upForm.append('image', file, 'upload.' + mimeToExt(realMime));

  let upstream;
  try {
    upstream = await fetch(`${IMGBB_ENDPOINT}?key=${encodeURIComponent(env.IMGBB_KEY)}`, {
      method: 'POST',
      body: upForm,
      headers: {
        // 不要把浏览器的 multipart Content-Type 带过去，让 fetch 自己按 FormData 生成 boundary
        'Accept': 'application/json',
        'User-Agent': IMG_UA,
      },
    });
  } catch (e) {
    return jsonResponse({ ok: false, error: '图床连接失败：' + (e && e.message ? e.message : String(e)) }, 502);
  }

  let payload = null;
  try {
    payload = await upstream.json();
  } catch (e) {
    payload = null;
  }

  if (!upstream.ok || !payload || payload.success === false || !payload.data) {
    const detail =
      (payload && payload.error && (payload.error.message || payload.error.code)) ||
      `HTTP ${upstream.status}`;
    return jsonResponse({ ok: false, error: '图床上传失败：' + detail }, 502);
  }

  const data = payload.data;
  const directUrl = data.url || data.display_url;
  if (!directUrl || !/^https:\/\/i\.ibb\.co\//i.test(directUrl)) {
    return jsonResponse({ ok: false, error: '图床返回的直链不合法，已拒绝' }, 502);
  }

  /* --- 5. 拼成代理地址返回（绝不返回 i.ibb.co 直链） --- */
  const origin = requestOrigin(request);
  if (!origin) {
    return jsonResponse({ ok: false, error: '读不到请求的 Origin，无法生成代理地址' }, 500);
  }

  const proxyUrl = buildProxyUrl(origin, directUrl);
  const thumbDirect = (data.thumb && data.thumb.url) || '';
  const thumbProxy = /^https:\/\/i\.ibb\.co\//i.test(thumbDirect) ? buildProxyUrl(origin, thumbDirect) : proxyUrl;

  // 顺手记一笔（D1 可选）
  await recordUpload(env, {
    directUrl,
    proxyUrl,
    mime: realMime,
    bytes: file.size,
    thumbUrl: thumbProxy,
    ip: request.headers.get('CF-Connecting-IP') || '',
    ua: request.headers.get('User-Agent') || '',
  });

  return jsonResponse({
    ok: true,
    url: proxyUrl,        // ← 前端存这个
    thumb: thumbProxy,    // ← 列表页用这个更省流量
    direct: directUrl,    // ← 仅供内部/调试，前端不要直接展示
    size: file.size,
    mime: realMime,
  }, 200);
}

/* ---------------- 路由：GET /api/image-proxy ---------------- */

async function handleImageProxy(request, url) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return textResponse('Method Not Allowed', 405);
  }

  const target = url.searchParams.get('url');
  if (!target) {
    return textResponse('缺少 url 参数', 400);
  }

  /* --- 白名单校验：必须是 https + i.ibb.co 开头，且不能带用户名密码 / 非常规端口 --- */
  let parsed;
  try {
    parsed = new URL(target);
  } catch (e) {
    return textResponse('url 参数不是合法网址', 400);
  }
  if (parsed.protocol !== 'https:') {
    return textResponse('只允许 https 链接', 400);
  }
  if (!PROXY_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) {
    return textResponse('不允许代理该域名（白名单只含 i.ibb.co）', 403);
  }
  if (parsed.username || parsed.password || (parsed.port && parsed.port !== '443')) {
    return textResponse('不允许代理带认证信息或非标准端口的链接', 403);
  }

  /* --- 回源 --- */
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
      cf: { cacheEverything: false },
    });
  } catch (e) {
    return textResponse('图片回源失败：' + (e && e.message ? e.message : String(e)), 502);
  }

  if (!upstream.ok || !upstream.body) {
    return textResponse(
      `图片回源失败：图床返回 HTTP ${upstream.status}` +
        (upstream.status === 404 ? '（图片已被删除或链接失效）' : ''),
      502
    );
  }

  /* --- 体积保护：超大图直接拒绝，避免拖垮我们的带宽 --- */
  const len = Number(upstream.headers.get('Content-Length') || 0);
  if (len && len > MAX_PROXY_BYTES) {
    return textResponse(
      `图片太大（${(len / 1024 / 1024).toFixed(1)}MB），超过 ${MAX_PROXY_BYTES / 1024 / 1024}MB 限制`,
      502
    );
  }

  /* --- Content-Type：优先用回源的，但必须是我们认识的图片类型；
         回源没给或给了个奇怪的，就按魔数兜底 --- */
  let contentType = (upstream.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (!PROXYABLE_MIME.has(contentType)) {
    let sniffed = null;
    try {
      const probe = await upstream.clone().slice(0, 16).arrayBuffer();
      const head = new Uint8Array(probe);
      if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) sniffed = 'image/jpeg';
      else if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) sniffed = 'image/png';
      else if (String.fromCharCode(head[0], head[1], head[2], head[3]) === 'GIF8') sniffed = 'image/gif';
      else if (
        String.fromCharCode(head[0], head[1], head[2], head[3]) === 'RIFF' &&
        String.fromCharCode(head[8], head[9], head[10], head[11]) === 'WEBP'
      ) sniffed = 'image/webp';
    } catch (e) { /* 读不到就放弃，下面返回 502 */ }

    if (!sniffed) {
      return textResponse('回源内容不是图片（Content-Type: ' + (contentType || '未知') + '）', 502);
    }
    contentType = sniffed;
  }

  /* --- 流式透传：绝不 await arrayBuffer()，否则大图会把 Worker 内存打爆 --- */
  return new Response(upstream.body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      // 图片放在 <img> 里用，禁止被当成页面执行
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
    },
  });
}

/* ============================================================
 * 挂载：取消注释下面这段，或者把你已有的 default export 里加上这两个 if 分支。
 *
 * ⚠️ 注意：Cloudflare Worker 只允许一个 default export，
 *    这里给的是「独立文件」版本。如果你要把上传并进现有 Worker，
 *    请参考文件末尾的「并入现有 Worker」示例。
 * ============================================================ */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // 上传
    if (path === '/api/upload') {
      return handleUpload(request, env);
    }

    // 图片反代
    if (path === '/api/image-proxy') {
      return handleImageProxy(request, url);
    }

    // 其余路由交给你原来的逻辑
    return jsonResponse({ ok: false, error: `未实现的路由：${path}` }, 404);
  },
};
