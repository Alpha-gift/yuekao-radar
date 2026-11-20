/* 历年页验收：跑无头 Edge 真打开 history.html，检查 DOM 渲染结果。
 *
 * 为什么单独一个脚本：跨年对比卡片的「单位名称」来自 cross.js 里单独带的
 * units 映射。如果哪天换了数据、忘了重跑 build_index.py，卡片会静默退化成
 * 「（职位表未给单位名）」——页面不报错、不白屏，只是又变成一堆看不懂的代码。
 * 这种回归只有查渲染结果才抓得到。
 *
 * 用法：node tools/check-history.js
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
// 默认查本地文件；设 YK_PAGE 可以查线上（本地是 file://，测不出托管平台
// 注入脚本被自家 CSP 挡掉这类问题，上线后必须用线上地址再验一次）
const PAGE = process.env.YK_PAGE || pathToFileURL(path.join(ROOT, 'history.html')).href;
const PORT = 9337;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
const fails = [];
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fails.push(msg); console.log('  ✗ ' + msg); }
}

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yk-hchk-'));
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
      const p = list.find((t) => t.type === 'page' && t.url.includes('history.html'));
      if (p) wsUrl = p.webSocketDebuggerUrl;
    } catch (_) {}
  }

  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let id = 0; const pending = new Map();
  const errors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
      errors.push(m.params.entry.text);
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
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    if (await ev('document.querySelectorAll("#crossList .hx-item").length > 0')) break;
  }
  await sleep(600);

  console.log('\n跨年对比卡片（单位名称必须在收起状态就看得见）');
  const r = await ev(`(function(){
    var items = [].slice.call(document.querySelectorAll('#crossList .hx-item'));
    return items.map(function (it) {
      var b = it.querySelector('summary .hx-h1 b');
      var t = it.querySelector('summary .hx-h1 .hx-h1t');
      var l2 = it.querySelector('summary .hx-h2');
      return {
        unit: b ? b.textContent.trim() : '',
        title: t ? t.textContent.trim() : '',
        sub: l2 ? l2.textContent.trim() : ''
      };
    });
  })()`);

  ok(Array.isArray(r) && r.length > 0, '卡片渲染出来了（' + (r ? r.length : 0) + ' 张）');
  const missing = (r || []).filter((x) => !x.unit || x.unit === '（职位表未给单位名）');
  ok(missing.length === 0, '每张卡片的标题行都有单位名称（缺 ' + missing.length + ' 张）');
  const noTitle = (r || []).filter((x) => !x.title);
  ok(noTitle.length === 0, '每张卡片都写了职位名称（缺 ' + noTitle.length + ' 张）');
  const noSub = (r || []).filter((x) => x.sub.indexOf('单位代码') < 0);
  ok(noSub.length === 0, '第二行保留单位代码，查原件时用得上（缺 ' + noSub.length + ' 张）');
  // 单位名不能是纯数字（说明退化成了代码）
  ok((r || []).every((x) => !/^\d+$/.test(x.unit)), '单位名称不是一串数字');
  ok((r || [])[0] && (r[0].unit.length > 2), '首张卡片单位名示例：' + ((r || [])[0] || {}).unit);

  console.log('\n数据层');
  ok(await ev('!!(window.__YK_CROSS && window.__YK_CROSS.units)'), 'cross.js 带上了 units 映射');
  const cover = await ev(`(function(){
    var C = window.__YK_CROSS, keys = Object.keys(C.chains), miss = 0;
    keys.forEach(function (k) { if (!C.units[k.split('|')[0]]) miss++; });
    return { keys: keys.length, miss: miss, units: Object.keys(C.units).length };
  })()`);
  ok(cover.miss === 0, '所有可比岗位都能查到单位名（' + cover.keys + ' 条链条 / ' + cover.units + ' 个单位）');

  console.log('\n说明文案');
  const sub = await ev('document.getElementById("crossSub").textContent');
  ok(sub.indexOf('只列前') >= 0, '副标题写明「只列前 30 个」，不让人以为总共只有这些');
  ok(sub.indexOf('不做猜测') >= 0, '保留「同名不猜」的说明');

  console.log('\n控制台');
  ok(errors.length === 0, '无 JS 报错（' + errors.length + ' 条）');
  if (errors.length) errors.slice(0, 3).forEach((e) => console.log('    ! ' + e));

  console.log('\n' + (fails.length ? '✗ 失败 ' + fails.length + ' 条 / 共 ' + (pass + fails.length) : '✓ 全部通过 ' + pass + ' 条'));
  ws.close(); proc.kill();
  await sleep(300);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {}
  process.exit(fails.length ? 1 : 0);
})();
