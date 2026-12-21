/* ============================================================
 * HorizonSimLabs 图床上传公共模块
 * ------------------------------------------------------------
 * 职责（全部在前端完成，Worker 端会再校验一次）：
 *   1. 文件格式校验：只允许 jpg / jpeg / png / webp，靠「Magic Number（文件头魔数）」判定，
 *      不信 file.type、也不信扩展名（改扩展名的假图会被拦下）。
 *   2. 大小限制：≤ 5MB（Worker 端限 8MB，前端先拦，省一次无效请求）。
 *   3. 压缩：手机拍的图动辄 4MB+，超过 900KB 且是 jpg/png/webp 时用 canvas 等比压到 ≤ 900KB，
 *      尽量保住清晰度（长边上限 2400px，质量二分逼近）。压不动就原样上传，由大小校验兜底。
 *   4. 上传：FormData(file) → POST {API_BASE}/api/upload
 *   5. 返回 { url, thumb }，url 已经是 Worker 代理地址（不是 i.ibb.co 直链），国内可直接显示。
 *
 * 不依赖任何第三方库，所有页面共用。
 * ============================================================ */
(function (global) {
  'use strict';

  /* Worker 接口域名（和静态页面所在的 GitHub Pages 不是同一个主机） */
  var DEFAULT_API_BASE = 'https://scenery.horizonsimlabs.dpdns.org';

  /* ---------------- 配置 ---------------- */
  var CONFIG = {
    // 接口主机：Worker 的地址（和前端页面不是同一个域名！）
    //   前端页面  https://horizonsimlabs.dpdns.org  (GitHub Pages)
    //   Worker    https://scenery.horizonsimlabs.dpdns.org  ← 图片上传 + 反代都在这里
    // 优先级：window.HSL_API_BASE > DEFAULT_API_BASE > 同源
    apiBase: (global.HSL_API_BASE || DEFAULT_API_BASE || global.location.origin || '')
      .replace(/\/+$/, ''),
    maxBytes: 5 * 1024 * 1024,          // 硬上限 5MB
    compressOverBytes: 900 * 1024,      // 超过 900KB 就尝试压缩
    compressTargetBytes: 900 * 1024,    // 压缩目标
    maxEdge: 2400,                      // 长边上限（超过就缩）
    accept: ['image/jpeg', 'image/png', 'image/webp'],
    acceptExt: ['jpg', 'jpeg', 'png', 'webp'],
    // 上传接口成功后在本地缓存的映射：直链 → 代理地址（避免同一张图重复上传）
    cacheKey: 'hsl-img-proxy-map',
  };

  /* ---------------- 文件大小 / 文案 ---------------- */
  function fmtSize(bytes) {
    if (!bytes && bytes !== 0) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
    return (bytes / 1024 / 1024).toFixed(2) + ' MB';
  }

  function extOf(name) {
    var m = /\.([a-z0-9]+)$/i.exec(String(name || ''));
    return m ? m[1].toLowerCase() : '';
  }

  /* ---------------- 魔数校验（核心） ---------------- */
  /**
   * 读文件前 16 字节，按真实文件头判断类型。
   * 返回 'image/jpeg' | 'image/png' | 'image/webp' | null
   */
  async function sniffMime(file) {
    var head;
    try {
      head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    } catch (e) {
      return null;
    }
    if (head.length < 12) return null;

    // JPEG: FF D8 FF
    if (head[0] === 0xFF && head[1] === 0xD8 && head[2] === 0xFF) return 'image/jpeg';

    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4E && head[3] === 0x47 &&
        head[4] === 0x0D && head[5] === 0x0A && head[6] === 0x1A && head[7] === 0x0A) return 'image/png';

    // WEBP: "RIFF" .... "WEBP"
    var tag4 = String.fromCharCode(head[0], head[1], head[2], head[3]);
    var tag8 = String.fromCharCode(head[8], head[9], head[10], head[11]);

    // GIF: "GIF87a" / "GIF89a"（能识别、但不允许上传，只为给出更准确的提示）
    if (tag4 === 'GIF8') return 'image/gif';

    if (tag4 === 'RIFF' && tag8 === 'WEBP') return 'image/webp';

    return null;
  }

  /** 校验单个文件；通过返回 { ok, mime, ext }，失败返回 { ok:false, error } */
  async function validate(file) {
    if (!file) return { ok: false, error: '没有选择文件' };

    if (file.size > CONFIG.maxBytes) {
      return {
        ok: false,
        error: '图片太大了（' + fmtSize(file.size) + '），最多 ' + fmtSize(CONFIG.maxBytes) + '。请压缩后再传。',
      };
    }
    if (!file.size) return { ok: false, error: '这是个空文件，换一张图吧。' };

    var mime = await sniffMime(file);
    if (!mime) {
      return { ok: false, error: '这不是有效的图片（只支持 JPG / PNG / WebP）。改扩展名是不行的哦。' };
    }
    if (CONFIG.accept.indexOf(mime) < 0) {
      if (mime === 'image/gif') {
        return { ok: false, error: '不支持动图（GIF），请转成 JPG / PNG / WebP 后再传。' };
      }
      return { ok: false, error: '不支持的图片格式：' + mime + '，只支持 JPG / PNG / WebP。' };
    }

    var ext = extOf(file.name);
    if (ext && CONFIG.acceptExt.indexOf(ext) < 0) {
      return { ok: false, error: '文件扩展名 .' + ext + ' 不受支持，只支持 jpg / png / webp。' };
    }

    return { ok: true, mime: mime, ext: ext || (mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg') };
  }

  /* ---------------- 压缩（可选） ---------------- */
  function loadImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('图片解码失败，可能文件已损坏')); };
      img.src = url;
    });
  }

  function canvasToBlob(canvas, type, quality) {
    return new Promise(function (resolve) {
      if (canvas.toBlob) {
        canvas.toBlob(function (b) { resolve(b); }, type, quality);
      } else {
        resolve(null);
      }
    });
  }

  /**
   * 把图片压到目标体积以内。失败/压不动返回原文件。
   * @returns {Promise<File>}
   */
  async function compress(file, mime) {
    if (file.size <= CONFIG.compressOverBytes) return file;
    if (mime === 'image/webp' && typeof document.createElement('canvas').toBlob !== 'function') return file;

    var img;
    try { img = await loadImage(file); }
    catch (e) { return file; }

    var w = img.naturalWidth || img.width;
    var h = img.naturalHeight || img.height;
    if (!w || !h) return file;

    // 长边先限制到 maxEdge 以内
    var scale = Math.min(1, CONFIG.maxEdge / Math.max(w, h));
    var keepType = (mime === 'image/png') ? 'image/png' : (mime === 'image/webp' ? 'image/webp' : 'image/jpeg');
    // PNG 走质量参数意义不大，直接缩尺寸；JPEG/WebP 用质量二分
    var best = null;

    for (var pass = 0; pass < 2; pass++) {
      var cw = Math.round(w * scale);
      var ch = Math.round(h * scale);
      if (cw < 32 || ch < 32) break;

      var canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      var ctx = canvas.getContext('2d');
      if (!ctx) return file;
      // 深色底：PNG 透明区域不会变黑块
      if (keepType === 'image/jpeg') {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, cw, ch);
      }
      ctx.drawImage(img, 0, 0, cw, ch);

      if (keepType === 'image/png') {
        var pngBlob = await canvasToBlob(canvas, 'image/png', 1);
        if (pngBlob) best = pngBlob;
      } else {
        var lo = 0.45, hi = 0.92, pick = null;
        for (var i = 0; i < 6; i++) {
          var q = (lo + hi) / 2;
          var blob = await canvasToBlob(canvas, keepType, q);
          if (!blob) break;
          if (blob.size <= CONFIG.compressTargetBytes) { pick = blob; lo = q; }
          else { hi = q; }
        }
        if (!pick) pick = await canvasToBlob(canvas, keepType, 0.45);
        if (pick) best = pick;
      }

      if (best && best.size <= CONFIG.compressTargetBytes) break;
      scale *= 0.72; // 还没到目标体积，继续缩
    }

    if (!best || best.size >= file.size) return file;
    if (best.size > CONFIG.maxBytes) return file;

    var newExt = keepType === 'image/png' ? 'png' : keepType === 'image/webp' ? 'webp' : 'jpg';
    var baseName = String(file.name || 'image').replace(/\.[a-z0-9]+$/i, '');
    try {
      return new File([best], baseName + '.' + newExt, { type: keepType, lastModified: Date.now() });
    } catch (e) {
      best.name = baseName + '.' + newExt;
      return best;
    }
  }

  /* ---------------- 代理缓存 ---------------- */
  function readMap() {
    try { return JSON.parse(localStorage.getItem(CONFIG.cacheKey) || '{}') || {}; }
    catch (e) { return {}; }
  }

  function saveMap(map) {
    try {
      // 只留最近 200 条，别把 localStorage 撑爆
      var keys = Object.keys(map);
      if (keys.length > 200) keys.slice(0, keys.length - 200).forEach(function (k) { delete map[k]; });
      localStorage.setItem(CONFIG.cacheKey, JSON.stringify(map));
    } catch (e) { /* 隐私模式下会抛错，忽略 */ }
  }

  /** 已经传过的直链，直接拿本地缓存的代理地址 */
  function cachedProxy(directUrl) {
    var m = readMap();
    return m[directUrl] || '';
  }

  /* ---------------- 上传 ---------------- */
  /**
   * @param {File} file
   * @param {Object} [opts] { onProgress(text), skipCompress }
   * @returns {Promise<{url:string, thumb:string, direct:string}>} url/thumb 均为代理地址
   */
  async function upload(file, opts) {
    opts = opts || {};
    var say = opts.onProgress || function () {};

    var v = await validate(file);
    if (!v.ok) throw new UploadError(v.error, 'VALIDATE');

    var picked = file;
    if (!opts.skipCompress) {
      say('正在压缩…');
      picked = await compress(file, v.mime);
      if (picked.size > CONFIG.maxBytes) {
        throw new UploadError('压缩后仍有 ' + fmtSize(picked.size) + '，超过 ' + fmtSize(CONFIG.maxBytes) + ' 上限', 'VALIDATE');
      }
    }

    say('正在上传…');
    var fd = new FormData();
    fd.append('file', picked, picked.name || ('image.' + v.ext));

    var res;
    try {
      res = await fetch(CONFIG.apiBase + '/api/upload', {
        method: 'POST',
        body: fd,
        // 注意：绝对不要手动设置 Content-Type，FormData 会自动带 boundary
      });
    } catch (e) {
      throw new UploadError('网络错误：连不上上传服务，请检查网络后重试', 'NETWORK');
    }

    var body = null;
    try { body = await res.json(); } catch (e) { body = null; }

    if (!res.ok || !body || !body.ok) {
      var msg = (body && body.error) || ('上传失败（HTTP ' + res.status + '）');
      throw new UploadError(msg, res.status === 429 ? 'BUSY' : 'server', res.status);
    }

    var out = {
      url: body.url,           // 代理地址
      thumb: body.thumb || body.url,
      direct: body.direct || '',
      size: picked.size,
      mime: v.mime,
    };

    // 缓存直链 → 代理地址，下次同一张图免传
    if (out.direct && out.url) {
      var m = readMap();
      m[out.direct] = out.url;
      saveMap(m);
    }

    say('完成');
    return out;
  }

  /** 统一错误类型，方便调用方区分 */
  function UploadError(message, code, status) {
    var e = new Error(message);
    e.name = 'UploadError';
    e.code = code || 'ERROR';
    e.status = status || 0;
    return e;
  }

  /* ---------------- 绑定一个「选择图片」控件 ---------------- */
  /**
   * 把一个 <input type="file"> 变成「压缩 → 上传 → 回填」的一条龙控件。
   *
   * 用法：
   *   HSLAvatar.bind(fileInput, {
   *     onDone: function (r) { preview.src = r.thumb; hidden.value = r.url; },
   *     onError: function (e) { msg.textContent = e.message; }
   *   });
   *
   * @returns {{ clear: Function }}
   */
  function bind(input, handlers) {
    handlers = handlers || {};
    var onChange = async function () {
      var file = input.files && input.files[0];
      if (!file) return;
      var st = handlers.onState || function () {};
      try {
        st('reading');
        var r = await upload(file, {
          onProgress: function (t) { st(t); },
        });
        if (handlers.onDone) handlers.onDone(r);
      } catch (e) {
        if (handlers.onError) handlers.onError(e);
        else if (global.console) console.error(e);
      } finally {
        st('idle');
        // 允许重复选同一张图（否则第二次选同一文件不触发 change）
        try { input.value = ''; } catch (e2) {}
      }
    };
    input.addEventListener('change', onChange);
    return {
      clear: function () { try { input.value = ''; } catch (e) {} },
    };
  }

  global.HSLUpload = {
    CONFIG: CONFIG,
    sniffMime: sniffMime,
    validate: validate,
    compress: compress,
    upload: upload,
    bind: bind,
    cachedProxy: cachedProxy,
    fmtSize: fmtSize,
  };
})(window);
