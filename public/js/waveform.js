// 音频波形轨：服务端缓存优先；上传用本地 File 解码后 PUT；旧片查 IndexedDB 并补传，
// 仍无则后台拉流（?purpose=waveform + cache:'no-store'）用 OfflineAudioContext 解码回写。
import { createKvStore } from './idb.js';
const WAVE_BARS = 220;
const MAX_DECODE_BYTES = 160 * 1024 * 1024;
const waveStore = createKvStore('danmu-yuepian-waveforms', 'peaks');

/** 兼容现代 Promise 与旧版 Safari 回调式 decodeAudioData */
function decodeWithContext(ctx, arrayBuffer) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ok = (val) => { if (!settled) { settled = true; resolve(val); } };
    const fail = (err) => { if (!settled) { settled = true; reject(err); } };
    try {
      const ret = ctx.decodeAudioData(arrayBuffer, ok, fail);
      if (ret?.then) ret.then(ok, fail);
    } catch (err) { fail(err); }
  });
}

/** 优先 OfflineAudioContext 离线解码，不占声卡通道、不受自动播放挂起与并发上下文数限制 */
async function decodeAudioBuffer(arrayBuffer) {
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (OfflineCtx) return decodeWithContext(new OfflineCtx(1, 1, 44100), arrayBuffer);
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) throw new Error('Web Audio unavailable');
  const ctx = new AudioCtx();
  try { return await decodeWithContext(ctx, arrayBuffer); } finally { ctx.close?.().catch(() => {}); }
}

/** 把 AudioBuffer 压缩成 0~255 单字节峰值数组（存储仅 ~220 字节） */
function extractPeaks(audioBuffer, barCount = WAVE_BARS) {
  const channels = Math.min(2, audioBuffer.numberOfChannels || 0);
  if (!channels || !audioBuffer.length) return null;
  const total = audioBuffer.length;
  const blockSize = Math.max(1, Math.floor(total / barCount));
  const step = Math.max(1, Math.floor(blockSize / 512));
  const raw = new Float32Array(barCount);
  const chanData = Array.from({ length: channels }, (_, c) => audioBuffer.getChannelData(c));
  let maxVal = 0;
  for (let i = 0; i < barCount; i += 1) {
    const start = i * blockSize;
    const end = i === barCount - 1 ? total : Math.min(total, start + blockSize);
    let peak = 0, sumSq = 0, count = 0;
    for (let s = start; s < end; s += step) {
      let sample = 0;
      for (let c = 0; c < channels; c += 1) sample += Math.abs(chanData[c][s] || 0);
      sample /= channels;
      if (sample > peak) peak = sample;
      sumSq += sample * sample;
      count += 1;
    }
    raw[i] = peak * 0.62 + (count ? Math.sqrt(sumSq / count) : 0) * 0.38;
    if (raw[i] > maxVal) maxVal = raw[i];
  }
  if (!(maxVal > 0.0005)) return null;
  const out = new Uint8Array(barCount);
  for (let i = 0; i < barCount; i += 1) out[i] = Math.round(Math.pow(Math.min(1, raw[i] / maxVal), 0.78) * 255);
  return out;
}

const waveformEndpoint = (videoId) => `/api/videos/${encodeURIComponent(videoId)}/waveform`;

async function fetchServerWaveform(videoId, signal) {
  try {
    const res = await fetch(waveformEndpoint(videoId), { signal });
    if (res.status === 204) return res.headers.get('x-media-pending') === '1' ? { status: 'pending', peaks: null } : null;
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.status === 'no-audio') return { status: 'no-audio', peaks: null };
    if (Array.isArray(data?.peaks) && data.peaks.length >= 16) return { status: 'ok', peaks: Uint8Array.from(data.peaks) };
    return null;
  } catch (err) { if (err?.name === 'AbortError') throw err; return null; }
}

export function createTimelineWaveform(canvas, { onStatus } = {}) {
  if (!canvas) return {
    load() {}, seedFromFile() {}, onServerReady() {}, retry() {}, setProgress() {},
    setEnabled() {}, clear() {}, get status() { return 'idle'; },
  };
  const ctx = canvas.getContext('2d');
  // 离屏双缓存：未播态 / 已播态各一张，播放时只裁两张图，不重读布局、不重建纹理
  const restCanvas = document.createElement('canvas');
  const playedCanvas = document.createElement('canvas');
  const restCtx = restCanvas.getContext('2d');
  const playedCtx = playedCanvas.getContext('2d');
  const memCache = new Map(), uploadedIds = new Set(), seedJobs = new Map();
  let enabled = true, currentVideo = null, peaks = null, progress = 0;
  let lastProgressPx = -1, cachedW = 0, cachedH = 0, cachedDpr = 1;
  let layoutRetryRaf = 0, layoutRetryCount = 0, abortCtrl = null;
  let delayTimer = 0, pendingPollTimer = 0, runEpoch = 0;
  /** idle | loading | ready | too-large | no-audio | error */
  let status = 'idle';
  const cacheKey = (video) => `${video.id}:${video.size || 0}`;
  const hasWebAudio = () => Boolean(window.OfflineAudioContext || window.webkitOfflineAudioContext || window.AudioContext || window.webkitAudioContext);

  function setStatus(next) { if (status === next) return; status = next; onStatus?.(next); }
  function uploadServerWaveform(videoId, extracted) {
    if (!videoId || uploadedIds.has(videoId)) return;
    uploadedIds.add(videoId);
    const body = extracted?.length ? { status: 'ok', peaks: Array.from(extracted) } : { status: 'no-audio', peaks: [] };
    fetch(waveformEndpoint(videoId), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .catch(() => { uploadedIds.delete(videoId); });
  }
  function cancelPending() {
    clearTimeout(delayTimer); delayTimer = 0; clearTimeout(pendingPollTimer); pendingPollTimer = 0;
    if (layoutRetryRaf) { cancelAnimationFrame(layoutRetryRaf); layoutRetryRaf = 0; }
    layoutRetryCount = 0; if (abortCtrl) { abortCtrl.abort(); abortCtrl = null; }
  }
  function scheduleLayoutDraw() {
    if (layoutRetryRaf || layoutRetryCount >= 12) return;
    layoutRetryCount += 1; layoutRetryRaf = requestAnimationFrame(() => { layoutRetryRaf = 0; rebuild(); });
  }

  /** 仅 peaks 变化 / 尺寸变化 / 切皮肤时重建离屏双缓存（唯一读布局与样式的地方） */
  function rebuild() {
    if (!enabled || !peaks || !peaks.length) { canvas.hidden = true; return; }
    canvas.hidden = false;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 24 || rect.height < 6) { scheduleLayoutDraw(); return; }
    layoutRetryCount = 0;
    const w = rect.width, h = rect.height, dpr = Math.min(window.devicePixelRatio || 1, 2);
    cachedW = w; cachedH = h; cachedDpr = dpr;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    for (const off of [restCanvas, playedCanvas]) {
      off.width = Math.round(w * dpr); off.height = Math.round(h * dpr);
    }
    restCtx.setTransform(dpr, 0, 0, dpr, 0, 0); playedCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const styles = getComputedStyle(canvas);
    playedCtx.fillStyle = styles.getPropertyValue('--wave-played').trim() || 'rgba(127, 240, 234, 0.56)';
    restCtx.fillStyle = styles.getPropertyValue('--wave-rest').trim() || 'rgba(127, 240, 234, 0.2)';
    const stepPx = 3, barW = 1.6, midY = h / 2, maxAmp = h * 0.46;
    const drawCount = Math.max(12, Math.floor(w / stepPx));
    for (let i = 0; i < drawCount; i += 1) {
      const ratio = drawCount === 1 ? 0 : i / (drawCount - 1);
      const srcIdx = Math.min(peaks.length - 1, Math.floor(ratio * peaks.length));
      const amp = Math.max(1.2, (peaks[srcIdx] / 255) * maxAmp);
      const x = i * stepPx + (stepPx - barW) / 2, y = midY - amp;
      playedCtx.fillRect(x, y, barW, amp * 2);
      restCtx.fillRect(x, y, barW, amp * 2);
    }
    lastProgressPx = -1;
    paintProgress();
  }

  /** 播放热路径：只按当前进度裁两张离屏缓存，零布局读取、零样式读取、零 canvas 重建 */
  function paintProgress() {
    if (!enabled || !peaks || !peaks.length) return;
    if (!cachedW || !cachedH) { scheduleLayoutDraw(); return; }
    const splitPx = Math.round(progress * cachedW);
    if (splitPx === lastProgressPx) return;
    lastProgressPx = splitPx;
    const dpr = cachedDpr, w = cachedW, h = cachedH;
    ctx.clearRect(0, 0, w, h);
    if (splitPx > 0) ctx.drawImage(playedCanvas, 0, 0, splitPx * dpr, h * dpr, 0, 0, splitPx, h);
    if (splitPx < w) ctx.drawImage(restCanvas, splitPx * dpr, 0, (w - splitPx) * dpr, h * dpr, splitPx, 0, w - splitPx, h);
  }
  function applyResult(extracted) {
    if (extracted?.length) { peaks = extracted; setStatus('ready'); rebuild(); return; }
    peaks = null; setStatus('no-audio'); canvas.hidden = true;
  }
  async function queryServer(videoId) {
    const ctrl = new AbortController();
    abortCtrl = ctrl;
    try { return { hit: await fetchServerWaveform(videoId, ctrl.signal) }; }
    catch { return { aborted: true }; }
    finally { if (abortCtrl === ctrl) abortCtrl = null; }
  }
  function acceptServerHit(video, key, hit) {
    uploadedIds.add(video.id);
    memCache.set(key, hit.peaks);
    if (hit.peaks) waveStore.set(key, hit.peaks);
    applyResult(hit.peaks);
  }

  function fetchAndDecode(video, key, epoch, attempt = 0) {
    if (epoch !== runEpoch || !enabled) return;
    delayTimer = setTimeout(async () => {
      delayTimer = 0;
      if (epoch !== runEpoch || !enabled) return;
      const ctrl = new AbortController(); abortCtrl = ctrl; let stage = 'fetch';
      try {
        const res = await fetch(`/api/videos/${encodeURIComponent(video.id)}/file?purpose=waveform`, {
          signal: ctrl.signal, cache: 'no-store',
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (Number(res.headers.get('content-length') || 0) > MAX_DECODE_BYTES) {
          ctrl.abort(); if (epoch === runEpoch) setStatus('too-large'); return;
        }
        const buf = await res.arrayBuffer();
        if (epoch !== runEpoch || !enabled) return;
        if (buf.byteLength > MAX_DECODE_BYTES) { setStatus('too-large'); return; }
        stage = 'decode';
        const extracted = extractPeaks(await decodeAudioBuffer(buf), WAVE_BARS);
        if (epoch !== runEpoch || !enabled) return;
        memCache.set(key, extracted);
        if (extracted) waveStore.set(key, extracted);
        uploadServerWaveform(video.id, extracted);
        applyResult(extracted);
      } catch (err) {
        if (err?.name === 'AbortError' || epoch !== runEpoch) return;
        if (stage === 'fetch' && attempt < 1) { fetchAndDecode(video, key, epoch, attempt + 1); return; }
        console.warn(`[waveform] ${stage} failed:`, err);
        peaks = null; canvas.hidden = true;
        if (stage === 'decode') {
          memCache.set(key, null); uploadServerWaveform(video.id, null); setStatus('no-audio');
        } else setStatus('error');
      } finally { if (abortCtrl === ctrl) abortCtrl = null; }
    }, attempt === 0 ? 150 : 900);
  }

  async function startLoad(video) {
    if (!enabled || !video?.id) return;
    const epoch = ++runEpoch;
    cancelPending();
    const key = cacheKey(video);
    if (memCache.has(key)) { applyResult(memCache.get(key)); return; }
    setStatus('loading');
    // 刚上传完正在用本地 File 预计算时直接等它，零网络回传
    const pendingSeed = seedJobs.get(video.id);
    if (pendingSeed) {
      await pendingSeed;
      if (epoch !== runEpoch || !enabled) return;
      if (memCache.has(key)) { applyResult(memCache.get(key)); return; }
    }
    // 1. 优先查服务端共享缓存（~1KB，全员首次打开秒出）
    const { hit: serverHit, aborted } = await queryServer(video.id);
    if (aborted || epoch !== runEpoch || !enabled) return;
    if (serverHit && serverHit.status !== 'pending') { acceptServerHit(video, key, serverHit); return; }
    if (serverHit?.status === 'pending') { schedulePendingPoll(video, key, epoch, 0); return; }
    // 2. 服务端暂无时查本机 IndexedDB：命中直接画，同时静默补传服务端
    await continueAfterServerMiss(video, key, epoch);
  }

  async function continueAfterServerMiss(video, key, epoch) {
    if (epoch !== runEpoch || !enabled) return;
    const cached = await waveStore.get(key);
    if (epoch !== runEpoch || !enabled) return;
    if (cached?.length) {
      const arr = cached instanceof Uint8Array ? cached : new Uint8Array(cached);
      memCache.set(key, arr);
      uploadServerWaveform(video.id, arr);
      applyResult(arr);
      return;
    }
    if (video.size && video.size > MAX_DECODE_BYTES) { peaks = null; setStatus('too-large'); canvas.hidden = true; return; }
    if (!hasWebAudio()) { setStatus('no-audio'); return; }
    // 3. 首次解码旧片：独立拉流解码并存服务端
    fetchAndDecode(video, key, epoch, 0);
  }

  function schedulePendingPoll(video, key, epoch, attempt) {
    clearTimeout(pendingPollTimer);
    pendingPollTimer = setTimeout(async () => {
      pendingPollTimer = 0;
      if (epoch !== runEpoch || !enabled || currentVideo?.id !== video.id) return;
      const { hit, aborted } = await queryServer(video.id);
      if (aborted || epoch !== runEpoch || !enabled) return;
      if (hit && hit.status !== 'pending') { acceptServerHit(video, key, hit); return; }
      if (hit?.status === 'pending' && attempt < 12) { schedulePendingPoll(video, key, epoch, attempt + 1); return; }
      await continueAfterServerMiss(video, key, epoch);
    }, attempt < 4 ? 2200 : 3500);
  }

  /** 上传完成后用本地 File 零流量提取波形并存服务端，全员首次打开直接秒出 */
  function seedFromFile(video, file) {
    if (!video?.id || !file || file.size > MAX_DECODE_BYTES) return Promise.resolve();
    if (seedJobs.has(video.id)) return seedJobs.get(video.id);
    if (!hasWebAudio()) return Promise.resolve();
    const key = cacheKey(video);
    const job = (async () => {
      try {
        const buf = await file.arrayBuffer();
        let extracted = null;
        try { extracted = extractPeaks(await decodeAudioBuffer(buf), WAVE_BARS); } catch { extracted = null; }
        memCache.set(key, extracted);
        if (extracted) waveStore.set(key, extracted);
        uploadServerWaveform(video.id, extracted);
        if (currentVideo?.id === video.id && enabled) applyResult(extracted);
      } catch (err) { console.warn('[waveform] local seed failed:', err); }
      finally { seedJobs.delete(video.id); }
    })();
    seedJobs.set(video.id, job);
    return job;
  }

  if (typeof ResizeObserver === 'function') {
    let raf = 0;
    const observer = new ResizeObserver(() => {
      if (raf) return; raf = requestAnimationFrame(() => { raf = 0; rebuild(); });
    });
    observer.observe(canvas.parentElement || canvas);
  }

  return {
    get status() { return status; },
    load(video) {
      currentVideo = video || null;
      peaks = null; lastProgressPx = -1; canvas.hidden = true;
      cancelPending();
      if (!currentVideo) { setStatus('idle'); return; }
      if (enabled) startLoad(currentVideo); else setStatus('idle');
    },
    seedFromFile,
    onServerReady(video) {
      if (!enabled || !video?.id || currentVideo?.id !== video.id) return;
      if (status === 'ready' && peaks) return;
      startLoad(video);
    },
    retry() {
      if (!enabled || !currentVideo) return;
      startLoad(currentVideo);
    },
    setProgress(nextRatio) {
      progress = Math.min(1, Math.max(0, Number(nextRatio) || 0));
      if (enabled && peaks) paintProgress();
    },
    redraw() { if (enabled && peaks) rebuild(); },
    setEnabled(next) {
      const flag = Boolean(next);
      if (enabled === flag) return;
      enabled = flag;
      if (!enabled) { cancelPending(); canvas.hidden = true; return; }
      if (peaks) rebuild(); else if (currentVideo) startLoad(currentVideo);
    },
    clear() {
      runEpoch += 1;
      cancelPending();
      currentVideo = null;
      peaks = null; progress = 0;
      lastProgressPx = -1; cachedW = 0; cachedH = 0;
      setStatus('idle');
      canvas.hidden = true;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    },
  };
}
