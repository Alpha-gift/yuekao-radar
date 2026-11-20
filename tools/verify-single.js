/* 验证 dist/粤考雷达-单文件版.html 在手机宽度下是真的能跑：
 * 不只看截图，直接读 DOM 里被 JS 写入的数字（样式/数据若没加载，这些数字会停在占位符）。
 *
 * 用法：node tools/verify-single.js [宽度，默认 390]
 * 产物：dist/verify-mobile.png
 */
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const ROOT = path.resolve(__dirname, '..');
const PAGE = 'file:///' + path.join(ROOT, 'dist', '粤考雷达-单文件版.html').replace(/\\/g, '/');
const W = Number(process.argv[2] || 390);
const OUT = path.join(ROOT, 'dist', 'verify-mobile.png');
const PORT = 9337;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  if (!fs.existsSync(PAGE.replace('file:///', ''))) {
    console.error('[x] 单文件版不存在，先跑 python tools/build_single.py');
    process.exit(1);
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yk-single-'));
  const proc = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
    `--window-size=${W},900`,
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, PAGE,
  ], { stdio: 'ignore' });

  let wsUrl = null;
  for (let i = 0; i < 40 && !wsUrl; i++) {
    await sleep(300);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const p = list.find((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
      if (p) wsUrl = p.webSocketDebuggerUrl;
    } catch (_) {}
  }
  if (!wsUrl) { console.error('[x] 打不开页面'); process.exit(1); }

  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let id = 0; const pending = new Map();
  const errors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') {
      errors.push(m.params.exceptionDetails.text + ' ' +
        (m.params.exceptionDetails.exception || {}).description);
    }
  };
  const send = (method, params = {}) => new Promise((res) => {
    const mid = ++id; pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
    return r.result.result.value;
  };

  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width: W, height: 900, deviceScaleFactor: 2, mobile: true,
  });

  for (let i = 0; i < 60; i++) {
    await sleep(300);
    if (await ev('!!(window.__YK && window.__JOBS)')) break;
  }
  await sleep(800);

  const report = await ev(`(function(){
    var cs = function(sel, prop){ var e=document.querySelector(sel); return e?getComputedStyle(e)[prop]:null; };
    return {
      jobs: (window.__JOBS||[]).length,
      majors: (window.__MAJORS&&Object.keys(window.__MAJORS).length)||0,
      statJobs: (document.getElementById('statJobs')||{}).textContent,
      statHc:   (document.getElementById('statHc')||{}).textContent,
      cards:    document.querySelectorAll('#list .job').length,
      hit:      (document.getElementById('hitJobs')||{}).textContent,
      bodyBg:   getComputedStyle(document.body).backgroundColor,
      cardRadius: cs('#list .job','borderRadius'),
      headFont: cs('h1','fontSize'),
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth
    };
  })()`);

  console.log('--- 单文件版 · 宽度 ' + W + 'px ---');
  console.log('岗位数据条数 :', report.jobs, '（应与页面统计一致）');
  console.log('专业表条数   :', report.majors);
  console.log('头部岗位数   :', report.statJobs, '（占位符是 —）');
  console.log('头部招录人数 :', report.statHc);
  console.log('渲染卡片数   :', report.cards);
  console.log('结果条文案   :', report.hit);
  console.log('body 背景色  :', report.bodyBg, '（白底=样式没加载）');
  console.log('卡片圆角     :', report.cardRadius);
  console.log('h1 字号      :', report.headFont);
  console.log('横向溢出     :', report.overflowX, 'px（>0 表示能左右拖动，是 bug）');
  console.log('JS 异常      :', errors.length ? errors.join(' | ') : '无');

  await send('Page.enable');
  const shotPath = path.join(ROOT, 'dist', 'verify-mobile.png');
  const snap = async (name) => {
    const s = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(shotPath.replace('.png', name + '.png'), Buffer.from(s.result.data, 'base64'));
  };
  await snap('');
  // 滚到结果区再截一张：确认卡片样式是真的生效，而不是只有头部好看
  await ev("document.querySelector('.result-bar').scrollIntoView({block:'start'})");
  await sleep(500);
  await snap('-list');
  console.log('截图已保存   :', shotPath + ' / verify-mobile-list.png');

  ws.close(); proc.kill();
  await sleep(300);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {}
  process.exit(0);
})();
