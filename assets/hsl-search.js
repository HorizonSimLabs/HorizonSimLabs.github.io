/* ============================================================
 * HorizonSimLabs 全站搜索
 * ------------------------------------------------------------
 * 数据来源（全部是「线上真实数据」，不是写死的清单）：
 *   1. 地景     GET {API}/api/landscapes
 *   2. 涂装     GET {API}/api/items?kind=skin
 *   3. 功能     GET {API}/api/items?kind=function
 *   4. 音效     GET {API}/api/items?kind=sound
 *   5. 建筑     GET {API}/api/items?kind=building
 *
 * 跳转策略：
 *   - 地景 → ./scenery/<国家页>.html?place=<地名>（国家页会读这个参数并自动弹出卡片）
 *   - 飞机 / 建筑 → 对应列表页 ?q=<名称>（列表页会读这个参数自动填入搜索框）
 *
 * 用法：
 *   <script src="./assets/hsl-search.js"></script>
 *   HSLSearch.mount('#hsl-search-here');
 * 也支持直接给一个已经存在的输入框：
 *   HSLSearch.mount(inputElement);
 * ============================================================ */
(function (global) {
  'use strict';

  if (global.HSLSearch) return;

  /* ---------------- 配置 ---------------- */
  var DEFAULT_API = 'https://scenery.horizonsimlabs.dpdns.org';

  // 每个来源：kind 用于界面分类，url 前缀按站点根目录写
  var SOURCES = [
    {
      key: 'scenery', label: '地景', cls: 'scenery', api: '/api/landscapes',
      listPage: './scenery.html'
    },
    {
      key: 'skin', label: '涂装', cls: 'skin', api: '/api/items?kind=skin',
      listPage: './plane/skin.html'
    },
    {
      key: 'function', label: '功能', cls: 'function', api: '/api/items?kind=function',
      listPage: './plane/function.html'
    },
    {
      key: 'sound', label: '音效', cls: 'sound', api: '/api/items?kind=sound',
      listPage: './plane/sound.html'
    },
    {
      key: 'building', label: '建筑', cls: 'building', api: '/api/items?kind=building',
      listPage: './building/index.html'
    },
    {
      // 社区：创作者（有投稿的人）
      key: 'creator', label: '创作者', cls: 'creator', api: '/api/users',
      listPage: './creator.html', custom: 'creator'
    },
    {
      // 社区：论坛帖子
      key: 'thread', label: '帖子', cls: 'thread', api: '/api/forum/threads?size=100',
      listPage: './forum.html', custom: 'thread'
    }
  ];

  var MAX_PER_KIND = 8;      // 每类最多显示多少条
  var MAX_TOTAL = 40;        // 总共最多显示多少条

  /* ---------------- 国家页映射 ----------------
   * global.json 里的链接是 ./sc.html 这种相对路径，
   * 运行时从 global.json 读，这里只做兜底（global.json 拿不到时用）。
   */
  var FALLBACK_COUNTRY_PAGES = {
    '中国': 'cn.html', '韩国': 'kr.html', '朝鲜': 'kp.html', '不丹': 'bt.html',
    '丹麦': 'dk.html', '冰岛': 'is.html', '澳大利亚': 'au.html', '土耳其': 'tr.html',
    '日本': 'jp.html', '马来西亚': 'my.html', '新西兰': 'nz.html', '新加坡': 'sg.html',
    '塞舌尔': 'sc.html'
  };

  /* 一些常见的中文别名 → global.json 里的标准国名 */
  var COUNTRY_ALIAS = {
    '中国': ['大陆', 'china', 'zhongguo', '中華人民共和国', '中华人民共和国'],
    '韩国': ['南韩', 'south korea', 'korea', '大韩民国'],
    '朝鲜': ['北韩', 'north korea', 'dem rep korea'],
    '日本': ['japan', 'nippon'],
    '澳大利亚': ['澳洲', 'australia'],
    '新西兰': ['纽西兰', 'new zealand'],
    '马来西亚': ['大马', 'malaysia'],
    '新加坡': ['singapore'],
    '土耳其': ['turkey', 'turkiye'],
    '冰岛': ['iceland'],
    '丹麦': ['denmark'],
    '不丹': ['bhutan'],
    '塞舌尔': ['seychelles', '塞席尔']
  };

  /* ---------------- 工具 ---------------- */
  function toApiBase() {
    var b = (global.HSL_API_BASE || DEFAULT_API || '').replace(/\/+$/, '');
    return b;
  }

  // 归一化：小写、去空格与常见标点，用于模糊比对
  function norm(s) {
    return String(s == null ? '' : s)
      .toLowerCase()
      .replace(/[\s\u3000·・,，.。、;；:：!！?？'"“”‘’()（）\[\]【】<>\-_/\\|~`@#$%^&*+=]/g, '');
  }

  // 拼音首字母表：只收国家名/省名/常见城市用字，搜「zg」出「中国」、搜「sh」出「上海」
    // 拼音首字母表：只收国家名/省名/常见城市用字，搜「zg」出「中国」、搜「sh」出「上海」
  var PINYIN_INITIAL = {
    "万":"w","三":"s","上":"s","不":"b","丘":"q","东":"d","中":"z","临":"l",
    "丹":"d","丽":"l","义":"y","乌":"w","乐":"l","九":"j","乡":"x","云":"y",
    "亚":"y","京":"j","亳":"b","什":"s","仁":"r","仔":"z","仙":"x","伊":"y",
    "伦":"l","余":"y","佛":"f","作":"z","佳":"j","俄":"e","保":"b","儋":"d",
    "元":"y","克":"k","六":"l","兰":"l","关":"g","兴":"x","其":"q","典":"d",
    "内":"n","冈":"g","冰":"b","凉":"l","函":"h","则":"z","利":"l","加":"j",
    "勤":"q","包":"b","匈":"x","化":"h","北":"b","区":"q","十":"s","华":"h",
    "南":"n","博":"b","卡":"k","卫":"w","印":"y","原":"y","厦":"x","县":"x",
    "及":"j","口":"k","古":"g","台":"t","吉":"j","吐":"t","吕":"l","吴":"w",
    "周":"z","呼":"h","和":"h","咸":"x","哈":"h","哥":"g","唐":"t","喀":"k",
    "善":"s","嘉":"j","嘴":"z","固":"g","国":"g","图":"t","土":"t","圣":"s",
    "圳":"z","坊":"f","坡":"p","坦":"t","埃":"a","城":"c","埗":"b","埠":"b",
    "基":"j","堰":"y","塔":"t","塘":"t","塞":"s","夏":"x","多":"d","大":"d",
    "天":"t","头":"t","奉":"f","奥":"a","委":"w","威":"w","娄":"l","子":"z",
    "孝":"x","孟":"m","宁":"n","安":"a","宏":"h","定":"d","宛":"w","宜":"y",
    "宝":"b","审":"s","宣":"x","家":"j","宾":"b","宿":"s","密":"m","尔":"e",
    "尼":"n","层":"c","屯":"t","山":"s","岛":"d","岩":"y","岭":"l","岳":"y",
    "峡":"x","峪":"y","峰":"f","崇":"c","川":"c","州":"z","左":"z","巴":"b",
    "市":"s","希":"x","常":"c","平":"p","广":"g","庄":"z","庆":"q","库":"k",
    "底":"d","店":"d","廊":"l","延":"y","廷":"t","建":"j","张":"z","律":"l",
    "徐":"x","德":"d","徽":"h","忠":"z","忻":"x","怀":"h","怒":"n","恩":"e",
    "感":"g","成":"c","承":"c","抚":"f","拉":"l","挪":"n","捷":"j","掖":"y",
    "揭":"j","摩":"m","攀":"p","文":"w","斯":"s","新":"x","施":"s","族":"z",
    "旗":"q","无":"w","日":"r","昆":"k","昌":"c","明":"m","星":"x","春":"c",
    "昭":"z","晋":"j","普":"p","景":"j","智":"z","曲":"q","朗":"l","朝":"c",
    "木":"m","本":"b","来":"l","杨":"y","杭":"h","松":"s","林":"l","枝":"z",
    "枣":"z","柳":"l","株":"z","根":"g","格":"g","桂":"g","梁":"l","梅":"m",
    "梧":"w","椰":"y","楞":"l","榆":"y","武":"w","比":"b","毕":"b","水":"s",
    "永":"y","汇":"h","汉":"h","汕":"s","江":"j","池":"c","汾":"f","沂":"y",
    "沈":"s","沙":"s","沧":"c","河":"h","治":"z","泉":"q","法":"f","波":"b",
    "泰":"t","泸":"l","泽":"z","洛":"l","津":"j","洱":"e","洲":"z","济":"j",
    "浙":"z","浦":"p","海":"h","淄":"z","淮":"h","深":"s","清":"q","渭":"w",
    "港":"g","湖":"h","湘":"x","湛":"z","湾":"w","源":"y","溪":"x","滁":"c",
    "满":"m","滨":"b","漯":"l","漳":"z","潍":"w","潭":"t","潮":"c","澳":"a",
    "焦":"j","燕":"y","牙":"y","特":"t","犁":"l","玉":"y","环":"h","珠":"z",
    "理":"l","琼":"q","瑞":"r","甘":"g","田":"t","番":"f","疆":"j","白":"b",
    "百":"b","皇":"h","皖":"w","益":"y","盘":"p","盟":"m","省":"s","石":"s",
    "礁":"j","礼":"l","福":"f","离":"l","秘":"m","秦":"q","绍":"s","绵":"m",
    "缅":"m","罗":"l","美":"m","群":"q","老":"l","耳":"e","聊":"l","肃":"s",
    "肇":"z","胶":"j","腊":"l","自":"z","舌":"s","色":"s","节":"j","芜":"w",
    "芝":"z","芬":"f","花":"h","苏":"s","苗":"m","英":"y","茂":"m","荆":"j",
    "荷":"h","莆":"p","菏":"h","菲":"f","萄":"t","萍":"p","萨":"s","葡":"p",
    "蒙":"m","虹":"h","蚌":"b","行":"x","衡":"h","衢":"q","襄":"x","西":"x",
    "观":"g","许":"x","贝":"b","贡":"g","贤":"x","贵":"g","贺":"h","资":"z",
    "赣":"g","赤":"c","越":"y","路":"l","边":"b","辽":"l","达":"d","运":"y",
    "远":"y","连":"l","迪":"d","通":"t","遂":"s","遵":"z","邢":"x","那":"n",
    "邵":"s","郊":"j","郑":"z","郭":"g","郴":"c","都":"d","鄂":"e","酒":"j",
    "里":"l","重":"c","金":"j","钦":"q","铁":"t","铜":"t","银":"y","锡":"x",
    "锦":"j","镇":"z","长":"c","门":"m","闵":"m","阜":"f","防":"f","阳":"y",
    "阿":"a","陀":"t","陇":"l","陕":"s","陵":"l","随":"s","雅":"y","青":"q",
    "靖":"j","静":"j","非":"f","鞍":"a","韩":"h","音":"y","韶":"s","顺":"s",
    "香":"x","马":"m","驻":"z","鲁":"l","鲜":"x","鸡":"j","鹰":"y","麦":"m",
    "黄":"h","黎":"l","黑":"h","黔":"q","齐":"q","龙":"l"
  };



  function pinyinOf(str) {
    var out = '';
    var s = String(str == null ? '' : str);
    for (var i = 0; i < s.length; i++) {
      var c = s.charAt(i);
      out += PINYIN_INITIAL[c] || c;
    }
    return out;
  }

  // 生成一条记录的可搜索字段（全部预先小写归一，保证匹配快）
  function buildHaystack(texts) {
    var parts = texts.filter(Boolean).map(function (t) { return norm(t); });
    var pinyin = texts.filter(Boolean).map(function (t) { return norm(pinyinOf(t)); });
    return { plain: parts.join('\u0001'), py: pinyin.join('\u0001') };
  }

  function haystackHas(hs, q) {
    if (!hs || !q) return false;
    if (hs.plain.indexOf(q) >= 0) return true;
    return hs.py.indexOf(q) >= 0;
  }

  /* ---------------- 数据加载 ---------------- */
  var cache = null;          // { records: [], loadedAt: 0, failed: [] }
  var loadingPromise = null;
  var CACHE_MS = 5 * 60 * 1000;

  function fetchJson(url, timeoutMs) {
    return new Promise(function (resolve) {
      var done = false;
      var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        if (ctrl) { try { ctrl.abort(); } catch (e) {} }
        resolve(null);
      }, timeoutMs || 8000);

      var opts = { cache: 'no-store' };
      if (ctrl) opts.signal = ctrl.signal;

      fetch(url, opts).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      }).then(function (j) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(j);
      }).catch(function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(null);
      });
    });
  }

  // 统一成数组：支持 [{...}] / {ok,data:[...]} / 按行文本
  function asArray(j) {
    if (!j) return [];
    if (Array.isArray(j)) return j;
    if (Array.isArray(j.data)) return j.data;
    return [];
  }

  // global.json 实际是「国家;链接」按行写的纯文本，不能用 json() 读
  async function loadCountryPages() {
    var map = {};
    var lines = [];
    try {
      var r = await fetch('./global.json?t=' + Date.now(), { cache: 'no-store' });
      if (r.ok) lines = String(await r.text()).split(/\r?\n/);
    } catch (e) { /* 读不到就走兜底表 */ }

    lines.forEach(function (line) {
      var s = String(line).replace(/^\s*\[/, '').replace(/\]\s*$/, '').replace(/[",]/g, '').trim();
      if (!s) return;
      var parts = s.split(';');
      var name = (parts[0] || '').trim();
      var link = (parts[1] || '').trim();
      if (!name) return;
      map[name] = link;
    });

    // 合并兜底表，保证即使 global.json 挂了也能跳转
    for (var k in FALLBACK_COUNTRY_PAGES) {
      if (!map[k]) map[k] = './' + FALLBACK_COUNTRY_PAGES[k];
    }
    return map;
  }

  /* 地景链接 → 目标页 + 查询参数 */
  function sceneryTarget(rawPlace, countryPages) {
    var place = String(rawPlace || '').trim();
    // 1. 先把「塞舌尔群岛高清地景、地形」这类长名字收敛到国家名
    var hitCountry = '';
    var keys = Object.keys(countryPages);
    for (var i = 0; i < keys.length; i++) {
      var c = keys[i];
      if (!c) continue;
      if (place.indexOf(c) >= 0) { hitCountry = c; break; }
      var al = COUNTRY_ALIAS[c] || [];
      for (var j = 0; j < al.length; j++) {
        if (place.toLowerCase().indexOf(al[j]) >= 0) { hitCountry = c; break; }
      }
      if (hitCountry) break;
    }

    if (!hitCountry) {
      // 2. 没命中就带原词去全球地图页那里兜底
      return { url: './scenery.html?q=' + encodeURIComponent(place), page: '' };
    }

    var link = countryPages[hitCountry] || ('./' + (FALLBACK_COUNTRY_PAGES[hitCountry] || ''));
    // global.json 里写的是 ./cn.html，实际文件在 /scenery/ 下
    var file = String(link).replace(/^\.\//, '').replace(/^scenery\//, '');
    var url = './scenery/' + file;

    // 只有「写了具体城市」才带 place，避免和整国条目重复
    var param = '';
    if (place && place !== hitCountry && norm(place).indexOf(norm(hitCountry)) !== 0) {
      param = '?place=' + encodeURIComponent(place);
    }
    return { url: url + param, page: hitCountry };
  }

  function buildSceneryRecords(list, countryPages) {
    var out = [];
    list.forEach(function (item) {
      if (!item) return;
      var place = item.rawProvince || item.name || item.place || '';
      if (!place) return;
      var t = sceneryTarget(place, countryPages);
      var tags = [];
      if (t.page) tags.push(t.page);
      if (item.author && norm(item.author) !== 'none') tags.push('作者：' + item.author);
      if (item.paidLevel && norm(item.paidLevel) !== 'none') tags.push('付费版 ' + item.paidLevel);
      if (item.freeLevel && norm(item.freeLevel) !== 'none') tags.push('免费版 ' + item.freeLevel);

      out.push({
        kind: 'scenery',
        kindLabel: '地景',
        title: place,
        sub: tags.join(' · '),
        url: t.url,
        extra: t.url.indexOf('?') >= 0 ? '' : '（进入地图）',
        hs: buildHaystack([place, item.author, item.remark, t.page, item.freeLevel, item.paidLevel])
      });
    });
    return out;
  }

  function buildItemRecords(list, src) {
    var out = [];
    list.forEach(function (item) {
      if (!item) return;
      var name = item.name || item.title || '';
      if (!name) return;

      // 建筑用 country，飞机用 aircraft / airline / category
      var metaBits = [];
      if (item.country) metaBits.push('国家：' + item.country);
      if (item.aircraft) metaBits.push('机型：' + item.aircraft);
      if (item.airline) metaBits.push('航司：' + item.airline);
      if (item.category) metaBits.push('分类：' + item.category);
      if (item.author) metaBits.push('作者：' + item.author);

      out.push({
        kind: src.key,
        kindLabel: src.label,
        title: name,
        sub: metaBits.join(' · '),
        // 跳到列表页并把名字写进搜索框，落地后能立刻看到它
        url: src.listPage + '?q=' + encodeURIComponent(name),
        extra: '',
        hs: buildHaystack([name, item.country, item.aircraft, item.airline, item.category, item.author, item.description])
      });
    });
    return out;
  }

  /* 社区：创作者 */
  function buildCreatorRecords(list) {
    var out = [];
    (list || []).forEach(function (u) {
      if (!u) return;
      var name = u.authorName || u.displayName || '';
      if (!name) return;
      var bits = [];
      if (u.works) bits.push(u.works + ' 个作品');
      if (u.followers) bits.push(u.followers + ' 粉丝');
      out.push({
        kind: 'creator',
        kindLabel: '创作者',
        title: name,
        sub: bits.join(' · '),
        url: './user.html?id=' + encodeURIComponent(u.id),
        extra: '',
        hs: buildHaystack([name, u.displayName, u.bio]),
      });
    });
    return out;
  }

  /* 社区：论坛帖子 */
  function buildThreadRecords(list) {
    var out = [];
    (list || []).forEach(function (t) {
      if (!t) return;
      var title = t.title || '';
      if (!title) return;
      var bits = [];
      if (t.replyCount) bits.push(t.replyCount + ' 条回复');
      if (t.author) bits.push('作者：' + (t.author.authorName || t.author.displayName || ''));
      out.push({
        kind: 'thread',
        kindLabel: '帖子',
        title: title,
        sub: bits.join(' · '),
        url: './post.html?id=' + encodeURIComponent(t.id),
        extra: '',
        hs: buildHaystack([title, t.body, t.author && t.author.authorName, t.author && t.author.displayName]),
      });
    });
    return out;
  }

  async function loadAll(force) {
    if (!force && cache && (Date.now() - cache.loadedAt) < CACHE_MS) return cache;
    if (!force && loadingPromise) return loadingPromise;

    loadingPromise = (async function () {
      var apiBase = toApiBase();
      var countryPages = await loadCountryPages();
      var failed = [];
      var records = [];

      for (var i = 0; i < SOURCES.length; i++) {
        var src = SOURCES[i];
        var data = null;

        // 数据源只有 D1 接口（历史静态 JSON 已全部迁进数据库并删除）
        var remote = await fetchJson(apiBase + src.api, 8000);
        if (remote && remote.ok && Array.isArray(remote.data)) {
          data = remote.data;
        } else {
          data = [];
          failed.push(src.label);
        }

        if (src.key === 'scenery') {
          records = records.concat(buildSceneryRecords(data, countryPages));
        } else if (src.custom === 'creator') {
          records = records.concat(buildCreatorRecords(data));
        } else if (src.custom === 'thread') {
          records = records.concat(buildThreadRecords(data));
        } else {
          records = records.concat(buildItemRecords(data, src));
        }
      }

      cache = { records: records, loadedAt: Date.now(), failed: failed };
      loadingPromise = null;
      return cache;
    })();

    return loadingPromise;
  }

  /* ---------------- 搜索 ---------------- */
  var KIND_ORDER = { scenery: 0, skin: 1, function: 2, sound: 3, building: 4 };

  function score(rec, q) {
    var t = norm(rec.title);
    if (!t) return 0;
    if (t === q) return 100;
    if (t.indexOf(q) === 0) return 80;
    if (t.indexOf(q) > 0) return 60;
    if (haystackHas(rec.hs, q)) return 30;
    return 0;
  }

  function search(records, keyword) {
    var q = norm(keyword);
    if (!q) return [];
    var scored = [];
    for (var i = 0; i < records.length; i++) {
      var s = score(records[i], q);
      if (s > 0) scored.push({ rec: records[i], s: s, idx: i });
    }
    scored.sort(function (a, b) {
      if (b.s !== a.s) return b.s - a.s;
      var ko = (KIND_ORDER[a.rec.kind] || 0) - (KIND_ORDER[b.rec.kind] || 0);
      if (ko !== 0) return ko;
      return a.idx - b.idx;
    });

    // 每类限量，让结果覆盖更多分类
    var perKind = {};
    var out = [];
    for (var j = 0; j < scored.length && out.length < MAX_TOTAL; j++) {
      var k = scored[j].rec.kind;
      perKind[k] = (perKind[k] || 0) + 1;
      if (perKind[k] > MAX_PER_KIND) continue;
      out.push(scored[j].rec);
    }
    return out;
  }

  /* ---------------- 界面 ---------------- */
  var STYLE_ID = 'hsl-search-style';
  var CSS = [
    '.hsl-search{width:100%;position:relative;z-index:60}',
    '.hsl-search-box{display:flex;align-items:center;gap:10px;background:rgba(30,41,59,.9);border:1px solid rgba(255,255,255,.16);border-radius:14px;padding:0 16px;height:54px;transition:border-color .2s,box-shadow .2s,background .2s}',
    '.hsl-search-box:focus-within{border-color:#60a5fa;box-shadow:0 0 0 4px rgba(96,165,250,.14);background:rgba(30,41,59,.98)}',
    '.hsl-search-icon{font-size:17px;color:#94a3b8;flex:0 0 auto}',
    '.hsl-search-input{flex:1;min-width:0;background:transparent;border:0;outline:none;color:#e2e8f0;font-size:1rem;font-family:inherit}',
    '.hsl-search-input::placeholder{color:#64748b}',
    '.hsl-search-clear{flex:0 0 auto;border:0;background:rgba(148,163,184,.16);color:#cbd5e1;width:24px;height:24px;border-radius:50%;cursor:pointer;font-size:14px;line-height:1;display:none;align-items:center;justify-content:center;padding:0}',
    '.hsl-search-clear.on{display:flex}',
    '.hsl-search-clear:hover{background:rgba(148,163,184,.3);color:#fff}',
    '.hsl-search-kbd{flex:0 0 auto;font-size:.72rem;color:#94a3b8;border:1px solid rgba(255,255,255,.14);border-radius:6px;padding:2px 6px}',

    '.hsl-search-panel{position:absolute;left:0;right:0;top:calc(100% + 10px);background:#131f36;border:1px solid rgba(255,255,255,.14);border-radius:16px;box-shadow:0 24px 60px rgba(0,0,0,.55);max-height:min(62vh,520px);overflow-y:auto;display:none;padding:8px}',
    '.hsl-search-panel.open{display:block}',
    '.hsl-search-hint{padding:14px 14px;color:#94a3b8;font-size:.86rem;line-height:1.6}',

    '.hsl-search-group{padding:6px 0 2px}',
    '.hsl-search-glabel{display:flex;align-items:center;gap:8px;padding:6px 12px 4px;font-size:.74rem;letter-spacing:.08em;color:#7c8aa5;text-transform:uppercase}',
    '.hsl-search-glabel i{width:6px;height:6px;border-radius:50%;display:inline-block;background:#60a5fa}',
    '.hsl-search-glabel.scenery i{background:#22c55e}',
    '.hsl-search-glabel.skin i{background:#60a5fa}',
    '.hsl-search-glabel.function i{background:#10b981}',
    '.hsl-search-glabel.sound i{background:#f59e0b}',
    '.hsl-search-glabel.building i{background:#a855f7}',
    '.hsl-search-glabel.creator i{background:#ec4899}',
    '.hsl-search-glabel.thread i{background:#14b8a6}',

    '.hsl-search-item{display:flex;align-items:center;gap:12px;padding:10px 12px;border-radius:11px;cursor:pointer;text-decoration:none;color:inherit;transition:background .15s}',
    '.hsl-search-item:hover,.hsl-search-item.active{background:rgba(96,165,250,.16)}',
    '.hsl-search-badge{flex:0 0 auto;font-size:.72rem;font-weight:700;padding:3px 8px;border-radius:6px;background:rgba(96,165,250,.18);color:#93c5fd;white-space:nowrap}',
    '.hsl-search-badge.scenery{background:rgba(34,197,94,.18);color:#86efac}',
    '.hsl-search-badge.function{background:rgba(16,185,129,.18);color:#6ee7b7}',
    '.hsl-search-badge.sound{background:rgba(245,158,11,.18);color:#fcd34d}',
    '.hsl-search-badge.building{background:rgba(168,85,247,.18);color:#d8b4fe}',
    '.hsl-search-badge.creator{background:rgba(236,72,153,.18);color:#f9a8d4}',
    '.hsl-search-badge.thread{background:rgba(20,184,166,.18);color:#5eead4}',
    '.hsl-search-texts{flex:1;min-width:0}',
    '.hsl-search-title{font-size:.95rem;color:#e8eefb;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.hsl-search-title em{font-style:normal;color:#93c5fd;background:rgba(96,165,250,.2);border-radius:3px;padding:0 2px}',
    '.hsl-search-sub{font-size:.78rem;color:#8fa0bd;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.hsl-search-go{flex:0 0 auto;color:#64748b;font-size:1rem}',
    '.hsl-search-more{width:100%;text-align:left;border:0;background:transparent;color:#93c5fd;font-size:.82rem;padding:8px 12px;cursor:pointer;font-family:inherit;border-radius:9px}',
    '.hsl-search-more:hover{background:rgba(96,165,250,.12)}',
    '.hsl-search-foot{padding:8px 12px 4px;color:#64748b;font-size:.75rem;border-top:1px solid rgba(255,255,255,.07);margin-top:6px}',

    '@media (max-width:640px){.hsl-search-box{height:48px;padding:0 13px}.hsl-search-input{font-size:.94rem}.hsl-search-kbd{display:none}.hsl-search-panel{max-height:60vh}}'
  ].join('\n');

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // 高亮命中部分（只处理标题）
  function highlight(title, keyword) {
    var q = String(keyword || '').trim();
    if (!q) return esc(title);
    var lower = String(title).toLowerCase();
    var i = lower.indexOf(q.toLowerCase());
    if (i < 0) return esc(title);
    return esc(title.slice(0, i)) + '<em>' + esc(title.slice(i, i + q.length)) + '</em>' + esc(title.slice(i + q.length));
  }

  /* ---------------- 组件 ---------------- */
  function mount(target) {
    injectStyle();

    var root, input, panel, clearBtn;

    if (typeof target === 'string') {
      var host = document.querySelector(target);
      if (!host) return null;
      root = document.createElement('div');
      root.className = 'hsl-search';
      root.innerHTML =
        '<div class="hsl-search-box">' +
        '<span class="hsl-search-icon">🔍</span>' +
        '<input class="hsl-search-input" type="search" autocomplete="off" spellcheck="false" ' +
        'placeholder="搜索地景、涂装、功能、音效、建筑…" aria-label="全站搜索">' +
        '<button type="button" class="hsl-search-clear" aria-label="清空">×</button>' +
        '<span class="hsl-search-kbd">Ctrl K</span>' +
        '</div>' +
        '<div class="hsl-search-panel" role="listbox"></div>';
      host.appendChild(root);
      input = root.querySelector('.hsl-search-input');
      panel = root.querySelector('.hsl-search-panel');
      clearBtn = root.querySelector('.hsl-search-clear');
    } else if (target && target.nodeType === 1) {
      // 传进来的是已有输入框：直接在它后面挂面板
      input = target;
      root = input.parentNode;
      root.style.position = 'relative';
      panel = document.createElement('div');
      panel.className = 'hsl-search-panel';
      root.appendChild(panel);
      clearBtn = null;
    } else {
      return null;
    }

    var state = { items: [], active: -1, expanded: false, keyword: '' };

    function openPanel() { panel.classList.add('open'); }
    function closePanel() { panel.classList.remove('open'); state.active = -1; }

    function render() {
      var kw = state.keyword;
      if (!kw) {
        panel.innerHTML = '<div class="hsl-search-hint">输入关键词开始搜索 —— 可以搜地景名、城市、国家、机型、航司、作者，也能搜拼音首字母（比如 <b>sh</b> → 上海）。</div>';
        return;
      }

      if (!state.items.length) {
        panel.innerHTML = '<div class="hsl-search-hint">没有找到与「' + esc(kw) + '」相关的内容。<br>' +
          '试试只输入几个字，或者换个说法。</div>';
        return;
      }

      var limit = state.expanded ? state.items.length : Math.min(state.items.length, 12);
      var html = '';
      var lastKind = '';
      for (var i = 0; i < limit; i++) {
        var it = state.items[i];
        if (it.kind !== lastKind) {
          lastKind = it.kind;
          html += '<div class="hsl-search-glabel ' + it.kind + '"><i></i>' + esc(it.kindLabel) + '</div>';
        }
        html += '<a class="hsl-search-item' + (i === state.active ? ' active' : '') + '" ' +
          'href="' + esc(it.url) + '" data-i="' + i + '" role="option">' +
          '<span class="hsl-search-badge ' + it.kind + '">' + esc(it.kindLabel) + '</span>' +
          '<span class="hsl-search-texts">' +
          '<span class="hsl-search-title">' + highlight(it.title, kw) + '</span>' +
          (it.sub ? '<span class="hsl-search-sub">' + esc(it.sub) + '</span>' : '') +
          '</span>' +
          '<span class="hsl-search-go">↵</span>' +
          '</a>';
      }
      if (!state.expanded && state.items.length > limit) {
        html += '<button type="button" class="hsl-search-more" data-more="1">还有 ' +
          (state.items.length - limit) + ' 条结果，点这里全部显示</button>';
      }
      var failed = cache && cache.failed && cache.failed.length
        ? '<div class="hsl-search-foot">部分数据源暂时不可用：' + esc(cache.failed.join('、')) + '</div>'
        : '<div class="hsl-search-foot">共 ' + state.items.length + ' 条结果 · ↑↓ 选择 · Enter 打开</div>';
      panel.innerHTML = html + failed;
    }

    function runSearch(kw) {
      state.keyword = kw;
      state.expanded = false;
      state.active = -1;
      openPanel();

      if (!cache) {
        panel.innerHTML = '<div class="hsl-search-hint">正在加载全站数据…</div>';
      }

      loadAll(false).then(function (c) {
        if (state.keyword !== kw) return;
        state.items = search(c.records, kw);
        render();
      });
    }

    function go(item) {
      if (item && item.url) window.location.href = item.url;
    }

    var timer = 0;
    input.addEventListener('input', function () {
      var v = input.value.trim();
      if (clearBtn) clearBtn.classList.toggle('on', !!v);
      clearTimeout(timer);
      if (!v) { state.keyword = ''; state.items = []; render(); return; }
      timer = setTimeout(function () { runSearch(v); }, 140);
    });

    input.addEventListener('focus', function () {
      // 聚焦即预热：用户还没打字就把数据拉下来，输入时不用等
      loadAll(false);
      if (input.value.trim()) { runSearch(input.value.trim()); }
      else { if (!state.keyword) render(); openPanel(); }
    });

    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { closePanel(); input.blur(); return; }
      if (!panel.classList.contains('open')) return;
      var n = state.items.length;
      if (e.key === 'ArrowDown' && n) {
        e.preventDefault();
        state.active = (state.active + 1) % Math.min(n, state.expanded ? n : 12);
        render();
        scrollActive();
      } else if (e.key === 'ArrowUp' && n) {
        e.preventDefault();
        state.active = (state.active - 1 + Math.min(n, state.expanded ? n : 12)) % Math.min(n, state.expanded ? n : 12);
        render();
        scrollActive();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (state.active >= 0 && state.items[state.active]) go(state.items[state.active]);
        else if (state.items.length) go(state.items[0]);
      }
    });

    function scrollActive() {
      var el = panel.querySelector('.hsl-search-item.active');
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
    }

    panel.addEventListener('click', function (e) {
      var more = e.target.closest('[data-more]');
      if (more) { state.expanded = true; render(); return; }
      var a = e.target.closest('.hsl-search-item');
      if (!a) return;
      var idx = parseInt(a.getAttribute('data-i'), 10);
      if (!isNaN(idx) && state.items[idx]) {
        // 交给浏览器处理 href（保留 Ctrl/中键开新标签的能力），这里只在普通点击时补一次
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        go(state.items[idx]);
      }
    });

    panel.addEventListener('mousemove', function (e) {
      var a = e.target.closest('.hsl-search-item');
      if (!a) return;
      var idx = parseInt(a.getAttribute('data-i'), 10);
      if (!isNaN(idx) && idx !== state.active) {
        state.active = idx;
        Array.prototype.forEach.call(panel.querySelectorAll('.hsl-search-item'), function (el) {
          el.classList.toggle('active', parseInt(el.getAttribute('data-i'), 10) === idx);
        });
      }
    });

    if (clearBtn) {
      clearBtn.addEventListener('click', function () {
        input.value = '';
        clearBtn.classList.remove('on');
        state.keyword = '';
        state.items = [];
        render();
        input.focus();
      });
    }

    document.addEventListener('click', function (e) {
      if (!root.contains(e.target)) closePanel();
    });

    document.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault();
        input.focus();
        input.select();
      }
    });

    // 关键：Esc 之外的全局快捷键不能抢走输入焦点
    if (!state.keyword) render();

    return {
      focus: function () { input.focus(); },
      search: function (kw) { input.value = kw; clearBtn && clearBtn.classList.toggle('on', !!kw); runSearch(kw); },
      reload: function () { cache = null; return loadAll(true); }
    };
  }

  global.HSLSearch = {
    mount: mount,
    loadAll: loadAll,
    search: search,
    // 暴露给国家页/列表页做「落地高亮」用
    util: { norm: norm, pinyinOf: pinyinOf, sceneryTarget: sceneryTarget },
    SOURCES: SOURCES
  };
})(window);
