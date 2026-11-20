/* 新手指南页验收（guide.html）
 *
 * 为什么单独一个脚本：这块内容原来常驻在首页顶部，ui-test.js 里有 6 条断言
 * 盯着它（高度、时间线 4 行、三条变化、位置）。搬到独立页面之后，
 * 那些断言只能验证"首页没有它了"，内容本身是否完整搬过来了没人管——
 * 漏一段、少一行都不会报错，只会静默少内容。
 *
 * 用法：node tools/check-guide.js
 *       YK_PAGE=https://.../guide.html node tools/check-guide.js   验线上
 */
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

// 不写死本机路径：用脚本位置推项目根（详见 ui-test.js 顶部说明）
const ROOT = path.join(__dirname, '..');
const EDGE = process.env.EDGE_PATH
  || ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe']
    .find(function (p) { return fs.existsSync(p); })
  || 'msedge';
const PAGE = process.env.YK_PAGE || pathToFileURL(path.join(ROOT, 'guide.html')).href;
const PORT = 9339;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
const fails = [];
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fails.push(msg); console.log('  ✗ ' + msg); }
}

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yk-guide-'));
  const proc = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-first-run',
    '--window-size=1440,1200',
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, PAGE,
  ], { stdio: 'ignore' });

  let wsUrl = null;
  for (let i = 0; i < 40 && !wsUrl; i++) {
    await sleep(300);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const p = list.find((t) => t.type === 'page' && t.url.includes('guide.html'));
      if (p) wsUrl = p.webSocketDebuggerUrl;
    } catch (_) {}
  }

  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let id = 0; const pending = new Map();
  const errors = [];
  const csp = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Log.entryAdded') {
      const t = m.params.entry.text || '';
      if (m.params.entry.level === 'error') {
        if (/Content Security Policy|Refused to/i.test(t)) csp.push(t);
        else errors.push(t);
      }
    }
  };
  const send = (method, params = {}) => new Promise((res) => {
    const mid = ++id; pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
    return r.result.result && r.result.result.value;
  };

  await send('Log.enable');
  for (let i = 0; i < 30; i++) {
    await sleep(300);
    if (await ev('!!document.querySelector(".yk-alert .yk-tl")')) break;
  }
  await sleep(400);

  console.log('\n页面结构');
  // 页面现在有两块 .yk-alert（年度说明 / 户籍），所有取值都限定在第一块里，
  // 否则 querySelectorAll('.yk-tl tbody tr') 会把两张表的行加在一起（4 变 8）。
  const d = await ev(`(function(){
    var box = document.querySelector('.yk-alert');
    var h = box && box.querySelector('.yk-alert-h');
    var hk = document.querySelectorAll('.yk-alert')[1];
    return {
      title: document.title,
      exists: !!box,
      h: box ? Math.round(box.getBoundingClientRect().height) : 0,
      head: h ? h.textContent.replace(/\\s+/g, ' ').trim() : '',
      rows: box ? box.querySelectorAll('.yk-tl tbody tr').length : 0,
      warn: ((box && box.querySelector('.yk-alert-warn')) || { textContent: '' }).textContent.trim().length,
      items: box ? box.querySelectorAll('.yk-alert-chg li').length : 0,
      caveat: ((box && box.querySelector('.yk-alert-caveat')) || { textContent: '' }).textContent.trim().length,
      back: document.querySelectorAll('.guide-back a').length,
      hukou: hk ? {
        head: hk.querySelector('.yk-alert-h').textContent.replace(/\\s+/g, ' ').trim(),
        rows: hk.querySelectorAll('.yk-tl tbody tr').length,
        warn: ((hk.querySelector('.yk-alert-warn')) || { textContent: '' }).textContent.trim().length
      } : null
    };
  })()`);
  ok(d.title.indexOf('第一次考公') >= 0, '标题带「第一次考公」：' + d.title);
  ok(d.exists === true && d.h > 400, '提醒板块在，高度 ' + d.h + 'px');
  ok(/先看这里/.test(d.head) && /第一次考公的同学看这里/.test(d.head), '小标题完整：' + d.head.slice(0, 24));
  ok(d.rows === 4, '时间线 4 个年度都在（' + d.rows + ' 行）');
  ok(d.warn > 30, '橙色「别等错了」提示有内容（' + d.warn + ' 字）');
  ok(d.items === 3, '三条变化要点都在（' + d.items + ' 条）');
  ok(d.caveat > 30, '免责说明没丢（' + d.caveat + ' 字）');
  ok(d.back === 2, '底部有返回岗位筛选 / 历年岗位两个入口');

  console.log('\n户籍小节');
  ok(d.hukou !== null && /户籍/.test(d.hukou.head), '户籍小节在：' + (d.hukou ? d.hukou.head : '缺失'));
  ok(d.hukou && d.hukou.rows === 4, '四种「户籍 × 学历」组合都在（' + (d.hukou ? d.hukou.rows : 0) + ' 行）');
  ok(d.hukou && d.hukou.warn > 60, '公告原文引用完整（' + (d.hukou ? d.hukou.warn : 0) + ' 字）');

  console.log('\n年份自动填充');
  const year = await ev(`(function(){
    var els = [].slice.call(document.querySelectorAll('[data-year]'));
    return {
      n: els.length,
      text: els.length ? els.map(function(e){ return e.textContent.trim(); }) : [],
      filtersYear: (window.__FILTERS || {}).year || null
    };
  })()`);
  ok(year.n > 0 && year.text.every((t) => /^\d{4}$/.test(t)), '年份已由 JS 填成四位数字：' + year.text.join('/'));
  ok(year.filtersYear && String(year.filtersYear) === year.text[0],
    '填的就是 data/filters.js 里的年度（' + year.filtersYear + '），换年度不用手改');

  console.log('\n异常');
  ok(csp.length === 0, '无 CSP 违规（' + csp.length + ' 条）');
  ok(errors.length === 0, '无 JS 报错（' + errors.length + ' 条）');
  [...errors, ...csp].slice(0, 3).forEach((e) => console.log('    ! ' + e.slice(0, 140)));

  console.log('\n' + (fails.length ? '✗ 失败 ' + fails.length + ' 条 / 共 ' + (pass + fails.length) : '✓ 全部通过 ' + pass + ' 条'));
  ws.close(); proc.kill();
  await sleep(300);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {}
  process.exit(fails.length ? 1 : 0);
})();
