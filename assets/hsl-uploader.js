/* ============================================================
 * HorizonSimLabs 资源上传弹窗控制器
 * ------------------------------------------------------------
 * 依赖：
 *   assets/hsl-upload.js      文件校验 / 压缩 / 上传
 *   assets/hsl-upload-form.html  （样式见 assets/hsl-uploader.css）
 *
 * 用法（页面里）：
 *   HSLUploader.init({
 *     kind: 'skin',                        // skin | function | sound
 *     apiBase: API_BASE,                   // 例如 https://scenery.horizonsimlabs.dpdns.org
 *     entryLabel: '上传我的涂装',
 *   });
 *
 * 流程：
 *   选图 → HSLUpload.validate（魔数+大小）→ 压缩 → POST /api/upload → 拿代理地址
 *   → 选填多张详情图（同样走一遍）→ 提交 POST /api/upload-item → 进审核队列
 * ============================================================ */
(function (global) {
  'use strict';

  var DEFAULTS = {
    kind: 'skin',
    entryLabel: '上传我自己的资源',
    maxGallery: 6,
  };

  var KIND_TEXT = {
    skin: { title: '上传我自己的涂装', sub: '提交后进入审核队列，管理员通过后才会出现在涂装列表里。' },
    function: { title: '上传我自己的功能模组', sub: '提交后进入审核队列，管理员通过后才会出现在功能列表里。' },
    sound: { title: '上传我自己的音效', sub: '提交后进入审核队列，管理员通过后才会出现在音效列表里。' },
    building: { title: '上传我自己的建筑', sub: '提交后进入审核队列，管理员通过后才会出现在建筑列表里。' },
  };

  var S = {
    cfg: null,
    cover: null,   // { url, thumb, direct, size }
    gallery: [],   // [{ url, thumb, direct }]
    busy: false,
    inited: false,
  };

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function setStatus(el, text, kind) {
    if (!el) return;
    el.textContent = text || '';
    el.className = 'hsl-up-status' + (kind ? ' ' + kind : '');
  }

  function showMsg(text, ok) {
    var el = $('hsl-up-msg');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'hsl-up-msg' + (text ? (ok ? ' ok' : ' err') : '');
    if (text) {
      clearTimeout(showMsg.t);
      showMsg.t = setTimeout(function () { el.className = 'hsl-up-msg'; el.textContent = ''; }, 5000);
    }
  }

  /* ---------------- 进度条 ---------------- */
  function setProgress(pct) {
    var wrap = $('hsl-up-progress');
    var bar = $('hsl-up-bar');
    if (!wrap || !bar) return;
    if (pct === null) { wrap.hidden = true; bar.style.width = '0%'; return; }
    wrap.hidden = false;
    bar.style.width = Math.max(0, Math.min(100, pct)) + '%';
  }

  /* ---------------- 封面图 ---------------- */
  async function pickCover(file) {
    var status = $('hsl-up-status');
    if (!file) return;
    if (!global.HSLUpload) { setStatus(status, '上传模块没加载成功，请刷新页面', 'err'); return; }

    setStatus(status, '正在检查文件…');
    setProgress(2);

    try {
      var r = await global.HSLUpload.upload(file, {
        onProgress: function (t) {
          if (t === '正在压缩…') { setStatus(status, '正在压缩…'); setProgress(35); }
          else if (t === '正在上传…') { setStatus(status, '正在上传…'); setProgress(65); }
        },
      });

      S.cover = r;
      var img = $('hsl-up-preview');
      img.src = r.thumb || r.url;
      img.hidden = false;
      $('hsl-up-drop-inner').hidden = true;
      setProgress(100);
      setTimeout(function () { setProgress(null); }, 500);
      setStatus(status, '已上传（' + (r.size ? global.HSLUpload.fmtSize(r.size) : '') + '）', 'ok');
    } catch (e) {
      setProgress(null);
      setStatus(status, e.message || '上传失败', 'err');
      showMsg(e.message || '上传失败', false);
    }
  }

  /* ---------------- 详情截图 ---------------- */
  function renderGallery() {
    var box = $('hsl-up-gallery-list');
    var btn = $('hsl-up-gallery-btn');
    if (!box) return;
    box.innerHTML = S.gallery.map(function (g, i) {
      return '<div class="hsl-up-thumb">' +
        '<img src="' + esc(g.thumb || g.url) + '" alt="截图 ' + (i + 1) + '">' +
        '<button type="button" class="hsl-up-thumb-x" data-idx="' + i + '" aria-label="移除">×</button>' +
      '</div>';
    }).join('');
    if (btn) btn.disabled = S.gallery.length >= S.cfg.maxGallery;
  }

  async function addGallery(files) {
    var status = $('hsl-up-gallery-status');
    if (!files || !files.length) return;
    var room = S.cfg.maxGallery - S.gallery.length;
    var list = Array.prototype.slice.call(files).slice(0, room);
    if (Array.prototype.slice.call(files).length > room) {
      setStatus(status, '最多只能放 ' + S.cfg.maxGallery + ' 张截图，多出来的没加进去', 'err');
    }

    for (var i = 0; i < list.length; i++) {
      setStatus(status, '正在上传截图 ' + (i + 1) + '/' + list.length + '…');
      try {
        var r = await global.HSLUpload.upload(list[i], {});
        S.gallery.push(r);
        renderGallery();
        setStatus(status, '', 'ok');
      } catch (e) {
        setStatus(status, '第 ' + (i + 1) + ' 张失败：' + (e.message || '未知错误'), 'err');
      }
    }
  }

  /* ---------------- 打开 / 关闭 ---------------- */
  function open() {
    var mask = $('hsl-up-mask');
    if (!mask) return;

    // 投稿必须登录：作者名和「这是谁的东西」都靠账号，服务端也会校验
    if (global.HSLAccount && !global.HSLAccount.current()) {
      global.HSLAccount.open('signin');
      var m = $('signin-msg');
      if (m) {
        m.className = 'hsl-acc-msg is-err';
        m.textContent = '上传前请先登录，这样投稿才能署上你的名字。';
      }
      return;
    }

    mask.classList.add('is-open');
    showMsg('');
    setTimeout(function () { var el = $('hsl-up-name'); if (el) el.focus(); }, 60);
  }

  function close() {
    var mask = $('hsl-up-mask');
    if (mask) mask.classList.remove('is-open');
  }

  function reset() {
    S.cover = null;
    S.gallery = [];
    var form = $('hsl-up-form');
    if (form) {
      Array.prototype.forEach.call(form.querySelectorAll('input, textarea'), function (el) {
        if (el.type !== 'file') el.value = '';
      });
    }
    var img = $('hsl-up-preview');
    if (img) { img.hidden = true; img.src = ''; }
    var inner = $('hsl-up-drop-inner');
    if (inner) inner.hidden = false;
    setProgress(null);
    setStatus($('hsl-up-status'), '');
    setStatus($('hsl-up-gallery-status'), '');
    renderGallery();
    showMsg('');
  }

  /* ---------------- 提交 ---------------- */
  async function submit(e) {
    if (e) e.preventDefault();
    if (S.busy) return;

    var isBuilding = S.cfg.kind === 'building';

    var account = global.HSLAccount && global.HSLAccount.current();
    if (!account) {
      close();
      if (global.HSLAccount) global.HSLAccount.open('signin');
      return;
    }

    var f = {
      name: ($('hsl-up-name') || {}).value || '',
      aircraft: ($('hsl-up-aircraft') || {}).value || '',
      airline: ($('hsl-up-airline') || {}).value || '',
      category: ($('hsl-up-category') || {}).value || '',
      // 作者以账号为准，输入框只是展示
      author: account.authorName || account.displayName || '',
      link: ($('hsl-up-link') || {}).value || '',
      description: ($('hsl-up-desc') || {}).value || '',
    };
    f.name = f.name.trim(); f.aircraft = f.aircraft.trim();
    f.airline = f.airline.trim(); f.category = f.category.trim();
    f.author = f.author.trim(); f.link = f.link.trim();
    f.description = f.description.trim();

    if (!f.name) { showMsg('名称是必填项', false); return; }
    if (!f.aircraft) { showMsg(isBuilding ? '国家是必填项' : '机型是必填项', false); return; }
    if (!f.author) { showMsg('作者是必填项', false); return; }
    if (!f.link) { showMsg('下载链接是必填项', false); return; }
    if (!/^https?:\/\/\S+$/i.test(f.link)) { showMsg('下载链接要以 http:// 或 https:// 开头', false); return; }
    if (!S.cover) { showMsg('请先上传一张封面图', false); return; }

    var btn = $('hsl-up-submit');
    S.busy = true;
    if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }

    var payload = {
      kind: S.cfg.kind,
      name: f.name,
      aircraft: f.aircraft,
      author: f.author,
      link: f.link,
      description: f.description,
      image: S.cover.url,                 // 代理地址
      images: S.gallery.map(function (g) { return g.url; }),
      galleryDirect: S.gallery.map(function (g) { return g.direct; }).filter(Boolean),
      coverDirect: S.cover.direct || '',
    };
    if (S.cfg.kind === 'skin') payload.airline = f.airline;
    if (S.cfg.kind === 'sound') payload.category = f.category;

    try {
      var res = await fetch(S.cfg.apiBase + '/api/upload-item', {
        method: 'POST',
        headers: Object.assign(
          { 'Content-Type': 'application/json' },
          global.HSLAccount ? global.HSLAccount.authHeaders() : {}
        ),
        body: JSON.stringify(payload),
      });
      var body = null;
      try { body = await res.json(); } catch (err) { body = null; }

      if (res.status === 401) {
        close();
        if (global.HSLAccount) global.HSLAccount.handleAuthError({ status: 401 });
        return;
      }

      if (res.ok && body && body.ok) {
        reset();
        close();
        if (typeof S.cfg.onSuccess === 'function') S.cfg.onSuccess(body);
        else if (global.toast) global.toast('提交成功，等待管理员审核。');
        else alert('提交成功，等待管理员审核。');
      } else {
        showMsg((body && body.error) || ('提交失败（HTTP ' + res.status + '）'), false);
      }
    } catch (err) {
      showMsg('网络错误，提交失败：' + (err.message || ''), false);
    } finally {
      S.busy = false;
      if (btn) { btn.disabled = false; btn.textContent = '提交审核'; }
    }
  }

  /* ---------------- 初始化 ---------------- */
  function init(cfg) {
    if (S.inited) return;
    S.cfg = Object.assign({}, DEFAULTS, cfg || {});
    S.cfg.apiBase = String(
      S.cfg.apiBase || (global.HSLUpload && global.HSLUpload.CONFIG.apiBase) || global.location.origin
    ).replace(/\/+$/, '');
    // 图片上传模块也要指向同一个主机，否则会各自用不同的默认值
    if (global.HSLUpload && global.HSLUpload.CONFIG) {
      global.HSLUpload.CONFIG.apiBase = S.cfg.apiBase;
    }

    var mask = $('hsl-up-mask');
    if (!mask) { console.warn('[HSLUploader] 页面里没有 hsl-up-mask，弹窗可能没有被 include'); return; }

    // 弹窗里的节点都在，才算初始化成功（否则重试时会被 S.inited 挡住）
    S.inited = true;

    // 作者栏跟着账号走：只读展示，真正提交的作者名由账号决定
    var authorInput = $('hsl-up-author');
    if (authorInput) {
      authorInput.readOnly = true;
      authorInput.placeholder = '登录后自动填入你的作者名';
      var hint = document.createElement('div');
      hint.className = 'hsl-up-status';
      hint.id = 'hsl-up-author-hint';
      hint.style.marginTop = '5px';
      if (authorInput.parentNode) authorInput.parentNode.appendChild(hint);

      var syncAuthor = function (user) {
        if (user) {
          authorInput.value = user.authorName || user.displayName || '';
          hint.textContent = '作者名来自你的账号，想改请到「我的账号」。';
        } else {
          authorInput.value = '';
          hint.textContent = '还没登录：登录后投稿会自动带上你的作者名。';
        }
      };
      if (global.HSLAccount) {
        global.HSLAccount.onChange(syncAuthor);
        syncAuthor(global.HSLAccount.current());
      } else {
        hint.textContent = '作者名登录后自动填入。';
      }
    }

    // 按位图类型显示/隐藏字段
    var text = KIND_TEXT[S.cfg.kind] || KIND_TEXT.skin;
    var t = $('hsl-up-title'); if (t) t.textContent = text.title;
    var sub = $('hsl-up-sub'); if (sub) sub.textContent = text.sub;

    var airlineWrap = $('hsl-up-airline-wrap');
    if (airlineWrap) airlineWrap.style.display = S.cfg.kind === 'skin' ? '' : 'none';
    var catWrap = $('hsl-up-category-wrap');
    if (catWrap) catWrap.style.display = S.cfg.kind === 'sound' ? '' : 'none';
    var galleryWrap = $('hsl-up-gallery-wrap');
    if (galleryWrap) galleryWrap.style.display = S.cfg.kind === 'skin' ? 'none' : '';

    // 建筑分类只按「国家 + 作者」，机型字段改成国家
    if (S.cfg.kind === 'building') {
      var acLabel = document.querySelector('label[for="hsl-up-aircraft"]');
      if (acLabel) acLabel.innerHTML = '国家<span class="req">*</span>';
      var acInput = $('hsl-up-aircraft');
      if (acInput) acInput.placeholder = '例如：中国 / 日本';
    }

    // 顶部入口按钮
    var entry = document.getElementById(S.cfg.entryId || 'hsl-up-entry');
    if (!entry) {
      entry = document.createElement('button');
      entry.type = 'button';
      entry.id = S.cfg.entryId || 'hsl-up-entry';
      entry.className = 'hsl-up-entry';
      entry.textContent = '⬆ ' + (S.cfg.entryLabel || DEFAULTS.entryLabel);
      document.body.appendChild(entry);
    }
    entry.addEventListener('click', open);

    // 事件
    var closeBtn = $('hsl-up-close');
    var cancelBtn = $('hsl-up-cancel');
    if (closeBtn) closeBtn.addEventListener('click', close);
    if (cancelBtn) cancelBtn.addEventListener('click', function () { close(); });
    mask.addEventListener('click', function (ev) { if (ev.target === mask) close(); });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && mask.classList.contains('is-open')) close();
    });

    // 封面选择
    var drop = $('hsl-up-drop');
    var file = $('hsl-up-file');
    drop.addEventListener('click', function (ev) {
      if (ev.target === file) return;
      file.click();
    });
    file.addEventListener('change', function () {
      pickCover(file.files && file.files[0]);
      try { file.value = ''; } catch (e) {}
    });
    ['dragenter', 'dragover'].forEach(function (k) {
      drop.addEventListener(k, function (ev) { ev.preventDefault(); drop.classList.add('is-drag'); });
    });
    ['dragleave', 'drop'].forEach(function (k) {
      drop.addEventListener(k, function (ev) { ev.preventDefault(); drop.classList.remove('is-drag'); });
    });
    drop.addEventListener('drop', function (ev) {
      var dt = ev.dataTransfer;
      if (dt && dt.files && dt.files[0]) pickCover(dt.files[0]);
    });

    // 详情截图
    var gbtn = $('hsl-up-gallery-btn');
    var gfile = $('hsl-up-gallery');
    if (gbtn && gfile) {
      gbtn.addEventListener('click', function () { gfile.click(); });
      gfile.addEventListener('change', function () {
        addGallery(gfile.files);
        try { gfile.value = ''; } catch (e) {}
      });
    }
    var glist = $('hsl-up-gallery-list');
    if (glist) {
      glist.addEventListener('click', function (ev) {
        var b = ev.target.closest('[data-idx]');
        if (!b) return;
        var i = Number(b.getAttribute('data-idx'));
        S.gallery.splice(i, 1);
        renderGallery();
      });
    }

    $('hsl-up-form').addEventListener('submit', submit);

    renderGallery();
  }

  global.HSLUploader = { init: init, open: open, close: close, state: S };
})(window);
