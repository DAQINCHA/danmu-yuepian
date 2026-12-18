/**
 * 同项目多版本对比仪（第 7 期，零后端改动）：
 *  · 复用主 <video> 为 Master，所有播放/倍速/逐帧/A-B循环/时间轴天然同步；
 *  · 内置第二路 <video> 为 Slave，支持 wipe（卷帘）/ split（并排）/ diff（像素差值+增益）；
 *  · 支持 ± 逐帧时间偏移微调，以及一键切换听当前版/对照版声音。
 */
export function createCompareController({
  frame, videoWrap, masterVideo, layer, slaveVideo, handle, leftBadge, rightBadge,
  toolbar, selectEl, modeButtons, boostBtn, audioBtn, offsetLabel, offsetBackBtn,
  offsetFwdBtn, closeBtn, getSiblings, getCurrentVideo, getFps, resolveVideoUrl,
  onLayoutChange, onActiveChange, notify,
}) {
  let active = false;
  let mode = 'wipe'; // 'wipe' | 'split' | 'diff'
  let splitPct = 50;
  let boost = false;
  let listenSlave = false;
  let offsetFrames = 0;
  let targetVideo = null;
  let dragging = false;
  let lastHardSync = 0;
  let slaveBlobHandle = null;
  let slaveLoadEpoch = 0;
  const on = (node, type, fn, opts) => node?.addEventListener(type, fn, opts);
  const fps = () => getFps?.() || 25;
  function releaseSlaveBlob() {
    if (!slaveBlobHandle) return;
    slaveBlobHandle.revoke();
    slaveBlobHandle = null;
  }
  function versionLabel(video, versionMap) { const v = video && versionMap.get(video.id); return v ? `v${v}` : ''; }
  function targetTimeFor(masterTime) {
    const raw = (masterTime || 0) + offsetFrames / fps();
    const dur = Number.isFinite(slaveVideo.duration) && slaveVideo.duration > 0 ? slaveVideo.duration : null;
    return dur !== null ? Math.min(Math.max(0, raw), Math.max(0, dur - 0.001)) : Math.max(0, raw);
  }
  function updateAudioBtn() {
    if (!audioBtn) return;
    audioBtn.textContent = listenSlave ? '声音：对照版' : '声音：当前版';
    audioBtn.classList.toggle('active', listenSlave);
  }
  function applyAudioRouting() {
    if (!active) {
      slaveVideo.muted = true;
      return;
    }
    // 用 volume=0 暂静主视频而不改 muted，避免触发 app.js 把全局静音偏好存成 on
    if (listenSlave) { slaveVideo.muted = masterVideo.muted; masterVideo.volume = 0; slaveVideo.volume = 1; }
    else { masterVideo.volume = 1; slaveVideo.muted = true; }
    updateAudioBtn();
  }
  function restoreAudio() {
    listenSlave = false;
    masterVideo.volume = 1;
    slaveVideo.muted = true;
    updateAudioBtn();
  }
  function updateOffsetUI() {
    if (!offsetLabel) return;
    offsetLabel.textContent = offsetFrames === 0 ? '0 帧' : `${offsetFrames > 0 ? '+' : ''}${offsetFrames} 帧`;
    offsetLabel.classList.toggle('shifted', offsetFrames !== 0);
  }
  function applyWipeVisual() {
    const p = Math.min(97, Math.max(3, splitPct));
    splitPct = p;
    if (handle) handle.style.left = `${p}%`;
    slaveVideo.style.clipPath = mode === 'wipe' ? `inset(0 ${100 - p}% 0 0)` : '';
  }
  function syncModeUI() {
    if (!layer || !frame || !videoWrap) return;
    layer.dataset.mode = mode;
    videoWrap.classList.toggle('compare-on', active);
    for (const kind of ['wipe', 'split', 'diff']) videoWrap.classList.toggle(`compare-${kind}`, active && mode === kind);
    videoWrap.classList.toggle('compare-boost', active && mode === 'diff' && boost);
    frame.classList.toggle('compare-split', active && mode === 'split');
    if (handle) handle.hidden = !active || mode !== 'wipe';
    if (boostBtn) { boostBtn.hidden = mode !== 'diff'; boostBtn.classList.toggle('active', boost); }
    for (const btn of modeButtons) btn.classList.toggle('active', btn.dataset.compareMode === mode);
    applyWipeVisual();
  }
  function syncBadges() {
    const { versionMap } = getSiblings();
    const label = (video, fallback, prefix) => (video
      ? `${prefix} ${versionLabel(video, versionMap)}${video.title ? ` · ${video.title}` : ''}`
      : fallback);
    if (leftBadge) leftBadge.textContent = label(targetVideo, '对照版', '对照');
    if (rightBadge) rightBadge.textContent = label(getCurrentVideo(), '当前版', '当前');
  }
  function fillSelect() {
    if (!selectEl) return;
    const { others, versionMap } = getSiblings();
    selectEl.replaceChildren(...others.map((video) => {
      const opt = document.createElement('option'); opt.value = video.id;
      const ver = versionLabel(video, versionMap);
      opt.textContent = `${ver ? `${ver} · ` : ''}${video.title || video.filename || '未命名'}`;
      return opt;
    }));
    if (targetVideo && others.some((v) => v.id === targetVideo.id)) selectEl.value = targetVideo.id;
  }
  async function loadSlave(video) {
    const epoch = ++slaveLoadEpoch;
    releaseSlaveBlob();
    targetVideo = video;
    offsetFrames = 0;
    updateOffsetUI();
    syncBadges();
    if (!video) return;
    let src = `/api/videos/${video.id}/file`;
    if (resolveVideoUrl) {
      try {
        const handle = await resolveVideoUrl(video);
        if (epoch !== slaveLoadEpoch || !active || targetVideo?.id !== video.id) {
          handle?.revoke();
          return;
        }
        if (handle?.url) {
          slaveBlobHandle = handle;
          src = handle.url;
        }
      } catch {}
    }
    slaveVideo.src = src;
    slaveVideo.load();
    slaveVideo.playbackRate = masterVideo.playbackRate || 1;
    applyAudioRouting();
    slaveVideo.addEventListener('loadedmetadata', () => {
      sync(true);
      if (!masterVideo.paused) slaveVideo.play().catch(() => {});
    }, { once: true });
  }
  function sync(force = false) {
    if (!active || !targetVideo || slaveVideo.readyState < 1) return;
    const rate = masterVideo.playbackRate || 1;
    if (Math.abs(slaveVideo.playbackRate - rate) > 0.005) slaveVideo.playbackRate = rate;
    const target = targetTimeFor(masterVideo.currentTime);
    const drift = Math.abs((slaveVideo.currentTime || 0) - target);
    const seek = (time) => { try { slaveVideo.currentTime = time; } catch { /* 元数据尚未就绪 */ } };
    if (masterVideo.paused) {
      if (!slaveVideo.paused) slaveVideo.pause();
      if (force || drift > 0.012) seek(target);
      return;
    }
    // 播放态：漂移超过 90ms 才纠正，避免频繁 seek 导致卡顿
    const now = performance.now();
    if (force || (drift > 0.09 && now - lastHardSync > 220)) {
      lastHardSync = now;
      seek(target);
    }
    if (slaveVideo.paused && target < (slaveVideo.duration || Infinity) - 0.04) {
      slaveVideo.play().catch(() => {});
    }
  }
  function pickDefaultTarget(others, cur) {
    if (!others.length) return null;
    // 默认选当前版本之前最近的一版（例如看 v2 就拿 v1 来比）；若当前就是最早版则选下一版
    const older = others.filter((v) => v.createdAt <= cur.createdAt);
    return older.length ? older[older.length - 1] : others[0];
  }
  function open(preferredId) {
    const cur = getCurrentVideo();
    if (!cur) return false;
    const { others } = getSiblings();
    if (!others.length) {
      notify?.('当前项目里只有这一支片子，上传新版本后就能对比');
      return false;
    }
    const picked = (preferredId && others.find((v) => v.id === preferredId)) || pickDefaultTarget(others, cur);
    if (!picked) return false;
    active = true;
    layer.hidden = false; toolbar.hidden = false;
    fillSelect();
    loadSlave(picked);
    if (selectEl) selectEl.value = picked.id;
    syncModeUI();
    onActiveChange?.(true);
    onLayoutChange?.();
    return true;
  }
  function close() {
    if (!active) return;
    slaveLoadEpoch += 1;
    releaseSlaveBlob();
    active = false;
    targetVideo = null;
    offsetFrames = 0;
    restoreAudio();
    slaveVideo.pause(); slaveVideo.removeAttribute('src'); slaveVideo.load();
    layer.hidden = true; toolbar.hidden = true;
    syncModeUI();
    onActiveChange?.(false);
    onLayoutChange?.();
  }
  function setMode(next) {
    if (!['wipe', 'split', 'diff'].includes(next) || mode === next) return;
    mode = next; syncModeUI(); onLayoutChange?.(); sync(true);
  }
  function nudgeOffset(delta) {
    if (!active) return;
    offsetFrames = Math.max(-600, Math.min(600, offsetFrames + delta));
    updateOffsetUI(); sync(true);
  }
  // ── 卷帘拉杆拖拽 ──
  if (handle && videoWrap) {
    const updateFromClientX = (clientX) => {
      const rect = videoWrap.getBoundingClientRect();
      if (rect.width < 20) return;
      splitPct = ((clientX - rect.left) / rect.width) * 100;
      applyWipeVisual();
    };
    on(handle, 'pointerdown', (event) => {
      if (!active || mode !== 'wipe') return;
      event.stopPropagation(); event.preventDefault();
      dragging = true;
      handle.setPointerCapture(event.pointerId);
      updateFromClientX(event.clientX);
    });
    on(handle, 'pointermove', (event) => { if (dragging) updateFromClientX(event.clientX); });
    const stopDrag = () => { dragging = false; };
    on(handle, 'pointerup', stopDrag); on(handle, 'pointercancel', stopDrag);
    on(handle, 'dblclick', (event) => { event.stopPropagation(); splitPct = 50; applyWipeVisual(); });
  }
  // ── 工具栏控件绑定 ──
  for (const btn of modeButtons) on(btn, 'click', () => setMode(btn.dataset.compareMode));
  on(selectEl, 'change', () => {
    const { others } = getSiblings();
    const found = others.find((v) => v.id === selectEl.value);
    if (found) loadSlave(found);
  });
  on(boostBtn, 'click', () => { boost = !boost; syncModeUI(); });
  on(audioBtn, 'click', () => {
    if (!active) return;
    listenSlave = !listenSlave;
    applyAudioRouting();
    notify?.(listenSlave ? '已切到对照版声音' : '已切回当前版声音');
  });
  on(offsetBackBtn, 'click', () => nudgeOffset(-1)); on(offsetFwdBtn, 'click', () => nudgeOffset(1));
  on(offsetLabel, 'click', () => {
    if (offsetFrames === 0) return;
    offsetFrames = 0;
    updateOffsetUI(); sync(true);
    notify?.('时间偏移已归零');
  });
  on(closeBtn, 'click', close);
  // 主视频静音状态变更时同步声音路由
  masterVideo.addEventListener('volumechange', () => { if (active) applyAudioRouting(); });
  masterVideo.addEventListener('ratechange', () => { if (active) sync(false); });
  return {
    get active() { return active; },
    get mode() { return mode; },
    open,
    close,
    toggle() { if (active) close(); else open(); },
    sync,
    refreshOptions() {
      if (!active) return;
      const { others } = getSiblings();
      if (!others.length) { close(); return; }
      fillSelect();
      if (!targetVideo || !others.some((v) => v.id === targetVideo.id)) {
        loadSlave(others[0]);
        if (selectEl) selectEl.value = others[0].id;
      } else syncBadges();
    },
  };
}
