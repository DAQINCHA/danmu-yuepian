import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { config, uploadsDir, coversDir, waveformsDir, thumbsDir } from './config.js';
import { sendJson, sendError, readJsonBody, readRawBody, headerText, sendPrepared } from './http.js';
import { mimeFor, PLAYABLE_EXT } from './mime.js';
import { saveRequestBody } from './upload.js';
import { fileReady, writeAtomic } from './media.js';

const ID_RE = /^[0-9a-fA-F-]{8,40}$/;
const JSON_TYPE = 'application/json; charset=utf-8';
const COVER_MAX_BYTES = 512 * 1024;
const WAVEFORM_MAX_BYTES = 16 * 1024;
const THUMB_SPRITE_MAX_BYTES = 2 * 1024 * 1024;
const MIN_SUMMARY_ITEM_CHARS = 15;
const MAX_SUMMARY_ITEM_CHARS = 1000;
const MAX_SUMMARY_ITEMS = 30;
// 项目总结彩蛋：严格全等 /free 才免除条数与 15 字限制
const SUMMARY_FREE_CODE = '/free';

const isSummaryExempt = (value) => typeof value === 'string' && value === SUMMARY_FREE_CODE;
const countSummaryChars = (value) => (typeof value === 'string' ? Array.from(value.replace(/\s+/g, '')).length : 0);
const clampNumber = (value, min, max) => { const n = Number(value); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : null; };
const cleanText = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');
/** 对外输出统一成数组：旧库里的整段字符串按行拆开，不截断不丢内容 */
function summaryListOf(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string' && item !== '');
  return typeof value === 'string' ? value.split('\n').map((line) => line.trim()).filter(Boolean) : [];
}
/** 提交内容清洗：先在全部输入里找彩蛋，再取前 30 条清洗 */
function cleanSummaryList(input) {
  const source = Array.isArray(input) ? input : (typeof input === 'string' ? input.split('\n') : []);
  const hasExempt = source.some(isSummaryExempt);
  const items = [];
  for (const raw of source.slice(0, MAX_SUMMARY_ITEMS)) {
    if (typeof raw !== 'string') continue;
    const clean = cleanMultiline(raw, MAX_SUMMARY_ITEM_CHARS);
    if (clean) items.push(clean);
  }
  return { items, hasExempt };
}
/** 弹幕正文保留换行；行内空白收成一个空格，首尾空行去掉 */
function cleanMultiline(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/g, '\n').split('\n').map((line) => line.replace(/[^\S\n]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
}
/** 归一化画笔数据：坐标一律 0~1，宽高按视频宽度等比缩放 */
function cleanStrokes(input) {
  if (!Array.isArray(input) || input.length === 0) return null;
  let budget = 20000; const strokes = [];
  for (const raw of input.slice(0, 300)) {
    if (!raw || !Array.isArray(raw.points) || raw.points.length < 2) continue;
    const points = [];
    for (const point of raw.points) {
      if (budget <= 0) break;
      if (!Array.isArray(point) || point.length < 2) continue;
      const x = clampNumber(point[0], 0, 1), y = clampNumber(point[1], 0, 1);
      if (x === null || y === null) continue;
      points.push([Number(x.toFixed(5)), Number(y.toFixed(5))]); budget -= 1;
    }
    if (points.length < 2) continue;
    strokes.push({ color: /^#[0-9a-f]{6}$/i.test(raw.color || '') ? raw.color : '#ff5a4d', width: clampNumber(raw.width, 0.001, 0.03) || 0.004, points });
  }
  return strokes.length ? strokes : null;
}
function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return null;
  let start, end;
  if (rawStart === '') {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, size - suffix); end = size - 1;
  } else { start = Number(rawStart); end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1); }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return { invalid: true };
  return { start, end };
}
/** POST / PATCH 画笔共用：入点出点必须是有限数字，且不越过视频时长与最大跨度 */
function validateAnnotationRange(startRaw, endRaw, video) {
  if (typeof startRaw !== 'number' || typeof endRaw !== 'number') return { error: '入点/出点必须是数字', legacy: '帧区间无效' };
  if (!Number.isFinite(startRaw) || !Number.isFinite(endRaw) || startRaw < 0) return { error: '帧区间无效' };
  const limit = video?.duration ? video.duration + 0.5 : 60 * 60 * 12;
  if (endRaw <= startRaw || endRaw > limit) return { error: '帧区间无效' };
  if (endRaw - startRaw > config.maxAnnotationSpan + 0.001) return { error: `标注区间不能超过 ${config.maxAnnotationSpan} 秒` };
  return { start: startRaw, end: endRaw };
}
function looksLikeJpeg(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 64 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return false;
  for (let i = buf.length - 2, stop = Math.max(0, buf.length - 16); i >= stop; i -= 1) if (buf[i] === 0xff && buf[i + 1] === 0xd9) return true;
  return false;
}
const coverEtag = (stat) => `"${stat.size.toString(16)}-${(Number.isFinite(stat.mtimeMs) ? Math.round(stat.mtimeMs) : 0).toString(16)}"`;
function coverNotModified(req, stat, etag) {
  const inm = req.headers['if-none-match'];
  if (inm) return inm.split(',').some((part) => { const token = part.trim().replace(/^W\//i, ''); return token === '*' || token === etag; });
  const since = Date.parse(req.headers['if-modified-since'] || '');
  return Number.isFinite(since) && stat.mtimeMs <= since + 1000;
}

export function createApiRouter({ store, hub, locks, media = null }) {
  // 内存封面索引：列表接口判断 hasCover 不再 statSync
  const coverIds = new Set(); let coverVer = 0;
  try {
    for (const name of fs.readdirSync(coversDir)) {
      if (name.endsWith('.jpg')) try { if (fs.statSync(path.join(coversDir, name)).size > 0) coverIds.add(name.slice(0, -4)); } catch {}
    }
  } catch {}
  const treeCache = new Map();
  const ipOf = (req) => String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  const secretOf = (value) => (typeof value === 'string' ? value : '').slice(0, 64);
  const mediaTypeOf = (req) => String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const hasPassword = (snap, id) => { const rec = snap[id]; return Boolean(rec && typeof rec.password === 'string' && rec.password); };
  const coverPath = (id) => path.join(coversDir, `${id}.jpg`);
  const waveformPath = (id) => path.join(waveformsDir, `${id}.json`);
  const thumbMetaPath = (id) => path.join(thumbsDir, `${id}.json`);
  const thumbImagePath = (id) => path.join(thumbsDir, `${id}.jpg`);

  function videoOr404(id, res) {
    const video = store.findVideo(id);
    if (!video) sendError(res, 404, '视频不存在');
    return video;
  }
  function lockedPayload(projectId) {
    const project = store.findProject(projectId);
    return {
      error: '这个项目需要密码', locked: true, projectId,
      projectName: project?.name || '', hint: locks.info(projectId).hint || '',
    };
  }
  /** 项目上锁、这次请求又没带通行证 → 403。返回 true 表示放行。 */
  function allowProject(req, res, projectId) {
    if (!projectId || !locks.isLocked(projectId)) return true;
    if (locks.unlocked(req).has(projectId)) return true;
    sendJson(res, 403, lockedPayload(projectId));
    return false;
  }
  function allowVideo(req, res, video) {
    if (!video) { sendError(res, 404, '视频不存在'); return false; }
    return allowProject(req, res, video.projectId || null);
  }
  function canSeeFactory(req) {
    const ticket = locks.unlocked(req), snap = locks.snapshot();
    return (projectId) => !projectId || !hasPassword(snap, projectId) || ticket.has(projectId);
  }
  function publicVideo(video) {
    return {
      id: video.id, title: video.title, duration: video.duration, fps: video.fps,
      fpsSource: video.fpsSource || 'default', size: video.size, uploader: video.uploader,
      projectId: video.projectId || null, createdAt: video.createdAt, hasCover: coverIds.has(video.id),
    };
  }
  function publicProject(project) {
    const mine = store.listVideosByProject(project.id), latest = mine[0] || null;
    const latestAt = Math.max(project.updatedAt || 0, latest?.createdAt || 0);
    const final = project.finalVideoId ? mine.find((video) => video.id === project.finalVideoId) || null : null;
    const cover = final || latest;
    return {
      id: project.id, name: project.name, createdAt: project.createdAt, updatedAt: project.updatedAt,
      videoCount: mine.length, latestAt, finalVideoId: final?.id || null, finalAt: final ? project.finalAt || null : null,
      summary: typeof project.summary === 'string' ? project.summary : '',
      summaryPitfalls: summaryListOf(project.summaryPitfalls), summaryTips: summaryListOf(project.summaryTips),
      summaryUpdatedAt: project.summaryUpdatedAt || null, summaryUpdatedBy: typeof project.summaryUpdatedBy === 'string' ? project.summaryUpdatedBy : '',
      coverVideoId: cover?.id || null, hasCover: cover ? coverIds.has(cover.id) : false,
    };
  }
  /** 项目卡片 / 项目页要的那几个字段，再加锁的状态 */
  function withLock(project, ticket, snap) {
    const rec = snap[project.id], hasPw = hasPassword(snap, project.id);
    const locked = hasPw && !ticket.has(project.id);
    return {
      ...publicProject(project),
      ...(locked ? { summary: '', summaryPitfalls: [], summaryTips: [], summaryUpdatedAt: null, summaryUpdatedBy: '' } : {}),
      hasPassword: hasPw, locked, hint: hasPw && typeof rec.hint === 'string' ? rec.hint : '',
    };
  }
  function projectCatalog(ticket, snap) {
    const projects = store.listProjects().map((project) => withLock(project, ticket, snap))
      .sort((a, b) => ((a.finalVideoId ? 1 : 0) - (b.finalVideoId ? 1 : 0)) || b.latestAt - a.latestAt || b.createdAt - a.createdAt);
    const loose = store.listVideosByProject(null), latestLoose = loose[0] || null;
    return {
      projects,
      uncategorized: latestLoose ? {
        videoCount: loose.length, latestAt: latestLoose.createdAt,
        coverVideoId: latestLoose.id, hasCover: coverIds.has(latestLoose.id),
      } : null,
    };
  }
  function serveJson(req, res, key, makeBody) {
    const hit = treeCache.get(key);
    if (hit) { treeCache.delete(key); treeCache.set(key, hit); return sendPrepared(req, res, hit); }
    const raw = Buffer.from(JSON.stringify(makeBody()));
    const etag = `"${crypto.createHash('sha1').update(raw).digest('base64url')}"`;
    const compress = raw.length >= 1024;
    const prepared = {
      type: JSON_TYPE, raw,
      gzip: compress ? zlib.gzipSync(raw, { level: 4 }) : undefined,
      br: compress ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } }) : undefined,
      etag,
      cacheControl: 'no-store', vary: true,
    };
    treeCache.set(key, prepared);
    while (treeCache.size > 32) treeCache.delete(treeCache.keys().next().value);
    return sendPrepared(req, res, prepared);
  }
  const responseKey = (prefix, ticket) => `${prefix}:${store.rev}:${locks.version}:${coverVer}:${[...ticket.keys()].sort().join(',')}`;
  function enqueueMedia(id) {
    if (!media?.status().enabled) return false;
    media.enqueue(id, { highPriority: true });
    return true;
  }
  function sendPending(res, pending) {
    res.writeHead(204, { 'Cache-Control': 'no-store', ...(pending ? { 'X-Media-Pending': '1' } : {}) });
    res.end();
  }
  /** 按需读取单个缓存文件；未生成时默认返 204 避免浏览器控制台刷 404 红字 */
  function sendCachedFile(req, res, file, contentType, {
    missingStatus = 204, missingMessage = '尚未生成', onMissing = null,
    cacheControl = 'private, max-age=31536000, immutable', onReady = null,
  } = {}) {
    fs.stat(file, (err, stat) => {
      if (err || !stat.isFile() || stat.size <= 0) {
        onReady?.(false);
        if (missingStatus === 204) return sendPending(res, onMissing?.());
        onMissing?.();
        return sendError(res, missingStatus, missingMessage);
      }
      onReady?.(true);
      const etag = coverEtag(stat);
      if (coverNotModified(req, stat, etag)) {
        res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl });
        return res.end();
      }
      res.writeHead(200, {
        'Content-Type': contentType, 'Content-Length': stat.size, 'Cache-Control': cacheControl,
        ETag: etag, 'Last-Modified': stat.mtime.toUTCString(),
      });
      if (req.method === 'HEAD') return res.end();
      const stream = fs.createReadStream(file);
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    });
  }
  function readCover(req, res, id) {
    if (!videoOr404(id, res)) return;
    sendCachedFile(req, res, coverPath(id), 'image/jpeg', {
      missingStatus: 404, missingMessage: '还没有封面', cacheControl: 'public, max-age=31536000, immutable',
      onMissing: () => enqueueMedia(id),
      onReady: (ok) => {
        if (ok) { if (!coverIds.has(id)) { coverIds.add(id); coverVer += 1; } }
        else if (coverIds.delete(id)) coverVer += 1;
      },
    });
  }
  /** 写缓存的公共前置校验：视频存在 + 项目未锁（封面/波形/缩略图 PUT 共用） */
  function beginWrite(req, res, id) {
    const video = store.findVideo(id);
    if (!video) { req.resume(); sendError(res, 404, '视频不存在'); return null; }
    if (!allowVideo(req, res, video)) { req.resume(); return null; }
    return video;
  }
  async function writeCover(req, res, id) {
    if (!beginWrite(req, res, id)) return;
    if (mediaTypeOf(req) !== 'image/jpeg') { req.resume(); return sendError(res, 415, '封面只接受 JPEG'); }
    if (coverIds.has(id)) { req.resume(); return sendJson(res, 200, { ok: true, stored: false }); }
    const buf = await readRawBody(req, COVER_MAX_BYTES);
    if (!looksLikeJpeg(buf)) return sendError(res, 400, '不是有效的 JPEG');
    const stored = writeAtomic(coversDir, coverPath(id), buf);
    if (!coverIds.has(id)) { coverIds.add(id); coverVer += 1; }
    sendJson(res, stored ? 201 : 200, { ok: true, stored });
  }
  function readWaveform(req, res, id) {
    const video = videoOr404(id, res);
    if (!video || !allowVideo(req, res, video)) return;
    sendCachedFile(req, res, waveformPath(id), JSON_TYPE, { onMissing: () => enqueueMedia(id) });
  }
  async function writeWaveform(req, res, id) {
    if (!beginWrite(req, res, id)) return;
    const file = waveformPath(id);
    if (fileReady(file)) { req.resume(); return sendJson(res, 200, { ok: true, stored: false }); }
    const body = await readJsonBody(req, WAVEFORM_MAX_BYTES);
    const status = body.status === 'no-audio' ? 'no-audio' : 'ok';
    let peaks = [];
    if (status === 'ok') {
      if (!Array.isArray(body.peaks) || body.peaks.length < 16 || body.peaks.length > 1024) return sendError(res, 400, '波形数据格式无效');
      peaks = body.peaks.map((v) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(255, Math.max(0, n)) : 0; });
    }
    const stored = writeAtomic(waveformsDir, file, JSON.stringify({ v: 1, status, peaks }), 'utf8');
    sendJson(res, stored ? 201 : 200, { ok: true, stored });
  }
  function readThumbMeta(req, res, id) {
    const video = videoOr404(id, res);
    if (!video || !allowVideo(req, res, video)) return;
    // 元数据与雪碧图同时存在才算可用，避免半截文件
    if (!fileReady(thumbImagePath(id))) return sendPending(res, enqueueMedia(id));
    sendCachedFile(req, res, thumbMetaPath(id), JSON_TYPE, { onMissing: () => enqueueMedia(id) });
  }
  function readThumbImage(req, res, id) {
    const video = videoOr404(id, res);
    if (!video || !allowVideo(req, res, video)) return;
    sendCachedFile(req, res, thumbImagePath(id), 'image/jpeg', { missingStatus: 404, missingMessage: '还没有缩略图' });
  }
  async function writeThumbs(req, res, id) {
    if (!beginWrite(req, res, id)) return;
    if (mediaTypeOf(req) !== 'image/jpeg') { req.resume(); return sendError(res, 415, '缩略图雪碧图只接受 JPEG'); }
    const metaFile = thumbMetaPath(id), imgFile = thumbImagePath(id);
    if (fileReady(metaFile) && fileReady(imgFile)) { req.resume(); return sendJson(res, 200, { ok: true, stored: false }); }
    let rawMeta;
    try { rawMeta = JSON.parse(headerText(req, 'x-thumb-meta') || '{}'); } catch { req.resume(); return sendError(res, 400, '缩略图元数据无效'); }
    const count = Math.round(Number(rawMeta.count)), cols = Math.round(Number(rawMeta.cols)), rows = Math.round(Number(rawMeta.rows)), cellW = Math.round(Number(rawMeta.cellW)), cellH = Math.round(Number(rawMeta.cellH)), duration = Number(rawMeta.duration);
    if (!Number.isFinite(count) || count < 1 || count > 120 || !Number.isFinite(cols) || cols < 1 || cols > 20
      || !Number.isFinite(rows) || rows < 1 || rows > 20 || cols * rows < count
      || !Number.isFinite(cellW) || cellW < 32 || cellW > 320 || !Number.isFinite(cellH) || cellH < 32 || cellH > 320
      || !Number.isFinite(duration) || duration <= 0 || duration > 60 * 60 * 12) {
      req.resume(); return sendError(res, 400, '缩略图网格参数越界');
    }
    const buf = await readRawBody(req, THUMB_SPRITE_MAX_BYTES);
    if (!looksLikeJpeg(buf)) return sendError(res, 400, '不是有效的 JPEG');
    const metaPayload = JSON.stringify({ v: 1, count, cols, rows, cellW, cellH, duration: Number(duration.toFixed(3)) });
    // 先原子落盘图片，再落盘元数据，保证读到元数据时图片必然就绪
    const stored = writeAtomic(thumbsDir, imgFile, buf);
    writeAtomic(thumbsDir, metaFile, metaPayload, 'utf8');
    sendJson(res, stored ? 201 : 200, { ok: true, stored });
  }
  /** 视频流 / 下载。文件是直链，所以调用方必须先校验通行证 */
  function streamVideo(req, res, id, { download = false } = {}) {
    const video = videoOr404(id, res);
    if (!video) return;
    const file = path.join(uploadsDir, video.file);
    let disposition = '';
    if (download) {
      const ext = path.extname(video.file || video.originalName || '') || '.mp4';
      const rawBase = String(video.title || 'video').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || 'video';
      const base = rawBase.toLowerCase().endsWith(ext.toLowerCase()) ? (rawBase.slice(0, -ext.length) || 'video') : rawBase;
      const fileName = `${base}${ext}`;
      const asciiName = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
      disposition = `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
    }
    fs.stat(file, (err, stat) => {
      if (err || !stat.isFile()) return sendError(res, 410, '视频文件已丢失，请重新上传');
      const type = mimeFor(file), etag = coverEtag(stat), lastModified = stat.mtime.toUTCString();
      const cacheHeaders = download ? { 'Cache-Control': 'no-store' } : { 'Cache-Control': 'private, max-age=86400', ETag: etag, 'Last-Modified': lastModified };
      if (!download && !req.headers.range && coverNotModified(req, stat, etag)) { res.writeHead(304, cacheHeaders); return res.end(); }
      const ifRange = String(req.headers['if-range'] || '').trim();
      const rangeAllowed = !ifRange || ifRange === etag || ifRange === lastModified;
      const range = rangeAllowed ? parseRange(req.headers.range, stat.size) : null;
      if (range?.invalid) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
      const extra = disposition ? { 'Content-Disposition': disposition } : {};
      if (range) {
        res.writeHead(206, {
          'Content-Type': type, 'Content-Length': range.end - range.start + 1,
          'Content-Range': `bytes ${range.start}-${range.end}/${stat.size}`, 'Accept-Ranges': 'bytes', ...cacheHeaders, ...extra,
        });
        if (req.method === 'HEAD') return res.end();
        const stream = fs.createReadStream(file, { start: range.start, end: range.end });
        stream.on('error', () => res.destroy()); res.on('close', () => stream.destroy()); stream.pipe(res); return;
      }
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': stat.size, 'Accept-Ranges': 'bytes', ...cacheHeaders, ...extra });
      if (req.method === 'HEAD') return res.end();
      const stream = fs.createReadStream(file);
      stream.on('error', () => res.destroy()); res.on('close', () => stream.destroy()); stream.pipe(res);
    });
  }
  function gateFile(req, res, id, url) {
    const video = videoOr404(id, res);
    if (!video || !allowVideo(req, res, video)) return;
    streamVideo(req, res, id, { download: url?.searchParams.get('download') === '1' });
  }
  async function createVideo(req, res) {
    const originalName = headerText(req, 'x-filename');
    const ext = path.extname(originalName).toLowerCase();
    if (!PLAYABLE_EXT.has(ext)) return sendError(res, 415, `不支持的格式 ${ext || '(无扩展名)'}，请上传 mp4 / webm / mov`);
    // 上传者必须署名，否则整份报告的「谁提的」就断了
    const uploader = cleanText(headerText(req, 'x-uploader'), 16);
    if (!uploader) return sendError(res, 400, '上传前必须填写你的名字');
    const newProjectName = cleanText(headerText(req, 'x-new-project-name'), 40);
    const projectHeader = cleanText(headerText(req, 'x-project-id'), 40);
    if (!newProjectName && projectHeader && projectHeader !== 'uncategorized') {
      if (!store.findProject(projectHeader)) { req.resume(); return sendError(res, 400, '项目不存在'); }
      // 传进锁着的项目，得先有那个项目的通行证
      if (!allowProject(req, res, projectHeader)) { req.resume(); return; }
    }
    let saved;
    try { saved = await saveRequestBody(req, uploadsDir, ext, config.maxUploadBytes); }
    catch (err) { return sendError(res, err.status || 500, err.message); }
    const duration = clampNumber(headerText(req, 'x-duration'), 0, 60 * 60 * 12);
    const fps = clampNumber(headerText(req, 'x-fps'), 1, 240) || 25;
    let projectId = null;
    if (newProjectName) projectId = store.createProject(newProjectName).id;
    else if (projectHeader && projectHeader !== 'uncategorized') { projectId = projectHeader; store.touchProject(projectId); }
    const video = store.insertVideo({
      id: saved.id, title: cleanText(headerText(req, 'x-title'), 80) || path.basename(originalName, ext) || '未命名影片',
      originalName: originalName || `${saved.id}${ext}`, file: saved.file, size: saved.size,
      duration: duration || null, fps, fpsSource: 'default', uploader, projectId, createdAt: Date.now(),
    });
    const pub = publicVideo(video);
    hub.broadcast('video:added', { video: pub, projectId: video.projectId || null });
    media?.enqueue(video.id, { highPriority: true });
    sendJson(res, 201, { video: pub });
  }
  /** 密码校验 + 限速：unlock / password / DELETE project 共用 */
  async function verifyProjectPassword(req, res, id, rawPassword, emptyMsg, wrongMsg, extra = null) {
    const ip = ipOf(req), gate = locks.throttle(ip, id);
    if (gate.blocked) { sendError(res, 429, `密码错太多次，请等 ${gate.wait} 秒再试`); return false; }
    const raw = typeof rawPassword === 'function' ? await rawPassword() : rawPassword, password = secretOf(raw);
    if (!password) { sendError(res, 400, emptyMsg); return false; }
    if (!locks.verify(id, password)) {
      const remaining = locks.noteFail(ip, id);
      sendJson(res, 403, { error: wrongMsg, ...(extra ? extra(id, remaining) : { remaining }) }); return false;
    }
    locks.noteOk(ip, id); return true;
  }
  function replyApi(kind) {
    const isComment = kind === 'comment', find = (id) => (isComment ? store.findComment(id) : store.findAnnotation(id));
    const missing = isComment ? '评论不存在' : '标注不存在', noun = isComment ? '弹幕' : '画笔标注';
    return {
      async add(req, res, id) {
        const existing = find(id);
        if (!existing) return sendError(res, 404, missing);
        const owner = store.findVideo(existing.videoId);
        if (!allowVideo(req, res, owner)) return;
        const body = await readJsonBody(req, 64 * 1024), text = cleanText(body.text, config.maxCommentLength);
        if (!text) return sendError(res, 400, '回复内容为空');
        const author = cleanText(body.author, 16);
        if (!author) return sendError(res, 400, '回复前必须填写你的名字');
        if (existing.replies.length >= config.maxReplies) return sendError(res, 400, `这条${noun}的回复已达上限 ${config.maxReplies} 条`);
        const { item, reply } = store.addReply(kind, id, { author, text });
        hub.broadcast(`${kind}:updated`, { [kind]: item, projectId: owner?.projectId || null });
        sendJson(res, 201, { [kind]: item, reply });
      },
      remove(req, res, id, url, replyId) {
        const existing = find(id);
        if (!existing) return sendError(res, 404, missing);
        const owner = store.findVideo(existing.videoId);
        if (!allowVideo(req, res, owner)) return;
        const reply = existing.replies.find((r) => r.id === replyId);
        if (!reply) return sendError(res, 404, '回复不存在');
        // 没有登录体系：只按署名核对，只能删自己署名的回复
        const author = cleanText(url.searchParams.get('author') || '', 16);
        if (author !== reply.author) return sendError(res, 403, '只能删除自己的回复');
        const item = store.deleteReply(kind, id, replyId);
        hub.broadcast(`${kind}:updated`, { [kind]: item, projectId: owner?.projectId || null });
        sendJson(res, 200, { [kind]: item });
      },
    };
  }
  const commentReplies = replyApi('comment');
  const annotationReplies = replyApi('annotation');
  function getProjects(req, res) {
    const snap = locks.snapshot(), ticket = locks.unlocked(req);
    return serveJson(req, res, responseKey('projects', ticket), () => projectCatalog(ticket, snap));
  }
  async function createProject(req, res) {
    const body = await readJsonBody(req, 4096), name = cleanText(body.name, 40);
    if (!name) return sendError(res, 400, '项目名称不能为空');
    const password = secretOf(body.password);
    if (password && (password.length < 4 || password.length > 64)) return sendError(res, 400, '密码要 4–64 位');
    const project = store.createProject(name);
    if (password) {
      locks.set(project.id, { name, password, hint: cleanText(body.hint, 60), setBy: cleanText(body.setBy, 16) });
      locks.grant(req, res, project.id); // 刚上锁就发通行证，不然创建的人自己反而进不去
    }
    hub.broadcast('projects:changed', {});
    // 刚发的通行证还没回到请求里，手动算一份，不然前端会以为创建失败
    const ticket = locks.unlocked(req);
    ticket.set(project.id, 1);
    sendJson(res, 201, { project: withLock(project, ticket, locks.snapshot()) });
  }
  async function unlockProject(req, res, id) {
    const project = store.findProject(id);
    if (!project) return sendError(res, 404, '项目不存在');
    if (!locks.isLocked(id)) return sendJson(res, 200, { ok: true, expiresAt: locks.grant(req, res, id) });
    const ok = await verifyProjectPassword(
      req, res, id, async () => (await readJsonBody(req, 4096)).password, '请输入密码', '密码不对',
      (_pid, remaining) => ({ locked: true, projectId: id, remaining }),
    );
    if (ok) sendJson(res, 200, { ok: true, expiresAt: locks.grant(req, res, id) });
  }
  async function changePassword(req, res, id) {
    const project = store.findProject(id);
    if (!project) return sendError(res, 404, '项目不存在');
    const body = await readJsonBody(req, 4096);
    // 已经上锁的：改密码 / 取消密码都要先验当前密码
    if (locks.isLocked(id) && !(await verifyProjectPassword(req, res, id, body.currentPassword, '请输入当前密码', '当前密码不对'))) return;
    const password = secretOf(body.password);
    if (password && (password.length < 4 || password.length > 64)) return sendError(res, 400, '密码要 4–64 位');
    locks.set(id, { name: project.name, password, hint: cleanText(body.hint, 60), setBy: cleanText(body.setBy, 16) });
    if (password) locks.grant(req, res, id); else locks.revoke(req, res, id);
    hub.broadcast('projects:changed', {});
    const ticket = locks.unlocked(req);
    if (password) ticket.set(id, 1);
    sendJson(res, 200, { project: withLock(store.findProject(id), ticket, locks.snapshot()) });
  }
  async function patchProject(req, res, id) {
    const current = store.findProject(id);
    if (!current) return sendError(res, 404, '项目不存在');
    if (!allowProject(req, res, id)) return;
    const body = await readJsonBody(req, 64 * 1024);
    const nextName = body.name !== undefined ? cleanText(body.name, 40) : undefined;
    if (nextName !== undefined && !nextName) return sendError(res, 400, '项目名称不能为空');
    const invalidSummaryValue = (value) => value !== undefined && !Array.isArray(value) && typeof value !== 'string';
    if (invalidSummaryValue(body.summaryPitfalls) || invalidSummaryValue(body.summaryTips)) return sendError(res, 400, '总结数据格式无效');
    const nextPitfalls = body.summaryPitfalls !== undefined ? cleanSummaryList(body.summaryPitfalls) : undefined;
    const nextTips = body.summaryTips !== undefined ? cleanSummaryList(body.summaryTips) : undefined;
    const hasSummaryPatch = body.summaryPitfalls !== undefined || body.summaryTips !== undefined;
    const nextLegacySummary = body.summary !== undefined ? cleanMultiline(body.summary, MAX_SUMMARY_ITEM_CHARS) : undefined;
    const effectivePitfalls = nextPitfalls !== undefined ? nextPitfalls : cleanSummaryList(current.summaryPitfalls);
    const effectiveTips = nextTips !== undefined ? nextTips : cleanSummaryList(current.summaryTips);
    const isExempt = effectivePitfalls.hasExempt || effectiveTips.hasExempt;
    const checkLane = (label, lane) => {
      if (isExempt) return { ok: true, reason: '' };
      if (!lane.items.length) return { ok: false, reason: `请至少添加 1 条「${label}」（每条不少于 ${MIN_SUMMARY_ITEM_CHARS} 字）` };
      for (let i = 0; i < lane.items.length; i += 1) {
        const len = countSummaryChars(lane.items[i]);
        if (len < MIN_SUMMARY_ITEM_CHARS) return { ok: false, reason: `「${label}」第 ${i + 1} 条还差 ${MIN_SUMMARY_ITEM_CHARS - len} 字（每条不少于 ${MIN_SUMMARY_ITEM_CHARS} 字）` };
      }
      return { ok: true, reason: '' };
    };
    const pitfallsCheck = checkLane('避坑与问题', effectivePitfalls), tipsCheck = checkLane('可复用经验', effectiveTips);
    const summaryReady = pitfallsCheck.ok && tipsCheck.ok;
    const missingSummaryText = () => [pitfallsCheck.reason, tipsCheck.reason].filter(Boolean).join('；');
    const summaryErrorPayload = (error) => ({ error, summaryRequired: true, minSummaryItemLength: MIN_SUMMARY_ITEM_CHARS });
    let nextFinalVideoId;
    if (body.finalVideoId !== undefined) {
      const raw = body.finalVideoId;
      if (raw === null || raw === '') nextFinalVideoId = null;
      else {
        const videoId = cleanText(String(raw), 40), video = store.findVideo(videoId);
        if (!video) return sendError(res, 404, '视频不存在');
        if ((video.projectId || null) !== id) return sendError(res, 400, '这个版本不在该项目里');
        if (!summaryReady) return sendJson(res, 400, summaryErrorPayload(
          `设为最终版前，两栏各至少 1 条且每条不少于 ${MIN_SUMMARY_ITEM_CHARS} 字（${missingSummaryText()}）`,
        ));
        nextFinalVideoId = video.id;
      }
    }
    const willBeFinal = nextFinalVideoId !== undefined ? Boolean(nextFinalVideoId) : Boolean(current.finalVideoId);
    if (hasSummaryPatch && willBeFinal && !summaryReady) {
      return sendJson(res, 400, summaryErrorPayload(
        `已定稿的项目两栏总结均需保留（${missingSummaryText()}），如需清空请先取消最终版`,
      ));
    }
    const updatedBy = cleanText(body.summaryAuthor ?? body.author, 16);
    if (nextName !== undefined) { store.renameProject(id, nextName); locks.rename(id, nextName); }
    if (hasSummaryPatch) {
      store.setProjectSummary(id, { pitfalls: effectivePitfalls.items, tips: effectiveTips.items }, updatedBy);
    } else if (nextLegacySummary !== undefined) {
      // 已定稿且已有双栏总结时，旧单字段提交不得清空双栏或覆盖更新时间
      const hasDualSummary = summaryListOf(current.summaryPitfalls).length > 0 || summaryListOf(current.summaryTips).length > 0;
      if (!(willBeFinal && hasDualSummary)) store.setProjectSummary(id, nextLegacySummary, updatedBy);
    }
    if (nextFinalVideoId !== undefined) store.setProjectFinal(id, nextFinalVideoId);
    hub.broadcast('projects:changed', {});
    sendJson(res, 200, { project: withLock(store.findProject(id), locks.unlocked(req), locks.snapshot()) });
  }
  async function deleteProject(req, res, id) {
    const project = store.findProject(id);
    if (!project) return sendError(res, 404, '项目不存在');
    // 删除会把片子退回未分类（= 自动解锁），所以即使刚进来也要再输一次密码
    if (locks.isLocked(id)) {
      const ok = await verifyProjectPassword(
        req, res, id, async () => (await readJsonBody(req, 4096)).password, '删除加锁的项目要输入密码', '密码不对',
      );
      if (!ok) return;
    }
    const result = store.deleteProject(id);
    locks.remove(id);
    hub.broadcast('projects:changed', {});
    sendJson(res, 200, { ok: true, moved: result.moved });
  }
  async function patchUploaders(req, res) {
    const body = await readJsonBody(req, 4096);
    // 和上传署名同一套清洗：空白收成一个空格、首尾去掉、最多 16 字
    const from = cleanText(body.from, 16), to = cleanText(body.to, 16);
    if (!from) return sendError(res, 400, '旧署名不能为空');
    if (!to) return sendError(res, 400, '新名字不能为空');
    if (from === to) return sendError(res, 400, '新旧名字相同');
    const count = store.renameUploader(from, to);
    if (!count) return sendError(res, 404, '这个署名下没有视频');
    hub.broadcast('uploaders:changed', { from, to, count });
    sendJson(res, 200, { from, to, count });
  }
  function getVideos(req, res) {
    const snap = locks.snapshot(), ticket = locks.unlocked(req);
    return serveJson(req, res, responseKey('videos', ticket), () => ({
      videos: store.listVideos()
        .filter((video) => !video.projectId || !hasPassword(snap, video.projectId) || ticket.has(video.projectId))
        .map(publicVideo),
    }));
  }
  function getVideo(req, res, id) {
    const video = videoOr404(id, res);
    if (!video || !allowVideo(req, res, video)) return;
    sendJson(res, 200, {
      video: publicVideo(video), comments: store.listComments(id),
      annotations: store.listAnnotations(id), viewers: hub.count(id),
    });
  }
  async function patchVideo(req, res, id) {
    const video = videoOr404(id, res);
    if (!video || !allowVideo(req, res, video)) return;
    const body = await readJsonBody(req, 4096);
    const patch = {};
    if (body.duration != null) { const duration = clampNumber(body.duration, 0, 60 * 60 * 12); if (duration) patch.duration = duration; }
    if (body.fps != null) { const fps = clampNumber(body.fps, 1, 240); if (fps) patch.fps = fps; }
    // auto = 客户端从视频里量出来的，manual = 用户手改过；manual 之后不再被自动识别覆盖
    if (['auto', 'manual', 'default'].includes(body.fpsSource)) patch.fpsSource = body.fpsSource;
    // 改名只改显示名称 video.title；id（UUID）、文件名、链接都不动
    if (body.title != null) {
      const title = cleanText(body.title, 80);
      if (!title) return sendError(res, 400, '名称不能为空');
      patch.title = title;
    }
    if (body.projectId !== undefined) {
      const raw = body.projectId;
      if (raw === null || raw === '' || raw === 'uncategorized') patch.projectId = null;
      else {
        const projectId = cleanText(String(raw), 40);
        if (!store.findProject(projectId)) return sendError(res, 400, '项目不存在');
        // 移进锁着的项目也要目标项目的通行证
        if (!allowProject(req, res, projectId)) return;
        patch.projectId = projectId;
      }
    }
    const prevProject = video.projectId || null, prevTitle = video.title;
    store.updateVideo(id, patch);
    if (patch.projectId !== undefined && patch.projectId !== prevProject) {
      if (patch.projectId) store.touchProject(patch.projectId);
      if (prevProject) {
        store.touchProject(prevProject);
        // 移走的是最终版：摘掉原项目的定稿标记
        if (store.clearProjectFinal(prevProject, id)) hub.broadcast('projects:changed', {});
      }
    }
    const updated = publicVideo(store.findVideo(id));
    if ((patch.title && patch.title !== prevTitle) || patch.projectId !== undefined) {
      hub.broadcast('video:updated', { video: updated, projectId: updated.projectId || null });
    }
    sendJson(res, 200, { video: updated });
  }
  function deleteVideo(req, res, id) {
    const video = videoOr404(id, res);
    if (!video || !allowVideo(req, res, video)) return;
    media?.cancel(id);
    store.deleteVideo(id);
    if (coverIds.delete(id)) coverVer += 1;
    fs.unlink(path.join(uploadsDir, video.file), () => {});
    fs.unlink(coverPath(id), () => {});
    fs.unlink(waveformPath(id), () => {});
    fs.unlink(thumbMetaPath(id), () => {});
    fs.unlink(thumbImagePath(id), () => {});
    hub.broadcast('video:removed', { videoId: id, projectId: video.projectId || null });
    // 删的是最终版时顺手摘掉项目定稿标记，别让卡片挂着死链接
    if (video.projectId && store.clearProjectFinal(video.projectId, id)) hub.broadcast('projects:changed', {});
    sendJson(res, 200, { ok: true });
  }
  async function addVideoComment(req, res, id) {
    const video = videoOr404(id, res);
    if (!video || !allowVideo(req, res, video)) return;
    const body = await readJsonBody(req, 64 * 1024), text = cleanText(body.text, config.maxCommentLength);
    if (!text) return sendError(res, 400, '评论内容为空');
    const author = cleanText(body.author, 16);
    if (!author) return sendError(res, 400, '发弹幕前必须填写你的名字');
    const time = clampNumber(body.time, 0, 60 * 60 * 12);
    if (time === null) return sendError(res, 400, '时间点无效');
    const comment = store.insertComment({ videoId: id, time, text, author, done: false, color: /^#[0-9a-f]{6}$/i.test(body.color || '') ? body.color : '#8ab4ff' });
    hub.broadcast('comment:new', { comment, projectId: video.projectId || null });
    sendJson(res, 201, { comment });
  }
  async function patchComment(req, res, id) {
    const current = store.findComment(id);
    if (!current) return sendError(res, 404, '评论不存在');
    const owner = store.findVideo(current.videoId);
    if (!allowVideo(req, res, owner)) return;
    const body = await readJsonBody(req, 64 * 1024), patch = {};
    if (body.done !== undefined) {
      if (typeof body.done !== 'boolean') return sendError(res, 400, 'done 字段无效');
      patch.done = body.done;
    }
    if (body.text !== undefined) { // 没有登录体系：只按署名核对，只能改自己署名的弹幕
      const author = cleanText(body.author, 16), text = cleanMultiline(body.text, config.maxCommentLength);
      if (!author || author !== current.author) return sendError(res, 403, '只能修改自己的弹幕');
      if (!text) return sendError(res, 400, '弹幕内容为空');
      if (text !== current.text) { patch.text = text; patch.editedAt = Date.now(); }
    }
    if (!Object.keys(patch).length) {
      if (body.text !== undefined) return sendJson(res, 200, { comment: current });
      return sendError(res, 400, '没有要修改的字段');
    }
    const comment = store.updateComment(id, patch);
    hub.broadcast('comment:updated', { comment, projectId: owner?.projectId || null });
    sendJson(res, 200, { comment });
  }
  function deleteComment(req, res, id) {
    const comment = store.findComment(id);
    if (!comment) return sendError(res, 404, '评论不存在');
    const owner = store.findVideo(comment.videoId);
    if (!allowVideo(req, res, owner)) return;
    store.deleteComment(id);
    hub.broadcast('comment:removed', { commentId: id, videoId: comment.videoId, projectId: owner?.projectId || null });
    sendJson(res, 200, { ok: true });
  }
  async function addVideoAnnotation(req, res, id) {
    const video = videoOr404(id, res);
    if (!video || !allowVideo(req, res, video)) return;
    const body = await readJsonBody(req, 2 * 1024 * 1024), strokes = cleanStrokes(body.strokes);
    if (!strokes) return sendError(res, 400, '没有可保存的笔迹');
    const range = validateAnnotationRange(body.start, body.end, video);
    if (range.error) return sendError(res, 400, range.legacy || range.error);
    const author = cleanText(body.author, 16);
    if (!author) return sendError(res, 400, '画标注前必须填写你的名字');
    const annotation = store.insertAnnotation({ videoId: id, start: range.start, end: range.end, strokes, author, done: false, createdAt: Date.now() });
    hub.broadcast('annotation:new', { annotation, projectId: video.projectId || null });
    sendJson(res, 201, { annotation });
  }
  async function patchAnnotation(req, res, id) {
    const current = store.findAnnotation(id);
    if (!current) return sendError(res, 404, '标注不存在');
    const owner = store.findVideo(current.videoId);
    if (!allowVideo(req, res, owner)) return;
    const body = await readJsonBody(req, 4096), patch = {};
    if (body.done !== undefined) {
      if (typeof body.done !== 'boolean') return sendError(res, 400, 'done 字段无效');
      patch.done = body.done;
    }
    // 在时间轴上拖入点/出点改持续时间。和删除、标记已改一样不校验作者（没有登录体系）
    if (body.start !== undefined || body.end !== undefined) {
      const startRaw = body.start === undefined ? current.start : body.start, endRaw = body.end === undefined ? current.end : body.end;
      const range = validateAnnotationRange(startRaw, endRaw, owner);
      if (range.error) return sendError(res, 400, range.error);
      patch.start = range.start; patch.end = range.end;
    }
    if (!Object.keys(patch).length) return sendError(res, 400, '没有要修改的字段');
    const annotation = store.updateAnnotation(id, patch);
    hub.broadcast('annotation:updated', { annotation, projectId: owner?.projectId || null });
    sendJson(res, 200, { annotation });
  }
  function deleteAnnotation(req, res, id) {
    const annotation = store.findAnnotation(id);
    if (!annotation) return sendError(res, 404, '标注不存在');
    const owner = store.findVideo(annotation.videoId);
    if (!allowVideo(req, res, owner)) return;
    store.deleteAnnotation(id);
    hub.broadcast('annotation:removed', { annotationId: id, videoId: annotation.videoId, projectId: owner?.projectId || null });
    sendJson(res, 200, { ok: true });
  }
  function eventsRoute(req, res, _id, url) {
    const videoId = url.searchParams.get('video') || '', viewer = String(url.searchParams.get('author') || '').trim().slice(0, 16);
    const video = videoId ? store.findVideo(videoId) : null;
    if (videoId && !allowVideo(req, res, video)) return;
    hub.handle(req, res, videoId, canSeeFactory(req), viewer, video?.projectId || null);
  }
  function resolveRoute(parts) { // 路径匹配但方法不对返 405，路径不存在返 404
    const len = parts.length, section = parts[2];
    if (len === 3) {
      if (section === 'health') return { handlers: { GET: (req, res) => sendJson(res, 200, { ok: true, groupName: config.groupName, ...store.stats(), media: media ? media.status() : { enabled: false, hwaccel: 'none' } }) } };
      if (section === 'config') return { handlers: { GET: (req, res) => sendJson(res, 200, { groupName: config.groupName, title: config.siteTitle, serverMedia: media ? { enabled: media.status().enabled, hwaccel: media.status().hwaccel } : { enabled: false, hwaccel: 'none' } }) } };
      if (section === 'projects') return { handlers: { GET: getProjects, POST: createProject } };
      if (section === 'uploaders') return { handlers: { PATCH: patchUploaders } };
      if (section === 'videos') return { handlers: { GET: getVideos, POST: createVideo } };
      if (section === 'events') return { handlers: { GET: eventsRoute } };
      return null;
    }
    if (len === 4) {
      const id = parts[3];
      if (!ID_RE.test(id)) return null;
      if (section === 'projects') return { id, handlers: { PATCH: patchProject, DELETE: deleteProject } };
      if (section === 'videos') return { id, handlers: { GET: getVideo, PATCH: patchVideo, DELETE: deleteVideo } };
      if (section === 'comments') return { id, handlers: { PATCH: patchComment, DELETE: deleteComment } };
      if (section === 'annotations') return { id, handlers: { PATCH: patchAnnotation, DELETE: deleteAnnotation } };
      return null;
    }
    if (len === 5) {
      const id = parts[3];
      if (!ID_RE.test(id)) return null;
      const action = parts[4];
      if (section === 'projects') {
        if (action === 'unlock') return { id, handlers: { POST: unlockProject } };
        if (action === 'password') return { id, handlers: { POST: changePassword } };
        return null;
      }
      if (section === 'videos') {
        const table = {
          file: { GET: gateFile, HEAD: gateFile },
          cover: { GET: readCover, HEAD: readCover, PUT: writeCover },
          waveform: { GET: readWaveform, HEAD: readWaveform, PUT: writeWaveform },
          thumbs: { GET: readThumbMeta, HEAD: readThumbMeta, PUT: writeThumbs },
          'thumbs.jpg': { GET: readThumbImage, HEAD: readThumbImage },
          comments: { POST: addVideoComment },
          annotations: { POST: addVideoAnnotation },
        };
        return Object.hasOwn(table, action) ? { id, handlers: table[action] } : null;
      }
      if (section === 'comments' && action === 'replies') return { id, handlers: { POST: commentReplies.add } };
      if (section === 'annotations' && action === 'replies') return { id, handlers: { POST: annotationReplies.add } };
      return null;
    }
    if (len === 6) {
      const id = parts[3], replyId = parts[5];
      if (!ID_RE.test(id) || !ID_RE.test(replyId) || parts[4] !== 'replies') return null;
      if (section === 'comments') return { id, replyId, handlers: { DELETE: commentReplies.remove } };
      if (section === 'annotations') return { id, replyId, handlers: { DELETE: annotationReplies.remove } };
      return null;
    }
    return null;
  }
  function noteCoverReady(id) { if (id && !coverIds.has(id)) { coverIds.add(id); coverVer += 1; } }
  media?.setVideoUpdatedNotifier((id) => { const v = store.findVideo(id); if (v) hub.broadcast('video:updated', { video: publicVideo(v), projectId: v.projectId || null }); });
  async function route(req, res, url) {
    const parts = url.pathname.split('/');
    if (parts[1] !== 'api') return sendError(res, 404, '接口不存在');
    const match = resolveRoute(parts);
    if (!match) return sendError(res, 404, '接口不存在');
    const handler = Object.hasOwn(match.handlers, req.method) ? match.handlers[req.method] : null;
    if (!handler) return sendError(res, 405, '方法不允许');
    try { await handler(req, res, match.id, url, match.replyId); }
    catch (err) { if (res.writableEnded || res.destroyed) return; sendError(res, err.status || 500, err.message || '服务端错误'); }
  }
  route.noteCoverReady = noteCoverReady;
  return route;
}
