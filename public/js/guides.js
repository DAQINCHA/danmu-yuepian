/** 画面参考线与安全框叠层（仅本机叠加显示，不写入服务端，不进入截图）：douyin / xhs / cinema / thirds。 */
export const GUIDE_MODES = [
  { id: 'off', label: '关闭参考线', short: '参考线', desc: '不叠加任何遮罩或辅助线' },
  { id: 'douyin', label: '抖音 / 视频号安全区', short: '抖音安全区', desc: '标出右侧点赞栏与底部文案遮挡区' },
  { id: 'xhs', label: '小红书安全区', short: '小红书', desc: '标出顶部导航与底部标题评论栏' },
  { id: 'cinema', label: '2.35:1 电影遮幅', short: '2.35:1', desc: '预览宽银幕上下遮幅构图' },
  { id: 'thirds', label: '三分线与中心准星', short: '三分线', desc: '九宫格 + 中心准星 + 90% 标题框' },
];
const MODE_IDS = new Set(GUIDE_MODES.map((m) => m.id));
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
/** 横屏片子套竖屏安全框时，先算出居中的 9:16 裁切容器；竖屏直接贴满 100% */
function createVerticalFrame(aspect) {
  const frame = el('div', 'guide-vframe');
  if (aspect > 0.72) {
    // 画面比竖屏宽：按高度撑满，宽度按 9:16 居中，两侧轻压暗提示裁切范围
    const widthPct = Math.min(100, ((9 / 16) / aspect) * 100);
    const sidePct = (100 - widthPct) / 2;
    frame.style.left = `${sidePct.toFixed(3)}%`;
    frame.style.width = `${widthPct.toFixed(3)}%`;
    frame.classList.add('is-cropped');
  } else { frame.style.left = '0%'; frame.style.width = '100%'; }
  return frame;
}
const VERTICAL_GUIDES = {
  douyin: {
    badge: '抖音 / 视频号安全区', safeClass: 'guide-dy-safe',
    zones: [['warn', 'guide-dy-top', '顶部导航 / 状态栏'], ['warn', 'guide-dy-right', '右侧互动栏', true],
      ['danger', 'guide-dy-bottom', '底部文案 / 进度条避让区（字幕勿入）']],
  },
  xhs: {
    badge: '小红书安全区', safeClass: 'guide-xhs-safe',
    zones: [['warn', 'guide-xhs-top', '顶部返回 / 搜同款'],
      ['danger', 'guide-xhs-bottom', '底部标题 / 评论与互动栏避让区']],
  },
};
function buildVerticalGuide(aspect, { badge, safeClass, zones }) {
  const frag = document.createDocumentFragment();
  const frame = createVerticalFrame(aspect);
  if (frame.classList.contains('is-cropped')) {
    const sideW = parseFloat(frame.style.left) || 0;
    for (const side of ['left', 'right']) {
      const mask = el('div', 'guide-crop-mask'); mask.style.cssText = `${side}:0;width:${sideW}%;`;
      frag.append(mask);
    }
  }
  for (const [tone, cls, text, vertical] of zones) {
    const zone = el('div', `guide-zone ${tone} ${cls}`);
    zone.append(el('span', vertical ? 'guide-label vertical' : 'guide-label', text));
    frame.append(zone);
  }
  const safe = el('div', `guide-safe-box ${safeClass}`);
  safe.append(el('span', 'guide-badge', badge));
  frame.append(safe); frag.append(frame);
  return frag;
}
function buildCinema(aspect) {
  const frag = document.createDocumentFragment();
  const target = 2.35;
  if (aspect >= target - 0.03) {
    // 视频本身已经是 2.35:1 或更宽
    frag.append(el('span', 'guide-badge guide-corner', '当前片源已是宽银幕 (≥2.35:1)'));
    return frag;
  }
  const barPct = Math.max(0, (100 - (aspect / target) * 100) / 2);
  const makeBar = (pos) => { const bar = el('div', `guide-letterbox ${pos}`); bar.style.height = `${barPct.toFixed(3)}%`; return bar; };
  const topBar = makeBar('top');
  const bottomBar = makeBar('bottom');
  bottomBar.append(el('span', 'guide-badge guide-cinema-tag', '2.35:1 电影遮幅'));
  frag.append(topBar, bottomBar);
  return frag;
}
function buildThirds() {
  const frag = document.createDocumentFragment();
  const grid = el('div', 'guide-thirds');
  for (const cls of ['v1', 'v2', 'h1', 'h2']) grid.append(el('i', `guide-line ${cls}`));
  grid.append(el('div', 'guide-title-safe'), el('div', 'guide-crosshair'));
  frag.append(grid);
  return frag;
}
const BUILDERS = {
  douyin: (aspect) => buildVerticalGuide(aspect, VERTICAL_GUIDES.douyin),
  xhs: (aspect) => buildVerticalGuide(aspect, VERTICAL_GUIDES.xhs),
  cinema: buildCinema, thirds: buildThirds,
};
export function createGuideOverlay(container) {
  let mode = 'off';
  let aspect = 16 / 9;
  function render() {
    if (!container) return;
    if (mode === 'off') container.replaceChildren();
    else container.replaceChildren(BUILDERS[mode](aspect));
    container.hidden = mode === 'off'; container.dataset.mode = mode;
  }
  return {
    get mode() { return mode; },
    setMode(next) { mode = MODE_IDS.has(next) ? next : 'off'; render(); },
    setAspect(width, height) {
      if (!width || !height) return;
      const next = width / height;
      if (Math.abs(next - aspect) < 0.005) return;
      aspect = next; if (mode !== 'off') render();
    },
    clear() { if (container) { container.replaceChildren(); container.hidden = true; } },
  };
}
