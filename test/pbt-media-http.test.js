import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Writable } from 'node:stream';
import { forAll, arb } from './lib/pbt.js';
import { createStore } from '../lib/store.js';
import { createLocks } from '../lib/lock.js';
import { createEventHub } from '../lib/events.js';
import {
  normalizeFps,
  parseJpegDimensions,
  computePeaksFromFloat32Stream,
} from '../lib/media.js';

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-pbt-media-data-'));
process.env.DATA_DIR = dataRoot;
process.env.PUBLIC_ORIGIN = '';
const { uploadsDir } = await import('../lib/config.js');
const { createApiRouter } = await import('../lib/api.js');
const { serveStatic, requestPublicOrigin } = await import('../lib/static.js');

after(() => {
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

async function withMediaServer(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-pbt-media-http-'));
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
  const written = new Set();
  try {
    await fn({ tmpDir, store, locks, base, written });
  } finally {
    store.flush();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    for (const file of written) {
      try { fs.unlinkSync(file); } catch { /* 已清理 */ }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function addTestVideo(store, { id, content, written, title = '测试视频', projectId = null, originalName = 'video.mp4' }) {
  fs.mkdirSync(uploadsDir, { recursive: true });
  const fileName = `${id}.mp4`;
  const filePath = path.join(uploadsDir, fileName);
  fs.writeFileSync(filePath, content);
  written.add(filePath);
  return store.insertVideo({
    id,
    title,
    originalName,
    file: fileName,
    size: content.length,
    duration: 10,
    fps: 25,
    fpsSource: 'default',
    uploader: 'tester',
    projectId,
    createdAt: Date.now(),
  });
}

test('PBT-07 normalizeFps is idempotent, nearest-neighbour and rejects non-positive', async () => {
  const valuesArb = arb.oneOf(
    arb.float(0.01, 240),
    arb.int(1, 240),
    arb.weirdNumber(),
    arb.constantFrom(
      23.976, 23.976023976, 24, 24.0,
      29.97, 29.97002997, 30,
      59.94, 59.94005994, 60,
      23.975, 24.02, 29.96, 30.03, 59.93, 60.05,
    ),
  );
  await forAll(valuesArb, (raw) => {
    const once = normalizeFps(raw);
    assert.equal(normalizeFps(once), once);
    if (typeof raw === 'number' && (!Number.isFinite(raw) || raw <= 0)) {
      assert.equal(once, null);
    }
  });

  for (const bad of [0, -0, -1, -23.976, NaN, Infinity, -Infinity]) {
    assert.equal(normalizeFps(bad), null);
  }
  assert.equal(normalizeFps(23.976), 23.976);
  assert.equal(normalizeFps(23.976023976), 23.976);
  assert.equal(normalizeFps(24), 24);
  assert.equal(normalizeFps(29.97), 29.97);
  assert.equal(normalizeFps(29.97002997), 29.97);
  assert.equal(normalizeFps(30), 30);
  assert.equal(normalizeFps(59.94), 59.94);
  assert.equal(normalizeFps(59.94005994), 59.94);
  assert.equal(normalizeFps(60), 60);
});

test('PBT-08 computePeaksFromFloat32Stream is split-invariant with 220 integer peaks', async () => {
  const streamArb = arb.record({
    count: arb.int(16, 600),
    amp: arb.float(0.05, 1),
    freq: arb.float(10, 2000),
    phase: arb.float(0, Math.PI * 2),
    sizesA: arb.array(arb.int(1, 41), { min: 1, max: 12 }),
    sizesB: arb.array(arb.int(1, 41), { min: 1, max: 12 }),
  });

  const chunkBy = (raw, sizes) => {
    const chunks = [];
    let offset = 0;
    let index = 0;
    while (offset < raw.length) {
      const size = Math.max(1, sizes[index % sizes.length] || 1);
      index += 1;
      const end = Math.min(raw.length, offset + size);
      chunks.push(raw.subarray(offset, end));
      offset = end;
    }
    return chunks;
  };

  await forAll(streamArb, ({ count, amp, freq, phase, sizesA, sizesB }) => {
    const raw = Buffer.alloc(count * 4);
    for (let i = 0; i < count; i += 1) {
      const sample = amp * Math.sin((2 * Math.PI * freq * i) / 8000 + phase);
      raw.writeFloatLE(sample, i * 4);
    }
    // 保证样本流非静音
    raw.writeFloatLE(amp, 0);

    const peaksA = computePeaksFromFloat32Stream(chunkBy(raw, sizesA), count, 220);
    const peaksB = computePeaksFromFloat32Stream(chunkBy(raw, sizesB), count, 220);
    assert.ok(Array.isArray(peaksA));
    assert.equal(peaksA.length, 220);
    assert.deepEqual(peaksB, peaksA);
    for (const value of peaksA) {
      assert.ok(Number.isInteger(value));
      assert.ok(value >= 0 && value <= 255);
    }
  });
});

test('PBT-09 parseJpegDimensions never throws on random or forged buffers', async () => {
  const inputArb = arb.record({
    mode: arb.constantFrom('raw', 'prefixed', 'sof'),
    raw: arb.bytes(0, 300),
    marker: arb.constantFrom(0xc0, 0xc1, 0xc2, 0xe0, 0xda),
    width: arb.int(0, 65535),
    height: arb.int(0, 65535),
    segLen: arb.int(0, 40),
  });

  const checkResult = (result) => {
    if (result === null) return;
    assert.equal(typeof result, 'object');
    assert.ok(Number.isInteger(result.width) && result.width > 0);
    assert.ok(Number.isInteger(result.height) && result.height > 0);
  };

  await forAll(inputArb, ({ mode, raw, marker, width, height, segLen }) => {
    let buf;
    if (mode === 'raw') {
      buf = Buffer.from(raw);
    } else if (mode === 'prefixed') {
      buf = Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff]),
        raw,
        Buffer.from([0xff, 0xd9]),
      ]);
    } else {
      const len = Math.max(80, raw.length + 32);
      buf = Buffer.alloc(len);
      raw.copy(buf, 16, 0, Math.min(raw.length, len - 32));
      buf[0] = 0xff;
      buf[1] = 0xd8;
      buf[2] = 0xff;
      buf[3] = marker;
      buf.writeUInt16BE(segLen, 4);
      buf[6] = 8;
      buf.writeUInt16BE(height, 7);
      buf.writeUInt16BE(width, 9);
      buf[len - 2] = 0xff;
      buf[len - 1] = 0xd9;
    }
    let result = null;
    assert.doesNotThrow(() => {
      result = parseJpegDimensions(buf);
    });
    checkResult(result);
  });
});

test('PBT-10 video file range requests return exact byte slices', async () => {
  await withMediaServer(async ({ store, base, written }) => {
    const id = 'f0000000-0000-4000-8000-000000000010';
    const content = Buffer.from(Array.from({ length: 512 }, (_, i) => (i * 37 + 11) & 0xff));
    const video = addTestVideo(store, { id, content, written });
    const size = content.length;

    const rangeArb = arb.record({
      kind: arb.constantFrom('closed', 'open', 'suffix', 'malformed'),
      start: arb.int(0, size + 80),
      end: arb.int(0, size + 80),
      suffix: arb.int(0, size + 80),
      malformed: arb.constantFrom(
        'items=0-1', 'bytes=abc-def', 'bytes=--', 'bytes=1-2-3',
        'bytes= 0-1', 'bytes=-', '', 'bytes=0 - 1', 'xbytes=0-1',
      ),
    });

    await forAll(rangeArb, async ({ kind, start, end, suffix, malformed }) => {
      let header;
      let expectedStatus;
      let expectedStart = 0;
      let expectedEnd = size - 1;
      if (kind === 'closed') {
        header = `bytes=${start}-${end}`;
        if (start >= size || start > end) {
          expectedStatus = 416;
        } else {
          expectedStatus = 206;
          expectedStart = start;
          expectedEnd = Math.min(end, size - 1);
        }
      } else if (kind === 'open') {
        header = `bytes=${start}-`;
        if (start >= size) {
          expectedStatus = 416;
        } else {
          expectedStatus = 206;
          expectedStart = start;
          expectedEnd = size - 1;
        }
      } else if (kind === 'suffix') {
        header = `bytes=-${suffix}`;
        if (suffix <= 0) {
          expectedStatus = 416;
        } else {
          expectedStatus = 206;
          expectedStart = Math.max(0, size - suffix);
          expectedEnd = size - 1;
        }
      } else {
        header = malformed;
        expectedStatus = 200;
      }

      const headers = header === '' ? {} : { Range: header };
      const res = await fetch(`${base}/api/videos/${video.id}/file`, { headers });
      const body = Buffer.from(await res.arrayBuffer());
      assert.equal(res.status, expectedStatus, `Range: ${header}`);
      if (expectedStatus === 206) {
        assert.deepEqual(body, content.subarray(expectedStart, expectedEnd + 1));
        assert.equal(res.headers.get('content-range'), `bytes ${expectedStart}-${expectedEnd}/${size}`);
      } else if (expectedStatus === 200) {
        assert.deepEqual(body, content);
      } else {
        assert.equal(body.length, 0);
      }
    }, { runs: 25 });
  });
});

test('PBT-10 download Content-Disposition strips CRLF from dangerous titles', async () => {
  await withMediaServer(async ({ store, base, written }) => {
    const id = 'f0000000-0000-4000-8000-000000000011';
    const content = Buffer.alloc(128, 0x41);
    const video = addTestVideo(store, { id, content, title: 'safe', written });

    const titleArb = arb.record({
      lead: arb.constantFrom(
        '\r\nSet-Cookie: pwn=1\r\n',
        'evil"\r\nX-Injected: yes',
        '../',
        '😀中文',
        'a\rb\nc',
        '',
      ),
      body: arb.string({
        min: 1,
        max: 40,
        charset: [
          '\r', '\n', '\t', '"', '\\', '/', ';', '%', '\x00', '\x01', '\x1f',
          ': ', ':', '*', '?', '<', '>', '|', ' ', 'a', 'B', '0', '中', '😀',
        ],
      }),
      tail: arb.constantFrom('\r\n', '"', '\\', '.mp4', ''),
    });

    await forAll(titleArb, async ({ lead, body, tail }) => {
      store.updateVideo(video.id, { title: `${lead}${body}${tail}` });
      const res = await fetch(`${base}/api/videos/${video.id}/file?download=1`);
      assert.equal(res.status, 200);
      const disposition = res.headers.get('content-disposition') || '';
      assert.match(disposition, /^attachment;/);
      assert.ok(!disposition.includes('\r'));
      assert.ok(!disposition.includes('\n'));
      assert.ok(!/[\x00-\x1f\x7f]/.test(disposition));
      await res.arrayBuffer();
    }, { runs: 25 });
  });
});

test('PBT-16 PUT thumbs rejects out-of-range grid metadata with 400', async () => {
  await withMediaServer(async ({ store, base, written }) => {
    const id = 'f0000000-0000-4000-8000-000000000012';
    const video = addTestVideo(store, {
      id,
      content: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      written,
    });
    const baseMeta = { count: 24, cols: 8, rows: 3, cellW: 160, cellH: 160, duration: 10 };
    const limits = {
      count: [0, 121],
      cols: [0, 21],
      rows: [0, 21],
      cellW: [31, 321],
      cellH: [31, 321],
      duration: [0, 43201],
    };
    const metaArb = arb.record({
      field: arb.constantFrom('count', 'cols', 'rows', 'cellW', 'cellH', 'duration', 'coverage'),
      mode: arb.constantFrom('low', 'high', 'badString', 'nullValue'),
      cols: arb.int(1, 10),
      rows: arb.int(1, 10),
    });

    await forAll(metaArb, async ({ field, mode, cols, rows }) => {
      let meta;
      if (field === 'coverage') {
        meta = { ...baseMeta, count: 120, cols, rows };
      } else {
        meta = { ...baseMeta };
        const [low, high] = limits[field];
        if (mode === 'low') meta[field] = low;
        else if (mode === 'high') meta[field] = high;
        else if (mode === 'badString') meta[field] = 'abc';
        else meta[field] = null;
      }
      const res = await fetch(`${base}/api/videos/${video.id}/thumbs`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'image/jpeg',
          'X-Thumb-Meta': JSON.stringify(meta),
        },
        body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      });
      assert.equal(res.status, 400, `field=${field} mode=${mode}`);
      await res.arrayBuffer();
    }, { runs: 25 });
  });
});

test('PBT-19 annotation dirty strokes are sanitized within bounds', async () => {
  await withMediaServer(async ({ store, base, written }) => {
    const id = 'f0000000-0000-4000-8000-000000000013';
    addTestVideo(store, { id, content: Buffer.from([1, 2, 3]), written });

    const pointArb = arb.array(arb.oneOf(
      arb.float(-5, 5),
      arb.weirdNumber(),
      arb.constantFrom(null, 'x', true),
    ), { min: 0, max: 4 });
    const strokeArb = arb.record({
      points: arb.array(pointArb, { min: 0, max: 8 }),
      color: arb.oneOf(
        arb.constantFrom('#ff5a4d', '#ABCDEF', '#123456', '#fff', 'red', '#gggggg', '', null),
        arb.string({ min: 0, max: 10, charset: ['#', 'a', 'F', '0', '9', 'x', ' ', ';'] }),
      ),
      width: arb.oneOf(
        arb.float(-1, 2),
        arb.constantFrom(null, '0.01', 'abc', 0.004, 0.001, 0.03),
      ),
      extra: arb.unicodeString({ min: 0, max: 4 }),
    });
    const requestArb = arb.record({
      strokes: arb.array(strokeArb, { min: 0, max: 8 }),
      big: arb.bool(0.2),
      start: arb.float(0, 3),
      end: arb.float(3.1, 10),
      author: arb.string({ min: 1, max: 10, charset: ['a', 'b', 'c', '甲', '乙', '😀', '_', '-', 'Z', '9'] }),
    });

    await forAll(requestArb, async ({ strokes, big, start, end, author }) => {
      const rawStrokes = [...strokes];
      if (big) {
        const points = Array.from({ length: 20050 }, () => [0.5, 0.5]);
        rawStrokes.unshift({ color: '#00ff00', width: 0.01, points });
      }
      rawStrokes.push({ color: '#00ff00', width: 0.01, points: [[0.1, 0.2], [0.8, 0.9]] });

      const res = await fetch(`${base}/api/videos/${id}/annotations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ strokes: rawStrokes, start, end, author }),
      });
      assert.equal(res.status, 201);
      const payload = await res.json();
      const cleaned = payload.annotation?.strokes;
      assert.ok(Array.isArray(cleaned) && cleaned.length >= 1);
      let total = 0;
      for (const stroke of cleaned) {
        assert.ok(Array.isArray(stroke.points) && stroke.points.length >= 2);
        assert.match(stroke.color, /^#[0-9a-f]{6}$/i);
        assert.ok(stroke.width >= 0.001 && stroke.width <= 0.03);
        for (const point of stroke.points) {
          assert.ok(Array.isArray(point) && point.length === 2);
          for (const coord of point) {
            assert.equal(typeof coord, 'number');
            assert.ok(coord >= 0 && coord <= 1);
          }
        }
        total += stroke.points.length;
      }
      assert.ok(total <= 20000);
      if (big) assert.equal(total, 20000);
    }, { runs: 25 });
  });
});

test('PBT-19 cross-author comment edit and reply delete return 403', async () => {
  await withMediaServer(async ({ store, base, written }) => {
    const id = 'f0000000-0000-4000-8000-000000000014';
    const video = addTestVideo(store, { id, content: Buffer.from([1, 2, 3]), written });
    const comment = store.insertComment({
      videoId: video.id,
      time: 0,
      text: '原始弹幕内容',
      author: 'alice',
      done: false,
      color: '#8ab4ff',
    });
    const added = store.addReply('comment', comment.id, {
      author: 'bob',
      text: '原始回复内容',
    });
    const reply = added.reply;

    const attackerArb = arb.string({
      min: 1,
      max: 20,
      charset: ['a', 'b', 'c', 'A', 'B', 'C', '0', '9', '_', '-', '甲', '乙', '😀'],
    });
    const editArb = arb.record({
      attacker: attackerArb,
      text: arb.unicodeString({ min: 1, max: 30 }),
    });

    await forAll(editArb, async ({ attacker, text }) => {
      let who = attacker;
      const cleaned = attacker.slice(0, 16);
      if (cleaned === 'alice' || cleaned === 'bob' || cleaned === '') who = `${attacker}x`;

      const patchRes = await fetch(`${base}/api/comments/${comment.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, author: who }),
      });
      assert.equal(patchRes.status, 403);
      await patchRes.arrayBuffer();
      const currentComment = store.findComment(comment.id);
      assert.equal(currentComment.author, 'alice');
      assert.equal(currentComment.text, '原始弹幕内容');

      const deleteRes = await fetch(
        `${base}/api/comments/${comment.id}/replies/${reply.id}?author=${encodeURIComponent(who)}`,
        { method: 'DELETE' },
      );
      assert.equal(deleteRes.status, 403);
      await deleteRes.arrayBuffer();
      const currentReply = store.findComment(comment.id).replies.find((item) => item.id === reply.id);
      assert.ok(currentReply);
      assert.equal(currentReply.text, '原始回复内容');
    }, { runs: 25 });
  });
});

function runServeStatic(pathname, publicDir) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let settled = false;
    const res = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(Buffer.from(chunk));
        callback();
      },
    });
    res.statusCode = 200;
    res.headers = {};
    res.writeHead = function writeHead(status, headers) {
      res.statusCode = status;
      res.headers = headers || {};
      return res;
    };
    res.on('finish', () => {
      if (settled) return;
      settled = true;
      resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
    });
    res.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    try {
      serveStatic(
        { method: 'GET', headers: {}, socket: { encrypted: false } },
        res,
        { pathname },
        publicDir,
        () => '',
      );
    } catch (err) {
      if (settled) return;
      settled = true;
      reject(err);
    }
  });
}

test('PBT-17 serveStatic never returns a file outside publicDir', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-pbt-static-'));
  try {
    const publicDir = path.join(tmpDir, 'public');
    fs.mkdirSync(publicDir, { recursive: true });
    fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>PUBLIC-INDEX-MARKER</title>');
    fs.writeFileSync(path.join(tmpDir, 'secret.txt'), 'TOP-SECRET-OUTSIDE-PUBLIC');

    const pathArb = arb.record({
      kind: arb.constantFrom('dotdot', 'encoded', 'mixed', 'nullbyte', 'rawNull', 'abs'),
      depth: arb.int(1, 6),
      tail: arb.constantFrom('secret.txt', '../secret.txt', '..%2fsecret.txt', 'foo', ''),
      noise: arb.string({ min: 0, max: 6, charset: 'abcxyz0123._-' }),
    });

    await forAll(pathArb, async ({ kind, depth, tail, noise }) => {
      let pathname;
      if (kind === 'dotdot') pathname = `/${'../'.repeat(depth)}${tail}${noise}`;
      else if (kind === 'encoded') pathname = `/${'%2e%2e%2f'.repeat(depth)}${tail}`;
      else if (kind === 'mixed') pathname = `/${'..%2f'.repeat(depth)}secret.txt`;
      else if (kind === 'nullbyte') pathname = `/${'../'.repeat(depth)}secret.txt%00${noise}`;
      else if (kind === 'rawNull') pathname = `/${'../'.repeat(depth)}secret.txt\0${noise}`;
      else pathname = '/%2e%2e/%2e%2e%2f..%2fsecret.txt';

      let result;
      try {
        result = await runServeStatic(pathname, publicDir);
      } catch {
        // 空字节等非法路径即使同步抛错，也不能把外部文件内容带出去
        return;
      }
      assert.ok(!result.body.includes('TOP-SECRET-OUTSIDE-PUBLIC'), `leaked: ${pathname}`);
      assert.ok([200, 400, 403, 404].includes(result.status), `status=${result.status} path=${pathname}`);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PBT-17 requestPublicOrigin only returns empty or valid http(s) origin', async () => {
  const badHosts = [
    '',
    'evil.com\r\nX: 1',
    'evil.com/path',
    'user@evil.com',
    'evil.com:80@attacker',
    'a b.com',
    'http://evil.com',
    'evil.com?x=1',
    'evil.com#x',
    '例.com',
    'a'.repeat(260),
    '"evil"',
    '[::1',
    'evil.com:abc',
    'evil.com:99999',
    '[::1]:5280',
    '127.0.0.1:5280',
    'sub.example.com',
    'a-b.c:443',
  ];
  const hostSpecArb = arb.record({
    mode: arb.constantFrom('preset', 'random'),
    preset: arb.constantFrom(badHosts),
    random: arb.string({
      min: 0,
      max: 40,
      charset: [
        'a', 'b', '0', '.', '-', ':', '/', '@', ' ', '"', '\r', '\n',
        '\t', '中', '%', '#', '?', '[', ']', '\\',
      ],
    }),
  });
  const requestArb = arb.record({
    useForwarded: arb.bool(),
    host: hostSpecArb,
    forwarded: arb.oneOf(
      arb.constantFrom('', 'example.com', 'evil.com/x', 'a@b', '[2001:db8::1]:5280'),
      hostSpecArb,
    ),
    proto: arb.oneOf(
      arb.constantFrom('http', 'https', 'HTTP', 'HTTPS', '', 'ftp', 'javascript', 'https\r\n', ' h tt p', 'ws'),
      arb.string({ min: 0, max: 12, charset: ['a', 'b', 'h', 't', 'p', 's', ':', '/', '\r', '\n', ' '] }),
    ),
    encrypted: arb.bool(),
  });

  const resolveSpec = (spec) => {
    if (typeof spec === 'string') return spec;
    return spec.mode === 'preset' ? spec.preset : spec.random;
  };

  await forAll(requestArb, async ({ useForwarded, host, forwarded, proto, encrypted }) => {
    const hostText = resolveSpec(host);
    const forwardedText = resolveSpec(forwarded);
    const headers = { 'x-forwarded-proto': proto };
    if (useForwarded) {
      headers['x-forwarded-host'] = hostText;
      headers.host = 'fallback.example';
    } else {
      headers.host = hostText;
      headers['x-forwarded-host'] = forwardedText;
    }
    const origin = requestPublicOrigin({ headers, socket: { encrypted } });
    if (origin === '') return;
    assert.match(
      origin,
      /^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$|^https?:\/\/\[[0-9A-Fa-f:.]+\](?::\d{1,5})?$/,
    );
    assert.ok(!/[\r\n\s]/.test(origin));
    assert.ok(origin.startsWith('http://') || origin.startsWith('https://'));
  });
});
