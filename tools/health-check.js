/* 线上运行体检：可用性 / 首屏性能 / 渲染结果 / 控制台异常，一次跑完给一份人能读的报告。
 *
 * 为什么单独写一个：现有的 check-online.js 只验"能不能打开、CSP 有没有拦自己"，
 * 回答不了"打开得慢不慢"。40MB 静态站最大的风险不是打不开，是首屏卡在
 * 那个 7MB 的 data/jobs.js 上——而这件事只有量化了才有得谈。
 *
 * 用法：
 *   node tools/health-check.js              桌面
 *   node tools/health-check.js mobile       390px + 4G 限速
 *   YK_URL=https://... node tools/health-check.js   指定地址
 */
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const URL = process.env.YK_URL || 'https://yuekao-radar.app.workbuddy.host/?sharecode=GFT7LSGMYP';
const MOBILE = process.argv[2] === 'mobile';
const PORT = 9338;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 在页面任何脚本之前注入：LCP / CLS 必须从页面诞生就开始观察，
// 事后再补 PerformanceObserver 会漏掉最前面那几帧。
const PERF_HOOK = `
  window.__perf = { lcp: 0, cls: 0, shifts: 0 };
  try {
    new PerformanceObserver(function (l) {
      l.getEntries().forEach(function (e) { window.__perf.lcp = e.startTime; });
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch (_) {}
  try {
    new PerformanceObserver(function (l) {
      l.getEntries().forEach(function (e) {
        if (!e.hadRecentInput) { window.__perf.cls += e.value; window.__perf.shifts++; }
      });
    }).observe({ type: 'layout-shift', buffered: true });
  } catch (_) {}
`;

function kb(n) {
  if (!n && n !== 0) return '—';
  return n >= 1024 * 1024 ? (n / 1048576).toFixed(2) + ' MB' : Math.round(n / 1024) + ' KB';
}
function rate(v, good, ok) {
  if (v == null) return '—';
  const s = v < 1000 ? Math.round(v) + ' ms' : (v / 1000).toFixed(2) + ' s';
  const mark = v <= good ? '良好' : (v <= ok ? '需改进' : '差');
  return s + '（' + mark + '）';
}

(async () => {
  // 先不经浏览器发 3 次原始请求：状态码、首字节、压缩后体积。
  // 冷启动/跨境线路的问题只有多测几次才看得出来，浏览器里测第一发常常是冷缓存。
  const probes = [];
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now();
    try {
      const r = await fetch(URL, { redirect: 'follow' });
      await r.arrayBuffer();
      probes.push({
        status: r.status, ms: Date.now() - t0,
        len: Number(r.headers.get('content-length') || 0),
        enc: r.headers.get('content-encoding') || '无压缩',
        at: r.headers.get('last-modified') || '',
      });
    } catch (e) {
      probes.push({ status: 0, ms: Date.now() - t0, err: e.message });
    }
  }

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yk-health-'));
  const args = [
    '--headless=new', '--disable-gpu', '--no-first-run',
    '--window-size=' + (MOBILE ? '390,880' : '1440,1000'),
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, 'about:blank',
  ];
  const proc = spawn(EDGE, args, { stdio: 'ignore' });

  let wsUrl = null;
  for (let i = 0; i < 40 && !wsUrl; i++) {
    await sleep(300);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const p = list.find((t) => t.type === 'page');
      if (p) wsUrl = p.webSocketDebuggerUrl;
    } catch (_) {}
  }

  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let id = 0; const pending = new Map();
  const consoleErrors = [];
  const cspViolations = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Log.entryAdded') {
      const t = m.params.entry.text || '';
      if (m.params.entry.level === 'error') {
        if (/Content Security Policy|Refused to/i.test(t)) cspViolations.push(t);
        else consoleErrors.push(t);
      }
    }
    if (m.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(m.params.exceptionDetails.text || 'exception');
    }
  };
  const send = (method, params = {}) => new Promise((res) => {
    const mid = ++id; pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const ev = async (expr, awaitPromise) => {
    const r = await send('Runtime.evaluate', {
      expression: expr, returnByValue: true, awaitPromise: !!awaitPromise,
    });
    return r.result.result && r.result.result.value;
  };

  await send('Log.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Network.setCacheDisabled', { cacheDisabled: true });

  if (MOBILE) {
    await send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
    });
    // 4G：下行 4Mbps、上行 3Mbps、延迟 70ms。比真实 4G 略保守。
    await send('Network.emulateNetworkConditions', {
      offline: false, latency: 70,
      downloadThroughput: 4 * 1024 * 1024 / 8,
      uploadThroughput: 3 * 1024 * 1024 / 8,
    });
  }

  const nav = await send('Page.navigate', { url: URL });
  // 等 load 事件，最多 40 秒（移动端限速 + 7MB 数据可能久）
  for (let i = 0; i < 80; i++) {
    await sleep(500);
    const st = await ev('document.readyState');
    if (st === 'complete') break;
  }
  await sleep(2500);   // 留时间给 LCP 定稿 + 卡片渲染

  const net = await ev(`(function(){
    var rs = performance.getEntriesByType('resource');
    var total = 0, max = { name: '', size: 0 }, list = [];
    rs.forEach(function (r) {
      var s = r.transferSize || r.encodedBodySize || 0;
      total += s;
      list.push({ n: r.name.split('/').pop().split('?')[0], s: s, d: Math.round(r.duration) });
      if (s > max.size) max = { name: r.name.split('/').pop().split('?')[0], size: s };
    });
    list.sort(function (a, b) { return b.s - a.s; });
    var navT = performance.getEntriesByType('navigation')[0] || {};
    return {
      total: total, count: rs.length, max: max, top: list.slice(0, 5),
      ttfb: navT.responseStart, domReady: navT.domContentLoadedEventEnd,
      loadEnd: navT.loadEventEnd, bytesHtml: navT.transferSize
    };
  })()`);

  const perf = await ev(`new Promise(function (res) {
    var out = { lcp: 0, cls: 0, shifts: 0 };
    try {
      new PerformanceObserver(function (l) {
        l.getEntries().forEach(function (e) { out.lcp = e.startTime; });
      }).observe({ type: 'largest-contentful-paint', buffered: true });
    } catch (_) {}
    try {
      new PerformanceObserver(function (l) {
        l.getEntries().forEach(function (e) {
          if (!e.hadRecentInput) { out.cls += e.value; out.shifts++; }
        });
      }).observe({ type: 'layout-shift', buffered: true });
    } catch (_) {}
    setTimeout(function () { res(out); }, 800);
  })`, true) || { lcp: 0, cls: 0, shifts: 0 };
  const dom = await ev(`(function(){
    var jobs = document.getElementById('hitJobs');
    return {
      title: document.title,
      hits: jobs ? jobs.textContent.trim() : '(无)',
      cards: document.querySelectorAll('#list .job').length,
      bg: getComputedStyle(document.body).backgroundColor,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      hasData: typeof window.__JOBS !== 'undefined' ? window.__JOBS.length : 0,
      warn: (document.querySelector('.foot-warn') || {}).textContent || ''
    };
  })()`);

  // 换年度后最容易被忘的：数据是不是这一年度的
  const meta = await ev('(window.__FILTERS && window.__FILTERS.year) || (window.__META && window.__META.year) || null');

  console.log('');
  console.log('=== 粤考雷达 运行体检 ===');
  console.log('时间     : ' + new Date().toLocaleString('zh-CN'));
  console.log('地址     : ' + URL);
  console.log('视口     : ' + (MOBILE ? '390×844（手机 + 4G 限速）' : '1440×1000（桌面，无缓存）'));
  console.log('');
  console.log('— 可用性 —');
  probes.forEach((p, i) => {
    console.log('第 ' + (i + 1) + ' 次请求 : ' + (p.status || '失败') + ' ' +
      (p.status === 200 ? 'OK' : '⚠') + ' · ' + p.ms + ' ms · ' +
      (p.len ? kb(p.len) : '—') + ' · ' + (p.enc || '') + (p.err ? ' · ' + p.err : ''));
  });
  const okAll = probes.every((p) => p.status === 200);
  const avg = Math.round(probes.reduce((s, p) => s + p.ms, 0) / probes.length);
  console.log('结论     : ' + (okAll ? '3 次全部 200' : '⚠ 有失败') + '，平均 ' + avg + ' ms' +
    (avg > 1500 ? ' ⚠ 偏慢（跨境线路或冷启动）' : ''));
  console.log('首字节   : ' + rate(net.ttfb, 800, 1800) + '  TTFB（浏览器侧）');
  console.log('');
  console.log('— 首屏性能 —');
  console.log('FCP/LCP  : ' + rate(perf.lcp, 2500, 4000) + '  最大内容绘制');
  console.log('布局抖动 : ' + perf.cls.toFixed(3) + (perf.cls < 0.1 ? '（良好）' : perf.cls < 0.25 ? '（需改进）' : '（差）')
    + '  ' + perf.shifts + ' 次移位');
  console.log('DOM 就绪 : ' + rate(net.domReady, 1500, 3000));
  console.log('完全加载 : ' + rate(net.loadEnd, 3000, 6000));
  console.log('');
  console.log('— 传输量 —');
  console.log('总传输   : ' + kb(net.total) + ' / ' + net.count + ' 个请求（已压缩）');
  console.log('最大资源 : ' + net.max.name + ' ' + kb(net.max.size));
  console.log('前 5 大  :');
  (net.top || []).forEach((t) => console.log('           ' + kb(t.s).padStart(9) + '  ' + t.n + '  (' + t.d + 'ms)'));
  console.log('');
  console.log('— 渲染结果 —');
  console.log('标题     : ' + dom.title);
  console.log('岗位数据 : ' + dom.hasData + ' 条（页面显示 ' + dom.hits + '）');
  console.log('卡片     : ' + dom.cards + ' 张');
  console.log('样式     : ' + dom.bg + (dom.bg === 'rgb(255, 255, 255)' ? ' ⚠ 白底=样式没加载' : ' 正常'));
  console.log('横向溢出 : ' + dom.overflow + ' px' + (dom.overflow > 0 ? ' ⚠ 能左右拖动' : ' 正常'));
  console.log('防仿冒   : ' + (dom.warn.indexOf('本站唯一地址') >= 0 ? '有' : '⚠ 缺'));
  console.log('');
  console.log('— 异常 —');
  console.log('JS 报错  : ' + consoleErrors.length + ' 条');
  console.log('CSP 违规 : ' + cspViolations.length + ' 条' + (cspViolations.length ? ' ⚠ 自己的策略拦了自己' : ''));
  [...consoleErrors, ...cspViolations].slice(0, 5).forEach((e) => console.log('           ! ' + e.slice(0, 160)));
  console.log('');

  ws.close(); proc.kill();
  await sleep(300);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {}
  process.exit(consoleErrors.length + cspViolations.length ? 1 : 0);
})();
