/**
 * 片库控制器：首页项目/个人标签、已定稿文件夹、项目与个人卡片、版本行、
 * 封面懒加载与截取、项目 CRUD 弹窗、后台上传与确认流水线。
 * 列表渲染先做单遍 O(V) 分组索引；版本行「移动到…」选项首次 focus/pointerdown 时才填充。
 */
import { h, svgEl, focusEnd } from './dom.js';
import { clockTime, fileSize, relativeTime } from './format.js';
import { inspectSummaryDraft, MIN_SUMMARY_ITEM_CHARS } from './summary.js';
import { uploadVideo, probeDuration } from './api.js';
const COVER_MAX_EDGE = 640, INTRO_KEY = 'danmu:intro', PASSWORD_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
/** 统一 SVG 路径表：加号 / 铅笔 / 垃圾桶 / 锁体锁梁 */
const ICONS = { add: ['M32 14V50M14 32H50'], edit: ['M12 20h8', 'M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z'],
  delete: ['M3 6h18', 'M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2', 'M5 6l1 14a1 1 0 001 1h10a1 1 0 001-1l1-14', 'M10 11v6M14 11v6'],
  lockBody: { tag: 'rect', x: 4, y: 10, width: 16, height: 10, rx: 2.5 }, lock: 'M8 10V7a4 4 0 018 0v3', unlock: 'M12 10V7a4 4 0 017.4-2.1', };
const iconSvg = (paths) => svgEl('0 0 24 24', paths, {
  fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', });
const padlock = (shackle, size = 12, strokeWidth = 2) => svgEl('0 0 24 24', [ICONS.lockBody, shackle], {
  width: String(size), height: String(size), fill: 'none', stroke: 'currentColor',
  'stroke-width': String(strokeWidth), 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', });
const lockGlyph = (size = 12, sw = 2) => padlock(ICONS.lock, size, sw); const unlockGlyph = (size = 12, sw = 2) => padlock(ICONS.unlock, size, sw);
function lockIcon(locked, size, strokeWidth = 2) { const glyph = locked ? lockGlyph(size, strokeWidth) : unlockGlyph(size, strokeWidth);
  glyph.classList.add(locked ? 'lock-gold' : 'lock-accent'); return glyph; }
const lockBadge = (locked) => h('span', 'project-lock-badge', lockIcon(locked, 11), locked ? '已加锁' : '已解锁');
const projectIconButton = (label, tone, icon) => h('button', {
  type: 'button', class: `project-icon project-icon-${tone}`, title: label, attrs: { 'aria-label': label }, onClick: (event) => event.stopPropagation(),
}, typeof icon === 'function' ? icon() : iconSvg(icon)); const emptyHint = (text) => h('div', 'list-empty', text);
const cleanUploaderName = (value) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 16); function randomPassword(length = 4) { const out = [];
  if (globalThis.crypto?.getRandomValues) { const bytes = new Uint8Array(length); crypto.getRandomValues(bytes);
    for (const byte of bytes) out.push(PASSWORD_ALPHABET[byte % PASSWORD_ALPHABET.length]);
  } else for (let i = 0; i < length; i += 1) out.push(PASSWORD_ALPHABET[Math.floor(Math.random() * PASSWORD_ALPHABET.length)]); return out.join(''); }
function fillRandomPassword(input) { if (!input) return;
  input.value = randomPassword(4); input.type = 'text'; input.focus(); input.setSelectionRange(0, input.value.length); }
function localVersionOf(videos) { const map = new Map();
  [...videos].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).forEach((video, i) => map.set(video.id, i + 1)); return map; }
function normalSummaryArray(value) { if (Array.isArray(value)) return value.filter((item) => typeof item === 'string');
  return typeof value === 'string' ? value.split('\n').map((line) => line.trim()).filter(Boolean) : []; }
const summaryFields = (project) => ({ pitfalls: normalSummaryArray(project?.summaryPitfalls), tips: normalSummaryArray(project?.summaryTips) });
export function createLibraryController(ctx) { const { state, dom, api, dialogs, summary, videoCache, waveform, timelinePreview, coverGrabber } = ctx;
  const notify = (message, isError = false) => ctx.notify?.(message, isError); const go = (route, options) => ctx.go?.(route, options);
  const refreshVideos = () => ctx.refreshVideos?.(); const videosInFn = (projectId) => (typeof ctx.videosIn === 'function' ? ctx.videosIn(projectId)
    : (state.videos || []).filter((video) => (video.projectId || null) === (projectId || null)));
  const versionOfFn = (list) => (typeof ctx.versionOf === 'function' ? ctx.versionOf(list) : localVersionOf(list));
  const projectByIdFn = (id) => (typeof ctx.projectById === 'function' ? ctx.projectById(id)
    : (state.projects || []).find((project) => project.id === id) || null);
  const currentRouteFn = () => (typeof ctx.currentRoute === 'function' ? ctx.currentRoute()
    : (typeof location !== 'undefined' ? (location.pathname.replace(/\/+$/, '') || '/') : '/'));
  const requireName = (...args) => (typeof ctx.requireName === 'function' ? ctx.requireName(...args) : Boolean(state.author));
  const syncTopbarNav = () => {
    if (typeof ctx.syncTopbarNav === 'function') { ctx.syncTopbarNav(); return; }
    if (!dom.projectSearchField) return;
    const route = currentRouteFn(), onHome = !/^\/(p|v)\/[\w-]+/.test(route);
    dom.projectSearchField.hidden = !onHome || state.homeTab !== 'project' || state.finalFolderOpen;
    if (dom.projectSearchField.hidden) setProjectSearchExpanded(false);
  };
  const compactSearchQuery = (typeof window !== 'undefined' && typeof window.matchMedia === 'function')
    ? window.matchMedia('(max-width: 620px)') : { matches: false, addEventListener() {}, removeEventListener() {} };
  /* ── 项目 CRUD / 加锁弹窗 ── */
  async function createProjectPrompt() {
    const created = await dialogs.openProjectForm({ mode: 'create', defaultAuthor: state.author, onSubmit: async (payload) => {
      const lock = payload.password ? { password: payload.password, hint: payload.hint, setBy: state.author } : null;
      return (await api.createProject(payload.name, lock)).project; } }); if (!created) return; await refreshVideos();
    if (created.id) go(`/p/${created.id}`); if (created.hasPassword) notify('项目已加锁，忘了密码就去服务器的 project-locks.json 看'); }
  async function editProjectBy(project) { if (!project) return;
    const saved = await dialogs.openProjectForm({ mode: 'edit', project, defaultAuthor: state.author, onSubmit: async (payload) => {
      if (payload.name && payload.name !== project.name) await api.renameProject(project.id, payload.name);
      if (payload.remove || payload.password) await api.setProjectPassword(project.id, {
        currentPassword: payload.currentPassword, password: payload.password, hint: payload.password ? payload.hint : '', setBy: state.author, });
      return true; } }); if (saved) await refreshVideos(); }
  async function changeProjectPassword(project) { if (!project) return;
    const saved = await dialogs.openProjectForm({ mode: 'password', project, defaultAuthor: state.author, onSubmit: async (payload) => {
      await api.setProjectPassword(project.id, {
        currentPassword: payload.currentPassword, password: payload.password, hint: payload.password ? payload.hint : '', setBy: state.author, });
      return true; } }); if (!saved) return; await refreshVideos(); notify(project.hasPassword ? '密码已更新' : '已加锁'); }
  async function deleteProjectBy(project, { goHome = false } = {}) { if (!project) return;
    const message = `删除项目「${project.name}」？\n里面的视频会移回「未分类」，不会被删除。`; if (!project.hasPassword) {
      if (!(await dialogs.askConfirm({ title: message, danger: true, okText: '删除' }))) return;
      try { await api.deleteProject(project.id); } catch (err) { notify(err.message, true); return; }
    } else {
      // 删除会把片子退回未分类（等于解锁），所以就算刚进来也要再输一次密码
      const ok = await dialogs.askSecret({ title: message, danger: true, okText: '删除', label: '项目密码', onSubmit: async (password) => {
        try { await api.deleteProject(project.id, password); return true; } catch (err) {
          if (err.remaining === undefined) { notify(err.message, true); return false; }
          throw err; }
      } }); if (!ok) return; }
    await refreshVideos(); if (goHome) go('/'); notify('项目已删除，片子回到未分类'); }
  async function ensureUnlocked(projectOrPayload) { const source = projectOrPayload || {}, id = source.id || source.projectId; if (!id) return true;
    const known = projectByIdFn(id); if (known && (!known.hasPassword || known.locked === false)) return true;
    const name = source.name || source.projectName || known?.name || ''; const hint = source.hint !== undefined ? source.hint : (known?.hint || '');
    const ok = await dialogs.askSecret({ title: name ? `🔒 ${name}` : '🔒 这个项目需要密码', label: '项目密码', hint, okText: '确定',
      onSubmit: async (password) => { await api.unlockProject(id, password); return true; }, }); if (!ok) return false; await refreshVideos();
    return true; }
  /* ── 封面：已知缓存 / 懒加载 / 截帧上传 ── */
  const knownCovers = new Map(), coverJobs = new Map(), loadedCoverUrls = new Set(); let coverObserver = null, coverSeedFor = '', coverSeedFailed = '';
  const coverUrl = (videoId) => `/api/videos/${videoId}/cover`; function revokeBlobUrl(url) {
    if (typeof url !== 'string' || !url.startsWith('blob:')) return; try { URL.revokeObjectURL(url); } catch {}
  }
  function rememberCover(videoId, url) { if (!videoId) return; const prev = knownCovers.get(videoId);
    if (prev && prev !== url) { revokeBlobUrl(prev); loadedCoverUrls.delete(prev); }
    if (!url) { knownCovers.delete(videoId); return; }
    knownCovers.set(videoId, url); const video = (state.videos || []).find((item) => item.id === videoId); if (video) video.hasCover = true;
    if (state.video?.id === videoId) state.video.hasCover = true;
    for (const project of state.projects || []) if (project.coverVideoId === videoId) project.hasCover = true;
    if (state.uncategorized?.coverVideoId === videoId) state.uncategorized.hasCover = true; }
  function forgetCover(videoId) { if (!videoId) return; const prev = knownCovers.get(videoId);
    if (prev) { revokeBlobUrl(prev); loadedCoverUrls.delete(prev); }
    knownCovers.delete(videoId); coverJobs.delete(videoId); if (coverSeedFor === videoId) coverSeedFor = '';
    if (coverSeedFailed === videoId) coverSeedFailed = ''; }
  const canvasToJpeg = (canvas, quality) => new Promise((resolve, reject) => {
    canvas.toBlob((blob) => { if (!blob) reject(new Error('生成封面失败')); else resolve(blob); }, 'image/jpeg', quality); });
  async function coverBlob(canvas) { let blob = await canvasToJpeg(canvas, 0.72); if (blob.size > 480 * 1024) blob = await canvasToJpeg(canvas, 0.5);
    return blob; }
  /** createCover 与 maybeSavePlayingCover 共用的 canvas → PUT /cover → rememberCover */
  async function uploadCoverCanvas(videoId, canvas) { const blob = await coverBlob(canvas);
    const put = await fetch(coverUrl(videoId), { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: blob });
    if (!put.ok) throw new Error('封面保存失败'); const url = URL.createObjectURL(blob); rememberCover(videoId, url); return url; }
  async function createCover(videoId) {
    const frame = await coverGrabber.grab(`/api/videos/${videoId}/file`, 0.4, { maxWidth: COVER_MAX_EDGE, release: true });
    return uploadCoverCanvas(videoId, frame); }
  function ensureCover(videoId) { const known = knownCovers.get(videoId); if (known) return Promise.resolve(known);
    const pending = coverJobs.get(videoId); if (pending) return pending;
    const job = createCover(videoId).catch((err) => { coverJobs.delete(videoId); throw err; }); coverJobs.set(videoId, job); return job; }
  function ensureCoverObserver() { if (coverObserver || typeof IntersectionObserver !== 'function') return coverObserver;
    coverObserver = new IntersectionObserver((entries) => { for (const entry of entries) { if (!entry.isIntersecting) continue;
        coverObserver.unobserve(entry.target);
        if (entry.target.dataset.cover && entry.target.isConnected) loadMissingCover(entry.target, entry.target.dataset.cover); }
    }, { rootMargin: '240px' }); return coverObserver; }
  function releaseCovers(root) { if (coverObserver && root) root.querySelectorAll('img[data-cover]').forEach((node) => coverObserver.unobserve(node)); }
  function applyCachedCoverAttrs(img, url) { if (loadedCoverUrls.has(url)) { img.loading = 'eager'; img.decoding = 'sync'; return; }
    img.loading = 'lazy'; img.decoding = 'async'; img.addEventListener('load', () => loadedCoverUrls.add(url), { once: true }); }
  function assignCover(img, videoId, url) { applyCachedCoverAttrs(img, url); img.addEventListener('error', () => {
      if (img.dataset.cover !== videoId || img.dataset.coverRetry === '1') return; img.dataset.coverRetry = '1';
      const prev = knownCovers.get(videoId); if (prev) { revokeBlobUrl(prev); knownCovers.delete(videoId); loadedCoverUrls.delete(prev); }
      loadedCoverUrls.delete(url); coverJobs.delete(videoId); img.removeAttribute('src'); watchMissingCover(img, videoId); }, { once: true });
    img.src = url; }
  function loadMissingCover(img, videoId) { if (!img.isConnected || img.dataset.cover !== videoId || img.dataset.coverBusy === '1') return;
    img.dataset.coverBusy = '1'; ensureCover(videoId).then((url) => {
      if (img.isConnected && img.dataset.cover === videoId) assignCover(img, videoId, url);
    }).catch(() => {}).finally(() => { if (img.dataset.cover === videoId) delete img.dataset.coverBusy; }); }
  function watchMissingCover(img, videoId) { const arm = () => { if (!img.isConnected || img.dataset.cover !== videoId) return;
      const observer = ensureCoverObserver(); if (!observer) loadMissingCover(img, videoId); else observer.observe(img); }; if (img.isConnected) arm();
    else { const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
      queueMicrotask(() => (img.isConnected ? arm() : raf(arm))); }
  }
  /** 同时兼容 mountCover(img, video) 与旧式 mountCover(img, videoId, hasCover) */
  function mountCover(img, video, ready) { const videoId = typeof video === 'string' ? video : video?.id; if (!img || !videoId) return;
    const hasCover = ready !== undefined ? ready : (typeof video === 'object' ? Boolean(video?.hasCover) : false);
    img.alt = ''; img.draggable = false; img.dataset.cover = videoId; const known = knownCovers.get(videoId);
    if (known) assignCover(img, videoId, known); else if (hasCover) assignCover(img, videoId, coverUrl(videoId)); else watchMissingCover(img, videoId); }
  function maybeSavePlayingCover(video = state.video, videoEl = dom.video) { const meta = video || state.video, el = videoEl || dom.video;
    if (!meta || !el || meta.hasCover || coverSeedFor === meta.id || coverSeedFailed === meta.id) return;
    if (knownCovers.has(meta.id) || coverJobs.has(meta.id)) return; const t = el.currentTime || 0, total = el.duration;
    const nearEnd = Number.isFinite(total) && total > 0 && t >= Math.max(0, total - 0.05);
    if ((t < 0.4 && !nearEnd) || el.readyState < 2 || !el.videoWidth || !el.videoHeight) return; coverSeedFor = meta.id;
    const scale = Math.min(1, COVER_MAX_EDGE / el.videoWidth), canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(el.videoWidth * scale)); canvas.height = Math.max(1, Math.round(el.videoHeight * scale));
    canvas.getContext('2d').drawImage(el, 0, 0, canvas.width, canvas.height); const job = uploadCoverCanvas(meta.id, canvas);
    coverJobs.set(meta.id, job); job.catch((err) => { coverJobs.delete(meta.id); coverSeedFailed = meta.id;
      if (coverSeedFor === meta.id) coverSeedFor = ''; return err; }).catch(() => {}); }
  /* ── 首页搜索 / 双标签 / 文件夹标题 ── */
  let projectSearchExpanded = false; function setProjectSearchExpanded(expanded) { projectSearchExpanded = expanded;
    if (!dom.projectSearchField) return; dom.projectSearchField.classList.toggle('is-expanded', expanded); if (dom.projectSearchToggle) {
      dom.projectSearchToggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      dom.projectSearchToggle.setAttribute('aria-label', expanded ? '收起搜索' : '搜索项目'); }
    if (!expanded) dom.projectSearch?.blur(); }
  function clearProjectSearch() { state.projectSearch = ''; dom.projectSearch.value = ''; applyProjectSearch();
    if (compactSearchQuery.matches) setProjectSearchExpanded(false); }
  function applyProjectSearch() { if (!dom.projectGrid) return; const query = (state.projectSearch || '').trim().toLowerCase();
    for (const card of dom.projectGrid.children) { const hit = Boolean(query) && (card.dataset.projectName || '').toLowerCase().includes(query);
      card.classList.toggle('search-hit', hit); card.classList.toggle('search-dim', Boolean(query) && !hit); }
    if (dom.projectSearchClear) dom.projectSearchClear.hidden = !dom.projectSearch.value;
    dom.projectSearchField?.classList.toggle('is-filtering', Boolean(query)); }
  function initProjectSearch() { if (!dom.projectSearch) return; dom.projectSearch.value = state.projectSearch;
    dom.projectSearch.addEventListener('input', () => { state.projectSearch = dom.projectSearch.value; applyProjectSearch(); });
    dom.projectSearch.addEventListener('keydown', (event) => { if (event.key === 'Escape') { if (!state.projectSearch) return;
        event.preventDefault(); event.stopPropagation(); clearProjectSearch(); return; }
      if (event.key === 'Enter') event.preventDefault(); }); dom.projectSearchClear?.addEventListener('click', () => {
      clearProjectSearch(); if (!compactSearchQuery.matches) dom.projectSearch.focus(); }); dom.projectSearchToggle?.addEventListener('click', () => {
      if (!compactSearchQuery.matches) { dom.projectSearch.focus(); return; }
      const expanding = !projectSearchExpanded; setProjectSearchExpanded(expanding);
      if (expanding) requestAnimationFrame(() => dom.projectSearch.focus()); });
    compactSearchQuery.addEventListener?.('change', () => setProjectSearchExpanded(false)); }
  function initHomeTabs() { for (const tab of document.querySelectorAll('[data-home-tab]')) tab.addEventListener('click', () => {
      const next = tab.dataset.homeTab, onHome = state.libraryPage !== 'project' && currentRouteFn() === '/';
      if (onHome && state.homeTab === next && !state.personalUploader && !state.finalFolderOpen) return;
      state.homeTab = next; state.personalUploader = null; state.finalFolderOpen = false;
      if (next !== 'project') { state.projectSearch = ''; if (dom.projectSearch) dom.projectSearch.value = ''; }
      if (dom.empty && dom.empty.scrollTop) dom.empty.scrollTop = 0; if (window.scrollY) window.scrollTo(0, 0);
      if (!onHome) go('/'); else { syncTopbarNav(); renderLibraryView(); }
    }); dom.homeBack?.addEventListener('click', () => {
      state.personalUploader = null; state.finalFolderOpen = false; syncTopbarNav(); renderLibraryView(); });
    dom.personalFolderRename?.addEventListener('click', () => { renamePersonalUploader(state.personalUploader); }); }
  /** 统一拼图卡片：个人文件夹与「已定稿」文件夹共用 */
  function collageCard({ name, className, ariaLabel, dataset, tiles, onClick }) {
    const props = { type: 'button', class: className, attrs: { 'aria-label': ariaLabel || name }, onClick }; if (dataset) props.dataset = dataset;
    const card = h('button', props); card.append(h('div', `personal-cover layout-${tiles.length}`, tiles),
      h('div', 'project-body', h('div', 'project-copy', h('div', 'project-name', name)))); return card; }
  /** 统一拼图一格：有封面放图，缺失或加载失败用首字渐变兜底 */
  function collageTile(name, { videoId, hasCover } = {}) { const tile = h('div', 'personal-tile');
    if (videoId && (hasCover || knownCovers.has(videoId))) {
      const url = knownCovers.get(videoId) || coverUrl(videoId), img = h('img', { alt: '', draggable: false }); applyCachedCoverAttrs(img, url);
      img.addEventListener('error', () => tile.replaceChildren(fallbackArt(name)), { once: true }); img.src = url; tile.append(img);
    } else tile.append(fallbackArt(name)); return tile; }
  function fallbackArt(name) { let hash = 0; for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
    const tones = ['linear-gradient(145deg, #123c40, #071214)', 'linear-gradient(145deg, #3a2f18, #0d0a05)', 'linear-gradient(145deg, #3a1f1f, #100707)'];
    return h('div', { class: 'personal-fallback', style: { background: tones[(hash % 360) % tones.length] } }, [...name][0] || '?'); }
  function buildIndex() { const byProject = new Map(), byUploader = new Map(); for (const video of state.videos || []) {
      const key = video.projectId || 'uncategorized'; let list = byProject.get(key); if (!list) byProject.set(key, list = []); list.push(video);
      const uploader = video.uploader; if (!uploader) continue; let entry = byUploader.get(uploader);
      if (!entry) byUploader.set(uploader, entry = { name: uploader, latest: 0, total: 0, byProject: new Map() }); const at = video.createdAt || 0;
      entry.total += 1; if (at > entry.latest) entry.latest = at; let slot = entry.byProject.get(key);
      if (!slot) entry.byProject.set(key, slot = { key, count: 0, latest: null }); slot.count += 1;
      if (!slot.latest || at > (slot.latest.createdAt || 0)) slot.latest = video; }
    return { byProject, byUploader, byProjectId: new Map((state.projects || []).map((project) => [project.id, project])) }; }
  function versionsFor(index, projectId) { const key = projectId || 'uncategorized'; if (!index.versions) index.versions = new Map();
    if (!index.versions.has(key)) index.versions.set(key, versionOfFn(index.byProject.get(key) || [])); return index.versions.get(key); }
  function renderPersonalHome(index) {
    if (state.personalUploader) renderPersonalFolder(state.personalUploader, index); else renderPersonalFolders(index); }
  function renderPersonalFolders(index) { releaseCovers(dom.projectGrid);
    const entries = [...index.byUploader.values()].sort((a, b) => (b.latest - a.latest) || a.name.localeCompare(b.name));
    const cards = entries.map((entry) => {
      const recent = [...entry.byProject.values()].sort((a, b) => (b.latest.createdAt || 0) - (a.latest.createdAt || 0)).slice(0, 4);
      return collageCard({ name: entry.name, className: 'project-card personal-card', ariaLabel: entry.name,
        tiles: recent.map((slot) => collageTile(entry.name, { videoId: slot.latest.id, hasCover: slot.latest.hasCover })),
        onClick: () => { state.personalUploader = entry.name; renderLibraryView(); }, }); }); if (!cards.length) cards.push(emptyHint('还没有人上传过'));
    dom.projectGrid.replaceChildren(...cards); }
  /** 某个人的文件夹：按项目分组，数量按该上传者名下的片数统计 */
  function renderPersonalFolder(name, index) { releaseCovers(dom.projectGrid); const entry = index.byUploader.get(name), projects = [];
    if (entry) for (const [key, slot] of entry.byProject) { const loose = state.uncategorized; const base = key === 'uncategorized'
        ? (loose?.videoCount ? { id: 'uncategorized', name: '未分类', videoCount: loose.videoCount, latestAt: loose.latestAt, coverVideoId: loose.coverVideoId, hasCover: loose.hasCover } : null)
        : (index.byProjectId.get(key) || null); if (base) projects.push({ ...base, videoCount: slot.count }); }
    projects.sort((a, b) => ((a.finalVideoId ? 1 : 0) - (b.finalVideoId ? 1 : 0)) || ((b.latestAt || 0) - (a.latestAt || 0)));
    const cards = projects.map((project) => projectCard(project, index)); if (!cards.length) cards.push(emptyHint('这个人还没有传过片'));
    dom.projectGrid.replaceChildren(...cards); }
  function renderPersonalFolderHead(name, finalOpen = false, index = null) { if (!dom.personalFolderHead) return;
    if (dom.personalFolderRename && !dom.personalFolderRename.querySelector('svg')) { const icon = iconSvg(ICONS.edit);
      icon.classList.add('personal-folder-rename-icon'); dom.personalFolderRename.prepend(icon); }
    dom.personalFolderHead.hidden = !name && !finalOpen; dom.personalFolderTitle?.classList.toggle('is-final', Boolean(finalOpen));
    if (!name || finalOpen) { if (dom.personalFolderTitle) dom.personalFolderTitle.textContent = finalOpen ? '已定稿' : '';
      if (dom.personalFolderRename) dom.personalFolderRename.hidden = true; return; }
    const count = index?.byUploader.get(name)?.total ?? (state.videos || []).filter((video) => video.uploader === name).length;
    if (dom.personalFolderTitle) dom.personalFolderTitle.textContent = name; if (dom.personalFolderRename) {
      dom.personalFolderRename.hidden = count === 0; dom.personalFolderRename.title = count ? '改名，或并进已有的个人文件夹' : '这个文件夹下还没有片子'; }
  }
  async function renamePersonalUploader(oldName) { if (!oldName) return;
    const index = buildIndex(), entry = index.byUploader.get(oldName), mine = entry?.total || 0; if (!mine) { notify('这个文件夹下还没有片子', true); return; }
    const typed = await dialogs.askText({ title: '修改上传者名字', value: oldName, maxLength: 40 }); if (typed == null) return;
    const next = cleanUploaderName(typed); if (!next) { notify('名字不能为空', true); return; }
    if (next === oldName) return; const merging = index.byUploader.has(next);
    if (merging && !await dialogs.askConfirm({ title: `「${oldName}」的 ${mine} 支片将并入「${next}」` })) return; try {
      await api.renameUploader(oldName, next); if (state.author === oldName) ctx.setAuthor?.(next); state.personalUploader = null;
      await refreshVideos(); notify(merging ? `已并入「${next}」` : `已改名为「${next}」`); } catch (err) { notify(err.message, true); }
  }
  /* ── 项目卡片 / 已定稿四宫格 / 版本行 ── */
  function projectCard(project, index) { const loose = project.id === 'uncategorized';
    const card = loose ? h('button', { type: 'button' }) : h('div', { tabIndex: 0, attrs: { role: 'button' } });
    card.className = 'project-card'; card.dataset.projectName = project.name; if (project.hasPassword) card.classList.add('is-locked');
    const frame = h('div', 'project-cover-frame'), cover = h('img', 'project-cover');
    if (!project.locked || project.hasCover) mountCover(cover, project.coverVideoId, Boolean(project.hasCover)); frame.append(cover);
    if (project.hasPassword) frame.append(lockBadge(Boolean(project.locked))); const title = h('div', 'project-name', project.name);
    if (project.hasPassword) { const glyph = lockIcon(Boolean(project.locked), 12); glyph.classList.add('project-name-lock'); title.append(glyph); }
    const meta = h('div', 'project-meta');
    meta.textContent = `${project.videoCount || 0} 支 · ${project.latestAt ? relativeTime(project.latestAt) : '还没有更新'}`; if (project.finalVideoId) {
      const tag = h('span', 'final-tag'), ver = versionsFor(index, project.id).get(project.finalVideoId);
      tag.textContent = `已定稿 ${ver ? `v${ver}` : ''}`.trim(); tag.title = '这一版是成片'; meta.prepend(tag, ' · '); }
    const body = h('div', 'project-body', h('div', 'project-copy', title, meta)); if (!loose) { const actions = h('div', 'project-actions');
      if (!project.locked) { const edit = projectIconButton('修改项目', 'edit', ICONS.edit);
        edit.addEventListener('click', () => editProjectBy(project)); actions.append(edit); }
      const del = projectIconButton('删除项目', 'delete', ICONS.delete); del.addEventListener('click', () => deleteProjectBy(project));
      actions.append(del); frame.append(actions); }
    card.append(frame, body); const open = () => { go(loose ? '/p/uncategorized' : `/p/${project.id}`); }; card.addEventListener('click', open);
    if (!loose) card.addEventListener('keydown', (event) => {
      if (event.target === card && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); open(); }
    }); return card; }
  const sortedFinals = (projects) => [...projects].sort((a, b) =>
    (b.finalAt || 0) - (a.finalAt || 0) || (b.latestAt || 0) - (a.latestAt || 0)); function finalFolderCard(projects, index) {
    const recent = sortedFinals(projects).slice(0, 4); return collageCard({
      name: '已定稿', className: 'project-card personal-card final-folder', ariaLabel: '已定稿', dataset: { projectName: '已定稿' },
      tiles: recent.map((project) => collageTile(project.name, { videoId: project.coverVideoId, hasCover: project.hasCover || knownCovers.has(project.coverVideoId) })),
      onClick: () => { state.finalFolderOpen = true; syncTopbarNav(); renderLibraryView(); }, }); }
  function addProjectCard() {
    return h('button', { type: 'button', class: 'project-card project-add', attrs: { 'aria-label': '新建项目' }, onClick: createProjectPrompt },
      svgEl('0 0 64 64', ICONS.add, {
        class: 'project-add-mark', fill: 'none', stroke: 'currentColor', 'stroke-width': 5, 'stroke-linecap': 'round', 'aria-hidden': 'true', focusable: 'false',
      })); }
  function renderProjectCards(index) { releaseCovers(dom.projectGrid); const active = [], finals = [];
    for (const project of state.projects || []) (project.finalVideoId ? finals : active).push(project);
    active.sort((a, b) => (b.latestAt || 0) - (a.latestAt || 0)); const cards = active.map((project) => projectCard(project, index));
    if (state.uncategorized?.videoCount) cards.push(projectCard({
      id: 'uncategorized', name: '未分类', videoCount: state.uncategorized.videoCount, latestAt: state.uncategorized.latestAt,
      coverVideoId: state.uncategorized.coverVideoId, hasCover: state.uncategorized.hasCover, }, index));
    if (finals.length) cards.push(finalFolderCard(finals, index)); cards.push(addProjectCard()); dom.projectGrid.replaceChildren(...cards);
    applyProjectSearch(); }
  function renderFinalFolder(index) { const projects = sortedFinals((state.projects || []).filter((project) => project.finalVideoId));
    if (!projects.length) { state.finalFolderOpen = false; syncTopbarNav(); renderLibraryView(); return; }
    releaseCovers(dom.projectGrid); dom.projectGrid.replaceChildren(...projects.map((project) => projectCard(project, index))); }
  function renderProjectActions(project) { if (!dom.libraryActions) return; if (!project) { dom.libraryActions.replaceChildren(); return; }
    const password = projectIconButton(project.hasPassword ? '修改密码' : '设置密码', 'lock', () => lockGlyph(16, 1.6));
    password.addEventListener('click', () => changeProjectPassword(project)); const edit = projectIconButton('修改项目', 'edit', ICONS.edit);
    edit.addEventListener('click', () => editProjectBy(project)); const del = projectIconButton('删除项目', 'delete', ICONS.delete);
    del.addEventListener('click', () => deleteProjectBy(project, { goHome: true })); dom.libraryActions.replaceChildren(password, edit, del); }
  function renderCrumb(index) { for (const tab of document.querySelectorAll('[data-home-tab]')) {
      const active = tab.dataset.homeTab === state.homeTab; tab.classList.toggle('active', active);
      if (active) tab.setAttribute('aria-current', 'page'); else tab.removeAttribute('aria-current'); }
    if (state.libraryPage !== 'project') { dom.libraryCrumb.hidden = true; dom.homeNav.hidden = false;
      dom.homeBack.hidden = !((state.homeTab === 'personal' && state.personalUploader) || (state.homeTab === 'project' && state.finalFolderOpen));
      return; }
    dom.libraryCrumb.hidden = false; dom.homeNav.hidden = true;
    const back = h('button', { type: 'button', title: '返回项目列表', onClick: () => go('/') }, '项目');
    const project = state.libraryProjectId ? (index.byProjectId.get(state.libraryProjectId) || projectByIdFn(state.libraryProjectId) || null) : null;
    dom.libraryCrumb.replaceChildren(back, h('span', 'crumb-sep', '›'), h('span', 'crumb-name', project ? project.name : '未分类'));
    if (project?.hasPassword) dom.libraryCrumb.append(h('span', 'lock-chip', lockGlyph(12), '已设密')); }
  function renderVersionList() { releaseCovers(dom.versionList); const projectId = state.libraryProjectId, list = videosInFn(projectId);
    if (!list.length) { dom.versionList.replaceChildren(emptyHint(projectId ? '这个项目还没有片子。' : '未分类里还没有片子。')); return; }
    const versions = versionOfFn(list), project = projectId ? projectByIdFn(projectId) : null, finalId = project?.finalVideoId || null;
    dom.versionList.replaceChildren(...[...list].sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
      .map((video) => versionRow(video, versions.get(video.id), finalId))); const input = dom.versionList.querySelector('.rename-input');
    if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
  }
  function resetSummaryEditorLocal() { state.summaryEditingProjectId = null; state.summaryDraftPitfalls = []; state.summaryDraftTips = [];
    state.summaryPendingFinalVideoId = null; state.summarySaving = false;
    if (dom.projectSummary) { delete dom.projectSummary.dataset.editProjectId; delete dom.projectSummary.dataset.pendingFinalId; }
  }
  /** 行内改名表单：Esc（避开组合态）取消、提交防重入、失败保留输入并提示 */
  function buildInlineRenameForm({ initial, maxLength = 80, onSave, onCancel }) { let busy = false; const input = h('input', {
      class: 'reply-input rename-input', type: 'text', maxLength, autocomplete: 'off',
      placeholder: '新的显示名称，回车保存', value: initial == null ? '' : String(initial), }); input.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return; event.stopPropagation(); if (!event.isComposing) onCancel?.(); });
    const save = h('button', { type: 'submit', class: 'btn primary reply-send' }, '保存');
    const cancel = h('button', { type: 'button', class: 'btn reply-cancel', onClick: (event) => { event.stopPropagation(); onCancel?.(); } }, '取消');
    return h('form', { class: 'reply-form rename-form', onClick: (event) => event.stopPropagation(), onSubmit: async (event) => {
        event.preventDefault(); if (busy) return; const next = input.value.trim(); if (!next) { notify('名称不能为空', true); input.focus(); return; }
        if (next === initial) { onCancel?.(); return; }
        busy = true; save.disabled = true; try { await onSave?.(next); busy = false; if (save.isConnected) save.disabled = false; }
        catch (err) { busy = false; save.disabled = false; notify(err?.message || String(err), true); input.focus(); }
      }, }, input, save, cancel); }
  function versionRow(video, version, finalId) { const isFinal = Boolean(finalId) && finalId === video.id, cover = h('img', 'version-cover');
    mountCover(cover, video.id, video.hasCover); const main = h('div', 'version-main'), title = h('div', 'version-title');
    if (state.libraryProjectId) title.append(h('span', 'ver-badge', `v${version}`)); if (isFinal) title.append(h('button', {
      type: 'button', class: 'final-badge', title: '点击取消定稿', onClick: async (event) => { event.stopPropagation();
        try { await api.setProjectFinal(state.libraryProjectId, null); await refreshVideos(); notify('已取消定稿'); }
        catch (err) { notify(err.message, true); }
      }, }, '★ 最终版')); const name = h('span', null, video.title); title.append(name); const meta = h('div', 'version-meta',
      h('span', 'version-meta-line', [video.duration ? clockTime(video.duration) : '时长未知', fileSize(video.size)].filter(Boolean).join(' · ')),
      h('span', 'version-meta-line', [video.uploader ? `上传 ${video.uploader}` : '', relativeTime(video.createdAt)].filter(Boolean).join(' · ')));
    const move = h('div', 'version-move'); const select = h('select', { attrs: { 'aria-label': '移动到...' } }, h('option', { value: '' }, '移动到...'));
    let optionsFilled = false; const fillMoveOptions = () => { if (optionsFilled) return; optionsFilled = true;
      const addOption = (value, label) => select.append(h('option', { value }, label)); if (video.projectId) addOption('uncategorized', '未分类');
      for (const project of state.projects || []) { if (project.id === video.projectId || project.locked) continue;
        addOption(project.id, project.name); }
    }; select.addEventListener('focus', fillMoveOptions); select.addEventListener('pointerdown', fillMoveOptions);
    select.addEventListener('change', async () => { const target = select.value; if (!target) return;
      try { await api.moveVideo(video.id, target === 'uncategorized' ? null : target); await refreshVideos(); notify('已移走'); }
      catch (err) { notify(err.message, true); select.value = ''; }
    }); const download = h('a', { class: 'btn tiny ghost version-download', href: `/api/videos/${encodeURIComponent(video.id)}/file?download=1`,
      download: '', title: '下载原片', attrs: { download: '' }, onClick: (event) => event.stopPropagation(), }, '下载'); let finalButton = null;
    if (state.libraryProjectId) finalButton = h('button', { type: 'button', class: `btn tiny ghost final${isFinal ? '' : ' version-hover-btn'}`,
      title: isFinal ? '取消后这一版就只是普通版本' : `把这一版定为成片（两栏各至少 1 条、每条满 ${MIN_SUMMARY_ITEM_CHARS} 字）`, onClick: async (event) => {
        event.stopPropagation(); if (isFinal) {
          try { await api.setProjectFinal(state.libraryProjectId, null); await refreshVideos(); notify('已取消最终版'); }
          catch (err) { notify(err.message, true); }
          return; }
        const currentProject = projectByIdFn(state.libraryProjectId); if (!currentProject) return;
        const editingThis = state.summaryEditingProjectId === currentProject.id;
        const draftInspection = inspectSummaryDraft(state.summaryDraftPitfalls, state.summaryDraftTips);
        if (editingThis && draftInspection.ready) { const draftedFree = draftInspection.exempt; try {
            state.summarySaving = true; summary?.syncEditorUI?.(currentProject); await api.setProjectFinal(currentProject.id, video.id, {
              pitfalls: draftInspection.pitfallsClean, tips: draftInspection.tipsClean, summaryAuthor: state.author, });
            resetSummaryEditorLocal(); await refreshVideos(); notify(draftedFree ? '已触发彩蛋 · 免除条数与字数限制，已设为最终版' : '项目总结已沉淀，已设为最终版');
          } catch (err) { state.summarySaving = false; summary?.syncEditorUI?.(currentProject); notify(err.message, true); }
          return; }
        const fields = summaryFields(currentProject);
        if (!inspectSummaryDraft(fields.pitfalls, fields.tips).ready) { summary?.openForFinal?.(currentProject, video); return; }
        try { await api.setProjectFinal(state.libraryProjectId, video.id); await refreshVideos(); notify('已设为最终版'); }
        catch (err) { if (err.summaryRequired) { summary?.openForFinal?.(currentProject, video); return; } notify(err.message, true); }
      }, }, isFinal ? '取消最终版' : '设为最终版'); const rename = h('button', {
      class: 'btn tiny ghost version-hover-btn', type: 'button', title: '只改显示名称，链接和文件不变',
      onClick: (event) => { event.stopPropagation(); state.renameId = video.id; state.renameDraft = video.title; enterRename(); }, }, '改名');
    const del = h('button', { class: 'btn tiny ghost danger-text version-hover-btn', type: 'button', onClick: async (event) => {
        event.stopPropagation();
        if (!await dialogs.askConfirm({ title: `删除《${video.title}》及其全部弹幕和标注？文件会被移除。`, danger: true, okText: '删除' })) return; try {
          if (state.renameId === video.id) { state.renameId = null; state.renameDraft = ''; }
          await api.deleteVideo(video.id); await refreshVideos(); if (state.video?.id === video.id) go('/');
        } catch (err) { notify(err.message, true); }
      }, }, '删除'); let renameForm = null; function exitRename() { row.classList.remove('renaming');
      if (renameForm?.parentNode) renameForm.replaceWith(title); renameForm = null;
      if (!rename.isConnected && del.parentNode) del.parentNode.insertBefore(rename, del); }
    function enterRename({ focus = true } = {}) { if (renameForm) return;
      const initial = state.renameId === video.id ? state.renameDraft : video.title; renameForm = buildInlineRenameForm({ initial, maxLength: 80,
        onCancel: () => { state.renameId = null; state.renameDraft = ''; exitRename(); }, onSave: async (next) => {
          const data = await api.patchVideo(video.id, { title: next }); const nextTitle = data?.video?.title || next;
          state.renameId = null; state.renameDraft = ''; video.title = nextTitle;
          const index = (state.videos || []).findIndex((item) => item.id === video.id); if (index >= 0) state.videos[index].title = nextTitle;
          if (state.video?.id === video.id) state.video.title = nextTitle; name.textContent = nextTitle; exitRename(); notify('已改名'); }, });
      const input = renameForm.querySelector('.rename-input'); input?.addEventListener('input', () => { state.renameDraft = input.value; });
      row.classList.add('renaming'); title.replaceWith(renameForm); rename.remove(); if (focus) focusEnd(input); }
    move.addEventListener('click', (event) => event.stopPropagation()); move.append(rename, del); if (finalButton) move.append(finalButton);
    move.append(select, download); const row = h('div', { class: 'version-row', onClick: () => go(`/v/${video.id}`) }, cover, main, move);
    if (isFinal) row.classList.add('is-final'); main.append(title, meta); if (state.renameId === video.id) enterRename({ focus: false }); return row; }
  /* ── 首页/项目视图总渲染 ── */
  let introClosed = false; const libraryHasVideos = () => (state.videos?.length || 0) > 0; function introDismissed() {
    if (!libraryHasVideos()) return false; if (introClosed) return true;
    try { return localStorage.getItem(INTRO_KEY) != null; } catch { return false; }
  }
  function dismissIntro() { if (!libraryHasVideos()) return; introClosed = true; try { localStorage.setItem(INTRO_KEY, '1'); } catch {}
    if (dom.introCard) dom.introCard.hidden = true; }
  function renderLibraryView(route) { if (!dom.libraryPage) return; const index = buildIndex();
    const ghost = /^\/p\/([\w-]+)/.exec((typeof route === 'string' ? route : currentRouteFn()) || ''); if (ghost && ghost[1] !== 'uncategorized') {
      const exists = index.byProjectId.has(ghost[1]) || Boolean(projectByIdFn(ghost[1]));
      if (!exists) { notify('这个项目已经不存在了，已回到项目列表'); go('/', { replace: true }); return; }
    }
    const home = state.libraryPage !== 'project', showProject = !home;
    const project = state.libraryProjectId ? (index.byProjectId.get(state.libraryProjectId) || projectByIdFn(state.libraryProjectId) || null) : null;
    const showSummary = showProject && Boolean(project); dom.libraryPage.hidden = false; dom.empty?.classList.add('library-view');
    if (dom.homeLayout) dom.homeLayout.hidden = !home; dom.projectGrid.hidden = !home;
    if (dom.projectFolderLayout) dom.projectFolderLayout.hidden = !showProject; dom.versionList.hidden = !showProject;
    if (dom.projectSummary) dom.projectSummary.hidden = !showSummary; renderProjectActions(home ? null : project);
    renderPersonalFolderHead(home && state.homeTab === 'personal' ? state.personalUploader : null,
      home && state.homeTab === 'project' && state.finalFolderOpen, index);
    if (dom.introCard) dom.introCard.hidden = !home || state.homeTab !== 'project' || state.finalFolderOpen || introDismissed();
    if (dom.introClose) dom.introClose.hidden = !libraryHasVideos(); renderCrumb(index); if (home) {
      if (state.homeTab === 'personal') renderPersonalHome(index); else if (state.finalFolderOpen) renderFinalFolder(index);
      else renderProjectCards(index); }
    const showKnowledge = home && state.homeTab === 'project' && !state.finalFolderOpen; if (dom.homeKnowledge) {
      dom.homeKnowledge.hidden = !showKnowledge; if (showKnowledge) summary?.renderHomeKnowledge?.(); }
    if (showProject) { renderVersionList(); summary?.renderProjectSummary?.(project); }
  }
  /* ── 后台上传与确认流水线 ── */
  let uploadJob = null, uploadEpoch = 0, uploadConfirming = false, pendingLockedProject = null; function uploadContext() {
    if (state.video) return { mode: 'fixed', projectId: state.video.projectId || null };
    if (state.libraryPage === 'project') return { mode: 'fixed', projectId: state.libraryProjectId }; return { mode: 'ask', projectId: null }; }
  function uploadPayload() { const upload = uploadContext();
    if (upload.mode === 'fixed') return { projectId: upload.projectId || '', newProjectName: '' }; const fresh = dom.uploadNewProject.value.trim();
    if (fresh) return { projectId: '', newProjectName: fresh }; const selected = dom.uploadProjectSelect.value;
    return !selected || selected === 'uncategorized' ? { projectId: '', newProjectName: '' } : { projectId: selected, newProjectName: '' }; }
  function fillUploadProjectSelect() { const select = dom.uploadProjectSelect; if (!select) return;
    const current = select.value, option = (value, label) => h('option', { value }, label);
    select.replaceChildren(option('', '选择已有项目'), option('uncategorized', '未分类'),
      ...(state.projects || []).filter((project) => !project.locked).map((project) => option(project.id, project.name)));
    if ([...select.options].some((item) => item.value === current)) select.value = current; }
  function syncUploadProjectFields() { if (!dom.uploadProject) return; dom.uploadProject.hidden = uploadContext().mode !== 'ask'; syncUploadNewLock(); }
  function syncUploadNewLock() { const show = uploadContext().mode === 'ask' && Boolean(dom.uploadNewProject.value.trim());
    dom.uploadNewLock.hidden = !show; if (!show) { dom.uploadNewPassword.value = ''; dom.uploadNewPassword.type = 'password'; }
  }
  function syncUploadTitleCopy() { const target = uploadPayload(), intoProject = Boolean(target.projectId || target.newProjectName);
    dom.titleLabel.textContent = intoProject ? '这版改了什么' : '片名'; dom.titleInput.placeholder = intoProject ? '例如：换了片尾音乐、调色更暖' : '片名'; }
  const uploadTargetChosen = () => uploadContext().mode !== 'ask' || Boolean(dom.uploadProjectSelect.value || dom.uploadNewProject.value.trim());
  function syncUploadLock() { const lock = Boolean(uploadJob && (uploadJob.status === 'uploading' || uploadJob.status === 'done'));
    for (const input of [dom.uploadProjectSelect, dom.uploadNewProject, dom.uploadNewPassword, dom.uploadNewRandom, dom.uploadAuthor]) if (input) input.disabled = lock;
  }
  function updateUploadButton() { syncUploadLock(); if (dom.uploadStart && !uploadConfirming) dom.uploadStart.disabled = false; }
  function resetUploadUi() { state.pendingFile = null; if (dom.titleInput) dom.titleInput.value = '';
    if (dom.uploadPending) dom.uploadPending.hidden = true; if (dom.uploadProgress) dom.uploadProgress.hidden = true;
    if (dom.barFill) dom.barFill.style.width = '0%'; if (dom.uploadStatus) dom.uploadStatus.textContent = ''; syncUploadLock(); }
  function openUpload({ preselectProjectId, initialFile } = {}) { if (!dom.uploadModal.hidden) return; discardUploadJob({ deleteVideo: true });
    pendingLockedProject = null; state.pendingFile = null;
    dom.titleInput.value = ''; dom.uploadPending.hidden = true; dom.uploadProgress.hidden = true;
    dom.barFill.style.width = '0%'; dom.uploadStatus.textContent = ''; dom.uploadAuthor.value = state.author; dom.uploadNewProject.value = '';
    if (dom.uploadStart) dom.uploadStart.disabled = false; fillUploadProjectSelect(); if (preselectProjectId && dom.uploadProjectSelect
      && [...dom.uploadProjectSelect.options].some((option) => option.value === preselectProjectId)) dom.uploadProjectSelect.value = preselectProjectId;
    syncUploadProjectFields(); syncUploadTitleCopy(); syncUploadLock(); dom.uploadModal.hidden = false; if (initialFile) stageFile(initialFile);
    if (!state.author) setTimeout(() => dom.uploadAuthor.focus(), 60); }
  function discardUploadJob({ deleteVideo = false } = {}) { const job = uploadJob; uploadJob = null; uploadEpoch += 1; uploadConfirming = false;
    if (dom.uploadStart) dom.uploadStart.disabled = false; syncUploadLock(); if (!job) return;
    if (job.status === 'uploading') { job.aborted = true; job.controller.abort(); return; }
    if (deleteVideo && job.status === 'done' && job.video) api.deleteVideo(job.video.id).catch(() => {}); }
  async function keepUploadedVideo(video, title) { try { if (title && title !== video.title) await api.patchVideo(video.id, { title });
      await refreshVideos(); notify('视频已留在项目里'); } catch (err) { notify(err.message, true); refreshVideos()?.catch?.(() => {}); }
  }
  function dismissUpload() { if (!dom.uploadModal || dom.uploadModal.hidden) return;
    const job = uploadJob, title = dom.titleInput.value.trim().slice(0, 80);
    dom.uploadModal.hidden = true; uploadJob = null; uploadEpoch += 1; uploadConfirming = false; pendingLockedProject = null; state.pendingFile = null;
    if (dom.uploadStart) dom.uploadStart.disabled = false; resetUploadUi(); if (!job) return;
    if (job.status === 'uploading') { job.aborted = true; job.controller.abort(); notify('已取消上传'); return; }
    if (job.status === 'done' && job.video) void keepUploadedVideo(job.video, title); }
  function stageFile(file) { if (!file) return;
    if (!/^video\//.test(file.type) && !/\.(mp4|m4v|webm|mov|ogv|mkv)$/i.test(file.name)) { notify('这看起来不是视频文件', true); return; }
    discardUploadJob({ deleteVideo: true }); state.pendingFile = file;
    dom.pendingName.textContent = file.name; dom.pendingSize.textContent = fileSize(file.size);
    dom.uploadPending.hidden = false; dom.uploadProgress.hidden = true; dom.barFill.style.width = '0%'; dom.uploadStatus.textContent = '';
    maybeBeginUpload(); }
  function canBackgroundUpload() { if (uploadContext().mode === 'fixed') return true;
    return !dom.uploadNewProject.value.trim() && Boolean(dom.uploadProjectSelect.value); }
  function maybeBeginUpload() { if (uploadJob || !state.pendingFile || !state.author || !canBackgroundUpload()) return false;
    beginUpload(); return true; }
  const uploadAbortError = () => Object.assign(new Error('上传已取消'), { name: 'AbortError' }); function beginUpload(overrideTarget = null) {
    const file = state.pendingFile; if (!file || !state.author) return null;
    const uploader = state.author, target = overrideTarget || uploadPayload(), controller = new AbortController();
    const job = { status: 'uploading', file, video: null, error: null, aborted: false, controller, promise: null, target }; uploadJob = job;
    dom.uploadPending.hidden = false; dom.uploadProgress.hidden = false; dom.barFill.style.width = '0%'; dom.uploadStatus.textContent = '读取视频信息…';
    syncUploadLock(); job.promise = (async () => { const duration = await probeDuration(file); if (job.aborted) throw uploadAbortError();
      if (!duration && uploadJob === job) dom.uploadStatus.textContent = '浏览器读不出时长，仍然可以上传'; const data = await uploadVideo(file, {
        title: '', uploader, duration, fps: state.fps, projectId: target.projectId, newProjectName: target.newProjectName, }, (progress) => {
        if (uploadJob !== job) return; const percent = Math.round(progress * 100); dom.barFill.style.width = `${percent}%`;
        dom.uploadStatus.textContent = `上传中 ${percent}% · ${fileSize(file.size)}`; }, controller.signal);
      // 关闭/换文件恰逢上传完成：服务端已入库，立刻删掉，绝不留孤儿
      if (job.aborted) { if (data?.video?.id) api.deleteVideo(data.video.id).catch(() => {}); throw uploadAbortError(); }
      job.status = 'done'; job.video = data.video; if (uploadJob === job && !uploadConfirming) { dom.barFill.style.width = '100%';
        dom.uploadStatus.textContent = '传完了，确认片名后点「上传并审片」'; }
      return data; })(); job.promise.catch((err) => { if (job.aborted || err?.name === 'AbortError') { job.status = 'aborted'; return; }
      job.status = 'error'; job.error = err; if (uploadJob === job) { dom.uploadStatus.textContent = err.message || '上传失败';
        if (!uploadConfirming) notify(err.message || '上传失败', true); syncUploadLock(); }
    }); return job; }
  async function applyDesiredTitle(video, title = dom.titleInput.value.trim().slice(0, 80)) { if (!title || title === video.title) return video;
    return (await api.patchVideo(video.id, { title })).video; }
  function seedLocalMedia(video, file) { if (!file || !video?.id) return;
    const trigger = (fn, ...args) => { try { Promise.resolve(fn?.(...args)).catch(() => {}); } catch {} };
    trigger(videoCache?.seedFromFile?.bind(videoCache), video, file); if (!state.serverMedia?.enabled) {
      trigger(waveform?.seedFromFile?.bind(waveform), video, file); trigger(timelinePreview?.seedFromFile?.bind(timelinePreview), video.id, file); }
  }
  async function confirmUpload() { if (uploadConfirming) return; if (!requireName('上传前必须写上你的名字', true)) return;
    if (!uploadTargetChosen()) { notify('选个项目再上传'); return; }
    if (!state.pendingFile && !(uploadJob && uploadJob.file)) { notify('先选择一个视频'); return; }
    const newProjectName = uploadContext().mode === 'ask' ? dom.uploadNewProject.value.trim() : '';
    const newLockPassword = newProjectName ? dom.uploadNewPassword.value : '';
    if (newLockPassword && (newLockPassword.length < 4 || newLockPassword.length > 64)) { notify('密码要 4–64 位', true); return; }
    uploadConfirming = true; dom.uploadStart.disabled = true; let epoch = uploadEpoch; try { let targetOverride = null;
      // 新建带密码项目：先建加密项目再传片，堵住先明文建项后加锁的窗口
      if (newProjectName && newLockPassword) {
        if (pendingLockedProject && pendingLockedProject.name === newProjectName && pendingLockedProject.password === newLockPassword) {
          targetOverride = { projectId: pendingLockedProject.id, newProjectName: '' }; } else {
          if (uploadJob) { discardUploadJob({ deleteVideo: true }); epoch = uploadEpoch; }
          const created = await api.createProject(newProjectName, { password: newLockPassword, hint: '', setBy: state.author });
          if (epoch !== uploadEpoch || dom.uploadModal.hidden) return; const project = created?.project;
          if (!project?.id) throw new Error('创建项目失败');
          pendingLockedProject = { id: project.id, name: newProjectName, password: newLockPassword };
          targetOverride = { projectId: project.id, newProjectName: '' }; }
      }
      let job = uploadJob; if (targetOverride && job && job.target && job.target.projectId !== targetOverride.projectId) {
        discardUploadJob({ deleteVideo: true }); job = null; epoch = uploadEpoch; }
      if (!job || job.status === 'error' || job.status === 'aborted') job = beginUpload(targetOverride); if (!job) throw new Error('先选择一个视频');
      await job.promise; if (epoch !== uploadEpoch || uploadJob !== job) return;
      if (job.status !== 'done' || !job.video) throw job.error || new Error('上传失败'); const video = await applyDesiredTitle(job.video);
      if (epoch !== uploadEpoch || uploadJob !== job) return; seedLocalMedia(video, job.file || state.pendingFile);
      uploadJob = null; pendingLockedProject = null; state.pendingFile = null; dom.uploadModal.hidden = true; resetUploadUi(); await refreshVideos();
      if (epoch !== uploadEpoch) return; go(`/v/${video.id}`); notify('上传好了，把地址发给同事就能一起看'); } catch (err) {
      if (epoch !== uploadEpoch || err?.name === 'AbortError') return; dom.uploadProgress.hidden = false;
      dom.uploadStatus.textContent = err.message || '上传失败'; notify(err.message || '上传失败', true); } finally {
      if (epoch === uploadEpoch) { uploadConfirming = false; dom.uploadStart.disabled = false; syncUploadLock(); }
    }
  }
  function initUpload() { dom.dropzone?.addEventListener('click', () => dom.fileInput?.click()); dom.dropzone?.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Space' && event.key !== 'Spacebar') return; event.preventDefault(); dom.fileInput?.click(); });
    dom.fileInput?.addEventListener('change', () => { stageFile(dom.fileInput.files?.[0]); dom.fileInput.value = ''; });
    dom.uploadStart?.addEventListener('click', confirmUpload); dom.uploadNewProject?.addEventListener('input', () => {
      updateUploadButton(); syncUploadTitleCopy(); syncUploadNewLock(); if (!dom.uploadNewProject.value.trim()) maybeBeginUpload(); });
    dom.uploadProjectSelect?.addEventListener('change', () => { if (dom.uploadProjectSelect.value) dom.uploadNewProject.value = '';
      updateUploadButton(); syncUploadTitleCopy(); syncUploadNewLock(); maybeBeginUpload(); });
    dom.uploadNewRandom?.addEventListener('click', () => fillRandomPassword(dom.uploadNewPassword)); if (dom.uploadModal) {
      dom.uploadModal.addEventListener('click', (event) => { if (event.target === dom.uploadModal) dismissUpload(); });
      for (const button of dom.uploadModal.querySelectorAll('[data-close-modal]')) button.addEventListener('click', () => dismissUpload()); }
  }
  function init() { initProjectSearch(); initHomeTabs(); initUpload(); dom.introClose?.addEventListener('click', dismissIntro); }
  return { init, renderLibraryView, openUpload, dismissUpload, createProjectPrompt, ensureUnlocked,
    mountCover, maybeSavePlayingCover, forgetCover, fillUploadProjectSelect, isUploadOpen: () => Boolean(dom.uploadModal && !dom.uploadModal.hidden), }; }
