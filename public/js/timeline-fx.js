import { timecode } from './format.js';
import { createKvStore } from './idb.js';

/** 时间轴特效：弹幕争议密度热力山脉 + 悬停缩略图与附近意见速览 */
const HEAT_BINS = 120;
const THUMB_MAX_EDGE = 240;
const THUMB_QUALITY = 0.72;
const THUMB_MAX_SLOTS = 48;
// 服务端雪碧图：单格最长边 160px，8 列网格，整支片约 120~350KB
const SPRITE_MAX_EDGE = 160;
const SPRITE_COLS = 8;
const SPRITE_QUALITY = 0.68;
const SPRITE_MAX_BYTES = 1800 * 1024;
const thumbStore = createKvStore('danmu-yuepian-thumbs', 'frames');

/* ── 1. 弹幕热力山脉 ───────────────────────────────────────────────── */

function computeHeatCurve(comments, annotations, total) {
  const bins = new Float32Array(HEAT_BINS);
  if (!(total > 0)) return { bins, max: 0 };
  const sigma = 2.1, radius = Math.ceil(sigma * 3), inv2s2 = 1 / (2 * sigma * sigma);
  let hasAny = false;
  const splat = (time, weight) => {
    const center = (Math.min(total, Math.max(0, time)) / total) * (HEAT_BINS - 1);
    const lo = Math.max(0, Math.floor(center - radius)), hi = Math.min(HEAT_BINS - 1, Math.ceil(center + radius));
    for (let i = lo; i <= hi; i += 1) { const d = i - center; bins[i] += weight * Math.exp(-(d * d) * inv2s2); }
    hasAny = true;
  };
  for (const c of comments) {
    if (!Number.isFinite(c.time) || c.time < 0.001) continue;
    splat(c.time, 1 + Math.min(Array.isArray(c.replies) ? c.replies.length : 0, 5) * 0.35);
  }
  for (const a of annotations) {
    if (!Number.isFinite(a.start)) continue;
    const end = Number.isFinite(a.end) && a.end > a.start ? a.end : a.start;
    const weight = 1.35 + Math.min(Array.isArray(a.replies) ? a.replies.length : 0, 5) * 0.35;
    const span = end - a.start, steps = Math.max(1, Math.min(6, Math.ceil((span / total) * HEAT_BINS * 0.6)));
    for (let k = 0; k < steps; k += 1) splat(steps === 1 ? (a.start + end) / 2 : a.start + (span * k) / (steps - 1), weight / steps);
  }
  if (!hasAny) return { bins, max: 0 };
  let max = 0;
  for (let i = 0; i < HEAT_BINS; i += 1) if (bins[i] > max) max = bins[i];
  return { bins, max };
}

export function createTimelineHeatmap(canvas) {
  if (!canvas) return { update() {}, clear() {} };
  const ctx = canvas.getContext('2d');
  let lastData = null, colors = null;

  function readColors() {
    const styles = getComputedStyle(canvas);
    const token = (name, fallback) => styles.getPropertyValue(name).trim() || fallback;
    colors = {
      fill: [token('--heat-fill-0', 'rgba(240, 215, 154, 0.56)'), token('--heat-fill-1', 'rgba(34, 193, 195, 0.36)'),
        token('--heat-fill-2', 'rgba(34, 193, 195, 0.03)')],
      stroke: [token('--heat-stroke-0', 'rgba(255, 232, 168, 0.95)'), token('--heat-stroke-1', 'rgba(127, 240, 234, 0.85)'),
        token('--heat-stroke-2', 'rgba(34, 193, 195, 0.25)')],
    };
  }

  function draw() {
    if (!lastData) { canvas.hidden = true; return; }
    const { comments, annotations, total } = lastData;
    const { bins, max } = computeHeatCurve(comments, annotations, total);
    if (!(max > 0)) { canvas.hidden = true; ctx.clearRect(0, 0, canvas.width, canvas.height); return; }
    canvas.hidden = false;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 6) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2), w = rect.width, h = rect.height;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const normMax = Math.max(max, 1.15), baseY = h - 1, peakH = h - 4;
    const pts = [];
    for (let i = 0; i < HEAT_BINS; i += 1) {
      pts.push([(i / (HEAT_BINS - 1)) * w, baseY - Math.pow(Math.min(1, bins[i] / normMax), 0.78) * peakH]);
    }
    const traceCurve = () => {
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length - 1; i += 1) {
        ctx.quadraticCurveTo(pts[i][0], pts[i][1], (pts[i][0] + pts[i + 1][0]) / 2, (pts[i][1] + pts[i + 1][1]) / 2);
      }
      ctx.lineTo(pts[pts.length - 1][0], pts[pts.length - 1][1]);
    };

    if (!colors) readColors();
    const fillGrad = ctx.createLinearGradient(0, 0, 0, baseY);
    fillGrad.addColorStop(0, colors.fill[0]); fillGrad.addColorStop(0.45, colors.fill[1]); fillGrad.addColorStop(1, colors.fill[2]);
    traceCurve(); ctx.lineTo(w, baseY); ctx.lineTo(0, baseY); ctx.closePath();
    ctx.fillStyle = fillGrad; ctx.fill();

    const strokeGrad = ctx.createLinearGradient(0, 0, 0, baseY);
    strokeGrad.addColorStop(0, colors.stroke[0]); strokeGrad.addColorStop(0.55, colors.stroke[1]); strokeGrad.addColorStop(1, colors.stroke[2]);
    traceCurve();
    ctx.lineWidth = 1.4; ctx.lineJoin = 'round'; ctx.strokeStyle = strokeGrad; ctx.stroke();
  }

  if (typeof ResizeObserver === 'function') {
    let raf = 0;
    new ResizeObserver(() => {
      if (raf) return;
      raf = requestAnimationFrame(() => { raf = 0; colors = null; draw(); });
    }).observe(canvas);
  }
  return {
    update(comments, annotations, total) { lastData = { comments, annotations, total }; draw(); },
    redraw() { colors = null; draw(); },
    clear() { lastData = null; canvas.hidden = true; ctx.clearRect(0, 0, canvas.width, canvas.height); },
  };
}

/* ── 2. 悬停缩略图预览 + 附近弹幕速览 ─────────────────────────────── */

function waitEvent(video, ev, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); video.removeEventListener(ev, onOk); video.removeEventListener('error', onErr); };
    const onOk = () => { cleanup(); resolve(); };
    const onErr = () => { cleanup(); reject(new Error(`${ev} error`)); };
    const timer = setTimeout(() => { cleanup(); reject(new Error(`${ev} timeout`)); }, timeout);
    video.addEventListener(ev, onOk); video.addEventListener('error', onErr);
  });
}

const canvasToBlob = (canvas, quality = THUMB_QUALITY) => new Promise((resolve) => {
  canvas.toBlob((blob) => resolve(blob || null), 'image/jpeg', quality);
});

function preloadImage(url) {
  return new Promise((resolve, reject) => {
    const pic = Object.assign(new Image(), { decoding: 'async', onload: () => resolve(url), onerror: () => reject(new Error('sprite image load failed')) });
    pic.src = url;
  });
}

const pauseMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const thumbsMetaEndpoint = (videoId) => `/api/videos/${encodeURIComponent(videoId)}/thumbs`;
const thumbsImageEndpoint = (videoId) => `/api/videos/${encodeURIComponent(videoId)}/thumbs.jpg`;

function createHiddenVideo(preload = 'metadata') {
  const v = Object.assign(document.createElement('video'), { muted: true, playsInline: true, preload });
  v.setAttribute('aria-hidden', 'true');
  v.style.cssText = 'position:fixed;left:-8px;top:-8px;width:2px;height:2px;opacity:0;pointer-events:none;';
  document.body.appendChild(v);
  return v;
}

function disposeHiddenVideo(v) { v.pause(); v.removeAttribute('src'); v.load(); v.remove(); }

/** 从本地 File（上传者零流量）或视频直链抽帧拼成 JPEG 雪碧图，供全员共享服务端缓存 */
async function buildSpriteSheet(srcUrl, { isCancelled = () => false, yieldMs = 0 } = {}) {
  const v = createHiddenVideo('auto');
  try {
    v.src = srcUrl; v.load();
    if (v.readyState < 1) await waitEvent(v, 'loadedmetadata', 10000);
    if (isCancelled()) return null;
    const total = Number(v.duration), vw = v.videoWidth, vh = v.videoHeight;
    if (!(total > 0) || !vw || !vh) return null;

    const count = Math.max(8, Math.min(THUMB_MAX_SLOTS, Math.round(total * 1.2)));
    const cols = Math.min(SPRITE_COLS, count), rows = Math.ceil(count / cols);
    const scale = Math.min(1, SPRITE_MAX_EDGE / Math.max(vw, vh));
    // 偶像素宽高，JPEG 采样更干净
    const cellW = Math.max(32, Math.round((vw * scale) / 2) * 2);
    const cellH = Math.max(32, Math.round((vh * scale) / 2) * 2);
    const canvas = Object.assign(document.createElement('canvas'), { width: cols * cellW, height: rows * cellH });
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#05080a'; ctx.fillRect(0, 0, canvas.width, canvas.height);

    let drawn = 0;
    for (let i = 0; i < count; i += 1) {
      if (isCancelled()) return null;
      const t = Math.min(Math.max(0, total - 0.05), ((i + 0.5) / count) * total);
      try {
        if (Math.abs(v.currentTime - t) > 0.02 || v.readyState < 2) {
          const sought = waitEvent(v, 'seeked', 4000); v.currentTime = t; await sought;
        }
        if (isCancelled()) return null;
        ctx.drawImage(v, (i % cols) * cellW, Math.floor(i / cols) * cellH, cellW, cellH);
        drawn += 1;
      } catch { /* 单帧解码偶发超时跳过，不中断整张雪碧图 */ }
      if (yieldMs > 0 && i < count - 1) await pauseMs(yieldMs);
    }
    if (drawn < Math.max(2, Math.floor(count * 0.5))) return null;
    let blob = await canvasToBlob(canvas, SPRITE_QUALITY);
    if (blob && blob.size > SPRITE_MAX_BYTES) blob = await canvasToBlob(canvas, 0.52);
    if (!blob || blob.size > SPRITE_MAX_BYTES || isCancelled()) return null;
    return { blob, meta: { count, cols, rows, cellW, cellH, duration: total } };
  } finally {
    disposeHiddenVideo(v);
  }
}

async function uploadSpriteSheet(videoId, blob, meta) {
  const res = await fetch(thumbsMetaEndpoint(videoId), {
    method: 'PUT', body: blob, headers: { 'Content-Type': 'image/jpeg', 'X-Thumb-Meta': encodeURIComponent(JSON.stringify(meta)) },
  });
  return res.ok;
}

export function createTimelinePreview({ timeline, popover, getContext }) {
  if (!timeline || !popover) return { load() {}, seedFromFile() {}, onServerReady() {}, reset() {}, hide() {} };

  const el = (tag, cls) => Object.assign(document.createElement(tag), { className: cls });
  const media = el('div', 'tl-preview-media');
  const spriteEl = el('div', 'tl-preview-sprite');
  spriteEl.hidden = true;
  const img = Object.assign(el('img', ''), { alt: '', decoding: 'async' });
  const tcBadge = el('span', 'tl-preview-tc mono');
  media.append(spriteEl, img, tcBadge);
  const note = el('div', 'tl-preview-note');
  note.hidden = true;
  popover.replaceChildren(media, note);

  /** 兜底单帧缩略图：cacheKey -> objectUrl */
  const memUrls = new Map();
  /** 服务端雪碧图：videoId -> { count, cols, rows, cellW, cellH, duration, imageUrl, isBlobUrl } */
  const spriteCache = new Map();
  /** 正在生成的雪碧图任务：videoId -> Promise */
  const spriteJobs = new Map();
  let currentVideoId = '', loadEpoch = 0, spriteTimer = 0, pendingPollTimer = 0;
  let spriteAbort = null, bgCancelled = false, hiddenVideo = null, hiddenSrc = '';
  let busy = false, desiredSlot = null, activeSlot = -1, lastShownUrl = '', lastSpriteBg = '';

  function ensureHiddenVideo(url) {
    if (!hiddenVideo) hiddenVideo = createHiddenVideo('metadata');
    if (hiddenSrc !== url) { hiddenSrc = url; hiddenVideo.src = url; hiddenVideo.load(); }
    return hiddenVideo;
  }

  function releaseHiddenVideo() {
    if (!hiddenVideo) return;
    hiddenSrc = '';
    hiddenVideo.pause(); hiddenVideo.removeAttribute('src'); hiddenVideo.load();
  }

  function cancelSpriteWork() {
    clearTimeout(spriteTimer); spriteTimer = 0; clearTimeout(pendingPollTimer); pendingPollTimer = 0;
    bgCancelled = true;
    if (spriteAbort) { spriteAbort.abort(); spriteAbort = null; }
  }

  function clearMemoryCache() {
    for (const url of memUrls.values()) URL.revokeObjectURL(url);
    memUrls.clear(); lastShownUrl = ''; lastSpriteBg = ''; img.removeAttribute('src'); img.hidden = false;
    spriteEl.hidden = true; spriteEl.style.backgroundImage = ''; media.classList.remove('loaded');
  }

  function slotInfo(time, total, countOverride = 0) {
    const count = countOverride || Math.max(8, Math.min(THUMB_MAX_SLOTS, Math.round(total * 1.2)));
    const idx = Math.min(count - 1, Math.max(0, Math.floor((time / total) * count)));
    return { idx, count, slotTime: Math.min(Math.max(0, total - 0.05), ((idx + 0.5) / count) * total) };
  }
  const cacheKey = (videoId, count, idx) => `${videoId}:${count}:${idx}`;

  function showSpriteCell(sprite, idx) {
    const col = idx % sprite.cols, row = Math.floor(idx / sprite.cols);
    if (lastSpriteBg !== sprite.imageUrl) {
      lastSpriteBg = sprite.imageUrl;
      spriteEl.style.backgroundImage = `url("${sprite.imageUrl}")`;
      spriteEl.style.backgroundSize = `${sprite.cols * 100}% ${sprite.rows * 100}%`;
    }
    const xPct = sprite.cols > 1 ? (col / (sprite.cols - 1)) * 100 : 0, yPct = sprite.rows > 1 ? (row / (sprite.rows - 1)) * 100 : 0;
    spriteEl.style.backgroundPosition = `${xPct}% ${yPct}%`;
    spriteEl.hidden = false; img.hidden = true; media.classList.add('loaded');
  }

  function showImage(url) {
    spriteEl.hidden = true; img.hidden = false;
    if (lastShownUrl === url) return;
    lastShownUrl = url; img.src = url; media.classList.add('loaded');
  }

  function storeSprite(videoId, meta, imageUrl, isBlobUrl = false) {
    const prev = spriteCache.get(videoId);
    if (prev && prev.isBlobUrl && prev.imageUrl !== imageUrl) URL.revokeObjectURL(prev.imageUrl);
    const entry = { ...meta, imageUrl, isBlobUrl };
    spriteCache.set(videoId, entry);
    return entry;
  }

  async function tryLoadServerSprite(videoId, epoch, signal) {
    try {
      const res = await fetch(thumbsMetaEndpoint(videoId), { signal });
      if (epoch !== loadEpoch) return 'aborted';
      if (res.ok && res.status === 200) {
        const meta = await res.json();
        if (meta && meta.count > 0 && meta.cols > 0 && meta.rows > 0) {
          const imgUrl = thumbsImageEndpoint(videoId); await preloadImage(imgUrl);
          if (epoch !== loadEpoch) return 'aborted';
          storeSprite(videoId, meta, imgUrl, false);
          return 'loaded';
        }
      }
      if (res.status === 204 && res.headers.get('x-media-pending') === '1') return 'pending';
      if (res.status === 204 || res.status === 404) return 'missing';
      return 'error';
    } catch (err) {
      if (err?.name === 'AbortError' || epoch !== loadEpoch) return 'aborted';
      return 'error';
    }
  }

  function scheduleClientSpriteBuild(videoId, epoch) {
    bgCancelled = false;
    spriteTimer = setTimeout(() => {
      spriteTimer = 0;
      if (epoch !== loadEpoch || bgCancelled || spriteCache.has(videoId) || spriteJobs.has(videoId)) return;
      const job = (async () => {
        try {
          const built = await buildSpriteSheet(
            `/api/videos/${encodeURIComponent(videoId)}/file?purpose=thumbs-sprite`,
            { isCancelled: () => epoch !== loadEpoch || bgCancelled, yieldMs: 40 },
          );
          if (!built || epoch !== loadEpoch || bgCancelled) return;
          storeSprite(videoId, built.meta, URL.createObjectURL(built.blob), true);
          uploadSpriteSheet(videoId, built.blob, built.meta).catch(() => {});
        } catch { /* 旧片后台补传失败静默降级为实时抽帧 */ }
        finally { spriteJobs.delete(videoId); }
      })();
      spriteJobs.set(videoId, job);
    }, 1500);
  }

  function schedulePendingSpritePoll(videoId, epoch, attempt = 0) {
    clearTimeout(pendingPollTimer); pendingPollTimer = setTimeout(async () => {
      pendingPollTimer = 0;
      if (epoch !== loadEpoch || currentVideoId !== videoId || spriteCache.has(videoId)) return;
      const ctrl = new AbortController();
      spriteAbort = ctrl;
      const outcome = await tryLoadServerSprite(videoId, epoch, ctrl.signal);
      if (spriteAbort === ctrl) spriteAbort = null;
      if (epoch !== loadEpoch || outcome === 'loaded' || outcome === 'aborted') return;
      if (outcome === 'pending' && attempt < 8) schedulePendingSpritePoll(videoId, epoch, attempt + 1);
      else if (outcome === 'missing') scheduleClientSpriteBuild(videoId, epoch);
    }, 4000);
  }

  /** 打开视频时优先加载服务端雪碧图；服务端暂无且未在后台生成时才低优先级前端抽帧 */
  async function load(video) {
    cancelSpriteWork();
    const epoch = ++loadEpoch;
    if (!video?.id) { currentVideoId = ''; clearMemoryCache(); releaseHiddenVideo(); return; }
    if (video.id !== currentVideoId) { clearMemoryCache(); releaseHiddenVideo(); currentVideoId = video.id; }
    if (spriteCache.has(video.id)) return;
    if (spriteJobs.has(video.id)) { await spriteJobs.get(video.id); return; }
    const ctrl = new AbortController();
    spriteAbort = ctrl;
    const outcome = await tryLoadServerSprite(video.id, epoch, ctrl.signal);
    if (spriteAbort === ctrl) spriteAbort = null;
    if (epoch !== loadEpoch || outcome === 'loaded' || outcome === 'aborted' || outcome === 'error') return;
    if (outcome === 'pending') { schedulePendingSpritePoll(video.id, epoch, 0); return; }
    scheduleClientSpriteBuild(video.id, epoch);
  }

  async function onServerReady(video) {
    if (!video?.id || currentVideoId !== video.id || spriteCache.has(video.id)) return;
    clearTimeout(pendingPollTimer); pendingPollTimer = 0;
    const ctrl = new AbortController();
    spriteAbort = ctrl;
    await tryLoadServerSprite(video.id, loadEpoch, ctrl.signal);
    if (spriteAbort === ctrl) spriteAbort = null;
  }

  /** 上传完成后用本地 File 零流量极速生成雪碧图并传服务端 */
  function seedFromFile(videoId, file) {
    if (!videoId || !file || spriteCache.has(videoId) || spriteJobs.has(videoId)) return Promise.resolve();
    const job = (async () => {
      const localUrl = URL.createObjectURL(file);
      try {
        const built = await buildSpriteSheet(localUrl, { yieldMs: 0 });
        if (!built) return;
        storeSprite(videoId, built.meta, URL.createObjectURL(built.blob), true);
        await uploadSpriteSheet(videoId, built.blob, built.meta).catch(() => {});
      } catch { /* 生成失败不影响正常看片，后续悬停会自动兜底 */ }
      finally { URL.revokeObjectURL(localUrl); spriteJobs.delete(videoId); }
    })();
    spriteJobs.set(videoId, job);
    return job;
  }

  async function processQueue() {
    if (busy) return;
    busy = true;
    try {
      while (desiredSlot) {
        const job = desiredSlot;
        desiredSlot = null;
        if (job.videoId !== currentVideoId) continue;
        const sprite = spriteCache.get(job.videoId);
        if (sprite) { if (activeSlot === job.idx) showSpriteCell(sprite, Math.min(sprite.count - 1, job.idx)); continue; }
        const key = cacheKey(job.videoId, job.count, job.idx);
        if (memUrls.has(key)) { if (activeSlot === job.idx) showImage(memUrls.get(key)); continue; }
        // 先查 IndexedDB：二次打开同一支片秒出，不拉视频流
        const cachedBlob = await thumbStore.get(key);
        if (job.videoId !== currentVideoId) continue;
        if (cachedBlob) {
          const objUrl = URL.createObjectURL(cachedBlob);
          memUrls.set(key, objUrl);
          if (activeSlot === job.idx) showImage(objUrl);
          continue;
        }
        // 实时从隐藏 <video> 抽一帧缩略图（仅在雪碧图尚未就绪时兜底）
        try {
          const v = ensureHiddenVideo(job.url);
          if (v.readyState < 1) await waitEvent(v, 'loadedmetadata', 5000);
          if (job.videoId !== currentVideoId) continue;
          if (desiredSlot && desiredSlot.idx !== job.idx) continue;
          if (Math.abs(v.currentTime - job.slotTime) > 0.02 || v.readyState < 2) {
            const sought = waitEvent(v, 'seeked', 3500); v.currentTime = job.slotTime; await sought;
          }
          if (job.videoId !== currentVideoId) continue;
          if (!v.videoWidth || !v.videoHeight) continue;
          const scale = Math.min(1, THUMB_MAX_EDGE / Math.max(v.videoWidth, v.videoHeight));
          const canvas = Object.assign(document.createElement('canvas'), {
            width: Math.max(2, Math.round(v.videoWidth * scale)), height: Math.max(2, Math.round(v.videoHeight * scale)),
          });
          canvas.getContext('2d').drawImage(v, 0, 0, canvas.width, canvas.height);
          const blob = await canvasToBlob(canvas);
          if (!blob || job.videoId !== currentVideoId) continue;
          const objUrl = URL.createObjectURL(blob);
          memUrls.set(key, objUrl); thumbStore.set(key, blob);
          if (activeSlot === job.idx) showImage(objUrl);
        } catch { /* 单帧超时或暂未解码，静默跳过 */ }
      }
    } finally { busy = false; }
  }

  function summarizeNearby(comments, annotations, time, total) {
    const windowSec = Math.max(0.75, Math.min(2.2, total * 0.022));
    let commentHits = 0, nearest = null, annHits = 0, firstAnn = null;
    for (const c of comments) {
      if (c.time < 0.001) continue;
      const d = Math.abs(c.time - time);
      if (d > windowSec) continue;
      commentHits += 1;
      if (!nearest || d < Math.abs(nearest.time - time)) nearest = c;
    }
    for (const a of annotations) {
      if (time < a.start - windowSec * 0.5 || time > a.end + windowSec * 0.5) continue;
      annHits += 1;
      if (!firstAnn) firstAnn = a;
    }
    const totalHits = commentHits + annHits;
    if (!totalHits) return '';
    if (commentHits) return `${totalHits > 1 ? `🔥 ${totalHits} 条 · ` : ''}${nearest.author || '匿名'}：${nearest.text}`;
    return `${annHits > 1 ? `✎ ${annHits} 处画笔 · ` : '✎ '}${firstAnn.author || '匿名'} 的画笔标注`;
  }

  function hide() { popover.hidden = true; activeSlot = -1; }

  function showAt(clientX) {
    const ctx = getContext();
    if (!ctx || !ctx.video || !ctx.total || ctx.blocked) { hide(); return; }
    if (ctx.video.id !== currentVideoId) { clearMemoryCache(); releaseHiddenVideo(); currentVideoId = ctx.video.id; }
    const rect = timeline.getBoundingClientRect();
    if (rect.width < 20) return;
    const hoverTime = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) * ctx.total;

    // 尺寸自适应：横屏 192×108，竖屏按比例收窄不拉变形
    const aspect = (ctx.videoWidth || 16) / (ctx.videoHeight || 9);
    let boxW = 192, boxH = Math.round(boxW / aspect);
    if (boxH > 132) { boxH = 132; boxW = Math.max(88, Math.round(boxH * aspect)); }
    media.style.width = `${boxW}px`; media.style.height = `${boxH}px`;

    const frame = Math.round(hoverTime * (ctx.fps || 25));
    tcBadge.textContent = `${timecode(hoverTime)} · F${frame}`;
    const summary = summarizeNearby(ctx.comments, ctx.annotations, hoverTime, ctx.total);
    note.hidden = !summary; if (summary) note.textContent = summary;

    const host = document.fullscreenElement || document.body;
    if (popover.parentNode !== host) host.appendChild(popover);
    popover.hidden = false;
    const popW = popover.offsetWidth || (boxW + 12), popH = popover.offsetHeight || (boxH + 24);
    const left = Math.min(window.innerWidth - popW - 10, Math.max(10, clientX - popW / 2));
    const top = Math.max(10, rect.top - popH - 14);
    popover.style.left = `${Math.round(left)}px`; popover.style.top = `${Math.round(top)}px`;

    // 优先走服务端雪碧图：0ms 瞬出、零 seek 延迟
    const sprite = spriteCache.get(ctx.video.id);
    if (sprite) {
      const slot = slotInfo(hoverTime, ctx.total, sprite.count);
      activeSlot = slot.idx;
      showSpriteCell(sprite, slot.idx);
      return;
    }
    // 雪碧图尚未就绪时走实时单帧兜底
    const slot = slotInfo(hoverTime, ctx.total);
    activeSlot = slot.idx;
    const key = cacheKey(ctx.video.id, slot.count, slot.idx);
    if (memUrls.has(key)) showImage(memUrls.get(key));
    else {
      desiredSlot = {
        videoId: ctx.video.id, url: `/api/videos/${encodeURIComponent(ctx.video.id)}/file?purpose=thumbs-live`,
        idx: slot.idx, count: slot.count, slotTime: slot.slotTime,
      };
      processQueue();
    }
  }

  timeline.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'touch' && event.buttons === 0) return;
    showAt(event.clientX);
  });
  timeline.addEventListener('pointerleave', hide);
  timeline.addEventListener('pointercancel', hide);
  window.addEventListener('blur', hide);
  document.addEventListener('fullscreenchange', hide);

  return {
    load, seedFromFile, onServerReady, hide,
    reset() {
      hide(); cancelSpriteWork(); desiredSlot = null; currentVideoId = '';
      clearMemoryCache(); releaseHiddenVideo();
    },
  };
}
