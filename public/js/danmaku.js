const MAX_LANES = 12;
const TOP = 36;
const SIDE = 12;
const LANE_GAP = 6;
const MAX_REPLY_LINES = 3;
/** 纯函数排布：按车道、出现时间排序后从上往下推，保证相邻气泡零重叠，不修改入参 */
export function computeDanmakuLayout(entries, { laneTop = 36, laneGap = 6, gap } = {}) {
  const gapSize = gap ?? laneGap;
  const sorted = [...entries].sort((a, b) => (a.lane ?? 0) - (b.lane ?? 0) || (a.born ?? 0) - (b.born ?? 0));
  let bottom = -Infinity;
  return sorted.map((item) => {
    const ideal = laneTop + (item.lane ?? 0) * (item.laneHeight ?? 0);
    const top = Math.max(ideal, bottom + gapSize);
    bottom = top + Math.max(0, Number(item.height) || 0);
    return { ...item, top };
  });
}
function make(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}
function headName(item) { const author = item.author || '匿名'; return item.kind === 'annotation' ? `✎ ${author}` : author; }
function replyRows(comment, classes, colorOf) {
  const replies = Array.isArray(comment.replies) ? comment.replies : [];
  const shown = replies.slice(-MAX_REPLY_LINES);
  const rows = shown.map((reply) => {
    const row = make('div', classes.row);
    row.style.setProperty('--dm-color', colorOf(reply));
    row.append(make('span', classes.name, `↳ ${reply.author || '匿名'}`), make('span', classes.text, reply.text));
    return row;
  });
  if (replies.length > shown.length) {
    const row = make('div', `${classes.row} more`);
    row.append(make('span', classes.text, `…还有 ${replies.length - shown.length} 条回复`));
    rows.unshift(row);
  }
  return rows;
}
/** 弹幕层：多条从上往下叠，车道满了挤掉最早一条；多行气泡占相邻几条车道 */
export function createDanmaku(layer, options = {}) {
  const colorOf = options.colorOf || (() => '#8ab4ff');
  const isMine = options.isMine || (() => false);
  const extraInset = typeof options.topInset === 'function' ? options.topInset : () => 0;
  const still = Boolean(options.still);
  const laneTop = () => TOP + Math.max(0, extraInset() || 0);
  let cachedLaneTop = laneTop();
  const live = new Map();
  let focusComments = [];
  let enabled = true;
  const focus = make('div', 'danmaku-focus');
  layer.appendChild(focus);
  function metrics(node) {
    const height = layer.clientHeight || 360;
    const style = getComputedStyle(node);
    const pad = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
    const single = Math.ceil((parseFloat(style.lineHeight) || 40) + pad);
    const laneHeight = Math.max(24, single) + LANE_GAP;
    const fit = Math.floor((height * 0.7 - cachedLaneTop) / laneHeight);
    const count = Math.max(2, Math.min(MAX_LANES, fit));
    const span = Math.min(count, Math.max(1, Math.ceil((node.offsetHeight + LANE_GAP) / laneHeight)));
    return { laneHeight, count, span };
  }
  function build(comment) {
    const node = make('div', 'dm');
    node.style.setProperty('--dm-color', colorOf(comment));
    if (isMine(comment)) node.classList.add('is-mine');
    const line = make('div', 'dm-line');
    line.append(make('span', 'dm-name', headName(comment)), make('span', 'dm-text', comment.text));
    const rows = replyRows(comment, { row: 'dm-reply', name: 'dm-reply-name', text: 'dm-reply-text' }, colorOf);
    if (rows.length) node.classList.add('has-replies');
    if (comment.kind === 'annotation') node.classList.add('is-annotation');
    node.append(line, ...rows);
    return node;
  }
  /** 先一次性读所有高度，再一次性批量写 top，避免读写交替触发同步重排 */
  function relayout() {
    const entries = [...live].map(([node, info]) => ({ ...info, node, height: node.offsetHeight }));
    const placed = computeDanmakuLayout(entries, { laneTop: cachedLaneTop, laneGap: LANE_GAP });
    for (const item of placed) item.node.style.top = `${item.top}px`;
  }
  if (!still && typeof ResizeObserver === 'function') {
    let queued = false;
    new ResizeObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        cachedLaneTop = laneTop();
        relayout();
      });
    }).observe(layer);
  }
  function retire(node) { node.remove(); live.delete(node); }
  function isLive(id) {
    if (id === undefined || id === null) return false;
    for (const info of live.values()) if (info.id === id) return true;
    return false;
  }
  function bandItems(lane, span) {
    const items = [];
    for (const info of live.values()) if (info.lane < lane + span && info.lane + info.span > lane) items.push(info);
    return items;
  }
  function place(count, span) {
    const last = Math.max(0, count - span);
    for (let lane = 0; lane <= last; lane += 1) {
      if (!bandItems(lane, span).length) return lane;
    }
    let victim = 0;
    let oldest = Infinity;
    for (let lane = 0; lane <= last; lane += 1) {
      const newest = Math.max(0, ...bandItems(lane, span).map((i) => i.born));
      if (newest < oldest) {
        oldest = newest;
        victim = lane;
      }
    }
    for (const [node, info] of [...live]) {
      if (info.lane < victim + span && info.lane + info.span > victim) retire(node);
    }
    return victim;
  }
  function isLive(id) {
    if (id === undefined || id === null) return false;
    for (const info of live.values()) if (info.id === id) return true;
    return false;
  }
  function pop(comment) {
    if (!enabled || isLive(comment.id)) return;
    const node = build(comment);
    const replyCount = Math.min(MAX_REPLY_LINES, Array.isArray(comment.replies) ? comment.replies.length : 0);
    const duration = Math.min(12, Math.max(4, 3.2 + (comment.text || '').length * 0.06) + replyCount * 1.2);
    if (still) {
      node.style.animation = 'none';
      node.style.opacity = '1';
    } else {
      node.style.animationDuration = `${duration.toFixed(1)}s`;
    }
    node.style.left = '0px';
    node.style.top = '0px';
    layer.appendChild(node);
    const { laneHeight, count, span } = metrics(node);
    if (span > 1 || node.offsetHeight > laneHeight * 1.2) node.classList.add('is-wrapped');
    const lane = place(count, span);
    node.style.left = `${SIDE}px`;
    live.set(node, { id: comment.id, lane, span, born: performance.now(), laneHeight, comment });
    relayout();
    if (!still) node.addEventListener('animationend', () => retire(node));
  }
  function drop(id) { for (const [node, info] of [...live]) if (info.id === id) retire(node); }
  function liveIds() { return new Set([...live.values()].map((info) => info.id)); }
  function liveComments() {
    return [...live.values()].sort((a, b) => a.born - b.born).map((info) => info.comment);
  }
  function visibleComments() { return [...liveComments(), ...focusComments]; }
  function showFocus(comments) {
    const shown = liveIds();
    const list = enabled ? comments.filter((c) => !shown.has(c.id)).slice(-5) : [];
    focusComments = list;
    if (!list.length) {
      focus.replaceChildren();
      focus.hidden = true;
      return;
    }
    const cards = list.map((comment) => {
      const card = make('div', 'dm-focus-card');
      card.style.setProperty('--dm-color', colorOf(comment));
      card.append(make('span', 'name', headName(comment)), make('span', 'text', comment.text));
      const rows = replyRows(comment, { row: 'reply', name: 'name', text: 'text' }, colorOf);
      if (rows.length) {
        const box = make('div', 'replies');
        box.append(...rows);
        card.append(box);
      }
      return card;
    });
    focus.replaceChildren(...cards);
    focus.hidden = false;
  }
  function clearLive() { for (const node of [...live.keys()]) retire(node); }
  function clear() { clearLive(); showFocus([]); }
  function refreshColors() {
    for (const [node, entry] of live.entries()) {
      const comment = entry.comment;
      node.style.setProperty('--dm-color', colorOf(comment));
      const replies = Array.isArray(comment?.replies) ? comment.replies : [];
      node.querySelectorAll('.dm-reply-name').forEach((el, idx) => {
        if (replies[idx]) el.style.setProperty('--dm-color', colorOf(replies[idx]));
      });
    }
    if (focusComments.length) showFocus(focusComments);
  }
  function snapshot() {
    if (!enabled) return [];
    const base = layer.getBoundingClientRect();
    const rel = (rect) => ({ x: rect.left - base.left, y: rect.top - base.top, w: rect.width, h: rect.height });
    const nodes = [...live.keys()];
    if (!focus.hidden) nodes.push(...focus.children);
    const boxes = [];
    for (const node of nodes) {
      const style = getComputedStyle(node);
      const opacity = Number(style.opacity);
      if (!(opacity > 0.02)) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      const spans = [...node.querySelectorAll('span')].map((span) => {
        const s = getComputedStyle(span);
        const size = parseFloat(s.fontSize) || 14;
        return {
          ...rel(span.getBoundingClientRect()),
          text: span.textContent || '',
          color: s.color, size, weight: s.fontWeight, family: s.fontFamily,
          lineHeight: parseFloat(s.lineHeight) || size * 1.4,
          wrap: s.whiteSpace !== 'nowrap',
        };
      });
      const borderWidth = parseFloat(style.borderTopWidth) || 0;
      const barWidth = parseFloat(style.borderLeftWidth) || 0;
      boxes.push({
        ...rel(rect),
        opacity,
        radius: Math.min(parseFloat(style.borderTopLeftRadius) || 0, rect.height / 2),
        background: style.backgroundColor,
        border: borderWidth > 0 ? { width: borderWidth, color: style.borderTopColor } : null,
        bar: barWidth > borderWidth ? { width: barWidth, color: style.borderLeftColor } : null,
        spans,
      });
    }
    return boxes;
  }
  return {
    pop, isLive, drop, showFocus, clear, clearLive, refreshColors, visibleComments, snapshot,
    get enabled() { return enabled; },
    setEnabled(next) {
      enabled = Boolean(next);
      layer.classList.toggle('off', !enabled);
      if (!enabled) clear();
    },
    setPaused(paused) { layer.classList.toggle('paused', Boolean(paused)); },
  };
}
/** 截图用：把当前在场的弹幕按容器真实尺寸重排一遍，返回绘制指令 */
export function layoutDanmaku(host, comments, options = {}) {
  if (!host || !comments.length) return [];
  const layer = make('div', 'danmaku-layer');
  layer.style.cssText = 'position:absolute;inset:0;overflow:hidden;pointer-events:none;visibility:hidden;';
  host.appendChild(layer);
  try {
    const engine = createDanmaku(layer, { ...options, still: true });
    for (const comment of comments) engine.pop(comment);
    return engine.snapshot();
  } finally {
    layer.remove();
  }
}
