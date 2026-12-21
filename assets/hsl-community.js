/* ============================================================
 * 社区页面共用工具
 * ------------------------------------------------------------
 * 依赖 assets/hsl-account.js（提供 HSLAccount.request / authHeaders）
 *
 * 用法：
 *   <script src="./assets/hsl-account.js"></script>
 *   <script src="./assets/hsl-community.js"></script>
 *   <script>HSLCommunity.init({ apiBase: '...' });</script>
 *
 * 提供：
 *   HSLCommunity.init(cfg)          初始化（挂通知红点、图片灯箱）
 *   HSLCommunity.timeAgo(iso)       相对时间
 *   HSLCommunity.imgUrl(url)        相对路径 →  Worker 绝对地址
 *   HSLCommunity.esc(s)             HTML 转义
 *   HSLCommunity.avatar(u, cls)     生成头像 HTML
 *   HSLCommunity.toast(text, ok)    提示条
 *   HSLCommunity.pollNotify()       开始轮询未读数
 * ============================================================ */
(function (global) {
  'use strict';

  var C = {
    apiBase: '',
    inited: false,
    notifyTimer: null,
    lastCount: 0,
    onChange: [],
  };

  /* ---------------- 基础工具 ---------------- */

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /**
   * 图片地址在库里是 /api/image-proxy?... 这种相对路径（存在 Worker 上），
   * 但页面在 GitHub Pages —— 必须补上 Worker 域名，否则 404。
   */
  function imgUrl(url) {
    if (!url) return '';
    if (/^(https?:)?\/\//i.test(url) || /^data:/i.test(url)) return url;
    if (url.charAt(0) === '/') return C.apiBase + url;
    return url;
  }

  function timeAgo(iso) {
    if (!iso) return '';
    var t = new Date(String(iso).replace(' ', 'T'));
    if (isNaN(t.getTime())) return String(iso);
    var diff = (Date.now() - t.getTime()) / 1000;
    if (diff < 0) diff = 0;
    if (diff < 60) return '刚刚';
    if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
    if (diff < 86400) return Math.floor(diff / 3600) + ' 小时前';
    if (diff < 86400 * 30) return Math.floor(diff / 86400) + ' 天前';
    if (diff < 86400 * 365) return Math.floor(diff / (86400 * 30)) + ' 个月前';
    return Math.floor(diff / (86400 * 365)) + ' 年前';
  }

  function fullTime(iso) {
    if (!iso) return '';
    var t = new Date(String(iso).replace(' ', 'T'));
    if (isNaN(t.getTime())) return String(iso);
    var p = function (n) { return String(n).padStart(2, '0'); };
    return t.getFullYear() + '-' + p(t.getMonth() + 1) + '-' + p(t.getDate()) +
      ' ' + p(t.getHours()) + ':' + p(t.getMinutes());
  }

  /** 头像：有图用图，没图用首字母 */
  function avatar(u, cls) {
    u = u || {};
    var name = u.authorName || u.displayName || '?';
    var initial = String(name).slice(0, 1).toUpperCase();
    var c = 'c-avatar' + (cls ? ' ' + cls : '');
    if (u.avatarUrl) {
      return '<div class="' + c + '"><img src="' + esc(imgUrl(u.avatarUrl)) + '" alt="" loading="lazy"></div>';
    }
    return '<div class="' + c + '">' + esc(initial) + '</div>';
  }

  /* ---------------- 提示条 ---------------- */

  function toast(text, ok) {
    if (!text) return;
    var old = document.getElementById('c-toast');
    if (old) old.remove();
    var el = document.createElement('div');
    el.id = 'c-toast';
    el.textContent = text;
    el.style.cssText =
      'position:fixed;left:50%;top:24px;transform:translate(-50%,-16px);z-index:10001;' +
      'max-width:min(92vw,460px);padding:12px 20px;border-radius:12px;' +
      'font:14px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;' +
      'opacity:0;pointer-events:none;transition:opacity .3s ease,transform .3s cubic-bezier(.2,.9,.25,1);';
    if (ok === false) {
      el.style.color = '#fca5a5';
      el.style.background = 'rgba(40,16,20,.97)';
      el.style.border = '1px solid rgba(248,113,113,.5)';
    } else {
      el.style.color = '#6ee7b7';
      el.style.background = 'rgba(16,34,30,.97)';
      el.style.border = '1px solid rgba(52,211,153,.5)';
    }
    el.style.boxShadow = '0 16px 40px rgba(0,0,0,.45)';
    document.body.appendChild(el);
    requestAnimationFrame(function () {
      el.style.opacity = '1';
      el.style.transform = 'translate(-50%,0)';
    });
    setTimeout(function () {
      el.style.opacity = '0';
      el.style.transform = 'translate(-50%,-16px)';
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 320);
    }, 3200);
  }

  /* ---------------- 图片灯箱 ---------------- */

  function ensureLightbox() {
    if (document.getElementById('c-lightbox')) return;
    var box = document.createElement('div');
    box.id = 'c-lightbox';
    box.className = 'c-lightbox';
    box.innerHTML = '<img alt="">';
    box.addEventListener('click', function () { box.classList.remove('is-open'); });
    document.body.appendChild(box);

    document.addEventListener('click', function (e) {
      var img = e.target.closest ? e.target.closest('.c-post-imgs img') : null;
      if (!img) return;
      var lg = document.getElementById('c-lightbox');
      if (!lg) return;
      lg.querySelector('img').src = img.src;
      lg.classList.add('is-open');
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        var lg = document.getElementById('c-lightbox');
        if (lg) lg.classList.remove('is-open');
      }
    });
  }

  /* ---------------- 通知红点 ---------------- */

  /** 在页头放一个「消息」按钮，带未读数 */
  function mountNotifyButton(host) {
    if (!host) return;
    host.innerHTML =
      '<a class="c-btn" href="./notifications.html" id="c-notify-btn" style="position:relative">' +
        '🔔 消息<span class="c-badge" id="c-notify-badge" style="display:none;position:absolute;top:-6px;right:-6px">0</span>' +
      '</a>';
  }

  function refreshNotify() {
    if (!global.HSLAccount || !global.HSLAccount.current()) {
      var b = document.getElementById('c-notify-badge');
      if (b) b.style.display = 'none';
      return;
    }
    fetch(C.apiBase + '/api/notifications/count', {
      headers: HSLAccount.authHeaders(),
      cache: 'no-store',
    }).then(function (r) { return r.json(); }).then(function (j) {
      var badge = document.getElementById('c-notify-badge');
      if (!badge) return;
      var n = (j && j.count) || 0;
      if (n > 0) {
        badge.textContent = n > 99 ? '99+' : String(n);
        badge.style.display = '';
      } else {
        badge.style.display = 'none';
      }
      if (n > C.lastCount) {
        for (var i = 0; i < C.onChange.length; i++) {
          try { C.onChange[i](n); } catch (e) {}
        }
      }
      C.lastCount = n;
    }).catch(function () { /* 忽略 */ });
  }

  function pollNotify() {
    refreshNotify();
    if (C.notifyTimer) clearInterval(C.notifyTimer);
    // 60 秒查一次；页面切回来时也立刻查一次
    C.notifyTimer = setInterval(refreshNotify, 60000);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) refreshNotify();
    });
  }

  /* ---------------- 初始化 ---------------- */

  function init(cfg) {
    cfg = cfg || {};
    C.apiBase = String(
      cfg.apiBase || global.HSL_API_BASE || 'https://scenery.horizonsimlabs.dpdns.org'
    ).replace(/\/+$/, '');

    ensureLightbox();

    var host = document.getElementById(cfg.notifyHostId || 'c-notify-host');
    if (host) mountNotifyButton(host);

    if (C.inited) return;
    C.inited = true;
    pollNotify();
  }

  global.HSLCommunity = {
    init: init,
    esc: esc,
    imgUrl: imgUrl,
    timeAgo: timeAgo,
    fullTime: fullTime,
    avatar: avatar,
    toast: toast,
    refreshNotify: refreshNotify,
    onNotify: function (fn) { if (typeof fn === 'function') C.onChange.push(fn); },
    config: C,
  };
})(window);
