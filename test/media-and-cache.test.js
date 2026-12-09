import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  normalizeFps,
  parseJpegDimensions,
  computePeaksFromFloat32Stream,
  createMediaWorker,
} from '../lib/media.js';

test('normalizeFps snaps to common broadcast rates without conflating 23.976 and 24', () => {
  assert.equal(normalizeFps(23.976023976), 23.976);
  assert.equal(normalizeFps(24.0), 24);
  assert.equal(normalizeFps(29.97002997), 29.97);
  assert.equal(normalizeFps(59.94), 59.94);
  assert.equal(normalizeFps(17.5), 17.5);
  assert.equal(normalizeFps(0), null);
});

test('parseJpegDimensions reads SOF dimensions and rejects invalid buffers', () => {
  assert.equal(parseJpegDimensions(Buffer.from('not a jpeg')), null);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-jpg-'));
  try {
    const jpgPath = path.join(tmpDir, 'sample.jpg');
    execFileSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=0.04',
      '-frames:v', '1', jpgPath,
    ]);
    const buf = fs.readFileSync(jpgPath);
    assert.deepEqual(parseJpegDimensions(buf), { width: 320, height: 180 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('computePeaksFromFloat32Stream handles unaligned chunks and silence', () => {
  const sampleCount = 8000;
  const raw = Buffer.alloc(sampleCount * 4);
  for (let i = 0; i < sampleCount; i += 1) {
    const amp = i < 4000 ? 0.25 : 0.85;
    const val = amp * Math.sin((2 * Math.PI * 440 * i) / 8000);
    raw.writeFloatLE(val, i * 4);
  }
  // 故意切成非 4 字节对齐的块，验证跨块拼接
  const chunks = [
    raw.subarray(0, 1003),
    raw.subarray(1003, 9555),
    raw.subarray(9555),
  ];
  const peaks = computePeaksFromFloat32Stream(chunks, sampleCount, 220);
  assert.ok(Array.isArray(peaks));
  assert.equal(peaks.length, 220);
  assert.ok(peaks[10] < peaks[180], 'second half amplitude should exceed first half');
  assert.ok(peaks.every((v) => Number.isInteger(v) && v >= 0 && v <= 255));

  const silent = Buffer.alloc(4000);
  assert.equal(computePeaksFromFloat32Stream([silent], 1000, 220), null);
});

test('createMediaWorker respects disabled flag', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-disabled-'));
  try {
    const worker = createMediaWorker({
      store: { listVideos: () => [], findVideo: () => null },
      hub: { broadcast() {} },
      uploadsDir: tmpDir,
      coversDir: tmpDir,
      waveformsDir: tmpDir,
      thumbsDir: tmpDir,
      disabled: true,
    });
    const st = await worker.init();
    assert.equal(st.enabled, false);
    assert.equal(st.hwaccel, 'none');
    assert.equal(worker.enqueue('abc'), false);
    worker.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('server media worker + HTTP caching end-to-end on real MP4', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-e2e-'));
  const sampleMp4 = path.join(tmpData, 'input.mp4');
  execFileSync('ffmpeg', [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=24:duration=3',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k',
    sampleMp4,
  ]);

  process.env.DATA_DIR = tmpData;
  const { createApplicationServer } = await import('../lib/app.js');
  const server = createApplicationServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    await server.media.ready;

    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.media.enabled, true);

    const cfgRes = await fetch(`${base}/api/config`);
    assert.equal(cfgRes.status, 200);
    const cfg = await cfgRes.json();
    assert.equal(cfg.serverMedia.enabled, true);

    const mp4Bytes = fs.readFileSync(sampleMp4);
    const uploadRes = await fetch(`${base}/api/videos`, {
      method: 'POST',
      headers: {
        'X-Filename': encodeURIComponent('sample.mp4'),
        'X-Title': encodeURIComponent('测试样片'),
        'X-Uploader': encodeURIComponent('测试员'),
      },
      body: mp4Bytes,
    });
    assert.equal(uploadRes.status, 201);
    const { video } = await uploadRes.json();
    assert.ok(video?.id);

    // 轮询等待后台 FFmpeg 生成波形、雪碧图与封面（通常 < 1 秒）
    let wave = null;
    let thumbMeta = null;
    let coverRes = null;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (!wave) {
        const r = await fetch(`${base}/api/videos/${video.id}/waveform`);
        if (r.status === 200) wave = await r.json();
      }
      if (!thumbMeta) {
        const r = await fetch(`${base}/api/videos/${video.id}/thumbs`);
        if (r.status === 200) thumbMeta = await r.json();
      }
      if (!coverRes) {
        const r = await fetch(`${base}/api/videos/${video.id}/cover`);
        if (r.status === 200) coverRes = r;
      }
      if (wave && thumbMeta && coverRes) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    assert.equal(wave?.status, 'ok');
    assert.equal(wave?.peaks?.length, 220);
    assert.ok(thumbMeta?.count >= 4);
    assert.ok(thumbMeta?.cellW > 0 && thumbMeta?.cellH > 0);
    assert.equal(coverRes?.status, 200);

    const thumbImgRes = await fetch(`${base}/api/videos/${video.id}/thumbs.jpg`);
    assert.equal(thumbImgRes.status, 200);
    const thumbBuf = Buffer.from(await thumbImgRes.arrayBuffer());
    assert.ok(parseJpegDimensions(thumbBuf));

    const detailRes = await fetch(`${base}/api/videos/${video.id}`);
    const detail = await detailRes.json();
    assert.equal(detail.video.fps, 24);
    assert.equal(detail.video.fpsSource, 'auto');
    assert.ok(detail.video.duration > 2.5);

    // 验证视频流 HTTP 缓存头（ETag / 304 / Range / If-Range / download=1）
    const fullRes = await fetch(`${base}/api/videos/${video.id}/file`);
    assert.equal(fullRes.status, 200);
    const etag = fullRes.headers.get('etag');
    assert.ok(etag);
    assert.equal(fullRes.headers.get('cache-control'), 'private, max-age=86400');
    await fullRes.arrayBuffer();

    const notModRes = await fetch(`${base}/api/videos/${video.id}/file`, {
      headers: { 'If-None-Match': etag },
    });
    assert.equal(notModRes.status, 304);

    const rangeRes = await fetch(`${base}/api/videos/${video.id}/file`, {
      headers: { Range: 'bytes=0-99', 'If-Range': etag },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal((await rangeRes.arrayBuffer()).byteLength, 100);
    assert.equal(rangeRes.headers.get('etag'), etag);

    const staleIfRangeRes = await fetch(`${base}/api/videos/${video.id}/file`, {
      headers: { Range: 'bytes=0-99', 'If-Range': '"mismatch-etag"' },
    });
    assert.equal(staleIfRangeRes.status, 200);
    assert.equal((await staleIfRangeRes.arrayBuffer()).byteLength, mp4Bytes.length);

    const dlRes = await fetch(`${base}/api/videos/${video.id}/file?download=1`);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('cache-control'), 'no-store');
    assert.match(dlRes.headers.get('content-disposition') || '', /^attachment;/);
    await dlRes.arrayBuffer();
  } finally {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
