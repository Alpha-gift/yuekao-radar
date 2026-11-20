/* 在线验收：用无头浏览器真的打开线上链接，读渲染结果 + 抓控制台里的 CSP 违规。
 *
 * 为什么必须做这一步：
 *   本地测试用的是 file://，而线上托管平台有可能往页面注入自己的脚本（统计、分享校验等）。
 *   我们加的 CSP 是 script-src 'self'，一旦平台注入内联脚本就会被挡掉，
 *   页面可能白屏 —— 这种问题只有真开线上页面才能发现。
 *
 * 用法：node tools/check-online.js [url]
 */
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const URL = process.argv[2] || 'https://yuekao-radar.app.workbuddy.host/?sharecode=GFT7LSGMYP';
const OUT = path.resolve(__dirname, '..', 'dist', 'check-online.png');
const PORT = 9341;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yk-online-'));
  const proc = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
    '--window-size=1400,1000',
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, URL,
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
  if (!wsUrl) { console.error('[x] 打不开线上页面'); process.exit(1); }

  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let id = 0; const pending = new Map();
  const problems = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') {
      problems.push('JS 异常: ' + m.params.exceptionDetails.text + ' ' +
        ((m.params.exceptionDetails.exception || {}).description || ''));
    }
    if (m.method === 'Log.entryAdded') {
      const en = m.params.entry;
      if (en.level === 'error') {
        problems.push(`[${en.source}] ${en.text}` + (en.url ? ' @ ' + en.url : ''));
      }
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
  await send('Log.enable');

  for (let i = 0; i < 60; i++) {
    await sleep(300);
    if (await ev('!!(window.__YK && window.__JOBS)')) break;
  }
  await sleep(1200);

  const rep = await ev(`(function(){
    var e = document.getElementById('statJobs');
    return {
      title: document.title,
      jobs: (window.__JOBS||[]).length,
      statJobs: e ? e.textContent : null,
      cards: document.querySelectorAll('#list .job').length,
      bg: getComputedStyle(document.body).backgroundColor,
      warn: !!document.querySelector('.foot-warn'),
      warnText: (document.querySelector('.foot-warn')||{}).textContent,
      csp: (document.querySelector('meta[http-equiv="Content-Security-Policy"]')||{}).content
    };
  })()`);

  console.log('--- 线上验收 ---');
  console.log('URL        :', URL);
  console.log('页面标题   :', rep.title);
  console.log('岗位数据   :', rep.jobs, '（应与页面 meta 一致）');
  console.log('头部岗位数 :', rep.statJobs);
  console.log('渲染卡片   :', rep.cards);
  console.log('body 背景  :', rep.bg, '（白底=样式没加载）');
  console.log('防仿冒声明 :', rep.warn ? '有' : '缺失',
              rep.warnText ? '· ' + rep.warnText.replace(/\s+/g, ' ').trim().slice(0, 60) + '…' : '');
  console.log('CSP        :', rep.csp || '（没读到）');
  console.log('控制台问题 :', problems.length ? '\n  ' + problems.join('\n  ') : '无');

  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
  console.log('截图       :', OUT);

  ws.close(); proc.kill();
  await sleep(300);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {}
  process.exit(0);
})();
