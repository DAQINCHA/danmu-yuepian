import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { forAll, arb } from './lib/pbt.js';
import {
  setAuthorRoster,
  authorColor,
  timecode,
  clockTime,
  fileSize,
  relativeTime,
} from '../public/js/format.js';
import { createVideoCache } from '../public/js/video-cache.js';

// PBT-15：署名配色与时间/大小格式化的健壮性
test('PBT-15 authorColor 置换不变、同名同色、前 8 名颜色互异', async () => {
  const AUTHORS = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸', '子', '丑'];
  const rosterArb = {
    gen(rng) {
      const shuffle = (list) => {
        const out = [...list];
        for (let i = out.length - 1; i > 0; i -= 1) {
          const j = rng.int(0, i);
          [out[i], out[j]] = [out[j], out[i]];
        }
        return out;
      };
      const n = rng.int(8, 14);
      const pool = shuffle(AUTHORS);
      const stamps = Array.from({ length: n }, (_, i) => (i + 1) * 1000 + rng.int(0, 50));
      const items = [];
      for (let i = 0; i < n; i += 1) {
        items.push({
          author: i < 8 ? pool[i] : rng.pick(AUTHORS),
          createdAt: stamps[i],
          kind: rng.bool() ? 'comment' : 'annotation',
        });
      }
      const shuffledItems = shuffle(items);
      const comments = shuffledItems.filter((item) => item.kind === 'comment')
        .map((item) => ({ author: item.author, createdAt: item.createdAt }));
      const annotations = shuffledItems.filter((item) => item.kind === 'annotation')
        .map((item) => ({ author: item.author, createdAt: item.createdAt }));
      const permutation = shuffle(items.map((_, i) => i));
      return { comments, annotations, permutation };
    },
    *shrink() {},
  };

  await forAll(rosterArb, (value) => {
    setAuthorRoster(value.comments, value.annotations);
    const all = [...value.comments, ...value.annotations];
    const colors = new Map();
    for (const item of all) {
      const color = authorColor(item.author);
      assert.equal(typeof color, 'string');
      assert.ok(color.length > 0);
      if (colors.has(item.author)) {
        assert.equal(authorColor(item.author), colors.get(item.author), '同名应同色');
      }
      colors.set(item.author, color);
    }

    const orderedAuthors = [];
    for (const item of [...all].sort((a, b) => a.createdAt - b.createdAt)) {
      if (!orderedAuthors.includes(item.author)) orderedAuthors.push(item.author);
    }
    const firstEight = orderedAuthors.slice(0, 8);
    assert.equal(
      new Set(firstEight.map((name) => authorColor(name))).size,
      firstEight.length,
      '前 8 名不同作者颜色应互异',
    );

    // 用随机置换打乱评论/标注顺序后重设署名表，颜色应保持不变
    const combined = [...value.comments, ...value.annotations];
    const permuted = value.permutation.map((index) => combined[index]);
    const nextComments = permuted.slice(0, value.comments.length);
    const nextAnnotations = permuted.slice(value.comments.length);
    setAuthorRoster(nextComments, nextAnnotations);
    for (const [name, color] of colors) {
      assert.equal(authorColor(name), color, `置换后 ${name} 的颜色应保持不变`);
    }
  });
});

test('PBT-15 格式化函数对非负/负/NaN/超大数值不产生 NaN/undefined', async () => {
  const numericArb = arb.oneOf(
    arb.float(-1e12, 1e12),
    arb.constantFrom(
      NaN,
      -0,
      0,
      -1,
      1e9,
      -1e9,
      1e12,
      -1e12,
      1e15,
      -1e15,
      1e300,
      -1e300,
      1e308,
      -1e308,
      0.0005,
      -0.000001,
      59.999999999,
      3599.9999999,
    ),
  );

  await forAll(numericArb, (value) => {
    const outputs = [
      timecode(value),
      timecode(value, false),
      clockTime(value),
      fileSize(value),
      relativeTime(value),
    ];
    for (const output of outputs) {
      assert.equal(typeof output, 'string');
      assert.ok(!/NaN|undefined/.test(output), `输出不应含 NaN/undefined，实际：${output}`);
    }
    const withMs = timecode(value);
    assert.ok(!withMs.endsWith('.1000'), `timecode 不应以 .1000 结尾：${withMs}`);
  });
});

/* ── PBT-11：IndexedDB / fetch / URL 内存 Mock ─────────────────────── */

function createMockIndexedDB({ meta = [], chunks = [] } = {}) {
  const metaMap = new Map(meta.map((record) => [record.id, { ...record }]));
  const chunkMap = new Map(chunks.map((record) => [record.key, { ...record }]));
  const storeNames = new Set();

  function makeTx() {
    const tx = {
      oncomplete: null,
      onerror: null,
      onabort: null,
      error: null,
      _pending: 0,
      _completeScheduled: false,
      _finished: false,
      _done() {
        tx._pending -= 1;
        if (tx._pending === 0 && !tx._completeScheduled && !tx._finished) {
          tx._completeScheduled = true;
          queueMicrotask(() => {
            tx._finished = true;
            tx.oncomplete?.();
          });
        }
      },
    };

    function makeStore(name) {
      if (name === 'meta') {
        return {
          getAll() {
            const req = {};
            tx._pending += 1;
            queueMicrotask(() => {
              req.result = [...metaMap.values()].map((record) => ({ ...record }));
              req.onsuccess?.();
              tx._done();
            });
            return req;
          },
          put(record) {
            tx._pending += 1;
            queueMicrotask(() => {
              metaMap.set(record.id, { ...record });
              tx._done();
            });
          },
          delete(id) {
            tx._pending += 1;
            queueMicrotask(() => {
              metaMap.delete(id);
              tx._done();
            });
          },
          clear() {
            tx._pending += 1;
            queueMicrotask(() => {
              metaMap.clear();
              tx._done();
            });
          },
        };
      }
      if (name === 'chunks') {
        return {
          put(record) {
            tx._pending += 1;
            queueMicrotask(() => {
              chunkMap.set(record.key, { ...record });
              tx._done();
            });
          },
          delete(key) {
            tx._pending += 1;
            queueMicrotask(() => {
              chunkMap.delete(key);
              tx._done();
            });
          },
          clear() {
            tx._pending += 1;
            queueMicrotask(() => {
              chunkMap.clear();
              tx._done();
            });
          },
          index(indexName) {
            assert.equal(indexName, 'byVideo');
            return {
              getAll(videoId) {
                const req = {};
                tx._pending += 1;
                queueMicrotask(() => {
                  req.result = [...chunkMap.values()]
                    .filter((record) => record.videoId === videoId)
                    .map((record) => ({ ...record }));
                  req.onsuccess?.();
                  tx._done();
                });
                return req;
              },
              openKeyCursor(range) {
                const req = {};
                const videoId = range && typeof range === 'object' ? range.value : range;
                const matches = [...chunkMap.values()]
                  .filter((record) => record.videoId === videoId)
                  .map((record) => record.key);
                let cursorIndex = 0;
                let finished = false;
                tx._pending += 1;
                const finish = () => {
                  if (finished) return;
                  finished = true;
                  tx._done();
                };
                const step = () => {
                  if (cursorIndex < matches.length) {
                    const key = matches[cursorIndex];
                    cursorIndex += 1;
                    let continued = false;
                    req.result = {
                      primaryKey: key,
                      continue: () => {
                        continued = true;
                        queueMicrotask(step);
                      },
                    };
                    req.onsuccess?.();
                    if (!continued) finish();
                  } else {
                    req.result = null;
                    req.onsuccess?.();
                    finish();
                  }
                };
                queueMicrotask(step);
                return req;
              },
            };
          },
        };
      }
      throw new Error(`unknown store ${name}`);
    }

    tx.objectStore = makeStore;
    queueMicrotask(() => {
      if (tx._pending === 0 && !tx._completeScheduled && !tx._finished) {
        tx._completeScheduled = true;
        tx._finished = true;
        tx.oncomplete?.();
      }
    });
    return tx;
  }

  const db = {
    objectStoreNames: {
      contains: (name) => storeNames.has(name),
    },
    createObjectStore(name) {
      storeNames.add(name);
      return { createIndex() {} };
    },
    transaction() {
      return makeTx();
    },
  };

  return {
    open() {
      const req = {};
      queueMicrotask(() => {
        req.result = db;
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

function getPropDescriptor(target, key) {
  return Object.getOwnPropertyDescriptor(target, key);
}

function restoreProp(target, key, descriptor) {
  if (descriptor) Object.defineProperty(target, key, descriptor);
  else delete target[key];
}

async function withMockedCacheEnv({ meta = [], chunks = [], fetchImpl, run }) {
  const savedGlobal = {
    indexedDB: getPropDescriptor(globalThis, 'indexedDB'),
    IDBKeyRange: getPropDescriptor(globalThis, 'IDBKeyRange'),
    fetch: getPropDescriptor(globalThis, 'fetch'),
  };
  const savedURL = {
    createObjectURL: getPropDescriptor(URL, 'createObjectURL'),
    revokeObjectURL: getPropDescriptor(URL, 'revokeObjectURL'),
  };
  const created = [];
  const revoked = [];
  let sequence = 0;
  const mockIndexedDB = createMockIndexedDB({ meta, chunks });

  Object.defineProperty(globalThis, 'indexedDB', {
    value: mockIndexedDB,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'IDBKeyRange', {
    value: { only: (value) => ({ value }) },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'fetch', {
    value: fetchImpl,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(URL, 'createObjectURL', {
    value: () => {
      sequence += 1;
      const url = `blob:mock/${sequence}`;
      created.push(url);
      return url;
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    value: (url) => {
      revoked.push(url);
    },
    configurable: true,
    writable: true,
  });

  try {
    return await run({ created, revoked });
  } finally {
    restoreProp(globalThis, 'indexedDB', savedGlobal.indexedDB);
    restoreProp(globalThis, 'IDBKeyRange', savedGlobal.IDBKeyRange);
    restoreProp(globalThis, 'fetch', savedGlobal.fetch);
    restoreProp(URL, 'createObjectURL', savedURL.createObjectURL);
    restoreProp(URL, 'revokeObjectURL', savedURL.revokeObjectURL);
  }
}

function makeVideoFetch(sizes) {
  return async (url) => {
    const match = /\/api\/videos\/([^/]+)\/file/.exec(String(url));
    const id = match ? decodeURIComponent(match[1]) : '';
    const spec = sizes.get(id) || { size: 1 };
    const headers = {
      get(name) {
        const key = String(name).toLowerCase();
        if (key === 'content-type') return 'video/mp4';
        if (key === 'content-length') return String(spec.declaredLength ?? spec.size);
        return null;
      },
    };
    if (spec.fakeBlob) {
      return {
        ok: true,
        status: 200,
        headers,
        blob: async () => ({
          size: spec.size,
          slice: () => new Blob([new Uint8Array(1)]),
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers,
      blob: async () => new Blob([new Uint8Array(spec.size)], { type: 'video/mp4' }),
    };
  };
}

test('PBT-11 缓存/读取/删除/size 不匹配随机操作序列', async () => {
  const opsArb = arb.array(
    arb.record({
      kind: arb.constantFrom('cache', 'has', 'acquire', 'mismatch', 'remove'),
      id: arb.constantFrom('v1', 'v2', 'v3'),
      size: arb.int(8, 160),
    }),
    { min: 1, max: 10 },
  );

  await forAll(opsArb, async (ops) => {
    const sizes = new Map();
    await withMockedCacheEnv({
      fetchImpl: makeVideoFetch(sizes),
      run: async ({ revoked }) => {
        const cache = createVideoCache();
        await cache.ready();
        const model = new Map();

        for (const op of ops) {
          if (op.kind === 'cache') {
            sizes.set(op.id, { size: op.size });
            const result = await cache.cacheVideo({ id: op.id, title: op.id, size: op.size });
            assert.equal(result.ok, true);
            assert.equal(result.size, op.size);
            model.set(op.id, op.size);
            assert.equal(await cache.has({ id: op.id, size: op.size }), true);
            assert.equal(await cache.has({ id: op.id }), true);
          } else if (op.kind === 'has') {
            const expectedSized = model.has(op.id) && model.get(op.id) === op.size;
            assert.equal(await cache.has({ id: op.id, size: op.size }), expectedSized);
            assert.equal(await cache.has({ id: op.id }), model.has(op.id));
          } else if (op.kind === 'acquire') {
            const expected = model.has(op.id) && model.get(op.id) === op.size;
            const got = await cache.acquireBlobUrl({ id: op.id, size: op.size });
            if (expected) {
              assert.ok(got, '已完整缓存且 size 匹配时应返回 blob URL 句柄');
              assert.equal(got.size, op.size);
              assert.equal(typeof got.url, 'string');
              const before = revoked.length;
              got.revoke();
              assert.equal(revoked.length, before + 1);
              assert.equal(revoked[before], got.url);
              got.revoke();
              assert.equal(revoked.length, before + 1, '重复 revoke 不应重复释放');
            } else {
              assert.equal(got, null);
              if (model.has(op.id) && model.get(op.id) !== op.size) {
                model.delete(op.id);
                assert.equal(await cache.has({ id: op.id }), false);
              }
            }
          } else if (op.kind === 'mismatch') {
            const wrongSize = (model.get(op.id) ?? op.size) + 777;
            const got = await cache.acquireBlobUrl({ id: op.id, size: wrongSize });
            assert.equal(got, null, 'size 不一致时应返回 null');
            if (model.has(op.id)) {
              model.delete(op.id);
              assert.equal(await cache.has({ id: op.id }), false, 'size 不一致应自动清理缓存');
            }
          } else if (op.kind === 'remove') {
            await cache.remove(op.id);
            model.delete(op.id);
            assert.equal(await cache.has({ id: op.id }), false);
          }
        }
      },
    });
  });
});

test('PBT-11 淘汰严格按 lastUsedAt 升序且 protectedIds 不被淘汰', async () => {
  const MB = 1024 * 1024;
  const MAX_CACHE_BYTES = 2 * 1024 * MB;
  const evictionArb = {
    gen(rng) {
      const ids = ['a', 'b', 'c'];
      const stamps = [1000, 2000, 3000];
      for (let i = stamps.length - 1; i > 0; i -= 1) {
        const j = rng.int(0, i);
        [stamps[i], stamps[j]] = [stamps[j], stamps[i]];
      }
      const records = ids.map((id, i) => ({
        id,
        size: rng.int(550, 650) * MB,
        lastUsedAt: stamps[i],
      }));
      const protectedIds = records.filter(() => rng.bool(0.4)).map((record) => record.id);
      return { records, protectedIds, newSize: rng.int(700, 900) * MB };
    },
    *shrink() {},
  };

  await forAll(evictionArb, async ({ records, protectedIds, newSize }) => {
    const meta = records.map((record) => ({
      id: record.id,
      complete: true,
      size: record.size,
      title: record.id,
      mime: 'video/mp4',
      chunkCount: 1,
      cachedAt: record.lastUsedAt,
      lastUsedAt: record.lastUsedAt,
    }));
    const chunks = records.map((record) => ({
      key: `${record.id}:0`,
      videoId: record.id,
      chunkIndex: 0,
      blob: new Blob([new Uint8Array(1)]),
    }));
    const sizes = new Map([['new', { size: newSize, fakeBlob: true }]]);

    await withMockedCacheEnv({
      meta,
      chunks,
      fetchImpl: makeVideoFetch(sizes),
      run: async () => {
        const cache = createVideoCache();
        await cache.ready();

        const protect = new Set(['new', ...protectedIds]);
        const protectedSum = records
          .filter((record) => protectedIds.includes(record.id))
          .reduce((sum, record) => sum + record.size, 0);

        const result = await cache.cacheVideo(
          { id: 'new', title: 'new', size: newSize },
          { protectedIds },
        );

        if (protectedSum + newSize > MAX_CACHE_BYTES) {
          assert.equal(result.ok, false, '受保护记录 + 新视频超出 2GB 配额时不应写入');
          const stats = cache.getStats();
          assert.ok(stats.usedBytes <= MAX_CACHE_BYTES, `缓存用量不应超过 2GB：${stats.usedBytes}`);
          const itemIds = new Set(stats.items.map((record) => record.id));
          for (const id of protectedIds) {
            assert.ok(itemIds.has(id), `protectedIds 中的 ${id} 不应被淘汰`);
            const record = records.find((r) => r.id === id);
            assert.equal(await cache.has({ id, size: record.size }), true);
          }
          return;
        }

        const active = new Map(records.map((record) => [record.id, record]));
        let used = records.reduce((sum, record) => sum + record.size, 0);
        while (used + newSize > MAX_CACHE_BYTES) {
          let victim = null;
          for (const record of active.values()) {
            if (protect.has(record.id)) continue;
            if (!victim || record.lastUsedAt < victim.lastUsedAt) victim = record;
          }
          if (!victim) break;
          active.delete(victim.id);
          used -= victim.size;
        }

        assert.equal(result.ok, true);

        const expectedIds = [...active.keys(), 'new'].sort();
        const gotIds = cache.getStats().items.map((record) => record.id).sort();
        assert.deepEqual(gotIds, expectedIds);

        for (const record of records) {
          const exists = expectedIds.includes(record.id);
          assert.equal(await cache.has({ id: record.id, size: record.size }), exists);
          assert.equal(await cache.has({ id: record.id }), exists);
        }
        assert.equal(await cache.has({ id: 'new', size: newSize }), true);

        for (const id of protectedIds) {
          assert.ok(expectedIds.includes(id), `protectedIds 中的 ${id} 不应被淘汰`);
        }

        const evicted = records.filter((record) => !expectedIds.includes(record.id));
        if (
          records.some((record) => !protect.has(record.id))
          && records.reduce((sum, record) => sum + record.size, 0) + newSize > MAX_CACHE_BYTES
        ) {
          assert.ok(evicted.length >= 1, '超出上限时应淘汰至少一条未受保护记录');
        }
        const survivingUnprotected = records.filter(
          (record) => expectedIds.includes(record.id) && !protectedIds.includes(record.id),
        );
        if (evicted.length && survivingUnprotected.length) {
          const maxEvicted = Math.max(...evicted.map((record) => record.lastUsedAt));
          const minSurviving = Math.min(...survivingUnprotected.map((record) => record.lastUsedAt));
          assert.ok(
            maxEvicted < minSurviving,
            `淘汰应按 lastUsedAt 升序：被淘汰最晚 ${maxEvicted} 应早于幸存最早 ${minSurviving}`,
          );
        }
      },
    });
  });
});

// PBT-12：动态检查 danmaku.js 是否导出 computeDanmakuLayout
test('PBT-12 弹幕排布零重叠（若导出 computeDanmakuLayout）', async (t) => {
  const mod = await import('../public/js/danmaku.js');
  const compute = mod.computeDanmakuLayout;
  if (typeof compute !== 'function') {
    t.skip('public/js/danmaku.js 当前未导出 computeDanmakuLayout，动态跳过');
    return;
  }
  const layoutArb = arb.record({
    height: arb.int(80, 1200),
    laneCount: arb.int(1, 12),
    gap: arb.int(0, 12),
    items: arb.array(
      arb.record({
        born: arb.float(0, 120),
        height: arb.int(16, 120),
      }),
      { min: 1, max: 12 },
    ),
  });
  await forAll(layoutArb, (value) => {
    const result = compute(value.items, {
      height: value.height,
      laneCount: value.laneCount,
      gap: value.gap,
    });
    const placed = Array.isArray(result) ? result : result?.items;
    assert.ok(Array.isArray(placed), 'computeDanmakuLayout 应返回排布数组');
    for (let i = 0; i + 1 < placed.length; i += 1) {
      const current = placed[i];
      const next = placed[i + 1];
      const height = Number(current.height ?? value.items[i]?.height ?? 0);
      assert.ok(Number.isFinite(current.top) && Number.isFinite(next.top));
      assert.ok(
        next.top >= current.top + height + value.gap - 1e-9,
        `相邻排布应零重叠：${next.top} >= ${current.top} + ${height} + ${value.gap}`,
      );
    }
  });
});

// PBT-18：动态检查 dom.js 导出的 computeFit
test('PBT-18 画框落在容器内且宽高比守恒（若导出 computeFit）', async (t) => {
  const domUrl = new URL('../public/js/dom.js', import.meta.url);
  let domMod = null;
  if (fs.existsSync(domUrl)) {
    domMod = await import('../public/js/dom.js');
  }
  const computeFit = domMod?.computeFit;
  if (typeof computeFit !== 'function') {
    t.skip('public/js/dom.js 当前未导出 computeFit，动态跳过');
    return;
  }
  const fitArb = arb.record({
    stageW: arb.int(48, 3000),
    stageH: arb.int(48, 2000),
    videoW: arb.int(100, 4000),
    videoH: arb.int(100, 4000),
    compareMode: arb.constantFrom('', 'split'),
    isStacked: arb.bool(),
    isFullscreen: arb.bool(),
  });
  await forAll(fitArb, (value) => {
    const opts = {
      compareMode: value.compareMode,
      isStacked: value.isStacked,
      isFullscreen: value.isFullscreen,
    };
    const fit = computeFit(value.stageW, value.stageH, value.videoW, value.videoH, opts);
    assert.ok(fit && Number.isFinite(fit.width) && Number.isFinite(fit.height));
    assert.ok(fit.width > 0 && fit.height > 0);
    assert.ok(fit.width <= value.stageW + 1e-6, '输出宽度不应超出舞台');
    assert.ok(fit.height <= value.stageH + 1e-6, '输出高度不应超出舞台');

    const aspect = value.videoW / value.videoH;
    let paneW = fit.width;
    let paneH = fit.height;
    if (value.compareMode === 'split') {
      if (fit.splitVertical) paneH = fit.height / 2;
      else paneW = fit.width / 2;
    }
    const ratioErrPx = Math.abs(paneW - paneH * aspect);
    assert.ok(ratioErrPx < 1, `单画面宽高比误差应 <1px，实际：${ratioErrPx}`);

    if (value.isStacked && !value.isFullscreen) {
      assert.equal(fit.splitVertical, false, 'isStacked && !isFullscreen 时 splitVertical 应为 false');
    }
  });
});
