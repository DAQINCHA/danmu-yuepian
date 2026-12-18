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

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-pbt-store-data-'));
process.env.DATA_DIR = dataRoot;
process.env.PUBLIC_ORIGIN = '';
const { createApiRouter } = await import('../lib/api.js');

after(() => {
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

async function withServer(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-pbt-store-http-'));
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

function snapshotStore(store) {
  const projects = store.listProjects();
  const videos = store.listVideos();
  const comments = {};
  const annotations = {};
  for (const video of videos) {
    comments[video.id] = store.listComments(video.id);
    annotations[video.id] = store.listAnnotations(video.id);
  }
  return { projects, videos, comments, annotations, stats: store.stats() };
}

function makeVideo(id, patch = {}) {
  return {
    id,
    title: patch.title || '测试视频',
    originalName: patch.originalName || `${id}.mp4`,
    file: patch.file || `${id}.mp4`,
    size: patch.size ?? 1024,
    duration: patch.duration ?? 10,
    fps: patch.fps ?? 25,
    fpsSource: patch.fpsSource ?? 'default',
    uploader: patch.uploader || 'tester',
    projectId: patch.projectId ?? null,
    createdAt: patch.createdAt ?? Date.now(),
  };
}

test('PBT-01 store half-flushes and reloads entities without .tmp residue', async () => {
  const opArb = arb.record({
    type: arb.constantFrom(
      'createProject', 'renameProject', 'deleteProject', 'setSummary',
      'setFinal', 'cancelFinal', 'insertVideo', 'moveVideo', 'updateVideo', 'deleteVideo',
      'insertComment', 'updateComment', 'deleteComment', 'addReply', 'deleteReply',
      'insertAnnotation', 'updateAnnotation', 'deleteAnnotation',
    ),
    a: arb.int(0, 5),
    b: arb.int(0, 5),
    c: arb.int(0, 4),
    flag: arb.bool(),
    text: arb.unicodeString({ min: 1, max: 24 }),
    name: arb.unicodeString({ min: 1, max: 12 }),
  });
  const scriptArb = arb.record({
    seedText: arb.unicodeString({ min: 1, max: 10 }),
    ops: arb.array(opArb, { min: 8, max: 24 }),
  });

  await forAll(scriptArb, async ({ seedText, ops }) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-pbt-store-roundtrip-'));
    const dbFile = path.join(tmpDir, 'db.json');
    try {
      const store = createStore(dbFile);
      store.load();

      const projectIds = [];
      const videoIds = [];
      const commentIds = [];
      const annotationIds = [];
      const replyRefs = [];
      let seq = 0;
      const nextId = (prefix) => `${prefix}${String((seq += 1)).padStart(8, '0')}`;

      // 保证至少有一次写入，避免脚本里操作全被跳过时 db 文件还没生成
      projectIds.push(store.createProject(`base-${seedText}`).id);

      for (const op of ops) {
        switch (op.type) {
          case 'createProject':
            projectIds.push(store.createProject(op.name).id);
            break;
          case 'renameProject':
            if (projectIds.length) {
              const id = projectIds[op.a % projectIds.length];
              store.renameProject(id, op.name);
            }
            break;
          case 'deleteProject':
            if (projectIds.length) {
              const idx = op.a % projectIds.length;
              const [id] = projectIds.splice(idx, 1);
              store.deleteProject(id);
            }
            break;
          case 'setSummary':
            if (projectIds.length) {
              const id = projectIds[op.a % projectIds.length];
              if (op.flag) store.setProjectSummary(id, { pitfalls: [op.text], tips: [op.name] }, 'tester');
              else store.setProjectSummary(id, op.text, 'tester');
            }
            break;
          case 'setFinal':
            if (projectIds.length) {
              const pid = projectIds[op.a % projectIds.length];
              const candidates = videoIds.filter((vid) => store.findVideo(vid)?.projectId === pid);
              if (candidates.length) store.setProjectFinal(pid, candidates[op.b % candidates.length]);
            }
            break;
          case 'cancelFinal':
            if (projectIds.length) {
              store.setProjectFinal(projectIds[op.a % projectIds.length], null);
            }
            break;
          case 'insertVideo': {
            const pid = projectIds.length && op.flag ? projectIds[op.a % projectIds.length] : null;
            const id = nextId('v');
            store.insertVideo(makeVideo(id, {
              title: op.name,
              file: `${id}.mp4`,
              projectId: pid,
              size: 100 + op.a,
              duration: op.a,
              fps: 24 + op.b,
              uploader: op.name.slice(0, 16),
              createdAt: Date.now() + seq,
            }));
            videoIds.push(id);
            break;
          }
          case 'moveVideo':
            if (videoIds.length) {
              const vid = videoIds[op.b % videoIds.length];
              const pid = projectIds.length && op.flag ? projectIds[op.a % projectIds.length] : null;
              store.updateVideo(vid, { projectId: pid });
            }
            break;
          case 'updateVideo':
            if (videoIds.length) {
              const vid = videoIds[op.b % videoIds.length];
              store.updateVideo(vid, {
                title: op.name,
                duration: op.a,
                fpsSource: op.flag ? 'manual' : 'auto',
              });
            }
            break;
          case 'deleteVideo':
            if (videoIds.length) {
              const idx = op.b % videoIds.length;
              const [vid] = videoIds.splice(idx, 1);
              store.deleteVideo(vid);
            }
            break;
          case 'insertComment':
            if (videoIds.length) {
              const comment = store.insertComment({
                videoId: videoIds[op.b % videoIds.length],
                time: op.a,
                text: op.text,
                author: op.name.slice(0, 16) || 'anon',
                done: op.flag,
                color: '#8ab4ff',
                createdAt: Date.now() + seq,
              });
              commentIds.push(comment.id);
            }
            break;
          case 'updateComment':
            if (commentIds.length) {
              const id = commentIds[op.c % commentIds.length];
              if (op.flag) store.updateComment(id, { done: op.flag });
              else store.updateComment(id, { text: op.text });
            }
            break;
          case 'deleteComment':
            if (commentIds.length) {
              const idx = op.c % commentIds.length;
              const [id] = commentIds.splice(idx, 1);
              store.deleteComment(id);
            }
            break;
          case 'addReply':
            if (commentIds.length) {
              const cid = commentIds[op.c % commentIds.length];
              const added = store.addReply('comment', cid, { author: op.name || 'r', text: op.text });
              if (added) replyRefs.push({ cid, rid: added.reply.id });
            }
            break;
          case 'deleteReply':
            if (replyRefs.length) {
              const idx = op.c % replyRefs.length;
              const [ref] = replyRefs.splice(idx, 1);
              store.deleteReply('comment', ref.cid, ref.rid);
            }
            break;
          case 'insertAnnotation':
            if (videoIds.length) {
              const annotation = store.insertAnnotation({
                videoId: videoIds[op.b % videoIds.length],
                start: op.a,
                end: op.a + op.b + 1,
                strokes: [{ color: '#ff5a4d', width: 0.004, points: [[0, 0], [0.5, 0.5]] }],
                author: op.name.slice(0, 16) || 'anon',
                done: op.flag,
                createdAt: Date.now() + seq,
              });
              annotationIds.push(annotation.id);
            }
            break;
          case 'updateAnnotation':
            if (annotationIds.length) {
              store.updateAnnotation(annotationIds[op.c % annotationIds.length], { done: op.flag });
            }
            break;
          case 'deleteAnnotation':
            if (annotationIds.length) {
              const idx = op.c % annotationIds.length;
              const [id] = annotationIds.splice(idx, 1);
              store.deleteAnnotation(id);
            }
            break;
          default:
            break;
        }
      }

      store.flush();
      const snapshot = snapshotStore(store);
      const raw = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
      assert.equal(raw.projects.length, snapshot.projects.length);
      assert.equal(raw.videos.length, snapshot.videos.length);
      assert.equal(raw.comments.length, snapshot.stats.comments);
      assert.equal(raw.annotations.length, snapshot.stats.annotations);
      assert.equal(
        Object.values(snapshot.comments).reduce((sum, list) => sum + list.length, 0),
        snapshot.stats.comments,
      );
      assert.equal(
        Object.values(snapshot.annotations).reduce((sum, list) => sum + list.length, 0),
        snapshot.stats.annotations,
      );
      assert.deepEqual(fs.readdirSync(tmpDir).filter((name) => name.endsWith('.tmp')), []);

      const reopened = createStore(dbFile);
      reopened.load();
      assert.deepEqual(snapshotStore(reopened), snapshot);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test('PBT-01 store direct-write fallback on EPERM/EBUSY/EACCES rename failure', () => {
  for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `dy-pbt-store-${code.toLowerCase()}-`));
    const dbFile = path.join(tmpDir, 'db.json');
    const originalRename = fs.renameSync;
    try {
      const store = createStore(dbFile);
      store.load();
      const project = store.createProject(`项目-${code}`);
      const video = store.insertVideo(makeVideo(`v-fallback-${code}`, {
        title: '原始标题',
        file: `v-fallback-${code}.mp4`,
        projectId: project.id,
        createdAt: Date.now(),
      }));
      const comment = store.insertComment({
        videoId: video.id,
        time: 0,
        text: '这条弹幕不能丢',
        author: 'tester',
        done: false,
        color: '#8ab4ff',
      });
      const annotation = store.insertAnnotation({
        videoId: video.id,
        start: 0,
        end: 1,
        strokes: [{ color: '#ff5a4d', width: 0.004, points: [[0, 0], [1, 1]] }],
        author: 'tester',
        done: false,
        createdAt: Date.now(),
      });
      store.flush();

      fs.renameSync = function patchedRename(src, dest) {
        if (dest === dbFile) {
          throw Object.assign(new Error(`simulated ${code}`), { code });
        }
        return originalRename.call(fs, src, dest);
      };
      store.renameProject(project.id, `改名-${code}`);
      store.updateComment(comment.id, { done: true });
      store.flush();
      fs.renameSync = originalRename;

      const raw = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
      assert.equal(raw.projects.find((item) => item.id === project.id)?.name, `改名-${code}`);
      assert.equal(raw.comments.find((item) => item.id === comment.id)?.done, true);
      assert.equal(raw.annotations.some((item) => item.id === annotation.id), true);
      assert.equal(raw.videos.some((item) => item.id === video.id), true);
      assert.deepEqual(fs.readdirSync(tmpDir).filter((name) => name.endsWith('.tmp')), []);

      const reopened = createStore(dbFile);
      reopened.load();
      assert.equal(reopened.findProject(project.id)?.name, `改名-${code}`);
      assert.equal(reopened.findComment(comment.id)?.done, true);
      assert.ok(reopened.findAnnotation(annotation.id));
      assert.ok(reopened.findVideo(video.id));
    } finally {
      fs.renameSync = originalRename;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('PBT-02 PATCH project rejects invalid summary types and keeps original', async () => {
  await withServer(async ({ store, base }) => {
    const project = store.createProject('总结校验项目');
    store.setProjectSummary(project.id, {
      pitfalls: ['原始避坑总结内容足够十五字'],
      tips: ['原始可复用经验足够十五字'],
    }, 'alice');
    const catalog0 = await (await fetch(`${base}/api/projects`)).json();
    const before = catalog0.projects.find((item) => item.id === project.id);
    assert.ok(before);
    const pick = (item) => ({
      summary: item.summary,
      summaryPitfalls: item.summaryPitfalls,
      summaryTips: item.summaryTips,
      summaryUpdatedAt: item.summaryUpdatedAt,
      summaryUpdatedBy: item.summaryUpdatedBy,
    });
    const baseline = pick(before);

    const checkInvalid = async (field, value) => {
      const res = await fetch(`${base}/api/projects/${project.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ [field]: value }),
      });
      assert.equal(res.status, 400, `field=${field} value=${JSON.stringify(value)}`);
      await res.arrayBuffer();
      const catalog = await (await fetch(`${base}/api/projects`)).json();
      const afterProject = catalog.projects.find((item) => item.id === project.id);
      assert.ok(afterProject);
      assert.deepEqual(pick(afterProject), baseline);
    };

    for (const field of ['summaryPitfalls', 'summaryTips']) {
      for (const value of [0, 12.5, true, false, null, { note: '对象' }]) {
        await checkInvalid(field, value);
      }
    }

    const invalidArb = arb.record({
      field: arb.constantFrom('summaryPitfalls', 'summaryTips'),
      value: arb.oneOf(
        arb.int(-100, 100),
        arb.float(-10, 10),
        arb.bool(),
        arb.constant(null),
        arb.record({ nested: arb.unicodeString({ min: 0, max: 5 }) }),
      ),
    });
    await forAll(invalidArb, async ({ field, value }) => {
      await checkInvalid(field, value);
    }, { runs: 25 });
  });
});

test('PBT-02 /free must match exactly and emoji surrogate pairs count as one char', async () => {
  await withServer(async ({ store, base }) => {
    const project = store.createProject('free 校验项目');
    const v = store.insertVideo(makeVideo('free-video', {
      title: 'free',
      projectId: project.id,
      createdAt: Date.now(),
    }));
    const patchSummary = (pitfalls) => fetch(`${base}/api/projects/${project.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        summaryPitfalls: pitfalls,
        summaryTips: [],
        finalVideoId: v.id,
      }),
    });

    for (const variant of [' /free', '/free ', '/free\n', '\t/free', '/FREE', '/Free', '/fRee', '/free\u00a0']) {
      const res = await patchSummary([variant]);
      assert.equal(res.status, 400, `variant=${JSON.stringify(variant)}`);
      await res.arrayBuffer();
    }
    const exact = await patchSummary(['/free']);
    assert.equal(exact.status, 200);
    await exact.arrayBuffer();

    const variantArb = arb.record({
      lead: arb.string({ min: 0, max: 2, charset: [' ', '\t', '\n'] }),
      word: arb.constantFrom('/free', '/FREE', '/Free', '/fRee', '/FrEe'),
      trail: arb.string({ min: 0, max: 2, charset: [' ', '\t', '\n'] }),
    });
    await forAll(variantArb, async ({ lead, word, trail }) => {
      const variant = `${lead}${word}${trail}`;
      const res = await patchSummary([variant]);
      await res.arrayBuffer();
      if (variant === '/free') assert.equal(res.status, 200);
      else assert.equal(res.status, 400, `variant=${JSON.stringify(variant)}`);
    }, { runs: 25 });

    const makeProjectWithVideo = (name, suffix) => {
      const p = store.createProject(name);
      const v = store.insertVideo(makeVideo(`emoji-video-${suffix}`, {
        title: 'emoji',
        projectId: p.id,
        createdAt: Date.now() + suffix,
      }));
      return { p, v };
    };

    const p15 = makeProjectWithVideo('emoji15', 15);
    const res15 = await fetch(`${base}/api/projects/${p15.p.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        summaryPitfalls: ['😀'.repeat(15)],
        summaryTips: ['😀'.repeat(15)],
        finalVideoId: p15.v.id,
      }),
    });
    assert.equal(res15.status, 200);
    await res15.arrayBuffer();

    const p14 = makeProjectWithVideo('emoji14', 14);
    const res14 = await fetch(`${base}/api/projects/${p14.p.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        summaryPitfalls: ['😀'.repeat(14)],
        summaryTips: ['😀'.repeat(14)],
        finalVideoId: p14.v.id,
      }),
    });
    assert.equal(res14.status, 400);
    await res14.arrayBuffer();
  });
});

test('PBT-03 random project/video commands keep final invariant and preserve notes after project delete', async () => {
  const scenarioArb = arb.record({
    projectNames: arb.array(arb.unicodeString({ min: 1, max: 10 }), { min: 1, max: 3 }),
    videoSpecs: arb.array(arb.record({
      pIdx: arb.int(0, 2),
      title: arb.unicodeString({ min: 1, max: 10 }),
      commentTexts: arb.array(arb.unicodeString({ min: 1, max: 12 }), { min: 0, max: 2 }),
      annotationCount: arb.int(0, 2),
    }), { min: 1, max: 5 }),
    ops: arb.array(arb.record({
      type: arb.constantFrom(
        'createProject', 'insertVideo', 'moveVideo', 'deleteVideo',
        'setFinal', 'cancelFinal', 'deleteProject',
      ),
      pIdx: arb.int(0, 4),
      vIdx: arb.int(0, 5),
      name: arb.unicodeString({ min: 1, max: 10 }),
      flag: arb.bool(),
    }), { min: 8, max: 24 }),
  });

  const assertFinalInvariant = (store, liveProjectIds) => {
    for (const pid of liveProjectIds) {
      const project = store.findProject(pid);
      if (!project) continue;
      const finalId = project.finalVideoId;
      if (finalId !== null && finalId !== undefined) {
        assert.equal(store.findVideo(finalId)?.projectId, project.id);
      }
    }
  };

  await forAll(scenarioArb, async ({ projectNames, videoSpecs, ops }) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-pbt-store-final-'));
    const dbFile = path.join(tmpDir, 'db.json');
    try {
      const store = createStore(dbFile);
      store.load();

      const liveProjectIds = [];
      const liveVideoIds = [];
      const nameToProject = new Map();
      for (const name of projectNames) {
        const project = store.createProject(name);
        liveProjectIds.push(project.id);
        nameToProject.set(name, project.id);
      }

      let seq = 0;
      const nextId = (prefix) => `${prefix}${String((seq += 1)).padStart(8, '0')}`;

      for (const spec of videoSpecs) {
        const pid = liveProjectIds.length ? liveProjectIds[spec.pIdx % liveProjectIds.length] : null;
        const id = nextId('v');
        const video = store.insertVideo(makeVideo(id, {
          title: spec.title,
          file: `${id}.mp4`,
          projectId: pid,
          createdAt: Date.now() + seq,
        }));
        liveVideoIds.push(video.id);
        for (const text of spec.commentTexts) {
          store.insertComment({
            videoId: video.id,
            time: seq % 5,
            text,
            author: 'alice',
            done: false,
            color: '#8ab4ff',
          });
        }
        for (let i = 0; i < spec.annotationCount; i += 1) {
          store.insertAnnotation({
            videoId: video.id,
            start: i,
            end: i + 1,
            strokes: [{ color: '#ff5a4d', width: 0.004, points: [[0, 0], [0.5, 0.5]] }],
            author: 'alice',
            done: false,
            createdAt: Date.now() + seq,
          });
        }
      }
      assertFinalInvariant(store, liveProjectIds);

      for (const op of ops) {
        switch (op.type) {
          case 'createProject': {
            const project = store.createProject(op.name);
            liveProjectIds.push(project.id);
            break;
          }
          case 'insertVideo': {
            if (!liveProjectIds.length) break;
            const pid = liveProjectIds[op.pIdx % liveProjectIds.length];
            const id = nextId('v');
            store.insertVideo(makeVideo(id, {
              title: op.name,
              file: `${id}.mp4`,
              projectId: op.flag ? pid : null,
              createdAt: Date.now() + seq,
            }));
            liveVideoIds.push(id);
            break;
          }
          case 'moveVideo': {
            if (!liveVideoIds.length) break;
            const vid = liveVideoIds[op.vIdx % liveVideoIds.length];
            const video = store.findVideo(vid);
            if (!video) break;
            const prev = video.projectId;
            const target = liveProjectIds.length && op.flag
              ? liveProjectIds[op.pIdx % liveProjectIds.length]
              : null;
            if (prev && prev !== target && store.findProject(prev)?.finalVideoId === vid) {
              store.clearProjectFinal(prev, vid);
            }
            store.updateVideo(vid, { projectId: target });
            break;
          }
          case 'deleteVideo': {
            if (!liveVideoIds.length) break;
            const idx = op.vIdx % liveVideoIds.length;
            const [vid] = liveVideoIds.splice(idx, 1);
            const video = store.findVideo(vid);
            if (video?.projectId && store.findProject(video.projectId)?.finalVideoId === vid) {
              store.clearProjectFinal(video.projectId, vid);
            }
            store.deleteVideo(vid);
            break;
          }
          case 'setFinal': {
            if (!liveProjectIds.length || !liveVideoIds.length) break;
            const pid = liveProjectIds[op.pIdx % liveProjectIds.length];
            const candidates = liveVideoIds.filter((vid) => store.findVideo(vid)?.projectId === pid);
            if (candidates.length) {
              store.setProjectFinal(pid, candidates[op.vIdx % candidates.length]);
            }
            break;
          }
          case 'cancelFinal': {
            if (!liveProjectIds.length) break;
            store.setProjectFinal(liveProjectIds[op.pIdx % liveProjectIds.length], null);
            break;
          }
          case 'deleteProject': {
            if (!liveProjectIds.length) break;
            const idx = op.pIdx % liveProjectIds.length;
            const [pid] = liveProjectIds.splice(idx, 1);
            const affected = store.listVideos()
              .filter((video) => video.projectId === pid)
              .map((video) => ({
                id: video.id,
                commentIds: store.listComments(video.id).map((item) => item.id),
                annotationIds: store.listAnnotations(video.id).map((item) => item.id),
              }));
            store.deleteProject(pid);
            for (const item of affected) {
              assert.equal(store.findVideo(item.id)?.projectId, null);
              assert.deepEqual(store.listComments(item.id).map((c) => c.id), item.commentIds);
              assert.deepEqual(store.listAnnotations(item.id).map((a) => a.id), item.annotationIds);
            }
            break;
          }
          default:
            break;
        }
        assertFinalInvariant(store, liveProjectIds);
      }
      store.flush();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
