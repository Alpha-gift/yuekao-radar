/* 带筛选条件的截图：用来肉眼确认组合筛选后的页面效果。
 * 用法：node tools/shot.js out.png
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
const PAGE = process.env.YK_PAGE || pathToFileURL(path.join(ROOT, 'index.html')).href;
const OUT = process.argv[2] || 'shot.png';
const PORT = 9334;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yk-shot-'));
  const proc = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
    '--window-size=1440,1500',
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, PAGE,
  ], { stdio: 'ignore' });

  let wsUrl = null;
  for (let i = 0; i < 40 && !wsUrl; i++) {
    await sleep(300);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const p = list.find((t) => t.type === 'page' && t.url.includes('index.html'));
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
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
    return r.result.result.value;
  };

  for (let i = 0; i < 40; i++) {
    await sleep(300);
    if (await ev('!!window.__YK')) break;
  }

  // 第 4 个参数给宽度：模拟手机看抽屉和对比表（横向滚动是否真的可用）
  const W = Number(process.argv[4] || 0);
  if (W) {
    await send('Emulation.setDeviceMetricsOverride', {
      width: W, height: 880, deviceScaleFactor: 2, mobile: true,
    });
    await sleep(300);
  }

  // 场景一：本科「计算机科学与技术」 + 广州 + 公安
  // 场景二（policy）：滚到政策文件区
  // 场景三（cold）：按「竞争比 低→高」排序，看捡漏场景
  // 场景四（empty）：搜一个不存在的关键词，看空态里的国考提示
  // 场景五（fav / compare）：收藏 3 个岗位，打开抽屉或对比表
  if (process.argv[3] === 'fav' || process.argv[3] === 'compare') {
    await ev(`(function(){
      var bs = document.querySelectorAll('.job-fav');
      bs[0].click(); bs[1].click(); bs[2].click();
      document.getElementById('favEntry').click();
      ${process.argv[3] === 'compare' ? "document.getElementById('favCompare').click();" : ''}
      return 1;
    })()`);
  } else if (process.argv[3] === 'policy') {
    await ev(`(function(){
      var s = document.getElementById('policy');
      window.scrollTo(0, s.offsetTop - 20);
      document.querySelector('.ptab[data-ptab="unit"]').click();
    })()`);
  } else if (process.argv[3] === 'cold') {
    await ev(`(function(){
      var s = document.getElementById('sort');
      s.value = 'ratio-asc';
      s.dispatchEvent(new Event('change'));
      window.scrollTo(0, document.querySelector('.result-bar').offsetTop - 12);
    })()`);
  } else if (process.argv[3] === 'hukou') {
    // 户籍校验条：外省 + 大专 才会出现
    await ev(`(function(){
      var e = document.getElementById('edu');
      e.value = '大专'; e.dispatchEvent(new Event('change'));
      var h = document.getElementById('hukou');
      h.value = 'out'; h.dispatchEvent(new Event('change'));
      window.scrollTo(0, document.querySelector('.result-bar').offsetTop - 260);
    })()`);
  } else if (process.argv[3] === 'foot') {
    // 页脚：防仿冒声明、数据来源这些只在这里出现
    await ev(`window.scrollTo(0, document.body.scrollHeight)`);
  } else if (process.argv[3] && process.argv[3].indexOf('kw:') === 0) {
    // 通用场景：搜一个关键词，用来核对某类岗位卡片的具体文案
    const kw = process.argv[3].slice(3);
    await ev(`(function(){
      var i = document.getElementById('kw');
      i.value = ${JSON.stringify(kw)};
      i.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(700);
    await ev(`window.scrollTo(0, document.querySelector('.result-bar').offsetTop - 12)`);
  } else if (process.argv[3] === 'empty') {
    await ev(`(function(){
      var i = document.getElementById('kw');
      i.value = '税务局';
      i.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(600);
    await ev(`window.scrollTo(0, document.querySelector('.result-bar').offsetTop - 12)`);
  } else {
    await ev(`(function(){
      window.__YK.pick('B080901');
      window.__YK.state.cities.add('广州');
      window.__YK.state.systems.add('公安');
      window.__YK.update();
      document.querySelectorAll('.chip').forEach(function(c){
        var v = c.dataset.v;
        if (v === '广州' || v === '公安') { c.classList.add('on'); }
      });
      document.querySelector('#list .job-toggle') && document.querySelector('#list .job-toggle').click();
    })()`);
  }

  await sleep(600);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
  console.log('已保存', OUT, await ev("document.getElementById('hitJobs').textContent"), '个岗位');
  ws.close(); proc.kill();
  await sleep(300);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {}
  process.exit(0);
})();
