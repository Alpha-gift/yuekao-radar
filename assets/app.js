/* 粤考雷达 · 交互逻辑
 * ---------------------------------------------------------------
 * 三个搜索面板共用一份 state，任一面板有值就参与筛选，面板之间是「与」关系；
 * 同一面板内多个选择是「或」关系（比如同时勾广州和深圳 = 这两个城市都看）。
 * 数据在 data/*.js 里以 window.__JOBS 形式加载，双击 index.html 就能跑。
 */
(function () {
  'use strict';

  var JOBS = window.__JOBS || [];
  var M = window.__MAJORS || { categories: [], majors: [], codeNames: {} };
  var F = window.__FILTERS || {};

  var LEVEL_KEY = { '研究生': 'postgraduate', '本科': 'undergraduate', '大专': 'college' };
  var LEVEL_CN = { postgraduate: '研究生', undergraduate: '本科', college: '大专' };
  var PAGE = 40;

  /* ============================================================
   * 1. 预建索引
   * ============================================================ */

  var codeName = {};   // 代码 -> 名称
  Object.keys(M.codeNames || {}).forEach(function (c) { codeName[c] = M.codeNames[c].name; });

  var catName = {};    // 大类代码 -> 大类名称
  (M.categories || []).forEach(function (c) { catName[c.code] = c.name; });

  // 专业代码 -> 所属专业大类。两级推导：学科直接查，具体专业顺着学科查。
  var codeToCat = {};
  (M.categories || []).forEach(function (c) {
    ['postgraduate', 'undergraduate', 'college'].forEach(function (lv) {
      (c[lv] || []).forEach(function (item) { codeToCat[item.code] = c.code; });
    });
  });
  (M.majors || []).forEach(function (m) {
    if (m.disciplineCode && codeToCat[m.disciplineCode]) {
      codeToCat[m.code] = codeToCat[m.disciplineCode];
    }
  });

  // 专业搜索的候选池：具体专业 + 学科（共两千多条，够快）
  var majorPool = [];
  var poolSeen = {};
  (M.majors || []).forEach(function (m) {
    majorPool.push({
      code: m.code, name: m.name, level: m.level, kind: '专业',
      disc: m.disciplineName || '', cat: m.category || ''
    });
    poolSeen[m.code + '|' + m.level] = 1;
  });
  (M.categories || []).forEach(function (c) {
    ['研究生', '本科', '大专'].forEach(function (lv) {
      (c[LEVEL_KEY[lv]] || []).forEach(function (item) {
        var k = item.code + '|' + lv;
        if (poolSeen[k]) return;
        poolSeen[k] = 1;
        majorPool.push({
          code: item.code, name: item.name, level: lv, kind: '学科',
          disc: '', cat: c.name
        });
      });
    });
  });

  // 关键词检索用的预拼接串，只算一次
  var HAY = JOBS.map(function (j) {
    return (j.unit + ' ' + j.title + ' ' + (j.desc || '')).toLowerCase();
  });

  /* ============================================================
   * 2. 状态
   * ============================================================ */

  var S = {
    level: '研究生',
    major: null,          // {code, name, level, kind}
    cats: new Set(),      // 专业大类
    kw: '',
    systems: new Set(),
    jobType: '',
    gender: '',
    edu: '',
    degree: '',
    // 户籍不参与岗位过滤，只用于「报考资格」校验：
    // 省考职位表里没有户籍字段，限制写在公告里，且只对「外省 + 大专」成立。
    // 所以它不计入 countActive（角标），否则会让人以为筛掉了什么。
    hukou: 'gd',
    reqs: new Set(),
    band: '',             // 官方最终档位：'' | 'below5' | 'above200'
    rgs: new Set(),       // 区域
    cities: new Set()
  };

  var REQS = [
    { k: 'party', label: '要求中共党员', get: function (j) { return j.requirements.party; } },
    { k: 'lawCert', label: '要求法律职业资格', get: function (j) { return j.requirements.lawCert; } },
    { k: 'fullTime', label: '要求全日制', get: function (j) { return j.requirements.fullTime; } },
    { k: 'targeted', label: '专门职位', get: function (j) { return j.requirements.targeted; } },
    { k: 'psych', label: '需心理测评', get: function (j) { return j.psychTest; } },
    { k: 'exp2y', label: '要求2年基层', get: function (j) { return j.exp2y; } }
  ];
  var REQ_MAP = {};
  REQS.forEach(function (r) { REQ_MAP[r.k] = r; });

  /* ============================================================
   * 3. 匹配逻辑（整个工具的核心）
   * ============================================================ */

  // 岗位写的学历要求，是否接受我的学历等级
  function levelPass(map, value, rank) {
    var e = map && map[value];
    if (!e) return true;
    if (!e.allowed || !e.allowed.length) return true;     // 「不限」
    if (e.allowed.indexOf(rank) >= 0) return true;
    if (e.above && rank >= e.min) return true;
    return false;
  }

  // 岗位的专业要求，是否接受我的专业
  function majorPass(job, major) {
    var lk = LEVEL_KEY[major.level];
    if ((job.unlimitedLevels || []).indexOf(lk) >= 0) return true;   // 该层次不限专业
    var codes = job.majors[lk] || [];
    if (!codes.length) return false;
    var u = major.code;
    for (var i = 0; i < codes.length; i++) {
      var c = codes[i];
      if (c === u) return true;                                        // 完全一致
      if (c.length < u.length && u.indexOf(c) === 0) return true;       // 岗位写的是上级门类/学科
      if (/^\d{2}$/.test(c) && codeToCat[u] === c) return true;         // 岗位写的是专业大类
    }
    return false;
  }

  function isActive(panel) {
    if (panel === 'major') return !!S.major || S.cats.size > 0;
    if (panel === 'job') {
      return !!S.kw || S.systems.size > 0 || !!S.jobType || !!S.gender ||
             !!S.edu || !!S.degree || S.reqs.size > 0 || !!S.band;
    }
    return S.rgs.size > 0 || S.cities.size > 0;
  }

  function run() {
    var out = [];
    var kw = S.kw.trim().toLowerCase();
    var eduRank = S.edu ? F.enums.levelRank.education[S.edu] : 0;
    var degRank = S.degree ? (S.degree === '无' ? 0 : F.enums.levelRank.degree[S.degree]) : 0;
    var reqs = Array.prototype.slice.call(S.reqs);

    for (var i = 0; i < JOBS.length; i++) {
      var j = JOBS[i];

      if (S.major && !majorPass(j, S.major)) continue;

      if (S.cats.size) {
        var got = false;
        for (var c = 0; c < j.majorCats.length; c++) {
          if (S.cats.has(j.majorCats[c])) { got = true; break; }
        }
        if (!got) continue;
      }

      if (kw && HAY[i].indexOf(kw) < 0) continue;

      if (S.systems.size && !S.systems.has(j.system)) continue;
      if (S.jobType && j.jobType !== S.jobType) continue;
      if (S.gender && j.requirements.gender !== S.gender) continue;

      if (S.edu && !levelPass(F.enums.education, j.education, eduRank)) continue;
      if (S.degree && !levelPass(F.enums.degree, j.degree, degRank)) continue;

      // 官方最终档位：中间段（官方未公布）在选 below5/above200 时一律排除
      if (S.band && j.finalBand !== S.band) continue;

      if (reqs.length) {
        var okAll = true;
        for (var r = 0; r < reqs.length; r++) {
          if (!REQ_MAP[reqs[r]].get(j)) { okAll = false; break; }
        }
        if (!okAll) continue;
      }

      if (S.rgs.size && !S.rgs.has(j.regionGroup)) continue;
      if (S.cities.size && !S.cities.has(j.region)) continue;

      out.push(j);
    }
    return out;
  }

  /* ============================================================
   * 4. 渲染工具
   * ============================================================ */

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function el(id) { return document.getElementById(id); }

  function chipHTML(value, label, count, on) {
    return '<button type="button" class="chip' + (on ? ' on' : '') +
      '" data-v="' + esc(value) + '" aria-pressed="' + (!!on) + '">' +
      esc(label) + (count != null ? '<span class="n">' + count + '</span>' : '') + '</button>';
  }

  function renderChips(box, items, set, labelOf) {
    box.innerHTML = items.map(function (it) {
      return chipHTML(it.value, labelOf ? labelOf(it) : it.value, it.count, set.has(it.value));
    }).join('');
  }

  // 专业要求转成人话
  /* 卡片上的专业行只显示 3 行（靠 CSS 截断），但用户看不出「后面还有多少」——
     两个同名岗位（省直机关大量叫「机关四级主任科员」）在卡片上唯一能区分的就是专业，
     截断之后看着就像「什么都没写」。所以这里明确标出总数。 */
  function majorCountTag(job, lk) {
    if ((job.unlimitedLevels || []).indexOf(lk) >= 0) return '';
    var n = (job.majors[lk] || []).length;
    if (n < 2) return '';
    return '<span class="majors-n">共 ' + n + ' 个</span>';
  }

  function majorsLine(job, lk, markCode) {
    if ((job.unlimitedLevels || []).indexOf(lk) >= 0) return '<em>不限专业</em>';
    var codes = job.majors[lk] || [];
    if (!codes.length) return '—';
    return codes.map(function (c) {
      var nm = codeName[c] || (catName[c] || c);
      var hit = markCode && (c === markCode ||
        (c.length < markCode.length && markCode.indexOf(c) === 0) ||
        (/^\d{2}$/.test(c) && codeToCat[markCode] === c));
      return (hit ? '<em>' : '') + esc(nm) + '(' + esc(c) + ')' + (hit ? '</em>' : '');
    }).join('、');
  }

  /* --- 报名人数（可选数据：没有快照时整块自动隐藏） ---
   * 官方只公布「成功报名人数」，竞争比 = 报名人数 / 录用人数。
   * 所以只存报名人数，竞争比现算——两处各存一份迟早不一致。
   */
  var APPLY = F.apply || { available: false };

  function ratioOf(job) {
    if (job.applied === null || job.applied === undefined || !job.headcount) return null;
    return job.applied / job.headcount;
  }

  function ratioText(job) {
    var r = ratioOf(job);
    if (r === null) return '';
    // 两位数是估算量级，取整就够了：1:23
    if (r >= 10) return '1:' + Math.round(r);
    // 个位数保留 1 位小数，但整数就不带 .0 —— 「1:3.0」既啰嗦又容易让人
    // 以为报名人数带小数（实际是 3 人招 1 人），所以四舍五入后是整数就省略小数位
    var v = Math.round(r * 10) / 10;
    return '1:' + (v % 1 === 0 ? v : v.toFixed(1));
  }

  // 冷热分级：广东全省平均约 1:23，官方把 1:200 当「过热」警戒线
  function heatClass(job) {
    var r = ratioOf(job);
    if (r === null) return '';
    if (r === 0) return 'lo';
    if (r < 5) return 'lo';
    if (r < 30) return 'mid';
    if (r < 100) return 'hot';
    return 'xhot';
  }

  function applyTag(job) {
    var out = '';
    if (job.applied !== null && job.applied !== undefined) {
      if (job.applied === 0) {
        out += '<span class="tag apply lo" title="截至 ' + esc(APPLY.at || '公布时点') +
          ' 仍无人报名">无人报名</span>';
      } else {
        out += '<span class="tag apply ' + heatClass(job) + '" title="截至 ' +
          esc(APPLY.at || '公布时点') + ' 的报名人数 / 录用人数">报名 ' + job.applied +
          ' · ' + ratioText(job) + '</span>';
      }
    }
    // 官方在报名后段只发两端名单，没有具体人数。所以这里只能标档位，不给数字。
    // 中间段（官方未公布）不标 —— 空着比标个「未知」更有信息量。
    var bandAt = (APPLY.bands && APPLY.bands.at) || '';
    if (job.finalBand === 'below5') {
      out += '<span class="tag fband cold" title="官方 ' + esc(bandAt) +
        ' 最后一次发布：该职位报考比低于 1:5">最终 &lt;1:5</span>';
    } else if (job.finalBand === 'above200') {
      out += '<span class="tag fband hot" title="官方 ' + esc(bandAt) +
        ' 最后一次发布：该职位报考比超过 1:200">最终 &gt;1:200</span>';
    }
    return out;
  }

  function jobCard(job) {
    var lk = S.major ? LEVEL_KEY[S.major.level] : 'postgraduate';
    if (!S.major && !(job.majors[lk] || []).length) lk = 'undergraduate';
    if (!S.major && !(job.majors[lk] || []).length) lk = 'college';

    var flag = [];
    if (job.requirements.gender === 'male') flag.push('限男性');
    if (job.requirements.gender === 'female') flag.push('限女性');
    if (job.requirements.party) flag.push('党员');
    if (job.requirements.lawCert) flag.push('法考');
    if (job.exp2y) flag.push('2年基层');
    if (job.psychTest) flag.push('心理测评');

    var fav = isFav(job.id);

    return '' +
      '<article class="job" data-id="' + esc(job.id) + '">' +
        '<button type="button" class="job-fav' + (fav ? ' on' : '') + '"' +
          ' data-id="' + esc(job.id) + '" aria-pressed="' + fav + '"' +
          ' aria-label="' + (fav ? '取消收藏' : '收藏该岗位') + '"' +
          ' title="' + (fav ? '取消收藏' : '收藏，用于对比') + '">' + (fav ? '★' : '☆') + '</button>' +
        '<div class="job-top">' +
          '<span class="tag r">' + esc(job.region) + ' · ' + esc(job.regionGroup) + '</span>' +
          '<span class="tag">' + esc(job.system) + '</span>' +
          '<span class="tag hc">招 ' + job.headcount + ' 人</span>' +
          applyTag(job) +
          (flag.length ? '<span class="tag">' + esc(flag.join(' / ')) + '</span>' : '') +
        '</div>' +
        '<h3>' + esc(job.unit) + '</h3>' +
        '<p class="title">' + esc(job.title) + '</p>' +
        '<div class="meta">' +
          '<span>学历 ' + esc(job.education) + '</span>' +
          '<span>学位 ' + esc(job.degree) + '</span>' +
          '<span>应届 ' + esc(job.freshGrad) + '</span>' +
          '<span>' + esc(job.jobType) + '</span>' +
        '</div>' +
        '<p class="majors">专业（' + LEVEL_CN[lk] + '）' + majorCountTag(job, lk) +
        '：' + majorsLine(job, lk, S.major ? S.major.code : null) + '</p>' +
        '<button type="button" class="job-toggle">展开详情</button>' +
        '<div class="detail" hidden></div>' +
      '</article>';
  }

  function jobDetail(job) {
    var rows = ['postgraduate', 'undergraduate', 'college'].filter(function (lk) {
      return (job.majors[lk] || []).length || (job.unlimitedLevels || []).indexOf(lk) >= 0;
    });

    var majorHTML = rows.length ? rows.map(function (lk) {
      return '<div class="mline"><b>' + LEVEL_CN[lk] + '</b>：' + majorsLine(job, lk, null) + '</div>';
    }).join('') : '不限专业';

    var flags = [];
    if (job.requirements.gender === 'male') flags.push('仅限男性');
    if (job.requirements.gender === 'female') flags.push('仅限女性');
    if (job.requirements.party) flags.push('中共党员');
    if (job.requirements.lawCert) flags.push('通过法律职业资格考试');
    if (job.requirements.fullTime) flags.push('普通高等院校毕业生（非在职）');
    if (job.requirements.targeted) flags.push('服务基层项目 / 退役大学生士兵专门职位');
    if (job.requirements.minService) flags.push('录用后须服务满 ' + job.requirements.minService + ' 年');
    if (job.requirements.ethnicity) flags.push('限' + job.requirements.ethnicity);
    if (job.exp2y) flags.push('2 年以上基层工作经历');
    if (job.psychTest) flags.push('需心理素质测评');
    if (!flags.length) flags.push('无');

    return '<dl>' +
        '<dt>职位简介</dt><dd>' + (esc(job.desc) || '—') + '</dd>' +
        '<dt>专业要求</dt><dd>' + majorHTML + '</dd>' +
        '<dt>其他要求</dt><dd>' + (esc(job.requirements.text) || '无') + '</dd>' +
        '<dt>硬性条件</dt><dd>' + esc(flags.join('；')) + '</dd>' +
        applyRow(job) +
        '<dt>职位代码</dt><dd>' + esc(job.id) + '　单位代码 ' + esc(job.unitCode) + '</dd>' +
      '</dl>';
  }

  function applyRow(job) {
    if (job.applied === null || job.applied === undefined) return '';
    var at = (APPLY && APPLY.at) || '';
    var body;
    if (job.applied === 0) {
      body = '无人报名（招 ' + job.headcount + ' 人）';
    } else {
      body = job.applied + ' 人报名 · 竞争比 ' + ratioText(job) +
             ' · 平均每 ' + Math.max(1, Math.round(job.applied / job.headcount)) + ' 人抢 1 个名额';
    }
    return '<dt>报名情况</dt><dd class="apply-dd">' + esc(body) +
           (at ? '<span class="asof">（截至 ' + esc(at) + '）</span>' : '') + '</dd>';
  }

  /* ============================================================
   * 5. 列表渲染
   * ============================================================ */

  var current = [];
  var shown = 0;

  function paint(reset) {
    var list = el('list');
    if (reset) { list.innerHTML = ''; shown = 0; }

    var slice = current.slice(shown, shown + PAGE);
    if (slice.length) {
      list.insertAdjacentHTML('beforeend', slice.map(jobCard).join(''));
      shown += slice.length;
    }

    el('loadMore').hidden = shown >= current.length;
    el('loadMore').textContent = '显示更多（还有 ' + (current.length - shown) + ' 个）';

    var empty = el('empty');
    if (!current.length) {
      empty.hidden = false;
      empty.innerHTML = JOBS.length
        ? '没有符合条件的岗位。<br>试着放宽某个条件，或点右上角「清空条件」重新开始。' +
          '<span class="empty-gk">想找税务局、海关、海事、边检这类岗位？它们只在国考招录，本站不含国考职位。' +
          ' <a href="http://bm.scs.gov.cn/kl2027" target="_blank" rel="noopener noreferrer">前往国考专题网站 ↗</a></span>'
        : '数据还没生成，请先运行 <code>python tools/build_data.py</code>。';
    } else {
      empty.hidden = true;
    }
  }

  /* 户籍校验：不是筛选，是「我有没有资格报」的提示。
     广东省考职位表里**没有户籍列**（2024–2027 共 42111 个岗位逐条查过，0 条），
     户籍限制写在公告里：「非广东省常住户口（生源）报考者应具有高等教育本科以上
     学历并取得学士以上学位」。所以它只对一种组合成立：

       外省 + 大专        → 整个省考都报不了（不是某些岗位报不了）
       外省 + 本科以上    → 和广东户籍没有任何区别，不提示
       广东 + 任何学历    → 不提示

     因此这里只做校验条，**不给岗位贴户籍标签**——数据里没有这个属性，贴了就是编的。 */
  function renderHukouWarn() {
    var box = el('hukouWarn');
    if (!box) return;
    if (!(S.hukou === 'out' && S.edu === '大专')) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    box.innerHTML = '<b>「广东省外 + 大专」不符合报考资格。</b>' +
      '公告规定：非广东省常住户口（生源）报考者，须具有本科以上学历并取得学士以上学位。' +
      '下面列出的岗位只是条件匹配，按 ' + (F.year || '') + ' 年度公告你无法报考。' +
      '（「服务基层项目人员 / 退役大学生士兵」专门职位另有规定，但那是另一类人。）';
  }

  function update() {
    var res = run();
    // 排序
    var mode = el('sort').value;
    if (mode === 'hc') {
      res.sort(function (a, b) { return b.headcount - a.headcount; });
    } else if (mode === 'ratio-desc') {
      res.sort(function (a, b) { return (ratioOf(b) || 0) - (ratioOf(a) || 0); });
    } else if (mode === 'ratio-asc') {
      // 无人报名的排最前：这是「捡漏」最想看到的
      res.sort(function (a, b) {
        var ra = ratioOf(a), rb = ratioOf(b);
        if (ra === null) ra = Infinity; if (rb === null) rb = Infinity;
        return ra - rb;
      });
    } else if (mode === 'applied') {
      res.sort(function (a, b) { return (b.applied || 0) - (a.applied || 0); });
    } else if (mode === 'region') {
      res.sort(function (a, b) { return a.region.localeCompare(b.region, 'zh'); });
    } else if (mode === 'unit') {
      res.sort(function (a, b) { return a.unit.localeCompare(b.unit, 'zh'); });
    }

    current = res;
    renderHukouWarn();

    el('hitJobs').textContent = res.length;
    el('hitHc').textContent = res.reduce(function (s, j) { return s + j.headcount; }, 0);

    // 结果集的总报名人数：只在有快照、且结果里有报名数据时显示
    var hitApply = el('hitApply');
    if (hitApply) {
      var appl = res.reduce(function (s, j) { return s + (j.applied || 0); }, 0);
      var has = res.some(function (j) { return j.applied !== null && j.applied !== undefined; });
      if (APPLY.available && has) {
        hitApply.hidden = false;
        hitApply.innerHTML = ' · 已报名 <strong>' + appl + '</strong> 人';
      } else {
        hitApply.hidden = true;
      }
    }

    // 面板角标
    [['panel-major', 'major'], ['panel-job', 'job'], ['panel-region', 'region']].forEach(function (p) {
      var badge = document.querySelector('#' + p[0] + ' [data-badge]');
      var n = countActive(p[1]);
      badge.textContent = n ? '已选 ' + n : '';
      badge.classList.toggle('on', n > 0);
    });

    paint(true);
  }

  function countActive(panel) {
    if (panel === 'major') return (S.major ? 1 : 0) + S.cats.size;
    if (panel === 'job') {
      return (S.kw ? 1 : 0) + S.systems.size + (S.jobType ? 1 : 0) + (S.gender ? 1 : 0) +
             (S.edu ? 1 : 0) + (S.degree ? 1 : 0) + S.reqs.size + (S.band ? 1 : 0);
    }
    return S.rgs.size + S.cities.size;
  }

  /* ============================================================
   * 6. 专业搜索
   * ============================================================ */

  var sugBox = el('majorSug');
  var majorInput = el('majorInput');

  function suggest() {
    var kw = majorInput.value.trim();
    if (!kw) { sugBox.hidden = true; return; }

    var hits = majorPool.filter(function (m) {
      return m.level === S.level && m.name.indexOf(kw) >= 0;
    }).slice(0, 8);

    if (!hits.length) {
      // 退一步：按大类名找
      var cats = (M.categories || []).filter(function (c) { return c.name.indexOf(kw) >= 0; }).slice(0, 6);
      sugBox.innerHTML = cats.length
        ? '<div class="s-empty">没找到专业，相关专业大类：</div>' + cats.map(function (c) {
            return '<button type="button" data-cat="' + c.code + '">' +
              '<span class="s-name">' + esc(c.name) + '（大类）</span></button>';
          }).join('')
        : '<div class="s-empty">没找到「' + esc(kw) + '」，换个说法试试</div>';
      sugBox.hidden = false;
      return;
    }

    sugBox.innerHTML = hits.map(function (m) {
      var sub = [m.kind, m.code, m.disc, m.cat].filter(Boolean).join(' · ');
      return '<button type="button" data-code="' + esc(m.code) + '" data-name="' + esc(m.name) +
        '" data-kind="' + esc(m.kind) + '">' +
        '<span class="s-name">' + esc(m.name) + '</span>' +
        '<span class="s-meta">' + esc(sub) + '</span></button>';
    }).join('');
    sugBox.hidden = false;
  }

  function pickMajor(m) {
    S.major = m;
    majorInput.value = '';
    sugBox.hidden = true;
    renderPicked();
    update();
  }

  function renderPicked() {
    var box = el('majorPicked');
    if (!S.major) { box.innerHTML = ''; return; }
    box.innerHTML = '<span class="pill"><b>' + esc(S.major.name) + '</b> ' +
      esc(S.major.level) + ' · ' + esc(S.major.code) +
      '<button type="button" title="取消" aria-label="取消">×</button></span>';
  }

  /* ============================================================
   * 7. 初始化
   * ============================================================ */

  function init() {
    if (!JOBS.length) { paint(true); return; }

    el('statYear').textContent = F.year || '';
    el('footYear').textContent = F.year || '';
    el('statJobs').textContent = F.totalJobs;
    el('statHc').textContent = F.totalHeadcount;
    el('footJobs').textContent = F.totalJobs;

    // 页脚「来源：广东省 XXXX 年…」这类散落文案也跟数据年度走，
    // 免得多换一年度就要全文搜「2026」逐个改，漏一处就成了错信息
    Array.prototype.forEach.call(document.querySelectorAll('[data-year]'), function (n) {
      if (F.year) n.textContent = F.year;
    });

    // 没有报名数据时（比如新年度报名期刚开始），「竞争比 / 报名人数」这几种排序
    // 全是 null，选了等于没排，用户会以为排序坏了。干脆不提供这几个选项。
    if (!APPLY.available) {
      var sortSel = el('sort');
      if (sortSel) {
        Array.prototype.slice.call(sortSel.options).forEach(function (o) {
          if (o.value === 'ratio-desc' || o.value === 'ratio-asc' || o.value === 'applied') {
            sortSel.removeChild(o);
          }
        });
      }
    }

    // 报名人数的口径说明：必须写在明面上，否则用户会把「倒数第 6 次快照」当最终竞争比
    var note = el('applyNote');
    if (note && APPLY.available) {
      note.hidden = false;
      note.innerHTML = '报名人数为 <b>' + esc(APPLY.at) + '</b> 公布值' +
        (APPLY.label ? '（' + esc(APPLY.label) + '）' : '') +
        '，覆盖 ' + APPLY.matched + ' 个岗位，全省合计 <b>' + APPLY.totalApplied + '</b> 人，平均竞争比 <b>1:' +
        APPLY.avgRatio + '</b>，其中 ' + APPLY.zeroCount + ' 个岗位无人报名' +
        (APPLY.prevAt && APPLY.prevTotal != null
          ? '；较 <b>' + esc(APPLY.prevAt) + '</b> 的 ' + APPLY.prevTotal.toLocaleString() +
            ' 人净增 <b>' + (APPLY.totalApplied - APPLY.prevTotal).toLocaleString() + '</b> 人'
          : '') + '。' +
        // finalFull：这已经是官方最后一次公布全部职位。此后的三个时点只发
        // 报考比 >1:200 和 <1:5 的两端，中间段再也看不到了——这件事必须说清，
        // 否则用户会以为「数字就这么多」，而实际上报名还剩两天。
        (APPLY.finalFull
          ? '<b>这是官方最后一次公布全部职位的报名人数</b>，11 月 5 日起只公布报考比高于 1:200 ' +
            '和低于 1:5 的职位。报名已于 11 月 6 日 16:00 截止，此后的真实人数官方再未公布，' +
            '<b>所以这不是最终报名人数</b>，请用于判断冷热，不要当作最终竞争比。'
          : '这是报名期内的<b>过程数据</b>，不是最终报名人数——报名截止前人数还会继续增长，' +
            '请用于判断冷热，不要当作最终竞争比。') +
        // 第二段：官方最终的两端名单。和上面是不同口径（只有区间、没有人数），所以隔开写。
        (APPLY.bands && APPLY.bands.available
          ? '<div class="an-band">官方最后一次发布（<b>' + esc(APPLY.bands.at) +
            '</b>）只给了两端：<b>' + APPLY.bands.below5 + ' 个岗位</b>报考比低于 1:5，<b>' +
            APPLY.bands.above200 + ' 个</b>高于 1:200，其余 ' + APPLY.bands.middle +
            ' 个落在中间段、官方未再公布。卡片上标「最终 &lt;1:5」「最终 &gt;1:200」的属于这两端，' +
            '其余岗位的实际竞争比只能确定介于此区间。</div>'
          : '');
    }

    // 岗位类型下拉
    var jt = el('jobType');
    (F.jobType || []).forEach(function (o) {
      var op = document.createElement('option');
      op.value = o.value;
      op.textContent = o.value + '（' + o.count + '）';
      jt.appendChild(op);
    });

    // 系统
    renderChips(el('systemChips'), F.system || [], S.systems);

    // 专业大类
    el('catChips').innerHTML = (F.majorCategory || []).map(function (c) {
      return chipHTML(c.code, c.name, c.count, S.cats.has(c.code));
    }).join('');

    // 区域 / 城市
    renderChips(el('regionGroupChips'), F.regionGroup || [], S.rgs);
    renderChips(el('cityChips'), F.region || [], S.cities);

    // 其他门槛
    var counts = {};
    REQS.forEach(function (r) {
      counts[r.k] = JOBS.reduce(function (s, j) { return s + (r.get(j) ? 1 : 0); }, 0);
    });
    el('reqChips').innerHTML = REQS.map(function (r) {
      return chipHTML(r.k, r.label, counts[r.k], S.reqs.has(r.k));
    }).join('');

    // 官方最终档位：单选。没有这类数据就整块隐藏，不留一个空壳。
    // 「中间段」不做一个选项 —— 它的意思是「官方没公布」，不是一种可选的岗位特征，
    // 做成 chip 会让人以为那是一类岗位。
    var bands = (APPLY && APPLY.bands) || null;
    var bandBox = el('bandBox');
    if (bands && bands.available) {
      bandBox.hidden = false;
      el('bandLabel').textContent = '官方最终报考比（' + bands.at + ' 最后一次发布，单选）';
      var cnt = { below5: 0, above200: 0 };
      JOBS.forEach(function (j) {
        if (j.finalBand === 'below5') cnt.below5++;
        else if (j.finalBand === 'above200') cnt.above200++;
      });
      // 再用一次点击取消：单选组里点已选中的那个 = 回到不筛选
      el('bandChips').innerHTML =
        chipHTML('below5', '最终 <1:5', cnt.below5, S.band === 'below5') +
        chipHTML('above200', '最终 >1:200', cnt.above200, S.band === 'above200');
    } else {
      bandBox.hidden = true;
    }

    update();
  }

  /* ============================================================
   * 8. 事件
   * ============================================================ */

  // 注意：必须把参数透传给 fn。早先漏了这一步，导致 function(e){ e.target.value }
  // 里的 e 是 undefined，输入框打字直接抛错、筛选失效。
  function debounce(fn, ms) {
    var t, lastArgs, lastThis;
    return function () {
      lastArgs = arguments;
      lastThis = this;
      clearTimeout(t);
      t = setTimeout(function () { fn.apply(lastThis, lastArgs); }, ms);
    };
  }

  // 学历层次
  document.querySelector('.level-tabs').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-level]');
    if (!btn) return;
    S.level = btn.dataset.level;
    Array.prototype.forEach.call(this.querySelectorAll('[data-level]'), function (b) {
      b.classList.toggle('on', b === btn);
    });
    // 换层次后原来的专业代码不再适用，清掉
    if (S.major && S.major.level !== S.level) { S.major = null; renderPicked(); update(); }
  });

  // 专业输入
  majorInput.addEventListener('input', debounce(suggest, 140));
  majorInput.addEventListener('focus', function () { if (majorInput.value.trim()) suggest(); });
  majorInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      var first = sugBox.querySelector('[data-code]');
      if (first) first.click();
    } else if (e.key === 'Escape') {
      sugBox.hidden = true;
    }
  });

  sugBox.addEventListener('click', function (e) {
    var btn = e.target.closest('button');
    if (!btn) return;
    if (btn.dataset.cat) {
      var cat = btn.dataset.cat;
      S.cats.add(cat);
      majorInput.value = '';
      sugBox.hidden = true;
      el('catChips').innerHTML = (F.majorCategory || []).map(function (c) {
        return chipHTML(c.code, c.name, c.count, S.cats.has(c.code));
      }).join('');
      update();
      return;
    }
    var m = majorPool.filter(function (x) {
      return x.code === btn.dataset.code && x.name === btn.dataset.name && x.level === S.level;
    })[0];
    if (m) pickMajor(m);
  });

  document.addEventListener('click', function (e) {
    if (!e.target.closest('.field')) sugBox.hidden = true;
  });

  el('majorPicked').addEventListener('click', function (e) {
    if (e.target.tagName === 'BUTTON') { S.major = null; renderPicked(); update(); }
  });

  // 关键词
  el('kw').addEventListener('input', debounce(function (e) {
    S.kw = e.target.value;
    update();
  }, 200));

  // 芯片（事件委托）
  function bindChips(id, set) {
    el(id).addEventListener('click', function (e) {
      var btn = e.target.closest('.chip');
      if (!btn) return;
      var v = btn.dataset.v;
      if (set.has(v)) set.delete(v); else set.add(v);
      btn.classList.toggle('on', set.has(v));
      btn.setAttribute('aria-pressed', set.has(v));
      update();
    });
  }
  bindChips('systemChips', S.systems);
  bindChips('catChips', S.cats);
  bindChips('regionGroupChips', S.rgs);
  bindChips('cityChips', S.cities);

  // 最终档位是单选：点另一个就换过去，点自己就取消。
  // 不能用 bindChips 那套 Set —— 那两个档位互斥，同时选等于筛不到任何岗位。
  el('bandChips').addEventListener('click', function (e) {
    var btn = e.target.closest('.chip');
    if (!btn) return;
    S.band = (S.band === btn.dataset.v) ? '' : btn.dataset.v;
    Array.prototype.forEach.call(el('bandChips').children, function (c) {
      var on = c.dataset.v === S.band;
      c.classList.toggle('on', on);
      c.setAttribute('aria-pressed', on);
    });
    update();
  });
  bindChips('reqChips', S.reqs);

  // 下拉。hukou 也走这条通路，但它只影响提示条，不影响 run() 的结果——
  // 户籍不是岗位属性，混进过滤条件会让人以为「筛掉了岗位」。
  ['jobType', 'gender', 'edu', 'degree', 'hukou'].forEach(function (id) {
    el(id).addEventListener('change', function (e) {
      S[id] = e.target.value;
      update();
    });
  });

  el('sort').addEventListener('change', update);

  el('loadMore').addEventListener('click', function () { paint(false); });

  // 展开详情 / 收藏
  el('list').addEventListener('click', function (e) {
    var fav = e.target.closest('.job-fav');
    if (fav) { toggleFav(fav.dataset.id); return; }

    var btn = e.target.closest('.job-toggle');
    if (!btn) return;
    var card = btn.closest('.job');
    var detail = card.querySelector('.detail');
    if (card.classList.contains('open')) {
      card.classList.remove('open');
      detail.hidden = true;
      btn.textContent = '展开详情';
    } else {
      if (!detail.innerHTML) {
        var job = JOBS.filter(function (j) { return j.id === card.dataset.id; })[0];
        if (job) detail.innerHTML = jobDetail(job);
      }
      card.classList.add('open');
      detail.hidden = false;
      btn.textContent = '收起详情';
    }
  });

  // 清空
  el('reset').addEventListener('click', function () {
    S.major = null; S.cats.clear(); S.kw = ''; S.systems.clear(); S.jobType = '';
    S.gender = ''; S.edu = ''; S.degree = ''; S.reqs.clear(); S.rgs.clear(); S.cities.clear();
    S.band = '';
    S.hukou = 'gd';   // 户籍回默认「广东省内」，否则清空后警告条还挂着

    majorInput.value = '';
    el('kw').value = '';
    // 排序也回到默认：按钮叫「清空条件」，用户期待的是回到刚打开的样子。
    // 排序若不重置，清空后列表顺序仍是上次选的（比如按竞争比），容易误以为条件没清干净。
    el('sort').value = 'default';
    ['jobType', 'gender', 'edu', 'degree'].forEach(function (id) { el(id).value = ''; });
    el('hukou').value = 'gd';
    document.querySelectorAll('.chip.on').forEach(function (c) {
      c.classList.remove('on');
      c.setAttribute('aria-pressed', 'false');
    });
    renderPicked();
    update();
  });

  /* ============================================================
   * 8.5 收藏与岗位对比
   * ------------------------------------------------------------
   * 全部存在 localStorage，不需要后端。四个设计要点：
   * 1. 存储带 year 字段，年度不匹配就整体作废——职位代码每年重排，
   *    留着旧 id 会静默指向完全不同的岗位，这是最危险的失败方式。
   * 2. localStorage 不可用（无痕模式、部分 file:// 策略）时降级为内存，
   *    功能不中断，只是不记忆。
   * 3. 对比上限 4 列，再多在手机上就没法读了。
   * 4. 勾选对比时只局部刷新，不重渲染整个列表，否则滚动位置会被重置。
   * ============================================================ */

  var FAV_KEY = 'yk.fav.v1';
  var FAV_YEAR = F.year || 0;
  var FAV_MAX = 20;
  var CMP_MAX = 4;

  var jobById = Object.create(null);
  JOBS.forEach(function (j) { jobById[j.id] = j; });

  var favIds = [];        // 收藏的岗位 id，后收的排前面
  var favPicked = [];     // 抽屉里勾中用于对比的 id
  var favView = 'list';
  var favNote = '';       // 持久提示（年度变更、存储不可用）
  var favPrevFocus = null;

  var HAS_STORAGE = (function () {
    try {
      var k = '__yk_probe';
      localStorage.setItem(k, '1');
      localStorage.removeItem(k);
      return true;
    } catch (e) { return false; }
  })();

  function loadFav() {
    if (!HAS_STORAGE) {
      favNote = '当前浏览器禁止了本地存储，收藏只在本次打开期间有效。';
      return;
    }
    try {
      var raw = localStorage.getItem(FAV_KEY);
      if (!raw) return;
      var o = JSON.parse(raw);
      if (!o || !Array.isArray(o.ids)) return;

      if (o.year !== FAV_YEAR) {
        localStorage.removeItem(FAV_KEY);
        favNote = (o.year ? '这份收藏属于 ' + o.year + ' 年度。' : '') +
          '数据已更新到 ' + FAV_YEAR + ' 年度，旧收藏已清空——职位代码每年重排，' +
          '保留旧收藏会指向别的岗位。';
        return;
      }

      favIds = o.ids.filter(function (id) { return !!jobById[id]; });
    } catch (e) {
      favNote = '收藏数据读取失败，已重置。';
    }
  }

  function saveFav() {
    if (!HAS_STORAGE) return;
    try {
      localStorage.setItem(FAV_KEY, JSON.stringify({ year: FAV_YEAR, ids: favIds }));
    } catch (e) { /* 配额满或权限中途变更，忽略 */ }
  }

  function isFav(id) { return favIds.indexOf(id) >= 0; }

  function addFav(id) {
    if (isFav(id) || !jobById[id]) return false;
    if (favIds.length >= FAV_MAX) {
      favNote = '收藏上限 ' + FAV_MAX + ' 个。先移除几个再加。';
      syncFavUI();
      return false;
    }
    favIds.unshift(id);
    if (favPicked.length < CMP_MAX) favPicked.push(id);
    saveFav();
    return true;
  }

  function removeFav(id) {
    var i = favIds.indexOf(id);
    if (i < 0) return;
    favIds.splice(i, 1);
    var p = favPicked.indexOf(id);
    if (p >= 0) favPicked.splice(p, 1);
    saveFav();
  }

  function toggleFav(id) {
    if (isFav(id)) removeFav(id); else addFav(id);
    if (favNote.indexOf('上限') >= 0) favNote = '';
    syncFavUI();
  }

  // 同步顶部计数与页面上所有星标（不重渲染列表，保留滚动位置）
  function syncFavUI() {
    var cnt = el('favCount');
    if (cnt) {
      cnt.textContent = favIds.length;
      cnt.dataset.zero = favIds.length ? '0' : '1';
    }
    Array.prototype.forEach.call(document.querySelectorAll('.job-fav'), function (b) {
      var on = isFav(b.dataset.id);
      b.textContent = on ? '★' : '☆';
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.setAttribute('aria-label', on ? '取消收藏' : '收藏该岗位');
      b.title = on ? '取消收藏' : '收藏，用于对比';
    });
    if (!el('favDrawer').hidden) renderFav();
  }

  function setFavNote(msg) {
    var n = el('favNotice');
    if (!n) return;
    if (!msg) { n.hidden = true; n.textContent = ''; return; }
    n.hidden = false;
    n.textContent = msg;
  }

  function openFav() {
    favView = 'list';
    favPrevFocus = document.activeElement;
    // 刷新后只恢复了收藏 id，勾选状态是内存变量。重新打开时自动勾上前 4 个，
    // 否则用户会看到一个"有 3 个收藏但 0 个勾选、对比按钮是灰的"的困惑画面。
    if (!favPicked.length && favIds.length) favPicked = favIds.slice(0, CMP_MAX);
    el('favMask').hidden = false;
    el('favDrawer').hidden = false;
    document.body.style.overflow = 'hidden';
    renderFav();
    el('favClose').focus();
  }

  function closeFav() {
    el('favMask').hidden = true;
    el('favDrawer').hidden = true;
    document.body.style.overflow = '';
    if (favPrevFocus && favPrevFocus.focus) favPrevFocus.focus();
  }

  function renderFav() {
    setFavNote(favNote);
    if (favView === 'compare') renderCompare(); else renderFavList();
  }

  /* ---------- 视图一：收藏列表 ---------- */

  function renderFavList() {
    el('favTitle').textContent = '收藏夹';
    el('favDrawer').classList.remove('wide');
    var keepTop = el('favBody').scrollTop;

    // 清掉已被移除的勾选
    favPicked = favPicked.filter(function (id) { return isFav(id) && !!jobById[id]; });

    if (!favIds.length) {
      el('favSub').textContent = '在岗位卡片右上角点 ☆ 加入收藏，最多选 4 个横向对比';
      el('favBody').innerHTML = '<p class="fav-empty">还没有收藏任何岗位。<br>' +
        '在结果列表里，每张卡片右上角都有一个 ☆，点一下即可加入。</p>';
      el('favFoot').innerHTML = '';
      return;
    }

    el('favSub').textContent = '共 ' + favIds.length + ' 个 · 已勾选 ' + favPicked.length +
      ' 个用于对比（最多 ' + CMP_MAX + ' 个）';

    el('favBody').innerHTML = favIds.map(function (id) {
      var j = jobById[id];
      var picked = favPicked.indexOf(id) >= 0;
      var appl = (j.applied === null || j.applied === undefined)
        ? '无报名数据'
        : (j.applied === 0 ? '无人报名' : '报名 ' + j.applied + ' · ' + ratioText(j));
      return '<div class="fav-row' + (picked ? ' picked' : '') + '" data-id="' + esc(id) + '">' +
          '<input type="checkbox" data-pick="' + esc(id) + '"' + (picked ? ' checked' : '') +
            ' aria-label="勾选该岗位用于对比">' +
          '<div class="fav-main" data-open="' + esc(id) + '">' +
            '<div class="fav-t">' + esc(j.unit) + '</div>' +
            '<div class="fav-t2">' + esc(j.title) + '</div>' +
            '<div class="fav-m">' + esc(j.region) + ' · ' + esc(j.system) +
              ' · 招 ' + j.headcount + ' 人 · <b>' + esc(appl) + '</b></div>' +
          '</div>' +
          '<button type="button" class="fav-del" data-del="' + esc(id) + '">移除</button>' +
        '</div>';
    }).join('');

    el('favBody').scrollTop = keepTop;
    renderFavFoot();
  }

  function renderFavFoot() {
    var n = favPicked.length;
    var html = '<button type="button" class="btn-primary" id="favCompare"' +
      (n < 2 ? ' disabled' : '') + '>对比选中的 ' + n + ' 个岗位</button>';
    if (favIds.length > n) {
      html += '<button type="button" class="btn-ghost" id="favPickAll">补选到 4 个</button>';
    }
    el('favFoot').innerHTML = html;
  }

  // 勾选状态变化只改局部，不重建列表
  function refreshPickUI() {
    Array.prototype.forEach.call(document.querySelectorAll('.fav-row'), function (row) {
      row.classList.toggle('picked', favPicked.indexOf(row.dataset.id) >= 0);
    });
    el('favSub').textContent = '共 ' + favIds.length + ' 个 · 已勾选 ' + favPicked.length +
      ' 个用于对比（最多 ' + CMP_MAX + ' 个）';
    renderFavFoot();
  }

  function togglePick(id, on) {
    var i = favPicked.indexOf(id);
    if (on) {
      if (i >= 0) return;
      if (favPicked.length >= CMP_MAX) {
        Array.prototype.forEach.call(document.querySelectorAll('[data-pick]'), function (b) {
          if (b.dataset.pick === id) b.checked = false;
        });
        setFavNote('最多同时对比 ' + CMP_MAX + ' 个岗位，先取消一个再勾。');
        return;
      }
      favPicked.push(id);
    } else if (i >= 0) {
      favPicked.splice(i, 1);
    }
    setFavNote(favNote);
    refreshPickUI();
  }

  function jumpToJob(id) {
    var card = document.querySelector('.job[data-id="' + id + '"]');
    if (!card) {
      setFavNote('这个岗位不在当前筛选结果里（可能被条件过滤掉了）。清空条件后再试。');
      return;
    }
    closeFav();
    card.scrollIntoView({ block: 'center', behavior: 'smooth' });
    card.classList.add('flash');
    setTimeout(function () { card.classList.remove('flash'); }, 1400);
  }

  /* ---------- 视图二：岗位对比 ---------- */

  // 专业口径宽窄：不限 > 含大类 > 含学科门类 > 含一级学科 > 仅具体专业
  function majorBreadth(job) {
    var codes = (job.majors.postgraduate || [])
      .concat(job.majors.undergraduate || [])
      .concat(job.majors.college || []);
    if (job.majorUnlimited || !codes.length) return { rank: 4, label: '不限专业' };
    var cat = false, men = false, dis = false;
    codes.forEach(function (c) {
      if (/^\d{2}$/.test(c)) cat = true;
      else if (/^[A-Z]\d{2}$/.test(c)) men = true;
      else if (/^[A-Z]\d{4}$/.test(c)) dis = true;
    });
    if (cat) return { rank: 3, label: '含专业大类' };
    if (men) return { rank: 2, label: '含学科门类' };
    if (dis) return { rank: 1, label: '含一级学科' };
    return { rank: 0, label: '仅具体专业' };
  }

  function extraReqs(job) {
    var r = job.requirements || {}, f = [];
    if (r.gender === 'male') f.push('限男性');
    if (r.gender === 'female') f.push('限女性');
    if (r.party) f.push('党员');
    if (r.lawCert) f.push('法考');
    if (r.fullTime) f.push('全日制');
    if (r.targeted) f.push('专门职位');
    if (job.exp2y) f.push('2年基层');
    if (job.psychTest) f.push('心理测评');
    return f;
  }

  var CMP_ROWS = [
    { name: '招考单位', get: function (j) { return esc(j.unit); } },
    { name: '招考职位', get: function (j) { return esc(j.title); } },
    { name: '考区', get: function (j) { return esc(j.region) + ' · ' + esc(j.regionGroup); } },
    { name: '系统', get: function (j) { return esc(j.system) + ' · ' + esc(j.jobType); } },
    {
      name: '招录人数', best: 'max',
      get: function (j) { return j.headcount + ' 人'; },
      val: function (j) { return j.headcount; }
    },
    {
      name: '报名人数',
      get: function (j) {
        return (j.applied === null || j.applied === undefined) ? '—' : j.applied + ' 人';
      }
    },
    {
      name: '竞争比', best: 'min',
      get: function (j) { return ratioOf(j) === null ? '—' : ratioText(j); },
      val: function (j) { return ratioOf(j); }
    },
    { name: '学历要求', get: function (j) { return esc(j.education); } },
    { name: '学位要求', get: function (j) { return esc(j.degree); } },
    {
      name: '专业宽窄', best: 'max',
      get: function (j) { return majorBreadth(j).label; },
      val: function (j) { return majorBreadth(j).rank; }
    },
    { name: '应届要求', get: function (j) { return esc(j.freshGrad); } },
    {
      name: '附加门槛', best: 'min',
      get: function (j) {
        var f = extraReqs(j);
        return f.length ? esc(f.join('、')) : '无';
      },
      val: function (j) { return extraReqs(j).length; }
    },
    { name: '职位代码', get: function (j) { return '<span class="mono">' + esc(j.id) + '</span>'; } }
  ];

  // 返回布尔数组，标记哪几列在该行占优；所有值相同时不标（相同就没有「更优」）
  function bestFlags(row, jobs) {
    if (!row.best || !row.val) return [];
    var vals = jobs.map(function (j) { return row.val(j); });
    var nums = vals.filter(function (v) { return v !== null && v !== undefined; });
    if (nums.length < 2) return [];
    var uniq = nums.filter(function (v, i) { return nums.indexOf(v) === i; });
    if (uniq.length < 2) return [];
    var target = row.best === 'max'
      ? Math.max.apply(null, nums)
      : Math.min.apply(null, nums);
    return vals.map(function (v) { return v !== null && v !== undefined && v === target; });
  }

  function renderCompare() {
    el('favDrawer').classList.add('wide');
    var jobs = favPicked
      .map(function (id) { return jobById[id]; })
      .filter(Boolean)
      .slice(0, CMP_MAX);

    el('favTitle').textContent = '岗位对比';

    if (jobs.length < 2) {
      el('favSub').textContent = '至少需要勾选 2 个岗位';
      el('favBody').innerHTML = '<p class="fav-empty">至少勾选 2 个岗位才能横向对比。</p>';
      el('favFoot').innerHTML = '<button type="button" class="btn-primary" id="favBack">返回收藏夹</button>';
      return;
    }

    el('favSub').textContent = '绿色 = 该项在所选岗位中占优 · 手机上可左右滑动';

    // 表头用「序号 + 职位名（截断）」打头，底下两行小字放单位名和地区。
    // 单位名必须在这里出现：三个岗位都叫「一级科员」时，只写职位名根本分不清
    // 是哪个单位在招——而单位恰恰是考生最先要认的东西。
    // 职位名动辄三四十个字，所以截断；单位名同样截断，完整值放 title 里。
    var NO = ['①', '②', '③', '④'];
    var html = '<div class="cmp-wrap"><table class="cmp"><thead><tr>' +
      '<th>对比项</th>';
    jobs.forEach(function (j, i) {
      var t = j.title.length > 12 ? j.title.slice(0, 12) + '…' : j.title;
      var u = j.unit.length > 16 ? j.unit.slice(0, 16) + '…' : j.unit;
      html += '<th title="' + esc(j.unit + ' · ' + j.title) + '">' + NO[i] + ' ' + esc(t) +
        '<span class="cu" title="' + esc(j.unit) + '">' + esc(u) + '</span>' +
        '<span>' + esc(j.region) + ' · 招 ' + j.headcount + ' 人</span></th>';
    });
    html += '</tr></thead><tbody>';

    CMP_ROWS.forEach(function (row) {
      var flags = bestFlags(row, jobs);
      html += '<tr><th>' + row.name + '</th>';
      jobs.forEach(function (j, i) {
        html += '<td' + (flags[i] ? ' class="best"' : '') + '>' + row.get(j) + '</td>';
      });
      html += '</tr>';
    });

    html += '</tbody></table></div>' +
      '<p class="cmp-legend">绿色 = 该项在所选岗位中占优：招录人数最多、竞争比最低、' +
      '专业口径最宽、附加门槛最少。竞争比按报名截止前的最后一次官方公布值计算，' +
      '不代表最终结果。</p>';

    el('favBody').innerHTML = html;
    el('favFoot').innerHTML = '<button type="button" class="btn-ghost" id="favBack">返回收藏夹</button>';
  }

  function initFav() {
    el('favEntry').addEventListener('click', openFav);
    el('favClose').addEventListener('click', closeFav);
    el('favMask').addEventListener('click', closeFav);

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !el('favDrawer').hidden) closeFav();
    });

    el('favBody').addEventListener('click', function (e) {
      var pick = e.target.closest('[data-pick]');
      if (pick) { togglePick(pick.dataset.pick, pick.checked); return; }

      var del = e.target.closest('[data-del]');
      if (del) {
        removeFav(del.dataset.del);
        favNote = favNote.indexOf('上限') >= 0 ? '' : favNote;
        renderFav();
        syncFavUI();
        return;
      }

      var open = e.target.closest('[data-open]');
      if (open) jumpToJob(open.dataset.open);
    });

    el('favFoot').addEventListener('click', function (e) {
      var id = e.target.id;
      if (id === 'favCompare') {
        favView = 'compare';
        renderFav();
        el('favBody').scrollTop = 0;
      } else if (id === 'favBack') {
        favView = 'list';
        renderFav();
      } else if (id === 'favPickAll') {
        favPicked = favIds.slice(0, CMP_MAX);
        renderFav();
      }
    });
  }

  /* ============================================================
   * 9. 政策文件：咨询电话
   * ============================================================ */

  var POLICY = window.__POLICY || { regions: [], units: [] };

  // 一个格子可能塞了两个号码，拆开做成可点的 tel: 链接
  function telCell(str) {
    if (!str) return '—';
    return str.split(/[\s,，、]+/).filter(Boolean).map(function (n) {
      var digits = n.replace(/[^0-9]/g, '');
      return digits ? '<a href="tel:' + digits + '">' + esc(n) + '</a>' : esc(n);
    }).join('、');
  }

  function renderUnits(kw) {
    var list = POLICY.units;
    if (kw) {
      var k = kw.toLowerCase();
      list = list.filter(function (u) {
        return (u.unit + u.sub + u.phone).toLowerCase().indexOf(k) >= 0;
      });
    }
    el('phoneUnitBody').innerHTML = list.map(function (u) {
      return '<tr><td>' + esc(u.unit) + '</td><td>' + (esc(u.sub) || '—') +
        '</td><td>' + telCell(u.phone) + '</td></tr>';
    }).join('');
    el('phoneTip').hidden = list.length > 0;
  }

  function initPolicy() {
    if (!POLICY.regions.length && !POLICY.units.length) return;

    el('pTcount').textContent = '(' + POLICY.regions.length + ')';
    el('pUcount').textContent = '(' + POLICY.units.length + ')';

    el('phoneRegionBody').innerHTML = POLICY.regions.map(function (r) {
      return '<tr><td>' + esc(r.region) + '</td><td>' + telCell(r.policy) +
        '</td><td>' + telCell(r.tech) + '</td></tr>';
    }).join('');

    renderUnits('');

    Array.prototype.forEach.call(document.querySelectorAll('.ptab'), function (btn) {
      btn.addEventListener('click', function () {
        var key = btn.dataset.ptab;
        Array.prototype.forEach.call(document.querySelectorAll('.ptab'), function (b) {
          var on = b === btn;
          b.classList.toggle('on', on);
          b.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        el('ptab-region').hidden = key !== 'region';
        el('ptab-unit').hidden = key !== 'unit';
      });
    });

    el('phoneSearch').addEventListener('input', debounce(function (e) {
      renderUnits(e.target.value.trim());
    }, 150));
  }

  loadFav();
  initPolicy();
  initFav();
  init();
  syncFavUI();

  // 调试入口：方便在控制台里改条件、看命中数，也供自动化测试调用
  window.__YK = {
    state: S,
    run: run,
    update: update,
    majors: majorPool,
    codeToCat: codeToCat,
    codeName: codeName,
    fav: {
      ids: function () { return favIds.slice(); },
      picked: function () { return favPicked.slice(); },
      toggle: toggleFav,
      pick: togglePick,
      open: openFav,
      close: closeFav,
      view: function (v) { if (v) { favView = v; renderFav(); } return favView; },
      reset: function () { favIds = []; favPicked = []; saveFav(); syncFavUI(); },
      storage: function () { return HAS_STORAGE; },
      breadth: majorBreadth,
      rowNames: function () { return CMP_ROWS.map(function (r) { return r.name; }); }
    },
    pick: function (code, level) {
      var m = majorPool.filter(function (x) {
        return x.code === code && (!level || x.level === level);
      })[0];
      if (!m) return null;
      S.level = m.level;
      pickMajor(m);
      return m;
    },
    // 给断言用：卡片、详情、对比表三处都走这个函数，测它就等于测了三处
    ratioText: ratioText
  };
})();
