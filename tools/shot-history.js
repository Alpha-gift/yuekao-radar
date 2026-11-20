/* 历年页截图：确认各个区块里「岗位/单位」是怎么展示的。
 * 用法：node tools/shot-history.js out.png [cross|apply|top] [宽度]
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
const PAGE = process.env.YK_PAGE || pathToFileURL(path.join(ROOT, 'history.html')).href;
const OUT = process.argv[2] || 'hist.png';
const SCENE = process.argv[3] || 'cross';
const W = Number(process.argv[4] || 0);
const PORT = 9336;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yk-hshot-'));
  const proc = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
    '--window-size=1440,1400',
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
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise((res) => {
    const mid = ++id; pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    return r.result.result && r.result.result.value;
  };

  for (let i = 0; i < 40; i++) {
    await sleep(300);
    if (await ev('!!window.__YK_CROSS')) break;
  }
  await sleep(800);

  if (W) {
    await send('Emulation.setDeviceMetricsOverride', {
      width: W, height: 900, deviceScaleFactor: 2, mobile: true,
    });
    await sleep(300);
  }

  if (SCENE === 'cross') {
    await ev(`(function(){
      var s = document.getElementById('crossList');
      window.scrollTo(0, s.getBoundingClientRect().top + window.scrollY - 90);
    })()`);
  } else if (SCENE === 'apply') {
    await ev(`(function(){
      var s = document.getElementById('applyBox');
      window.scrollTo(0, s.getBoundingClientRect().top + window.scrollY - 140);
    })()`);
  } else if (SCENE === 'top') {
    await ev('window.scrollTo(0,0)');
  }

  await sleep(500);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
  console.log('已保存', OUT);
  ws.close(); proc.kill();
  await sleep(300);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {}
  process.exit(0);
})();
