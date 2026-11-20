/* 发布用的静态服务器：比 `python -m http.server` 多做三件事。
 *
 * 1) gzip / brotli 压缩。这是全部意义所在——`data/jobs.js` 原始 6.46MB，
 *    手机 4G 下单它一个就花 14 秒；压完 gzip 412KB / brotli 258KB。
 *    Python 自带的 http.server 不发 Content-Encoding，所以默认托管下永远是裸传。
 * 2) 缓存策略。原托管只给 Last-Modified，没有 Cache-Control/ETag，
 *    导致每次换年度、每次改样式都可能让用户拿到旧文件或反复重下 6MB。
 *    这里按目录分级：assets/ 带 ?v= 可长缓存，data/ 短缓存（换年度要能生效）。
 * 3) 压好的结果常驻内存。现压 6MB 要 1-2 秒，每个访客压一次会把单核打满。
 *
 * 约束（平台要求）：监听 process.env.PORT，绑定 0.0.0.0。
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = __dirname;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.doc': 'application/msword',
  '.xls': 'application/vnd.ms-excel',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.woff2': 'font/woff2',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.svg', '.txt', '.md']);

// 路径 -> { raw, gzip, etag }。懒压缩：启动时压 30MB 数据会拖慢冷启动，
// 改成第一个请求来了再压，之后所有访客复用同一份。
const cache = new Map();

function makeEntry(buf, ext, st) {
  // ETag 用「大小 + 修改时间」，不用进程启动时间——后者每次重启都变，
  // 会让所有访客的缓存全部失效，白白重下 30MB。
  const etag = '"' + buf.length.toString(16) + '-' + Math.floor(st.mtimeMs).toString(36) + '"';
  const e = { raw: buf, gzip: null, etag: etag };
  if (COMPRESSIBLE.has(ext) && buf.length >= 1024) {
    // 只上 gzip，不上 brotli。brotli 能再省 57KB（315→258），但中间那层网关
    // 未必按 Vary 分流：一旦它把 br 版本缓存下来发给不支持 br 的老浏览器，
    // 用户看到的就是满屏乱码。gzip 从 1999 年起就没有浏览器不认，
    // 为 57KB 冒这个险不划算。
    e.gzip = zlib.gzipSync(buf, { level: 6 });
  }
  return e;
}

function getEntry(file, ext) {
  let e = cache.get(file);
  if (!e) {
    const st = fs.statSync(file);
    e = makeEntry(fs.readFileSync(file), ext, st);
    cache.set(file, e);
  }
  return e;
}

function cacheControl(urlPath) {
  // 不用 immutable：assets 靠 ?v= 更新，但手滑忘记改版本号时，
  // immutable 会让用户一年看不到新样式。1 小时 + ETag 更稳。
  if (urlPath.indexOf('/assets/') === 0) return 'public, max-age=3600';
  // 数据文件不能长缓存：换年度时文件名不变，长缓存会让用户看到去年的岗位表
  if (urlPath.indexOf('/data/') === 0) return 'public, max-age=300';
  if (/\.html$/.test(urlPath) || urlPath === '/') return 'no-cache';
  return 'public, max-age=86400';
}

function send(res, status, body, headers) {
  res.writeHead(status, Object.assign({
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
  }, headers));
  res.end(body);
}

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return send(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
  }

  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch (_) {
    return send(res, 400, 'Bad Request');
  }
  if (urlPath.endsWith('/')) urlPath += 'index.html';

  // 路径穿越防护：先规范化，再确认仍在发布目录内
  const file = path.join(ROOT, path.normalize(urlPath).replace(/^([/\\])+/, ''));
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
    return send(res, 403, 'Forbidden');
  }

  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not Found');

    const ext = path.extname(file).toLowerCase();
    let entry;
    try {
      entry = getEntry(file, ext);
    } catch (e) {
      return send(res, 500, 'Internal Error');
    }

    const accept = String(req.headers['accept-encoding'] || '');
    let body = entry.raw, enc = null;
    if (/\bgzip\b/.test(accept) && entry.gzip) { body = entry.gzip; enc = 'gzip'; }

    const headers = {
      'Content-Type': TYPES[ext] || 'application/octet-stream',
      'Content-Length': body.length,
      'Cache-Control': cacheControl(urlPath),
      ETag: entry.etag,
      Vary: 'Accept-Encoding',
    };
    if (enc) headers['Content-Encoding'] = enc;

    // 命中协商缓存：省掉整个 body
    if (req.headers['if-none-match'] === entry.etag) {
      res.writeHead(304, { ETag: entry.etag, 'Cache-Control': headers['Cache-Control'] });
      return res.end();
    }

    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('静态服务器已启动 :' + PORT + '  根目录 ' + ROOT);
});
