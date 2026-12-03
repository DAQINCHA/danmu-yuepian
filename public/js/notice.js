/**
 * 可复用更新公告配置与弹窗控制器
 *
 * 使用说明：
 * - 平常不需要公告时：把 NOTICE.enabled 设为 false；
 * - 需要公布新更新时：
 *   1. 把 enabled 设为 true；
 *   2. 换一个新的 id（例如 '2026-12-01'），同一浏览器对同一 id 只会自动弹出一次；
 *   3. 按需修改 badge / version / title / lead / sections。
 *
 * 条目文案支持两种轻量标记（纯 DOM 节点渲染）：
 * - **加粗文字**
 * - `按键`（渲染为键盘键帽 <kbd>）
 */
export const NOTICE = {
  enabled: true,
  id: '2026-12-03-summary-and-mobile',
  badge: '更新公告',
  version: 'v2026.12.1',
  title: '新增「项目踩坑与总结」知识沉淀，手机端审片体验全面升级',
  lead: '本次更新为每个项目增加了「项目踩坑与总结」栏，让每次定稿都能留下可复用的好经验；同时针对手机端与 iOS 桌面应用体验做了多轮排版与触控打磨：',
  tip: '本公告在当前浏览器仅弹出一次',
  buttonText: '知道了',
  sections: [
    {
      tag: '重点新增',
      tone: 'gold',
      title: '项目复盘拆成红绿两栏，主页常驻「可复用经验」',
      items: [
        '**项目页右侧双栏复盘**：进入任意项目文件夹，右侧分为**红色「需要避的坑 · 遇到的问题」**与**绿色「值得复用的经验 · 技巧」**两栏，各记各的，窄屏自动排在版本列表下方；支持随时**暂存草稿**、一键**复制**成带小标题的整段文字。',
        '**阅读 / 编辑双形态防误触**：默认进入**阅读态**，红绿两块都做了克制护眼的底色，可安心浏览和选中复制；只有主动点击「编辑」或「开始写项目总结」才会切入编辑态，编辑时支持 `⌘/Ctrl + Enter` 快捷保存。',
        '**定稿沉淀机制**：点击**「设为最终版」**前，红绿两栏**各需写满 30 字**——字数不是目的，而是让经验不跟着项目完结一起散掉；哪一栏没写够会直接被引导到对应输入框，补齐后可一键**「保存并设为最终版」**。',
        '**主页「可复用经验」墙**：所有未加密项目沉淀的避坑与技巧，会自动常驻汇总到主页项目卡片下方，可按「全部 / 只看避坑 / 只看经验」筛选、单条复制、长文展开，点来源项目名即可直达原项目。',
      ],
    },
    {
      tag: '优化',
      title: '手机端触控与排版全面升级，更顺手、更耐看',
      items: [
        '**全站触控区放大**：手机端顶栏、版本行、审片工具条与评论操作按钮分级加大点击热区，毛玻璃与胶片两套皮肤的视觉质感与间距同步调优。',
        '**卡片与版本行更紧凑清晰**：手机端首页项目卡片将标题与信息收为单行；项目内版本行改为**左封面 + 右标题与两行元信息**布局，并收起手机端用不上的原片下载按钮，一屏能看更多版本。',
        '**iOS 细节修复**：优化底部悬浮胶囊栏、安全区留白与弹窗边距，修复顶栏毛玻璃与状态栏交界横线，消除切换「项目 / 个人」标签时的整屏闪烁。',
      ],
    },
  ],
};

function appendRichText(parent, text) {
  const token = /\*\*([^*]+)\*\*|`([^`]+)`/g;
  let last = 0;
  for (const match of String(text || '').matchAll(token)) {
    const start = match.index ?? 0;
    if (start > last) parent.append(document.createTextNode(text.slice(last, start)));
    if (match[1] !== undefined) {
      const strong = document.createElement('strong');
      strong.textContent = match[1];
      parent.append(strong);
    } else if (match[2] !== undefined) {
      const kbd = document.createElement('kbd');
      kbd.textContent = match[2];
      parent.append(kbd);
    }
    last = start + match[0].length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

function renderNoticeContent(els, config) {
  if (els.badge) {
    els.badge.textContent = config.badge || '更新公告';
    els.badge.hidden = !config.badge;
  }
  if (els.version) {
    els.version.textContent = config.version || '';
    els.version.hidden = !config.version;
  }
  if (els.title) els.title.textContent = config.title || '更新公告';
  if (els.lead) {
    els.lead.textContent = config.lead || '';
    els.lead.hidden = !config.lead;
  }
  if (els.tip) {
    els.tip.textContent = config.tip || '本公告在当前浏览器仅弹出一次';
  }
  if (els.ok) {
    els.ok.textContent = config.buttonText || '知道了';
  }
  if (!els.body) return;

  const frag = document.createDocumentFragment();
  for (const section of config.sections || []) {
    const card = document.createElement('section');
    card.className = 'notice-card';

    const head = document.createElement('div');
    head.className = 'notice-card-head';
    if (section.tag) {
      const tag = document.createElement('span');
      tag.className = `notice-tag${section.tone === 'gold' ? ' gold' : ''}`;
      tag.textContent = section.tag;
      head.append(tag);
    }
    if (section.title) {
      const h3 = document.createElement('h3');
      h3.textContent = section.title;
      head.append(h3);
    }
    card.append(head);

    if (Array.isArray(section.items) && section.items.length) {
      const ul = document.createElement('ul');
      ul.className = 'notice-list';
      for (const line of section.items) {
        const li = document.createElement('li');
        appendRichText(li, line);
        ul.append(li);
      }
      card.append(ul);
    }
    frag.append(card);
  }
  els.body.replaceChildren(frag);
}

export function createNoticeController(els, { storeKey = 'danmu:seen-notice', config = NOTICE } = {}) {
  let rendered = false;

  function readSeen() {
    try {
      return localStorage.getItem(storeKey) || '';
    } catch {
      return '';
    }
  }

  function markSeen() {
    if (!config?.id) return;
    try {
      localStorage.setItem(storeKey, config.id);
    } catch {
      // 隐私模式等禁用存储时静默忽略
    }
  }

  function isPending() {
    return Boolean(config?.enabled && config?.id && readSeen() !== config.id);
  }

  function hasOtherOpenModal() {
    for (const modal of document.querySelectorAll('.modal')) {
      if (modal !== els.modal && !modal.hidden) return true;
    }
    return false;
  }

  function open() {
    if (!els.modal || !config?.id) return false;
    if (!rendered) {
      renderNoticeContent(els, config);
      rendered = true;
    }
    els.modal.hidden = false;
    // 弹出即记为本浏览器已阅，刷新或直接关页也不会重复弹出
    markSeen();
    requestAnimationFrame(() => els.ok?.focus?.());
    return true;
  }

  function maybeShow() {
    if (!isPending()) return false;
    if (hasOtherOpenModal()) return false;
    return open();
  }

  function dismiss() {
    if (!els.modal || els.modal.hidden) return;
    els.modal.hidden = true;
    markSeen();
  }

  els.ok?.addEventListener('click', dismiss);

  return { maybeShow, open, dismiss, isPending };
}
