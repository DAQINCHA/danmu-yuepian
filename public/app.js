import { api } from './js/api.js';
import { timecode, clockTime, fileSize, relativeTime, authorColor, setAuthorRoster } from './js/format.js';
import { createDanmaku, layoutDanmaku } from './js/danmaku.js';
import { createAnnotationView, createDrawPad, drawStrokes } from './js/annotations.js';
import { createReportView } from './js/report.js';
import { detectFrameRate } from './js/fps.js';
import { createFrameGrabber, drawOverlayBoxes, drawWatermark, downloadCanvas, safeFileName } from './js/capture.js';
import { GUIDE_MODES, createGuideOverlay } from './js/guides.js';
import { createTimelineHeatmap, createTimelinePreview } from './js/timeline-fx.js';
import { createTimelineWaveform } from './js/waveform.js';
import { createCompareController } from './js/compare.js';
import { createNoticeController } from './js/notice.js';
import { createVideoCache } from './js/video-cache.js';
import { h, kvStore, computeFit } from './js/dom.js';
import { createDialogController, renderHelpModal } from './js/dialogs.js';
import { createSummaryController } from './js/summary.js';
import { createLibraryController } from './js/library.js';
const $ = (id) => document.getElementById(id);
const DRAW_COLORS = ['#ff5a4d', '#ffd166', '#4ec9a0', '#8ab4ff'];
const PLAYBACK_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2], SPEED_CYCLE = [1, 1.5, 2, 0.5, 0.25];
const STORE = {
  author: 'danmu:author', danmaku: 'danmu:danmaku', wave: 'danmu:wave', mute: 'danmu:mute',
  intro: 'danmu:intro', guide: 'danmu:guide', sidebarW: 'danmu:sidebar-w',
  notice: 'danmu:seen-notice', skin: 'danmu:skin', autopause: 'danmu:autopause',
};
const MAX_ANN_SPAN = 12;
const state = {
  author: kvStore.get(STORE.author, '').trim(), skin: kvStore.get(STORE.skin, '') === 'film' ? 'film' : 'default',
  fps: 25, fpsSource: 'default', danmakuOn: kvStore.get(STORE.danmaku, '') !== 'off', waveOn: kvStore.get(STORE.wave, '') !== 'off',
  muted: kvStore.get(STORE.mute, '') === 'on', videos: [], projects: [], uncategorized: null,
  libraryPage: 'home', libraryProjectId: null, homeTab: 'project', personalUploader: null, finalFolderOpen: false, projectSearch: '',
  renameId: null, renameDraft: '', summaryEditingProjectId: null, summaryDraftPitfalls: [], summaryDraftTips: [],
  summaryPendingFinalVideoId: null, summarySaving: false, knowledgeFilter: 'all', knowledgeExpanded: new Set(),
  knowledgeShowAllPitfalls: false, knowledgeShowAllTips: false, video: null, videoLocalCached: false, cacheProgress: 0,
  serverMedia: { enabled: false, hwaccel: 'none' }, comments: [], annotations: [], tab: 'all', draw: null, color: DRAW_COLORS[0],
  es: null, presence: { count: 0, viewers: [], anon: 0 }, lastTime: 0, lastTick: -1, lastPercent: -1, lastTcText: '',
  composeTime: null, composerMode: 'frame', autopause: kvStore.get(STORE.autopause, '') !== 'off',
  annShown: new Set(), annSelected: null, annDrag: null, marksPending: false, playbackRate: 1, loop: null,
  guide: kvStore.get(STORE.guide, '') || 'off', replyOpen: null, replyDraft: '', replyFocus: false,
  editOpen: null, editDraft: '', editFocus: false, pendingFile: null, dialogOpen: false,
};
const dom = {};
let danmaku, annView, pad, guides, compare, heatmap, waveform, timelinePreview, reportView, notice, videoCache, library, summary, dialogs;
let mainBlobHandle = null, openEpoch = 0, autoCacheTimer = 0, tickRaf = 0;
let hotSwapping = false, hotSwapWantedPlay = false, cancelHotSwap = null;
let fpsSampling = false, fpsDetectedFor = null, stopPreviewFn = null;
let commentCursor = 0, annCursor = 0, annNeedsPrime = false, loopSeekPast = false;
let refreshEpoch = 0, refreshInFlight = null, refreshLastAt = 0, refreshLastPromise = Promise.resolve();
let composerExpanded = false, siteTitle = '弹幕阅片', toastTimer = null;
const edgeToEdgeQuery = window.matchMedia('(max-width: 860px) and (orientation: portrait)');
const mobileListQuery = window.matchMedia('(max-width: 860px)');
const stackedLayoutQuery = window.matchMedia('(max-width: 980px), (max-width: 1024px) and (orientation: portrait)');
/* ── 启动 ── */
function applySiteTitle() {
  api.getConfig().then(({ groupName, title, serverMedia }) => {
    if (serverMedia) state.serverMedia = serverMedia;
    if (!title) return;
    siteTitle = groupName === '品牌组' || title === '弹幕阅片 · 品牌组' ? '弹幕阅片' : title;
    if (currentRoute() === '/') document.title = siteTitle;
    const brand = document.getElementById('brand-name'); if (!brand) return;
    const sep = siteTitle.indexOf(' · ');
    if (sep > 0) { const group = document.createElement('span'); group.className = 'brand-group'; group.textContent = siteTitle.slice(sep); brand.replaceChildren(siteTitle.slice(0, sep), group); }
    else brand.textContent = siteTitle;
  }).catch(() => {});
}
function setDocumentTitle(projectName) { document.title = projectName ? `弹幕阅片 · ${projectName}` : siteTitle; }
function boot() {
  cacheDom(); applySiteTitle(); renderHelpModal(dom.helpGroups);
  dialogs = createDialogController({ modal: dom.dialogModal, onOpenChange: (open) => { state.dialogOpen = open; syncAuthorSpotlight(); } });
  danmaku = createDanmaku(dom.danmakuLayer, { colorOf: (c) => authorColor(c.author), isMine: (c) => c.author === authorName(), topInset: () => dom.videoWrap.getBoundingClientRect().top - dom.danmakuLayer.getBoundingClientRect().top });
  danmaku.setEnabled(state.danmakuOn);
  annView = createAnnotationView(dom.annLayer);
  pad = createDrawPad(dom.drawLayer, { onChange: () => refreshDrawButtons() });
  guides = createGuideOverlay(dom.guideLayer);
  videoCache = createVideoCache();
  heatmap = createTimelineHeatmap(dom.timelineHeatmap);
  waveform = createTimelineWaveform(dom.timelineWaveform, { onStatus: syncWaveButton });
  waveform.setEnabled(state.waveOn);
  timelinePreview = createTimelinePreview({ timeline: dom.timeline, popover: dom.tlPreview, getContext: () => ({
    video: state.video, total: duration(), fps: state.fps, videoWidth: dom.video.videoWidth, videoHeight: dom.video.videoHeight,
    comments: state.comments, annotations: state.annotations, blocked: Boolean(state.annDrag),
  }) });
  summary = createSummaryController({
    projectSummaryEl: dom.projectSummary, homeKnowledgeEl: dom.homeKnowledge, getState: () => state, getProjectById: projectById, api,
    onSaved: async () => { await refreshVideos({ force: true }); },
    onOpenProject: (project) => go(project.id === 'uncategorized' ? '/p/uncategorized' : `/p/${project.id}`),
    notify: toast, requireName, askConfirm: (opts) => dialogs.askConfirm(opts),
  });
  library = createLibraryController({
    state, dom, api, dialogs, summary, videoCache, waveform, timelinePreview, coverGrabber: createFrameGrabber(),
    notify: toast, go, refreshVideos: () => refreshVideos({ force: true }), videosIn, versionOf, projectById, currentRoute, requireName, syncTopbarNav, setAuthor,
  });
  reportView = createReportView({
    getData: () => ({ video: state.video, comments: state.comments, annotations: state.annotations, fps: state.fps }),
    onToggleDone: toggleDone, onJump: (time) => { reportView.close(); jumpTo(time); }, notify: toast,
    resolveVideoUrl: (video) => videoCache?.acquireBlobUrl(video),
  });
  compare = createCompareController({
    frame: dom.frame, videoWrap: dom.videoWrap, masterVideo: dom.video, layer: dom.compareLayer, slaveVideo: dom.compareVideo,
    handle: dom.compareHandle, leftBadge: dom.compareBadgeLeft, rightBadge: dom.compareBadgeRight, toolbar: dom.compareToolbar,
    selectEl: dom.compareSelect, modeButtons: [...dom.compareModes.querySelectorAll('[data-compare-mode]')], boostBtn: dom.compareBoost,
    audioBtn: dom.compareAudio, offsetLabel: dom.compareOffsetVal, offsetBackBtn: dom.compareOffsetBack, offsetFwdBtn: dom.compareOffsetFwd,
    closeBtn: dom.compareClose, getSiblings: getCompareSiblings, getCurrentVideo: () => state.video, getFps: () => state.fps,
    resolveVideoUrl: (video) => videoCache?.acquireBlobUrl(video),
    onLayoutChange: () => { fitVideoWrap(); requestAnimationFrame(fitVideoWrap); }, onActiveChange: syncCompareButton, notify: toast,
  });
  notice = createNoticeController({ modal: dom.noticeModal, badge: dom.noticeBadge, version: dom.noticeVer, title: dom.noticeTitle, lead: dom.noticeLead, body: dom.noticeBody, tip: dom.noticeTip, ok: dom.noticeOk }, { storeKey: STORE.notice });
  initAuthor(); initSkin(); library.init(); initTransport(); initGuideMenu(); initTimeline(); initComposer();
  initSidebarResizer(); initDrawToolbar(); initModals(); initDrop(); initKeyboard(); initPresence();
  dom.video.addEventListener('loadedmetadata', onMetadata);
  dom.video.addEventListener('loadeddata', () => syncVideoFrame({ forceTransport: true }));
  dom.video.addEventListener('progress', updateBufferedBar);
  dom.video.addEventListener('play', onPlay);
  dom.video.addEventListener('pause', onPause);
  dom.video.addEventListener('seeked', () => {
    if (!state.video || hotSwapping) return;
    if (state.composeTime !== null) lockComposeTime(dom.video.currentTime || 0);
    state.annShown.clear(); resetCursors(); syncVideoFrame({ forceTransport: true });
    if (!dom.video.paused) return;
    danmaku.clearLive(); updateFocus();
  });
  dom.video.addEventListener('error', () => { if (state.video) toast('视频解不开，可能是编码浏览器不支持（建议 H.264 的 mp4）', true); });
  dom.video.addEventListener('ended', onEnded);
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => fitVideoWrap()).observe(dom.frame);
  document.fonts?.ready?.then(() => fitVideoWrap());
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopTick(); else if (state.video && !dom.video.paused) startTick(); });
  window.addEventListener('resize', () => { fitVideoWrap(); placeAuthorHint(); });
  window.visualViewport?.addEventListener('resize', placeAuthorHint);
  window.visualViewport?.addEventListener('scroll', placeAuthorHint);
  edgeToEdgeQuery.addEventListener?.('change', () => { syncComposerCollapse(); if (!state.author) syncAuthorSpotlight({ focus: true }); setTimeout(() => { fitVideoWrap(); placeAuthorHint(); }, 60); });
  mobileListQuery.addEventListener?.('change', syncMobileListFilter);
  stackedLayoutQuery.addEventListener?.('change', () => requestAnimationFrame(fitVideoWrap));
  syncMobileListFilter();
  window.addEventListener('popstate', renderRoute); window.addEventListener('hashchange', renderRoute);
  window.addEventListener('beforeunload', releaseMainBlob);
  syncTopbarNav(); syncComposerCollapse(); syncAuthorSpotlight({ focus: !state.author });
  if (state.author) notice.maybeShow();
  refreshVideos().finally(renderRoute);
}
function cacheDom() {
  const ids = `author-field author-input author-veil author-hint skin-toggle presence presence-count presence-roster library-open home-open project-new upload-open
    project-search-field project-search project-search-clear project-search-toggle
    empty-state frame video-wrap video compare-layer compare-video compare-handle compare-badge-left compare-badge-right compare-toolbar compare-select compare-modes
    compare-boost compare-offset-back compare-offset-val compare-offset-fwd compare-audio compare-close guide-layer danmaku-layer ann-layer draw-layer paused-badge
    draw-toolbar range-in range-out range-summary swatches mark-in mark-out preview-range draw-undo draw-clear draw-cancel draw-save
    play-btn mute-btn tc-now timeline timeline-heatmap timeline-waveform timeline-buffered timeline-fill timeline-loop timeline-marks timeline-head tc-total
    transport step-back step-fwd speed-btn loop-btn draw-toggle guide-btn compare-btn guide-menu tl-preview fps-input fps-badge fps-field
    danmaku-toggle wave-btn snap-btn help-btn help-modal help-groups fullscreen-btn
    notice-modal notice-badge notice-ver notice-title notice-lead notice-body notice-tip notice-ok
    composer composer-time composer-time-text composer-autopause composer-input composer-submit composer-reveal composer-collapse
    sidebar sidebar-resizer video-title video-meta tabs list count-all count-comment count-annotation report-open report-modal
    library-page library-crumb home-nav home-back home-tabs home-dock home-layout project-grid home-knowledge project-folder-layout version-list project-summary
    library-actions intro-card intro-close personal-folder-head personal-folder-title personal-folder-rename
    upload-modal dropzone file-input title-label title-input upload-project upload-project-select upload-new-project upload-new-lock upload-new-password upload-new-random
    upload-author upload-pending pending-name pending-size upload-start upload-progress bar-fill upload-status toast dialog-modal`.split(/\s+/);
  const camel = (s) => s.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
  for (const id of ids) dom[camel(id)] = $(id);
  dom.empty = dom.emptyState; dom.stage = $('stage');
}
/* ── 皮肤 ── */
function applySkin(next, { notify = false } = {}) {
  const skin = next === 'film' ? 'film' : 'default', isFilm = skin === 'film';
  state.skin = skin;
  if (isFilm) document.documentElement.dataset.skin = 'film'; else delete document.documentElement.dataset.skin;
  if (isFilm) kvStore.set(STORE.skin, 'film'); else kvStore.remove(STORE.skin);
  const themeMeta = document.querySelector('meta[name="theme-color"]'); if (themeMeta) themeMeta.content = isFilm ? '#141210' : '#060b0d';
  if (dom.skinToggle) { dom.skinToggle.setAttribute('aria-pressed', String(isFilm)); dom.skinToggle.title = isFilm ? '皮肤：胶片剪辑台（点击切回毛玻璃座舱）' : '皮肤：毛玻璃座舱（点击切换胶片剪辑台）'; }
  waveform?.redraw(); heatmap?.redraw(); danmaku?.refreshColors();
  if (state.video) renderSidebar();
  if (state.video) renderPresence();
  if (notify) toast(isFilm ? '已切换为「胶片剪辑台」皮肤' : '已切换为「毛玻璃座舱」皮肤');
}
function initSkin() { applySkin(state.skin, { notify: false }); dom.skinToggle?.addEventListener('click', () => applySkin(state.skin === 'film' ? 'default' : 'film', { notify: true })); }
/* ── 身份 / 署名聚焦灯 ── */
function authorName() { return state.author || '匿名'; }
function initAuthor() {
  dom.authorInput.value = state.author; dom.uploadAuthor.value = state.author;
  dom.authorField.classList.toggle('need', !state.author);
  let presenceTimer = 0;
  dom.authorInput.addEventListener('input', () => {
    setAuthor(dom.authorInput.value, 'topbar'); if (state.video) renderSidebar();
    clearTimeout(presenceTimer); presenceTimer = setTimeout(() => { if (state.video?.id) connectEvents(state.video.id); }, 450);
  });
  dom.uploadAuthor.addEventListener('input', () => { setAuthor(dom.uploadAuthor.value, 'upload'); if (state.video) renderSidebar(); });
  for (const input of [dom.authorInput, dom.uploadAuthor]) input.addEventListener('change', () => {
    clearTimeout(presenceTimer); setAuthor(input.value, input === dom.authorInput ? 'topbar' : 'upload'); renderSidebar();
    if (!dom.uploadModal.hidden && !dom.uploadNewProject.value.trim()) dom.uploadProjectSelect?.dispatchEvent(new Event('change'));
    if (state.author) notice?.maybeShow();
    if (state.video?.id) connectEvents(state.video.id);
  });
  initAuthorSpotlight();
}
function setAuthor(raw, source) {
  const name = String(raw || '').trim().slice(0, 16);
  state.author = name;
  if (name) kvStore.set(STORE.author, name); else kvStore.remove(STORE.author);
  if (source !== 'topbar') dom.authorInput.value = name;
  if (source !== 'upload') dom.uploadAuthor.value = name;
  dom.authorField.classList.toggle('need', !name);
  syncAuthorSpotlight();
}
const HINT_TIP = { x: 256, y: 114 }, HINT_TAIL = { x: 80, y: 205 }, HINT_SVG = { w: 400, h: 260 };
const HINT_REACH_X = HINT_TIP.x - HINT_TAIL.x, HINT_REACH_Y = 225 - 110;
function syncAuthorSpotlight({ focus = false } = {}) {
  const on = !state.author && !state.dialogOpen, was = document.body.classList.contains('author-spotlight');
  document.body.classList.toggle('author-spotlight', on);
  if (dom.authorVeil) dom.authorVeil.hidden = !on;
  if (dom.authorHint) dom.authorHint.hidden = !on;
  if (!on) return;
  if (state.video && document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  if (state.video && edgeToEdgeQuery.matches && !composerExpanded && !state.draw) expandComposer();
  requestAnimationFrame(() => {
    if (state.author || state.dialogOpen) return;
    if (focus || !was) focusAuthorInput();
    placeAuthorHint();
  });
}
function placeAuthorHint() {
  const hint = dom.authorHint, arrow = hint?.querySelector('.author-hint-arrow'), text = hint?.querySelector('.author-hint-text');
  if (!hint || !arrow || !text || hint.hidden || !document.body.classList.contains('author-spotlight')) return;
  const field = dom.authorField.getBoundingClientRect(); if (field.width < 2 || field.height < 2) return;
  const vv = window.visualViewport, vw = vv?.width || window.innerWidth, vh = vv?.height || window.innerHeight;
  const ox = vv?.offsetLeft || 0, oy = vv?.offsetTop || 0, margin = 8;
  const spaceBelow = vh - field.bottom - margin, spaceAbove = field.top - margin, pointUp = spaceBelow >= 88 || spaceBelow >= spaceAbove;
  const tipX = Math.min(vw - margin, Math.max(margin, field.left + field.width / 2));
  const tipY = pointUp ? Math.min(vh - margin, field.bottom + 4) : Math.max(margin, field.top - 4);
  const along = Math.max(36, pointUp ? vh - tipY - margin : tipY - margin);
  const spaceLeft = tipX - margin, spaceRight = vw - margin - tipX, extendLeft = spaceLeft >= spaceRight;
  const across = Math.max(36, extendLeft ? spaceLeft : spaceRight);
  const scale = Math.min(1, across / HINT_REACH_X, Math.max(48, along - 46) / HINT_REACH_Y) * 0.85;
  const sx = extendLeft ? 1 : -1, sy = pointUp ? 1 : -1;
  const left = tipX - sx * scale * HINT_TIP.x, top = tipY - sy * scale * HINT_TIP.y;
  arrow.style.left = `${left + ox}px`; arrow.style.top = `${top + oy}px`;
  arrow.style.width = `${HINT_SVG.w * scale}px`; arrow.style.height = `${HINT_SVG.h * scale}px`;
  arrow.style.transformOrigin = '0 0'; arrow.style.transform = `scale(${sx}, ${sy})`;
  const tailX = tipX + sx * scale * (HINT_TAIL.x - HINT_TIP.x), tw = text.offsetWidth, th = text.offsetHeight;
  const coilY = (y) => tipY + sy * scale * (y - HINT_TIP.y);
  const inkTop = Math.min(coilY(110), coilY(225)) - 2, inkBottom = Math.max(coilY(110), coilY(225)) + 2;
  let textX = tailX - tw / 2, textY = pointUp ? inkBottom + 14 : inkTop - 14 - th;
  textX = Math.max(margin, Math.min(textX, vw - margin - tw)); textY = Math.max(margin, Math.min(textY, vh - margin - th));
  if (textX < field.right && textX + tw > field.left && textY < field.bottom && textY + th > field.top) {
    const below = field.bottom + 8, above = field.top - th - 8;
    textY = below + th <= vh - margin ? below : Math.max(margin, above);
  }
  text.style.left = `${textX + ox}px`; text.style.top = `${textY + oy}px`;
}
function focusAuthorInput() { if (document.activeElement !== dom.authorInput) dom.authorInput.focus(); }
function initAuthorSpotlight() {
  const keepFocus = (event) => {
    if (!document.body.classList.contains('author-spotlight') || state.dialogOpen) return;
    if (dom.authorField.contains(event.target)) return;
    event.preventDefault(); focusAuthorInput();
  };
  dom.authorVeil.addEventListener('pointerdown', keepFocus);
  dom.authorField.closest('.topbar')?.addEventListener('pointerdown', keepFocus);
  document.addEventListener('focusin', (event) => {
    if (!document.body.classList.contains('author-spotlight') || state.dialogOpen) return;
    if (!dom.authorField.contains(event.target)) focusAuthorInput();
  });
  dom.authorInput.addEventListener('blur', () => {
    if (state.author || state.dialogOpen) return;
    requestAnimationFrame(() => { if (!state.author && !state.dialogOpen) focusAuthorInput(); });
  });
}
function requireName(message, preferUpload = false) {
  if (state.author) return true;
  toast(message || '先写上你的名字，同事才知道这条意见是谁提的', true);
  focusAuthor(preferUpload); return false;
}
function focusAuthor(preferUpload = false) {
  dom.authorField.classList.add('need');
  if (!state.author) { if (!state.dialogOpen) syncAuthorSpotlight({ focus: true }); return; }
  const target = preferUpload && !dom.uploadModal.hidden ? dom.uploadAuthor : dom.authorInput;
  if (target === dom.authorInput && state.video && edgeToEdgeQuery.matches && !composerExpanded) expandComposer();
  target.focus();
}
/* ── 路由 ── */
function currentRoute() {
  const legacy = /^#\/(p|v)\/([\w-]+)/.exec(location.hash);
  if (legacy) return `/${legacy[1]}/${legacy[2]}`;
  return location.pathname.replace(/\/+$/, '') || '/';
}
function go(route, { replace = false } = {}) {
  if (currentRoute() === route) { renderRoute(); return; }
  if (replace) history.replaceState(null, '', route); else history.pushState(null, '', route);
  renderRoute();
}
function adoptLegacyHash() { if (/^#(\/.*)?$/.test(location.hash)) history.replaceState(null, '', currentRoute()); }
function renderRoute() {
  adoptLegacyHash();
  const route = currentRoute(), videoMatch = /^\/v\/([\w-]+)/.exec(route);
  if (videoMatch) {
    const id = videoMatch[1];
    if (state.video && state.video.id !== id) leaveVideo();
    openVideo(id); syncTopbarNav(); return;
  }
  leaveVideo();
  const projectMatch = /^\/p\/([\w-]+)/.exec(route);
  if (projectMatch) showProjectPage(projectMatch[1]); else showProjectHome();
  if (!state.video && !state.es) connectEvents(null);
  syncTopbarNav();
}
function setProjectSearchCollapsed() {
  if (!dom.projectSearchField) return;
  dom.projectSearchField.classList.remove('is-expanded');
  dom.projectSearchToggle?.setAttribute('aria-expanded', 'false');
  dom.projectSearchToggle?.setAttribute('aria-label', '搜索项目');
  dom.projectSearch?.blur();
}
function syncTopbarNav() {
  const route = currentRoute(), onProject = /^\/p\/[\w-]+/.test(route), onVideo = /^\/v\/[\w-]+/.test(route), onHome = !onProject && !onVideo;
  dom.libraryOpen.hidden = onHome; dom.libraryOpen.textContent = '返回主页';
  dom.homeOpen.hidden = !onVideo; dom.homeOpen.textContent = '返回项目';
  dom.projectNew.hidden = !onHome;
  dom.projectSearchField.hidden = !onHome || state.homeTab !== 'project' || state.finalFolderOpen;
  if (dom.projectSearchField.hidden) setProjectSearchCollapsed();
  dom.uploadOpen.hidden = onVideo;
  if (dom.homeDock) dom.homeDock.hidden = onVideo;
}
function leaveVideo() {
  openEpoch += 1; stopTick(); stopPreview(); cancelHotSwap?.(); cancelHotSwap = null;
  hotSwapping = false; hotSwapWantedPlay = false; document.body.classList.remove('is-playing');
  state.video = null; state.comments = []; state.annotations = []; state.presence = { count: 0, viewers: [], anon: 0 };
  setAuthorRoster(); state.draw = null; pad?.setEnabled(false); pad?.reset();
  state.annSelected = null; state.annDrag = null; state.marksPending = false; state.annShown.clear();
  state.fps = 25; state.fpsSource = 'default'; fpsSampling = false; fpsDetectedFor = null;
  state.lastTime = 0; state.lastTick = -1; state.lastPercent = -1; state.lastTcText = ''; loopSeekPast = false;
  document.querySelectorAll('.ann-tip').forEach((node) => node.remove());
  clearTimeout(autoCacheTimer); autoCacheTimer = 0; videoCache?.cancelAll();
  closeGuideMenu(); releaseMainBlob(); updateBufferedBar(); compare?.close(); guides?.clear(); heatmap?.clear(); waveform?.clear(); timelinePreview?.reset();
  syncCompareButton(); reportView?.close();
  dom.video.pause(); dom.video.removeAttribute('src'); dom.video.load(); syncPlayIcon();
  dom.empty.hidden = false; dom.frame.hidden = true; dom.transport.hidden = true; dom.composer.hidden = true;
  dom.drawToolbar.hidden = true; dom.videoWrap.classList.remove('drawing'); dom.drawToggle?.classList.remove('active');
  dom.presence.hidden = true; dom.reportOpen.hidden = true;
  composerExpanded = false; syncComposerCollapse(); syncAuthorSpotlight();
  applyFps(25, 'default'); setPlaybackRate(1, { notify: false }); clearLoop({ notify: false });
  dom.videoTitle.textContent = '还没有打开片子'; dom.videoMeta.textContent = '上传后在项目里选一支开始审。';
  dom.list.replaceChildren(emptyHint('还没有评论。打开一支片，暂停在任意一帧就能发弹幕。')); dom.timelineMarks.replaceChildren();
  danmaku.clear(); annView.clear(); updateCounts();
  state.es?.close(); state.es = null;
  resetCursors();
  state.replyOpen = null; state.replyDraft = ''; state.replyFocus = false;
  state.editOpen = null; state.editDraft = ''; state.editFocus = false;
}
function showProjectHome() {
  state.libraryPage = 'home'; state.libraryProjectId = null; summary.resetForProject(null);
  state.personalUploader = null; state.finalFolderOpen = false; setDocumentTitle('');
  dom.empty.hidden = false; dom.empty.classList.add('library-view'); library.renderLibraryView();
}
async function showProjectPage(id) {
  const here = location.href, projectId = id === 'uncategorized' ? null : id;
  let pageName = '';
  if (projectId) {
    let project = projectById(projectId);
    if (!project) { await refreshVideos({ force: true }); project = projectById(projectId); }
    if (!project) { toast('这个项目不存在', true); go('/'); return; }
    pageName = project.name || '';
    if (project.locked) {
      const ok = await library.ensureUnlocked(project);
      if (location.href !== here) return;
      if (!ok) { go('/'); return; }
    }
  }
  summary.resetForProject(projectId);
  state.libraryPage = 'project'; state.libraryProjectId = projectId; setDocumentTitle(pageName);
  dom.empty.hidden = false; dom.empty.classList.add('library-view'); library.renderLibraryView();
}
async function openVideo(id) {
  if (state.video?.id === id) return;
  if (state.video) leaveVideo();
  const epoch = ++openEpoch;
  clearTimeout(autoCacheTimer); autoCacheTimer = 0; videoCache?.cancelAll(); releaseMainBlob();
  summary.resetForProject(null); setDocumentTitle('');
  if (!state.author) syncAuthorSpotlight({ focus: true });
  let data;
  try { data = await api.getVideo(id); } catch (err) {
    if (epoch !== openEpoch) return;
    if (err.locked && err.projectId) {
      const here = location.href, project = projectById(err.projectId) || { id: err.projectId, name: err.projectName || '', hint: err.hint || '' };
      const ok = await library.ensureUnlocked(project);
      if (location.href !== here) return;
      if (ok) return openVideo(id);
    }
    toast(err.message, true); go('/'); return;
  }
  if (epoch !== openEpoch) return;
  const cachedHandle = await videoCache?.acquireBlobUrl(data.video).catch(() => null);
  if (epoch !== openEpoch) { cachedHandle?.revoke(); return; }
  cancelHotSwap?.(); cancelHotSwap = null; hotSwapping = false;
  state.video = data.video; setDocumentTitle(projectById(data.video.projectId)?.name || '');
  state.comments = data.comments || [];
  for (const comment of state.comments) if (!Array.isArray(comment.replies)) comment.replies = [];
  state.comments.sort((a, b) => a.time - b.time || (a.createdAt || 0) - (b.createdAt || 0));
  state.annotations = data.annotations || [];
  for (const annotation of state.annotations) if (!Array.isArray(annotation.replies)) annotation.replies = [];
  state.annotations.sort((a, b) => a.start - b.start || (a.createdAt || 0) - (b.createdAt || 0));
  setAuthorRoster(state.comments, state.annotations);
  state.replyOpen = null; state.replyDraft = ''; state.replyFocus = false; state.editOpen = null; state.editDraft = ''; state.editFocus = false;
  state.draw = null; pad?.setEnabled(false); pad?.reset(); state.annSelected = null; state.annDrag = null; state.marksPending = false; state.annShown.clear();
  state.lastTime = 0; state.lastTick = -1; state.lastPercent = -1; state.lastTcText = ''; loopSeekPast = false;
  applyFps(data.video.fps || 25, data.video.fpsSource || 'default'); setPlaybackRate(1, { notify: false }); clearLoop({ notify: false });
  unlockComposeTime(); resetCursors();
  dom.empty.hidden = true; dom.frame.hidden = false; dom.transport.hidden = false; dom.composer.hidden = false;
  setComposerMode('frame'); composerExpanded = false; syncComposerCollapse(); syncAuthorSpotlight({ focus: true });
  dom.reportOpen.hidden = false; dom.drawToolbar.hidden = true; dom.videoWrap.classList.remove('drawing'); dom.drawToggle.classList.remove('active');
  dom.tcTotal.textContent = timecode(data.video.duration || 0);
  danmaku.clear(); annView.clear(); compare?.close(); heatmap.clear(); waveform.load(data.video); timelinePreview.load(data.video); guides.setMode(state.guide); syncCompareButton();
  if (cachedHandle?.url) { mainBlobHandle = cachedHandle; state.videoLocalCached = true; state.cacheProgress = 1; }
  else { state.videoLocalCached = false; state.cacheProgress = 0; }
  updateBufferedBar(); renderHeader(); renderSidebar(); renderMarks(); resetCursors(); connectEvents(id);
  dom.video.src = cachedHandle?.url || `/api/videos/${id}/file`; dom.video.load(); syncPlayIcon();
  dom.video.play().then(syncPlayIcon).catch(() => { dom.pausedBadge.hidden = false; syncPlayIcon(); });
  if (!cachedHandle && videoCache?.isAvailable()) {
    const targetVideo = data.video;
    autoCacheTimer = setTimeout(() => { autoCacheTimer = 0; if (state.video?.id === targetVideo.id && !state.videoLocalCached) startBackgroundCache(targetVideo); }, 800);
  }
  requestAnimationFrame(fitVideoWrap);
}
function onMetadata() {
  if (hotSwapping) return;
  fitVideoWrap(); guides.setAspect(dom.video.videoWidth, dom.video.videoHeight);
  dom.tcTotal.textContent = timecode(dom.video.duration || 0); dom.video.playbackRate = state.playbackRate;
  renderMarks(); renderLoopRange(); updateBufferedBar(); syncVideoFrame({ forceTransport: true });
  if (!state.video) return;
  if (!state.video.duration && Number.isFinite(dom.video.duration)) {
    state.video.duration = dom.video.duration; api.patchVideo(state.video.id, { duration: dom.video.duration }).catch(() => {}); renderHeader();
  }
}
function computeVideoFit() {
  const width = dom.video.videoWidth, height = dom.video.videoHeight;
  if (!width || !height || dom.frame.hidden) return null;
  const compareMode = compare?.active ? compare.mode : '', isFullscreen = Boolean(document.fullscreenElement);
  if (edgeToEdgeQuery.matches && !isFullscreen) {
    const fullW = dom.frame.clientWidth; if (fullW < 48) return null;
    const baseRatio = width / height, maxH = Math.round((window.innerHeight || fullW / baseRatio) * 0.8);
    const fit = computeFit(fullW, maxH, width, height, { compareMode, isStacked: stackedLayoutQuery.matches, isFullscreen });
    return fit.width && fit.height ? { w: Math.round(fit.width), h: Math.round(fit.height), splitVertical: fit.splitVertical } : null;
  }
  const style = getComputedStyle(dom.frame);
  const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
  const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  const boxW = dom.frame.clientWidth - padX, boxH = dom.frame.clientHeight - padY;
  if (boxW < 48 || boxH < 48) return null;
  const fit = computeFit(boxW, boxH, width, height, { compareMode, isStacked: stackedLayoutQuery.matches, isFullscreen });
  return fit.width && fit.height ? { w: Math.round(fit.width), h: Math.round(fit.height), splitVertical: fit.splitVertical } : null;
}
function fitVideoWrap() {
  const size = computeVideoFit(); if (!size) return;
  const wasVertical = dom.videoWrap.classList.contains('compare-split-v'), nextVertical = Boolean(size.splitVertical);
  dom.videoWrap.classList.toggle('compare-split-v', nextVertical);
  const w = `${size.w}px`, hVal = `${size.h}px`;
  if (dom.videoWrap.style.width === w && dom.videoWrap.style.height === hVal && wasVertical === nextVertical) return;
  dom.videoWrap.style.width = w; dom.videoWrap.style.height = hVal; annView.fit(); pad.fit();
  if (state.video) annView.render(state.annotations, dom.video.currentTime || 0);
}
function syncComposerCollapse() {
  if (!state.author && state.video && edgeToEdgeQuery.matches && !composerExpanded && !state.draw) composerExpanded = true;
  const collapse = edgeToEdgeQuery.matches && !!state.video && !composerExpanded && !state.draw;
  document.body.classList.toggle('composer-collapsed', collapse);
  if (dom.composerReveal) dom.composerReveal.setAttribute('aria-expanded', collapse ? 'false' : 'true');
}
function expandComposer({ focusInput = false } = {}) {
  if (!state.video) return;
  const changed = !composerExpanded; composerExpanded = true; syncComposerCollapse();
  if (changed) fitVideoWrap();
  if (focusInput) requestAnimationFrame(() => dom.composerInput.focus());
}
function blurComposerFields() { const active = document.activeElement; if (active === dom.composerInput || active === dom.authorInput) active.blur(); }
function collapseComposer() {
  if (!edgeToEdgeQuery.matches) return;
  if (!state.author) { dom.authorInput.focus(); return; }
  if (state.draw && pad.strokes.length) { toast('先保存或取消画笔，再收起'); return; }
  if (state.draw) exitDrawMode();
  blurComposerFields(); composerExpanded = false; syncComposerCollapse(); fitVideoWrap();
}
function renderHeader() {
  if (!state.video) return;
  const video = state.video, bits = [];
  dom.videoTitle.textContent = video.title;
  if (video.uploader) bits.push(`上传 ${video.uploader}`);
  if (video.duration) bits.push(clockTime(video.duration));
  bits.push(`${state.fps} fps`);
  if (video.size) bits.push(fileSize(video.size));
  if (state.videoLocalCached) bits.push('本地缓存');
  bits.push(relativeTime(video.createdAt));
  dom.videoMeta.textContent = bits.join(' · ');
}
/* ── 帧率 ── */
function applyFps(fps, source) {
  state.fps = Number(fps) || 25; state.fpsSource = source || 'default';
  dom.fpsInput.value = Number.isInteger(state.fps) ? String(state.fps) : state.fps.toFixed(2);
  updateFpsBadge(); if (state.draw) updateRangeUI(); renderHeader(); if (state.video) renderSidebar();
}
function updateFpsBadge() {
  const labels = { auto: '', manual: '手动', default: '默认' }, label = labels[state.fpsSource] ?? '默认';
  dom.fpsBadge.textContent = label; dom.fpsBadge.hidden = !label; dom.fpsBadge.className = `fps-badge ${state.fpsSource}`;
  dom.fpsField.title = state.fpsSource === 'auto' ? `帧率已自动识别为 ${state.fps}，识别不准可以手动改` : '帧率决定「一帧」有多长：逐帧步进和画笔区间都靠它';
}
async function maybeDetectFrameRate() {
  if (!state.video || fpsSampling || state.fpsSource === 'manual' || fpsDetectedFor === state.video.id) return;
  const targetId = state.video.id;
  fpsSampling = true;
  let detected = null;
  try { detected = await detectFrameRate(dom.video); } catch { detected = null; } finally { fpsSampling = false; }
  if (!detected || state.video?.id !== targetId || state.fpsSource === 'manual') return;
  fpsDetectedFor = targetId;
  const changed = Math.abs(detected - state.fps) > 0.05;
  if (!changed && state.fpsSource === 'auto') return;
  applyFps(detected, 'auto'); api.patchVideo(targetId, { fps: detected, fpsSource: 'auto' }).catch(() => {});
  if (changed) toast(`帧率自动识别为 ${detected}`);
}
/* ── 播放控制 ── */
function duration() {
  const own = dom.video.duration;
  if (Number.isFinite(own) && own > 0) return own;
  return state.video?.duration || 0;
}
function stopPreview() {
  if (!stopPreviewFn) return;
  const stop = stopPreviewFn; stopPreviewFn = null;
  try { stop(); } catch {}
}
function seekTo(time) {
  stopPreview();
  const total = duration(), target = Math.min(Math.max(0, time), Math.max(0, total - 0.001));
  if (!Number.isFinite(target)) return;
  try { dom.video.currentTime = target; } catch {}
  state.lastTime = target; state.lastTick = -1; state.lastPercent = -1;
  loopSeekPast = Boolean(state.loop && state.loop.end !== null && target >= state.loop.end - 0.015);
  resetCursors(); syncVideoFrame({ forceTransport: true });
}
function togglePlay() {
  if (!state.video) return;
  if (hotSwapping) { hotSwapWantedPlay = !hotSwapWantedPlay; if (!hotSwapWantedPlay) dom.video.pause(); return; }
  if (dom.video.paused) dom.video.play().catch(() => toast('浏览器拦了自动播放，点一下播放键', true)); else dom.video.pause();
}
function toggleMute() { if (state.video) dom.video.muted = !dom.video.muted; }
function syncMuteButton() {
  const muted = dom.video.muted;
  dom.muteBtn.classList.toggle('muted', muted);
  dom.muteBtn.title = muted ? '取消静音 (M)' : '静音 (M)';
  dom.muteBtn.setAttribute('aria-label', muted ? '取消静音' : '静音');
}
function syncPlayIcon() { if (dom.playBtn) dom.playBtn.textContent = dom.video.paused ? '▶' : '❚❚'; }
function stepFrame(direction) {
  if (!state.video) return;
  dom.video.pause();
  const fps = state.fps || 25, total = duration(), frame = Math.round((dom.video.currentTime || 0) * fps) + direction;
  seekTo(Math.min(Math.max(0, total), Math.max(0, frame / fps)));
}
/* ── 倍速 · I/O 循环 · 待改跳转 · 快捷键速查 ── */
function formatRate(rate) { return `${Number(rate.toFixed(2))}x`; }
function setPlaybackRate(rate, { notify = true } = {}) {
  const next = PLAYBACK_RATES.includes(rate) ? rate : 1;
  state.playbackRate = next; if (dom.video) dom.video.playbackRate = next;
  if (dom.speedBtn) { dom.speedBtn.textContent = formatRate(next); dom.speedBtn.classList.toggle('active', next !== 1); }
  if (notify) toast(`播放速度 ${formatRate(next)}`);
}
function stepPlaybackRate(direction) {
  if (!state.video) return;
  const idx = PLAYBACK_RATES.indexOf(state.playbackRate), current = idx === -1 ? PLAYBACK_RATES.indexOf(1) : idx;
  const nextIdx = Math.min(PLAYBACK_RATES.length - 1, Math.max(0, current + direction));
  setPlaybackRate(PLAYBACK_RATES[nextIdx]);
  if (dom.video.paused) dom.video.play().catch(() => {});
}
function cyclePlaybackRate() {
  if (!state.video) return;
  const idx = SPEED_CYCLE.indexOf(state.playbackRate);
  setPlaybackRate(SPEED_CYCLE[(idx + 1) % SPEED_CYCLE.length]);
}
function renderLoopRange() {
  if (!dom.timelineLoop || !dom.loopBtn) return;
  const loop = state.loop;
  if (!loop) { dom.timelineLoop.hidden = true; dom.timelineLoop.classList.remove('pending'); dom.loopBtn.textContent = 'I/O'; dom.loopBtn.classList.remove('active', 'pending'); return; }
  const total = duration(); if (!total) { dom.timelineLoop.hidden = true; return; }
  const startPct = Math.min(100, Math.max(0, (loop.start / total) * 100));
  dom.timelineLoop.hidden = false; dom.timelineLoop.style.left = `${startPct}%`;
  if (loop.end === null) { dom.timelineLoop.classList.add('pending'); dom.timelineLoop.style.width = '3px'; dom.loopBtn.textContent = 'I…'; dom.loopBtn.classList.add('pending'); dom.loopBtn.classList.remove('active'); return; }
  const endPct = Math.min(100, Math.max(startPct, (loop.end / total) * 100));
  dom.timelineLoop.classList.remove('pending'); dom.timelineLoop.style.width = `${Math.max(0.6, endPct - startPct)}%`;
  dom.loopBtn.textContent = 'I⇄O'; dom.loopBtn.classList.remove('pending'); dom.loopBtn.classList.add('active');
}
function clearLoop({ notify = true } = {}) {
  const had = Boolean(state.loop);
  state.loop = null; loopSeekPast = false; renderLoopRange();
  if (notify && had) toast('已取消 I/O 循环');
}
function setLoopPoint(which) {
  if (!state.video) return;
  const total = duration(); if (!total) { toast('等视频加载完再设循环区间'); return; }
  const now = Math.min(Math.max(0, dom.video.currentTime || 0), total), minGap = Math.max(2 / (state.fps || 25), 0.15);
  if (which === 'start') {
    const end = state.loop?.end !== null && state.loop?.end !== undefined && state.loop.end > now + minGap ? state.loop.end : null;
    state.loop = { start: now, end }; loopSeekPast = false; renderLoopRange();
    toast(end !== null ? `循环区间已更新：${timecode(now)} – ${timecode(end)}` : `已设循环入点 I（${timecode(now)}），按 O 设出点`);
    return;
  }
  let start = state.loop ? state.loop.start : Math.max(0, now - 3), end = now;
  if (end < start) [start, end] = [end, start];
  if (end - start < minGap) { end = Math.min(total, start + minGap); if (end - start < minGap) start = Math.max(0, end - minGap); }
  state.loop = { start, end }; loopSeekPast = false; renderLoopRange(); seekTo(start);
  state.lastTime = Math.max(0, start - 0.05); resetCursors(); state.annShown.clear(); danmaku.clearLive();
  dom.video.play().catch(() => {}); toast(`I/O 循环已开启：${timecode(start)} – ${timecode(end)}`);
}
function toggleLoopButton() {
  if (!state.video) return;
  if (!state.loop) setLoopPoint('start'); else if (state.loop.end === null) setLoopPoint('end'); else clearLoop();
}
function jumpTodo(direction) {
  if (!state.video) return;
  const pending = [];
  for (const comment of state.comments) if (!comment.done) pending.push({ type: 'comment', id: comment.id, time: comment.time });
  for (const annotation of state.annotations) if (!annotation.done) pending.push({ type: 'annotation', id: annotation.id, time: annotation.start });
  if (!pending.length) { toast('所有意见都已处理完'); return; }
  const timed = pending.filter((x) => x.time >= 0.001), pool = (timed.length ? timed : pending).sort((a, b) => a.time - b.time);
  const now = dom.video.currentTime || 0, eps = 0.06;
  let target = null, wrapped = false;
  if (direction > 0) {
    target = pool.find((x) => x.time > now + eps);
    if (!target) { target = pool[0]; wrapped = true; }
  } else {
    for (let i = pool.length - 1; i >= 0; i -= 1) if (pool[i].time < now - eps) { target = pool[i]; break; }
    if (!target) { target = pool[pool.length - 1]; wrapped = true; }
  }
  if (target.type === 'annotation') selectAnnotation(target.id);
  jumpTo(target.time);
  if (!mobileListQuery.matches && state.tab !== 'all' && state.tab !== target.type) {
    state.tab = 'all'; for (const tab of dom.tabs.querySelectorAll('.tab')) tab.classList.toggle('active', tab.dataset.tab === 'all'); renderSidebar();
  }
  const card = dom.list.querySelector(`[data-item-key="${target.type}:${target.id}"]`);
  if (card) { card.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); card.classList.remove('flash'); void card.offsetWidth; card.classList.add('flash'); }
  const idx = pool.indexOf(target) + 1;
  toast(`${wrapped ? '已循环到' : '待改'}第 ${idx}/${pool.length} 条 · ${timecode(target.time)}`);
}
function toggleHelpModal() { if (dom.helpModal) dom.helpModal.hidden = !dom.helpModal.hidden; }
/* ── 画面参考线 / 安全框 ── */
function guidePreset(id) { return GUIDE_MODES.find((m) => m.id === id) || GUIDE_MODES[0]; }
function syncGuideUI() {
  const current = guidePreset(state.guide);
  if (dom.guideBtn) {
    const on = current.id !== 'off';
    dom.guideBtn.classList.toggle('active', on);
    dom.guideBtn.title = on ? `参考线：${current.label}（快捷键 G 切换，右键关闭）` : '画面参考线与安全框（抖音/小红书避让区、2.35:1 电影遮幅、三分线；快捷键 G，右键关闭）';
    dom.guideBtn.setAttribute('aria-label', on ? `参考线：${current.label}` : '画面参考线与安全框');
  }
  if (dom.guideMenu) for (const btn of dom.guideMenu.querySelectorAll('.guide-option')) {
    const on = btn.dataset.guide === current.id; btn.classList.toggle('on', on); btn.setAttribute('aria-checked', on ? 'true' : 'false');
  }
}
function setGuideMode(mode, { notify = true } = {}) {
  const preset = guidePreset(mode);
  state.guide = preset.id; kvStore.set(STORE.guide, preset.id);
  if (state.video) guides.setMode(preset.id);
  syncGuideUI(); if (notify) toast(preset.id === 'off' ? '已关闭画面参考线' : `已开启：${preset.label}`);
}
function cycleGuideMode() {
  if (!state.video) return;
  const idx = GUIDE_MODES.findIndex((m) => m.id === state.guide);
  setGuideMode(GUIDE_MODES[(idx + 1) % GUIDE_MODES.length].id);
}
function closeGuideMenu() { if (!dom.guideMenu || dom.guideMenu.hidden) return; dom.guideMenu.hidden = true; dom.guideBtn?.setAttribute('aria-expanded', 'false'); }
function openGuideMenu() {
  if (!dom.guideMenu || !dom.guideBtn) return;
  const host = document.fullscreenElement || document.body;
  if (dom.guideMenu.parentNode !== host) host.appendChild(dom.guideMenu);
  dom.guideMenu.hidden = false; dom.guideBtn.setAttribute('aria-expanded', 'true');
  const btnRect = dom.guideBtn.getBoundingClientRect(), menuW = dom.guideMenu.offsetWidth || 244, menuH = dom.guideMenu.offsetHeight || 220, vw = window.innerWidth;
  const left = Math.min(vw - menuW - 10, Math.max(10, btnRect.left + btnRect.width / 2 - menuW / 2)), top = Math.max(10, btnRect.top - menuH - 8);
  dom.guideMenu.style.left = `${Math.round(left)}px`; dom.guideMenu.style.top = `${Math.round(top)}px`;
}
function initGuideMenu() {
  if (!dom.guideMenu || !dom.guideBtn) return;
  dom.guideMenu.replaceChildren(...GUIDE_MODES.map((preset) => h('button', { type: 'button', class: 'guide-option', dataset: { guide: preset.id }, attrs: { role: 'menuitemradio' }, onClick: () => { setGuideMode(preset.id); closeGuideMenu(); } },
    h('span', 'guide-option-head', h('span', null, preset.label), h('span', 'guide-option-check', '✓')), h('span', 'guide-option-desc', preset.desc))));
  syncGuideUI();
  dom.guideBtn.addEventListener('click', (event) => { event.stopPropagation(); if (dom.guideMenu.hidden) openGuideMenu(); else closeGuideMenu(); });
  dom.guideBtn.addEventListener('contextmenu', (event) => { event.preventDefault(); closeGuideMenu(); if (state.guide !== 'off') setGuideMode('off'); });
  document.addEventListener('pointerdown', (event) => { if (dom.guideMenu.hidden) return; if (!dom.guideMenu.contains(event.target) && !dom.guideBtn.contains(event.target)) closeGuideMenu(); });
  window.addEventListener('resize', closeGuideMenu); document.addEventListener('fullscreenchange', closeGuideMenu);
}
/* ── 本机原片缓存 / 波形 / 对比辅助 ── */
function releaseMainBlob() { if (mainBlobHandle) { mainBlobHandle.revoke(); mainBlobHandle = null; } state.videoLocalCached = false; state.cacheProgress = 0; }
function updateBufferedBar() {
  if (!dom.timelineBuffered) return;
  let ratio = state.videoLocalCached ? 1 : (state.cacheProgress || 0);
  if (!state.videoLocalCached && state.video) {
    const total = duration(), buf = dom.video?.buffered;
    if (total > 0 && buf && buf.length > 0) { let maxEnd = 0; for (let i = 0; i < buf.length; i += 1) if (buf.end(i) > maxEnd) maxEnd = buf.end(i); ratio = Math.max(ratio, Math.min(1, maxEnd / total)); }
  }
  const pct = Math.max(0, Math.min(100, ratio * 100));
  dom.timelineBuffered.style.width = `${pct.toFixed(2)}%`;
  dom.timelineBuffered.classList.toggle('cached', state.videoLocalCached || ratio >= 1);
}
async function hotSwapToLocalCache(video) {
  if (!video?.id || state.video?.id !== video.id || state.videoLocalCached) return;
  if (state.draw) { state.cacheProgress = 1; updateBufferedBar(); toast('当前视频已缓存到本机，下次打开自动走本地缓存'); return; }
  const epoch = openEpoch, handle = await videoCache?.acquireBlobUrl(video).catch(() => null);
  if (!handle?.url) return;
  if (epoch !== openEpoch || state.video?.id !== video.id || state.draw) { handle.revoke(); return; }
  const prevTime = Number.isFinite(dom.video.currentTime) ? dom.video.currentTime : 0, wasPlaying = !dom.video.paused;
  const rate = dom.video.playbackRate || 1, prevHandle = mainBlobHandle, lockedCompose = state.composeTime;
  mainBlobHandle = handle; state.videoLocalCached = true; state.cacheProgress = 1; hotSwapping = true; hotSwapWantedPlay = wasPlaying;
  let done = false, seekedListener = null;
  const cleanup = (stale) => {
    if (done) return;
    done = true; hotSwapping = false; cancelHotSwap = null;
    dom.video.removeEventListener('loadedmetadata', onMeta);
    if (seekedListener) { dom.video.removeEventListener('seeked', seekedListener); seekedListener = null; }
    prevHandle?.revoke();
    if (stale && mainBlobHandle === handle) { mainBlobHandle = null; handle.revoke(); }
  };
  const finalize = () => {
    if (done) return;
    if (epoch !== openEpoch || state.video?.id !== video.id) { cleanup(true); return; }
    const shouldPlay = hotSwapWantedPlay && !state.draw;
    if (state.composeTime === null && lockedCompose !== null) state.composeTime = lockedCompose;
    cleanup(false); syncVideoFrame({ forceTransport: true });
    if (shouldPlay) dom.video.play().catch(() => { dom.pausedBadge.hidden = false; syncPlayIcon(); });
    else if (!dom.video.paused) dom.video.pause();
    else { document.body.classList.remove('is-playing'); dom.pausedBadge.hidden = Boolean(!state.video || state.draw); danmaku.setPaused(true); syncPlayIcon(); }
  };
  function onMeta() {
    if (done) return;
    if (epoch !== openEpoch || state.video?.id !== video.id) { cleanup(true); return; }
    prevHandle?.revoke();
    const dur = Number.isFinite(dom.video.duration) ? dom.video.duration : 0, target = prevTime > 0 ? Math.min(prevTime, Math.max(0, dur - 0.02)) : 0;
    const needSeek = target > 0.0005 && Math.abs((dom.video.currentTime || 0) - target) > 0.0005;
    dom.video.playbackRate = rate; if (state.composeTime === null && lockedCompose !== null) state.composeTime = lockedCompose;
    if (needSeek) {
      seekedListener = () => { dom.video.removeEventListener('seeked', seekedListener); seekedListener = null; requestAnimationFrame(finalize); };
      dom.video.addEventListener('seeked', seekedListener, { once: true }); dom.video.currentTime = target;
    } else requestAnimationFrame(finalize);
  }
  cancelHotSwap = () => cleanup(true);
  dom.video.addEventListener('loadedmetadata', onMeta, { once: true });
  dom.video.src = handle.url; dom.video.load(); updateBufferedBar(); renderHeader();
  toast('当前视频已缓存到本机，后续拖动与重播不再占局域网带宽');
}
async function startBackgroundCache(video) {
  if (!video?.id || !videoCache?.isAvailable()) return;
  const res = await videoCache.cacheVideo(video, { protectedIds: state.video?.id ? [state.video.id] : [], onProgress: (ratio) => { if (state.video?.id !== video.id) return; state.cacheProgress = ratio; updateBufferedBar(); } });
  if (res?.ok && !res.already && state.video?.id === video.id) await hotSwapToLocalCache(video);
}
function syncWaveButton(status = waveform?.status || 'idle') {
  if (!dom.waveBtn) return;
  const loading = state.waveOn && status === 'loading';
  dom.waveBtn.classList.toggle('active', state.waveOn); dom.waveBtn.classList.toggle('loading', loading);
  dom.waveBtn.textContent = loading ? '波形…' : '波形';
  if (!state.waveOn) dom.waveBtn.title = '音频波形已隐藏（点击开启）';
  else if (status === 'too-large') dom.waveBtn.title = '当前片源超过 160MB，已自动跳过整片波形解码以省内存';
  else if (status === 'no-audio') dom.waveBtn.title = '当前片子没有可解码的音轨';
  else if (status === 'error') dom.waveBtn.title = '音频波形加载失败（点击重试）';
  else if (status === 'loading') dom.waveBtn.title = '正在后台提取音频波形…';
  else dom.waveBtn.title = '显示 / 隐藏时间轴音频波形（已缓存在本机）';
}
function getCompareSiblings() {
  if (!state.video) return { others: [], versionMap: new Map() };
  const all = videosIn(state.video.projectId), versionMap = versionOf(all);
  const others = [...all].filter((v) => v.id !== state.video.id).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  return { others, versionMap };
}
function syncCompareButton() {
  if (!dom.compareBtn) return;
  const { others } = getCompareSiblings(), available = Boolean(state.video && others.length > 0);
  dom.compareBtn.hidden = !available; dom.compareBtn.classList.toggle('active', Boolean(available && compare?.active));
}
function videosIn(projectId) { return (state.videos || []).filter((video) => (video.projectId || null) === (projectId || null)); }
function versionOf(videos) {
  const ordered = [...(videos || [])].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const map = new Map(); ordered.forEach((video, index) => map.set(video.id, index + 1)); return map;
}
function projectById(id) { return (state.projects || []).find((project) => project.id === id) || null; }
/* ── 传输条 / 时间轴 / 播放循环 ── */
function initTransport() {
  dom.playBtn.addEventListener('click', togglePlay);
  dom.video.muted = state.muted; syncMuteButton();
  dom.muteBtn.addEventListener('click', toggleMute);
  dom.video.addEventListener('volumechange', () => { state.muted = dom.video.muted; kvStore.set(STORE.mute, state.muted ? 'on' : 'off'); syncMuteButton(); });
  dom.video.addEventListener('click', togglePlay);
  dom.stepBack.addEventListener('click', () => stepFrame(-1)); dom.stepFwd.addEventListener('click', () => stepFrame(1));
  dom.speedBtn.addEventListener('click', cyclePlaybackRate);
  dom.speedBtn.addEventListener('contextmenu', (event) => { event.preventDefault(); setPlaybackRate(1); });
  dom.loopBtn.addEventListener('click', toggleLoopButton);
  dom.loopBtn.addEventListener('contextmenu', (event) => { event.preventDefault(); clearLoop(); });
  dom.helpBtn.addEventListener('click', toggleHelpModal);
  dom.drawToggle.addEventListener('click', () => (state.draw ? exitDrawMode() : enterDrawMode()));
  dom.compareBtn?.addEventListener('click', () => { if (state.draw) exitDrawMode(); compare?.toggle(); });
  dom.danmakuToggle.classList.toggle('active', state.danmakuOn);
  dom.danmakuToggle.addEventListener('click', () => {
    state.danmakuOn = !state.danmakuOn; danmaku.setEnabled(state.danmakuOn); dom.danmakuToggle.classList.toggle('active', state.danmakuOn);
    kvStore.set(STORE.danmaku, state.danmakuOn ? 'on' : 'off'); updateFocus();
  });
  syncWaveButton();
  dom.waveBtn?.addEventListener('click', () => {
    if (state.waveOn && waveform.status === 'error') { waveform.retry(); syncWaveButton(); return; }
    state.waveOn = !state.waveOn; kvStore.set(STORE.wave, state.waveOn ? 'on' : 'off'); waveform.setEnabled(state.waveOn); syncWaveButton();
    if (state.waveOn) { if (waveform.status === 'too-large') toast('当前片源超过 160MB，为省内存已跳过波形解码'); else if (waveform.status === 'no-audio') toast('这支片没有可解码的音轨'); }
  });
  if (dom.timelineFill) dom.timelineFill.style.width = '100%';
  dom.fpsInput.value = state.fps;
  dom.fpsInput.addEventListener('change', () => {
    const next = Math.min(240, Math.max(1, Number(dom.fpsInput.value) || 25));
    applyFps(next, 'manual'); if (state.video) api.patchVideo(state.video.id, { fps: next, fpsSource: 'manual' }).catch(() => {}); toast('帧率已改为手动值');
  });
  dom.snapBtn.addEventListener('click', captureCurrentFrame);
  dom.fullscreenBtn.addEventListener('click', () => { if (document.fullscreenElement) document.exitFullscreen(); else dom.stage.requestFullscreen?.().catch(() => {}); });
  document.addEventListener('fullscreenchange', () => { syncComposerCollapse(); setTimeout(fitVideoWrap, 60); });
}
function initTimeline() {
  let dragging = false, rect = null;
  const seekFromEvent = (event) => { const total = duration(); if (!total) return; const r = rect || dom.timeline.getBoundingClientRect(); seekTo(Math.min(1, Math.max(0, (event.clientX - r.left) / r.width)) * total); };
  dom.timeline.addEventListener('pointerdown', (event) => { if (!state.video) return; dragging = true; rect = dom.timeline.getBoundingClientRect(); dom.timeline.setPointerCapture(event.pointerId); seekFromEvent(event); });
  dom.timeline.addEventListener('pointermove', (event) => { if (dragging) seekFromEvent(event); });
  const stop = () => { if (!dragging) return; dragging = false; rect = null; if (dom.video.paused) updateFocus(); };
  dom.timeline.addEventListener('pointerup', stop); dom.timeline.addEventListener('pointercancel', stop);
}
function onPlay() {
  if (hotSwapping) return;
  document.body.classList.add('is-playing'); dom.pausedBadge.hidden = true; danmaku.showFocus([]); danmaku.setPaused(false);
  state.lastTime = Math.max(0, (dom.video.currentTime || 0) - 0.05);
  resetCursors(); syncPlayIcon(); updateTransport(true); compare?.sync(true); startTick(); maybeDetectFrameRate();
}
function onPause() {
  if (hotSwapping) return;
  stopPreview(); document.body.classList.remove('is-playing'); stopTick(); danmaku.setPaused(true);
  dom.pausedBadge.hidden = Boolean(!state.video || state.draw);
  setTimeout(updateFocus, 50); syncPlayIcon(); syncVideoFrame({ forceTransport: true });
}
function onEnded() {
  if (state.video && state.loop && state.loop.end !== null && !loopSeekPast && state.loop.end >= duration() - 0.1) {
    seekTo(state.loop.start); state.lastTime = Math.max(0, state.loop.start - 0.05); resetCursors(); state.annShown.clear(); danmaku.clearLive();
    dom.video.play().catch(() => onPause()); return;
  }
  onPause();
}
function syncVideoFrame({ forceTransport = false } = {}) {
  if (!state.video || hotSwapping) return;
  const t = dom.video.currentTime || 0;
  annView.render(state.annotations, t); updateTransport(forceTransport); compare?.sync(forceTransport); library.maybeSavePlayingCover();
}
function startTick() { if (!tickRaf && state.video && !dom.video.paused && !document.hidden) tickRaf = requestAnimationFrame(tick); }
function stopTick() { if (!tickRaf) return; cancelAnimationFrame(tickRaf); tickRaf = 0; }
function updateTransport(force = false) {
  if (!state.video) return;
  const t = dom.video.currentTime || 0;
  if (!force && Math.abs(t - state.lastTick) < 0.016) return;
  state.lastTick = t;
  const total = duration() || 1, ratio = Math.min(1, Math.max(0, t / total));
  if (ratio !== state.lastPercent) {
    state.lastPercent = ratio;
    dom.timelineFill.style.transform = `scaleX(${ratio})`; dom.timelineHead.style.left = `${ratio * 100}%`;
    dom.timeline.setAttribute('aria-valuenow', String(Math.round(ratio * 100))); waveform?.setProgress(ratio);
  }
  const tc = timecode(t);
  if (tc !== state.lastTcText) { state.lastTcText = tc; dom.tcNow.textContent = tc; }
  if (state.composerMode === 'frame' && state.composeTime === null && dom.composerTimeText && dom.composerTimeText.textContent !== tc) dom.composerTimeText.textContent = tc;
}
function upperBoundKey(list, key, value) {
  let lo = 0, hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid][key] <= value) lo = mid + 1; else hi = mid; }
  return lo;
}
function resetCursors() {
  const from = state.lastTime <= 0 ? -1 : state.lastTime;
  commentCursor = upperBoundKey(state.comments, 'time', from); annCursor = upperBoundKey(state.annotations, 'start', from); annNeedsPrime = true;
}
function primeActiveAnnotations(t) {
  const anns = state.annotations, idx = upperBoundKey(anns, 'start', t);
  for (let i = idx - 1; i >= 0; i -= 1) {
    const a = anns[i];
    if (t - a.start > MAX_ANN_SPAN + 2) break;
    if (state.annShown.has(a.id) || !(a.start <= t && t <= a.end)) continue;
    const bubble = annotationBubble(a); if (!bubble) continue;
    state.annShown.add(a.id); danmaku.pop(bubble);
  }
}
function tick() {
  tickRaf = 0;
  if (!state.video || dom.video.paused || document.hidden || hotSwapping) return;
  const t = dom.video.currentTime || 0;
  if (state.loop && state.loop.end !== null && !dom.video.seeking && !loopSeekPast) {
    const reachedEnd = t >= state.loop.end - 0.015 && (state.lastTime < state.loop.end + 0.08 || t <= state.loop.end + 0.45);
    if (reachedEnd) {
      seekTo(state.loop.start); state.lastTime = Math.max(0, state.loop.start - 0.05); resetCursors(); state.annShown.clear(); danmaku.clearLive();
      if (state.video && !dom.video.paused && !document.hidden) tickRaf = requestAnimationFrame(tick);
      return;
    }
  }
  if (!dom.video.seeking) {
    if (t < state.lastTime - 0.05) { state.lastTime = t; state.annShown.clear(); resetCursors(); }
    if (t > state.lastTime) {
      const from = state.lastTime <= 0 ? -1 : state.lastTime;
      if (annNeedsPrime) { primeActiveAnnotations(t); annNeedsPrime = false; }
      const comments = state.comments;
      while (commentCursor < comments.length && comments[commentCursor].time <= t) {
        const comment = comments[commentCursor]; commentCursor += 1;
        if (comment.time > from) danmaku.pop(comment);
      }
      const anns = state.annotations;
      while (annCursor < anns.length && anns[annCursor].start <= t) {
        const annotation = anns[annCursor]; annCursor += 1;
        if (state.annShown.has(annotation.id)) continue;
        if (!(annotation.start > from || (annotation.start <= t && t <= annotation.end))) continue;
        const bubble = annotationBubble(annotation); if (!bubble) continue;
        state.annShown.add(annotation.id); danmaku.pop(bubble);
      }
      state.lastTime = t;
    }
  } else state.lastTime = t;
  syncVideoFrame();
  if (state.video && !dom.video.paused && !document.hidden) tickRaf = requestAnimationFrame(tick);
}
function updateFocus() {
  if (!state.video || !dom.video.paused || state.draw) { danmaku.showFocus([]); return; }
  const now = dom.video.currentTime || 0, near = state.comments.filter((c) => Math.abs(c.time - now) <= 1.2);
  for (const annotation of state.annotations) {
    if (!annotationInRange(annotation, now)) continue;
    const bubble = annotationBubble(annotation); if (bubble) near.push(bubble);
  }
  near.sort((a, b) => a.time - b.time); danmaku.showFocus(near);
}
function annotationBubble(annotation) {
  const replies = Array.isArray(annotation.replies) ? annotation.replies : [], note = typeof annotation.note === 'string' ? annotation.note.trim() : '';
  if (!replies.length && !note) return null;
  return { id: annotation.id, kind: 'annotation', time: annotation.start, author: annotation.author, text: note || '（画笔）', replies, color: authorColor(annotation.author) };
}
function annotationInRange(annotation, t) { return t >= annotation.start - 0.05 && t <= Math.max(annotation.end, annotation.start + 1.2); }
function refreshBubble(kind, item, { fromSelf = false } = {}) {
  if (!state.video) return;
  const bubble = kind === 'comment' ? item : annotationBubble(item), live = danmaku.isLive(item.id);
  if (live) danmaku.drop(item.id);
  if (!bubble) return;
  const inRange = kind === 'annotation' && annotationInRange(item, dom.video.currentTime || 0);
  if (live || (fromSelf && inRange)) { if (kind === 'annotation') state.annShown.add(item.id); showNow(bubble); }
}
/* ── 截取当前帧 ── */
function frameNumber(time) { return Math.floor((time || 0) * (state.fps || 25) + 0.01); }
async function captureCurrentFrame() {
  if (!state.video) return;
  const video = dom.video, width = video.videoWidth, height = video.videoHeight;
  if (!width || !height || video.readyState < 2) { toast('画面还没加载好，稍等再截', true); return; }
  const t = video.currentTime || 0, canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext('2d');
  try { ctx.drawImage(video, 0, 0, width, height); } catch { toast('这一帧读不出来', true); return; }
  const scale = width / (dom.videoWrap.clientWidth || width);
  const boxes = layoutDanmaku(dom.videoWrap, danmaku.visibleComments(), { colorOf: (c) => authorColor(c.author), isMine: (c) => c.author === authorName() });
  drawOverlayBoxes(ctx, boxes, scale);
  const visible = state.annotations.filter((a) => t >= a.start - 0.03 && t < a.end);
  if (visible.length) { ctx.save(); ctx.globalAlpha = 0.95; for (const annotation of visible) drawStrokes(ctx, annotation.strokes || [], width, height); ctx.restore(); }
  if (state.draw && pad.strokes.length) drawStrokes(ctx, pad.strokes, width, height);
  const frame = frameNumber(t);
  drawWatermark(ctx, `${timecode(t)} · 第 ${frame} 帧`, scale);
  const stamp = timecode(t).replace(/:/g, '-').replace('.', '_');
  const filename = `${safeFileName(state.video.title)}_${stamp}_第${frame}帧.png`;
  try { await downloadCanvas(canvas, filename); toast(`已截取 ${timecode(t)}（${width}×${height}）`); } catch (err) { toast(err.message || '截图失败', true); }
}
/* ── 时间轴标记 / 标注拖拽 ── */
function renderMarks() {
  if (state.annDrag) { state.marksPending = true; return; }
  state.marksPending = false;
  const total = duration() || 1, nodes = []; let selectedMark = null;
  for (const comment of state.comments) {
    const mark = document.createElement('div'); mark.className = 'mark comment';
    mark.style.left = `${Math.min(100, (comment.time / total) * 100)}%`; nodes.push(mark);
  }
  for (const annotation of state.annotations) {
    const left = Math.min(100, (annotation.start / total) * 100), widthPercent = Math.min(100 - left, ((annotation.end - annotation.start) / total) * 100);
    const mark = h('div', { class: 'mark annotation span', style: { left: `${left}%`, width: `${Math.max(0.4, widthPercent)}%` }, title: `${annotation.author || '匿名'} 的画笔 · 点一下选中后可拖两端改入点/出点` });
    mark.addEventListener('pointerdown', (event) => { if (!state.video || state.draw || event.button > 0) return; event.stopPropagation(); event.preventDefault(); selectAnnotation(annotation.id); jumpTo(annotation.start); });
    if (annotation.id === state.annSelected && !state.draw) {
      mark.classList.add('selected'); mark.append(annHandle(annotation, 'start'), annHandle(annotation, 'end')); selectedMark = mark; continue;
    }
    nodes.push(mark);
  }
  if (selectedMark) nodes.push(selectedMark);
  dom.timelineMarks.replaceChildren(...nodes); heatmap?.update(state.comments, state.annotations, duration());
}
function selectAnnotation(id) { if (state.annSelected === id) return; state.annSelected = id; renderMarks(); }
function annHandle(annotation, which) {
  const handle = h('div', { class: `ann-handle ${which}`, title: which === 'start' ? '拖动修改入点' : '拖动修改出点' });
  handle.addEventListener('pointerdown', (event) => startAnnDrag(event, annotation, which, handle)); return handle;
}
function startAnnDrag(event, annotation, which, handle) {
  if (!state.video || state.draw || state.annDrag || event.button > 0) return;
  event.stopPropagation(); event.preventDefault();
  const total = duration(); if (!total) return;
  timelinePreview?.hide();
  const fps = state.fps || 25, frame = 1 / fps, maxSpan = MAX_ANN_SPAN, orig = { start: annotation.start, end: annotation.end };
  const mark = handle.parentElement, rect = dom.timeline.getBoundingClientRect();
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v)), snap = (t) => Math.round(t * fps) / fps;
  dom.video.pause(); state.annDrag = { id: annotation.id, which }; handle.setPointerCapture(event.pointerId); mark.classList.add('dragging');
  const tip = h('div', { class: 'ann-tip mono' }); dom.timeline.append(tip);
  let subEl = null;
  const paint = () => {
    const left = (annotation.start / total) * 100;
    mark.style.left = `${Math.min(100, left)}%`; mark.style.width = `${Math.max(0.4, Math.min(100 - left, ((annotation.end - annotation.start) / total) * 100))}%`;
    const at = which === 'start' ? annotation.start : annotation.end, frames = Math.max(1, Math.round((annotation.end - annotation.start) * fps));
    tip.textContent = `${which === 'start' ? '入点' : '出点'} ${timecode(at)} · 共 ${frames} 帧`; tip.style.left = `${Math.min(100, (at / total) * 100)}%`;
    if (!subEl || !subEl.isConnected) subEl = dom.list.querySelector(`[data-item-key="annotation:${annotation.id}"] .item-sub`);
    if (subEl) subEl.textContent = `第 ${frames} 帧 · ${timecode(annotation.end)} 结束`;
  };
  const move = (ev) => {
    const raw = clamp((ev.clientX - rect.left) / rect.width, 0, 1) * total;
    if (which === 'start') annotation.start = clamp(snap(raw), Math.max(0, annotation.end - maxSpan), annotation.end - frame);
    else annotation.end = clamp(snap(raw), annotation.start + frame, Math.min(total, annotation.start + maxSpan));
    paint(); seekTo((which === 'start' ? annotation.start : Math.max(annotation.start, annotation.end - frame)) + 0.001);
  };
  const finish = async (ev, cancelled) => {
    handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', onUp); handle.removeEventListener('pointercancel', onCancel);
    if (handle.hasPointerCapture?.(ev.pointerId)) handle.releasePointerCapture(ev.pointerId);
    tip.remove(); state.annDrag = null;
    const changed = Math.abs(annotation.start - orig.start) > 1e-6 || Math.abs(annotation.end - orig.end) > 1e-6;
    if (cancelled || !changed) { Object.assign(annotation, orig); afterRangeChange(); return; }
    afterRangeChange();
    try { const result = await api.setAnnotationRange(annotation.id, annotation.start, annotation.end); applyItemUpdate('annotation', result.annotation); }
    catch (err) { Object.assign(annotation, orig); afterRangeChange(); toast(err.message, true); }
  };
  const onUp = (ev) => finish(ev, false), onCancel = (ev) => finish(ev, true);
  handle.addEventListener('pointermove', move); handle.addEventListener('pointerup', onUp); handle.addEventListener('pointercancel', onCancel); paint();
}
function afterRangeChange() {
  state.annotations.sort((a, b) => a.start - b.start || (a.createdAt || 0) - (b.createdAt || 0));
  resetCursors(); renderMarks(); renderSidebar(); reportView.refresh();
  if (state.video) annView.render(state.annotations, dom.video.currentTime || 0);
  if (dom.video.paused) updateFocus();
}
/* ── 侧栏 ── */
function emptyHint(text) { return h('div', 'list-empty', text); }
function updateCounts() {
  dom.countAll.textContent = String(state.comments.length + state.annotations.length);
  dom.countComment.textContent = String(state.comments.length); dom.countAnnotation.textContent = String(state.annotations.length);
}
function initSidebarResizer() {
  const handle = dom.sidebarResizer; if (!handle) return;
  const MIN_W = 280, MAX_W = 540, DEFAULT_W = 344, maxAllowed = () => Math.max(MIN_W, Math.min(MAX_W, window.innerWidth - 460));
  const applyWidth = (w, persist = false) => {
    const clamped = Math.round(Math.min(maxAllowed(), Math.max(MIN_W, w)));
    document.documentElement.style.setProperty('--sidebar-w', `${clamped}px`);
    if (persist) kvStore.set(STORE.sidebarW, String(clamped));
  };
  const raw = Number(kvStore.get(STORE.sidebarW, '')), saved = Number.isFinite(raw) && raw >= MIN_W && raw <= MAX_W ? raw : 0;
  if (saved) applyWidth(saved, false);
  let dragging = false, lastW = saved || DEFAULT_W;
  window.addEventListener('resize', () => applyWidth(lastW, false));
  handle.addEventListener('pointerdown', (event) => {
    if (mobileListQuery.matches || event.button > 0) return;
    event.preventDefault(); dragging = true; handle.setPointerCapture(event.pointerId);
    handle.classList.add('dragging'); document.body.classList.add('resizing-sidebar');
  });
  handle.addEventListener('pointermove', (event) => { if (!dragging) return; lastW = window.innerWidth - event.clientX; applyWidth(lastW, false); fitVideoWrap(); });
  const stop = () => {
    if (!dragging) return;
    dragging = false; handle.classList.remove('dragging'); document.body.classList.remove('resizing-sidebar'); applyWidth(lastW, true); fitVideoWrap();
  };
  handle.addEventListener('pointerup', stop); handle.addEventListener('pointercancel', stop);
  handle.addEventListener('dblclick', () => { lastW = DEFAULT_W; applyWidth(DEFAULT_W, true); fitVideoWrap(); });
}
function syncMobileListFilter() {
  if (!mobileListQuery.matches || state.tab === 'all') return;
  state.tab = 'all';
  if (dom.tabs) for (const node of dom.tabs.querySelectorAll('.tab')) node.classList.toggle('active', node.dataset.tab === 'all');
  renderSidebar();
}
function renderSidebar() {
  updateCounts(); setAuthorRoster(state.comments, state.annotations);
  if (!state.video) return;
  const tab = mobileListQuery.matches ? 'all' : state.tab, items = [];
  if (tab !== 'annotation') for (const comment of state.comments) items.push({ type: 'comment', time: comment.time, data: comment });
  if (tab !== 'comment') for (const annotation of state.annotations) items.push({ type: 'annotation', time: annotation.start, data: annotation });
  items.sort((a, b) => a.time - b.time);
  if (!items.length) {
    dom.list.replaceChildren(emptyHint(tab === 'annotation' ? '还没有画笔标注。点「画笔」框住一段连续帧，直接在画面上圈重点。' : '还没有弹幕。暂停在任意一帧，下面输入就能发。')); return;
  }
  dom.list.replaceChildren(...items.map((item) => buildSidebarItem(item.type, item.data)));
}
function jumpTo(time) { dom.video.pause(); seekTo(time + 0.001); setTimeout(updateFocus, 80); }
function buildAvatar(name) { return h('span', { class: 'item-avatar', attrs: { 'aria-hidden': 'true' } }, (Array.from(String(name || '').trim())[0] || '匿').toUpperCase()); }
function editedFlag(comment) {
  const at = new Date(comment.editedAt);
  return h('span', { class: 'item-edited', title: Number.isNaN(at.getTime()) ? null : `修改于 ${at.toLocaleString()}` }, '已编辑');
}
function doneFlag() { return h('span', 'item-flag', '已改'); }
function buildEditButton(comment, editing) {
  return h('button', { class: 'item-reply-btn item-edit-btn' + (editing ? ' active' : ''), type: 'button', title: '修改我的这条弹幕', onClick: (event) => { event.stopPropagation(); if (state.editOpen === comment.id) closeEdit(); else openEdit(comment); } }, '编辑');
}
function openEdit(comment) { state.replyOpen = null; state.replyDraft = ''; state.replyFocus = false; state.editOpen = comment.id; state.editDraft = comment.text || ''; state.editFocus = true; renderSidebar(); }
function closeEdit() { state.editOpen = null; state.editDraft = ''; state.editFocus = false; renderSidebar(); }
const REPLY_NOUN = { comment: '弹幕', annotation: '画笔标注' };
const replyKey = (kind, id) => `${kind}:${id}`;
function buildReplyButton(kind, target) {
  const replies = Array.isArray(target.replies) ? target.replies : [];
  return h('button', { class: 'item-reply-btn' + (state.replyOpen === replyKey(kind, target.id) ? ' active' : ''), type: 'button', title: kind === 'comment' ? '在这条弹幕下补充意见，会和它一起出现' : '在这个画笔标注下补充意见', onClick: (event) => { event.stopPropagation(); toggleReply(kind, target.id); } }, replies.length ? `回复 ${replies.length}` : '回复');
}
function buildReplyParts(kind, target) {
  const parts = [];
  if (Array.isArray(target.replies) && target.replies.length) parts.push(buildReplyList(kind, target));
  if (state.replyOpen === replyKey(kind, target.id)) parts.push(buildInlineForm({ mode: 'reply', kind, target }));
  return parts;
}
function buildReplyList(kind, target) {
  return h('div', 'item-replies', target.replies.map((reply) => {
    const row = h('div', { class: 'reply', style: { '--dm-color': authorColor(reply.author) } }, h('span', 'reply-author', reply.author || '匿名'), h('span', 'reply-text', reply.text));
    if (state.author && reply.author === state.author) row.append(h('button', { class: 'reply-del', type: 'button', title: '删除我的这条回复', onClick: (event) => { event.stopPropagation(); removeReply(kind, target, reply); } }, '✕'));
    return row;
  }));
}
function buildInlineForm({ mode, comment = null, kind = '', target = null }) {
  const isEdit = mode === 'edit', form = h('form', { class: isEdit ? 'reply-form edit-form' : 'reply-form', onClick: (event) => event.stopPropagation() });
  const input = isEdit
    ? h('textarea', { class: 'reply-input edit-box', rows: 1, maxLength: 500, autocomplete: 'off', placeholder: '修改弹幕内容，Enter 换行', value: state.editDraft })
    : h('input', { class: 'reply-input', type: 'text', maxLength: 500, autocomplete: 'off', placeholder: `回复 ${target.author || '匿名'}，回车发送`, value: state.replyDraft });
  const setDraft = isEdit ? (v) => { state.editDraft = v; } : (v) => { state.replyDraft = v; };
  const setFocus = isEdit ? (v) => { state.editFocus = v; } : (v) => { state.replyFocus = v; };
  const close = isEdit ? closeEdit : closeReply;
  const fitEditBox = () => { if (!isEdit) return; input.style.height = 'auto'; input.style.height = `${Math.min(160, Math.max(input.scrollHeight, 34))}px`; };
  input.addEventListener('input', () => { setDraft(input.value); fitEditBox(); });
  input.addEventListener('focus', () => setFocus(true)); input.addEventListener('blur', () => setFocus(false));
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Escape') { event.stopPropagation(); close(); return; }
    if (!isEdit || event.key !== 'Enter') return;
    if (event.shiftKey || (!event.ctrlKey && !event.metaKey)) { event.stopPropagation(); return; }
    event.preventDefault(); event.stopPropagation(); form.requestSubmit();
  });
  const send = h('button', { type: 'submit', class: 'btn primary reply-send', title: isEdit ? 'Ctrl 或 ⌘ + Enter' : null }, isEdit ? '保存' : '回复');
  const cancel = h('button', { type: 'button', class: 'btn reply-cancel', onClick: (event) => { event.stopPropagation(); close(); } }, '取消');
  form.append(input, send, cancel);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (isEdit) {
      const text = input.value.trim();
      if (!text) { toast('弹幕内容不能为空', true); return; }
      if (text === comment.text) { closeEdit(); return; }
      input.disabled = true; send.disabled = true;
      try {
        const result = await api.editComment(comment.id, text, state.author);
        state.editOpen = null; state.editDraft = ''; state.editFocus = false; applyItemUpdate('comment', result.comment);
      } catch (err) { input.disabled = false; send.disabled = false; input.focus(); toast(err.message, true); }
      return;
    }
    const text = input.value.trim(); if (!text) return;
    if (!requireName(`先写上你的名字，再回复同事的${REPLY_NOUN[kind]}`)) return;
    input.disabled = true; send.disabled = true;
    try {
      const result = await api.addReply(kind, target.id, { author: authorName(), text });
      state.replyOpen = null; state.replyDraft = ''; state.replyFocus = false; applyItemUpdate(kind, result[kind], { fromSelf: true });
    } catch (err) { input.disabled = false; send.disabled = false; input.focus(); toast(err.message, true); }
  });
  if (isEdit) requestAnimationFrame(() => {
    if (!input.isConnected) return;
    fitEditBox(); if (!state.editFocus) return;
    input.focus(); const end = input.value.length; input.setSelectionRange(end, end);
  });
  else if (state.replyFocus) requestAnimationFrame(() => {
    if (!input.isConnected) return;
    input.focus(); const end = input.value.length; input.setSelectionRange(end, end);
  });
  return form;
}
function toggleReply(kind, id) {
  const key = replyKey(kind, id);
  if (state.replyOpen === key) { closeReply(); return; }
  state.replyOpen = key; state.replyDraft = ''; state.replyFocus = true; state.editOpen = null; state.editDraft = ''; state.editFocus = false; renderSidebar();
}
function closeReply() { state.replyOpen = null; state.replyDraft = ''; state.replyFocus = false; renderSidebar(); }
function dropReplyFor(kind, id) { if (state.replyOpen !== replyKey(kind, id)) return; state.replyOpen = null; state.replyDraft = ''; state.replyFocus = false; }
async function removeReply(kind, target, reply) {
  if (!await dialogs.askConfirm({ title: '删除这条回复？', danger: true, okText: '删除' })) return;
  try { const result = await api.deleteReply(kind, target.id, reply.id, authorName()); applyItemUpdate(kind, result[kind]); } catch (err) { toast(err.message, true); }
}
function buildSidebarItem(type, data) {
  const isAnn = type === 'annotation', done = Boolean(data.done);
  const item = h('div', { class: `item${isAnn ? ' item-annotation' : ''}${done ? ' done' : ''}`, dataset: { itemKey: `${type}:${data.id}` }, style: { '--dm-color': authorColor(data.author) } });
  const head = h('div', 'item-head', buildAvatar(data.author), h('span', 'item-author', data.author || '匿名'), h('span', 'item-time mono', timecode(isAnn ? data.start : data.time)));
  if (!isAnn && data.editedAt) head.append(editedFlag(data));
  if (done) head.append(doneFlag());
  const del = h('button', { class: 'item-del', type: 'button', title: isAnn ? '删除这个标注' : '删除这条弹幕', onClick: (event) => { event.stopPropagation(); if (isAnn) removeAnnotation(data); else removeComment(data); } }, '✕');
  if (!isAnn) {
    const mine = Boolean(state.author) && data.author === state.author, editing = mine && state.editOpen === data.id;
    if (mine) head.append(buildEditButton(data, editing));
    head.append(buildReplyButton('comment', data), del); item.append(head);
    if (editing) item.append(buildInlineForm({ mode: 'edit', comment: data }));
    else item.append(h('p', 'item-text', String(data.text ?? '').replace(/\r\n?/g, '\n').trim()));
    item.append(...buildReplyParts('comment', data));
    item.addEventListener('click', () => jumpTo(data.time));
    return item;
  }
  head.append(buildReplyButton('annotation', data), del);
  const thumb = document.createElement('canvas'), tw = 92, th = 52, dpr = Math.min(window.devicePixelRatio || 1, 2);
  thumb.width = tw * dpr; thumb.height = th * dpr; thumb.style.width = `${tw}px`; thumb.style.height = `${th}px`;
  const ctx = thumb.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); drawStrokes(ctx, data.strokes || [], tw, th);
  const sub = h('p', 'item-sub'), frames = Math.max(1, Math.round((data.end - data.start) * state.fps));
  sub.textContent = `第 ${frames} 帧 · ${timecode(data.end)} 结束`;
  const body = h('div', 'item-body', head, sub, ...buildReplyParts('annotation', data));
  item.append(thumb, body); item.addEventListener('click', () => { selectAnnotation(data.id); jumpTo(data.start); });
  return item;
}
function applyItemUpdate(kind, data, { fromSelf = false } = {}) {
  if (!data?.id) return;
  const list = kind === 'comment' ? state.comments : state.annotations, item = list.find((x) => x.id === data.id);
  if (!item) return;
  if (typeof data.done === 'boolean') item.done = data.done;
  let rangeChanged = false;
  if (kind === 'annotation' && typeof data.start === 'number' && typeof data.end === 'number'
    && state.annDrag?.id !== item.id && (item.start !== data.start || item.end !== data.end)) { item.start = data.start; item.end = data.end; rangeChanged = true; }
  let repliesChanged = false;
  if (Array.isArray(data.replies)) { const keyOf = (arr) => (arr || []).map((r) => r.id).join(','); repliesChanged = keyOf(item.replies) !== keyOf(data.replies); item.replies = data.replies; }
  let textChanged = false;
  if (kind === 'comment' && typeof data.text === 'string' && data.text !== item.text) { item.text = data.text; textChanged = true; }
  if (kind === 'comment' && data.editedAt) item.editedAt = data.editedAt;
  if (rangeChanged) {
    state.annotations.sort((a, b) => a.start - b.start || (a.createdAt || 0) - (b.createdAt || 0));
    resetCursors(); renderMarks(); if (state.video) annView.render(state.annotations, dom.video.currentTime || 0);
  } else if (repliesChanged) heatmap?.update(state.comments, state.annotations, duration());
  renderSidebar(); reportView.refresh();
  if (repliesChanged || textChanged) refreshBubble(kind, item, { fromSelf });
  if (dom.video.paused) updateFocus();
}
async function removeComment(comment) {
  if (!await dialogs.askConfirm({ title: '删除这条弹幕？', danger: true, okText: '删除' })) return;
  try { await api.deleteComment(comment.id); removeCommentLocal(comment.id); } catch (err) { toast(err.message, true); }
}
function removeCommentLocal(id) {
  state.comments = state.comments.filter((c) => c.id !== id); dropReplyFor('comment', id);
  if (state.editOpen === id) { state.editOpen = null; state.editDraft = ''; state.editFocus = false; }
  danmaku.drop(id); resetCursors(); renderSidebar(); renderMarks(); updateFocus(); reportView.refresh();
}
async function removeAnnotation(annotation) {
  if (!await dialogs.askConfirm({ title: '删除这个画笔标注？', danger: true, okText: '删除' })) return;
  try { await api.deleteAnnotation(annotation.id); removeAnnotationLocal(annotation.id); } catch (err) { toast(err.message, true); }
}
function removeAnnotationLocal(id) {
  state.annotations = state.annotations.filter((a) => a.id !== id); if (state.annSelected === id) state.annSelected = null;
  dropReplyFor('annotation', id); danmaku.drop(id); resetCursors(); annView.fit();
  if (state.video) annView.render(state.annotations, dom.video.currentTime || 0);
  renderSidebar(); renderMarks(); updateFocus(); reportView.refresh();
}
/* ── 弹幕输入 ── */
function setComposerMode(mode) {
  const overall = mode === 'overall';
  state.composerMode = overall ? 'overall' : 'frame'; dom.composer?.classList.toggle('is-overall', overall);
  if (dom.composerTime) {
    dom.composerTime.classList.toggle('is-overall', overall); dom.composerTime.classList.toggle('locked', !overall && state.composeTime !== null);
    dom.composerTime.title = overall ? '当前：整体意见（统一记在第 0 帧）· 点此切回当前帧弹幕' : '当前：当前帧弹幕 · 点此切到「整体意见」';
  }
  if (dom.composerTimeText) dom.composerTimeText.textContent = overall ? '整体意见' : timecode(state.composeTime ?? (dom.video.currentTime || 0));
  if (dom.composerInput) dom.composerInput.placeholder = overall ? '对整支片的总体看法，回车发送（记在第 0 帧，点左侧切回当前帧）…' : '在这一帧说点什么，回车发送（点左侧时间码切「整体意见」）…';
  if (dom.composerSubmit) dom.composerSubmit.textContent = overall ? '发整体' : '发弹幕';
  if (dom.composerAutopause) dom.composerAutopause.hidden = overall;
}
function lockComposeTime(time) {
  state.composeTime = time; if (state.composerMode === 'overall') return;
  if (dom.composerTimeText) dom.composerTimeText.textContent = timecode(time);
  dom.composerTime.classList.add('locked'); dom.composerTime.title = '开始输入时的时间点，发出去的弹幕就挂在这一帧 · 点此切到「整体意见」';
}
function renderAutopause() {
  if (!dom.composerAutopause) return;
  const on = state.autopause;
  dom.composerAutopause.setAttribute('aria-pressed', String(on)); dom.composerAutopause.classList.toggle('on', on);
  dom.composerAutopause.title = on ? '打字时自动暂停：开（点击关闭）' : '打字时自动暂停：关（点击开启）';
}
function unlockComposeTime() {
  state.composeTime = null; dom.composerTime.classList.remove('locked');
  if (state.composerMode === 'frame' && dom.composerTimeText) {
    dom.composerTimeText.textContent = timecode(dom.video.currentTime || 0); dom.composerTime.title = '当前：当前帧弹幕 · 点此切到「整体意见」';
  }
}
async function postComment(text, time) {
  const { comment } = await api.addComment(state.video.id, { text, time, author: authorName(), color: authorColor(authorName()) });
  upsertComment(comment); return comment;
}
function initComposer() {
  renderAutopause();
  dom.composerAutopause?.addEventListener('click', () => {
    state.autopause = !state.autopause; kvStore.set(STORE.autopause, state.autopause ? 'on' : 'off');
    renderAutopause(); toast(state.autopause ? '打字时会自动暂停' : '打字时不再自动暂停'); dom.composerInput.focus();
  });
  const begin = () => {
    if (state.composerMode === 'frame' && state.video && state.composeTime === null) {
      lockComposeTime(dom.video.currentTime || 0); if (state.autopause && !dom.video.paused) dom.video.pause();
    }
  };
  dom.composerTime.addEventListener('click', () => { setComposerMode(state.composerMode === 'overall' ? 'frame' : 'overall'); dom.composerInput.focus(); });
  dom.composerInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === 'Escape' || event.key === 'Tab') return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key.length === 1 || event.key === 'Process') begin();
  });
  dom.composerInput.addEventListener('compositionstart', begin);
  dom.composerInput.addEventListener('paste', begin);
  dom.composerInput.addEventListener('input', () => { if (dom.composerInput.value) begin(); else unlockComposeTime(); });
  dom.composer.addEventListener('submit', async (event) => {
    event.preventDefault(); if (!state.video) return;
    const isOverall = state.composerMode === 'overall';
    if (!requireName(isOverall ? '发整体意见前先写个名字' : '发弹幕前先写个名字')) return;
    const text = dom.composerInput.value.trim(); if (!text) { dom.composerInput.focus(); return; }
    const time = isOverall ? 0 : (state.composeTime ?? (dom.video.currentTime || 0));
    dom.composerInput.value = ''; unlockComposeTime();
    try {
      const comment = await postComment(text, time);
      if (isOverall) { if ((dom.video.currentTime || 0) <= 3) showNow(comment); else toast('整体意见已记在第 0 帧'); } else showNow(comment);
      collapseComposer();
    } catch (err) { dom.composerInput.value = text; if (!isOverall) lockComposeTime(time); toast(err.message, true); }
  });
  dom.composerReveal.addEventListener('click', () => expandComposer({ focusInput: true }));
  dom.composerCollapse.addEventListener('click', () => collapseComposer());
}
function upsertComment(comment, { live = false } = {}) {
  if (state.comments.some((c) => c.id === comment.id)) { reportView.refresh(); return; }
  if (!Array.isArray(comment.replies)) comment.replies = [];
  state.comments.push(comment); state.comments.sort((a, b) => a.time - b.time || (a.createdAt || 0) - (b.createdAt || 0));
  resetCursors(); renderSidebar(); renderMarks(); reportView.refresh();
  if (live) { const gap = (dom.video.currentTime || 0) - comment.time; if (gap >= -0.05 && gap <= 3) showNow(comment); }
  if (dom.video.paused) updateFocus();
}
function showNow(comment) {
  if (!state.video || state.draw) return;
  danmaku.setPaused(dom.video.paused); danmaku.pop(comment); if (dom.video.paused) updateFocus();
}
function upsertAnnotation(annotation) {
  if (state.annotations.some((a) => a.id === annotation.id)) { reportView.refresh(); return; }
  if (!Array.isArray(annotation.replies)) annotation.replies = [];
  state.annotations.push(annotation); state.annotations.sort((a, b) => a.start - b.start || (a.createdAt || 0) - (b.createdAt || 0));
  resetCursors(); if (state.video) annView.render(state.annotations, dom.video.currentTime || 0);
  renderSidebar(); renderMarks(); reportView.refresh(); if (dom.video.paused) updateFocus();
}
async function toggleDone(kind, id, done) {
  const list = kind === 'comment' ? state.comments : state.annotations, item = list.find((x) => x.id === id); if (!item) return;
  const previous = Boolean(item.done); item.done = done; renderSidebar(); reportView.refresh();
  try { if (kind === 'comment') await api.setCommentDone(id, done); else await api.setAnnotationDone(id, done); }
  catch (err) { item.done = previous; renderSidebar(); reportView.refresh(); toast(err.message, true); }
}
/* ── 画笔 ── */
function initDrawToolbar() {
  state.color = DRAW_COLORS[0];
  dom.swatches.replaceChildren(...DRAW_COLORS.map((color, index) => h('button', { type: 'button', class: 'swatch' + (color === state.color ? ' on' : ''), title: `画笔颜色 ${color}`, style: { '--sw': color }, onClick: () => { state.color = color; pad.setColor(color); for (const node of dom.swatches.children) node.classList.toggle('on', node === dom.swatches.children[index]); } })));
  for (const button of document.querySelectorAll('[data-nudge]')) button.addEventListener('click', () => { const [which, dir] = button.dataset.nudge.split(':'); nudgeEndpoint(which, Number(dir)); });
  dom.markIn.addEventListener('click', () => setEndpoint('start')); dom.markOut.addEventListener('click', () => setEndpoint('end'));
  dom.previewRange.addEventListener('click', previewRange); dom.drawUndo.addEventListener('click', () => pad.undo());
  dom.drawClear.addEventListener('click', () => pad.clear()); dom.drawCancel.addEventListener('click', () => exitDrawMode());
  dom.drawSave.addEventListener('click', saveAnnotation);
}
function enterDrawMode() {
  if (!state.video) return;
  if (compare?.active) compare.close();
  stopPreview();
  const total = duration(); if (!total) { toast('等视频加载完再标'); return; }
  if (!composerExpanded) expandComposer();
  dom.video.pause();
  const start = Math.min(dom.video.currentTime || 0, Math.max(0, total - 0.05)), span = 6 / (state.fps || 25);
  state.draw = { start, end: Math.min(total, start + span) };
  if (state.draw.end - state.draw.start < 1 / state.fps) state.draw.end = Math.min(total, state.draw.start + 2 / state.fps);
  dom.pausedBadge.hidden = true; dom.drawToolbar.hidden = false; dom.drawToggle.classList.add('active'); dom.videoWrap.classList.add('drawing');
  pad.setColor(state.color); pad.setEnabled(true); pad.reset(); refreshDrawButtons();
  seekTo(state.draw.start); updateRangeUI(); renderMarks(); danmaku.showFocus([]); toast('框好帧区间，直接在画面上圈'); fitVideoWrap();
}
function exitDrawMode() {
  stopPreview(); state.draw = null; renderMarks();
  dom.drawToolbar.hidden = true; dom.drawToggle.classList.remove('active'); dom.videoWrap.classList.remove('drawing');
  pad.setEnabled(false); pad.reset(); refreshDrawButtons(); annView.fit();
  if (state.video) annView.render(state.annotations, dom.video.currentTime || 0);
  dom.pausedBadge.hidden = !dom.video.paused; syncComposerCollapse(); fitVideoWrap();
}
function refreshDrawButtons() {
  const has = pad.strokes.length > 0;
  dom.drawUndo.disabled = !has; dom.drawClear.disabled = !has; dom.drawSave.disabled = !has;
}
function clampEndpoint(which, value) {
  const total = duration(), minGap = 1 / (state.fps || 25);
  if (which === 'start') state.draw.start = Math.max(0, Math.min(state.draw.end - minGap, value));
  else state.draw.end = Math.min(total, Math.max(state.draw.start + minGap, value));
  updateRangeUI();
}
function nudgeEndpoint(which, direction) {
  if (!state.draw) return;
  const current = which === 'start' ? state.draw.start : state.draw.end;
  clampEndpoint(which, current + direction / (state.fps || 25));
  seekTo(which === 'start' ? state.draw.start : state.draw.end); dom.video.pause();
}
function setEndpoint(which) {
  if (!state.draw) return;
  clampEndpoint(which, dom.video.currentTime || 0);
  toast(which === 'start' ? '已把当前这一帧设为入点' : '已把当前这一帧设为出点');
}
function updateRangeUI() {
  if (!state.draw) return;
  const { start, end } = state.draw, fps = state.fps || 25, frames = Math.max(1, Math.round((end - start) * fps));
  dom.rangeIn.textContent = timecode(start); dom.rangeOut.textContent = timecode(end);
  dom.rangeSummary.textContent = `${frames} 帧 · ${(end - start).toFixed(2)}s · ${fps}fps`;
}
function previewRange() {
  if (!state.draw) return;
  stopPreview();
  const { start, end } = state.draw;
  seekTo(start); dom.video.play().catch(() => {});
  let raf = 0, stopped = false;
  const finish = () => {
    if (stopped) return;
    stopped = true;
    if (raf) cancelAnimationFrame(raf); raf = 0;
    dom.video.removeEventListener('pause', finish);
    if (stopPreviewFn === stop) stopPreviewFn = null;
  };
  const check = () => {
    if (stopped) return;
    if (!state.draw) { finish(); return; }
    if ((dom.video.currentTime || 0) >= end) { dom.video.pause(); finish(); return; }
    if (dom.video.paused) { finish(); return; }
    raf = requestAnimationFrame(check);
  };
  const stop = () => finish();
  stopPreviewFn = stop;
  dom.video.addEventListener('pause', finish);
  raf = requestAnimationFrame(check);
}
async function saveAnnotation() {
  if (!state.draw || !state.video) return;
  if (!requireName('标注要署名才能保存，视频下方工具栏里就能填')) return;
  const strokes = pad.strokes; if (!strokes.length) { toast('先画两笔再保存'); return; }
  const payload = { start: state.draw.start, end: state.draw.end, author: authorName(), color: state.color, strokes: strokes.map((stroke) => ({ color: stroke.color, width: stroke.width, points: stroke.points.map(([x, y]) => [Number(x.toFixed(4)), Number(y.toFixed(4))]) })) };
  const keepStart = state.draw.start;
  try { const { annotation } = await api.addAnnotation(state.video.id, payload); upsertAnnotation(annotation); exitDrawMode(); seekTo(keepStart); toast('标注已保存'); }
  catch (err) { toast(err.message, true); }
}
/* ── 在线观众 / 实时同步 ── */
function initPresence() { dom.presence.hidden = true; }
function setPresence(data) {
  state.presence = typeof data === 'number'
    ? { count: Number(data) || 0, viewers: [], anon: 0 }
    : { count: Number(data?.count) || 0, viewers: Array.isArray(data?.viewers) ? data.viewers.filter(Boolean) : [], anon: Number(data?.anon) || 0 };
  renderPresence();
}
function renderPresence() {
  dom.presence.hidden = !state.video;
  const { count = 0, viewers = [], anon = 0 } = state.presence || {};
  dom.presenceCount.textContent = String(count); dom.presence.removeAttribute('title');
  const roster = dom.presenceRoster; if (!roster) return;
  const me = state.author, ordered = me && viewers.includes(me) ? [me, ...viewers.filter((name) => name !== me)] : [...viewers];
  if (!ordered.length && anon <= 0) { roster.replaceChildren(); roster.hidden = true; return; }
  roster.hidden = false;
  const head = h('div', 'presence-popover-head', h('span', null, '正在观看'), h('span', 'presence-popover-total', `${count} 人`));
  const list = h('div', 'presence-list');
  for (const name of ordered) {
    const avatar = h('span', { class: 'presence-avatar' + (name === me ? ' is-me' : ''), attrs: { 'aria-hidden': 'true' } }, (Array.from(String(name).trim())[0] || '匿').toUpperCase());
    avatar.style.setProperty('--role-color', authorColor(name));
    const item = h('div', 'presence-item' + (name === me ? ' is-me' : ''), avatar, h('span', 'presence-name', name));
    if (name === me) item.append(h('span', 'presence-me-tag', '我'));
    list.append(item);
  }
  if (anon > 0) {
    const item = h('div', 'presence-item is-anon', h('span', { class: 'presence-avatar is-anon', attrs: { 'aria-hidden': 'true' } }, '匿'), h('span', 'presence-name', '未署名观众'));
    if (anon > 1) item.append(h('span', 'presence-anon-count', `×${anon}`));
    list.append(item);
  }
  roster.replaceChildren(head, list);
}
function connectEvents(videoId) {
  state.es?.close();
  const params = new URLSearchParams({ video: videoId || '' }); if (state.author) params.set('author', state.author);
  const es = new EventSource(`/api/events?${params}`); state.es = es;
  const on = (name, handler) => es.addEventListener(name, (event) => { let data; try { data = JSON.parse(event.data); } catch { return; } handler(data); });
  on('hello', (data) => setPresence(data));
  on('presence', (data) => { if (data.videoId === state.video?.id) setPresence(data); });
  on('comment:new', (data) => { if (data.comment?.videoId === state.video?.id) upsertComment(data.comment, { live: true }); });
  on('comment:removed', (data) => { if (data.videoId === state.video?.id) removeCommentLocal(data.commentId); });
  on('annotation:new', (data) => { if (data.annotation?.videoId === state.video?.id) upsertAnnotation(data.annotation); });
  on('comment:updated', (data) => applyItemUpdate('comment', data.comment));
  on('annotation:updated', (data) => { applyItemUpdate('annotation', data.annotation); if (state.video) annView.render(state.annotations, dom.video.currentTime || 0); });
  on('annotation:removed', (data) => { if (data.videoId === state.video?.id) removeAnnotationLocal(data.annotationId); });
  on('video:added', () => refreshVideos());
  on('video:updated', (data) => applyVideoUpdate(data.video));
  on('media:ready', (data) => {
    if (!state.video || data.videoId !== state.video.id) return;
    if (data.kind === 'waveform') waveform?.onServerReady?.(state.video);
    else if (data.kind === 'thumbs') timelinePreview?.onServerReady?.(state.video);
  });
  on('video:removed', (data) => {
    library.forgetCover(data.videoId); videoCache?.remove(data.videoId); refreshVideos();
    if (state.video?.id === data.videoId) { toast('这支片被上传者删掉了'); go('/'); }
  });
  on('projects:changed', () => refreshVideos());
  on('uploaders:changed', (data) => { if (state.personalUploader === data.from) state.personalUploader = null; refreshVideos(); });
  es.addEventListener('error', () => {
    if (es.readyState === EventSource.CLOSED && state.es === es) setTimeout(() => { if (state.es !== es) return; connectEvents(state.video?.id); }, 3000);
  });
}
/* ── 片库数据 / SSE 更新 ── */
function applyVideoUpdate(video) {
  if (!video?.id) return;
  const own = (key) => Object.prototype.hasOwnProperty.call(video, key);
  const index = state.videos.findIndex((v) => v.id === video.id);
  if (index >= 0) {
    const next = { ...state.videos[index] };
    for (const key of ['title', 'duration', 'fps', 'fpsSource', 'hasCover']) if (own(key)) next[key] = video[key];
    if (own('projectId')) next.projectId = video.projectId || null;
    state.videos[index] = next;
  }
  if (state.video?.id === video.id) {
    const cur = state.video;
    if (own('title') && video.title !== undefined) cur.title = video.title;
    if (own('duration') && video.duration !== undefined) { cur.duration = video.duration; dom.tcTotal.textContent = timecode(video.duration || 0); }
    if (own('hasCover')) cur.hasCover = video.hasCover;
    if (own('fps')) cur.fps = video.fps;
    if (own('fpsSource')) cur.fpsSource = video.fpsSource;
    if (own('projectId')) { cur.projectId = video.projectId || null; setDocumentTitle(projectById(cur.projectId)?.name || ''); }
    const incomingFps = own('fps') ? video.fps : cur.fps;
    if (Number.isFinite(Number(incomingFps))) {
      const incomingSource = own('fpsSource') ? video.fpsSource : cur.fpsSource, manualIncoming = incomingSource === 'manual';
      if ((manualIncoming && state.fpsSource !== 'manual') || (state.fpsSource === 'default' && Number(incomingFps) !== state.fps)
        || (manualIncoming && state.fpsSource === 'manual' && Number(incomingFps) !== state.fps)) applyFps(Number(incomingFps), manualIncoming ? 'manual' : (incomingSource || 'auto'));
    }
    renderHeader(); reportView.refresh();
  }
  if (!state.video) library.renderLibraryView();
  syncCompareButton(); compare?.refreshOptions();
}
function refreshVideos({ force = false } = {}) {
  if (!force) {
    if (refreshInFlight) return refreshInFlight;
    if (refreshLastAt && Date.now() - refreshLastAt < 150) return refreshLastPromise;
  }
  const epoch = ++refreshEpoch;
  const run = (async () => {
    try {
      const [videos, projects] = await Promise.all([api.listVideos(), api.listProjects()]);
      if (epoch !== refreshEpoch) return;
      state.videos = videos.videos || []; state.projects = projects.projects || []; state.uncategorized = projects.uncategorized || null;
      refreshLastAt = Date.now();
      if (!state.video) library.renderLibraryView();
      library.fillUploadProjectSelect(); syncCompareButton(); compare?.refreshOptions();
    } catch {
      if (epoch !== refreshEpoch) return;
      toast('刷新列表失败，网络好像抖了一下，当前内容先保留', true);
    }
  })();
  const tracked = run.finally(() => { if (refreshInFlight === tracked) refreshInFlight = null; });
  refreshInFlight = tracked; refreshLastPromise = tracked; return tracked;
}
/* ── 弹窗 / 拖拽上传 ── */
function initModals() {
  document.querySelector('.brand')?.addEventListener('click', (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault(); go('/');
  });
  dom.libraryOpen.addEventListener('click', () => go('/'));
  dom.homeOpen.addEventListener('click', () => { if (state.video) go(state.video.projectId ? `/p/${state.video.projectId}` : '/p/uncategorized'); else go('/'); });
  dom.projectNew.addEventListener('click', () => library.createProjectPrompt());
  dom.uploadOpen.addEventListener('click', () => library.openUpload());
  dom.reportOpen.addEventListener('click', () => reportView.open());
  for (const button of document.querySelectorAll('[data-close-modal]')) {
    const modal = button.closest('.modal'); if (!modal || modal === dom.uploadModal || modal === dom.dialogModal) continue;
    button.addEventListener('click', () => { if (modal === dom.noticeModal) notice?.dismiss(); else if (modal === dom.reportModal) reportView.close(); else modal.hidden = true; });
  }
  for (const modal of document.querySelectorAll('.modal')) {
    if (modal === dom.uploadModal || modal === dom.dialogModal) continue;
    modal.addEventListener('click', (event) => {
      if (event.target !== modal) return;
      if (modal === dom.noticeModal) notice?.dismiss(); else if (modal === dom.reportModal) reportView.close(); else modal.hidden = true;
    });
  }
  for (const tab of dom.tabs.querySelectorAll('.tab')) tab.addEventListener('click', () => {
    if (mobileListQuery.matches) { syncMobileListFilter(); return; }
    state.tab = tab.dataset.tab;
    for (const node of dom.tabs.querySelectorAll('.tab')) node.classList.toggle('active', node === tab);
    renderSidebar();
  });
  document.addEventListener('pointerdown', (event) => {
    if (!state.replyOpen || state.replyDraft.trim()) return;
    if (event.target.closest('.reply-form, .item-reply-btn, .edit-form')) return;
    closeReply();
  });
}
function initDrop() {
  let depth = 0, fileDrag = false, hideTimer = 0;
  const hint = (on) => { clearTimeout(hideTimer); if (!on) { depth = 0; fileDrag = false; } document.body.classList.toggle('dragging', on); };
  const scheduleHide = () => { clearTimeout(hideTimer); hideTimer = setTimeout(() => hint(false), 150); };
  const hasFiles = (event) => { const types = event.dataTransfer?.types; return types ? Array.from(types).includes('Files') : false; };
  window.addEventListener('dragenter', (event) => { if (!hasFiles(event)) return; clearTimeout(hideTimer); fileDrag = true; depth += 1; hint(true); }, true);
  window.addEventListener('dragover', (event) => { if (!fileDrag) return; event.preventDefault(); clearTimeout(hideTimer); if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'; }, true);
  window.addEventListener('dragleave', (event) => { if (!fileDrag) return; depth -= 1; if (depth <= 0 || event.relatedTarget === null) scheduleHide(); }, true);
  window.addEventListener('drop', (event) => {
    if (!fileDrag) return;
    hint(false); event.preventDefault();
    const file = event.dataTransfer?.files?.[0]; if (!file) return;
    if (dom.uploadModal.hidden) { library.openUpload({ initialFile: file }); return; }
    try { const dt = new DataTransfer(); dt.items.add(file); dom.fileInput.files = dt.files; dom.fileInput.dispatchEvent(new Event('change')); }
    catch { library.dismissUpload(); library.openUpload({ initialFile: file }); }
  }, true);
  window.addEventListener('dragend', () => hint(false), true);
  window.addEventListener('blur', () => hint(false));
  document.addEventListener('visibilitychange', () => { if (document.hidden) hint(false); });
  document.addEventListener('pointerdown', () => { if (document.body.classList.contains('dragging')) hint(false); }, true);
}
/* ── 快捷键 / 提示 ── */
function initKeyboard() {
  window.addEventListener('keydown', (event) => {
    const active = document.activeElement, typing = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable);
    if (event.key === 'Escape') {
      if (event.isComposing) return;
      if (dialogs.closeTop()) return;
      if (dom.noticeModal && !dom.noticeModal.hidden) { notice?.dismiss(); return; }
      if (dom.helpModal && !dom.helpModal.hidden) { dom.helpModal.hidden = true; return; }
      if (dom.reportModal && !dom.reportModal.hidden) { reportView?.close(); return; }
      if (dom.uploadModal && !dom.uploadModal.hidden) { library.dismissUpload(); return; }
      if (dom.guideMenu && !dom.guideMenu.hidden) { closeGuideMenu(); return; }
      if (state.draw) { exitDrawMode(); return; }
      if (state.annSelected) { selectAnnotation(null); return; }
      if (compare?.active) { compare.close(); return; }
      if (typing) active.blur();
      return;
    }
    if (typing || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === '?' || event.key === '？') { event.preventDefault(); toggleHelpModal(); return; }
    if (!state.video) return;
    switch (event.key) {
      case ' ': case 'k': case 'K': event.preventDefault(); togglePlay(); break;
      case 'j': case 'J': event.preventDefault(); stepPlaybackRate(-1); break;
      case 'l': case 'L': event.preventDefault(); stepPlaybackRate(1); break;
      case 'i': case 'I': event.preventDefault(); setLoopPoint('start'); break;
      case 'o': case 'O': event.preventDefault(); setLoopPoint('end'); break;
      case 'c': case 'C': clearLoop(); break;
      case '[': case '【': event.preventDefault(); jumpTodo(-1); break;
      case ']': case '】': event.preventDefault(); jumpTodo(1); break;
      case 'ArrowLeft': event.preventDefault(); if (event.shiftKey) seekTo((dom.video.currentTime || 0) - 1); else stepFrame(-1); break;
      case 'ArrowRight': event.preventDefault(); if (event.shiftKey) seekTo((dom.video.currentTime || 0) + 1); else stepFrame(1); break;
      case 'd': case 'D': state.draw ? exitDrawMode() : enterDrawMode(); break;
      case 'a': case 'A': setEndpoint('start'); break;
      case 'b': case 'B': setEndpoint('end'); break;
      case 'z': case 'Z': if (state.draw) pad.undo(); break;
      case 'f': case 'F': dom.fullscreenBtn.click(); break;
      case 'm': case 'M': toggleMute(); break;
      case 's': case 'S': captureCurrentFrame(); break;
      case 'g': case 'G': cycleGuideMode(); break;
      default: break;
    }
  });
}
function toast(message, isError = false) {
  dom.toast.textContent = message; dom.toast.classList.toggle('err', isError); dom.toast.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { dom.toast.hidden = true; }, isError ? 4200 : 2400);
}
boot();
