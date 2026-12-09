/**
 * 审片者本机视频缓存（IndexedDB 分块存储，支持纯 HTTP 局域网环境）：
 *  · 默认始终开启：打开视频后自动在后台分块写入 IndexedDB，不依赖 HTTPS / Service Worker；
 *  · 严格限制总缓存上限为 2 GB，超出时按 LRU（最近使用时间）自动淘汰最久未看的旧缓存。
 */

const DB_NAME = 'danmu-yuepian-video-cache';
const DB_VERSION = 1;
const STORE_META = 'meta';
const STORE_CHUNKS = 'chunks';
const CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_CACHE_BYTES = 2 * 1024 * 1024 * 1024;

function idbRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

function txComplete(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export function createVideoCache() {
  const metaIndex = new Map();
  const downloads = new Map();
  let db = null;
  let available = typeof indexedDB !== 'undefined';
  let readyPromise = null;

  async function deleteEntryFromDb(database, videoId) {
    if (!database || !videoId) return;
    try {
      const tx = database.transaction([STORE_META, STORE_CHUNKS], 'readwrite');
      tx.objectStore(STORE_META).delete(videoId);
      const idx = tx.objectStore(STORE_CHUNKS).index('byVideo');
      const cursorReq = idx.openKeyCursor(IDBKeyRange.only(videoId));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          tx.objectStore(STORE_CHUNKS).delete(cursor.primaryKey);
          cursor.continue();
        }
      };
      await txComplete(tx);
    } catch {}
  }

  function usedBytes() {
    let total = 0;
    for (const rec of metaIndex.values()) total += rec.size || 0;
    return total;
  }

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
    while (usedBytes() + neededBytes > MAX_CACHE_BYTES) {
      const evicted = await evictOldest(protectedSet);
      if (!evicted) break;
    }
    return usedBytes() + neededBytes <= MAX_CACHE_BYTES;
  }

  function ensureReady() {
    if (readyPromise) return readyPromise;
    readyPromise = (async () => {
      if (!available) return false;
      try {
        db = await new Promise((resolve) => {
          let settled = false;
          const finish = (val) => {
            if (!settled) {
              settled = true;
              resolve(val);
            }
          };
          const req = indexedDB.open(DB_NAME, DB_VERSION);
          req.onupgradeneeded = () => {
            const database = req.result;
            if (!database.objectStoreNames.contains(STORE_META)) {
              database.createObjectStore(STORE_META, { keyPath: 'id' });
            }
            if (!database.objectStoreNames.contains(STORE_CHUNKS)) {
              const chunks = database.createObjectStore(STORE_CHUNKS, { keyPath: 'key' });
              chunks.createIndex('byVideo', 'videoId', { unique: false });
            }
          };
          req.onsuccess = () => finish(req.result);
          req.onerror = () => finish(null);
          req.onblocked = () => finish(null);
        });
      } catch {
        db = null;
      }

      if (!db) {
        available = false;
        return false;
      }

      try {
        const tx = db.transaction(STORE_META, 'readonly');
        const records = await idbRequest(tx.objectStore(STORE_META).getAll());
        const stale = [];
        for (const rec of records || []) {
          if (rec?.id && rec.complete === true && rec.chunkCount > 0) {
            metaIndex.set(rec.id, rec);
          } else if (rec?.id) {
            stale.push(rec.id);
          }
        }
        if (stale.length) {
          await Promise.all(stale.map((id) => deleteEntryFromDb(db, id)));
        }
        await ensureSpace(0, new Set());
      } catch {
        available = false;
        return false;
      }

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

  async function writeChunkWithRetry(record, protectedSet) {
    try {
      const tx = db.transaction(STORE_CHUNKS, 'readwrite');
      tx.objectStore(STORE_CHUNKS).put(record);
      await txComplete(tx);
    } catch (err) {
      if (err?.name !== 'QuotaExceededError') throw err;
      const freed = await evictOldest(protectedSet);
      if (!freed) throw err;
      const tx2 = db.transaction(STORE_CHUNKS, 'readwrite');
      tx2.objectStore(STORE_CHUNKS).put(record);
      await txComplete(tx2);
    }
  }

  async function touchLastUsed(rec) {
    if (!db || !rec) return;
    rec.lastUsedAt = Date.now();
    try {
      await writeMetaRecord(rec);
    } catch {}
  }

  async function acquireBlobUrl(video) {
    const ok = await ensureReady();
    if (!ok || !video?.id) return null;
    const rec = metaIndex.get(video.id);
    if (!rec || !rec.complete) return null;
    if (video.size && rec.size !== video.size) {
      await remove(video.id);
      return null;
    }

    try {
      const tx = db.transaction(STORE_CHUNKS, 'readonly');
      const rows = await idbRequest(tx.objectStore(STORE_CHUNKS).index('byVideo').getAll(video.id));
      if (!Array.isArray(rows) || rows.length !== rec.chunkCount) {
        await remove(video.id);
        return null;
      }
      rows.sort((a, b) => a.chunkIndex - b.chunkIndex);
      const parts = rows.map((row) => row.blob);
      const blob = new Blob(parts, { type: rec.mime || 'video/mp4' });
      const url = URL.createObjectURL(blob);
      touchLastUsed(rec);
      let revoked = false;
      return {
        url,
        size: rec.size,
        revoke() {
          if (revoked) return;
          revoked = true;
          URL.revokeObjectURL(url);
        },
      };
    } catch {
      return null;
    }
  }

  async function has(video) {
    const ok = await ensureReady();
    if (!ok || !video?.id) return false;
    const rec = metaIndex.get(video.id);
    if (!rec || !rec.complete) return false;
    return !video.size || rec.size === video.size;
  }

  async function cacheVideo(video, { protectedIds = [], onProgress = null } = {}) {
    const ok = await ensureReady();
    if (!ok) return { ok: false, reason: 'unavailable' };
    if (!video?.id) return { ok: false, reason: 'invalid' };

    const active = downloads.get(video.id);
    if (active) return active.promise;

    const existing = metaIndex.get(video.id);
    if (existing && existing.complete && (!video.size || existing.size === video.size)) {
      onProgress?.(1);
      return { ok: true, already: true, size: existing.size };
    }

    if (video.size && video.size > MAX_CACHE_BYTES) {
      return { ok: false, reason: 'too-large' };
    }

    const ctrl = new AbortController();
    const protect = new Set([video.id, ...protectedIds.filter(Boolean)]);
    const stateObj = { abortCtrl: ctrl, promise: null };

    const job = (async () => {
      try {
        await ensureSpace(video.size || 0, protect);
        await writeMetaRecord({
          id: video.id,
          complete: false,
          size: 0,
          title: video.title || '',
          cachedAt: Date.now(),
          lastUsedAt: Date.now(),
        });

        const url = `/api/videos/${encodeURIComponent(video.id)}/file?purpose=local-cache`;
        const res = await fetch(url, { signal: ctrl.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const contentType = String(res.headers.get('content-type') || 'video/mp4').split(';')[0].trim();
        if (contentType === 'text/html' || contentType === 'application/json') {
          throw new Error('响应格式异常');
        }

        const headerLen = Number(res.headers.get('content-length') || 0);
        const totalBytes = headerLen || Number(video.size || 0);
        if (totalBytes > MAX_CACHE_BYTES) {
          ctrl.abort();
          return { ok: false, reason: 'too-large' };
        }

        let loaded = 0;
        let chunkIndex = 0;
        let lastEmitAt = 0;

        if (res.body?.getReader) {
          const reader = res.body.getReader();
          let pieces = [];
          let buffered = 0;

          const flushChunk = async () => {
            if (!buffered) return;
            const blob = new Blob(pieces, { type: contentType });
            pieces = [];
            buffered = 0;
            const idx = chunkIndex;
            chunkIndex += 1;
            await writeChunkWithRetry({
              key: `${video.id}:${idx}`,
              videoId: video.id,
              chunkIndex: idx,
              blob,
            }, protect);
          };

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || !value.byteLength) continue;
            pieces.push(value);
            buffered += value.byteLength;
            loaded += value.byteLength;

            if (loaded > MAX_CACHE_BYTES) {
              ctrl.abort();
              throw Object.assign(new Error('超过 2GB 缓存上限'), { code: 'TOO_LARGE' });
            }

            if (onProgress && totalBytes > 0) {
              const now = performance.now();
              if (now - lastEmitAt >= 100) {
                lastEmitAt = now;
                onProgress(Math.min(0.99, loaded / totalBytes));
              }
            }

            if (buffered >= CHUNK_BYTES) {
              await flushChunk();
            }
          }
          await flushChunk();
        } else {
          const blob = await res.blob();
          loaded = blob.size;
          if (loaded > MAX_CACHE_BYTES) {
            throw Object.assign(new Error('超过 2GB 缓存上限'), { code: 'TOO_LARGE' });
          }
          for (let offset = 0; offset < loaded; offset += CHUNK_BYTES) {
            const slice = blob.slice(offset, Math.min(loaded, offset + CHUNK_BYTES), contentType);
            const idx = chunkIndex;
            chunkIndex += 1;
            await writeChunkWithRetry({
              key: `${video.id}:${idx}`,
              videoId: video.id,
              chunkIndex: idx,
              blob: slice,
            }, protect);
          }
        }

        const now = Date.now();
        const record = {
          id: video.id,
          complete: true,
          size: loaded,
          mime: contentType || 'video/mp4',
          title: video.title || '',
          chunkCount: chunkIndex,
          cachedAt: now,
          lastUsedAt: now,
        };
        await writeMetaRecord(record);
        metaIndex.set(video.id, record);
        onProgress?.(1);
        return { ok: true, size: loaded };
      } catch (err) {
        await deleteEntryFromDb(db, video.id);
        metaIndex.delete(video.id);
        if (err?.code === 'TOO_LARGE') return { ok: false, reason: 'too-large' };
        if (err?.name === 'AbortError') return { ok: false, reason: 'aborted' };
        if (err?.name === 'QuotaExceededError') return { ok: false, reason: 'quota' };
        return { ok: false, reason: 'error' };
      } finally {
        downloads.delete(video.id);
      }
    })();

    stateObj.promise = job;
    downloads.set(video.id, stateObj);
    return job;
  }

  function cancel(videoId) {
    const active = downloads.get(videoId);
    if (!active) return;
    active.abortCtrl.abort();
  }

  function cancelAll() {
    for (const active of downloads.values()) {
      active.abortCtrl.abort();
    }
  }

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
    for (const [id, active] of downloads.entries()) {
      if (!protect.has(id)) active.abortCtrl.abort();
    }
    if (!db) {
      metaIndex.clear();
      return;
    }
    if (protect.size === 0) {
      try {
        const tx = db.transaction([STORE_META, STORE_CHUNKS], 'readwrite');
        tx.objectStore(STORE_META).clear();
        tx.objectStore(STORE_CHUNKS).clear();
        await txComplete(tx);
      } catch {}
      metaIndex.clear();
    } else {
      const targets = [...metaIndex.keys()].filter((id) => !protect.has(id));
      for (const id of targets) {
        metaIndex.delete(id);
        await deleteEntryFromDb(db, id);
      }
    }
  }

  function getStats() {
    const items = [...metaIndex.values()]
      .filter((r) => r.complete)
      .sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
    return {
      available,
      count: items.length,
      usedBytes: usedBytes(),
      maxBytes: MAX_CACHE_BYTES,
      items,
    };
  }

  return {
    isAvailable: () => available,
    ready: () => ensureReady(),
    has,
    getStats,
    acquireBlobUrl,
    cacheVideo,
    cancel,
    cancelAll,
    remove,
    clearAll,
  };
}
