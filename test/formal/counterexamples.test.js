import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

import { createStore } from '../../lib/store.js';
import { createLocks } from '../../lib/lock.js';
import { createEventHub } from '../../lib/events.js';
import { createMediaWorker } from '../../lib/media.js';
import { createVideoCache } from '../../public/js/video-cache.js';

// config.js reads DATA_DIR when imported. Point it at an isolated temp dir before
// dynamically importing api.js so API fixtures never touch the repository's data/.
const CONFIG_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-counterexamples-config-'));
process.env.DATA_DIR = CONFIG_TMP;
const { createApiRouter } = await import('../../lib/api.js');

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

after(() => {
  fs.rmSync(CONFIG_TMP, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, timeoutMs = 600, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(stepMs);
  }
  return check();
}

async function startServerFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-counterexamples-http-'));
  const store = createStore(path.join(dir, 'db.json'));
  store.load();
  const locks = createLocks({
    file: path.join(dir, 'locks.json'),
    keyFile: path.join(dir, 'session.key'),
  });
  const hub = createEventHub();
  const route = createApiRouter({ store, hub, locks });

  const server = http.createServer(async (req, res) => {
    try {
      await route(req, res, new URL(req.url, 'http://127.0.0.1'));
    } catch (err) {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
      if (!res.writableEnded) res.end(err?.message || 'error');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  return {
    dir,
    store,
    locks,
    hub,
    server,
    base,
    async close() {
      try {
        store.flush();
      } catch {
        /* ignore cleanup flush errors */
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function jsonFetch(url, { method = 'GET', body, headers = {}, signal } = {}) {
  const finalHeaders = { ...headers };
  let payload;
  if (body !== undefined) {
    finalHeaders['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(url, { method, headers: finalHeaders, body: payload, signal });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON response */
  }
  return { res, status: res.status, headers: res.headers, text, json };
}

function cookieHeader(res) {
  const values = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean);
  return values.map((value) => value.split(';')[0]).join('; ');
}

async function connectSSE(url, headers = {}) {
  const controller = new AbortController();
  const res = await fetch(url, { headers, signal: controller.signal });
  let text = '';
  const decoder = new TextDecoder();
  const reader = res.body?.getReader();
  if (reader) {
    (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) text += decoder.decode(value, { stream: true });
        }
      } catch {
        /* aborted */
      }
    })();
  }
  return {
    res,
    status: res.status,
    get text() {
      return text;
    },
    close() {
      controller.abort();
      try {
        reader?.cancel().catch(() => {});
      } catch {
        /* ignore */
      }
    },
  };
}

function makeTempStore(prefix = 'dy-counterexamples-store-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const file = path.join(dir, 'db.json');
  const store = createStore(file);
  store.load();
  return {
    dir,
    file,
    store,
    cleanup() {
      try {
        store.flush();
      } catch {
        /* ignore */
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('INV-B1: changing project password immediately invalidates old unlock cookies', async () => {
  const env = await startServerFixture();
  try {
    const created = await jsonFetch(`${env.base}/api/projects`, {
      method: 'POST',
      body: { name: '密码项目', password: 'pass1' },
    });
    assert.equal(created.status, 201);
    const projectId = created.json.project.id;
    const oldCookie = cookieHeader(created.res);
    assert.match(oldCookie, /dy_lock=/);

    const videoId = '11111111-1111-4111-8111-111111111111';
    env.store.insertVideo({
      id: videoId,
      title: '受保护视频',
      file: 'clip.mp4',
      projectId,
      uploader: 'tester',
      createdAt: Date.now(),
      duration: 10,
      fps: 25,
    });

    const changed = await jsonFetch(`${env.base}/api/projects/${projectId}/password`, {
      method: 'POST',
      headers: { Cookie: oldCookie },
      body: { currentPassword: 'pass1', password: 'pass2' },
    });
    assert.equal(changed.status, 200);

    const access = await jsonFetch(`${env.base}/api/videos/${videoId}`, {
      headers: { Cookie: oldCookie },
    });
    assert.equal(access.status, 403);
  } finally {
    await env.close();
  }
});

test('INV-B2: SSE presence events for locked projects never leak to unauthorized clients', async () => {
  const env = await startServerFixture();
  let clientA = null;
  let clientB = null;
  try {
    const created = await jsonFetch(`${env.base}/api/projects`, {
      method: 'POST',
      body: { name: '上锁项目', password: 'pass1' },
    });
    assert.equal(created.status, 201);
    const projectId = created.json.project.id;

    const videoId = '22222222-2222-4222-8222-222222222222';
    env.store.insertVideo({
      id: videoId,
      title: '秘密版本',
      file: 'secret.mp4',
      projectId,
      uploader: 'tester',
      createdAt: Date.now(),
      duration: 8,
      fps: 25,
    });

    clientA = await connectSSE(`${env.base}/api/events`);
    assert.equal(clientA.status, 200);

    const unlocked = await jsonFetch(`${env.base}/api/projects/${projectId}/unlock`, {
      method: 'POST',
      body: { password: 'pass1' },
    });
    assert.equal(unlocked.status, 200);
    const cookie = cookieHeader(unlocked.res);

    clientB = await connectSSE(
      `${env.base}/api/events?video=${videoId}&author=SecretReviewer`,
      { Cookie: cookie },
    );
    assert.equal(clientB.status, 200);

    await sleep(150);
    assert.ok(!clientA.text.includes(videoId), 'unauthorized client received videoId in SSE');
    assert.ok(!clientA.text.includes('SecretReviewer'), 'unauthorized client received viewer name in SSE');
  } finally {
    clientA?.close();
    clientB?.close();
    await env.close();
  }
});

test('INV-B3: rate-limit cooldown cannot be cleared by flooding 2001 fake project keys', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-counterexamples-lock-'));
  try {
    const locks = createLocks({
      file: path.join(dir, 'locks.json'),
      keyFile: path.join(dir, 'session.key'),
    });
    const ip = '203.0.113.7';
    for (let i = 0; i < 5; i += 1) locks.noteFail(ip, 'p0');
    assert.equal(locks.throttle(ip, 'p0').blocked, true);

    for (let i = 1; i <= 2050; i += 1) locks.noteFail(ip, `fake-${i}`);
    assert.equal(locks.throttle(ip, 'p0').blocked, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('INV-B4: PATCH /api/videos/:id title rename broadcasts video:updated via SSE', async () => {
  const env = await startServerFixture();
  let sse = null;
  try {
    const videoId = '44444444-4444-4444-8444-444444444444';
    env.store.insertVideo({
      id: videoId,
      title: 'Old-Title',
      file: 'clip.mp4',
      projectId: null,
      uploader: 'tester',
      createdAt: Date.now(),
      duration: 10,
      fps: 25,
    });

    sse = await connectSSE(`${env.base}/api/events`);
    assert.equal(sse.status, 200);

    const patched = await jsonFetch(`${env.base}/api/videos/${videoId}`, {
      method: 'PATCH',
      body: { title: 'Renamed-Title-42' },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.video.title, 'Renamed-Title-42');

    const gotEvent = await waitFor(
      () => sse.text.includes('event: video:updated') && sse.text.includes('Renamed-Title-42'),
    );
    assert.ok(gotEvent, `expected video:updated SSE, got: ${sse.text}`);
  } finally {
    sse?.close();
    await env.close();
  }
});

test('INV-B5: store.listAnnotations returns annotations sorted ascending by start time', async () => {
  const temp = makeTempStore('dy-counterexamples-b5-');
  try {
    const { store } = temp;
    store.insertAnnotation({ videoId: 'v-b5', start: 10, end: 12, strokes: [], author: 'a' });
    await sleep(5);
    store.insertAnnotation({ videoId: 'v-b5', start: 2, end: 4, strokes: [], author: 'a' });

    const list = store.listAnnotations('v-b5');
    assert.equal(list.length, 2);
    assert.equal(list[0].start, 2);
  } finally {
    temp.cleanup();
  }
});

test('INV-B6: GET /api/events?video=<missing> responds 404 promptly instead of hanging', async () => {
  const env = await startServerFixture();
  try {
    const missing = '00000000-0000-0000-0000-000000000000';
    let response;
    try {
      response = await fetch(`${env.base}/api/events?video=${missing}`, {
        signal: AbortSignal.timeout(1200),
      });
    } catch (err) {
      assert.fail(`expected prompt 404, got ${err?.name || 'error'}: ${err?.message || err}`);
    }
    assert.equal(response.status, 404);
    await response.text();
  } finally {
    await env.close();
  }
});

test('INV-B7: POST /api/videos/:id/annotations rejects end beyond video duration', async () => {
  const env = await startServerFixture();
  try {
    const videoId = '77777777-7777-4777-8777-777777777777';
    env.store.insertVideo({
      id: videoId,
      title: '短片',
      file: 'short.mp4',
      projectId: null,
      uploader: 'tester',
      createdAt: Date.now(),
      duration: 10,
      fps: 25,
    });

    const created = await jsonFetch(`${env.base}/api/videos/${videoId}/annotations`, {
      method: 'POST',
      body: {
        start: 50,
        end: 52,
        strokes: [{ color: '#ff5a4d', width: 0.005, points: [[0.1, 0.1], [0.2, 0.2]] }],
        author: 'tester',
      },
    });
    assert.equal(created.status, 400);
  } finally {
    await env.close();
  }
});

test('INV-B8: finalized project rejects invalid summary types without wiping existing summary', async () => {
  const env = await startServerFixture();
  try {
    const project = env.store.createProject('定稿项目');
    const videoId = '88888888-8888-4888-8888-888888888888';
    env.store.insertVideo({
      id: videoId,
      title: '最终版',
      file: 'final.mp4',
      projectId: project.id,
      uploader: 'tester',
      createdAt: Date.now(),
      duration: 10,
      fps: 25,
    });
    env.store.setProjectSummary(project.id, {
      pitfalls: ['避坑第一条内容长度足够超过十五个字'],
      tips: ['经验第一条内容长度足够超过十五个字'],
    }, 'tester');
    env.store.setProjectFinal(project.id, videoId);

    const before = env.store.findProject(project.id);
    const invalid = await jsonFetch(`${env.base}/api/projects/${project.id}`, {
      method: 'PATCH',
      body: { summaryPitfalls: 123 },
    });
    assert.equal(invalid.status, 400);

    let afterInvalid = env.store.findProject(project.id);
    assert.deepEqual(afterInvalid.summaryPitfalls, before.summaryPitfalls);
    assert.deepEqual(afterInvalid.summaryTips, before.summaryTips);
    assert.equal(afterInvalid.summaryUpdatedAt, before.summaryUpdatedAt);

    const snapshot = {
      summary: afterInvalid.summary,
      summaryPitfalls: [...afterInvalid.summaryPitfalls],
      summaryTips: [...afterInvalid.summaryTips],
      summaryUpdatedAt: afterInvalid.summaryUpdatedAt,
      summaryUpdatedBy: afterInvalid.summaryUpdatedBy,
    };
    await jsonFetch(`${env.base}/api/projects/${project.id}`, {
      method: 'PATCH',
      body: { summary: '' },
    });

    afterInvalid = env.store.findProject(project.id);
    assert.deepEqual(afterInvalid.summaryPitfalls, snapshot.summaryPitfalls);
    assert.deepEqual(afterInvalid.summaryTips, snapshot.summaryTips);
    assert.equal(afterInvalid.summaryUpdatedAt, snapshot.summaryUpdatedAt);
    assert.equal(afterInvalid.summaryUpdatedBy, snapshot.summaryUpdatedBy);
  } finally {
    await env.close();
  }
});

test('INV-B9: store insert methods never let caller input overwrite server-generated id or done', async () => {
  const temp = makeTempStore('dy-counterexamples-b9-');
  try {
    const { store } = temp;

    const comment = store.insertComment({
      id: 'evil-id',
      done: true,
      videoId: 'v1',
      time: 1,
      text: 'hi',
      author: 'a',
    });
    assert.notEqual(comment.id, 'evil-id');
    assert.equal(comment.done, false);

    const annotation = store.insertAnnotation({
      id: 'evil-ann-id',
      done: true,
      videoId: 'v1',
      start: 1,
      end: 2,
      strokes: [],
      author: 'a',
    });
    assert.notEqual(annotation.id, 'evil-ann-id');
    assert.equal(annotation.done, false);

    const parent = store.insertComment({
      videoId: 'v1',
      time: 2,
      text: 'parent',
      author: 'a',
    });
    const replied = store.addReply('comment', parent.id, {
      id: 'evil-reply-id',
      author: 'b',
      text: 'reply',
    });
    assert.ok(replied, 'addReply should attach to the parent comment');
    assert.notEqual(replied.reply.id, 'evil-reply-id');
  } finally {
    temp.cleanup();
  }
});

test('INV-B10: SSE broadcast isolates broken client socket errors', () => {
  const hub = createEventHub();
  const req1 = {
    socket: { setTimeout() {}, setNoDelay() {} },
    on() {
      return this;
    },
  };
  const brokenRes = {
    writeHead() {},
    write() {
      throw new Error('EPIPE');
    },
  };
  const received = [];
  const healthyRes = {
    writeHead() {},
    write(chunk) {
      received.push(String(chunk));
      return true;
    },
  };
  const req2 = {
    socket: { setTimeout() {}, setNoDelay() {} },
    on() {
      return this;
    },
  };

  let registerError = null;
  try {
    hub.handle(req1, brokenRes, 'video-1', () => true, 'broken');
  } catch (err) {
    registerError = err;
  }
  hub.handle(req2, healthyRes, 'video-1', () => true, 'healthy');
  hub.broadcast('ping', { ok: 1 });

  assert.equal(registerError, null, `broken SSE registration should not throw: ${registerError}`);
  assert.ok(
    received.some((chunk) => chunk.includes('event: ping') && chunk.includes('"ok":1')),
    'healthy SSE client should still receive broadcast events',
  );
});

test('INV-B11: media worker skips writing artifacts if video was deleted during processing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-counterexamples-media-'));
  const uploadsDir = path.join(dir, 'uploads');
  const coversDir = path.join(dir, 'covers');
  const waveformsDir = path.join(dir, 'waveforms');
  const thumbsDir = path.join(dir, 'thumbs');
  fs.mkdirSync(uploadsDir, { recursive: true });

  const oldFfmpeg = process.env.FFMPEG_PATH;
  const oldFfprobe = process.env.FFPROBE_PATH;
  let worker = null;
  let store = null;
  try {
    const fakeBin = path.join(dir, 'fake-ffmpeg');
    fs.writeFileSync(
      fakeBin,
      `#!${process.execPath}\n`
        + "const args = process.argv.slice(2).join(' ');\n"
        + "if (args.includes('f32le')) {\n"
        + '  setTimeout(() => {\n'
        + '    const buf = Buffer.alloc(64);\n'
        + '    for (let i = 0; i < 16; i += 1) buf.writeFloatLE(0.5, i * 4);\n'
        + '    process.stdout.write(buf);\n'
        + '    process.exit(0);\n'
        + '  }, 250);\n'
        + '} else {\n'
        + '  process.exit(0);\n'
        + '}\n',
      { mode: 0o755 },
    );
    fs.chmodSync(fakeBin, 0o755);

    process.env.FFMPEG_PATH = fakeBin;
    process.env.FFPROBE_PATH = fakeBin;

    const videoId = 'b11aaaaa-1111-4111-8111-111111111111';
    fs.writeFileSync(path.join(uploadsDir, 'clip.mp4'), Buffer.from('fake-video-bytes'));
    store = createStore(path.join(dir, 'db.json'));
    store.load();
    store.insertVideo({
      id: videoId,
      title: '待处理视频',
      file: 'clip.mp4',
      size: 16,
      duration: 5,
      fps: 25,
      fpsSource: 'default',
      uploader: 'tester',
      projectId: null,
      createdAt: Date.now(),
    });

    worker = createMediaWorker({
      store,
      hub: createEventHub(),
      uploadsDir,
      coversDir,
      waveformsDir,
      thumbsDir,
    });
    const status = await worker.init();
    assert.equal(status.enabled, true);

    worker.enqueue(videoId, { highPriority: true });
    await sleep(80);
    store.deleteVideo(videoId);
    await sleep(450);

    const waveformFile = path.join(waveformsDir, `${videoId}.json`);
    assert.equal(fs.existsSync(waveformFile), false, 'deleted video must not get media artifacts written');
  } finally {
    try {
      worker?.close();
    } catch {
      /* ignore */
    }
    try {
      store?.flush();
    } catch {
      /* ignore */
    }
    if (oldFfmpeg === undefined) delete process.env.FFMPEG_PATH;
    else process.env.FFMPEG_PATH = oldFfmpeg;
    if (oldFfprobe === undefined) delete process.env.FFPROBE_PATH;
    else process.env.FFPROBE_PATH = oldFfprobe;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('INV-B12: store schedules retry instead of silently dropping dirty state on transient write failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-counterexamples-retry-'));
  let store = null;
  try {
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    let dbFile;
    if (isRoot) {
      dbFile = path.join(dir, 'missing-parent', 'db.json');
    } else {
      fs.chmodSync(dir, 0o500);
      dbFile = path.join(dir, 'db.json');
    }

    store = createStore(dbFile);
    store.load();
    store.insertVideo({
      id: 'b12-video',
      title: '待重试',
      file: 'clip.mp4',
      projectId: null,
      uploader: 'tester',
      createdAt: Date.now(),
    });
    await sleep(200);

    if (isRoot) {
      fs.mkdirSync(path.join(dir, 'missing-parent'), { recursive: true });
    } else {
      fs.chmodSync(dir, 0o700);
    }
    await sleep(400);

    assert.equal(fs.existsSync(dbFile), true, 'dirty store state should retry and flush to disk');
    const parsed = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    assert.ok(parsed.videos.some((video) => video.id === 'b12-video'));
  } finally {
    if (!(typeof process.getuid === 'function' && process.getuid() === 0)) {
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        /* ignore */
      }
    }
    try {
      store?.flush();
    } catch {
      /* ignore */
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('INV-F1: createVideoCache never exceeds 2GB quota when protected videos fill cache', async () => {
  const META_STORE = 'meta';
  const CHUNKS_STORE = 'chunks';
  const DB_NAME = 'danmu-yuepian-video-cache';

  function makeRequest(run) {
    const req = { result: undefined, error: undefined, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = run();
        req.onsuccess?.();
      } catch (err) {
        req.error = err;
        req.onerror?.();
      }
    });
    return req;
  }

  function makeStoreAccessor(storeRec) {
    return {
      put(value) {
        return makeRequest(() => {
          storeRec.data.set(value[storeRec.keyPath], value);
          return value[storeRec.keyPath];
        });
      },
      delete(key) {
        return makeRequest(() => {
          storeRec.data.delete(key);
          return undefined;
        });
      },
      clear() {
        return makeRequest(() => {
          storeRec.data.clear();
          return undefined;
        });
      },
      getAll() {
        return makeRequest(() => [...storeRec.data.values()]);
      },
      createIndex(name, field) {
        storeRec.indexes.set(name, { field });
        return { name, field };
      },
      index(name) {
        const idx = storeRec.indexes.get(name);
        if (!idx) throw new Error(`missing index ${name}`);
        return {
          getAll(key) {
            return makeRequest(() => [...storeRec.data.values()].filter((value) => value[idx.field] === key));
          },
          openKeyCursor(key) {
            const req = { result: null, error: undefined, onsuccess: null, onerror: null };
            const keys = [...storeRec.data.values()]
              .filter((value) => value[idx.field] === key)
              .map((value) => value[storeRec.keyPath]);
            let pos = 0;
            const step = () => {
              if (pos < keys.length) {
                const primaryKey = keys[pos];
                req.result = {
                  primaryKey,
                  continue() {
                    pos += 1;
                    queueMicrotask(step);
                  },
                };
              } else {
                req.result = null;
              }
              req.onsuccess?.();
            };
            queueMicrotask(step);
            return req;
          },
        };
      },
    };
  }

  function makeDatabase() {
    const stores = new Map();
    return {
      _stores: stores,
      objectStoreNames: { contains: (name) => stores.has(name) },
      createObjectStore(name, opts = {}) {
        const rec = { keyPath: opts.keyPath, data: new Map(), indexes: new Map() };
        stores.set(name, rec);
        return makeStoreAccessor(rec);
      },
      transaction(storeNames) {
        const names = Array.isArray(storeNames) ? storeNames : [storeNames];
        if (names.some((name) => !stores.has(name))) throw new Error('missing object store');
        const tx = {
          error: undefined,
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore(name) {
            const rec = stores.get(name);
            if (!rec) throw new Error(`missing object store ${name}`);
            return makeStoreAccessor(rec);
          },
        };
        setTimeout(() => {
          try {
            tx.oncomplete?.();
          } catch (err) {
            tx.error = err;
            tx.onerror?.();
          }
        }, 0);
        return tx;
      },
    };
  }

  const databases = new Map();
  const sizeV1 = 800 * 1024 * 1024;
  const sizeV2 = 800 * 1024 * 1024;
  const mockIndexedDB = {
    open(name) {
      const req = {
        result: null,
        error: undefined,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        let db = databases.get(name);
        const fresh = !db;
        if (!db) {
          db = makeDatabase();
          databases.set(name, db);
        }
        req.result = db;
        if (fresh) {
          try {
            req.onupgradeneeded?.();
          } catch (err) {
            req.error = err;
            req.onerror?.();
            return;
          }
          const now = Date.now();
          const metaData = db._stores.get(META_STORE).data;
          const chunkData = db._stores.get(CHUNKS_STORE).data;
          for (const [id, size, lastUsedAt] of [['v1', sizeV1, now - 1000], ['v2', sizeV2, now - 2000]]) {
            metaData.set(id, {
              id,
              complete: true,
              size,
              mime: 'video/mp4',
              title: id,
              chunkCount: 1,
              cachedAt: now - 5000,
              lastUsedAt,
            });
            const chunkKey = `${id}:0`;
            chunkData.set(chunkKey, {
              key: chunkKey,
              videoId: id,
              chunkIndex: 0,
              blob: new Blob(['x'], { type: 'video/mp4' }),
            });
          }
        }
        req.onsuccess?.();
      });
      return req;
    },
  };

  const oldFetch = globalThis.fetch;
  const hadIndexedDB = 'indexedDB' in globalThis;
  const oldIndexedDB = globalThis.indexedDB;
  const hadKeyRange = 'IDBKeyRange' in globalThis;
  const oldKeyRange = globalThis.IDBKeyRange;

  try {
    globalThis.indexedDB = mockIndexedDB;
    globalThis.IDBKeyRange = { only: (value) => value };
    globalThis.fetch = async (url) => {
      const requestedSize = 600 * 1024 * 1024;
      const headers = new Map([
        ['content-type', 'video/mp4'],
        ['content-length', String(requestedSize)],
      ]);
      return {
        ok: true,
        status: 200,
        url: String(url),
        headers: { get: (name) => headers.get(String(name).toLowerCase()) ?? null },
        body: {
          getReader() {
            return {
              async read() {
                return { done: true, value: undefined };
              },
              async cancel() {},
            };
          },
        },
      };
    };

    const cache = createVideoCache();
    assert.equal(await cache.ready(), true);
    const seeded = cache.getStats();
    assert.ok(seeded.usedBytes > 1.5 * 1024 ** 3, 'seeded protected entries should occupy ~1.6GB');

    const result = await cache.cacheVideo(
      { id: 'v3', size: 600 * 1024 * 1024, title: 'big' },
      { protectedIds: ['v1', 'v2'] },
    );
    assert.equal(result.ok, false);
    assert.ok(cache.getStats().usedBytes <= 2 * 1024 ** 3);
  } finally {
    if (hadKeyRange) globalThis.IDBKeyRange = oldKeyRange;
    else delete globalThis.IDBKeyRange;
    if (hadIndexedDB) globalThis.indexedDB = oldIndexedDB;
    else delete globalThis.indexedDB;
    globalThis.fetch = oldFetch;
  }
});

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function findMatchingBrace(text, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function collectMediaBlocks(css) {
  const blocks = [];
  const re = /@media\b/g;
  let match;
  while ((match = re.exec(css))) {
    const open = css.indexOf('{', match.index);
    if (open < 0) break;
    const condition = css.slice(match.index + '@media'.length, open).trim();
    const end = findMatchingBrace(css, open);
    if (end < 0) break;
    blocks.push({ condition, body: css.slice(open + 1, end) });
    re.lastIndex = match.index + '@media'.length;
  }
  return blocks;
}

test('INV-F10: CSS print isolation, safe-area preservation, and no film .dm backdrop-filter', () => {
  const stylesCss = stripCssComments(
    fs.readFileSync(path.join(ROOT_DIR, 'public', 'styles.css'), 'utf8'),
  );
  const filmCss = stripCssComments(
    fs.readFileSync(path.join(ROOT_DIR, 'public', 'skin-film.css'), 'utf8'),
  );

  // 1. No unqualified max-width media queries after @media print.
  const printIndex = stylesCss.indexOf('@media print');
  assert.ok(printIndex >= 0, 'styles.css should contain @media print');
  const afterPrint = stylesCss.slice(printIndex);
  const unqualifiedAfterPrint = [...afterPrint.matchAll(/@media\s*\(\s*max-width\s*:/g)]
    .map((match) => match[0]);
  assert.deepEqual(
    unqualifiedAfterPrint,
    [],
    'max-width media queries after @media print must be limited to screen',
  );

  // 2. Narrow-screen #ask-modal rules must not use bare padding: 16px without env(safe-area...).
  const askModalViolations = [];
  for (const block of collectMediaBlocks(stylesCss)) {
    if (!/max-width\s*:/.test(block.condition)) continue;
    if (/\bprint\b/.test(block.condition)) continue;
    const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
    let rule;
    while ((rule = ruleRe.exec(block.body))) {
      const selector = rule[1].trim();
      if (!/#ask-modal(?![-\w])/.test(selector)) continue;
      const declarations = rule[2].split(';').map((part) => part.trim()).filter(Boolean);
      for (const decl of declarations) {
        const colon = decl.indexOf(':');
        if (colon < 0) continue;
        const prop = decl.slice(0, colon).trim().toLowerCase();
        const value = decl.slice(colon + 1).trim();
        if (prop.startsWith('padding') && /\b16px\b/.test(value) && !/env\(/i.test(value)) {
          askModalViolations.push(`${selector} { ${decl} }`);
        }
      }
    }
  }
  assert.deepEqual(
    askModalViolations,
    [],
    '#ask-modal in narrow media queries must preserve env(safe-area-inset-top)',
  );

  // 3. The film skin .dm bubble must not use backdrop-filter: blur.
  const dmBackdropViolations = [];
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let rule;
  while ((rule = ruleRe.exec(filmCss))) {
    const selector = rule[1].trim();
    if (!/(?:^|[^a-zA-Z0-9_-])\.dm(?![a-zA-Z0-9_-])/.test(selector)) continue;
    if (/backdrop-filter\s*:\s*blur/i.test(rule[2])) {
      dmBackdropViolations.push(selector);
    }
  }
  assert.deepEqual(
    dmBackdropViolations,
    [],
    'film skin .dm bubble rules must not use backdrop-filter: blur',
  );
});
