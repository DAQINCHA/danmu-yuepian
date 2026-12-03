async function request(method, url, body) {
  const options = { method, headers: {} };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const res = await fetch(url, options);
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const error = new Error(data.error || `请求失败 (${res.status})`);
    // 项目上锁：带上足够的上下文，前端好弹解锁框而不是一句红字
    if (data.locked) error.locked = true;
    if (data.projectId) error.projectId = data.projectId;
    if (data.projectName) error.projectName = data.projectName;
    if (data.hint) error.hint = data.hint;
    if (data.remaining !== undefined) error.remaining = data.remaining;
    if (data.summaryRequired) error.summaryRequired = true;
    if (data.minSummaryFieldLength !== undefined) error.minSummaryFieldLength = data.minSummaryFieldLength;
    if (data.pitfallsLength !== undefined) error.pitfallsLength = data.pitfallsLength;
    if (data.tipsLength !== undefined) error.tipsLength = data.tipsLength;
    throw error;
  }
  return data;
}

export const api = {
  getConfig: () => request('GET', '/api/config'),
  listVideos: () => request('GET', '/api/videos'),
  listProjects: () => request('GET', '/api/projects'),
  createProject: (name, lock) => request('POST', '/api/projects', lock ? { name, ...lock } : { name }),
  renameProject: (id, name) => request('PATCH', `/api/projects/${id}`, { name }),
  // 项目踩坑与总结（避坑 / 经验两栏，单独保存或随定稿一起提交）
  saveProjectSummary: (id, { pitfalls, tips } = {}, summaryAuthor) => request('PATCH', `/api/projects/${id}`, {
    summaryPitfalls: pitfalls,
    summaryTips: tips,
    ...(summaryAuthor ? { summaryAuthor } : {}),
  }),
  // videoId 为 null 时取消定稿；可选同时提交两栏总结一步完成沉淀+定稿
  setProjectFinal: (id, videoId, summaryPatch) => request('PATCH', `/api/projects/${id}`, {
    finalVideoId: videoId || null,
    ...(summaryPatch && (summaryPatch.pitfalls !== undefined || summaryPatch.tips !== undefined) ? {
      summaryPitfalls: summaryPatch.pitfalls,
      summaryTips: summaryPatch.tips,
      ...(summaryPatch.summaryAuthor ? { summaryAuthor: summaryPatch.summaryAuthor } : {}),
    } : {}),
  }),
  // password 传空字符串 = 取消密码；已经上锁时要带 currentPassword
  setProjectPassword: (id, patch) => request('POST', `/api/projects/${id}/password`, patch),
  unlockProject: (id, password) => request('POST', `/api/projects/${id}/unlock`, { password }),
  deleteProject: (id, password) => request('DELETE', `/api/projects/${id}`, password ? { password } : undefined),
  getVideo: (id) => request('GET', `/api/videos/${id}`),
  patchVideo: (id, patch) => request('PATCH', `/api/videos/${id}`, patch),
  // 批量改署名：把 from 名下所有视频并到 to，弹幕 / 画笔的 author 不动
  renameUploader: (from, to) => request('PATCH', '/api/uploaders', { from, to }),
  moveVideo: (id, projectId) => request('PATCH', `/api/videos/${id}`, { projectId: projectId || null }),
  deleteVideo: (id) => request('DELETE', `/api/videos/${id}`),
  addComment: (id, comment) => request('POST', `/api/videos/${id}/comments`, comment),
  setCommentDone: (id, done) => request('PATCH', `/api/comments/${id}`, { done }),
  // 只能改自己署名的弹幕，服务端按 author 核对
  editComment: (id, text, author) => request('PATCH', `/api/comments/${id}`, { text, author }),
  deleteComment: (id) => request('DELETE', `/api/comments/${id}`),
  // kind = 'comment' | 'annotation'，弹幕和画笔标注的回复接口同构
  addReply: (kind, id, reply) => request('POST', `/api/${kind}s/${id}/replies`, reply),
  deleteReply: (kind, id, replyId, author) => request(
    'DELETE',
    `/api/${kind}s/${id}/replies/${replyId}?author=${encodeURIComponent(author || '')}`,
  ),
  addAnnotation: (id, annotation) => request('POST', `/api/videos/${id}/annotations`, annotation),
  setAnnotationDone: (id, done) => request('PATCH', `/api/annotations/${id}`, { done }),
  setAnnotationRange: (id, start, end) => request('PATCH', `/api/annotations/${id}`, { start, end }),
  deleteAnnotation: (id) => request('DELETE', `/api/annotations/${id}`),
};

/**
 * 上传走 XHR：需要 upload 进度事件，fetch 目前给不了。
 * 文件名等信息放自定义头，body 直接是 File 本体，服务端原样落盘。
 * signal 用来在关掉弹窗时中止；服务端收到中断不会入库。
 */
export function uploadVideo(file, meta, onProgress, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const abortError = () => Object.assign(new Error('上传已取消'), { name: 'AbortError' });
    if (signal?.aborted) {
      reject(abortError());
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/videos');
    xhr.setRequestHeader('X-Filename', encodeURIComponent(file.name));
    xhr.setRequestHeader('X-Title', encodeURIComponent(meta.title || ''));
    xhr.setRequestHeader('X-Uploader', encodeURIComponent(meta.uploader || ''));
    xhr.setRequestHeader('X-Duration', String(meta.duration || 0));
    xhr.setRequestHeader('X-Fps', String(meta.fps || 25));
    if (meta.newProjectName) xhr.setRequestHeader('X-New-Project-Name', encodeURIComponent(meta.newProjectName));
    else if (meta.projectId) xhr.setRequestHeader('X-Project-Id', encodeURIComponent(meta.projectId));

    if (signal) signal.addEventListener('abort', () => xhr.abort(), { once: true });

    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded / event.total);
    });

    xhr.addEventListener('load', () => {
      let payload = {};
      try {
        payload = JSON.parse(xhr.responseText || '{}');
      } catch {
        payload = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) finish(resolve, payload);
      else finish(reject, new Error(payload.error || `上传失败 (${xhr.status})`));
    });
    xhr.addEventListener('error', () => finish(reject, new Error('上传中断，检查网络或服务是否还在运行')));
    xhr.addEventListener('abort', () => finish(reject, abortError()));

    xhr.send(file);
  });
}

export function probeDuration(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const probe = document.createElement('video');
    const done = (value) => {
      URL.revokeObjectURL(url);
      probe.removeAttribute('src');
      resolve(value);
    };
    probe.preload = 'metadata';
    probe.addEventListener('loadedmetadata', () => {
      done(Number.isFinite(probe.duration) && probe.duration > 0 ? probe.duration : 0);
    });
    probe.addEventListener('error', () => done(0));
    setTimeout(() => done(0), 8000);
    probe.src = url;
  });
}
