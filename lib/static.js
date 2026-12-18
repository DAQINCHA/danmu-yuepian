import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { config } from './config.js';
import { mimeFor } from './mime.js';
import { sendPrepared } from './http.js';

const OG_TOKEN = '{{OG_IMAGE}}';
const TITLE_TOKEN = '{{SITE_TITLE}}';
const COMPRESSIBLE = /\.(?:js|mjs|css|svg|json|webmanifest|txt)$/i;
const FORBIDDEN = Symbol('forbidden');
const states = new Map();

function stateFor(root) {
  let state = states.get(root);
  if (state) return state;
  let realDir = root;
  try { realDir = fs.realpathSync(root); } catch { /* 目录未建好时先用原路径兜底 */ }
  state = { root, realDir, files: new Map(), watched: false };
  try {
    const watcher = fs.watch(root, { recursive: true }, () => state.files.clear());
    watcher.unref?.();
    watcher.on?.('error', () => {});
    state.watched = true;
  } catch {
    /* 平台不支持递归 watch 时退回 mtime/size 校验 */
  }
  states.set(root, state);
  return state;
}

function checkedReal(state, file) {
  let real;
  try { real = fs.realpathSync(file); } catch { return null; }
  if (!real.startsWith(state.realDir + path.sep)) return FORBIDDEN;
  return real;
}

function loadFile(state, file) {
  const cached = state.files.get(file);
  if (cached && state.watched) return cached;
  const real = checkedReal(state, file);
  if (!real) { state.files.delete(file); return null; }
  if (real === FORBIDDEN) return FORBIDDEN;
  let stat;
  try { stat = fs.statSync(real); } catch { return null; }
  if (!stat.isFile()) return null;
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
  const raw = fs.readFileSync(real);
  const etag = `"${createHash('sha1').update(raw).digest('hex')}"`;
  const entry = { mtimeMs: stat.mtimeMs, size: stat.size, etag, type: mimeFor(file), raw };
  if (COMPRESSIBLE.test(file)) {
    entry.gzip = zlib.gzipSync(raw, { level: 6 });
    entry.br = zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } });
  }
  state.files.set(file, entry);
  return entry;
}

/**
 * 整目录托管 public/ → /，靠路径归一化 + 前缀校验挡穿越，
 * 不维护文件白名单。
 * projectNameFor(pathname) 给 /p/<id> 这类真路径返回项目名，用于页面标题。
 */
export function serveStatic(req, res, url, publicDir, projectNameFor) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    return res.end();
  }
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { res.writeHead(400).end('Bad Request'); return; }
  // 末尾斜杠先记住不带斜杠的路由（/p/<id>/ 也能打开），再当目录拼 index.html
  const routePath = pathname.replace(/\/+$/, '') || '/';
  if (pathname.endsWith('/')) pathname += 'index.html';
  const root = path.resolve(publicDir);
  const target = path.resolve(root, `.${path.posix.normalize(pathname)}`);
  if (target !== root && !target.startsWith(root + path.sep)) { res.writeHead(403).end('Forbidden'); return; }
  const state = stateFor(root);
  const indexFile = path.join(root, 'index.html');
  if (target === indexFile) return sendIndex(req, res, state);

  const entry = loadFile(state, target);
  if (entry === FORBIDDEN) { res.writeHead(403).end('Forbidden'); return; }
  if (!entry) {
    // 只有「没有扩展名」的路径才回落到 index.html，避免把写错的 js 路径吞成 HTML
    const looksLikeRoute = !path.posix.basename(routePath).includes('.');
    if (looksLikeRoute && routePath !== '/') {
      return sendIndex(req, res, state, projectNameFor?.(routePath) || '');
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not Found');
    return;
  }
  sendPrepared(req, res, {
    type: entry.type, raw: entry.raw, gzip: entry.gzip, br: entry.br,
    etag: entry.etag, cacheControl: 'no-cache', vary: true,
  });
}

/** 首页 HTML 里的 og:image 换成这次请求对应的绝对地址，标题换成
 *  「弹幕阅片 · 项目名」（项目页）或「弹幕阅片 · 组名 / 文件夹名」（其余）。
 *  视频页还是井号路由，爬虫读到的也是首页。 */
function sendIndex(req, res, state, projectName = '') {
  const entry = loadFile(state, path.join(state.root, 'index.html'));
  if (entry === FORBIDDEN) { res.writeHead(403).end('Forbidden'); return; }
  if (!entry) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not Found');
    return;
  }
  const origin = requestPublicOrigin(req);
  const image = origin ? `${origin}/assets/og.png` : '/assets/og.png';
  const title = projectName ? `弹幕阅片 · ${projectName.slice(0, 40)}` : config.siteTitle;
  const body = entry.raw.toString('utf8').split(OG_TOKEN).join(escapeAttr(image))
    .split(TITLE_TOKEN).join(escapeAttr(title));
  sendPrepared(req, res, {
    type: 'text/html; charset=utf-8', raw: Buffer.from(body), cacheControl: 'no-cache',
  });
}

function escapeAttr(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function firstHeader(req, name) {
  const raw = req.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return String(value || '').split(',')[0].trim();
}

function isPublicHost(host) {
  if (!host || host.length > 253) return false;
  return /^[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(host)
    || /^\[[0-9A-Fa-f:.]+\](?::\d{1,5})?$/.test(host);
}

/** PUBLIC_ORIGIN 优先；否则用 X-Forwarded-Host / Host，协议用 X-Forwarded-Proto。 */
export function requestPublicOrigin(req) {
  if (config.publicOrigin) return config.publicOrigin;
  const host = firstHeader(req, 'x-forwarded-host') || firstHeader(req, 'host');
  if (!isPublicHost(host)) return '';
  let proto = firstHeader(req, 'x-forwarded-proto').toLowerCase();
  if (proto !== 'http' && proto !== 'https') proto = req.socket?.encrypted ? 'https' : 'http';
  return `${proto}://${host}`;
}
