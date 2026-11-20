/* 页面自动化验收：用 Edge 无头模式 + CDP 真跑一遍筛选逻辑。
 *
 * 为什么要这一步：页面"看起来正常"和"筛选结果正确"是两件事。
 * 这里只验证逻辑，不截图。
 *
 * 用法：node tools/ui-test.js
 */
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

// ⚠️ 这里不要写死本机绝对路径。原来写的是 'file:///D:/.../index.html'，
// 换目录、换机器、别人 clone 下来都会去打开一个不存在的文件。
// 用 __dirname 推项目根，pathToFileURL 负责处理盘符和中文路径。
const ROOT = path.join(__dirname, '..');
// Edge 正常装在这两个位置之一，也可以用 EDGE_PATH 指定
const EDGE = process.env.EDGE_PATH
  || ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe']
    .find(function (p) { return fs.existsSync(p); })
  || 'msedge';
const PAGE = process.env.YK_PAGE || pathToFileURL(path.join(ROOT, 'index.html')).href;
const PORT = 9333;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`  ok   ${name}${detail ? '  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? '  ' + detail : ''}`); }
}

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yk-'));
  const proc = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-first-run',
    '--window-size=1400,1000',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    PAGE,
  ], { stdio: 'ignore' });

  let wsUrl = null;
  for (let i = 0; i < 40 && !wsUrl; i++) {
    await sleep(300);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'));
      if (page) wsUrl = page.webSocketDebuggerUrl;
    } catch (_) { /* 还没起来 */ }
  }
  if (!wsUrl) { proc.kill(); throw new Error('浏览器没起来'); }

  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  const send = (method, params = {}) => new Promise((res) => {
    const mid = ++id;
    pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });

  async function ev(expr) {
    const r = await send('Runtime.evaluate', {
      expression: expr, returnByValue: true, awaitPromise: true,
    });
    if (r.result && r.result.exceptionDetails) {
      throw new Error(JSON.stringify(r.result.exceptionDetails.exception));
    }
    return r.result.result.value;
  }

  // 等数据加载完
  let ready = false;
  for (let i = 0; i < 40 && !ready; i++) {
    await sleep(300);
    try { ready = await ev('!!window.__YK && window.__JOBS.length > 0'); } catch (_) {}
  }
  if (!ready) { proc.kill(); throw new Error('数据没加载出来'); }

  console.log('\n[1] 初始状态');
  const all = await ev('window.__YK.run().length');
  // 期望值从数据里读，不写死：换年度时这里不该红
  const meta = await ev("({ total: window.__FILTERS.totalJobs, year: window.__FILTERS.year, n: window.__JOBS.length })");
  check(`全量岗位 ${meta.total}（${meta.year} 年度）`,
    all === meta.total && meta.n === meta.total && meta.total > 5000, `实际 ${all}`);
  check('页面命中数与数据一致',
    (await ev("document.getElementById('hitJobs').textContent")) === String(all));

  console.log('\n[2] 单一条件：专业');
  const byMajor = await ev(`(function(){
    var m = window.__YK.pick('B080901');
    return { name: m && m.name, level: m && m.level, n: window.__YK.run().length };
  })()`);
  check('专业「计算机科学与技术」能选中', !!byMajor.name, JSON.stringify(byMajor));
  check('专业筛选后数量变少', byMajor.n > 0 && byMajor.n < all, `${byMajor.n} 个`);

  // 逐条验证专业匹配是否严格成立
  const majorOK = await ev(`(function(){
    var S = window.__YK.state, cat = window.__YK.codeToCat[S.major.code], bad = 0, sample = null;
    window.__YK.run().slice(0, 200).forEach(function(j){
      var codes = j.majors.undergraduate || [];
      var ok = (j.unlimitedLevels||[]).indexOf('undergraduate') >= 0;
      if (!ok) { for (var i=0;i<codes.length;i++){ var c=codes[i];
        if (c===S.major.code || (c.length<S.major.code.length && S.major.code.indexOf(c)===0)
            || (/^\\d{2}$/.test(c) && c===cat)) { ok=true; break; } } }
      if (!ok) { bad++; if (!sample) sample = j; }
    });
    return { bad: bad, cat: cat, sample: sample && { id: sample.id, ug: sample.majors.undergraduate, un: sample.unlimitedLevels } };
  })()`);
  check('抽查前 200 条专业条件全部成立（含专业大类规则）', majorOK.bad === 0,
    `所属大类 ${majorOK.cat}` + (majorOK.sample ? ' ' + JSON.stringify(majorOK.sample) : ''));

  console.log('\n[3] 单一条件：地区');
  await ev(`(function(){ document.getElementById('reset').click(); })()`);
  const byCity = await ev(`(function(){
    window.__YK.state.cities.add('广州'); window.__YK.update();
    var res = window.__YK.run();
    return { n: res.length, sameCity: res.every(function(j){ return j.region === '广州'; }) };
  })()`);
  check('广州岗位数量合理', byCity.n > 0, `${byCity.n} 个`);
  check('结果全部在广州', byCity.sameCity === true);

  const byGroup = await ev(`(function(){
    document.getElementById('reset').click();
    window.__YK.state.rgs.add('珠三角'); window.__YK.update();
    return window.__YK.run().length;
  })()`);
  check('区域「珠三角」应为 4 个城市之和之上', byGroup >= byCity.n, `${byGroup} 个`);

  console.log('\n[4] 组合筛选（专业 × 地区）');
  const combo = await ev(`(function(){
    document.getElementById('reset').click();
    window.__YK.pick('B080901');
    window.__YK.state.cities.add('广州'); window.__YK.update();
    var res = window.__YK.run();
    return { n: res.length, allCity: res.every(function(j){ return j.region === '广州'; }) };
  })()`);
  check('组合结果不多于单条件', combo.n <= Math.min(byMajor.n, byCity.n), 
    `专业${byMajor.n} × 广州${byCity.n} = ${combo.n}`);
  check('组合结果仍全部在广州', combo.allCity === true);

  console.log('\n[5] 组合筛选（专业 × 地区 × 系统）');
  const tri = await ev(`(function(){
    window.__YK.state.systems.add('公安'); window.__YK.update();
    var res = window.__YK.run();
    return { n: res.length, allSys: res.every(function(j){ return j.system === '公安'; }),
             allCity: res.every(function(j){ return j.region === '广州'; }) };
  })()`);
  check('三条件组合结果 <= 两条件', tri.n <= combo.n, `2条件${combo.n} → 3条件${tri.n}`);
  check('三条件结果系统全部为公安', tri.allSys === true);
  check('三条件结果城市全部为广州', tri.allCity === true);

  console.log('\n[6] 学历 / 学位门槛');
  await ev("document.getElementById('reset').click()");
  const eduUG = await ev(`(function(){
    window.__YK.state.edu = '本科'; window.__YK.update();
    var res = window.__YK.run();
    var ok = res.every(function(j){
      var e = window.__FILTERS.enums.education[j.education];
      return !e || !e.allowed.length || e.allowed.indexOf(2) >= 0 || (e.above && 2 >= e.min);
    });
    return { n: res.length, ok: ok };
  })()`);
  check('学历=本科 结果全部接受本科', eduUG.ok === true, `${eduUG.n} 个`);

  const eduPhD = await ev(`(function(){
    window.__YK.state.edu = '研究生'; window.__YK.state.degree = '博士'; window.__YK.update();
    return window.__YK.run().length;
  })()`);
  check('研究生+博士 结果更少', eduPhD > 0 && eduPhD < eduUG.n, `${eduPhD} 个`);

  console.log('\n[7] 界面与数据一致性');
  await ev("document.getElementById('reset').click()");
  const ui = await ev(`(function(){
    var cards = document.querySelectorAll('#list .job').length;
    return { cards: cards,
             hit: document.getElementById('hitJobs').textContent,
             more: !document.getElementById('loadMore').hidden,
             empty: !document.getElementById('empty').hidden };
  })()`);
  check('首屏渲染 40 张卡片', ui.cards === 40, `${ui.cards} 张`);
  check('显示更多按钮可见', ui.more === true);
  check('空态隐藏', ui.empty === false);

  const noHit = await ev(`(function(){
    window.__YK.state.kw = 'zzzz不存在的关键词'; window.__YK.update();
    return { hit: document.getElementById('hitJobs').textContent,
             empty: !document.getElementById('empty').hidden };
  })()`);
  check('无结果时显示空态', noHit.hit === '0' && noHit.empty === true, JSON.stringify(noHit));

  const expand = await ev(`(function(){
    document.getElementById('reset').click();
    var btn = document.querySelector('#list .job-toggle');
    btn.click();
    var d = document.querySelector('#list .job .detail');
    return { open: !d.hidden, len: d.innerHTML.length };
  })()`);
  check('展开详情能渲染内容', expand.open === true && expand.len > 100, `${expand.len} 字符`);

  console.log('\n[8] 政策文件区');
  const pol = await ev(`(function(){
    var links = Array.prototype.slice.call(document.querySelectorAll('.plinks a'));
    return {
      regions: document.querySelectorAll('#phoneRegionBody tr').length,
      units: document.querySelectorAll('#phoneUnitBody tr').length,
      // 页签上的计数带括号，形如 (57)，取数字部分再比
      // 页签计数形如 (57)。只去括号、不用 \d 正则：这段代码住在模板字符串里，
      // 反斜杠会被 JS 先吃掉一层（踩过：/[^\d]/ 变成 /[^d]/，把数字全删了）
      unitCount: Number(((document.getElementById('pUcount') || {}).textContent || '').replace(/[()]/g, '')),
      links: links.length,
      docs: document.querySelectorAll('.pdownloads a').length,
      badLink: links.filter(function(a){
        return a.target !== '_blank' || a.rel.indexOf('noopener') < 0;
      }).length
    };
  })()`);
  check('考区电话 21 行', pol.regions === 21, pol.regions + ' 行');
  // 省直单位条数每年都变（2026 是 66、2027 是 57），只验证「渲染行数 = 页签计数」
  check('省直单位电话行数与页签计数一致', pol.units > 20 && pol.units === pol.unitCount,
    pol.units + ' 行 / 计数 ' + pol.unitCount);
  check('官方渠道 5 个链接', pol.links === 5);
  check('附件原件 5 个下载', pol.docs === 5);
  check('外链均为新窗口且带 noopener', pol.badLink === 0, pol.badLink + ' 个不合规');

  const tab = await ev(`(function(){
    document.querySelector('.ptab[data-ptab="unit"]').click();
    var shown = !document.getElementById('ptab-unit').hidden;
    var hidden = document.getElementById('ptab-region').hidden;
    document.querySelector('.ptab[data-ptab="region"]').click();
    var back = !document.getElementById('ptab-region').hidden;
    return { shown: shown, hidden: hidden, back: back };
  })()`);
  check('电话分类可切换且能切回', tab.shown && tab.hidden && tab.back, JSON.stringify(tab));

  await ev(`(function(){
    document.querySelector('.ptab[data-ptab="unit"]').click();
    var i = document.getElementById('phoneSearch');
    i.value = '财政';
    i.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(400);
  const filtered = await ev("document.querySelectorAll('#phoneUnitBody tr').length");
  check('单位搜索能过滤', filtered > 0 && filtered < 66, filtered + ' 行');

  console.log('\n[9] 输入框真实输入（不是改 state，走 DOM 事件）');
  await ev(`(function(){
    document.getElementById('reset').click();
    var i = document.getElementById('kw');
    i.value = '公安';
    i.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(450);
  const kwN = await ev("Number(document.getElementById('hitJobs').textContent)");
  check('关键词框输入能生效', kwN > 0 && kwN < all, kwN + ' 个');

  await ev(`(function(){
    var i = document.getElementById('majorInput');
    i.value = '计算机';
    i.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(400);
  const sugN = await ev("document.querySelectorAll('#majorSug button').length");
  check('专业输入能给出候选', sugN > 0, sugN + ' 条');

  console.log('\n[10] 报名人数（按年度是否导入快照分支）');
  // 报名快照是「某一年报名期导出的表」，不是每年都必然有（2027 报名刚开始就还没有）。
  // 所以这里不能写死「必须有数据」，而要分两种情况验证：有数据时对官方口径，
  // 没数据时页面必须干净降级（不出现空标签、NaN、说明条）。
  const applyMeta = await ev(`(function(){
    var A = (window.__FILTERS || {}).apply || {};
    return { ok: !!A.available, at: A.at, total: A.totalApplied, avg: A.avgRatio, zero: A.zeroCount, matched: A.matched };
  })()`);

  if (applyMeta.ok) {
    // 不再写死「270194 人 / 1:22.94 / 68 个无人报名」——那是 2026 那轮的数字，
    // 换年度必红，而且红了也不代表错。改成验证「页面上的数字与数据本身自洽」，
    // 这种断言任何年度都成立，且能抓到真正的错（比如合计漏算、平均值算错）。
    const sum = await ev(`(function(){
      var t = 0, z = 0, hc = 0;
      window.__JOBS.forEach(function(j){
        hc += j.headcount;
        if (j.applied === null || j.applied === undefined) return;
        t += j.applied;
        if (j.applied === 0) z++;
      });
      return { total: t, zero: z, hc: hc };
    })()`);
    check('报名人数快照已加载', true, `时点 ${applyMeta.at}`);
    check('快照覆盖全部岗位', applyMeta.matched === all, applyMeta.matched + '/' + all);
    check('全省报名合计 = 岗位逐条相加', applyMeta.total === sum.total,
      applyMeta.total + ' vs ' + sum.total);
    check('平均竞争比 = 合计报名 ÷ 合计招录',
      Math.abs(applyMeta.avg - Math.round(sum.total / sum.hc * 100) / 100) < 0.011,
      '1:' + applyMeta.avg + ' vs 1:' + (Math.round(sum.total / sum.hc * 100) / 100));
    check('无人报名岗位数与数据一致', applyMeta.zero === sum.zero,
      applyMeta.zero + ' vs ' + sum.zero);
  } else {
    check('本年度还没有报名快照', applyMeta.ok === false);
    const noApply = await ev(`(function(){
      return {
        tags: document.querySelectorAll('#list .tag.apply').length,
        noteHidden: (document.getElementById('applyNote') || {}).hidden !== false,
        hitHidden: (document.getElementById('hitApply') || {}).hidden !== false,
        text: document.body.innerText
      };
    })()`);
    check('没有报名数据时卡片不渲染报名标签', noApply.tags === 0, noApply.tags + ' 个');
    check('报名口径说明条保持隐藏', noApply.noteHidden === true);
    check('结果条「已报名合计」保持隐藏', noApply.hitHidden === true);
    check('页面不出现 NaN / undefined 残渣', !/NaN|undefined/.test(noApply.text));
  }

  // 卡片标签
  await ev("document.getElementById('reset').click()");
  await sleep(350);
  const tagInfo = await ev(`(function(){
    var tags = document.querySelectorAll('#list .tag.apply');
    var first = tags[0];
    return {
      n: tags.length,
      sample: first ? first.textContent : '',
      hasClass: first ? /(lo|mid|hot|xhot)/.test(first.className) : false
    };
  })()`);
  if (applyMeta.ok) {
    check('每张卡片都带报名标签', tagInfo.n === 40, tagInfo.n + ' 个（首屏 40）');
    check('报名标签含人数与竞争比', /报名\s*\d+\s*·\s*1:/.test(tagInfo.sample), tagInfo.sample);
    check('报名标签带冷热分级类名', tagInfo.hasClass);
  } else {
    check('没有报名数据时，卡片一张报名标签都不该有', tagInfo.n === 0, tagInfo.n + ' 个');
  }

  // 竞争比格式化：不依赖当年数据，直接喂造出来的样本。
  // 这样换年度、没报名数据时这几条依然有效——测的是函数，不是数据。
  const ratioFmt = await ev(`(function(){
    var f = window.__YK.ratioText;
    return {
      int: f({ applied: 9, headcount: 1 }),        // 个位数整数 -> 1:9
      dec: f({ applied: 9, headcount: 2 }),        // 4.5 -> 1:4.5
      big: f({ applied: 1113, headcount: 1 }),     // 两位数取整
      none: f({ applied: null, headcount: 1 })     // 无数据 -> 空串
    };
  })()`);
  check('个位数整数比例显示为整数（1:9，不是 1:9.0）', ratioFmt.int === '1:9', ratioFmt.int);
  check('个位数非整数比例保留 1 位小数（1:4.5）', ratioFmt.dec === '1:4.5', ratioFmt.dec);
  check('两位数比例取整（1:1113）', ratioFmt.big === '1:1113', ratioFmt.big);
  check('没有报名数据时不输出竞争比', ratioFmt.none === '', JSON.stringify(ratioFmt.none));

  // 有真实数据时再把全量扫一遍，确认没有漏网的 .0
  if (applyMeta.ok) {
    const scan = await ev(`(function(){
      var bad = [];
      window.__JOBS.forEach(function(j){
        if (j.applied === null || !j.headcount) return;
        var t = window.__YK.ratioText(j);
        if (!/^1:\\d+(\\.\\d)?$/.test(t) || /^1:\\d+\\.0$/.test(t)) bad.push(t);
      });
      return bad.slice(0, 5);
    })()`);
    check('全量岗位的竞争比格式都合规', scan.length === 0,
      scan.length ? scan.join(', ') : '全量 ' + all + ' 岗');
  }

  // 结果条汇总
  const hitApplyTxt = await ev("document.getElementById('hitApply').textContent");
  if (applyMeta.ok) {
    // 同样不写死数字：只要结果条上的数等于全省合计（初始状态就是全部岗位）
    const flat = hitApplyTxt.replace(/\s+/g, '');
    check('结果条显示的已报名合计等于全省合计',
      flat.indexOf('已报名' + applyMeta.total + '人') >= 0, hitApplyTxt.trim());
  } else {
    check('没有报名数据时结果条不显示合计', hitApplyTxt.trim() === '', JSON.stringify(hitApplyTxt.trim()));
  }

  // 排序：竞争比高→低
  const ratioSort = await ev(`(function(){
    var s = document.getElementById('sort');
    s.value = 'ratio-desc';
    s.dispatchEvent(new Event('change'));
    var out = [];
    document.querySelectorAll('#list .job').forEach(function(a){
      var id = a.dataset.id;
      var j = window.__JOBS.filter(function(x){ return x.id === id; })[0];
      out.push(j.applied / j.headcount);
    });
    return out;
  })()`);
  let monotone = true;
  for (let i = 1; i < ratioSort.length; i++) if (ratioSort[i] > ratioSort[i - 1] + 1e-9) monotone = false;
  if (applyMeta.ok) {
    check('竞争比 高→低 排序正确', monotone, `首条 1:${ratioSort[0] && ratioSort[0].toFixed(0)}`);

    // 排序：竞争比低→高（无人报名应排最前）
    const ascSort = await ev(`(function(){
      var s = document.getElementById('sort');
      s.value = 'ratio-asc';
      s.dispatchEvent(new Event('change'));
      var first = document.querySelector('#list .job');
      var j = window.__JOBS.filter(function(x){ return x.id === first.dataset.id; })[0];
      return { applied: j.applied, ratio: j.applied / j.headcount };
    })()`);
    check('竞争比 低→高 时无人报名排最前', ascSort.applied === 0, ascSort.applied + ' 人报名');
  } else {
    // 没有报名数据时，这三个排序选项应当从下拉里消失（留着只会让人以为排序坏了）
    const sortOpts = await ev(`(function(){
      var s = document.getElementById('sort');
      return Array.prototype.map.call(s.options, function(o){ return o.value; });
    })()`);
    check('没有报名数据时不提供依赖报名的排序',
      sortOpts.indexOf('ratio-desc') < 0 && sortOpts.indexOf('ratio-asc') < 0 &&
      sortOpts.indexOf('applied') < 0, '剩余 ' + sortOpts.join(','));
    check('但基础排序还在', sortOpts.length >= 4 && sortOpts.indexOf('hc') >= 0);
  }

  // 详情里的报名行
  const detailApply = await ev(`(function(){
    document.querySelector('#list .job-toggle').click();
    var dd = document.querySelector('#list .job .apply-dd');
    return dd ? dd.textContent : '';
  })()`);
  if (applyMeta.ok) {
    check('详情展开后显示报名情况', /报名|无人报名/.test(detailApply), detailApply.slice(0, 40));
  } else {
    check('没有报名数据时详情不编造报名行', !/报名/.test(detailApply),
      detailApply.slice(0, 20) || '（无报名行，正确）');
  }

  console.log('\n[11] 国考入口（本站只做省考，国考只指路）');
  const gk = await ev(`(function(){
    var good = function(x){
      return !!x && x.href.indexOf('bm.scs.gov.cn') >= 0
        && x.target === '_blank' && (x.rel || '').indexOf('noopener') >= 0;
    };
    return {
      top: good(document.getElementById('gkEntry')),
      bottom: good(document.querySelector('.gk-note .btn-gk')),
      note: !!document.querySelector('.gk-note'),
      mention: /国考/.test((document.querySelector('.gk-note') || {}).textContent || '')
    };
  })()`);
  check('顶部有国考入口且外链规范', gk.top);
  check('政策区有国考说明条与按钮', gk.note && gk.bottom && gk.mention);

  const headFit = await ev(`(function(){
    var p = document.querySelector('.brand-text p');
    var links = Array.prototype.slice.call(document.querySelectorAll('.head-link'));
    var tops = links.map(function(x){ return Math.round(x.getBoundingClientRect().top); });
    return {
      h: Math.round(p.getBoundingClientRect().height),
      n: links.length,
      spread: tops.length ? Math.max.apply(null, tops) - Math.min.apply(null, tops) : 99
    };
  })()`);
  check('顶部副标题不折行（加入口后没挤压品牌区）', headFit.h < 26, headFit.h + 'px');
  // 加入「历年岗位」后是 4 个入口；断言按实际个数算，别写死数字
  check('顶部入口都在同一行（高度一致）', headFit.n >= 3 && headFit.spread < 4,
    headFit.n + ' 个，高度差 ' + headFit.spread + 'px');

  await ev(`(function(){
    document.getElementById('reset').click();
    var i = document.getElementById('kw');
    i.value = '这个岗位不存在zzz';
    i.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(450);
  const emptyGk = await ev(`(function(){
    var e = document.getElementById('empty');
    return {
      hidden: e.hidden,
      hasLink: !!e.querySelector('a[href*="bm.scs.gov.cn"]'),
      text: e.textContent
    };
  })()`);
  check('搜不到时也给出国考出路', !emptyGk.hidden && emptyGk.hasLink && /国考/.test(emptyGk.text),
    emptyGk.text.slice(0, 24));

  console.log('\n[12] 收藏与岗位对比');

  const reloadPage = async () => {
    await send('Page.enable');
    await send('Page.reload');
    let ok = false;
    for (let i = 0; i < 40 && !ok; i++) {
      await sleep(300);
      try { ok = await ev('!!window.__YK && window.__JOBS.length > 0'); } catch (_) {}
    }
    await sleep(400);
    return ok;
  };

  const resetSort = await ev(`(function(){
    var s = document.getElementById('sort');
    s.value = 'ratio-asc';
    s.dispatchEvent(new Event('change'));
    document.getElementById('reset').click();
    window.__YK.fav.reset();
    return s.value;
  })()`);
  check('「清空条件」会同时重置排序（否则清空后顺序仍按上次选的）',
    resetSort === 'default', '清空后 = ' + resetSort);
  await sleep(350);

  const fav0 = await ev(`(function(){
    var c = document.getElementById('favCount');
    var d = document.getElementById('favDrawer'), m = document.getElementById('favMask');
    return {
      n: window.__YK.fav.ids().length,
      badge: c.textContent,
      zero: c.dataset.zero,
      stars: document.querySelectorAll('.job-fav').length,
      drawerHidden: d.hidden,
      drawerDisplay: getComputedStyle(d).display,
      maskDisplay: getComputedStyle(m).display
    };
  })()`);
  check('初始没有收藏，计数显示 0', fav0.n === 0 && fav0.badge === '0' && fav0.zero === '1');
  check('每张卡片都有星标按钮', fav0.stars === 40, fav0.stars + ' 个');
  check('抽屉与遮罩默认不可见（检查渲染结果，不是只看 hidden 属性）',
    fav0.drawerHidden && fav0.drawerDisplay === 'none' && fav0.maskDisplay === 'none',
    'display: ' + fav0.drawerDisplay + ' / ' + fav0.maskDisplay);
  check('localStorage 可用（file:// 下收藏才能持久）', await ev('window.__YK.fav.storage()'));

  await ev(`(function(){
    var bs = document.querySelectorAll('.job-fav');
    bs[0].click(); bs[1].click(); bs[2].click();
    return 1;
  })()`);
  const fav3 = await ev(`(function(){
    var bs = document.querySelectorAll('.job-fav');
    var st = null;
    try { st = JSON.parse(localStorage.getItem('yk.fav.v1')); } catch (e) {}
    return {
      n: window.__YK.fav.ids().length,
      badge: document.getElementById('favCount').textContent,
      lit: document.querySelectorAll('.job-fav.on').length,
      glyph: bs[0].textContent,
      pressed: bs[0].getAttribute('aria-pressed'),
      stored: st && { year: st.year, n: st.ids.length }
    };
  })()`);
  check('点星标收藏 3 个岗位', fav3.n === 3, fav3.n + ' 个');
  check('顶部计数同步', fav3.badge === '3');
  check('已收藏的星变实心且 aria-pressed=true',
    fav3.glyph === '★' && fav3.pressed === 'true', fav3.glyph + ' / ' + fav3.pressed);
  check('写入 localStorage 且带年度',
    !!fav3.stored && fav3.stored.year === meta.year && fav3.stored.n === 3,
    JSON.stringify(fav3.stored));

  const reloaded = await reloadPage();
  const afterReload = await ev(`(function(){
    var f0 = document.querySelector('.job-fav');
    return {
      n: window.__YK.fav.ids().length,
      badge: document.getElementById('favCount').textContent,
      lit: document.querySelectorAll('.job-fav.on').length,
      cards: document.querySelectorAll('.job').length,
      hit: document.getElementById('hitJobs').textContent,
      firstFav: window.__YK.fav.ids()[0] || '',
      firstDom: f0 ? f0.dataset.id : '(无)',
      probe: window.__YK.fav.ids().map(function (id) {
        var b = document.querySelector('.job-fav[data-id="' + id + '"]');
        return id + '→' + (b ? b.className : '不在列表');
      }).join(' | ')
    };
  })()`);
  check('刷新页面后收藏仍在（不只是内存里）', reloaded && afterReload.n === 3, afterReload.n + ' 个');
  check('刷新后星标状态正确恢复', afterReload.lit === 3,
    afterReload.lit + ' 个实心星 · 卡片 ' + afterReload.cards + ' 张 · 命中 ' + afterReload.hit +
    ' · fav[0]=' + afterReload.firstFav + ' dom[0]=' + afterReload.firstDom +
    ' · ' + afterReload.probe);

  await ev("document.getElementById('favEntry').click()");
  await sleep(300);
  const drawer = await ev(`(function(){
    var b = document.getElementById('favCompare');
    var d = document.getElementById('favDrawer');
    return {
      open: !d.hidden,
      mask: !document.getElementById('favMask').hidden,
      display: getComputedStyle(d).display,
      width: Math.round(d.getBoundingClientRect().width),
      rows: document.querySelectorAll('.fav-row').length,
      checked: document.querySelectorAll('.fav-row input:checked').length,
      locked: document.body.style.overflow === 'hidden',
      btn: b ? b.textContent : '',
      disabled: b ? b.disabled : true
    };
  })()`);
  check('抽屉能打开且真的有宽度', drawer.open && drawer.display === 'flex' && drawer.width > 300,
    drawer.display + ' / ' + drawer.width + 'px');
  check('遮罩同时出现', drawer.mask);
  check('抽屉里列出 3 个收藏', drawer.rows === 3, drawer.rows + ' 行');
  check('收藏不超过 4 个时默认全选', drawer.checked === 3, drawer.checked + ' 个');
  check('打开抽屉后锁定背景滚动', drawer.locked);
  check('对比按钮可用并显示数量', drawer.disabled === false && /3/.test(drawer.btn), drawer.btn);

  await ev("document.getElementById('favCompare').click()");
  await sleep(300);
  const cmp = await ev(`(function(){
    var t = document.querySelector('.cmp');
    if (!t) return { none: true };
    return {
      head: t.querySelectorAll('thead th').length,
      rows: t.querySelectorAll('tbody tr').length,
      best: t.querySelectorAll('td.best').length,
      text: t.textContent,
      scrollable: getComputedStyle(t.parentNode).overflowX === 'auto',
      title: document.getElementById('favTitle').textContent,
      drawerWidth: Math.round(document.getElementById('favDrawer').getBoundingClientRect().width),
      wide: document.getElementById('favDrawer').classList.contains('wide')
    };
  })()`);
  check('对比视图渲染出表格', !cmp.none, cmp.none ? '没渲染' : cmp.title);
  check('对比视图切换成宽抽屉（否则 3 列挤到读不了）',
    cmp.wide && cmp.drawerWidth > 900, cmp.drawerWidth + 'px');
  check('对比表 3 列岗位 + 1 列维度', cmp.head === 4, cmp.head + ' 列');
  check('对比维度 13 行齐全', cmp.rows === 13, cmp.rows + ' 行');
  check('关键维度都在',
    /招录人数/.test(cmp.text) && /竞争比/.test(cmp.text) &&
    /专业宽窄/.test(cmp.text) && /附加门槛/.test(cmp.text));
  check('占优项有绿色标记', cmp.best > 0, cmp.best + ' 个');
  check('对比表可横向滚动（手机要能看）', cmp.scrollable);

  await ev(`(function(){
    window.__YK.fav.close();
    window.__YK.fav.reset();
    var same = window.__JOBS.filter(function(j){ return j.headcount === 1; }).slice(0, 2);
    window.__YK.fav.open();
    window.__YK.fav.pick(same[0].id, true);
    window.__YK.fav.pick(same[1].id, true);
    window.__YK.fav.view('compare');
    return same.length;
  })()`);
  await sleep(300);
  const sameRow = await ev(`(function(){
    var tr = document.querySelectorAll('.cmp tbody tr')[4];
    if (!tr) return null;
    return {
      dim: tr.querySelector('th').textContent,
      td: tr.querySelectorAll('td').length,
      best: tr.querySelectorAll('td.best').length
    };
  })()`);
  check('招录人数相同时不标绿（避免无意义的全绿）',
    sameRow && sameRow.dim === '招录人数' && sameRow.best === 0,
    sameRow ? sameRow.best + ' / ' + sameRow.td + ' 列' : '没找到该行');

  await ev(`(function(){
    window.__YK.fav.close();
    window.__YK.fav.reset();
    var bs = document.querySelectorAll('.job-fav');
    bs[0].click(); bs[1].click();
    document.getElementById('favEntry').click();
    return 1;
  })()`);
  await sleep(300);
  const beforeDel = await ev("document.querySelectorAll('.fav-row').length");
  await ev("document.querySelector('.fav-row .fav-del').click()");
  await sleep(250);
  const afterDel = await ev(`(function(){
    return {
      rows: document.querySelectorAll('.fav-row').length,
      n: window.__YK.fav.ids().length,
      badge: document.getElementById('favCount').textContent,
      unmatched: document.querySelectorAll('.job-fav.on').length
    };
  })()`);
  check('抽屉里移除收藏生效', beforeDel === 2 && afterDel.rows === 1, beforeDel + ' → ' + afterDel.rows);
  check('移除后计数与列表星标同步',
    afterDel.n === 1 && afterDel.badge === '1' && afterDel.unmatched === 1);

  await ev(`(function(){
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return 1;
  })()`);
  const escState = await ev(`(function(){
    var d = document.getElementById('favDrawer');
    return {
      hidden: d.hidden,
      display: getComputedStyle(d).display,
      overflow: document.body.style.overflow
    };
  })()`);
  check('按 Esc 能关闭抽屉，且真的从画面消失',
    escState.hidden && escState.display === 'none' && escState.overflow === '',
    escState.display + ' / overflow=' + (escState.overflow || '已恢复'));

  await ev(`(function(){
    localStorage.setItem('yk.fav.v1', JSON.stringify({ year: 2025, ids: ['1234567890'] }));
    return 1;
  })()`);
  await reloadPage();
  await ev("document.getElementById('favEntry').click()");
  await sleep(250);
  const staleYear = await ev(`(function(){
    var n = document.getElementById('favNotice');
    return {
      n: window.__YK.fav.ids().length,
      left: localStorage.getItem('yk.fav.v1'),
      note: n.hidden ? '' : n.textContent
    };
  })()`);
  check('换年度后旧收藏整体作废', staleYear.n === 0 && staleYear.left === null);
  check('并说明原因（旧代码会指向别的岗位）', /年度/.test(staleYear.note || ''),
    (staleYear.note || '').slice(0, 34) + '…');
  await ev("document.getElementById('favClose').click()");

  // ---- 顶部年度说明已搬到独立页面（2026-11-17） ----
  // 这块在首页常驻过一段时间：525px 高（手机 780px），第一次考公的人才需要看，
  // 却挡着所有老用户。现在独立成 guide.html，首页只留一个入口。
  // 内容本身的校验在 tools/check-guide.js，这里只确认真搬走了、入口点得到。
  await reloadPage();
  const guide = await ev(`(function(){
    var old = document.querySelector('.yk-alert');
    var a = document.querySelector('a[href="guide.html"]');
    var r = a ? a.getBoundingClientRect() : null;
    var s = document.querySelector('.searches').getBoundingClientRect();
    return {
      removed: !old,
      entry: !!a,
      text: a ? a.textContent.replace(/\\s+/g, ' ').trim() : '',
      visible: r ? (r.width > 0 && r.height > 0) : false,
      aboveSearch: r ? (r.top < s.top) : false
    };
  })()`);
  check('首页顶部不再有大块年度说明（已搬到独立页）', guide.removed === true);
  check('页头有「第一次考公」跳转入口', guide.entry === true && /第一次考公/.test(guide.text), guide.text);
  check('入口可见，且位于搜索面板上方', guide.visible === true && guide.aboveSearch === true);

  // ---- 户籍校验 ----
  // 关键点：户籍不是岗位属性（职位表没有这一列），所以它只能出提示，
  // 绝不能改变命中数——一旦变了，就说明被当成筛选条件接进去了，那是错的。
  const hk = await ev(`(function(){
    var sel = document.getElementById('hukou');
    var box = document.getElementById('hukouWarn');
    var edu = document.getElementById('edu');
    if (!sel || !box) return { missing: true };
    function st() { return { hidden: box.hidden, text: box.textContent.replace(/\\s+/g, ' ').trim() }; }
    function setEdu(v) { edu.value = v; edu.dispatchEvent(new Event('change')); }
    var out = { missing: false, before: st() };
    // 先把学历定成「大专」，再只切户籍——这样命中数的差异只可能来自户籍
    setEdu('大专');
    out.eduHit = document.getElementById('hitJobs').textContent;   // 大专 + 省内
    sel.value = 'out'; sel.dispatchEvent(new Event('change'));
    out.bad = st();
    out.badHit = document.getElementById('hitJobs').textContent;    // 大专 + 省外
    setEdu('本科');
    out.ok = st();
    out.okHit = document.getElementById('hitJobs').textContent;
    sel.value = 'gd'; sel.dispatchEvent(new Event('change'));
    setEdu('');
    return out;
  })()`);
  check('户籍下拉存在，默认不提示', hk.missing === false && hk.before.hidden === true);
  check('「广东省外 + 大专」出现资格警告',
    hk.bad && hk.bad.hidden === false && /本科以上/.test(hk.bad.text), (hk.bad || {}).text && hk.bad.text.slice(0, 36));
  check('户籍不参与筛选（只切户籍，命中数不变）', hk.eduHit === hk.badHit, hk.eduHit + ' → ' + hk.badHit);
  check('改成本科后警告自动消失', hk.ok && hk.ok.hidden === true);

  // ---- 专业行：不能被截成「什么都看不出」 ----
  // 省直机关大量岗位同名（都叫「机关四级主任科员」），卡片上唯一能区分的就是专业。
  // 原来只给 2 行，7 个专业的岗位会被切成半句，看着像没写专业。
  const majorLine = await ev(`(function(){
    var cards = Array.from(document.querySelectorAll('#list .job')).slice(0, 20);
    var withMany = null, noBadge = 0, multiLine = 0;
    cards.forEach(function(c){
      var n = c.querySelector('.majors-n');
      var m = c.querySelector('.majors');
      if (!m) return;
      // 从 data-id 找回原始岗位，数它的专业条数
      var id = c.dataset.id;
      var j = (window.__JOBS || []).filter(function(x){ return x.id === id; })[0];
      if (!j) return;
      var lk = 'postgraduate';
      var codes = (j.majors || {})[lk] || [];
      var unlimited = (j.unlimitedLevels || []).indexOf(lk) >= 0;
      if (!unlimited && codes.length >= 2) {
        if (!n) noBadge++;
        if (!withMany && codes.length >= 4) withMany = { n: codes.length, badge: n ? n.textContent : null, text: m.innerText.slice(0, 40) };
      }
      var h = m.getBoundingClientRect().height;
      if (h > 30) multiLine++;
    });
    return { cards: cards.length, noBadge: noBadge, multiLine: multiLine, withMany: withMany,
             clamp: getComputedStyle(document.querySelector('#list .job .majors')).webkitLineClamp };
  })()`);
  check('专业 ≥2 个的岗位都带「共 N 个」徽标', majorLine.noBadge === 0,
    majorLine.cards + ' 张卡 / 缺徽标 ' + majorLine.noBadge);
  check('专业行给到 3 行而不是 2 行', String(majorLine.clamp) === '3', 'line-clamp=' + majorLine.clamp);
  check('多专业岗位的专业行确实展开成多行', majorLine.multiLine > 0 && majorLine.withMany && majorLine.withMany.badge
    ? /共 \d+ 个/.test(majorLine.withMany.badge) : false,
    majorLine.withMany ? (majorLine.withMany.badge + ' → ' + majorLine.withMany.text) : '（首屏没有多专业岗）');

  // ---- 官方最终报考比（报名后段官方只发两端名单，不含人数） ----
  // 这段数据有个认知陷阱：它和上面「报名 X · 1:Y」是两个口径，
  // 前者是 11/4 的具体人数、后者是 11/6 的区间。所以断言要盯住两件事：
  // ① 筛出来的人数必须等于官方名单条数；② 筛完的卡片必须全部带对应档位标签。
  const bandInfo = await ev(`(function(){
    var box = document.getElementById('bandBox');
    if (!box || box.hidden) return { available: false };
    var meta = (window.__FILTERS || {}).apply || {};
    var b = meta.bands || {};
    var chips = Array.prototype.map.call(document.querySelectorAll('#bandChips .chip'), function(c){
      return { v: c.dataset.v, text: c.textContent.replace(/\\s+/g, ' ').trim() };
    });
    return { available: true, at: b.at, below5: b.below5, above200: b.above200, middle: b.middle, chips: chips };
  })()`);

  if (bandInfo.available) {
    check('官方最终报考比筛选已出现', bandInfo.chips.length === 2, bandInfo.chips.map(c => c.v).join(','));
    check('两个档位的计数来自数据本身', bandInfo.below5 > 0 && bandInfo.above200 > 0,
      bandInfo.below5 + ' / ' + bandInfo.above200);
    check('两端之和 + 中间段 = 全部岗位',
      bandInfo.below5 + bandInfo.above200 + bandInfo.middle === all,
      `${bandInfo.below5}+${bandInfo.above200}+${bandInfo.middle}=${all}`);

    // 点「最终 <1:5」
    await ev(`document.querySelector('#bandChips .chip[data-v="below5"]').click()`);
    await sleep(500);
    const b5 = await ev(`(function(){
      var cards = document.querySelectorAll('#list .job');
      var noTag = 0, wrongTag = 0;
      cards.forEach(function(c){
        var cold = c.querySelector('.tag.fband.cold');
        var hot = c.querySelector('.tag.fband.hot');
        if (!cold) noTag++;
        if (hot) wrongTag++;
      });
      return { hit: Number(document.getElementById('hitJobs').textContent),
               cards: cards.length, noTag: noTag, wrongTag: wrongTag };
    })()`);
    check('筛「最终 <1:5」的命中数与官方名单一致', b5.hit === bandInfo.below5,
      b5.hit + ' vs ' + bandInfo.below5);
    check('筛完的卡片全部带「最终 <1:5」标签', b5.cards > 0 && b5.noTag === 0,
      b5.cards + ' 张 / 缺标签 ' + b5.noTag);
    check('筛「<1:5」时不会混进「>1:200」的岗', b5.wrongTag === 0, b5.wrongTag + ' 张');

    // 切到「>1:200」，验证单选互斥
    await ev(`document.querySelector('#bandChips .chip[data-v="above200"]').click()`);
    await sleep(500);
    const a2 = await ev(`(function(){
      return { hit: Number(document.getElementById('hitJobs').textContent),
               b5on: document.querySelector('#bandChips .chip[data-v="below5"]').classList.contains('on'),
               cold: document.querySelectorAll('#list .job .tag.fband.cold').length };
    })()`);
    check('筛「最终 >1:200」的命中数与官方名单一致', a2.hit === bandInfo.above200,
      a2.hit + ' vs ' + bandInfo.above200);
    check('两个档位是单选（切过去另一个自动取消）', a2.b5on === false);
    check('切到「>1:200」后不再出现「<1:5」标签', a2.cold === 0, a2.cold + ' 个');

    // 再点一次取消
    await ev(`document.querySelector('#bandChips .chip[data-v="above200"]').click()`);
    await sleep(500);
    const cleared = await ev(`Number(document.getElementById('hitJobs').textContent)`);
    check('再点一次取消回到全部岗位', cleared === all, cleared + ' vs ' + all);

    // 清空条件也要把它重置
    await ev(`document.querySelector('#bandChips .chip[data-v="below5"]').click()`);
    await sleep(400);
    await ev(`document.getElementById('reset').click()`);
    await sleep(600);
    const afterReset = await ev(`(function(){
      return { hit: Number(document.getElementById('hitJobs').textContent),
               anyOn: !!document.querySelector('#bandChips .chip.on') };
    })()`);
    check('「清空条件」会重置最终档位', afterReset.hit === all && afterReset.anyOn === false,
      afterReset.hit + ' / on=' + afterReset.anyOn);
  } else {
    check('没有两端名单时不渲染空筛选框', bandInfo.available === false);
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  ws.close();
  proc.kill();
  await sleep(400);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) { /* 浏览器还没退干净，忽略 */ }
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('测试异常:', e.message); process.exit(2); });
