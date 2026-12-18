import { timecode, authorColor } from './format.js';
import { drawStrokes } from './annotations.js';
import { createFrameGrabber } from './capture.js';
import { createZip, dataUrlToBytes } from './zip.js';
import { renderReportPdf } from './pdf.js';
import { h } from './dom.js';
/** 审片报告：弹幕与画笔按时间码收成清单，带「已改」勾选与起始帧截图 */
const SHOT_MAX_WIDTH = 1280, PREFS_KEY = 'danmu:report';
/** 合并间隔（秒）；0 = 不合并，每条弹幕各截一帧 */
const GAPS = [0.5, 1, 2, 0], DEFAULT_PREFS = { frames: true, gap: 1, names: true };
export function loadPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    return { frames: raw.frames !== false, names: raw.names !== false, gap: GAPS.includes(raw.gap) ? raw.gap : DEFAULT_PREFS.gap };
  } catch { return { ...DEFAULT_PREFS }; }
}
function savePrefs(prefs) {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* 无痕模式存不了就算了 */ }
}
/** 第 0 帧的弹幕 = 整体意见，报告里单列为「整体问题」，不截帧、不写时间码 */
const isOverall = (comment) => comment.time < 0.001;
const byTime = (a, b) => a.time - b.time || (a.data.createdAt || 0) - (b.data.createdAt || 0);
/**
 * 截帧模式下的分组：相邻弹幕时间差 <= gap 的并成一组，只截组里第一条的那一帧；
 * 画笔标注的入点落在某组时间范围（前后放宽 gap）就并进去，这组改用标注入点那一帧并叠上笔迹。
 * 没并进任何组的画笔标注各自成组。gap = 0 时每条弹幕单独一组，标注只和同一帧的弹幕合并。
 * 返回 { overall: entry[], groups: { time, entries, annotations, key }[] }
 */
export function groupEntries(data, gap) {
  const fps = data.fps || 25, overall = [], comments = [];
  for (const comment of data.comments) (isOverall(comment) ? overall : comments).push({ kind: 'comment', time: comment.time, data: comment });
  overall.sort(byTime); comments.sort(byTime);
  const groups = [];
  let current = null;
  for (const entry of comments) {
    if (!current || gap <= 0 || entry.time - current.last > gap + 1e-6) {
      current = { first: entry.time, last: entry.time, entries: [], annotations: [], hasComments: true };
      groups.push(current);
    }
    current.entries.push(entry); current.last = entry.time;
  }
  const tolerance = gap > 0 ? gap : 0.5 / fps;
  const annotations = data.annotations
    .map((annotation) => ({ kind: 'annotation', time: annotation.start, data: annotation })).sort(byTime);
  for (const entry of annotations) {
    const host = groups.find((g) => g.hasComments && entry.time >= g.first - tolerance && entry.time <= g.last + tolerance);
    if (host) { host.entries.push(entry); host.annotations.push(entry.data); }
    else groups.push({ first: entry.time, last: entry.time, entries: [entry], annotations: [entry.data], hasComments: false });
  }
  for (const group of groups) {
    group.entries.sort(byTime); group.from = group.entries[0].time;
    group.time = group.annotations.length ? group.annotations[0].start : group.first;
    group.key = group.annotations.length ? `a:${group.annotations.map((a) => `${a.id}@${a.start}`).join(',')}` : `c:${group.time}`;
  }
  groups.sort((a, b) => a.from - b.from);
  return { overall, groups };
}
/** 单个画笔标注（不分组模式）的截帧 key，和只含这一条标注的组共用缓存 */
const annotationKey = (annotation) => `a:${annotation.id}@${annotation.start}`;
function collect(data) {
  const entries = [];
  for (const comment of data.comments) entries.push({ kind: 'comment', time: comment.time, data: comment });
  for (const annotation of data.annotations) entries.push({ kind: 'annotation', time: annotation.start, data: annotation });
  return entries.sort(byTime);
}
const framesOf = (annotation, fps) => Math.max(1, Math.round((annotation.end - annotation.start) * (fps || 25)));
const describe = (entry, fps) => (entry.kind === 'comment' ? entry.data.text : `画笔标注 · 共 ${framesOf(entry.data, fps)} 帧`);
/**
 * 表头只有「序号. 作者」，不分组时前面加时间码；不标「弹幕」「画笔」类型；names=false 时不写作者和回复署名。
 * overall：整体问题，不带时间码；inGroup：画面分组内，时间码只出现在组标题上。
 */
function pushEntry(lines, entry, index, fps, { level = '##', shot = null, overall = false, inGroup = false, names = true } = {}) {
  const head = [`${index + 1}.`];
  if (!overall && !inGroup) head.push(timecode(entry.time));
  if (names) head.push(entry.data.author || '匿名');
  // 不显示名字时只剩「序号. 时间码」
  lines.push(`${level} ${head[0]} ${head.slice(1).join(' · ')}`.trimEnd(), '');
  lines.push(String(describe(entry, fps)).replace(/\r\n?/g, '\n').split('\n').join('  \n'), '');
  if (shot) lines.push(`![起始帧](${shot})`, '');
  // 弹幕和画笔标注的回复：放在正文 / 起始帧之后、「已修改」之前
  const replies = Array.isArray(entry.data.replies) ? entry.data.replies : [];
  if (replies.length) {
    // 每条回复单独一段引用，免得在 Markdown 里糊成一行
    replies.forEach((reply, i) => {
      if (i) lines.push('>');
      lines.push(names ? `> ↳ **${reply.author || '匿名'}**：${reply.text}` : `> ↳ ${reply.text}`);
    });
    lines.push('');
  }
  lines.push(`- [${entry.data.done ? 'x' : ' '}] 已修改`, '');
}
/**
 * shots：可选，截帧 key -> 图片地址（下载 zip 时是 images/frame-001.jpg 这样的相对路径）；
 * 不传时不带图。prefs.frames 打开时按画面分组输出；两种模式下「整体问题」都单列在最前。
 */
export function buildMarkdown(data, shots = null, prefs = loadPrefs()) {
  const entries = collect(data), names = prefs?.names !== false, done = entries.filter((e) => e.data.done).length;
  const lines = [
    `# 审片报告 · ${data.video.title}`, '', `- 生成时间：${new Date().toLocaleString('zh-CN')}`,
    `- 意见：共 ${entries.length} 条，已改 ${done} 条，待改 ${entries.length - done} 条`, '', '---', '',
  ];
  const overallEntries = entries.filter((e) => e.kind === 'comment' && isOverall(e.data));
  let index = 0;
  if (overallEntries.length) {
    lines.push('## 整体问题', '');
    for (const entry of overallEntries) pushEntry(lines, entry, index++, data.fps, { level: '###', overall: true, names });
  }
  if (prefs?.frames) {
    const { groups } = groupEntries(data, prefs.gap);
    groups.forEach((group, gi) => {
      lines.push(`## 画面 ${gi + 1} · ${timecode(group.time)} · ${group.entries.length} 条`, '');
      const shot = shots?.get(group.key);
      if (shot) lines.push(`![画面 ${gi + 1}](${shot})`, '');
      for (const entry of group.entries) pushEntry(lines, entry, index++, data.fps, { level: '###', inGroup: true, names });
    });
  } else {
    for (const entry of entries) {
      if (overallEntries.includes(entry)) continue;
      const shot = entry.kind === 'annotation' ? shots?.get(annotationKey(entry.data)) : null;
      pushEntry(lines, entry, index++, data.fps, { shot, names });
    }
  }
  if (!entries.length) lines.push('（这一版还没有任何意见）', '');
  return lines.join('\n');
}
function pdfItem(entry, index, fps, { overall = false, inGroup = false, names = true } = {}) {
  // 不显示名字：署名留空，署名色也不用（免得靠颜色认出是谁）
  const author = names ? entry.data.author || '匿名' : null;
  const replies = Array.isArray(entry.data.replies) ? entry.data.replies : [];
  return {
    index, time: overall || inGroup ? null : timecode(entry.time), kind: entry.kind, author,
    color: author ? authorColor(author) : null, text: describe(entry, fps), done: Boolean(entry.data.done),
    replies: replies.map((reply) => ({ author: names ? reply.author || '匿名' : null,
      color: names ? authorColor(reply.author || '匿名') : null, text: reply.text })),
  };
}
/** PDF 排版用的结构，内容和顺序与 buildMarkdown 一致；images：截帧 key -> data URL */
function buildPdfModel(data, images, prefs) {
  const entries = collect(data), names = prefs?.names !== false, sections = [];
  const overallEntries = entries.filter((e) => e.kind === 'comment' && isOverall(e.data));
  let index = 0;
  if (overallEntries.length) {
    sections.push({ heading: '整体问题', items: overallEntries.map((entry) => pdfItem(entry, index++, data.fps, { overall: true, names })) });
  }
  if (prefs?.frames) {
    const { groups } = groupEntries(data, prefs.gap);
    groups.forEach((group, gi) => {
      const image = images.get(group.key) || null;
      sections.push({
        heading: `画面 ${gi + 1} · ${timecode(group.time)} · ${group.entries.length} 条`, image,
        imageCaption: image && group.annotations.length ? '含画笔笔迹' : '',
        items: group.entries.map((entry) => pdfItem(entry, index++, data.fps, { inGroup: true, names })),
      });
    });
  } else {
    let flat = null;
    for (const entry of entries) {
      if (overallEntries.includes(entry)) continue;
      const image = entry.kind === 'annotation' ? images.get(annotationKey(entry.data)) : null;
      if (image || !flat) { flat = { items: [] }; sections.push(flat); }
      const item = pdfItem(entry, index++, data.fps, { names });
      // 带截帧的画笔单独成段：起始帧在上、意见在下，后面的弹幕另起一段
      if (image) { flat.items.push(item); flat.image = image; flat = null; }
      else flat.items.push(item);
    }
  }
  return {
    title: `审片报告 · ${data.video.title}`, footer: `审片报告 · ${data.video.title}`,
    meta: [`生成时间：${new Date().toLocaleString('zh-CN')}`], summary: `意见：共 ${entries.length} 条`,
    sections, empty: '（这一版还没有任何意见）',
  };
}
function dateStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
const safeTitleOf = (data) => data.video.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
const pdfFileName = (data, date = new Date()) => `审片报告-${safeTitleOf(data)}-${dateStamp(date)}.pdf`;
function triggerDownload(url, name) {
  const link = h('a', { href: url, download: name });
  document.body.appendChild(link); link.click(); link.remove();
}
/**
 * 页内 PDF 预览层（不弹打印对话框）：blob: 地址塞进 iframe，配「下载PDF」「关闭」；
 * Esc / 关闭 / 点背景都会收起并释放 blob 地址。
 */
function createPdfPreview() {
  let overlay = null, url = '', onKey = null;
  function close() {
    if (!overlay) return;
    window.removeEventListener('keydown', onKey, true);
    overlay.remove(); overlay = null;
    if (url) URL.revokeObjectURL(url);
    url = '';
  }
  function build(title) {
    close();
    const download = h('button', { type: 'button', class: 'btn tiny primary', text: '下载PDF', disabled: true });
    const shut = h('button', { type: 'button', class: 'btn tiny', text: '关闭', onClick: close });
    const loading = h('div', { class: 'pdf-preview-loading', text: '正在生成 PDF…' });
    const body = h('div', { class: 'pdf-preview-body' }, loading);
    const root = h('div', {
      class: 'pdf-preview', onClick: (event) => { if (event.target === event.currentTarget) close(); },
    }, h('div', { class: 'pdf-preview-box' },
      h('div', { class: 'pdf-preview-head' },
        h('span', { class: 'pdf-preview-title', text: title }), h('span', { class: 'spacer' }), download, shut),
      body));
    overlay = root;
    document.body.append(overlay);
    // 捕获阶段先拦下 Esc：只关预览，不让全局快捷键把审片报告也关掉
    onKey = (event) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.stopPropagation(); event.preventDefault(); close();
    };
    window.addEventListener('keydown', onKey, true);
    shut.focus();
    return { overlay: root, body, loading, download, shut };
  }
  return {
    /** 先显示「生成中」，generate() 返回 { bytes, fileName } 后换成预览 */
    async open(title, generate) {
      const parts = build(title);
      const mine = parts.overlay;
      try {
        const { bytes, fileName } = await generate((text) => { parts.loading.textContent = text; });
        if (overlay !== mine) return true; // 生成期间已经关掉了
        url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
        parts.body.replaceChildren(h('iframe', { class: 'pdf-preview-frame', title, src: url }));
        parts.download.disabled = false;
        parts.download.addEventListener('click', () => triggerDownload(url, fileName));
        parts.shut.focus();
        return true;
      } catch (err) {
        console.error('生成 PDF 失败', err);
        if (overlay === mine) close();
        return false;
      }
    },
    close,
  };
}
async function downloadZip(data, images, order, prefs) {
  const now = new Date(), paths = new Map(), files = [];
  for (const key of order) {
    const url = images.get(key);
    if (!url || paths.has(key)) continue;
    let image;
    try { image = dataUrlToBytes(url); } catch { continue; }
    const name = `images/frame-${String(files.length + 1).padStart(3, '0')}.${image.ext}`;
    paths.set(key, name);
    files.push({ name, data: image.bytes });
  }
  const safeTitle = safeTitleOf(data);
  const head = [{ name: 'report.md', data: buildMarkdown(data, paths, prefs) }];
  let pdfOk = true;
  try {
    head.push({ name: pdfFileName(data, now), data: await renderReportPdf(buildPdfModel(data, images, prefs)) });
  } catch (err) {
    console.error('生成 PDF 失败', err);
    pdfOk = false;
  }
  files.unshift(...head);
  const url = URL.createObjectURL(createZip(files, { date: now }));
  triggerDownload(url, `审片报告-${safeTitle}-${dateStamp(now)}.zip`);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return { pdfOk };
}
export function createReportView({ getData, onToggleDone, onJump, notify, resolveVideoUrl }) {
  const byId = (id) => document.getElementById(id);
  const modal = byId('report-modal'), titleEl = byId('report-title'), subEl = byId('report-sub');
  const countEl = byId('report-count'), listEl = byId('report-list'), filtersEl = byId('report-filters');
  const namesInput = byId('report-names'), framesInput = byId('report-frames'), gapSelect = byId('report-gap');
  let filter = 'all', prefs = loadPrefs();
  const grabber = createFrameGrabber();
  /** `${videoId}:${截帧 key}` -> Promise<dataURL | null>；grabber 本身排队，同一帧只截一次 */
  const shots = new Map();
  /** 本地缓存 Blob URL 按视频引用计数，一批截帧结束（最后一张用完）后统一释放 */
  const videoHandles = new Map();
  const acquireVideoUrl = (video) => {
    if (!resolveVideoUrl) return Promise.resolve(null);
    let entry = videoHandles.get(video.id);
    if (!entry) {
      entry = { refs: 0, promise: Promise.resolve().then(() => resolveVideoUrl(video)).catch(() => null) }; videoHandles.set(video.id, entry);
    }
    entry.refs += 1;
    return entry.promise;
  };
  const releaseVideoUrl = (video) => {
    const entry = videoHandles.get(video.id);
    if (!entry || --entry.refs > 0) return;
    videoHandles.delete(video.id);
    entry.promise.then((handle) => handle?.revoke?.()).catch(() => {});
  };
  const syncGap = () => { gapSelect.disabled = !prefs.frames; };
  namesInput.checked = prefs.names;
  namesInput.addEventListener('change', () => { prefs = { ...prefs, names: namesInput.checked }; savePrefs(prefs); render(); });
  framesInput.checked = prefs.frames;
  gapSelect.value = String(prefs.gap); syncGap();
  framesInput.addEventListener('change', () => { prefs = { ...prefs, frames: framesInput.checked }; syncGap(); savePrefs(prefs); render(); });
  gapSelect.addEventListener('change', () => {
    const gap = Number(gapSelect.value); prefs = { ...prefs, gap: GAPS.includes(gap) ? gap : DEFAULT_PREFS.gap }; savePrefs(prefs); render();
  });
  /** 截 time 处的画面，叠上给定标注的笔迹；命中本地缓存时用 Blob URL 免二次拉流 */
  function shotAt(video, key, time, annotations = []) {
    const cacheKey = `${video.id}:${key}`;
    if (!shots.has(cacheKey)) {
      const job = (async () => {
        let src = `/api/videos/${encodeURIComponent(video.id)}/file`;
        const pooled = Boolean(resolveVideoUrl);
        try {
          if (pooled) { const handle = await acquireVideoUrl(video); if (handle?.url) src = handle.url; }
          const canvas = await grabber.grab(src, time + 0.001, { maxWidth: SHOT_MAX_WIDTH });
          const ctx = canvas.getContext('2d');
          for (const annotation of annotations) drawStrokes(ctx, annotation.strokes || [], canvas.width, canvas.height);
          return canvas.toDataURL('image/jpeg', 0.88);
        } finally { if (pooled) releaseVideoUrl(video); }
      })().catch(() => { shots.delete(cacheKey); return null; }); // 失败的下次打开报告再试
      shots.set(cacheKey, job);
    }
    return shots.get(cacheKey);
  }
  /** 起始帧 = 入点那一帧的画面，再把这条标注的笔迹叠上去 */
  const shotFor = (video, annotation) => shotAt(video, annotationKey(annotation), annotation.start, [annotation]);
  const shotForGroup = (video, group) => shotAt(video, group.key, group.time, group.annotations);
  /** 当前模式下要截的所有图：{ key, job }[] */
  function shotJobs(data) {
    if (prefs.frames) {
      return groupEntries(data, prefs.gap).groups.map((group) => ({ key: group.key, job: () => shotForGroup(data.video, group) }));
    }
    return data.annotations.map((annotation) => ({ key: annotationKey(annotation), job: () => shotFor(data.video, annotation) }));
  }
  /** 等当前模式下所有截帧完成，返回 key -> dataURL 和应截张数 */
  async function collectShots(data) {
    const result = new Map();
    const jobs = shotJobs(data);
    await Promise.all(jobs.map(async ({ key, job }) => {
      const url = await job();
      if (url) result.set(key, url);
    }));
    return { images: result, total: jobs.length, order: jobs.map((j) => j.key) };
  }
  const shotMsg = () => (prefs.frames ? '正在截取各条意见的画面…' : '正在截取画笔标注的起始帧…');
  filtersEl.addEventListener('click', (event) => {
    const button = event.target.closest('[data-filter]');
    if (!button) return;
    filter = button.dataset.filter;
    for (const node of filtersEl.children) node.classList.toggle('active', node === button);
    render();
  });
  byId('report-download').addEventListener('click', async () => {
    const data = getData();
    if (!data.video) return;
    if (shotJobs(data).length) notify(shotMsg());
    const { images, total, order } = await collectShots(data);
    notify('正在排版 PDF…');
    const { pdfOk } = await downloadZip(data, images, order, prefs);
    const missing = total - images.size;
    if (!pdfOk) notify('PDF 生成失败，压缩包里只有 report.md 和图片', true);
    else if (missing > 0) notify(`有 ${missing} 张画面没截到，报告里那部分只有文字`, true);
    else notify('报告已打包下载（PDF + report.md + images/）');
  });
  // 报告PDF：不走打印对话框，生成和 zip 里同一份 PDF，在页内预览
  const pdfButton = byId('report-print'), preview = createPdfPreview();
  pdfButton.addEventListener('click', async () => {
    const data = getData();
    if (!data.video || pdfButton.disabled) return;
    pdfButton.disabled = true;
    const label = pdfButton.textContent;
    pdfButton.textContent = '生成中…';
    try {
      const ok = await preview.open(`审片报告 · ${data.video.title}`, async (status) => {
        let images = new Map();
        if (shotJobs(data).length) { status(shotMsg()); images = (await collectShots(data)).images; }
        status('正在排版 PDF…');
        const bytes = await renderReportPdf(buildPdfModel(data, images, prefs));
        return { bytes, fileName: pdfFileName(data) };
      });
      if (!ok) notify('PDF 生成失败，请重试', true);
    } finally {
      pdfButton.disabled = false; pdfButton.textContent = label;
    }
  });
  function buildReplies(replies) {
    return h('div', { class: 'r-replies' }, ...replies.map((reply) => h('div', {
      class: 'r-reply', style: prefs.names ? { '--r-color': authorColor(reply.author) } : null,
    },
      h('span', { class: 'r-reply-author', text: prefs.names ? `↳ ${reply.author || '匿名'}` : '↳' }),
      h('span', { class: 'r-reply-text', text: reply.text }),
    )));
  }
  function buildItem(entry, index, { withShot = true, overall = false, inGroup = false } = {}) {
    const { data } = entry;
    const timeButton = h('button', {
      type: 'button', class: 'r-time mono', text: timecode(entry.time), title: '跳到这一帧',
      onClick: () => onJump(entry.time),
    });
    const head = h('div', { class: 'r-head' },
      !overall && !inGroup ? timeButton : null,
      prefs.names ? h('span', { class: 'r-author', text: data.author || '匿名' }) : null);
    const input = h('input', {
      type: 'checkbox', checked: Boolean(data.done),
      onChange: () => onToggleDone(entry.kind, data.id, input.checked),
    });
    const main = h('div', { class: 'r-main' },
      head.childNodes.length ? head : null,
      h('p', { class: 'r-text', text: String(describe(entry, currentFps())).replace(/\r\n?/g, '\n').trim() }),
      entry.kind === 'annotation' && withShot ? buildShotFigure({
        job: (video) => shotFor(video, data), time: data.start, annotations: [data],
        loadingText: '起始帧截取中…', failText: '起始帧没截到，只显示笔迹', alt: '起始帧',
      }) : null,
      Array.isArray(data.replies) && data.replies.length ? buildReplies(data.replies) : null);
    return h('div', {
      class: 'report-item' + (data.done ? ' done' : ''),
      style: prefs.names ? { '--r-color': authorColor(data.author) } : null,
    },
      h('span', { class: 'r-index mono', text: String(index + 1).padStart(2, '0') }),
      main,
      h('label', { class: 'r-check' }, input, h('span', { text: '已改' })));
  }
  /** 通用截帧浮层：先占位，截到了换成图片；截不到有笔迹就退回只画笔迹的小图 */
  function buildShotFigure({ job, time, annotations, loadingText, failText, successCaption, alt = '画面' }) {
    const caption = h('figcaption', { class: 'mono', text: loadingText });
    const figure = h('figure', { class: 'r-shot loading' }, caption);
    const video = getData().video;
    if (!video) return figure;
    job(video).then((url) => {
      figure.classList.remove('loading');
      if (url) {
        const img = h('img', { alt, src: url, title: '点击跳到这一帧', onClick: () => onJump(time) });
        if (successCaption) caption.textContent = successCaption; else caption.remove(); // 时间码在表头上
        figure.prepend(img);
        return;
      }
      figure.classList.add('failed');
      caption.textContent = failText;
      if (!annotations.length) return;
      const tw = 160, th = 90, dpr = Math.min(window.devicePixelRatio || 1, 2);
      const thumb = h('canvas', {
        width: tw * dpr, height: th * dpr, style: { width: `${tw}px`, height: `${th}px` },
      });
      const ctx = thumb.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      for (const annotation of annotations) drawStrokes(ctx, annotation.strokes || [], tw, th);
      figure.prepend(thumb);
    });
    return figure;
  }
  const groupHead = (text) => h('div', { class: 'r-group-head', text });
  /** 截帧模式：整体问题在最前，之后每组「一张画面 + 组内各条意见」 */
  function renderGrouped(data, visible) {
    const { overall, groups } = groupEntries(data, prefs.gap);
    const nodes = [];
    let index = 0;
    const shownOverall = [];
    for (const entry of overall) {
      if (visible(entry)) shownOverall.push(buildItem(entry, index, { overall: true }));
      index += 1;
    }
    if (shownOverall.length) {
      nodes.push(h('section', { class: 'report-group overall' }, groupHead('整体问题'), ...shownOverall));
    }
    groups.forEach((group, gi) => {
      const items = [];
      for (const entry of group.entries) {
        if (visible(entry)) items.push(buildItem(entry, index, { withShot: false, inGroup: true }));
        index += 1;
      }
      if (!items.length) return;
      const hasStrokes = group.annotations.length > 0;
      nodes.push(h('section', { class: 'report-group' },
        groupHead(`画面 ${gi + 1} · ${timecode(group.time)} · ${group.entries.length} 条`),
        buildShotFigure({
          job: (video) => shotForGroup(video, group), time: group.time, annotations: group.annotations,
          loadingText: `画面截取中…${hasStrokes ? ' · 含画笔笔迹' : ''}`,
          failText: hasStrokes ? '画面没截到，只显示笔迹' : '画面没截到',
          successCaption: hasStrokes ? '含画笔笔迹' : '',
        }),
        ...items));
    });
    return nodes;
  }
  function currentFps() { return getData().fps || 25; }
  function render() {
    const data = getData();
    if (!data.video) return;
    const entries = collect(data);
    const done = entries.filter((e) => e.data.done).length;
    const pending = entries.length - done;
    titleEl.textContent = `审片报告 · ${data.video.title}`;
    subEl.textContent = `生成于 ${new Date().toLocaleString('zh-CN', { hour12: false })}`;
    countEl.textContent = entries.length ? `${done} / ${entries.length} 已改 · 待改 ${pending}` : '还没有意见';
    const visible = (entry) => filter !== 'todo' || !entry.data.done;
    const shown = entries.filter(visible);
    if (!shown.length) {
      listEl.replaceChildren(h('div', {
        class: 'list-empty',
        text: entries.length ? '全部改完了，可以交片了。' : '这一版还没人提意见，先暂停在某一帧发条弹幕吧。',
      }));
      return;
    }
    if (prefs.frames) { listEl.replaceChildren(...renderGrouped(data, visible)); return; }
    // 不截帧：整体问题照样单列在最前，其余按时间顺序
    const overallAll = entries.filter((e) => e.kind === 'comment' && isOverall(e.data));
    const restAll = entries.filter((e) => !overallAll.includes(e));
    const overallShown = shown.filter((e) => e.kind === 'comment' && isOverall(e.data));
    const restShown = shown.filter((e) => !overallShown.includes(e));
    const nodes = [];
    if (overallShown.length) {
      nodes.push(h('section', { class: 'report-group overall' }, groupHead('整体问题'),
        ...overallShown.map((e) => buildItem(e, overallAll.indexOf(e), { overall: true }))));
    }
    for (const entry of restShown) nodes.push(buildItem(entry, overallAll.length + restAll.indexOf(entry)));
    listEl.replaceChildren(...nodes);
  }
  return {
    open() { render(); modal.hidden = false; listEl.scrollTop = 0; },
    close() { modal.hidden = true; },
    refresh() { if (!modal.hidden) render(); },
  };
}
