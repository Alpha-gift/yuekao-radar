/* 历年岗位页逻辑（history.html）
 *
 * 独立成外部文件的原因：正式站的 CSP 是 script-src 'self'，内联脚本会被拦掉。
 *
 * 数据分年加载：一年岗位表 7-9MB，三年就是 25MB，不能一次全下。
 * 最新一轮是 window.__JOBS，历史年度是 window.__JOBS_2024 / __JOBS_2025，
 * 变量名必须分开，否则后加载的会把前一个覆盖掉。
 */
(function () {
  'use strict';

  var YI = window.__YK_YEARS || { years: [], meta: {} };
  var CROSS = window.__YK_CROSS || { chains: {} };
  // 单位代码 -> 单位名。cross.js 里单独带的一份，因为链条的 key 只有代码，
  // 卡片标题要写单位名（「单位代码 1990009」对考生等于没说）。
  var UNITS = CROSS.units || {};
  var YEARS = YI.years.length ? YI.years : [2024, 2025, 2026];
  // 最新一轮的数据在 data/ 根目录，历史年度在 data/years/<年>/。
  // 这个值必须跟着数据走，写死的话换年度后新一年度会去 data/years/2027/ 找 → 404。
  var LATEST = YEARS.length ? YEARS[YEARS.length - 1] : 2026;
  // 每年报名快照的时点，来自 data/years/index.js 的 meta[y].applyAt
  var APPLY_AT = {};
  YEARS.forEach(function (y) {
    var m = YI.meta && YI.meta[y];
    if (m && m.applyAt) APPLY_AT[y] = m.applyAt;
  });
  var LV_KEY = { '研究生': 'postgraduate', '本科': 'undergraduate', '大专': 'college' };

  var jobs = {};      // year -> 岗位数组
  var majors = {};    // year -> 专业目录
  var catOf = {};     // 专业代码 -> 两位大类代码
  var state = { lv: '研究生', major: null };

  function E(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function tag(y) { return y === LATEST ? '' : '_' + y; }
  function dir(y) { return y === LATEST ? 'data/' : 'data/years/' + y + '/'; }

  function loadScript(src) {
    return new Promise(function (res, rej) {
      var s = document.createElement('script');
      s.src = src;
      s.onload = res;
      s.onerror = function () { rej(new Error('加载失败 ' + src)); };
      document.head.appendChild(s);
    });
  }

  async function loadYear(y) {
    if (jobs[y]) return;
    var t = tag(y);
    if (!window['__JOBS' + t]) await loadScript(dir(y) + 'jobs.js');
    if (!window['__MAJORS' + t]) await loadScript(dir(y) + 'majors.js');
    jobs[y] = window['__JOBS' + t] || [];
    majors[y] = window['__MAJORS' + t] || null;
    buildCatMap(y);
  }

  // 专业代码 -> 大类（两位），用于「岗位只写了 02 这种大类代码」的匹配
  function buildCatMap(y) {
    var m = majors[y];
    if (!m || !m.majors) return;
    m.majors.forEach(function (it) {
      var g = (it.category || '').match(/(\d{2})/);
      if (g) catOf[it.code] = g[1];
    });
  }

  /* 与首页 majorPass 完全一致的判断：
     ① 岗位专业代码与我的相同
     ② 岗位写的是我的上级门类/学科（前缀）
     ③ 岗位只写了两位大类代码，且我属于该大类
     另外：该学历层次写「不限专业」时直接通过。 */
  function pass(job, major) {
    var lk = LV_KEY[major.level];
    if ((job.unlimitedLevels || []).indexOf(lk) >= 0) return true;
    var codes = (job.majors || {})[lk] || [];
    if (!codes.length) return false;
    var u = major.code;
    for (var i = 0; i < codes.length; i++) {
      var c = codes[i];
      if (c === u) return true;
      if (c.length < u.length && u.indexOf(c) === 0) return true;
      if (/^\d{2}$/.test(c) && catOf[u] === c) return true;
    }
    return false;
  }

  /* 可搜索的专业池：具体专业 + 大类下的学科/类 + 大类本身。
     只查 majors.majors 会漏掉「计算机科学与技术」这种学科名（它不是具体专业），
     而考生按名字搜的往往正是学科，必须一起收进来。 */
  function poolOf(y, lv) {
    var m = majors[y];
    if (!m) return [];
    var key = lv === '研究生' ? 'postgraduate' : (lv === '本科' ? 'undergraduate' : 'college');
    var out = [], seen = {};
    function push(code, name) {
      if (!code || !name || seen[code]) return;
      seen[code] = 1;
      out.push({ code: code, name: name, level: lv });
    }
    (m.majors || []).forEach(function (it) {
      if (it.level === lv) push(it.code, it.name);
    });
    (m.categories || []).forEach(function (c) {
      (c[key] || []).forEach(function (it) { push(it.code, it.name); });
      push(c.code, c.name);
    });
    return out;
  }

  function searchMajor(kw) {
    kw = (kw || '').trim();
    if (!kw) return [];
    var seen = {}, out = [];
    YEARS.forEach(function (y) {
      poolOf(y, state.lv).forEach(function (it) {
        if (it.name.indexOf(kw) < 0) return;
        if (seen[it.code]) return;
        seen[it.code] = 1;
        out.push(it);
      });
    });
    out.sort(function (a, b) {
      var sa = a.name === kw ? 0 : (a.name.indexOf(kw) === 0 ? 1 : 2);
      var sb = b.name === kw ? 0 : (b.name.indexOf(kw) === 0 ? 1 : 2);
      return sa - sb || a.name.length - b.name.length;
    });
    return out.slice(0, 12);
  }

  function renderSug() {
    var hits = searchMajor(E('mIn').value);
    E('sug').innerHTML = hits.map(function (h) {
      return '<button type="button" data-code="' + esc(h.code) + '" data-name="' + esc(h.name) + '">' +
        esc(h.name) + '（' + esc(h.code) + '）</button>';
    }).join('');
    Array.prototype.forEach.call(E('sug').querySelectorAll('button'), function (b) {
      b.addEventListener('click', function () {
        state.major = { code: b.dataset.code, name: b.dataset.name, level: state.lv };
        E('picked').innerHTML = '已选：<b>' + esc(state.major.name) + '</b>（' +
          esc(state.major.code) + '，' + esc(state.lv) + '）';
        E('goBtn').disabled = false;
        E('sug').innerHTML = '';
      });
    });
  }

  async function query() {
    if (!state.major) return;
    E('goBtn').disabled = true;
    E('resCards').innerHTML = '<div class="hx-loading">正在逐年计算…</div>';
    for (var i = 0; i < YEARS.length; i++) {
      try { await loadYear(YEARS[i]); }
      catch (e) {
        E('resCards').innerHTML = '<div class="hx-empty">数据加载失败：' + esc(e.message) + '</div>';
        E('goBtn').disabled = false;
        return;
      }
    }
    renderResult();
    E('goBtn').disabled = false;
  }

  function deltaHTML(cur, prev) {
    if (prev == null) return '<span class="d flat">—</span>';
    var d = cur - prev;
    if (d === 0) return '<span class="d flat">与上一年相同</span>';
    return '<span class="d ' + (d > 0 ? 'up' : 'down') + '">较上一年 ' +
      (d > 0 ? '+' : '') + d + ' 个</span>';
  }

  function renderResult() {
    var prev = null;
    E('resCards').innerHTML = YEARS.map(function (y) {
      var list = jobs[y] || [];
      var n = list.filter(function (j) { return pass(j, state.major); }).length;
      var html = '<div class="hx-card"><div class="y">' + y + ' 年度</div>' +
        '<div class="n">' + n.toLocaleString() + '</div>' +
        '<div class="u">个岗位接受这个专业</div>' + deltaHTML(n, prev) + '</div>';
      prev = n;
      return html;
    }).join('');
    renderByRegion();
  }

  /* 同一个条件按地区分开看——考生真正会关心「珠三角我还能报几个」 */
  function renderByRegion() {
    var regions = ['珠三角', '粤东', '粤西', '粤北'];
    var loaded = YEARS.filter(function (y) { return jobs[y]; });
    if (!loaded.length) return;
    var cnt = loaded.map(function (y) {
      var m = {};
      jobs[y].forEach(function (j) {
        if (!pass(j, state.major)) return;
        var g = j.regionGroup || '其他';
        m[g] = (m[g] || 0) + 1;
      });
      return m;
    });
    var html = '<table class="hx-table hx-region"><thead><tr><th>' +
      esc(state.major.name) + ' 按地区</th>' +
      loaded.map(function (y) { return '<th>' + y + '</th>'; }).join('') +
      '<th>较上一年</th></tr></thead><tbody>';
    regions.forEach(function (r) {
      var arr = cnt.map(function (m) { return m[r] || 0; });
      var i = arr.length - 1;
      var d = i >= 1 ? arr[i] - arr[i - 1] : null;
      var dcell = d == null ? '<td class="na">—</td>'
        : (d === 0 ? '<td class="delta flat">持平</td>'
          : '<td class="delta ' + (d > 0 ? 'up' : 'down') + '">' + (d > 0 ? '+' : '') + d + '</td>');
      html += '<tr><td>' + r + '</td>' +
        arr.map(function (v) { return '<td>' + v.toLocaleString() + '</td>'; }).join('') +
        dcell + '</tr>';
    });
    html += '</tbody></table>';
    var box = E('regionSub');
    if (box) box.innerHTML = html;
  }

  function groupCount(list, key) {
    var out = {};
    list.forEach(function (j) { out[j[key]] = (out[j[key]] || 0) + 1; });
    return out;
  }

  function renderScale() {
    var regions = ['珠三角', '粤东', '粤西', '粤北'];
    var systems = ['党政机关', '乡镇街道', '公检法司'];
    var loaded = YEARS.filter(function (y) { return jobs[y]; });
    if (!loaded.length) return;

    var rowTotal = loaded.map(function (y) { return jobs[y].length; });
    var rowHc = loaded.map(function (y) {
      return jobs[y].reduce(function (s, j) { return s + (j.headcount || 0); }, 0);
    });
    var rc = loaded.map(function (y) { return groupCount(jobs[y], 'regionGroup'); });
    var sc = loaded.map(function (y) { return groupCount(jobs[y], 'systemGroup'); });

    function deltaCell(arr) {
      var i = arr.length - 1;
      if (i < 1) return '<td class="na">—</td>';
      var d = arr[i] - arr[i - 1];
      if (d === 0) return '<td class="delta flat">持平</td>';
      return '<td class="delta ' + (d > 0 ? 'up' : 'down') + '">' + (d > 0 ? '+' : '') + d + '</td>';
    }
    function row(label, arr, bold) {
      return '<tr><td>' + (bold ? '<b>' + label + '</b>' : label) + '</td>' +
        arr.map(function (v) {
          return '<td>' + (bold ? '<b>' : '') + v.toLocaleString() + (bold ? '</b>' : '') + '</td>';
        }).join('') + deltaCell(arr) + '</tr>';
    }

    var html = '<table class="hx-table"><thead><tr><th>类别</th>' +
      loaded.map(function (y) { return '<th>' + y + '</th>'; }).join('') +
      '<th>较上一年</th></tr></thead><tbody>';
    html += row('岗位总数', rowTotal, true);
    html += row('计划招录人数', rowHc, false);
    html += '<tr class="sub"><td colspan="' + (loaded.length + 2) + '">按地区</td></tr>';
    regions.forEach(function (r) {
      html += row(r, rc.map(function (m) { return m[r] || 0; }), false);
    });
    html += '<tr class="sub"><td colspan="' + (loaded.length + 2) + '">按系统</td></tr>';
    systems.forEach(function (s) {
      html += row(s, sc.map(function (m) { return m[s] || 0; }), false);
    });
    html += '</tbody></table>';
    E('scaleTable').innerHTML = html;
  }

  /* ---------------- 三、招录结构（门槛 / 系统 / 学历） ----------------
     为什么门槛用占比：四年岗位总数 12179 → 8211，差三千多个。
     直接比绝对数，看到的是「整体缩招」；比占比，才看得出
     「缩的主要是不限专业的那批」——这才是对考生有用的一句话。

     变化列用「百分点」不用「%」：
     8.4% → 5.7% 是 -2.7pp，说成 -32% 会被读成岗位数少了三分之一。 */
  function renderStructure() {
    var loaded = YEARS.filter(function (y) { return jobs[y]; });
    if (!loaded.length) return;

    var tot = loaded.map(function (y) { return jobs[y].length; });

    function countBy(y, get) {
      var n = 0;
      jobs[y].forEach(function (j) { if (get(j)) n++; });
      return n;
    }
    function head(first, lastLabel) {
      return '<thead><tr><th>' + first + '</th>' +
        loaded.map(function (y) { return '<th>' + y + '</th>'; }).join('') +
        '<th>' + (lastLabel || '较上一年') + '</th></tr></thead>';
    }

    // 数量型：红涨绿跌（涨红跌绿是这个站一贯的约定）
    function numRow(label, arr) {
      var i = arr.length - 1;
      var d = i >= 1 ? arr[i] - arr[i - 1] : null;
      var cell = d == null ? '<td class="na">—</td>'
        : (d === 0 ? '<td class="delta flat">持平</td>'
          : '<td class="delta ' + (d > 0 ? 'up' : 'down') + '">' +
            (d > 0 ? '+' : '') + d.toLocaleString() + '</td>');
      return '<tr><td>' + label + '</td>' +
        arr.map(function (v) { return '<td>' + v.toLocaleString() + '</td>'; }).join('') +
        cell + '</tr>';
    }

    // 占比型：变化列保持中性灰。门槛上升是「更严」，
    // 用红色会被当成「好消息」（红=涨），语义反了。
    function pctRow(label, get) {
      var arr = loaded.map(function (y, i) { return 100 * countBy(y, get) / tot[i]; });
      var i = arr.length - 1;
      var d = i >= 1 ? arr[i] - arr[i - 1] : null;
      var cell = d == null ? '<td class="na">—</td>'
        : '<td class="delta">' + (d > 0 ? '+' : '') + d.toFixed(1) + '</td>';
      return '<tr><td>' + label + '</td>' +
        arr.map(function (v) { return '<td>' + v.toFixed(1) + '%</td>'; }).join('') +
        cell + '</tr>';
    }

    var gates = [
      ['专业不限', function (j) { return j.majorUnlimited; }],
      ['限应届毕业生', function (j) { return (j.freshGrad || '否') !== '否'; }],
      ['要求中共党员', function (j) { return j.requirements.party; }],
      ['需 2 年基层经历', function (j) { return j.exp2y; }],
      ['需心理素质测评', function (j) { return j.psychTest; }],
      ['需通过法考', function (j) { return j.requirements.lawCert; }],
      ['限男性', function (j) { return j.requirements.gender === 'male'; }],
      ['限女性', function (j) { return j.requirements.gender === 'female'; }]
    ];

    var html = '<table class="hx-table"><caption class="hx-cap">门槛结构（占当年岗位总数的比例）</caption>' +
      head('条件', '较上一年（百分点）');
    html += '<tbody>';
    gates.forEach(function (g) { html += pctRow(g[0], g[1]); });
    html += '</tbody></table>';
    html += '<p class="hx-tip">变化列是<b>百分点</b>，不是百分比。「专业不限」8.4% → 5.1% 是降了 3.3 个百分点，不是降了 3.3%。</p>';

    // 系统：用细分的 6 类，不用粗的 3 类 —— 粗分把法院检察院并进「公检法司」，
    // 看不出「法院缩招、公安扩招」这种反向变化
    var systems = ['县以上机关', '乡镇机关', '公安', '法院', '检察院', '监狱戒毒'];
    html += '<table class="hx-table"><caption class="hx-cap">各系统的岗位数</caption>' + head('系统') + '<tbody>';
    systems.forEach(function (sys) {
      html += numRow(sys, loaded.map(function (y) {
        return countBy(y, function (j) { return j.system === sys; });
      }));
    });
    html += '</tbody></table>';

    // 学历按「最低门槛」归并：要求研究生的岗，本科生报不了，不能算进本科可报
    function eduTier(j) {
      if (j.education === '研究生') return 'onlyPost';
      if (j.education === '本科' || j.education === '本科以上') return 'bach';
      return 'college';   // 大专以上 / 大专、本科
    }
    var tiers = [
      ['仅研究生可报', 'onlyPost'],
      ['本科及以上可报', 'bach'],
      ['大专及以上可报', 'college']
    ];
    html += '<table class="hx-table"><caption class="hx-cap">最低学历要求</caption>' + head('学历门槛') + '<tbody>';
    tiers.forEach(function (t) {
      html += numRow(t[0], loaded.map(function (y) {
        return countBy(y, function (j) { return eduTier(j) === t[1]; });
      }));
    });
    html += '</tbody></table>';

    html += '<p class="hx-tip">三张表都来自官方职位表原始字段，没有估算；「较上一年」只对比最后两年。</p>';
    E('structBox').innerHTML = html;
  }

  function renderCross() {
    var chains = CROSS.chains || {};
    var keys = Object.keys(chains);
    keys.sort(function (a, b) {
      var ca = Object.keys(chains[a]).length, cb = Object.keys(chains[b]).length;
      if (ca !== cb) return cb - ca;
      var sa = 0, sb = 0;
      YEARS.forEach(function (y) {
        if (chains[a][y]) sa += chains[a][y].hc;
        if (chains[b][y]) sb += chains[b][y].hc;
      });
      return sb - sa;
    });
    // 「每个年度都在」的说法要跟着年份数量走：以前固定写「三年都在」，
    // 加进 2027 之后就成了错话
    var full = keys.filter(function (k) { return Object.keys(chains[k]).length >= YEARS.length; }).length;
    // 只列前 30 个，所以必须写明「只是前 30」——
    // 不然会让人以为全网只有 30 个岗位能跨年对比
    var SHOW = 30;
    var shown = Math.min(keys.length, SHOW);
    E('crossSub').textContent =
      '能确认是「同一个岗位」的有 ' + keys.length + ' 个（其中 ' + full + ' 个 ' + YEARS.length + ' 个年度都在）。' +
      (shown < keys.length ? '下面按覆盖的年度数、招录人数排序，只列前 ' + shown + ' 个。' : '') +
      '同一单位同一年出现多个同名岗位时无法确定对应关系，已排除 ' + (CROSS.ambiguous || 0) +
      ' 组，不做猜测。';

    var rows = [
      ['招录人数', 'hc', function (v) { return v + ' 人'; }],
      ['学历要求', 'edu', function (v) { return v; }],
      ['学位要求', 'deg', function (v) { return v; }],
      ['专业要求条数', 'majorN', function (v) { return v === 0 ? '不限' : v + ' 条'; }],
      ['基层工作经历', 'exp2y', function (v) { return v ? '要求' : '不限'; }],
      ['限应届', 'fresh', function (v) { return v || '—'; }],
      ['报名人数', 'applied', function (v) { return v + ' 人'; }]
    ];

    E('crossList').innerHTML = keys.slice(0, SHOW).map(function (k, ki) {
      var parts = k.split('|');
      var chain = chains[k];
      var cells = function (field, fmt) {
        return YEARS.map(function (y) {
          var c = chain[y];
          if (!c) return '<td class="na">当年无此岗</td>';
          var v = c[field];
          if (v == null) {
            return field === 'applied'
              ? '<td class="na">无（官方未公布）</td>'
              : '<td class="na">—</td>';
          }
          return '<td>' + esc(fmt(v)) + '</td>';
        }).join('');
      };
      // 标题行必须能一眼看出「哪个单位、什么岗位」。
      // 以前这里只写「单位代码 1990009」，结果两条「四级主任科员」长得一模一样，
      // 考生根本不知道一个是省委统战部、一个是省委政法委——代码等于没写。
      var uid = parts[0];
      var ys = YEARS.filter(function (y) { return chain[y]; });
      var last = chain[ys[ys.length - 1]] || {};
      var unitName = UNITS[uid] || '（职位表未给单位名）';
      var line2 = [(last.region || ''), ys.join(' / ') + ' 有招', '单位代码 ' + uid]
        .filter(function (s) { return s; }).join(' · ');

      return '<details class="hx-item"' + (ki < 2 ? ' open' : '') + '><summary>' +
        '<div class="hx-h">' +
          '<div class="hx-h1"><b>' + esc(unitName) + '</b>' +
            '<span class="hx-h1t">' + esc(parts[1] || '') + '</span></div>' +
          '<div class="hx-h2">' + esc(line2) + '</div>' +
        '</div>' +
        '</summary><table class="hx-cross"><thead><tr><th></th>' +
        YEARS.map(function (y) { return '<th>' + y + '</th>'; }).join('') +
        '</tr></thead><tbody>' + rows.map(function (r) {
          return '<tr><th>' + r[0] + '</th>' + cells(r[1], r[2]) + '</tr>';
        }).join('') + '</tbody></table></details>';
    }).join('');
  }

  /* ---------------- 报名情况（只有导入过快照的年度才有） ----------------
     官方每年只在报名期分几个时点公布，过期不存档，所以历年大多没有。
     这里自动找「有报名数据的那一年」，找不到就整块隐藏，而不是写死某个年度。 */
  function applyYear() {
    for (var i = YEARS.length - 1; i >= 0; i--) {
      var list = jobs[YEARS[i]] || [];
      for (var k = 0; k < list.length; k++) {
        if (list[k].applied != null) return YEARS[i];
      }
    }
    return null;
  }

  function renderApply() {
    var y = applyYear();
    var list = y ? (jobs[y] || []) : [];
    var withA = list.filter(function (j) { return j.applied != null && j.headcount > 0; });

    // 标题跟着「哪一年有数据」走，并写明那个年度的快照时点。
    // 以前这里写死「唯一留存下来的一年」和「截至 2025-10-22」，导入 2027 之后就全错了。
    var titleEl = document.querySelector('#applySection h2');
    if (titleEl) {
      titleEl.textContent = y
        ? y + ' 年度报名情况（截至 ' + (APPLY_AT[y] || '官方公布时点') + '）'
        : '报名情况';
    }

    if (!withA.length) {
      E('applyBox').innerHTML = '<div class="hx-empty">该年度没有官方报名数据。</div>';
      return;
    }

    var top = withA.slice().sort(function (a, b) { return b.applied - a.applied; }).slice(0, 8);
    var zeroC = withA.filter(function (j) { return j.applied === 0; });
    var zero = zeroC.slice().sort(function (a, b) { return b.headcount - a.headcount; }).slice(0, 8);
    var total = withA.reduce(function (s, j) { return s + j.applied; }, 0);

    var rowHTML = function (j) {
      return '<div class="hx-row"><div class="m"><b>' + esc(j.unit) + '</b> <span>' +
        esc(j.title) + ' · ' + esc(j.region) + ' · 招 ' + j.headcount + ' 人</span></div>' +
        '<div class="v">' + j.applied + ' 人</div></div>';
    };

    E('applyBox').innerHTML =
      '<div class="hx-note">截至 <b>' + esc(APPLY_AT[y] || '官方公布时点') + '</b>：全省 <b>' +
      total.toLocaleString() + '</b> 人报名，' + withA.length.toLocaleString() +
      ' 个岗位有数据，其中 <b>' + zeroC.length + '</b> 个岗位无人报名。' +
      '这是报名期内的过程数据，报名截止前人数还会增长，<b>不是最终报名人数</b>。</div>' +
      '<div class="hx-apply">' +
      '<div class="hx-box"><div class="hx-box-head">报名人数最多</div>' + top.map(rowHTML).join('') + '</div>' +
      '<div class="hx-box"><div class="hx-box-head">无人报名（招录人数多的排前面）</div>' +
      zero.map(rowHTML).join('') + '</div></div>';
  }

  /* ---------------- 事件 ---------------- */
  E('mIn').addEventListener('input', function () {
    state.major = null;
    E('picked').innerHTML = '';
    E('goBtn').disabled = true;
    renderSug();
  });
  E('goBtn').addEventListener('click', query);

  Array.prototype.forEach.call(E('lvTabs').querySelectorAll('button'), function (b) {
    b.addEventListener('click', function () {
      Array.prototype.forEach.call(E('lvTabs').querySelectorAll('button'), function (x) {
        x.classList.toggle('on', x === b);
      });
      state.lv = b.dataset.lv;
      state.major = null;
      E('picked').innerHTML = '';
      E('goBtn').disabled = true;
      if (E('mIn').value) renderSug();
    });
  });

  /* 页头「2024–2027 四个年度」：年份和数量都跟着 YEARS 走。
     写死的话每加一年都要改，而它恰好在首屏最显眼的位置。 */
  function fillYearText() {
    if (!YEARS.length) return;
    var cn = ['一', '二', '三', '四', '五', '六', '七', '八'];
    var n = YEARS.length;
    var text = YEARS[0] + '–' + YEARS[n - 1] + ' ' + (cn[n - 1] || n) + '个年度';
    Array.prototype.forEach.call(document.querySelectorAll('[data-years]'), function (el) {
      el.textContent = text;
    });
  }

  /* ---------------- 启动 ---------------- */
  (async function () {
    fillYearText();
    renderCross();
    try {
      for (var i = 0; i < YEARS.length; i++) await loadYear(YEARS[i]);
      renderScale();
      renderStructure();
      renderApply();
    } catch (e) {
      E('scaleTable').innerHTML = '<div class="hx-empty">数据加载失败：' + esc(e.message) + '</div>';
      E('applyBox').innerHTML = '';
    }
  })();
})();
