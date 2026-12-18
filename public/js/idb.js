export function idbRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

export function txComplete(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export function openDb(name, version, onUpgrade) {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false, upgradeFailed = false;
    const finish = (val) => { if (!settled) { settled = true; resolve(val); } };
    try {
      const req = indexedDB.open(name, version);
      req.onupgradeneeded = () => { try { onUpgrade?.(req.result, req); } catch { upgradeFailed = true; } };
      req.onsuccess = () => finish(upgradeFailed ? null : req.result);
      req.onerror = () => finish(null);
      req.onblocked = () => finish(null);
    } catch { finish(null); }
  });
}

export function createKvStore(dbName, storeName) {
  let dbPromise = null;
  const open = () => {
    if (!dbPromise) {
      dbPromise = openDb(dbName, 1, (db) => {
        if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName);
      });
    }
    return dbPromise;
  };
  return {
    async get(key) {
      try {
        const db = await open();
        if (!db) return null;
        const tx = db.transaction(storeName, 'readonly');
        const value = await idbRequest(tx.objectStore(storeName).get(key));
        return value ?? null;
      } catch { return null; }
    },
    async set(key, value) {
      try {
        const db = await open();
        if (!db) return;
        const tx = db.transaction(storeName, 'readwrite');
        const done = txComplete(tx);
        tx.objectStore(storeName).put(value, key);
        await done;
      } catch {}
    },
  };
}
