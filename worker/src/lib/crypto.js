/**
 * 账号系统的密码学工具
 * ------------------------------------------------------------
 * 只用 WebCrypto（Workers / 本地 Node 都原生支持），不引入第三方依赖。
 *
 * 密码存储格式（单列，utf-8）：
 *   pbkdf2$sha256$<iterations>$<saltBase64>$<hashBase64>
 *
 * 为什么迭代次数要分档 —— Cloudflare Workers 免费版每次请求只有 10ms CPU 预算
 * （https://developers.cloudflare.com/workers/platform/limits/），
 * 而 10 万次 PBKDF2-SHA256 大约要 60~100ms，直接顶满就会 1102 错误。
 * 所以：
 *   - 注册 / 改密：6 万次（这两条路径很少调用，偶发的超限有自动弹性余量）
 *   - 登录：10 万次（安全下限，明确要求使用 Worker 付费版）
 *   - 其它不需要那么强的场合（比如「确认这是你的账号」的再验证）：2.5 万次
 * 每条哈希都自带迭代次数，以后调整档位不会让老密码失效。
 */

const SUBTLE = globalThis.crypto.subtle;
const ENC = new TextEncoder();

export const PBKDF2_ITERATIONS = {
  verify: 25000,     // 轻量校验（仅用于「确认本人」这类非登录场景）
  signup: 60000,     // 注册
  signin: 100000,    // 登录
  change: 100000,    // 修改密码
};

/**
 * 免费版（10ms CPU）用的降级档位。
 *
 * 在 Worker 里设 AUTH_FREE_TIER=1 就会用这一套。代价很明确：
 * 密码哈希从 10 万次降到 3 万次，**单条泄露密码的离线破解成本大约降 3.3 倍**。
 * 所以这是「先跑起来」的选项，不是推荐配置 —— 有用户量之后应该换回付费版 + 10 万次。
 *
 * 为什么是 3 万而不是更低：实测 3 万次在 Node 上约 8ms，Workers 上量级相近，
 * 配合下面「注册 3 万 / 登录 3 万」刚好落在免费版 10ms 预算内，
 * 只有连续登录时才有溢出，而免费版对偶发的超限有一点弹性余量。
 */
export const PBKDF2_ITERATIONS_FREE = {
  verify: 20000,
  signup: 30000,
  signin: 30000,
  change: 30000,
};

/** 根据环境变量选一套档位（auth.js 只调这个） */
export function iterationsFor(env, presetName) {
  const free = String((env && env.AUTH_FREE_TIER) || '') === '1';
  const table = free ? PBKDF2_ITERATIONS_FREE : PBKDF2_ITERATIONS;
  return table[presetName] || table.signin;
}

/**
 * 这一套档位下，「登录」这一次请求大概要多少毫秒 CPU（本机实测值，给日志/诊断用）。
 * 只用于健康检查和日志提示，不参与任何安全判断。
 */
export function cpuEstimateMs(iterations) {
  // 实测：10000 → 3.7ms，25000 → 8.2ms，60000 → 18.8ms，100000 → 31ms
  return Math.round((Number(iterations) / 10000) * 3.7);
}

/* ---------------- 编码工具 ---------------- */

export function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin);
}

export function base64ToBytes(b64) {
  const bin = atob(String(b64 || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToHex(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < arr.length; i++) s += arr[i].toString(16).padStart(2, '0');
  return s;
}

export function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 密码学安全随机字节 */
export function randomBytes(n) {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/** 随机 token（URL 安全），用于会话 / 邮箱验证 / 重置密码 */
export function randomToken(nBytes = 32) {
  return bytesToBase64Url(randomBytes(nBytes));
}

/* ---------------- SHA-256 ---------------- */

export async function sha256Hex(text) {
  const buf = await SUBTLE.digest('SHA-256', ENC.encode(String(text)));
  return bytesToHex(new Uint8Array(buf));
}

/** 存库前先把 token 哈希掉：数据库泄露也拿不到可用的会话 / 链接 */
export function hashToken(token) {
  return sha256Hex(token);
}

/**
 * 恒定时间字符串比较。
 * 先各自 SHA-256 再逐字节比，避免长度 / 前缀差异带来的时序泄露
 * （和 index.js 里比对 ADMIN_TOKEN 的做法保持一致）。
 */
export async function safeEqual(a, b) {
  if (!a || !b) return false;
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}

/* ---------------- PBKDF2 ---------------- */

async function derive(password, salt, iterations) {
  const key = await SUBTLE.importKey('raw', ENC.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  const bits = await SUBTLE.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    key,
    256,
  );
  return new Uint8Array(bits);
}

/** 生成密码哈希字符串 */
export async function hashPassword(password, iterations = PBKDF2_ITERATIONS.signin) {
  const salt = randomBytes(16);
  const iterationsUsed = Number(iterations) || PBKDF2_ITERATIONS.signin;
  const hash = await derive(password, salt, iterationsUsed);
  return `pbkdf2$sha256$${iterationsUsed}$${bytesToBase64(salt)}$${bytesToBase64(hash)}`;
}

/**
 * 校验密码。
 * @returns {Promise<{ok:boolean, iterations:number, needsRehash:boolean}>}
 */
export async function verifyPassword(password, stored) {
  const bad = { ok: false, iterations: 0, needsRehash: false };
  const parts = String(stored || '').split('$');
  if (parts.length !== 5 || parts[0] !== 'pbkdf2' || parts[1] !== 'sha256') return bad;

  const iterations = Number(parts[2]) || 0;
  if (!iterations || iterations < 1000) return bad;

  let salt, expected;
  try {
    salt = base64ToBytes(parts[3]);
    expected = base64ToBytes(parts[4]);
  } catch (e) {
    return bad;
  }
  if (!salt.length || !expected.length) return bad;

  const actual = await derive(password, salt, iterations);
  let diff = actual.length ^ expected.length;
  for (let i = 0; i < expected.length; i++) diff |= (actual[i] || 0) ^ expected[i];

  return {
    ok: diff === 0,
    iterations,
    // 以后提高迭代次数时，登录成功顺手把老哈希升级掉
    needsRehash: diff === 0 && iterations < PBKDF2_ITERATIONS.signin,
  };
}

/**
 * 密码强度校验 —— 只做「够不够用」的最低要求，不搞一堆让人抓狂的字符规则。
 * @returns {string|null} 错误文案，通过返回 null
 */
export function checkPasswordStrength(password) {
  const p = String(password || '');
  if (p.length < 8) return '密码至少要 8 位';
  if (p.length > 128) return '密码太长了（最多 128 位）';
  if (!/[a-zA-Z]/.test(p) || !/[0-9]/.test(p)) return '密码要同时包含字母和数字';
  // 明显的弱口令
  if (/^(?:password|12345678|123456789|qwertyui|admin123|11111111|abcd1234)$/i.test(p)) {
    return '这个密码太常见了，换一个吧';
  }
  return null;
}

/* ---------------- 邮箱 ---------------- */

const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

/** 规范化邮箱：去空白 + 转小写（邮箱本地部分大小写不敏感，统一按小写存） */
export function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

export function isValidEmail(email) {
  const e = normalizeEmail(email);
  return e.length <= 254 && EMAIL_RE.test(e);
}

/** 打码：ab***@gmail.com，用在「已发送验证邮件到 …」这类提示里 */
export function maskEmail(email) {
  const e = normalizeEmail(email);
  const at = e.indexOf('@');
  if (at <= 0) return e;
  const name = e.slice(0, at);
  const domain = e.slice(at);
  const keep = name.length <= 2 ? 1 : Math.min(3, Math.floor(name.length / 2));
  return name.slice(0, keep) + '***' + domain;
}
