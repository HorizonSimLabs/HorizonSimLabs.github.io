/* ============================================================
 * HorizonSimLabs 账号模块（全站共用）
 * ------------------------------------------------------------
 * 一个文件搞定：登录状态维护 + 右上角用户栏 + 登录/注册/忘记密码弹窗。
 *
 * 用法（任意页面，放在 </body> 前）：
 *   <script src="./assets/hsl-account.js"></script>
 *   <script>HSLAccount.init({ apiBase: 'https://scenery.horizonsimlabs.dpdns.org' });</script>
 *
 * 暴露的接口：
 *   HSLAccount.init(cfg)          注入用户栏 / 弹窗，自动检查登录状态
 *   HSLAccount.current()          当前用户对象，未登录返回 null
 *   HSLAccount.token()           当前会话 token（没登录返回 ''）
 *   HSLAccount.authHeaders()     返回 { Authorization: 'Bearer ...' } 或 {}
 *   HSLAccount.requireLogin(cb)  需要登录的操作：已登录直接 cb(user)，否则弹登录框
 *   HSLAccount.open('signin'|'signup'|'forgot')  手动打开某个弹窗
 *   HSLAccount.onChange(fn)      登录状态变化时回调
 *   HSLAccount.logout()
 *
 * 会话存 localStorage；token 失效（401）会自动清掉并刷新用户栏。
 * ============================================================ */
(function (global) {
  'use strict';

  var DEFAULT_API = 'https://scenery.horizonsimlabs.dpdns.org';
  var TOKEN_KEY = 'hsl-auth-token';
  var USER_KEY = 'hsl-auth-user';

  var S = {
    apiBase: DEFAULT_API,
    user: null,
    token: '',
    inited: false,
    listeners: [],
  };

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /**
   * 头像地址在库里是相对路径（/api/image-proxy?url=...），存在 Worker 上；
   * 但页面在 GitHub Pages（另一个域名）。直接塞进 <img src> 会去 Pages 找，结果 404。
   * 所以渲染前要补上 Worker 的域名。
   */
  function absUrl(url) {
    if (!url) return '';
    if (/^(https?:)?\/\//i.test(url) || /^data:/i.test(url)) return url;
    if (url.charAt(0) === '/') return S.apiBase + url;
    return url;   // ./image/xxx.png 这种站内相对路径保持原样
  }

  /* ---------------- 存储 ---------------- */

  function readToken() {
    try { return localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; }
  }

  function saveToken(t) {
    S.token = t || '';
    try {
      if (t) localStorage.setItem(TOKEN_KEY, t);
      else localStorage.removeItem(TOKEN_KEY);
    } catch (e) {}
  }

  function readCachedUser() {
    try {
      var raw = localStorage.getItem(USER_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function saveUser(u) {
    S.user = u || null;
    try {
      if (u) localStorage.setItem(USER_KEY, JSON.stringify(u));
      else localStorage.removeItem(USER_KEY);
    } catch (e) {}
  }

  /* ---------------- 请求 ---------------- */

  function request(path, opts) {
    opts = opts || {};
    var headers = { 'Content-Type': 'application/json' };
    if (S.token) headers.Authorization = 'Bearer ' + S.token;
    if (opts.headers) {
      for (var k in opts.headers) if (Object.prototype.hasOwnProperty.call(opts.headers, k)) headers[k] = opts.headers[k];
    }
    return fetch(S.apiBase + path, {
      method: opts.method || (opts.body ? 'POST' : 'GET'),
      headers: headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      cache: 'no-store',
    }).then(function (r) {
      return r.json().catch(function () { return { ok: false, error: 'HTTP ' + r.status }; })
        .then(function (body) { return { status: r.status, body: body || {} }; });
    });
  }

  function setUser(u) {
    saveUser(u);
    renderBar();
    for (var i = 0; i < S.listeners.length; i++) {
      try { S.listeners[i](u); } catch (e) { console.warn(e); }
    }
  }

  /* ---------------- 用户栏 ---------------- */

  function renderBar() {
    var slot = $('hsl-account-slot');
    if (!slot) return;

    if (!S.user) {
      slot.innerHTML =
        '<button type="button" class="hsl-acc-btn" id="hsl-acc-signin">登录</button>' +
        '<button type="button" class="hsl-acc-btn primary" id="hsl-acc-signup">注册</button>';
      $('hsl-acc-signin').addEventListener('click', function () { open('signin'); });
      $('hsl-acc-signup').addEventListener('click', function () { open('signup'); });
      return;
    }

    var u = S.user;
    var initial = String(u.authorName || u.displayName || '?').slice(0, 1).toUpperCase();
    var avatar = u.avatarUrl
      ? '<img class="hsl-acc-avatar" src="' + esc(absUrl(u.avatarUrl)) + '" alt="">'
      : '<span class="hsl-acc-avatar hsl-acc-avatar-txt">' + esc(initial) + '</span>';

    slot.innerHTML =
      '<div class="hsl-acc-me" id="hsl-acc-me">' + avatar +
        '<span class="hsl-acc-name">' + esc(u.authorName || u.displayName) + '</span>' +
        '<span class="hsl-acc-caret">▾</span>' +
      '</div>' +
      '<div class="hsl-acc-menu" id="hsl-acc-menu" hidden>' +
        '<div class="hsl-acc-menu-head">' +
          '<div class="hsl-acc-menu-name">' + esc(u.displayName) + '</div>' +
          '<div class="hsl-acc-menu-mail">' + esc(u.email) + '</div>' +
        '</div>' +
        '<a class="hsl-acc-menu-item" href="' + S.accountUrl + '">我的账号</a>' +
        '<a class="hsl-acc-menu-item" href="' + S.accountUrl + '#submissions">我的投稿</a>' +
        '<button type="button" class="hsl-acc-menu-item danger" id="hsl-acc-logout">退出登录</button>' +
      '</div>';

    var me = $('hsl-acc-me');
    var menu = $('hsl-acc-menu');
    me.addEventListener('click', function (e) {
      e.stopPropagation();
      menu.hidden = !menu.hidden;
    });
    document.addEventListener('click', function () { if (!menu.hidden) menu.hidden = true; });
    $('hsl-acc-logout').addEventListener('click', function () { logout(); });
  }

  /* ---------------- 弹窗 ---------------- */

  var MODAL_HTML = ''
    + '<div class="hsl-acc-mask" id="hsl-acc-mask" role="dialog" aria-modal="true">'
    + '  <div class="hsl-acc-modal">'
    + '    <button type="button" class="hsl-acc-x" id="hsl-acc-close" aria-label="关闭">&times;</button>'

    /* 登录 */
    + '    <div class="hsl-acc-view" data-view="signin">'
    + '      <h3>登录</h3>'
    + '      <p class="hsl-acc-sub">登录后投稿会自动带上你的作者名，也方便管理自己的投稿。</p>'
    + '      <div class="hsl-acc-msg" id="signin-msg"></div>'
    + '      <label class="hsl-acc-label" for="signin-email">邮箱</label>'
    + '      <input class="hsl-acc-input" id="signin-email" type="email" autocomplete="username" placeholder="you@example.com">'
    + '      <label class="hsl-acc-label" for="signin-password">密码</label>'
    + '      <input class="hsl-acc-input" id="signin-password" type="password" autocomplete="current-password" placeholder="至少 8 位，含字母和数字">'
    + '      <div class="hsl-acc-row-between">'
    + '        <button type="button" class="hsl-acc-link" data-goto="forgot">忘记密码？</button>'
    + '      </div>'
    + '      <button type="button" class="hsl-acc-submit" id="signin-submit">登录</button>'
    + '      <div class="hsl-acc-foot">还没有账号？<button type="button" class="hsl-acc-link" data-goto="signup">注册一个</button></div>'
    + '    </div>'

    /* 注册 */
    + '    <div class="hsl-acc-view" data-view="signup">'
    + '      <h3>注册</h3>'
    + '      <p class="hsl-acc-sub">需要一个能收信的邮箱，用来验证账号和找回密码。</p>'
    + '      <div class="hsl-acc-msg" id="signup-msg"></div>'
    + '      <label class="hsl-acc-label" for="signup-email">邮箱</label>'
    + '      <input class="hsl-acc-input" id="signup-email" type="email" autocomplete="email" placeholder="you@example.com">'
    + '      <label class="hsl-acc-label" for="signup-author">作者名<span class="hsl-acc-req">*</span></label>'
    + '      <input class="hsl-acc-input" id="signup-author" type="text" maxlength="30" placeholder="上传资源时会用这个名字署名">'
    + '      <div class="hsl-acc-hint">2~30 个字，不能重名；以后能改，改了对新投稿生效。</div>'
    + '      <label class="hsl-acc-label" for="signup-password">密码</label>'
    + '      <input class="hsl-acc-input" id="signup-password" type="password" autocomplete="new-password" placeholder="至少 8 位，含字母和数字">'
    + '      <label class="hsl-acc-label" for="signup-password2">确认密码</label>'
    + '      <input class="hsl-acc-input" id="signup-password2" type="password" autocomplete="new-password" placeholder="再输一次">'
    + '      <button type="button" class="hsl-acc-submit" id="signup-submit">注册</button>'
    + '      <div class="hsl-acc-foot">已经有账号了？<button type="button" class="hsl-acc-link" data-goto="signin">直接登录</button></div>'
    + '    </div>'

    /* 忘记密码 */
    + '    <div class="hsl-acc-view" data-view="forgot">'
    + '      <h3>找回密码</h3>'
    + '      <p class="hsl-acc-sub">输入注册用的邮箱，我们会发一封带重置链接的邮件。</p>'
    + '      <div class="hsl-acc-msg" id="forgot-msg"></div>'
    + '      <label class="hsl-acc-label" for="forgot-email">邮箱</label>'
    + '      <input class="hsl-acc-input" id="forgot-email" type="email" autocomplete="email" placeholder="you@example.com">'
    + '      <button type="button" class="hsl-acc-submit" id="forgot-submit">发送重置邮件</button>'
    + '      <div class="hsl-acc-foot"><button type="button" class="hsl-acc-link" data-goto="signin">返回登录</button></div>'
    + '    </div>'

    /* 注册成功 / 需要验证邮箱 */
    + '    <div class="hsl-acc-view" data-view="sent">'
    + '      <h3 id="sent-title">验证邮件已发出</h3>'
    + '      <p class="hsl-acc-sub" id="sent-text">请到邮箱里点开验证链接。</p>'
    + '      <div class="hsl-acc-msg is-ok" id="sent-msg"></div>'
    + '      <button type="button" class="hsl-acc-submit" id="sent-resend">没收到？重新发一封</button>'
    + '      <div class="hsl-acc-foot"><button type="button" class="hsl-acc-link" data-goto="signin">返回登录</button></div>'
    + '    </div>'

    + '  </div>'
    + '</div>';

  function injectModal() {
    if ($('hsl-acc-mask')) return;
    var wrap = document.createElement('div');
    wrap.innerHTML = MODAL_HTML;
    document.body.appendChild(wrap.firstChild);

    $('hsl-acc-close').addEventListener('click', close);
    $('hsl-acc-mask').addEventListener('click', function (e) {
      if (e.target === $('hsl-acc-mask')) close();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && $('hsl-acc-mask') && $('hsl-acc-mask').classList.contains('is-open')) close();
    });

    var gotos = document.querySelectorAll('#hsl-acc-mask [data-goto]');
    for (var i = 0; i < gotos.length; i++) {
      gotos[i].addEventListener('click', function (e) {
        showView(e.target.getAttribute('data-goto'));
      });
    }

    $('signin-submit').addEventListener('click', doSignin);
    $('signup-submit').addEventListener('click', doSignup);
    $('forgot-submit').addEventListener('click', doForgot);
    $('sent-resend').addEventListener('click', doResend);

    ['signin-password', 'signin-email'].forEach(function (id) {
      $(id).addEventListener('keydown', function (e) { if (e.key === 'Enter') doSignin(); });
    });
    ['signup-password2', 'signup-password', 'signup-author', 'signup-email'].forEach(function (id) {
      $(id).addEventListener('keydown', function (e) { if (e.key === 'Enter') doSignup(); });
    });
    $('forgot-email').addEventListener('keydown', function (e) { if (e.key === 'Enter') doForgot(); });
  }

  function showView(name) {
    var views = document.querySelectorAll('#hsl-acc-mask .hsl-acc-view');
    for (var i = 0; i < views.length; i++) {
      views[i].style.display = views[i].getAttribute('data-view') === name ? '' : 'none';
    }
    var first = document.querySelector('#hsl-acc-mask [data-view="' + name + '"] input');
    if (first) setTimeout(function () { first.focus(); }, 60);
  }

  function open(view) {
    injectModal();
    var mask = $('hsl-acc-mask');
    if (!mask) return;
    setMsg('signin', '');
    setMsg('signup', '');
    setMsg('forgot', '');
    mask.classList.add('is-open');
    showView(view || 'signin');
  }

  function close() {
    var mask = $('hsl-acc-mask');
    if (mask) mask.classList.remove('is-open');
  }

  function setMsg(view, text, ok) {
    var el = $(view + '-msg');
    if (!el) return;
    if (!text) { el.textContent = ''; el.className = 'hsl-acc-msg'; return; }
    el.textContent = text;
    el.className = 'hsl-acc-msg ' + (ok ? 'is-ok' : 'is-err');
  }

  function busy(btn, on, label) {
    if (!btn) return;
    btn.disabled = !!on;
    btn.textContent = on ? (label || '处理中…') : btn.getAttribute('data-label') || btn.textContent;
  }

  /* ---------------- 动作 ---------------- */

  function doSignin() {
    var email = ($('signin-email').value || '').trim();
    var password = $('signin-password').value || '';
    if (!email || !password) { setMsg('signin', '请填写邮箱和密码', false); return; }

    var btn = $('signin-submit');
    btn.disabled = true; btn.textContent = '登录中…';
    setMsg('signin', '');

    request('/api/auth/signin', { body: { email: email, password: password } }).then(function (r) {
      btn.disabled = false; btn.textContent = '登录';
      if (r.body && r.body.ok) {
        saveToken(r.body.token);
        setUser(r.body.user);
        close();
        toast('欢迎回来，' + (r.body.user.authorName || r.body.user.displayName));
      } else {
        setMsg('signin', (r.body && r.body.error) || ('登录失败（HTTP ' + r.status + '）'), false);
      }
    }).catch(function (e) {
      btn.disabled = false; btn.textContent = '登录';
      setMsg('signin', '网络错误：' + (e.message || e), false);
    });
  }

  function doSignup() {
    var email = ($('signup-email').value || '').trim();
    var author = ($('signup-author').value || '').trim();
    var p1 = $('signup-password').value || '';
    var p2 = $('signup-password2').value || '';

    if (!email) { setMsg('signup', '请填写邮箱', false); return; }
    if (!author) { setMsg('signup', '请填写作者名', false); return; }
    if (p1.length < 8) { setMsg('signup', '密码至少要 8 位', false); return; }
    if (p1 !== p2) { setMsg('signup', '两次输入的密码不一样', false); return; }

    var btn = $('signup-submit');
    btn.disabled = true; btn.textContent = '注册中…';
    setMsg('signup', '');

    request('/api/auth/signup', { body: { email: email, password: p1, displayName: author, authorName: author } })
      .then(function (r) {
        btn.disabled = false; btn.textContent = '注册';
        var b = r.body || {};
        if (!b.ok) { setMsg('signup', b.error || ('注册失败（HTTP ' + r.status + '）'), false); return; }

        if (b.token) {
          // 邮件服务没配置时直接可用
          saveToken(b.token);
          setUser(b.user);
          close();
          toast(b.message || '注册成功');
          return;
        }

        // 需要验证邮箱
        S.pendingEmail = email;
        $('sent-title').textContent = b.mailSent === false ? '账号已创建，但邮件没发出去' : '验证邮件已发出';
        $('sent-text').textContent = b.mailSent === false
          ? (b.mailError || '邮件服务暂时不可用') + '。可以点下面的按钮重试。'
          : '请到 ' + email + ' 的收件箱点开验证链接，验证完会自动登录。没看到的话翻一下垃圾邮件。';
        setMsg('sent', '', true);
        showView('sent');
      })
      .catch(function (e) {
        btn.disabled = false; btn.textContent = '注册';
        setMsg('signup', '网络错误：' + (e.message || e), false);
      });
  }

  function doForgot() {
    var email = ($('forgot-email').value || '').trim();
    if (!email) { setMsg('forgot', '请填写邮箱', false); return; }

    var btn = $('forgot-submit');
    btn.disabled = true; btn.textContent = '发送中…';
    setMsg('forgot', '');

    request('/api/auth/forgot-password', { body: { email: email } }).then(function (r) {
      btn.disabled = false; btn.textContent = '发送重置邮件';
      var b = r.body || {};
      if (b.ok) setMsg('forgot', b.message || '邮件已发出，请查收', true);
      else setMsg('forgot', b.error || ('发送失败（HTTP ' + r.status + '）'), false);
    }).catch(function (e) {
      btn.disabled = false; btn.textContent = '发送重置邮件';
      setMsg('forgot', '网络错误：' + (e.message || e), false);
    });
  }

  function doResend() {
    var email = S.pendingEmail || ($('signin-email') && $('signin-email').value) || '';
    if (!email) { setMsg('sent', '不知道要发到哪个邮箱，回到登录页填一下再试', false); return; }

    var btn = $('sent-resend');
    btn.disabled = true; btn.textContent = '发送中…';
    request('/api/auth/resend-verification', { body: { email: email } }).then(function (r) {
      btn.disabled = false; btn.textContent = '没收到？重新发一封';
      var b = r.body || {};
      setMsg('sent', b.ok ? (b.message || '已重新发送') : (b.error || '发送失败'), !!b.ok);
    }).catch(function (e) {
      btn.disabled = false; btn.textContent = '没收到？重新发一封';
      setMsg('sent', '网络错误：' + (e.message || e), false);
    });
  }

  function logout() {
    request('/api/auth/signout', { method: 'POST' }).catch(function () {});
    saveToken('');
    setUser(null);
    toast('已退出登录');
  }

  /* ---------------- 提示条 ---------------- */

  function toast(text, ok) {
    if (!text) return;
    var old = $('hsl-acc-toast');
    if (old) old.parentNode.removeChild(old);
    var el = document.createElement('div');
    el.id = 'hsl-acc-toast';
    el.className = 'hsl-acc-toast' + (ok === false ? ' is-err' : '');
    el.textContent = text;
    document.body.appendChild(el);
    requestAnimationFrame(function () { el.classList.add('show'); });
    setTimeout(function () {
      el.classList.remove('show');
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 320);
    }, 3600);
  }

  /* ---------------- 初始化 ---------------- */

  function init(cfg) {
    cfg = cfg || {};
    S.apiBase = String(cfg.apiBase || global.HSL_API_BASE || DEFAULT_API).replace(/\/+$/, '');
    S.accountUrl = cfg.accountUrl || (S.apiBase === global.location.origin ? '/account.html' : './account.html');
    S.token = readToken();
    S.user = readCachedUser();

    if (S.inited) { renderBar(); return; }
    S.inited = true;

    injectModal();
    renderBar();

    // 有 token 就跟服务端核对一次（localStorage 里的可能是过期 / 被封的账号）
    if (S.token) {
      request('/api/auth/me').then(function (r) {
        if (r.status === 401 || (r.body && r.body.ok && !r.body.user)) {
          saveToken('');
          setUser(null);
          return;
        }
        if (r.body && r.body.ok && r.body.user) setUser(r.body.user);
      }).catch(function () { /* 离线时先用缓存的用户信息顶着 */ });
    }

    // 其它标签页登录 / 退出时，这边同步一下
    global.addEventListener('storage', function (e) {
      if (!e || e.key !== TOKEN_KEY) return;
      var next = e.newValue || '';
      if (next === S.token) return;
      S.token = next;
      if (!next) { setUser(null); return; }
      request('/api/auth/me').then(function (r) {
        setUser(r.body && r.body.ok ? r.body.user : null);
      }).catch(function () {});
    });
  }

  /* ---------------- 对外 ---------------- */

  global.HSLAccount = {
    init: init,
    open: open,
    close: close,
    toast: toast,

    /** 直接以 token 登录（验证邮箱 / 重置密码后跳回页面时用） */
    adoptSession: function (token, user) {
      saveToken(token);
      setUser(user);
    },

    current: function () { return S.user; },
    token: function () { return S.token; },
    authHeaders: function () { return S.token ? { Authorization: 'Bearer ' + S.token } : {}; },
    refresh: function () {
      if (!S.token) return Promise.resolve(null);
      return request('/api/auth/me').then(function (r) {
        if (r.body && r.body.ok && r.body.user) { setUser(r.body.user); return r.body.user; }
        return null;
      });
    },
    request: request,
    logout: logout,
    onChange: function (fn) { if (typeof fn === 'function') S.listeners.push(fn); },
    setBarHost: function (el) {
      S.barHost = el;
      renderBar();
    },
    /** 需要登录的操作包一层：没登录就弹框，登录了直接执行 */
    requireLogin: function (cb, hint) {
      if (S.user) { cb(S.user); return true; }
      open('signin');
      if (hint && $('signin-msg')) setMsg('signin', hint, false);
      return false;
    },
    /**
     * 处理 401：把本地会话清掉，并提示重新登录。
     * 页面里所有「需要登录」的 fetch 都应该调用它。
     */
    handleAuthError: function (res) {
      if (res && res.status === 401) {
        saveToken('');
        setUser(null);
        open('signin');
        if ($('signin-msg')) setMsg('signin', '登录状态已过期，请重新登录', false);
        return true;
      }
      return false;
    },
  };
})(window);
