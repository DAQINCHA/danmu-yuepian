#!/usr/bin/env node
/**
 * 隔离临时目录性能基准：100 项目 / 1,000 视频 / 20,000 弹幕 / 500 标注。
 * 用法：node test/bench.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const BASE_TIME = 1_700_000_000_000;
const PROJECT_COUNT = 100;
const VIDEO_COUNT = 1000;
const COMMENT_COUNT = 20000;
const ANNOTATION_COUNT = 500;

const hexId = (prefix, n) => prefix + n.toString(16).padStart(11, '0');
const round = (value, digits = 3) => Number(Number(value).toFixed(digits));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeSyntheticState() {
  const projects = [];
  for (let i = 0; i < PROJECT_COUNT; i += 1) {
    const at = BASE_TIME + i * 1000;
    projects.push({
      id: hexId('a', i),
      name: `基准项目 ${i + 1}`,
      createdAt: at,
      updatedAt: at + 500,
      summary: '',
      summaryPitfalls: [],
      summaryTips: [],
      summaryUpdatedAt: null,
      summaryUpdatedBy: '',
    });
  }

  const videos = [];
  for (let i = 0; i < VIDEO_COUNT; i += 1) {
    videos.push({
      id: hexId('b', i),
      title: `基准视频 ${i + 1}`,
      originalName: `video-${i}.mp4`,
      file: `missing-${i}.mp4`,
      size: 1_000_000 + i,
      duration: 60,
      fps: 25,
      fpsSource: 'auto',
      uploader: `基准用户${i % 10}`,
      projectId: projects[i % PROJECT_COUNT].id,
      createdAt: BASE_TIME + i * 100,
    });
  }

  const comments = [];
  for (let i = 0; i < COMMENT_COUNT; i += 1) {
    comments.push({
      id: hexId('c', i),
      videoId: videos[i % VIDEO_COUNT].id,
      time: (i % 600) * 0.1,
      text: `基准弹幕 ${i}`,
      author: `基准用户${i % 10}`,
      done: i % 7 === 0,
      color: '#8ab4ff',
      createdAt: BASE_TIME + 10_000 + i,
      replies: [],
    });
  }

  const annotations = [];
  for (let i = 0; i < ANNOTATION_COUNT; i += 1) {
    const start = (i % 10) * 3;
    annotations.push({
      id: hexId('d', i),
      videoId: videos[i % 50].id,
      start,
      end: start + 2,
      strokes: [{ color: '#ff5a4d', width: 0.004, points: [[0.1, 0.1], [0.2, 0.2]] }],
      author: `基准用户${i % 10}`,
      done: false,
      createdAt: BASE_TIME + 50_000 + i,
      replies: [],
    });
  }

  return { version: 1, projects, videos, comments, annotations };
}

async function timedRequest(url, options) {
  const start = performance.now();
  const response = await fetch(url, options);
  const body = Buffer.from(await response.arrayBuffer());
  return {
    status: response.status,
    headers: response.headers,
    bytes: body.length,
    ms: performance.now() - start,
  };
}

function makeTable(rows) {
  const headers = ['Metric', 'Value', 'Unit', 'Notes'];
  const allRows = [headers, ...rows.map((row) => row.map(String))];
  const widths = headers.map((_, col) => Math.max(...allRows.map((row) => String(row[col] ?? '').length)));
  const line = `+-${widths.map((w) => '-'.repeat(w)).join('-+-')}-+`;
  const formatRow = (row) => `| ${row.map((cell, col) => String(cell ?? '').padEnd(widths[col])).join(' | ')} |`;
  return [line, formatRow(headers), line, ...rows.map(formatRow), line].join('\n');
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-bench-'));
  let server = null;
  let results = null;

  try {
    const dbPath = path.join(tmpDir, 'db.json');
    fs.writeFileSync(dbPath, JSON.stringify(makeSyntheticState()));

    process.env.DATA_DIR = tmpDir;
    process.env.DISABLE_SERVER_MEDIA = '1';

    const { createStore } = await import('../lib/store.js');
    const { createApplicationServer } = await import('../lib/app.js');
    const { computePeaksFromFloat32Stream } = await import('../lib/media.js');
    const { createZip } = await import('../public/js/zip.js');

    const store = createStore(dbPath);
    const loadStart = performance.now();
    store.load();
    const loadMs = performance.now() - loadStart;
    const stats = store.stats();

    const targetVideo = store.listVideos().find((video) => video.id === hexId('b', 0));
    if (!targetVideo) throw new Error('合成数据缺少目标视频');
    const targetProject = store.findProject(targetVideo.projectId);
    if (!targetProject) throw new Error('合成数据缺少目标项目');

    const findVideoStart = performance.now();
    let found = 0;
    for (let i = 0; i < 10000; i += 1) {
      if (store.findVideo(hexId('b', i % VIDEO_COUNT))) found += 1;
    }
    const findVideoMs = performance.now() - findVideoStart;

    const listCommentsStart = performance.now();
    let commentTotal = 0;
    for (let i = 0; i < 500; i += 1) commentTotal += store.listComments(targetVideo.id).length;
    const listCommentsMs = performance.now() - listCommentsStart;

    const listAnnotationsStart = performance.now();
    let annotationTotal = 0;
    for (let i = 0; i < 500; i += 1) annotationTotal += store.listAnnotations(targetVideo.id).length;
    const listAnnotationsMs = performance.now() - listAnnotationsStart;

    const finalStart = performance.now();
    for (let i = 0; i < 10; i += 1) {
      store.setProjectFinal(targetProject.id, targetVideo.id);
    }
    const finalTotalMs = performance.now() - finalStart;

    server = createApplicationServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    await server.media?.ready;
    const base = `http://127.0.0.1:${server.address().port}`;

    const projectsCold = await timedRequest(`${base}/api/projects`);
    if (projectsCold.status !== 200) throw new Error(`GET /api/projects cold -> ${projectsCold.status}`);
    const projectsHotTimes = [];
    for (let i = 0; i < 50; i += 1) {
      const res = await timedRequest(`${base}/api/projects`);
      if (res.status !== 200) throw new Error(`GET /api/projects -> ${res.status}`);
      projectsHotTimes.push(res.ms);
    }

    const videosTimes = [];
    for (let i = 0; i < 50; i += 1) {
      const res = await timedRequest(`${base}/api/videos`);
      if (res.status !== 200) throw new Error(`GET /api/videos -> ${res.status}`);
      videosTimes.push(res.ms);
    }

    const videoDetailTimes = [];
    for (let i = 0; i < 50; i += 1) {
      const res = await timedRequest(`${base}/api/videos/${targetVideo.id}`);
      if (res.status !== 200) throw new Error(`GET /api/videos/:id -> ${res.status}`);
      videoDetailTimes.push(res.ms);
    }

    async function benchStatic(pathname) {
      const first = await timedRequest(`${base}${pathname}`);
      if (first.status !== 200) throw new Error(`GET ${pathname} -> ${first.status}`);
      const etag = first.headers.get('etag');
      const revisit = await timedRequest(`${base}${pathname}`, {
        headers: { 'If-None-Match': etag || '"bench-no-etag"' },
      });
      return {
        firstMs: round(first.ms),
        firstBytes: first.bytes,
        etag,
        revisitMs: round(revisit.ms),
        revisitStatus: revisit.status,
        revisitBytes: revisit.bytes,
      };
    }

    const stylesCss = await benchStatic('/styles.css');
    const appJs = await benchStatic('/app.js');

    const zipInput = randomBytes(2 * 1024 * 1024);
    const zipStart = performance.now();
    const zipBlob = createZip([{ name: 'bench-payload.bin', data: zipInput }]);
    const createZip2MBMs = performance.now() - zipStart;
    const zipSize = zipBlob?.size ?? 0;

    const sampleCount = 1_000_000;
    const pcm = Buffer.alloc(sampleCount * 4);
    for (let i = 0; i < sampleCount; i += 1) {
      pcm.writeFloatLE(Math.sin((2 * Math.PI * 440 * i) / 8000) * 0.5, i * 4);
    }
    const peaksStart = performance.now();
    const peaks = computePeaksFromFloat32Stream([pcm], sampleCount, 220);
    const peaks1MMs = performance.now() - peaksStart;

    const avg = (list) => list.reduce((sum, value) => sum + value, 0) / list.length;

    results = {
      environment: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        dataDir: 'os.tmpdir()',
      },
      dataset: {
        projects: stats.projects,
        videos: stats.videos,
        comments: stats.comments,
        annotations: stats.annotations,
      },
      store: {
        loadMs: round(loadMs),
        findVideo10000TotalMs: round(findVideoMs),
        findVideoAvgMs: round(findVideoMs / 10000, 6),
        findVideoFound: found,
        listComments500TotalMs: round(listCommentsMs),
        listCommentsAvgMs: round(listCommentsMs / 500, 6),
        listCommentsItemsRead: commentTotal,
        listAnnotations500TotalMs: round(listAnnotationsMs),
        listAnnotationsAvgMs: round(listAnnotationsMs / 500, 6),
        listAnnotationsItemsRead: annotationTotal,
        setProjectFinal10TotalMs: round(finalTotalMs),
        setProjectFinalAvgMs: round(finalTotalMs / 10),
      },
      http: {
        projects: {
          coldMs: round(projectsCold.ms),
          coldStatus: projectsCold.status,
          hotAvgMs50: round(avg(projectsHotTimes)),
          hotTotalMs50: round(projectsHotTimes.reduce((sum, value) => sum + value, 0)),
        },
        videos: {
          avgMs50: round(avg(videosTimes)),
          totalMs50: round(videosTimes.reduce((sum, value) => sum + value, 0)),
        },
        videoDetail: {
          avgMs50: round(avg(videoDetailTimes)),
          totalMs50: round(videoDetailTimes.reduce((sum, value) => sum + value, 0)),
        },
        stylesCss,
        appJs,
      },
      algorithms: {
        createZip2MBMs: round(createZip2MBMs),
        createZip2MBBytes: zipSize,
        computePeaks1MSamplesMs: round(peaks1MMs),
        computePeaksBars: Array.isArray(peaks) ? peaks.length : 0,
      },
    };
  } finally {
    if (server) {
      try { server.media?.close(); } catch { /* ignore */ }
      try {
        await new Promise((resolve) => {
          let settled = false;
          const done = () => {
            if (!settled) {
              settled = true;
              resolve();
            }
          };
          server.close(done);
          server.closeAllConnections?.();
          const timer = setTimeout(done, 1000);
          timer.unref?.();
        });
      } catch { /* ignore */ }
    }
    await delay(0);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const s = results.store;
  const h = results.http;
  const rows = [
    ['store.load()', s.loadMs, 'ms', '20k comments'],
    ['store.findVideo() x10,000', s.findVideo10000TotalMs, 'ms', `avg ${s.findVideoAvgMs} ms`],
    ['store.listComments(vid) x500', s.listComments500TotalMs, 'ms', `avg ${s.listCommentsAvgMs} ms`],
    ['store.listAnnotations(vid) x500', s.listAnnotations500TotalMs, 'ms', `avg ${s.listAnnotationsAvgMs} ms`],
    ['store.setProjectFinal() x10', s.setProjectFinal10TotalMs, 'ms', `avg ${s.setProjectFinalAvgMs} ms`],
    ['GET /api/projects (cold 1x)', h.projects.coldMs, 'ms', `status ${h.projects.coldStatus}`],
    ['GET /api/projects (hot 50x)', h.projects.hotAvgMs50, 'ms', `avg over 50; total ${h.projects.hotTotalMs50} ms`],
    ['GET /api/videos (50x)', h.videos.avgMs50, 'ms', `avg; total ${h.videos.totalMs50} ms`],
    ['GET /api/videos/:id (50x)', h.videoDetail.avgMs50, 'ms', `avg; total ${h.videoDetail.totalMs50} ms`],
    ['GET /styles.css (first)', h.stylesCss.firstMs, 'ms', `${h.stylesCss.firstBytes} bytes; etag=${h.stylesCss.etag ?? 'none'}`],
    ['GET /styles.css (If-None-Match)', h.stylesCss.revisitMs, 'ms', `status ${h.stylesCss.revisitStatus}`],
    ['GET /app.js (first)', h.appJs.firstMs, 'ms', `${h.appJs.firstBytes} bytes; etag=${h.appJs.etag ?? 'none'}`],
    ['GET /app.js (If-None-Match)', h.appJs.revisitMs, 'ms', `status ${h.appJs.revisitStatus}`],
    ['createZip 2MB', results.algorithms.createZip2MBMs, 'ms', `${results.algorithms.createZip2MBBytes} bytes zip`],
    ['computePeaks 1M samples', results.algorithms.computePeaks1MSamplesMs, 'ms', `${results.algorithms.computePeaksBars} bars`],
  ];

  console.log(JSON.stringify(results, null, 2));
  console.log('');
  console.log(makeTable(rows));
}

main().then(
  async () => {
    await new Promise((resolve) => process.stdout.write('', resolve));
    process.exit(0);
  },
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
