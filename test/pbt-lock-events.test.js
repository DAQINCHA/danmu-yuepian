import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { forAll, arb } from './lib/pbt.js';
import { createStore } from '../lib/store.js';
import { createLocks } from '../lib/lock.js';
import { createEventHub } from '../lib/events.js';

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-pbt-lock-data-'));
process.env.DATA_DIR = dataRoot;
process.env.PUBLIC_ORIGIN = '';
const { createApiRouter } = await import('../lib/api.js');

after(() => {
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

async function withServer(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-pbt-lock-http-'));
  const dbFile = path.join(tmpDir, 'db.json');
  const lockFile = path.join(tmpDir, 'project-locks.json');
  const keyFile = path.join(tmpDir, 'session.key');
  const store = createStore(dbFile);
  store.load();
  const hub = createEventHub();
  const locks = createLocks({ file: lockFile, keyFile });
  const route = createApiRouter({ store, hub, locks });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    route(req, res, url);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ tmpDir, store, locks, base });
  } finally {
    store.flush();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function mockEvent() {
  const listeners = new Map();
  const writes = [];
  const req = {
    socket: { setTimeout() {}, setNoDelay() {} },
    on(event, fn) {
      listeners.set(event, fn);
      return this;
    },
    close() {
      const fn = listeners.get('close');
      if (fn) fn();
    },
  };
  const res = {
    status: 0,
    headers: null,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    write(chunk) {
      writes.push(String(chunk));
      return true;
    },
  };
  return { req, res };
}

test('PBT-04 event hub counts viewers and anonymous connections consistently', async () => {
  const eventArb = arb.record({
    type: arb.constantFrom('connect', 'connect', 'connect', 'disconnect'),
    vIdx: arb.int(0, 2),
    viewer: arb.constantFrom('', '   ', 'alice', 'bob', ' alice ', ' carol\t', '甲乙丙', '😀🎬', 'alice'),
    target: arb.int(0, 9999),
  });
  const seqArb = arb.record({
    events: arb.array(eventArb, { min: 4, max: 18 }),
  });
  const videoIds = ['video0001', 'video0002'];

  await forAll(seqArb, async ({ events }) => {
    const hub = createEventHub();
    const active = [];

    const assertState = () => {
      for (const videoId of videoIds) {
        const snap = hub.snapshot(videoId);
        assert.equal(hub.count(videoId), snap.count);
        assert.equal(snap.count, snap.viewers.length + snap.anon);
        assert.equal(new Set(snap.viewers).size, snap.viewers.length);
        assert.ok(snap.count >= 0 && snap.anon >= 0);
      }
    };

    for (const event of events) {
      if (event.type === 'connect') {
        const item = mockEvent();
        const videoId = videoIds[event.vIdx % videoIds.length];
        hub.handle(item.req, item.res, videoId, () => true, event.viewer);
        active.push({ ...item, videoId });
      } else if (active.length) {
        const idx = event.target % active.length;
        const [item] = active.splice(idx, 1);
        item.req.close();
      }
      assertState();
    }

    while (active.length) {
      const item = active.pop();
      item.req.close();
      assertState();
    }
    for (const videoId of videoIds) {
      assert.equal(hub.count(videoId), 0);
      assert.deepEqual(hub.snapshot(videoId), { videoId, count: 0, viewers: [], anon: 0, projectId: null });
    }
  });
});

test('PBT-05 forged or tampered dy_lock cookies cannot access locked project routes', async () => {
  await withServer(async ({ store, locks, base }) => {
    const lockedProject = store.createProject('锁着的项目');
    const unlockedProject = store.createProject('公开项目');
    const actualPassword = 'lock-pass-9f3a';
    const lockedVideo = store.insertVideo({
      id: 'b0000000-0000-4000-8000-000000000001',
      title: '锁项目视频',
      originalName: 'locked.mp4',
      file: 'b0000000-0000-4000-8000-000000000001.mp4',
      size: 1024,
      duration: 10,
      fps: 25,
      fpsSource: 'default',
      uploader: 'owner',
      projectId: lockedProject.id,
      createdAt: Date.now(),
    });
    const unlockedVideo = store.insertVideo({
      id: 'b0000000-0000-4000-8000-000000000002',
      title: '公开视频',
      originalName: 'public.mp4',
      file: 'b0000000-0000-4000-8000-000000000002.mp4',
      size: 1024,
      duration: 10,
      fps: 25,
      fpsSource: 'default',
      uploader: 'owner',
      projectId: unlockedProject.id,
      createdAt: Date.now() + 1,
    });
    store.setProjectSummary(lockedProject.id, {
      pitfalls: ['锁项目的避坑总结不能泄露'],
      tips: ['锁项目的经验总结不能泄露'],
    }, 'owner');
    locks.set(lockedProject.id, {
      name: lockedProject.name,
      password: actualPassword,
      hint: '私有提示',
      setBy: 'owner',
    });

    const issueCookie = (projectId) => {
      const headers = {};
      const res = {
        setHeader(name, value) {
          headers[name] = value;
        },
      };
      locks.grant({ headers: {} }, res, projectId);
      const raw = headers['Set-Cookie'];
      return raw.slice(raw.indexOf('=') + 1, raw.indexOf(';'));
    };
    const lockedValidCookie = issueCookie(lockedProject.id);
    const otherValidCookie = issueCookie(unlockedProject.id);

    const assertBlocked = async (cookie, wrongPassword) => {
      let safeCookie = cookie;
      if (safeCookie === lockedValidCookie) safeCookie = `${safeCookie}x`;
      let wrong = wrongPassword || 'wrong-password';
      if (wrong === actualPassword) wrong = `${wrong}x`;
      const headers = { cookie: `dy_lock=${safeCookie}` };

      const videoRes = await fetch(`${base}/api/videos/${lockedVideo.id}`, { headers });
      assert.equal(videoRes.status, 403);
      await videoRes.arrayBuffer();

      const fileRes = await fetch(`${base}/api/videos/${lockedVideo.id}/file`, { headers });
      assert.equal(fileRes.status, 403);
      await fileRes.arrayBuffer();

      const commentRes = await fetch(`${base}/api/videos/${lockedVideo.id}/comments`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ text: '伪造弹幕', author: 'mallory', time: 0 }),
      });
      assert.equal(commentRes.status, 403);
      await commentRes.arrayBuffer();

      const patchProjectRes = await fetch(`${base}/api/projects/${lockedProject.id}`, {
        method: 'PATCH',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ name: '被篡改的项目名' }),
      });
      assert.equal(patchProjectRes.status, 403);
      await patchProjectRes.arrayBuffer();

      try {
        const deleteProjectRes = await fetch(`${base}/api/projects/${lockedProject.id}`, {
          method: 'DELETE',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ password: wrong }),
        });
        assert.ok([400, 403].includes(deleteProjectRes.status));
        await deleteProjectRes.arrayBuffer();
      } finally {
        locks.noteOk('127.0.0.1', lockedProject.id);
        locks.noteOk('::1', lockedProject.id);
      }

      const patchVideoRes = await fetch(`${base}/api/videos/${unlockedVideo.id}`, {
        method: 'PATCH',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: lockedProject.id }),
      });
      assert.equal(patchVideoRes.status, 403);
      await patchVideoRes.arrayBuffer();
      assert.equal(store.findVideo(unlockedVideo.id)?.projectId, unlockedProject.id);

      const catalogRes = await fetch(`${base}/api/projects`, { headers });
      assert.equal(catalogRes.status, 200);
      const catalog = await catalogRes.json();
      const listed = catalog.projects.find((item) => item.id === lockedProject.id);
      assert.ok(listed);
      assert.equal(listed.locked, true);
      assert.equal(listed.summary, '');
      assert.deepEqual(listed.summaryPitfalls, []);
      assert.deepEqual(listed.summaryTips, []);
      assert.equal(listed.summaryUpdatedAt, null);
      assert.equal(listed.summaryUpdatedBy, '');
      assert.ok(!JSON.stringify(listed).includes('锁项目的避坑总结'));
      assert.ok(!JSON.stringify(listed).includes('锁项目的经验总结'));
    };

    const flipped = [...lockedValidCookie];
    const flipIdx = lockedValidCookie.length - 1;
    flipped[flipIdx] = flipped[flipIdx] === 'A' ? 'B' : 'A';
    const explicitCookies = [
      '',
      'forged',
      'abc.def',
      lockedValidCookie.slice(0, Math.floor(lockedValidCookie.length / 2)),
      lockedValidCookie.slice(0, lockedValidCookie.length - 1),
      flipped.join(''),
      otherValidCookie,
      `${lockedValidCookie}x`,
    ];
    for (const cookie of explicitCookies) {
      await assertBlocked(cookie, 'wrong-password');
    }

    const cookieArb = arb.record({
      mode: arb.constantFrom('forged', 'truncate', 'flip', 'append', 'otherProject'),
      cut: arb.int(0, 100000),
      idx: arb.int(0, 100000),
      alt: arb.constantFrom('A', 'B', 'C', '_', '-', '0', 'x'),
      forged: arb.string({
        min: 0,
        max: 90,
        charset: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-',
      }),
      wrongPassword: arb.string({
        min: 1,
        max: 24,
        charset: 'abcdefghijklmnopqrstuvwxyz0123456789',
      }),
    });

    await forAll(cookieArb, async ({ mode, cut, idx, alt, forged, wrongPassword }) => {
      let cookie;
      if (mode === 'forged') {
        cookie = forged;
      } else if (mode === 'otherProject') {
        cookie = otherValidCookie;
      } else if (mode === 'truncate') {
        cookie = lockedValidCookie.slice(0, cut % lockedValidCookie.length);
      } else if (mode === 'flip') {
        const chars = [...lockedValidCookie];
        const pos = idx % chars.length;
        let replacement = alt;
        if (replacement === chars[pos]) replacement = chars[pos] === 'A' ? 'B' : 'A';
        chars[pos] = replacement;
        cookie = chars.join('');
      } else {
        cookie = `${lockedValidCookie}${alt}`;
      }
      await assertBlocked(cookie, wrongPassword);
    }, { runs: 25 });
  });
});

test('PBT-06 noteFail throttle math and noteOk reset', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-pbt-lock-throttle-'));
  try {
    await forAll(arb.int(1, 12), async (k) => {
      const locks = createLocks({
        file: path.join(tmpDir, `locks-${k}.json`),
        keyFile: path.join(tmpDir, `key-${k}`),
      });
      const ip = '203.0.113.7';
      const projectId = 'p-throttle';
      let lastWait = 0;
      for (let j = 1; j <= k; j += 1) {
        const remaining = locks.noteFail(ip, projectId);
        const gate = locks.throttle(ip, projectId);
        if (j < 5) {
          assert.equal(remaining, 5 - j);
          assert.equal(gate.blocked, false);
          assert.equal(gate.wait, 0);
        } else {
          assert.equal(remaining, 0);
          assert.equal(gate.blocked, true);
          assert.ok(gate.wait > 0);
          assert.ok(gate.wait <= 300);
          assert.ok(gate.wait >= lastWait);
          lastWait = gate.wait;
        }
      }
      locks.noteOk(ip, projectId);
      const cleared = locks.throttle(ip, projectId);
      assert.equal(cleared.blocked, false);
      assert.equal(cleared.wait, 0);
      assert.equal(locks.noteFail(ip, projectId), 4);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PBT-06 corrupted lock JSON keeps last valid snapshot', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-pbt-lock-json-'));
  const lockFile = path.join(tmpDir, 'project-locks.json');
  const keyFile = path.join(tmpDir, 'session.key');
  const originalWarn = console.warn;
  try {
    const locks = createLocks({ file: lockFile, keyFile });
    locks.set('locked-project', {
      name: '锁项目',
      password: 'secret-pass-xyz',
      hint: '原始提示',
      setBy: 'owner',
    });
    assert.equal(locks.isLocked('locked-project'), true);
    assert.equal(locks.verify('locked-project', 'secret-pass-xyz'), true);
    assert.equal(locks.verify('locked-project', 'wrong'), false);

    const invalidArb = arb.record({
      prefix: arb.constantFrom('@', '<', 'not-json:', '}', ']'),
      body: arb.unicodeString({ min: 0, max: 80 }),
      tail: arb.string({ min: 0, max: 40, charset: '{}[]":,\\ abcXYZ0123' }),
    });

    console.warn = () => {};
    await forAll(invalidArb, async ({ prefix, body, tail }) => {
      const junk = `${prefix}${body}${tail}`;
      fs.writeFileSync(lockFile, junk);
      assert.equal(locks.isLocked('locked-project'), true);
      assert.equal(locks.verify('locked-project', 'secret-pass-xyz'), true);
      assert.equal(locks.verify('locked-project', 'wrong'), false);
      assert.deepEqual(locks.info('locked-project'), { locked: true, hint: '原始提示' });
    });
  } finally {
    console.warn = originalWarn;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
