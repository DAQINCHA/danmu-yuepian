import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const COMMON_FPS = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 100, 120];
const WAVE_BARS = 220;
const WAVE_SAMPLE_RATE = 8000;
const THUMB_MAX_SLOTS = 48;
const SPRITE_COLS = 8;
const SPRITE_MAX_BYTES = 1800 * 1024;
const PROBE_TIMEOUT_MS = 10_000;
const JOB_TIMEOUT_MS = 120_000;
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
/** 归到常见标准帧率（与前端 public/js/fps.js 保持一致） */
export function normalizeFps(raw) {
  if (!Number.isFinite(raw) || raw <= 0) return null;
  let best = null, bestGap = Infinity;
  for (const candidate of COMMON_FPS) {
    const gap = Math.abs(raw - candidate) / candidate;
    if (gap < bestGap) { bestGap = gap; best = candidate; }
  }
  return best !== null && bestGap < 0.006 ? best : Math.round(raw * 100) / 100;
}

/** 校验 JPEG SOI/EOI 并从 SOF0/SOF1/SOF2 解析实际像素宽高 */
export function parseJpegDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 64 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null;
  let hasEoi = false;
  for (let i = buf.length - 2, stop = Math.max(0, buf.length - 16); i >= stop; i -= 1) {
    if (buf[i] === 0xff && buf[i + 1] === 0xd9) { hasEoi = true; break; }
  }
  if (!hasEoi) return null;
  let i = 2;
  while (i + 3 < buf.length) {
    if (buf[i] !== 0xff) { i += 1; continue; }
    while (i + 1 < buf.length && buf[i + 1] === 0xff) i += 1;
    if (i + 1 >= buf.length) break;
    const marker = buf[i + 1];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue; }
    if (i + 3 >= buf.length) break;
    const segLen = buf.readUInt16BE(i + 2);
    if (segLen < 2 || i + 2 + segLen > buf.length) break;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (i + 8 >= buf.length) return null;
      const height = buf.readUInt16BE(i + 5), width = buf.readUInt16BE(i + 7);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    i += 2 + segLen;
  }
  return null;
}

/** 流式累计 32-bit float PCM 并压缩为 220 根 0~255 峰值数组（内存恒定 < 64KB） */
export function createPeaksAccumulator(expectedSamples, barCount = WAVE_BARS) {
  const total = Math.max(barCount, Math.floor(Number(expectedSamples) || barCount));
  const scale = barCount / total;
  const barPeak = new Float64Array(barCount), barSumSq = new Float64Array(barCount), barCountArr = new Uint32Array(barCount);
  let sampleIndex = 0, leftover = Buffer.alloc(0);
  return {
    push(chunk) {
      if (!Buffer.isBuffer(chunk) || chunk.length === 0) return;
      const buf = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
      const usable = buf.length - (buf.length % 4);
      leftover = usable < buf.length ? Buffer.from(buf.subarray(usable)) : Buffer.alloc(0);
      if (!usable) return;
      const n = usable >>> 2;
      const aligned = LITTLE_ENDIAN && buf.byteOffset % 4 === 0;
      const view = aligned ? new Float32Array(buf.buffer, buf.byteOffset, n) : new DataView(buf.buffer, buf.byteOffset, usable);
      for (let i = 0; i < n; i += 1) {
        const sample = aligned ? view[i] : view.getFloat32(i * 4, true);
        if (Number.isFinite(sample)) {
          const abs = sample < 0 ? -sample : sample;
          const idx = Math.min(barCount - 1, (sampleIndex * scale) | 0);
          if (abs > barPeak[idx]) barPeak[idx] = abs;
          barSumSq[idx] += abs * abs;
          barCountArr[idx] += 1;
        }
        sampleIndex += 1;
      }
    },
    finish() {
      if (sampleIndex === 0) return null;
      const raw = new Float64Array(barCount);
      let maxVal = 0;
      for (let i = 0; i < barCount; i += 1) {
        const cnt = barCountArr[i];
        const val = barPeak[i] * 0.62 + (cnt ? Math.sqrt(barSumSq[i] / cnt) : 0) * 0.38;
        raw[i] = val;
        if (val > maxVal) maxVal = val;
      }
      if (!(maxVal > 0.0005)) return null;
      const peaks = new Array(barCount);
      for (let i = 0; i < barCount; i += 1) {
        peaks[i] = Math.round(Math.pow(Math.min(1, raw[i] / maxVal), 0.78) * 255);
      }
      return peaks;
    },
  };
}
export function computePeaksFromFloat32Stream(chunks, expectedSamples, barCount = WAVE_BARS) {
  const acc = createPeaksAccumulator(expectedSamples, barCount);
  for (const chunk of chunks) acc.push(chunk);
  return acc.finish();
}
export function fileReady(file) {
  if (!file) return false;
  try { return fs.statSync(file).size > 0; } catch { return false; }
}
export function atomicPlace(tmp, target) {
  try { fs.renameSync(tmp, target); return true; } catch (err) {
    if (err.code !== 'EEXIST' && err.code !== 'EPERM') throw err;
    try { if (fs.statSync(target).size > 0) return false; } catch { /* 目标不存在 */ }
    try { fs.unlinkSync(target); } catch { /* 清理空目标后再改名 */ }
    fs.renameSync(tmp, target);
    return true;
  }
}
export function writeAtomic(dir, target, content, encoding) {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `${path.basename(target)}.${process.pid}.${Date.now()}.tmp`);
  try {
    if (encoding) fs.writeFileSync(tmp, content, encoding);
    else fs.writeFileSync(tmp, content);
    return atomicPlace(tmp, target);
  } finally { fs.unlink(tmp, () => {}); }
}

function parseFraction(raw) {
  if (typeof raw !== 'string') return null;
  const parts = raw.split('/');
  const num = Number(parts[0]), den = Number(parts[1]);
  if (parts.length !== 2 || !Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return null;
  const fps = num / den;
  return fps >= 1 && fps <= 240 ? fps : null;
}

export function createMediaWorker({
  store, hub, uploadsDir, coversDir, waveformsDir, thumbsDir,
  disabled = false, onArtifactReady = null,
} = {}) {
  const ffmpegBin = process.env.FFMPEG_PATH || 'ffmpeg';
  const ffprobeBin = process.env.FFPROBE_PATH || 'ffprobe';
  const envDisabled = disabled || process.env.DISABLE_SERVER_MEDIA === '1';
  const concurrency = Math.max(1, Math.min(4, Number(process.env.MEDIA_CONCURRENCY) || 2));
  let closed = false, initialized = false, enabled = false;
  let hasFfmpeg = false, hasFfprobe = false;
  let hwaccel = 'none'; // 'cuda' | 'cpu' | 'none'
  let backfillTimer = null, videoUpdatedNotifier = null, initPromise = null, activeCount = 0;
  const highQueue = [], lowQueue = [];
  const queuedIds = new Set(), cancelledIds = new Set();
  const runningProcs = new Map(); // videoId -> Set<ChildProcess>
  const runningLow = new Set(), activeTimers = new Set();
  const coverPath = (id) => path.join(coversDir, `${id}.jpg`);
  const waveformPath = (id) => path.join(waveformsDir, `${id}.json`);
  const thumbMetaPath = (id) => path.join(thumbsDir, `${id}.json`);
  const thumbImagePath = (id) => path.join(thumbsDir, `${id}.jpg`);
  const canWrite = (id) => !closed && !cancelledIds.has(id) && Boolean(store.findVideo(id));

  function missingArtifacts(id) {
    return {
      waveform: !fileReady(waveformPath(id)),
      thumbs: !(fileReady(thumbMetaPath(id)) && fileReady(thumbImagePath(id))),
      cover: !fileReady(coverPath(id)),
    };
  }

  function emitReady(video, kind) {
    onArtifactReady?.(kind, video.id);
    hub?.broadcast('media:ready', { videoId: video.id, projectId: video.projectId || null, kind });
  }

  function spawnManaged(bin, args, { videoId = null, timeoutMs = JOB_TIMEOUT_MS, maxOutputBytes = 8 * 1024 * 1024, onStdout = null } = {}) {
    return new Promise((resolve) => {
      const empty = Buffer.alloc(0);
      if (closed) return resolve({ ok: false, code: -1, stdout: empty, stderr: 'closed' });
      let proc;
      try { proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] }); }
      catch (err) { return resolve({ ok: false, code: -1, stdout: empty, stderr: err.message }); }
      if (videoId) {
        let set = runningProcs.get(videoId);
        if (!set) runningProcs.set(videoId, set = new Set());
        set.add(proc);
      }
      let settled = false, totalBytes = 0, errText = '';
      const chunks = [];
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (videoId) {
          const set = runningProcs.get(videoId);
          if (set) { set.delete(proc); if (!set.size) runningProcs.delete(videoId); }
        }
        resolve(result);
      };
      const timer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch {}
        finish({ ok: false, code: -1, timedOut: true, stdout: empty, stderr: 'timeout' });
      }, timeoutMs);
      timer.unref?.();
      proc.stdout.on('data', (chunk) => {
        if (onStdout) return onStdout(chunk);
        totalBytes += chunk.length;
        if (totalBytes <= maxOutputBytes) chunks.push(chunk);
      });
      proc.stderr.on('data', (chunk) => { if (errText.length < 2048) errText += chunk.toString('utf8'); });
      proc.on('error', (err) => finish({ ok: false, code: -1, stdout: empty, stderr: err.message }));
      proc.on('close', (code) => finish({ ok: code === 0, code, stdout: onStdout ? empty : (totalBytes <= maxOutputBytes ? Buffer.concat(chunks) : empty), stderr: errText }));
    });
  }

  function runWaveStream(file, expectedSamples, videoId) {
    const acc = createPeaksAccumulator(expectedSamples, WAVE_BARS);
    const args = ['-v', 'error', '-nostdin', '-vn', '-i', file, '-ac', '1', '-ar', String(WAVE_SAMPLE_RATE), '-f', 'f32le', 'pipe:1'];
    return spawnManaged(ffmpegBin, args, { videoId, onStdout: (chunk) => acc.push(chunk) })
      .then((res) => ({ ok: res.ok, peaks: res.ok ? acc.finish() : null, stderr: res.stderr }));
  }

  async function probeVideo(file, videoId) {
    if (!hasFfprobe) return null;
    const res = await spawnManaged(ffprobeBin, [
      '-v', 'error',
      '-show_entries', 'format=duration:stream=codec_type,width,height,r_frame_rate,avg_frame_rate,duration',
      '-of', 'json', file,
    ], { videoId, timeoutMs: PROBE_TIMEOUT_MS, maxOutputBytes: 1024 * 1024 });
    if (!res.ok || !res.stdout.length) return null;
    try {
      const parsed = JSON.parse(res.stdout.toString('utf8'));
      const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
      const vStream = streams.find((s) => s.codec_type === 'video') || null;
      const aStream = streams.find((s) => s.codec_type === 'audio') || null;
      const fmtDur = Number(parsed.format?.duration), stmDur = Number(vStream?.duration);
      const duration = Number.isFinite(fmtDur) && fmtDur > 0 ? fmtDur : (Number.isFinite(stmDur) && stmDur > 0 ? stmDur : 0);
      const rawFps = parseFraction(vStream?.avg_frame_rate) || parseFraction(vStream?.r_frame_rate);
      return { duration, fps: rawFps ? normalizeFps(rawFps) : null, hasVideo: Boolean(vStream), hasAudio: Boolean(aStream) };
    } catch { return null; }
  }

  async function generateWaveform(video, file, info) {
    const target = waveformPath(video.id);
    if (fileReady(target) || !canWrite(video.id)) return false;
    let payload;
    if (info && !info.hasAudio) {
      payload = JSON.stringify({ v: 1, status: 'no-audio', peaks: [] });
    } else {
      const dur = info?.duration || video.duration || 60;
      const expectedSamples = Math.max(WAVE_BARS, Math.round(dur * WAVE_SAMPLE_RATE));
      const res = await runWaveStream(file, expectedSamples, video.id);
      if (!res.ok || closed) return false;
      payload = JSON.stringify(res.peaks && res.peaks.length
        ? { v: 1, status: 'ok', peaks: res.peaks }
        : { v: 1, status: 'no-audio', peaks: [] });
    }
    if (!canWrite(video.id)) return false;
    const stored = writeAtomic(waveformsDir, target, payload, 'utf8');
    if (stored) emitReady(video, 'waveform');
    return stored;
  }

  async function runCoverAttempt(file, seekSec, videoId) {
    const args = [
      '-v', 'error', '-nostdin', '-ss', seekSec.toFixed(3), '-i', file,
      '-vf', 'scale=480:480:force_original_aspect_ratio=decrease:force_divisible_by=2',
      '-frames:v', '1', '-q:v', '4', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
    ];
    const res = await spawnManaged(ffmpegBin, args, { videoId, maxOutputBytes: 1024 * 1024 });
    return res.ok && parseJpegDimensions(res.stdout) ? res.stdout : null;
  }

  async function generateCover(video, file, info) {
    const target = coverPath(video.id);
    if (fileReady(target) || !canWrite(video.id) || (info && !info.hasVideo)) return false;
    const dur = info?.duration || video.duration || 0;
    const buf = await runCoverAttempt(file, dur > 1 ? Math.min(0.4, dur * 0.1) : 0, video.id);
    if (!buf || closed || !canWrite(video.id)) return false;
    const stored = writeAtomic(coversDir, target, buf);
    if (stored) {
      videoUpdatedNotifier?.(video.id);
      emitReady(video, 'cover');
    }
    return stored;
  }

  async function runSpriteAttempt(file, { duration, count, cols, rows, useCuda, skipNokey, quality }, videoId) {
    const vf = `fps=${(count / duration).toFixed(6)},scale=160:160:force_original_aspect_ratio=decrease:force_divisible_by=2,tile=${cols}x${rows}:padding=0:color=0x05080a`;
    const args = [
      '-v', 'error', '-nostdin',
      ...(useCuda ? ['-hwaccel', 'cuda'] : []),
      ...(skipNokey ? ['-skip_frame', 'nokey'] : []),
      '-i', file, '-vf', vf, '-frames:v', '1', '-q:v', String(quality),
      '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
    ];
    const res = await spawnManaged(ffmpegBin, args, { videoId, maxOutputBytes: 4 * 1024 * 1024 });
    if (!res.ok) return null;
    const dims = parseJpegDimensions(res.stdout);
    if (!dims) return null;
    const cellW = Math.round(dims.width / cols), cellH = Math.round(dims.height / rows);
    if (cellW < 32 || cellW > 320 || cellH < 32 || cellH > 320) return null;
    return { buf: res.stdout, cellW, cellH };
  }

  async function generateThumbs(video, file, info) {
    const imgFile = thumbImagePath(video.id), metaFile = thumbMetaPath(video.id);
    if ((fileReady(imgFile) && fileReady(metaFile)) || !canWrite(video.id)) return false;
    const duration = info?.duration || video.duration || 0;
    if (!(duration > 0) || (info && !info.hasVideo)) return false;
    const count = Math.max(8, Math.min(THUMB_MAX_SLOTS, Math.round(duration * 1.2)));
    const cols = Math.min(SPRITE_COLS, count), rows = Math.ceil(count / cols), preferNokey = duration > 10;
    const attempts = [];
    if (hwaccel === 'cuda') attempts.push({ useCuda: true, skipNokey: preferNokey, quality: 4 });
    attempts.push({ useCuda: false, skipNokey: preferNokey, quality: 4 });
    if (preferNokey) attempts.push({ useCuda: false, skipNokey: false, quality: 4 });
    let result = null;
    for (const opt of attempts) {
      if (closed) return false;
      const attempt = await runSpriteAttempt(file, { duration, count, cols, rows, ...opt }, video.id);
      if (attempt) { result = attempt; break; }
    }
    if (!result || closed) return false;
    if (result.buf.length > SPRITE_MAX_BYTES) {
      const smaller = await runSpriteAttempt(file, { duration, count, cols, rows, useCuda: false, skipNokey: preferNokey, quality: 8 }, video.id);
      if (!smaller || smaller.buf.length > SPRITE_MAX_BYTES) return false;
      result = smaller;
    }
    const metaPayload = JSON.stringify({
      v: 1, count, cols, rows, cellW: result.cellW, cellH: result.cellH, duration: Number(duration.toFixed(3)),
    });
    if (!canWrite(video.id)) return false;
    const storedImg = writeAtomic(thumbsDir, imgFile, result.buf);
    if (!canWrite(video.id)) return false;
    const storedMeta = writeAtomic(thumbsDir, metaFile, metaPayload, 'utf8');
    if (storedImg || storedMeta) emitReady(video, 'thumbs');
    return true;
  }

  async function processVideo(videoId) {
    if (closed || !enabled) return;
    const video = store.findVideo(videoId);
    if (!video) return;
    const file = path.join(uploadsDir, video.file);
    if (!fileReady(file)) return;
    const miss = missingArtifacts(videoId);
    const needsMeta = !video.duration || (video.fpsSource || 'default') === 'default';
    if (!miss.waveform && !miss.thumbs && !miss.cover && !needsMeta) return;
    const info = await probeVideo(file, videoId);
    if (closed || !store.findVideo(videoId)) return;
    if (info) {
      const patch = {};
      if (!video.duration && info.duration > 0) patch.duration = Number(info.duration.toFixed(3));
      if ((video.fpsSource || 'default') === 'default' && info.fps && info.fps !== video.fps) {
        patch.fps = info.fps; patch.fpsSource = 'auto';
      }
      if (Object.keys(patch).length) {
        store.updateVideo(videoId, patch);
        videoUpdatedNotifier?.(videoId);
      }
    }
    const latestVideo = store.findVideo(videoId);
    if (!latestVideo || !canWrite(videoId)) return;
    const jobs = [];
    if (miss.waveform) jobs.push(generateWaveform(latestVideo, file, info));
    if (miss.cover) jobs.push(generateCover(latestVideo, file, info));
    if (miss.thumbs) jobs.push(generateThumbs(latestVideo, file, info));
    await Promise.all(jobs);
  }

  function delay(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { activeTimers.delete(timer); resolve(); }, ms);
      timer.unref?.();
      activeTimers.add(timer);
    });
  }

  function pump() {
    if (closed || !enabled) return;
    while (activeCount < concurrency) {
      let nextId = null, isLow = false;
      if (highQueue.length > 0) nextId = highQueue.shift();
      else if (lowQueue.length > 0 && runningLow.size === 0) { nextId = lowQueue.shift(); isLow = true; }
      else break;
      if (!nextId) continue;
      queuedIds.delete(nextId);
      if (!runningProcs.has(nextId)) runningProcs.set(nextId, new Set());
      if (isLow) runningLow.add(nextId);
      activeCount += 1;
      (async () => {
        try { await processVideo(nextId); } catch (err) {
          console.error(`[media] 处理视频 ${nextId} 失败:`, err?.message || err);
        } finally {
          activeCount -= 1;
          const procs = runningProcs.get(nextId);
          if (procs && !procs.size) runningProcs.delete(nextId);
          if (isLow && lowQueue.length > 0 && !closed) await delay(150);
          if (isLow) runningLow.delete(nextId);
          pump();
        }
      })();
    }
  }

  async function init() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      if (envDisabled || closed) { initialized = true; enabled = false; hwaccel = 'none'; return status(); }
      const [ffRes, fpRes] = await Promise.all([
        spawnManaged(ffmpegBin, ['-version'], { timeoutMs: PROBE_TIMEOUT_MS, maxOutputBytes: 64 * 1024 }),
        spawnManaged(ffprobeBin, ['-version'], { timeoutMs: PROBE_TIMEOUT_MS, maxOutputBytes: 64 * 1024 }),
      ]);
      hasFfmpeg = ffRes.ok; hasFfprobe = fpRes.ok;
      if (hasFfmpeg && !closed) {
        const cudaRes = await spawnManaged(ffmpegBin, [
          '-v', 'error', '-nostdin', '-init_hw_device', 'cuda=gpu:0',
          '-f', 'lavfi', '-i', 'nullsrc=s=16x16:d=0.04', '-f', 'null', '-',
        ], { timeoutMs: PROBE_TIMEOUT_MS, maxOutputBytes: 16 * 1024 });
        hwaccel = cudaRes.ok ? 'cuda' : 'cpu';
      } else hwaccel = 'none';
      enabled = hasFfmpeg; initialized = true;
      return status();
    })();
    return initPromise;
  }

  function enqueue(videoId, { highPriority = false } = {}) {
    if (closed || !enabled || !videoId) return false;
    if (cancelledIds.has(videoId) && store.findVideo(videoId)) cancelledIds.delete(videoId);
    if (runningProcs.has(videoId)) return true;
    if (queuedIds.has(videoId)) {
      if (highPriority) {
        const idx = lowQueue.indexOf(videoId);
        if (idx >= 0) { lowQueue.splice(idx, 1); highQueue.push(videoId); }
      }
      return true;
    }
    queuedIds.add(videoId);
    (highPriority ? highQueue : lowQueue).push(videoId);
    pump();
    return true;
  }

  function isPending(videoId) {
    return Boolean(enabled && videoId && (runningProcs.has(videoId) || queuedIds.has(videoId)));
  }

  function cancel(videoId) {
    if (!videoId) return;
    cancelledIds.add(videoId);
    queuedIds.delete(videoId);
    for (const queue of [highQueue, lowQueue]) {
      const idx = queue.indexOf(videoId);
      if (idx >= 0) queue.splice(idx, 1);
    }
    const procs = runningProcs.get(videoId);
    if (procs) {
      for (const proc of procs) { try { proc.kill('SIGKILL'); } catch {} }
      runningProcs.delete(videoId);
    }
  }

  function startBackfill(delayMs = 3000) {
    if (closed || !enabled || backfillTimer) return;
    backfillTimer = setTimeout(() => {
      backfillTimer = null;
      if (closed || !enabled) return;
      for (const video of store.listVideos()) {
        const miss = missingArtifacts(video.id);
        if (miss.waveform || miss.thumbs || miss.cover) enqueue(video.id, { highPriority: false });
      }
    }, delayMs);
    backfillTimer.unref?.();
  }

  function close() {
    closed = true;
    if (backfillTimer) { clearTimeout(backfillTimer); backfillTimer = null; }
    for (const timer of activeTimers) clearTimeout(timer);
    activeTimers.clear();
    highQueue.length = 0; lowQueue.length = 0; queuedIds.clear();
    for (const procs of runningProcs.values()) {
      for (const proc of procs) { try { proc.kill('SIGKILL'); } catch {} }
    }
    runningProcs.clear();
  }

  function status() {
    return {
      initialized, enabled, ffmpeg: hasFfmpeg, ffprobe: hasFfprobe, hwaccel,
      queueLength: highQueue.length + lowQueue.length, active: activeCount,
      backfillPending: lowQueue.length + runningLow.size,
    };
  }

  return {
    init,
    get ready() { return initPromise || Promise.resolve(status()); },
    status, enqueue, isPending, cancel, startBackfill, close,
    setVideoUpdatedNotifier(fn) { videoUpdatedNotifier = typeof fn === 'function' ? fn : null; },
  };
}
