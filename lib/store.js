import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

const EMPTY = () => ({ version: 1, projects: [], videos: [], comments: [], annotations: [] });

/** 复盘条目统一存字符串数组：旧的整段字符串按行拆开，空行丢掉，不让老记录消失 */
function normalizeSummaryList(value) {
  if (Array.isArray(value)) {
    return value.filter((item) => typeof item === 'string' && item !== '');
  }
  if (typeof value === 'string') {
    return value.split('\n').map((line) => line.trim()).filter(Boolean);
  }
  return [];
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/** 旧库没有 projects / 视频没有 projectId。空 projectId 就是「未分类」，不删任何视频、弹幕、画笔。 */
function migrateProjects(file, parsed) {
  const videos = Array.isArray(parsed.videos) ? parsed.videos : [];
  const comments = Array.isArray(parsed.comments) ? parsed.comments : [];
  const annotations = Array.isArray(parsed.annotations) ? parsed.annotations : [];
  const needs = !Array.isArray(parsed.projects)
    || videos.some((video) => video && !Object.prototype.hasOwnProperty.call(video, 'projectId'));
  if (!needs) return parsed;

  const before = { videos: videos.length, comments: comments.length, annotations: annotations.length };
  const backup = `${file}.${stamp()}.bak`;
  fs.copyFileSync(file, backup);

  if (!Array.isArray(parsed.projects)) parsed.projects = [];
  for (const video of videos) {
    if (!video || typeof video !== 'object') continue;
    if (!Object.prototype.hasOwnProperty.call(video, 'projectId') || video.projectId === '') video.projectId = null;
  }
  const after = {
    videos: parsed.videos.length,
    comments: parsed.comments.length,
    annotations: parsed.annotations.length,
  };
  if (before.videos !== after.videos || before.comments !== after.comments || before.annotations !== after.annotations) {
    console.error(`[store] 迁移中止，数量对不上：${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    return parsed;
  }
  fs.writeFileSync(file, JSON.stringify(parsed, null, 2));
  console.log(`[store] 已迁移到项目库：视频 ${after.videos}、弹幕 ${after.comments}、画笔 ${after.annotations}，备份 ${backup}`);
  return parsed;
}

/**
 * 单文件 JSON 存储。数据量是「几支片 + 几百条评论」的量级，
 * 用 node:sqlite 属于杀鸡用牛刀，JSON + 原子写更透明。
 */
export function createStore(file) {
  let state = EMPTY();
  let timer = null;
  let dirty = false;

  function load() {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = migrateProjects(file, JSON.parse(raw));
      state = { ...EMPTY(), ...parsed };
      if (!Array.isArray(state.projects)) state.projects = [];
      for (const video of state.videos) {
        if (video && !video.projectId) video.projectId = null;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn(`[store] 读取 ${file} 失败，按空库启动：${err.message}`);
      state = EMPTY();
    }
  }

  function writeSync() {
    if (!dirty) return;
    const tmp = `${file}.tmp`;
    const payload = JSON.stringify(state, null, 2);
    try {
      fs.writeFileSync(tmp, payload);
      try {
        fs.renameSync(tmp, file);
      } catch (err) {
        // Windows 上目标文件被杀软或打开中的服务窗口占住时，rename 会报 EPERM/EACCES/EBUSY，
        // 这时直接覆盖写主文件，宁可慢一点也不能静默丢写
        if (err.code !== 'EPERM' && err.code !== 'EACCES' && err.code !== 'EBUSY') throw err;
        fs.writeFileSync(file, payload);
        try {
          fs.unlinkSync(tmp);
        } catch {
          /* 临时文件清理失败不影响主数据 */
        }
      }
      dirty = false;
    } catch (err) {
      console.error(`[store] 写入失败：${err.message}`);
    }
  }

  function save() {
    dirty = true;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      writeSync();
    }, 120);
  }

  const byTime = (a, b) => a.time - b.time || a.createdAt - b.createdAt;
  // 老库里的评论 / 标注没有 replies 字段，读出去时补成空数组，不改动磁盘上的旧数据
  const withReplies = (c) => (Array.isArray(c.replies) ? c : { ...c, replies: [] });

  /** 弹幕和画笔标注共用的回复读写；key = 'comments' | 'annotations' */
  function pushReply(key, id, input) {
    const item = state[key].find((x) => x.id === id);
    if (!item) return null;
    if (!Array.isArray(item.replies)) item.replies = [];
    const reply = { id: randomUUID(), createdAt: Date.now(), ...input };
    item.replies.push(reply);
    save();
    return { item, reply };
  }
  function dropReply(key, id, replyId) {
    const item = state[key].find((x) => x.id === id);
    if (!item || !Array.isArray(item.replies)) return null;
    const before = item.replies.length;
    item.replies = item.replies.filter((r) => r.id !== replyId);
    if (item.replies.length === before) return null;
    save();
    return item;
  }

  return {
    load,
    flush: writeSync,

    listProjects() {
      return [...state.projects].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    },
    findProject(id) {
      return state.projects.find((p) => p.id === id) || null;
    },
    createProject(name) {
      const now = Date.now();
      const project = { id: randomUUID(), name, createdAt: now, updatedAt: now };
      state.projects.push(project);
      save();
      return project;
    },
    renameProject(id, name) {
      const project = state.projects.find((p) => p.id === id);
      if (!project) return null;
      project.name = name;
      project.updatedAt = Date.now();
      save();
      return project;
    },
    /** 删除项目只摘掉文件夹，视频回到未分类，文件和弹幕都留着 */
    deleteProject(id) {
      const project = state.projects.find((p) => p.id === id);
      if (!project) return null;
      let moved = 0;
      for (const video of state.videos) {
        if (video.projectId === id) {
          video.projectId = null;
          moved += 1;
        }
      }
      state.projects = state.projects.filter((p) => p.id !== id);
      save();
      return { project, moved };
    },
    touchProject(id) {
      const project = state.projects.find((p) => p.id === id);
      if (!project) return null;
      project.updatedAt = Date.now();
      save();
      return project;
    },
    /** 项目踩坑与总结：双栏（避坑 / 经验），单独记 summaryUpdatedAt / summaryUpdatedBy，不扰动视频更新时间排序。
     *  传对象 { pitfalls, tips }；传字符串时按旧版单字段处理，向后兼容。 */
    setProjectSummary(id, patch, updatedBy = '') {
      const project = state.projects.find((p) => p.id === id);
      if (!project) return null;
      if (patch && typeof patch === 'object') {
        const pitfalls = normalizeSummaryList(patch.pitfalls);
        const tips = normalizeSummaryList(patch.tips);
        project.summaryPitfalls = pitfalls;
        project.summaryTips = tips;
        // 旧版单字段只在只读时兜底展示，写完新字段就清掉，避免重复
        project.summary = '';
        const hasContent = Boolean(pitfalls.length || tips.length);
        project.summaryUpdatedAt = hasContent ? Date.now() : null;
        project.summaryUpdatedBy = hasContent ? (updatedBy || '') : '';
      } else {
        const summary = typeof patch === 'string' ? patch : '';
        project.summary = summary;
        project.summaryUpdatedAt = summary ? Date.now() : null;
        project.summaryUpdatedBy = summary ? (updatedBy || '') : '';
      }
      save();
      // 保存完马上关窗口 / 重启 Windows 服务时，别把数据卡在 120ms 防抖里
      writeSync();
      return project;
    },
    /** 定稿：finalVideoId 指向项目里的一支片，传 null 取消。定稿不算内容更新，不碰 updatedAt */
    setProjectFinal(id, videoId) {
      const project = state.projects.find((p) => p.id === id);
      if (!project) return null;
      if (videoId) {
        project.finalVideoId = videoId;
        project.finalAt = Date.now();
      } else {
        project.finalVideoId = null;
        project.finalAt = null;
      }
      save();
      writeSync();
      return project;
    },
    /** 最终版被删掉 / 移出项目时摘掉标记；返回是否真的清了 */
    clearProjectFinal(projectId, videoId) {
      const project = state.projects.find((p) => p.id === projectId);
      if (!project || project.finalVideoId !== videoId) return false;
      project.finalVideoId = null;
      project.finalAt = null;
      save();
      return true;
    },

    listVideos() {
      return [...state.videos].sort((a, b) => b.createdAt - a.createdAt);
    },
    findVideo(id) {
      return state.videos.find((v) => v.id === id) || null;
    },
    insertVideo(video) {
      state.videos.push(video);
      save();
      return video;
    },
    updateVideo(id, patch) {
      const video = state.videos.find((v) => v.id === id);
      if (!video) return null;
      Object.assign(video, patch);
      save();
      return video;
    },
    deleteVideo(id) {
      state.videos = state.videos.filter((v) => v.id !== id);
      state.comments = state.comments.filter((c) => c.videoId !== id);
      state.annotations = state.annotations.filter((a) => a.videoId !== id);
      save();
    },
    /** 批量改署名：把 from 名下的视频全部换成 to，一次写盘。弹幕和画笔的 author 不动。 */
    renameUploader(from, to) {
      let count = 0;
      for (const video of state.videos) {
        if (video.uploader !== from) continue;
        video.uploader = to;
        count += 1;
      }
      if (count) save();
      return count;
    },

    listComments(videoId) {
      return state.comments.filter((c) => c.videoId === videoId).sort(byTime).map(withReplies);
    },
    findComment(id) {
      const comment = state.comments.find((c) => c.id === id);
      return comment ? withReplies(comment) : null;
    },
    insertComment(input) {
      const comment = { id: randomUUID(), createdAt: Date.now(), done: false, replies: [], ...input };
      state.comments.push(comment);
      save();
      return comment;
    },
    updateComment(id, patch) {
      const comment = state.comments.find((c) => c.id === id);
      if (!comment) return null;
      Object.assign(comment, patch);
      save();
      return comment;
    },
    /** 在一条弹幕 / 画笔标注下追加回复，返回 { item, reply }，item 是更新后的整条 */
    addReply(kind, id, input) {
      return pushReply(kind === 'annotation' ? 'annotations' : 'comments', id, input);
    },
    deleteReply(kind, id, replyId) {
      return dropReply(kind === 'annotation' ? 'annotations' : 'comments', id, replyId);
    },
    deleteComment(id) {
      const before = state.comments.length;
      state.comments = state.comments.filter((c) => c.id !== id);
      if (state.comments.length !== before) save();
      return state.comments.length !== before;
    },

    listAnnotations(videoId) {
      return state.annotations.filter((a) => a.videoId === videoId).sort(byTime).map(withReplies);
    },
    findAnnotation(id) {
      const annotation = state.annotations.find((a) => a.id === id);
      return annotation ? withReplies(annotation) : null;
    },
    insertAnnotation(input) {
      const annotation = { id: randomUUID(), createdAt: Date.now(), done: false, replies: [], ...input };
      state.annotations.push(annotation);
      save();
      return annotation;
    },
    updateAnnotation(id, patch) {
      const annotation = state.annotations.find((a) => a.id === id);
      if (!annotation) return null;
      Object.assign(annotation, patch);
      save();
      return withReplies(annotation);
    },
    deleteAnnotation(id) {
      const before = state.annotations.length;
      state.annotations = state.annotations.filter((a) => a.id !== id);
      if (state.annotations.length !== before) save();
      return state.annotations.length !== before;
    },

    stats() {
      return {
        videos: state.videos.length,
        comments: state.comments.length,
        annotations: state.annotations.length,
      };
    },
  };
}
