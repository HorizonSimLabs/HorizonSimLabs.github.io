/**
 * 共用 HTTP 小工具：CORS 头、JSON 响应、错误类型、取 IP。
 *
 * 注意：前端页面在 GitHub Pages（horizonsimlabs.dpdns.org），
 * 接口在 Worker（scenery.horizonsimlabs.dpdns.org），跨域 + 需要带 Cookie，
 * 所以下面这个 CORS 头是全站唯一的一份，index.js 也复用它，别各写一份。
 */

export const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Token, X-Auth-Token',
  'Access-Control-Max-Age': '86400',
};

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS,
    },
  });
}

export function text(body, status = 200, extraHeaders) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS,
      ...(extraHeaders || {}),
    },
  });
}

/** 业务错误：带上 HTTP 状态码，最外层 catch 会转成 { ok:false, error } */
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

/** Cloudflare 的真实客户端 IP（本地 dev 时退化） */
export function getIp(request) {
  return (
    request.headers.get('CF-Connecting-IP') ||
    (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim() ||
    'unknown'
  );
}

/** 读 JSON body，不是合法 JSON 时抛 400 */
export async function readJson(request) {
  try {
    return await request.json();
  } catch (e) {
    throw new HttpError(400, '请求体不是合法的 JSON');
  }
}

/** 去掉控制字符 + 首尾空白 */
export function cleanStr(value, max, label) {
  const s = String(value === null || value === undefined ? '' : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
  if (max && s.length > max) throw new HttpError(400, `${label}太长了（最多 ${max} 个字符）`);
  return s;
}
