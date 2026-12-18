import fs from 'node:fs'; import { randomUUID } from 'node:crypto';
const EMPTY = () => ({ version: 1, projects: [], videos: [], comments: [], annotations: [] });
const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
/** 复盘条目统一存字符串数组：旧的整段字符串按行拆开，空行丢掉，不让老记录消失 */
const normalizeSummaryList = (value) => (Array.isArray(value)
  ? value.filter((item) => typeof item === 'string' && item !== '')
  : typeof value === 'string' ? value.split('\n').map((line) => line.trim()).filter(Boolean) : []);
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
function atomicSync(target, payload) {
  const tmp = `${target}.tmp`;
  try { fs.writeFileSync(tmp, payload);
    try { fs.renameSync(tmp, target); } catch (err) {
      if (!RETRY_CODES.has(err.code)) throw err;
      fs.writeFileSync(target, payload); try { fs.unlinkSync(tmp); } catch {}
    }
  } catch (err) { try { fs.unlinkSync(tmp); } catch {} throw err; }
}
async function atomicAsync(target, payload, ok) {
  const tmp = `${target}.tmp`;
  try { await fs.promises.writeFile(tmp, payload);
    if (ok && !ok()) { try { await fs.promises.unlink(tmp); } catch {} return false; }
    try { await fs.promises.rename(tmp, target); } catch (err) {
      if (!RETRY_CODES.has(err.code)) throw err;
      await fs.promises.writeFile(target, payload); try { await fs.promises.unlink(tmp); } catch {}
    }
    return true;
  } catch (err) { try { await fs.promises.unlink(tmp); } catch {} throw err; }
}
/** 旧库没有 projects / 视频没有 projectId。空 projectId 就是「未分类」，不删任何视频、弹幕、画笔。 */
function migrateProjects(file, parsed) {
  const videos = Array.isArray(parsed.videos) ? parsed.videos : [], comments = Array.isArray(parsed.comments) ? parsed.comments : [], annotations = Array.isArray(parsed.annotations) ? parsed.annotations : [];
  const needs = !Array.isArray(parsed.projects) || videos.some((v) => v && !Object.prototype.hasOwnProperty.call(v, 'projectId'));
  if (!needs) return parsed;
  const before = { videos: videos.length, comments: comments.length, annotations: annotations.length }, backup = `${file}.${stamp()}.bak`;
  fs.copyFileSync(file, backup); if (!Array.isArray(parsed.projects)) parsed.projects = [];
  for (const v of videos) if (v && typeof v === 'object' && (!Object.prototype.hasOwnProperty.call(v, 'projectId') || v.projectId === '')) v.projectId = null;
  const after = { videos: parsed.videos.length, comments: parsed.comments.length, annotations: parsed.annotations.length };
  if (before.videos !== after.videos || before.comments !== after.comments || before.annotations !== after.annotations) { console.error(`[store] 迁移中止，数量对不上：${JSON.stringify(before)} -> ${JSON.stringify(after)}`); return parsed; }
  atomicSync(file, JSON.stringify(parsed));
  console.log(`[store] 已迁移到项目库：视频 ${after.videos}、弹幕 ${after.comments}、画笔 ${after.annotations}，备份 ${backup}`); return parsed;
}
/** 单文件 JSON 存储：内存 Map + 有序索引，异步防抖快照，总结/定稿先写 WAL，失败自动退避重试。 */
export function createStore(file) {
  const walFile = `${file}.wal`;
  let state = EMPTY(), dirty = false, rev = 0, timer = null, retryTimer = null, retryDelay = 80, writing = false, epoch = 0;
  let pCacheRev = -1, pCache = [], vCacheRev = -1, vCache = [];
  let projectsById = new Map(), videosById = new Map(), videosByProject = new Map(), commentsById = new Map(), commentsByVideo = new Map(), annotationsById = new Map(), annotationsByVideo = new Map();
  const cmpComment = (a, b) => (a.time - b.time) || (a.createdAt - b.createdAt), cmpAnnotation = (a, b) => (a.start - b.start) || (a.createdAt - b.createdAt);
  function insertSorted(arr, item, cmp) {
    let lo = 0, hi = arr.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (cmp(arr[mid], item) <= 0) lo = mid + 1; else hi = mid; }
    arr.splice(lo, 0, item);
  }
  const orderedAdd = (map, key, item, cmp) => { const arr = map.get(key); if (!arr) map.set(key, [item]); else insertSorted(arr, item, cmp); };
  function orderedRemove(map, key, item) {
    const arr = map.get(key); if (!arr) return; const i = arr.indexOf(item); if (i < 0) return;
    arr.splice(i, 1); if (!arr.length) map.delete(key);
  }
  function bucketAdd(map, key, item) { let set = map.get(key); if (!set) map.set(key, set = new Set()); set.add(item); }
  function bucketRemove(map, key, item) { const set = map.get(key); if (!set) return; set.delete(item); if (!set.size) map.delete(key); }
  function rebuildIndexes() {
    projectsById = new Map(); videosById = new Map(); videosByProject = new Map(); commentsById = new Map(); commentsByVideo = new Map(); annotationsById = new Map(); annotationsByVideo = new Map();
    for (const p of state.projects) if (p && p.id) projectsById.set(p.id, p);
    for (const v of state.videos) if (v) { videosById.set(v.id, v); bucketAdd(videosByProject, v.projectId || null, v); }
    for (const c of state.comments) if (c) { commentsById.set(c.id, c); orderedAdd(commentsByVideo, c.videoId, c, cmpComment); }
    for (const a of state.annotations) if (a) { annotationsById.set(a.id, a); orderedAdd(annotationsByVideo, a.videoId, a, cmpAnnotation); }
  }
  function appendWal(rec) { try { fs.appendFileSync(walFile, JSON.stringify(rec) + '\n'); } catch {} }
  function replayWal() {
    let raw; try { raw = fs.readFileSync(walFile, 'utf8'); } catch { return false; }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue; let rec; try { rec = JSON.parse(line); } catch { continue; }
      const p = state.projects.find((item) => item && item.id === rec?.id); if (!p) continue;
      if (rec.op === 'setProjectSummary' && rec.fields && typeof rec.fields === 'object') Object.assign(p, rec.fields);
      else if (rec.op === 'setProjectFinal') {
        const vid = Object.prototype.hasOwnProperty.call(rec, 'finalVideoId') ? rec.finalVideoId : rec.videoId;
        p.finalVideoId = vid ?? null; p.finalAt = rec.finalAt ?? null;
      }
    }
    return true;
  }
  function load() {
    try {
      const parsed = migrateProjects(file, JSON.parse(fs.readFileSync(file, 'utf8')));
      state = { ...EMPTY(), ...parsed };
      for (const key of ['projects', 'videos', 'comments', 'annotations']) if (!Array.isArray(state[key])) state[key] = [];
      for (const v of state.videos) if (v && !v.projectId) v.projectId = null;
      for (const x of state.comments) if (x && !Array.isArray(x.replies)) x.replies = [];
      for (const x of state.annotations) if (x && !Array.isArray(x.replies)) x.replies = [];
    } catch (err) { if (err.code !== 'ENOENT') console.warn(`[store] 读取 ${file} 失败，按空库启动：${err.message}`); state = EMPTY(); }
    const hadWal = replayWal(); pCacheRev = vCacheRev = -1; rebuildIndexes();
    if (hadWal) { dirty = true; scheduleWrite(); }
  }
  function scheduleWrite(delay = 120) { if (timer || retryTimer || writing) return; timer = setTimeout(() => { timer = null; writeAsync(); }, delay); }
  function scheduleRetry() {
    if (retryTimer) return; if (timer) { clearTimeout(timer); timer = null; }
    const delay = retryDelay; retryDelay = Math.min(retryDelay * 2, 1500);
    retryTimer = setTimeout(() => { retryTimer = null; writeAsync(); }, delay); retryTimer.unref?.();
  }
  async function writeAsync() {
    if (writing || !dirty) return;
    writing = true;
    const myEpoch = epoch, snapshot = JSON.stringify(state), snapRev = rev;
    try {
      const done = await atomicAsync(file, snapshot, () => epoch === myEpoch);
      writing = false;
      if (!done) { if (dirty) scheduleWrite(0); return; }
      retryDelay = 80; if (snapRev === rev) dirty = false;
      if (dirty) scheduleWrite(); else { try { await fs.promises.unlink(walFile); } catch {} }
    } catch (err) { writing = false; console.error(`[store] 写入失败：${err.message}`); scheduleRetry(); }
  }
  function save() { rev += 1; dirty = true; scheduleWrite(); }
  function flush() {
    if (!dirty) return;
    if (timer) { clearTimeout(timer); timer = null; } if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    epoch += 1;
    try {
      atomicSync(file, JSON.stringify(state)); dirty = false; retryDelay = 80;
      for (const p of [`${file}.tmp`, walFile]) { try { fs.unlinkSync(p); } catch {} }
    } catch (err) { console.error(`[store] 写入失败：${err.message}`); scheduleRetry(); }
  }
  const withReplies = (c) => (Array.isArray(c.replies) ? c : { ...c, replies: [] });
  function pushReply(byId, id, input) {
    const item = byId.get(id); if (!item) return null; if (!Array.isArray(item.replies)) item.replies = [];
    const reply = { ...input, id: randomUUID(), createdAt: Date.now() };
    item.replies.push(reply); save(); return { item, reply };
  }
  function dropReply(byId, id, replyId) {
    const item = byId.get(id); if (!item || !Array.isArray(item.replies)) return null;
    const before = item.replies.length; item.replies = item.replies.filter((r) => r.id !== replyId);
    if (item.replies.length === before) return null; save(); return item;
  }
  return {
    load, flush, get rev() { return rev; },
    listProjects() { if (pCacheRev !== rev) { pCache = [...state.projects].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)); pCacheRev = rev; } return pCache.slice(); },
    findProject(id) { return projectsById.get(id) || null; },
    createProject(name) {
      const now = Date.now(), project = { id: randomUUID(), name, createdAt: now, updatedAt: now };
      state.projects.push(project); projectsById.set(project.id, project); save(); return project;
    },
    renameProject(id, name) { const p = projectsById.get(id); if (!p) return null; p.name = name; p.updatedAt = Date.now(); save(); return p; },
    /** 删除项目只摘掉文件夹，视频回到未分类，文件和弹幕都留着 */
    deleteProject(id) {
      const p = projectsById.get(id); if (!p) return null;
      let moved = 0; const set = videosByProject.get(id);
      if (set) { videosByProject.delete(id); let loose = videosByProject.get(null); if (!loose) videosByProject.set(null, loose = new Set());
        for (const v of set) { v.projectId = null; loose.add(v); moved += 1; } }
      state.projects = state.projects.filter((x) => x.id !== id); projectsById.delete(id); save();
      return { project: p, moved };
    },
    touchProject(id) { const p = projectsById.get(id); if (!p) return null; p.updatedAt = Date.now(); save(); return p; },
    /** 总结：双栏（避坑 / 经验）或旧版单字段；单独记 summaryUpdatedAt / summaryUpdatedBy，不扰动视频排序 */
    setProjectSummary(id, patch, updatedBy = '') {
      const p = projectsById.get(id); if (!p) return null;
      let fields;
      if (patch && typeof patch === 'object') {
        const pitfalls = normalizeSummaryList(patch.pitfalls), tips = normalizeSummaryList(patch.tips), has = Boolean(pitfalls.length || tips.length);
        p.summaryPitfalls = pitfalls; p.summaryTips = tips; p.summary = '';
        p.summaryUpdatedAt = has ? Date.now() : null; p.summaryUpdatedBy = has ? (updatedBy || '') : '';
        fields = { summaryPitfalls: pitfalls, summaryTips: tips, summary: '', summaryUpdatedAt: p.summaryUpdatedAt, summaryUpdatedBy: p.summaryUpdatedBy };
      } else {
        const summary = typeof patch === 'string' ? patch : '';
        p.summary = summary; p.summaryUpdatedAt = summary ? Date.now() : null; p.summaryUpdatedBy = summary ? (updatedBy || '') : '';
        fields = { summary, summaryUpdatedAt: p.summaryUpdatedAt, summaryUpdatedBy: p.summaryUpdatedBy };
      }
      appendWal({ op: 'setProjectSummary', id, fields }); save(); return p;
    },
    /** 定稿：finalVideoId 指向项目里的一支片，传 null 取消。定稿不算内容更新，不碰 updatedAt */
    setProjectFinal(id, videoId) {
      const p = projectsById.get(id); if (!p) return null;
      p.finalVideoId = videoId || null; p.finalAt = videoId ? Date.now() : null;
      appendWal({ op: 'setProjectFinal', id, finalVideoId: p.finalVideoId, finalAt: p.finalAt }); save(); return p;
    },
    /** 最终版被删掉 / 移出项目时摘掉标记；返回是否真的清了 */
    clearProjectFinal(pid, vid) {
      const p = projectsById.get(pid); if (!p || p.finalVideoId !== vid) return false;
      p.finalVideoId = null; p.finalAt = null; save(); return true;
    },
    listVideos() { if (vCacheRev !== rev) { vCache = [...state.videos].sort((a, b) => b.createdAt - a.createdAt); vCacheRev = rev; } return vCache.slice(); },
    listVideosByProject(projectId) { const set = videosByProject.get(projectId || null); return set ? [...set].sort((a, b) => b.createdAt - a.createdAt) : []; },
    findVideo(id) { return videosById.get(id) || null; },
    insertVideo(video) {
      video.projectId = video.projectId || null;
      state.videos.push(video); videosById.set(video.id, video); bucketAdd(videosByProject, video.projectId, video); save(); return video;
    },
    updateVideo(id, patch) {
      const v = videosById.get(id); if (!v) return null;
      const old = v.projectId || null; Object.assign(v, patch); v.projectId = v.projectId || null;
      if (old !== v.projectId) { bucketRemove(videosByProject, old, v); bucketAdd(videosByProject, v.projectId, v); }
      save(); return v;
    },
    deleteVideo(id) {
      const v = videosById.get(id); if (!v) return;
      videosById.delete(id); bucketRemove(videosByProject, v.projectId || null, v);
      for (const c of commentsByVideo.get(id) || []) commentsById.delete(c.id);
      for (const a of annotationsByVideo.get(id) || []) annotationsById.delete(a.id);
      commentsByVideo.delete(id); annotationsByVideo.delete(id);
      state.comments = state.comments.filter((c) => c.videoId !== id);
      state.annotations = state.annotations.filter((a) => a.videoId !== id);
      state.videos = state.videos.filter((x) => x.id !== id); save();
    },
    /** 批量改署名：把 from 名下的视频全部换成 to，一次写盘。弹幕和画笔的 author 不动。 */
    renameUploader(from, to) {
      let count = 0; for (const v of state.videos) if (v.uploader === from) { v.uploader = to; count += 1; }
      if (count) save(); return count;
    },
    listComments(videoId) { return (commentsByVideo.get(videoId) || []).map(withReplies); },
    findComment(id) { const c = commentsById.get(id); return c ? withReplies(c) : null; },
    insertComment(input) {
      const c = { ...input, id: randomUUID(), createdAt: Date.now(), done: false, replies: [] };
      state.comments.push(c); commentsById.set(c.id, c); orderedAdd(commentsByVideo, c.videoId, c, cmpComment); save(); return c;
    },
    updateComment(id, patch) {
      const c = commentsById.get(id); if (!c) return null;
      const ov = c.videoId, ot = c.time, oc = c.createdAt; Object.assign(c, patch);
      if (c.videoId !== ov || c.time !== ot || c.createdAt !== oc) { orderedRemove(commentsByVideo, ov, c); orderedAdd(commentsByVideo, c.videoId, c, cmpComment); }
      save(); return c;
    },
    /** 在一条弹幕 / 画笔标注下追加回复，返回 { item, reply }，item 是更新后的整条 */
    addReply(kind, id, input) { return pushReply(kind === 'annotation' ? annotationsById : commentsById, id, input); },
    deleteReply(kind, id, replyId) { return dropReply(kind === 'annotation' ? annotationsById : commentsById, id, replyId); },
    deleteComment(id) {
      const c = commentsById.get(id); if (!c) return false;
      commentsById.delete(id); orderedRemove(commentsByVideo, c.videoId, c);
      state.comments = state.comments.filter((x) => x.id !== id); save(); return true;
    },
    listAnnotations(videoId) { return (annotationsByVideo.get(videoId) || []).map(withReplies); },
    findAnnotation(id) { const a = annotationsById.get(id); return a ? withReplies(a) : null; },
    insertAnnotation(input) {
      const a = { ...input, id: randomUUID(), createdAt: Date.now(), done: false, replies: [] };
      state.annotations.push(a); annotationsById.set(a.id, a); orderedAdd(annotationsByVideo, a.videoId, a, cmpAnnotation); save(); return a;
    },
    updateAnnotation(id, patch) {
      const a = annotationsById.get(id); if (!a) return null;
      const ov = a.videoId, os = a.start, oc = a.createdAt; Object.assign(a, patch);
      if (a.videoId !== ov || a.start !== os || a.createdAt !== oc) { orderedRemove(annotationsByVideo, ov, a); orderedAdd(annotationsByVideo, a.videoId, a, cmpAnnotation); }
      save(); return withReplies(a);
    },
    deleteAnnotation(id) {
      const a = annotationsById.get(id); if (!a) return false;
      annotationsById.delete(id); orderedRemove(annotationsByVideo, a.videoId, a);
      state.annotations = state.annotations.filter((x) => x.id !== id); save(); return true;
    },
    stats() { return { videos: state.videos.length, comments: state.comments.length, annotations: state.annotations.length }; },
  };
}
