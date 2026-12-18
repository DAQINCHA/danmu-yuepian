/**
 * 审片者本机视频缓存（IndexedDB 分块存储，支持纯 HTTP 局域网环境）：
 * 默认始终开启并严格限制总缓存 2 GB，超出时按 LRU 淘汰最久未看的旧缓存。
 */
import { idbRequest, txComplete, openDb } from './idb.js';
const DB_NAME = 'danmu-yuepian-video-cache', DB_VERSION = 1;
const STORE_META = 'meta', STORE_CHUNKS = 'chunks';
const CHUNK_BYTES = 8 * 1024 * 1024, MAX_CACHE_BYTES = 2 * 1024 * 1024 * 1024;
const fail = (code, message = code) => Object.assign(new Error(message), { code });
const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
export function createVideoCache() {
  const metaIndex = new Map(), downloads = new Map();
  let db = null, available = typeof indexedDB !== 'undefined', readyPromise = null, commitChain = Promise.resolve();
  function withCommitLock(fn) {
    const run = commitChain.then(fn, fn);
    commitChain = run.catch(() => {});
    return run;
  }
  async function deleteEntryFromDb(database, videoId) {
    if (!database || !videoId) return;
    try {
      const tx = database.transaction([STORE_META, STORE_CHUNKS], 'readwrite');
      tx.objectStore(STORE_META).delete(videoId);
      const cursorReq = tx.objectStore(STORE_CHUNKS).index('byVideo').openKeyCursor(IDBKeyRange.only(videoId));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) { tx.objectStore(STORE_CHUNKS).delete(cursor.primaryKey); cursor.continue(); }
      };
      await txComplete(tx);
    } catch {}
  }
  const cleanup = async (videoId) => { await deleteEntryFromDb(db, videoId); metaIndex.delete(videoId); };
  function usedBytes() { let total = 0; for (const rec of metaIndex.values()) total += rec.size || 0; return total; }
  async function evictOldest(protectedSet) {
    let victim = null;
    for (const rec of metaIndex.values()) {
      if (protectedSet?.has(rec.id)) continue;
      if (!victim || (rec.lastUsedAt || 0) < (victim.lastUsedAt || 0)) victim = rec;
    }
    if (!victim) return false;
    metaIndex.delete(victim.id);
    await deleteEntryFromDb(db, victim.id);
    return true;
  }
  async function ensureSpace(neededBytes, protectedSet) {
    while (usedBytes() + neededBytes > MAX_CACHE_BYTES) if (!(await evictOldest(protectedSet))) break;
    return usedBytes() + neededBytes <= MAX_CACHE_BYTES;
  }
  function ensureReady() {
    if (readyPromise) return readyPromise;
    readyPromise = (async () => {
      if (!available) return false;
      db = await openDb(DB_NAME, DB_VERSION, (database) => {
        if (!database.objectStoreNames.contains(STORE_META)) database.createObjectStore(STORE_META, { keyPath: 'id' });
        if (!database.objectStoreNames.contains(STORE_CHUNKS)) {
          database.createObjectStore(STORE_CHUNKS, { keyPath: 'key' }).createIndex('byVideo', 'videoId', { unique: false });
        }
      });
      if (!db) { available = false; return false; }
      try {
        const tx = db.transaction(STORE_META, 'readonly');
        const records = await idbRequest(tx.objectStore(STORE_META).getAll());
        const stale = [];
        for (const rec of records || []) {
          if (rec?.id && rec.complete === true && rec.chunkCount > 0) metaIndex.set(rec.id, rec);
          else if (rec?.id) stale.push(rec.id);
        }
        if (stale.length) await Promise.all(stale.map((id) => deleteEntryFromDb(db, id)));
        await ensureSpace(0, new Set());
      } catch { available = false; return false; }
      return true;
    })();
    return readyPromise;
  }
  ensureReady().catch(() => {});
  async function writeMetaRecord(record) {
    const tx = db.transaction(STORE_META, 'readwrite');
    tx.objectStore(STORE_META).put(record);
    await txComplete(tx);
  }
  async function commitRecord(record, protect) {
    return withCommitLock(async () => {
      if (!(await ensureSpace(record.size, protect))) return false;
      await writeMetaRecord(record);
      metaIndex.set(record.id, record);
      return true;
    });
  }
  async function writeChunkWithRetry(record, protectedSet) {
    try {
      const tx = db.transaction(STORE_CHUNKS, 'readwrite');
      tx.objectStore(STORE_CHUNKS).put(record);
      await txComplete(tx);
    } catch (err) {
      if (err?.name !== 'QuotaExceededError' || !(await evictOldest(protectedSet))) throw err;
      const tx2 = db.transaction(STORE_CHUNKS, 'readwrite');
      tx2.objectStore(STORE_CHUNKS).put(record);
      await txComplete(tx2);
    }
  }
  async function writeChunksForBlob(videoId, blob, loaded, contentType, protect, signal) {
    let chunkIndex = 0;
    for (let offset = 0; offset < loaded; offset += CHUNK_BYTES) {
      if (signal?.aborted) throw abortError();
      const slice = blob.slice(offset, Math.min(loaded, offset + CHUNK_BYTES), contentType);
      const idx = chunkIndex++;
      await writeChunkWithRetry({ key: `${videoId}:${idx}`, videoId, chunkIndex: idx, blob: slice }, protect);
    }
    return chunkIndex;
  }
  async function touchLastUsed(rec) {
    if (!db || !rec) return;
    rec.lastUsedAt = Date.now();
    try { await writeMetaRecord(rec); } catch {}
  }
  async function acquireBlobUrl(video) {
    const ok = await ensureReady();
    if (!ok || !video?.id) return null;
    const rec = metaIndex.get(video.id);
    if (!rec || !rec.complete) return null;
    if (video.size && rec.size !== video.size) { await remove(video.id); return null; }
    try {
      const tx = db.transaction(STORE_CHUNKS, 'readonly');
      const rows = await idbRequest(tx.objectStore(STORE_CHUNKS).index('byVideo').getAll(video.id));
      if (!Array.isArray(rows) || rows.length !== rec.chunkCount) { await remove(video.id); return null; }
      rows.sort((a, b) => a.chunkIndex - b.chunkIndex);
      const blob = new Blob(rows.map((row) => row.blob), { type: rec.mime || 'video/mp4' });
      const url = URL.createObjectURL(blob);
      touchLastUsed(rec);
      let revoked = false;
      return { url, size: rec.size, revoke() { if (!revoked) { revoked = true; URL.revokeObjectURL(url); } } };
    } catch { return null; }
  }
  async function has(video) {
    const ok = await ensureReady();
    if (!ok || !video?.id) return false;
    const rec = metaIndex.get(video.id);
    return Boolean(rec?.complete && (!video.size || rec.size === video.size));
  }
  function launch(videoId, ctrl, work) {
    const state = { abortCtrl: ctrl, promise: null };
    const job = (async () => {
      try { return await work(); } catch (err) {
        await cleanup(videoId);
        const reason = err?.code === 'TOO_LARGE' ? 'too-large'
          : err?.code === 'QUOTA' || err?.name === 'QuotaExceededError' ? 'quota'
            : err?.name === 'AbortError' ? 'aborted' : 'error';
        return { ok: false, reason };
      } finally { if (downloads.get(videoId) === state) downloads.delete(videoId); }
    })();
    state.promise = job;
    downloads.set(videoId, state);
    return job;
  }
  async function cacheVideo(video, { protectedIds = [], onProgress = null } = {}) {
    const ok = await ensureReady();
    if (!ok) return { ok: false, reason: 'unavailable' };
    if (!video?.id) return { ok: false, reason: 'invalid' };
    const active = downloads.get(video.id);
    if (active) return active.promise;
    const existing = metaIndex.get(video.id);
    if (existing?.complete && (!video.size || existing.size === video.size)) {
      onProgress?.(1);
      return { ok: true, already: true, size: existing.size };
    }
    if (video.size > MAX_CACHE_BYTES) return { ok: false, reason: 'too-large' };
    const ctrl = new AbortController();
    const protect = new Set([video.id, ...protectedIds.filter(Boolean)]);
    return launch(video.id, ctrl, async () => {
      if (!(await ensureSpace(video.size || 0, protect))) return { ok: false, reason: 'quota' };
      await writeMetaRecord({ id: video.id, complete: false, size: 0, title: video.title || '', cachedAt: Date.now(), lastUsedAt: Date.now() });
      const res = await fetch(`/api/videos/${encodeURIComponent(video.id)}/file?purpose=local-cache`, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const contentType = String(res.headers.get('content-type') || 'video/mp4').split(';')[0].trim();
      if (contentType === 'text/html' || contentType === 'application/json') throw new Error('响应格式异常');
      const totalBytes = Number(res.headers.get('content-length') || 0) || Number(video.size || 0);
      if (totalBytes > MAX_CACHE_BYTES) { ctrl.abort(); throw fail('TOO_LARGE', '超过 2GB 缓存上限'); }
      if (!(await ensureSpace(totalBytes, protect))) {
        ctrl.abort(); await cleanup(video.id);
        return { ok: false, reason: 'quota' };
      }
      let loaded = 0, chunkIndex = 0, lastEmitAt = 0;
      if (res.body?.getReader) {
        const reader = res.body.getReader();
        let pieces = [], buffered = 0;
        const flushChunk = async () => {
          if (!buffered) return;
          const blob = new Blob(pieces, { type: contentType });
          pieces = []; buffered = 0;
          const idx = chunkIndex++;
          await writeChunkWithRetry({ key: `${video.id}:${idx}`, videoId: video.id, chunkIndex: idx, blob }, protect);
        };
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value?.byteLength) continue;
          pieces.push(value); buffered += value.byteLength; loaded += value.byteLength;
          if (loaded > MAX_CACHE_BYTES) { ctrl.abort(); throw fail('QUOTA', '超过 2GB 缓存上限'); }
          if (usedBytes() + loaded > MAX_CACHE_BYTES && !(await ensureSpace(loaded, protect))) {
            ctrl.abort(); throw fail('QUOTA', '缓存空间不足');
          }
          if (onProgress && totalBytes > 0) {
            const now = performance.now();
            if (now - lastEmitAt >= 100) { lastEmitAt = now; onProgress(Math.min(0.99, loaded / totalBytes)); }
          }
          if (buffered >= CHUNK_BYTES) await flushChunk();
        }
        await flushChunk();
      } else {
        const blob = await res.blob();
        loaded = blob.size;
        if (loaded > MAX_CACHE_BYTES) throw fail('TOO_LARGE', '超过 2GB 缓存上限');
        if (usedBytes() + loaded > MAX_CACHE_BYTES && !(await ensureSpace(loaded, protect))) throw fail('QUOTA', '缓存空间不足');
        chunkIndex = await writeChunksForBlob(video.id, blob, loaded, contentType, protect);
      }
      const record = {
        id: video.id, complete: true, size: loaded, mime: contentType || 'video/mp4',
        title: video.title || '', chunkCount: chunkIndex, cachedAt: Date.now(), lastUsedAt: Date.now(),
      };
      if (!(await commitRecord(record, protect))) { await cleanup(video.id); return { ok: false, reason: 'quota' }; }
      onProgress?.(1);
      return { ok: true, size: loaded };
    });
  }
  async function seedFromFile(video, file, { protectedIds = [] } = {}) {
    const ok = await ensureReady();
    if (!ok) return { ok: false, reason: 'unavailable' };
    if (!video?.id || !file) return { ok: false, reason: 'invalid' };
    const active = downloads.get(video.id);
    if (active) return active.promise;
    const existing = metaIndex.get(video.id);
    if (existing?.complete && existing.size === file.size) return { ok: true, already: true, size: existing.size };
    if (file.size > MAX_CACHE_BYTES) return { ok: false, reason: 'too-large' };
    const ctrl = new AbortController();
    const protect = new Set([video.id, ...protectedIds.filter(Boolean)]);
    return launch(video.id, ctrl, async () => {
      if (!(await ensureSpace(file.size, protect))) return { ok: false, reason: 'quota' };
      if (ctrl.signal.aborted) throw abortError();
      await writeMetaRecord({ id: video.id, complete: false, size: 0, title: video.title || '', cachedAt: Date.now(), lastUsedAt: Date.now() });
      const mime = file.type || 'video/mp4';
      const chunkCount = await writeChunksForBlob(video.id, file, file.size, mime, protect, ctrl.signal);
      const record = {
        id: video.id, complete: true, size: file.size, mime, title: video.title || '',
        chunkCount, cachedAt: Date.now(), lastUsedAt: Date.now(),
      };
      if (!(await commitRecord(record, protect))) { await cleanup(video.id); return { ok: false, reason: 'quota' }; }
      return { ok: true, size: file.size };
    });
  }
  function cancel(videoId) {
    const active = downloads.get(videoId);
    if (active) active.abortCtrl.abort();
  }
  function cancelAll() { for (const active of downloads.values()) active.abortCtrl.abort(); }
  async function remove(videoId) {
    if (!videoId) return;
    cancel(videoId);
    await ensureReady();
    metaIndex.delete(videoId);
    await deleteEntryFromDb(db, videoId);
  }
  async function clearAll(protectedIds = []) {
    await ensureReady();
    const protect = new Set(protectedIds.filter(Boolean));
    for (const [id, active] of downloads.entries()) if (!protect.has(id)) active.abortCtrl.abort();
    if (!db) { metaIndex.clear(); return; }
    if (!protect.size) {
      try {
        const tx = db.transaction([STORE_META, STORE_CHUNKS], 'readwrite');
        tx.objectStore(STORE_META).clear();
        tx.objectStore(STORE_CHUNKS).clear();
        await txComplete(tx);
      } catch {}
      metaIndex.clear();
    } else {
      for (const id of [...metaIndex.keys()].filter((key) => !protect.has(key))) {
        metaIndex.delete(id);
        await deleteEntryFromDb(db, id);
      }
    }
  }
  function getStats() {
    const items = [...metaIndex.values()].filter((r) => r.complete).sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
    return { available, count: items.length, usedBytes: usedBytes(), maxBytes: MAX_CACHE_BYTES, items };
  }
  return {
    isAvailable: () => available, ready: () => ensureReady(), has, getStats, acquireBlobUrl,
    cacheVideo, seedFromFile, cancel, cancelAll, remove, clearAll,
  };
}
