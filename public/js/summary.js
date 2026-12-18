/**
 * 项目踩坑与总结（红绿双栏）+ 主页「可复用经验」墙
 * 项目页：阅读态 → 编辑态（逐条录入 / 字数反馈 / /free 彩蛋 / 草稿防 SSE 覆盖）→ 定稿引导
 * 主页：未加密项目的避坑 / 经验条目汇总（筛选、复制、来源跳转、长文展开只切换当前卡片，不整墙重建）
 */
import { h, svgEl, focusEnd, copyText } from './dom.js';
import { relativeTime } from './format.js';

export const MIN_SUMMARY_ITEM_CHARS = 15;
export const MAX_SUMMARY_ITEM_CHARS = 1000;
export const MAX_SUMMARY_ITEMS = 30;
export const SUMMARY_FREE_CODE = '/free';
export const SUMMARY_LANES = [
  { key: 'pitfalls', label: '需要避的坑 · 遇到的问题', tone: 'pitfall', emptyText: '暂未记录避坑与问题',
    placeholder: '记一条具体踩过的坑或问题（如素材、沟通、节奏或导出卡点，≥15 字）',
    morePlaceholder: '再记一条需要避开的坑或问题（≥15 字）', addText: '＋ 添加一条',
    knowledgeEmptyText: '还没有避坑记录，先进项目写几笔' },
  { key: 'tips', label: '值得复用的经验 · 技巧', tone: 'tip', emptyText: '暂未记录可复用经验',
    placeholder: '记一条值得下次复用的经验或技巧（如镜头、调色、转场或流程，≥15 字）',
    morePlaceholder: '再记一条值得复用的经验或技巧（≥15 字）', addText: '＋ 添加一条',
    knowledgeEmptyText: '还没有经验记录，先进项目写几笔' },
];
const KNOWLEDGE_PREVIEW_LIMIT = 8;
const LANE_ARIA = { pitfalls: '避坑与问题', tips: '可复用经验与技巧' };
const EDIT_ICON_PATHS = ['M12 20h8', 'M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z'];
const laneByKey = (key) => SUMMARY_LANES.find((lane) => lane.key === key) || SUMMARY_LANES[0];

/** 统计有效字数（不含空白），与后端一致 */
export function countSummaryChars(text) {
  return typeof text === 'string' ? Array.from(text.replace(/\s+/g, '')).length : 0;
}
/** 彩蛋暗号严格全等（不做 trim / 大小写归一） */
export function isSummaryExempt(raw) { return typeof raw === 'string' && raw === SUMMARY_FREE_CODE; }
function normalizeSummaryArray(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string');
  if (typeof value === 'string') return value.split('\n').map((line) => line.trim()).filter(Boolean);
  return [];
}
function projectSummaryFields(project) {
  return { pitfalls: normalizeSummaryArray(project?.summaryPitfalls), tips: normalizeSummaryArray(project?.summaryTips),
    legacy: typeof project?.summary === 'string' ? project.summary : '' };
}
function isSummaryListExempt(list) { return Array.isArray(list) && list.some((item) => isSummaryExempt(item)); }

/** 单栏体检：非空条目、是否达标、第一条不合格的下标（空栏为 0）；isExempt 可传布尔或判定函数 */
export function summarizeLane(list, isExempt) {
  const rawItems = normalizeSummaryArray(list);
  const items = rawItems.map((item) => item.trim()).filter(Boolean);
  const exempt = typeof isExempt === 'function' ? rawItems.some((item) => isExempt(item))
    : typeof isExempt === 'boolean' ? isExempt : isSummaryListExempt(list);
  let ok = true, firstInvalidIndex = -1;
  if (!items.length) { ok = false; firstInvalidIndex = 0; }
  else if (!exempt) items.forEach((text, index) => {
    if (countSummaryChars(text) < MIN_SUMMARY_ITEM_CHARS) { ok = false; if (firstInvalidIndex < 0) firstInvalidIndex = index; }
  });
  return { items, exempt, ok, firstInvalidIndex };
}

/** 两栏草稿整体体检：定稿按钮、定稿引导、保存校验共用 */
export function inspectSummaryDraft(draft = {}, maybeTips) {
  const pair = Array.isArray(draft) || typeof draft === 'string' ? { pitfalls: draft, tips: maybeTips } : (draft || {});
  const pit = summarizeLane(pair.pitfalls), tip = summarizeLane(pair.tips);
  const exempt = pit.exempt || tip.exempt, pitfallsOk = exempt || pit.ok, tipsOk = exempt || tip.ok;
  const laneReason = (label, lane) => {
    if (!lane.items.length) return `${label}至少填 1 条`;
    if (lane.firstInvalidIndex >= 0) return `${label}第 ${lane.firstInvalidIndex + 1} 条还差 ${MIN_SUMMARY_ITEM_CHARS - countSummaryChars(lane.items[lane.firstInvalidIndex])} 字`;
    return '';
  };
  const missingText = exempt ? '' : [laneReason('避坑与问题', pit), laneReason('可复用经验', tip)].filter(Boolean).join('、');
  const firstInvalid = !pitfallsOk ? { field: 'pitfalls', index: pit.firstInvalidIndex }
    : (!tipsOk ? { field: 'tips', index: tip.firstInvalidIndex } : null);
  return { exempt, pitfallsClean: pit.items, tipsClean: tip.items, pitfallsOk, tipsOk, ready: pitfallsOk && tipsOk, firstInvalid, missingText };
}

/** 复盘复制文本：按固定标题拼两栏，跳过空项与彩蛋内容 */
export function buildSummaryCopyText(project) {
  const fields = projectSummaryFields(project), parts = [];
  const lane = (label, list) => {
    const items = normalizeSummaryArray(list).map((item) => item.trim()).filter((item) => item && !isSummaryExempt(item));
    return items.length ? `【${label}】\n${items.map((item, index) => `${index + 1}. ${item}`).join('\n')}` : null;
  };
  const pitfallText = lane('需要避的坑 / 遇到的问题', fields.pitfalls), tipText = lane('值得复用的经验 / 技巧', fields.tips);
  if (pitfallText) parts.push(pitfallText);
  if (tipText) parts.push(tipText);
  return parts.join('\n\n');
}

export function createSummaryController({
  projectSummaryEl, homeKnowledgeEl, getState, getProjectById, api,
  onSaved, onOpenProject, notify, requireName, askConfirm: injectedAskConfirm,
} = {}) {
  const panel = projectSummaryEl, box = homeKnowledgeEl;
  const say = (message, isError = false) => notify?.(message, isError);
  const resolveProject = (project) => (project?.id && getProjectById?.(project.id)) || project;
  const videosIn = (projectId) => (getState()?.videos || []).filter((video) => (video.projectId || null) === (projectId || null));
  const versionOf = (videos) => {
    const map = new Map();
    [...videos].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).forEach((video, index) => map.set(video.id, index + 1));
    return map;
  };
  const summaryDraftList = (field) => { const st = getState(); return field === 'pitfalls' ? st.summaryDraftPitfalls : st.summaryDraftTips; };
  const summaryDot = (kind) => h('span', `summary-dot is-${kind === 'pitfall' || kind === 'pitfalls' ? 'pitfall' : 'tip'}`);
  const editIcon = () => {
    const icon = svgEl('0 0 24 24', EDIT_ICON_PATHS, {
      fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
    });
    icon.classList.add('summary-edit-icon');
    return icon;
  };
  async function copyWithNotice(text, message) {
    if (!text) return;
    if (await copyText(text)) say(message); else say('复制失败，请手动选中复制', true);
  }

  function resetEditor() {
    const st = getState();
    st.summaryEditingProjectId = null; st.summaryDraftPitfalls = []; st.summaryDraftTips = [];
    st.summaryPendingFinalVideoId = null; st.summarySaving = false;
    if (panel) { delete panel.dataset.editProjectId; delete panel.dataset.pendingFinalId; }
  }
  /** 切项目时清理（正在编辑的就是该项目则保留草稿，防 SSE 刷新丢失） */
  function resetForProject(projectId) {
    if (projectId == null || getState().summaryEditingProjectId !== projectId) resetEditor();
  }
  const isEditing = (projectId) => getState().summaryEditingProjectId === projectId;

  function syncEditorUI(project) {
    if (!panel || !project) return;
    const st = getState(), pendingFinal = Boolean(st.summaryPendingFinalVideoId), finalized = Boolean(project.finalVideoId);
    const drafts = { pitfalls: st.summaryDraftPitfalls, tips: st.summaryDraftTips }, inspection = inspectSummaryDraft(drafts);
    for (const field of ['pitfalls', 'tips']) {
      const wrap = panel.querySelector(`.summary-field.is-${field === 'pitfalls' ? 'pitfall' : 'tip'}`);
      if (!wrap) continue;
      const inputs = [...wrap.querySelectorAll('.summary-item-input')];
      for (const input of inputs) {
        const item = input.closest('.summary-item-editor');
        if (!item) continue;
        const len = countSummaryChars(input.value), exempt = isSummaryExempt(input.value), ready = exempt || len >= MIN_SUMMARY_ITEM_CHARS;
        item.classList.toggle('is-ready', ready);
        const fill = item.querySelector('.summary-progress-fill');
        if (fill) {
          fill.style.width = `${exempt ? 100 : Math.min(100, Math.round((len / MIN_SUMMARY_ITEM_CHARS) * 100))}%`;
          fill.classList.toggle('is-ready', ready);
        }
        const countEl = item.querySelector('.summary-count');
        if (countEl) {
          countEl.classList.toggle('is-ready', ready);
          countEl.textContent = exempt ? '已触发彩蛋 · 免除限制' : (ready ? `${len} 字 ✓` : `${len} / ${MIN_SUMMARY_ITEM_CHARS} 字`);
        }
        const del = item.querySelector('.summary-item-delete');
        if (del) del.disabled = st.summarySaving || (inputs.length <= 1 && !input.value.trim());
      }
      const lane = summarizeLane(drafts[field]), laneState = wrap.querySelector('.summary-lane-state');
      if (laneState) {
        laneState.classList.toggle('is-ready', lane.exempt || lane.ok);
        if (lane.exempt) laneState.textContent = '已触发彩蛋 · 免除限制';
        else if (!lane.items.length) laneState.textContent = `至少 1 条，每条 ≥${MIN_SUMMARY_ITEM_CHARS} 字`;
        else if (lane.ok) laneState.textContent = `${lane.items.length} 条已达标`;
        else laneState.textContent = `${lane.items.length} 条 · 还有条目未达标`;
      }
      const addBtn = wrap.querySelector('.summary-add-item');
      if (addBtn) addBtn.disabled = st.summarySaving || inputs.length >= MAX_SUMMARY_ITEMS;
    }
    const commitBtn = panel.querySelector('[data-summary-action="commit"]');
    if (commitBtn) {
      commitBtn.disabled = st.summarySaving || (pendingFinal ? !inspection.ready : (finalized && !inspection.ready));
      if (pendingFinal && !inspection.ready) commitBtn.title = `补齐后即可保存并设为最终版（${inspection.missingText}）`;
      else if (finalized && !inspection.ready) commitBtn.title = `已定稿项目两栏均需保留，且每条不少于 ${MIN_SUMMARY_ITEM_CHARS} 字`;
      else commitBtn.title = '保存（⌘/Ctrl + Enter）';
    }
    const draftBtn = panel.querySelector('[data-summary-action="draft"]');
    if (draftBtn) draftBtn.disabled = st.summarySaving || (finalized && !inspection.ready);
    const cancelBtn = panel.querySelector('[data-summary-action="cancel"]');
    if (cancelBtn) cancelBtn.disabled = st.summarySaving;
  }

  async function saveSummaryEdit(project, { finalize = false } = {}) {
    const st = getState();
    if (!project || st.summarySaving) return;
    if (typeof requireName === 'function' && !requireName('保存项目总结前先写个名字')) return;
    // 中文输入法组合态下 input 事件可能滞后，保存前从所有实时输入框回读数组
    const readLane = (field) => (panel ? [...panel.querySelectorAll(`[data-summary-field="${field}"]`)].map((input) => input.value) : null);
    const livePitfalls = readLane('pitfalls'), liveTips = readLane('tips');
    if (livePitfalls?.length) st.summaryDraftPitfalls = livePitfalls;
    if (liveTips?.length) st.summaryDraftTips = liveTips;
    const inspection = inspectSummaryDraft({ pitfalls: st.summaryDraftPitfalls, tips: st.summaryDraftTips });
    const pitfalls = inspection.pitfallsClean, tips = inspection.tipsClean;
    if (finalize && !inspection.ready) { say(`还不能设为最终版（${inspection.missingText}）`, true); return; }
    if (project.finalVideoId && !inspection.ready) { say(`已定稿的项目两栏均需保留，且每条不少于 ${MIN_SUMMARY_ITEM_CHARS} 字`, true); return; }
    // 旧后端会把数组当空串覆盖，发请求前先确认本地项目对象已经是新版数组结构
    const latestProject = resolveProject(project) || project;
    if (!Array.isArray(latestProject.summaryPitfalls) || !Array.isArray(latestProject.summaryTips)) {
      syncEditorUI(project);
      say('服务端尚未重启加载新版接口，为避免覆盖旧数据已暂停保存，请先重启服务后再试（草稿已保留）', true);
      return;
    }
    st.summarySaving = true; syncEditorUI(project);
    try {
      const shouldFinalize = finalize && Boolean(st.summaryPendingFinalVideoId);
      const res = shouldFinalize
        ? await api.setProjectFinal(project.id, st.summaryPendingFinalVideoId, { pitfalls, tips, summaryAuthor: st.author })
        : await api.saveProjectSummary(project.id, { pitfalls, tips }, st.author);
      // 服务端还是旧版本时不会返回数组字段：不能清编辑器，草稿原样留着
      const savedProject = res?.project;
      const hasSplitFields = Array.isArray(savedProject?.summaryPitfalls) && Array.isArray(savedProject?.summaryTips);
      if (!hasSplitFields) {
        getState().summarySaving = false; syncEditorUI(project);
        say('保存未生效：服务端仍是旧版本，请先重启服务后再保存（草稿已保留）', true);
        return;
      }
      // 先用返回值更新本地项目，任意字数、任意条数的草稿也能马上稳定显示
      const index = getState().projects.findIndex((p) => p.id === savedProject.id);
      if (index >= 0) getState().projects[index] = savedProject;
      resetEditor();
      await onSaved?.(savedProject);
      if (shouldFinalize) say(inspection.exempt ? '已触发彩蛋 · 免除条数与字数限制，已设为最终版' : '项目总结已沉淀，已设为最终版');
      else if (inspection.exempt) say('已触发彩蛋 · 免除条数与字数限制');
      else say(pitfalls.length || tips.length ? '项目总结已保存' : '已清空项目总结');
    } catch (err) {
      getState().summarySaving = false; syncEditorUI(project); say(err.message, true);
    }
  }

  async function discardConfirmed() {
    const title = '放弃尚未保存的项目总结修改？';
    if (typeof injectedAskConfirm === 'function') return Boolean(await injectedAskConfirm({ title }));
    return typeof globalThis.confirm === 'function' ? globalThis.confirm(title) : true;
  }
  async function cancelSummaryEdit(project) {
    if (!project || getState().summarySaving) return;
    const clean = (list) => normalizeSummaryArray(list).map((item) => item.trim()).filter(Boolean);
    const st = getState(), fields = projectSummaryFields(project);
    const changed = JSON.stringify(clean(st.summaryDraftPitfalls)) !== JSON.stringify(clean(fields.pitfalls))
      || JSON.stringify(clean(st.summaryDraftTips)) !== JSON.stringify(clean(fields.tips));
    if (changed && !(await discardConfirmed())) return;
    resetEditor();
    renderProjectSummary(resolveProject(project) || project);
  }

  function buildSummaryNote(
    leadText = '字数不是目的，留给下一次的好经验才是。',
    subText = '把踩过的坑和救过场的巧思分开记下来，项目完结了，大家的经验才不会散掉，还会自动沉淀到主页。',
  ) {
    return h('blockquote', 'summary-note', h('strong', 'summary-note-lead', leadText), h('span', 'summary-note-sub', subText));
  }
  /** 阅读态的单栏：标签行 + 正文（空则给极淡占位） */
  function buildSummaryBlock(kind, list) {
    const isPitfall = kind === 'pitfalls', lane = laneByKey(kind);
    const items = normalizeSummaryArray(list).map((item) => item.trim()).filter(Boolean), exempt = isSummaryListExempt(list);
    const stateEl = h('span', 'summary-block-state', exempt ? '免检' : (items.length ? `${items.length} 条` : '待填写'));
    if (exempt) stateEl.classList.add('is-ready');
    const body = h('div', 'summary-block-body',
      items.length ? h('div', 'summary-item-list', items.map((item) => h('p', 'summary-item', item))) : lane.emptyText);
    if (!items.length) body.classList.add('is-empty');
    return h('section', `summary-block is-${isPitfall ? 'pitfall' : 'tip'}`,
      h('div', 'summary-block-head', h('span', 'summary-block-label', summaryDot(kind), lane.label), stateEl), body);
  }
  /** 旧版单字段总结：安静地折叠在双栏下方 */
  function buildLegacySummary(text) {
    return h('details', 'summary-legacy', h('summary', null, '历史总结（旧版）'), h('div', 'summary-legacy-body', text));
  }

  function buildSummaryItem(project, cfg, index, value) {
    const lane = laneByKey(cfg.field);
    const textarea = h('textarea', {
      class: 'summary-textarea summary-item-input', dataset: { summaryField: cfg.field, summaryIndex: index },
      rows: 3, maxLength: MAX_SUMMARY_ITEM_CHARS, value, placeholder: index === 0 ? lane.placeholder : lane.morePlaceholder,
      attrs: { 'aria-label': `${cfg.aria}第 ${index + 1} 条` },
      onInput: () => { const values = summaryDraftList(cfg.field); values[index] = textarea.value; syncEditorUI(resolveProject(project) || project); },
      onKeydown: (event) => {
        if (event.key === 'Escape') { event.stopPropagation(); return; } // 不让全局 Esc 误关或失焦丢情绪
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
          event.preventDefault();
          const latest = resolveProject(project) || project, st = getState();
          const inspection = inspectSummaryDraft({ pitfalls: st.summaryDraftPitfalls, tips: st.summaryDraftTips });
          saveSummaryEdit(latest, { finalize: Boolean(st.summaryPendingFinalVideoId) && inspection.ready });
        }
      },
    });
    return h('div', 'summary-item-editor', textarea,
      h('div', 'summary-progress', h('div', 'summary-progress-fill')),
      h('div', 'summary-item-foot', h('span', 'summary-count'),
        h('button', { type: 'button', class: 'summary-item-delete', title: '删除这一条',
          onClick: () => removeSummaryItem(project, cfg, index) }, '删除')));
  }
  /** 编辑态里的单栏：透明头 + 逐条输入框 + 添加按钮，全程无框中框 */
  function buildSummaryField(project, cfg) {
    const values = summaryDraftList(cfg.field);
    return h('div', `summary-field is-${cfg.kind}`,
      h('div', 'summary-field-head', h('span', 'summary-field-label', summaryDot(cfg.field), cfg.label), h('span', 'summary-lane-state')),
      h('div', 'summary-edit-list', values.map((value, index) => buildSummaryItem(project, cfg, index, value))),
      h('button', { type: 'button', class: 'summary-add-item', title: `最多 ${MAX_SUMMARY_ITEMS} 条`,
        onClick: () => addSummaryItem(project, cfg) }, laneByKey(cfg.field).addText));
  }
  function focusSummaryItem(field, index) {
    const input = panel?.querySelector(`[data-summary-field="${field}"][data-summary-index="${index}"]`);
    if (input) focusEnd(input);
  }
  function rebuildSummaryField(project, cfg) {
    const list = panel?.querySelector(`.summary-field.is-${cfg.kind} .summary-edit-list`);
    if (!list) return;
    const values = summaryDraftList(cfg.field);
    list.replaceChildren(...values.map((value, index) => buildSummaryItem(project, cfg, index, value)));
    syncEditorUI(resolveProject(project) || project);
  }
  function addSummaryItem(project, cfg) {
    const values = summaryDraftList(cfg.field);
    if (values.length >= MAX_SUMMARY_ITEMS) return;
    values.push(''); rebuildSummaryField(project, cfg); focusSummaryItem(cfg.field, values.length - 1);
  }
  function removeSummaryItem(project, cfg, index) {
    const values = summaryDraftList(cfg.field);
    if (values.length <= 1) { // 只剩一条时点删除＝清空内容，不把输入框删没
      values[0] = ''; rebuildSummaryField(project, cfg); focusSummaryItem(cfg.field, 0);
      return;
    }
    values.splice(index, 1);
    rebuildSummaryField(project, cfg);
    focusSummaryItem(cfg.field, Math.min(index, values.length - 1));
  }

  /** 进入编辑态，按需聚焦指定输入框，可带高亮提示 */
  function enterSummaryEdit(project, { pendingFinalVideoId = null, focus = true, pulse = false, focusField = null, focusIndex = 0 } = {}) {
    if (!project) return;
    const st = getState();
    if (st.summaryEditingProjectId !== project.id) {
      const fields = projectSummaryFields(project);
      st.summaryDraftPitfalls = fields.pitfalls.length ? fields.pitfalls.slice() : [''];
      st.summaryDraftTips = fields.tips.length ? fields.tips.slice() : [''];
    }
    st.summaryEditingProjectId = project.id; st.summaryPendingFinalVideoId = pendingFinalVideoId;
    renderProjectSummary(project);
    if (pulse && panel) {
      panel.classList.remove('is-attention');
      void panel.offsetWidth; // 强制回流以重播高亮提示动画
      panel.classList.add('is-attention');
    }
    if (focus && panel) {
      panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      const target = focusField ? panel.querySelector(`[data-summary-field="${focusField}"][data-summary-index="${focusIndex}"]`)
        : panel.querySelector('.summary-textarea');
      if (target) focusEnd(target);
    }
  }

  function renderProjectSummary(project) {
    if (!panel) return;
    if (!project) { panel.replaceChildren(); delete panel.dataset.editProjectId; delete panel.dataset.pendingFinalId; return; }
    const st = getState();
    // 待定稿的版本在编辑期间被删掉或移出项目时，自动清理挂起的定稿目标
    if (st.summaryPendingFinalVideoId && !videosIn(project.id).some((v) => v.id === st.summaryPendingFinalVideoId)) st.summaryPendingFinalVideoId = null;
    const editing = st.summaryEditingProjectId === project.id, fields = projectSummaryFields(project);
    const savedPitfalls = fields.pitfalls, savedTips = fields.tips, savedLegacy = fields.legacy;
    const savedInspection = inspectSummaryDraft({ pitfalls: savedPitfalls, tips: savedTips });
    const savedExempt = savedInspection.exempt, savedReady = savedInspection.ready;
    const hasContent = Boolean(savedInspection.pitfallsClean.length || savedInspection.tipsClean.length || savedLegacy.trim());
    const pendingFinalId = st.summaryPendingFinalVideoId || '';
    panel.classList.toggle('is-editing', editing);
    panel.classList.toggle('is-ready', savedReady);
    panel.classList.toggle('is-finalized', Boolean(project.finalVideoId));
    // SSE 刷新列表时如果用户正在编辑同一个项目，保留输入框和光标，只同步计数与按钮状态
    if (editing && panel.dataset.editProjectId === project.id && panel.dataset.pendingFinalId === pendingFinalId && panel.querySelector('.summary-textarea')) {
      syncEditorUI(project); return;
    }
    const badge = h('span', 'summary-badge');
    if (editing) { badge.classList.add('is-editing'); badge.textContent = '编辑中'; }
    else if (project.finalVideoId) { badge.classList.add('is-final'); badge.textContent = savedExempt ? '已沉淀 · 免检' : '已沉淀'; }
    else if (savedReady) { badge.classList.add('is-ready'); badge.textContent = savedExempt ? '免检 · 可定稿' : '已达标 · 可定稿'; }
    else badge.textContent = hasContent ? '待补齐' : '待沉淀';
    const headActions = h('div', 'summary-head-actions');
    if (!editing && hasContent) {
      const copySource = buildSummaryCopyText({ summaryPitfalls: savedPitfalls, summaryTips: savedTips });
      if (copySource) headActions.append(h('button', { type: 'button', class: 'btn tiny ghost',
        title: '按红 / 绿两栏格式复制复盘，方便分享或归档', onClick: () => copyWithNotice(copySource, '已复制项目总结') }, '复制'));
      headActions.append(h('button', { type: 'button', class: 'btn tiny summary-edit-btn',
        title: '切换到编辑态，避免阅读时误触修改', onClick: () => enterSummaryEdit(project, { focus: true }) }, editIcon(), '编辑'));
    }
    const head = h('div', 'summary-head',
      h('div', 'summary-title-group', h('h3', 'summary-title', '项目踩坑与总结'), badge), headActions);

    if (!editing) {
      delete panel.dataset.editProjectId; delete panel.dataset.pendingFinalId;
      const readBox = h('div', 'summary-read');
      if (hasContent) {
        const hasNewFields = Boolean(savedInspection.pitfallsClean.length || savedInspection.tipsClean.length);
        if (hasNewFields) readBox.append(buildSummaryBlock('pitfalls', savedPitfalls), buildSummaryBlock('tips', savedTips));
        if (savedLegacy.trim()) readBox.append(buildLegacySummary(savedLegacy));
        const whoWhen = [];
        if (project.summaryUpdatedBy) whoWhen.push(`由 ${project.summaryUpdatedBy} 记录`);
        if (project.summaryUpdatedAt) whoWhen.push(relativeTime(project.summaryUpdatedAt));
        const totalCount = savedInspection.pitfallsClean.length + savedInspection.tipsClean.length;
        const leftMeta = h('span', null, whoWhen.length ? whoWhen.join(' · ') : (totalCount ? `共 ${totalCount} 条` : ''));
        const rightMeta = h('span', 'summary-meta-state');
        if (project.finalVideoId) { rightMeta.classList.add('is-final'); rightMeta.textContent = savedExempt ? '已随最终版归档 · 免检' : '已随最终版归档'; }
        else if (savedExempt) { rightMeta.classList.add('is-ready'); rightMeta.textContent = '免检，可直接设为最终版'; }
        else if (savedReady) { rightMeta.classList.add('is-ready'); rightMeta.textContent = '两栏已达标，可设最终版'; }
        else rightMeta.textContent = `定稿前两栏各至少 1 条、每条满 ${MIN_SUMMARY_ITEM_CHARS} 字`;
        const meta = h('div', 'summary-meta', leftMeta, rightMeta);
        if (!hasNewFields) readBox.append(meta, h('p', 'summary-empty-rule', '新版把复盘拆成「避坑」和「经验」两栏，点右上角「编辑」即可分开补写。'));
        else readBox.append(meta, h('p', 'summary-colophon', '字数不是目的，把踩过的坑和好经验留给下一次，才是最好的沉淀。'));
        panel.replaceChildren(head, readBox);
        return;
      }
      // 全空阅读态：一条轻引语 + 红绿两行提示，不给大块空白
      const hints = h('div', 'summary-empty-hints',
        [['pitfalls', '避坑与问题：哪处返工最多、素材/沟通/导出踩过什么坑？'], ['tips', '经验与技巧：哪个镜头、节奏、调色或流程值得下次复用？']]
          .map(([kind, text]) => h('p', `summary-empty-hint is-${kind === 'pitfalls' ? 'pitfall' : 'tip'}`, summaryDot(kind), text)));
      const empty = h('div', 'summary-empty', hints,
        h('button', { type: 'button', class: 'btn primary summary-start-btn', onClick: () => enterSummaryEdit(project, { focus: true }) }, '开始写项目总结'),
        h('p', 'summary-empty-rule', `两栏各至少记 1 条、每条满 ${MIN_SUMMARY_ITEM_CHARS} 字即可设最终版，平时可随时暂存草稿`));
      readBox.append(empty);
      panel.replaceChildren(head, buildSummaryNote(), readBox);
      return;
    }

    // ── 编辑态 ──
    panel.dataset.editProjectId = project.id; panel.dataset.pendingFinalId = pendingFinalId;
    const children = [head, buildSummaryNote()];
    if (pendingFinalId) {
      const list = videosIn(project.id), targetVideo = list.find((v) => v.id === pendingFinalId), ver = versionOf(list).get(pendingFinalId);
      if (targetVideo) {
        const verTag = ver ? `v${ver} ` : '';
        children.push(h('div', 'summary-final-banner',
          `正准备将 ${verTag}《${targetVideo.title}》设为最终版 · 两栏各至少 1 条且每条满 ${MIN_SUMMARY_ITEM_CHARS} 字即可一键完结`));
      }
    }
    const latest = () => resolveProject(project) || project;
    const editor = h('div', 'summary-editor',
      SUMMARY_LANES.map((lane) => buildSummaryField(project, { field: lane.key, kind: lane.tone, label: lane.label, aria: LANE_ARIA[lane.key] })));
    const actions = h('div', 'summary-actions',
      h('button', { type: 'button', class: 'btn tiny ghost', dataset: { summaryAction: 'cancel' }, onClick: () => cancelSummaryEdit(latest()) }, '取消'),
      h('span', 'spacer'));
    if (pendingFinalId) {
      actions.append(
        h('button', { type: 'button', class: 'btn tiny', dataset: { summaryAction: 'draft' }, title: '先保存当前内容，暂不设最终版',
          onClick: () => saveSummaryEdit(latest(), { finalize: false }) }, '先暂存'),
        h('button', { type: 'button', class: 'btn tiny primary summary-final-commit', dataset: { summaryAction: 'commit' },
          onClick: () => saveSummaryEdit(latest(), { finalize: true }) }, '保存并设为最终版'));
    } else {
      actions.append(h('button', { type: 'button', class: 'btn tiny primary', dataset: { summaryAction: 'commit' },
        onClick: () => saveSummaryEdit(latest(), { finalize: false }) }, '保存总结'));
    }
    editor.append(actions);
    children.push(editor);
    panel.replaceChildren(...children);
    syncEditorUI(project);
  }

  /** 定稿引导：进入编辑态，聚焦第一条空白或不足 15 字的输入框，并说清缺什么 */
  function openForFinal(project, video) {
    if (!project || !video) return;
    const st = getState(), editingThis = st.summaryEditingProjectId === project.id, fields = projectSummaryFields(project);
    const pitfalls = editingThis ? st.summaryDraftPitfalls : fields.pitfalls, tips = editingThis ? st.summaryDraftTips : fields.tips;
    const inspection = inspectSummaryDraft({ pitfalls, tips });
    const first = inspection.firstInvalid || { field: 'pitfalls', index: 0 };
    enterSummaryEdit(project, { pendingFinalVideoId: video.id, focus: true, pulse: true, focusField: first.field, focusIndex: first.index });
    say(`定稿前请先补齐项目总结（${inspection.missingText || `两栏各至少 1 条、每条满 ${MIN_SUMMARY_ITEM_CHARS} 字`}），写完可直接设为最终版`);
  }

  /* ── 主页常驻「可复用经验」墙 ─────────────────────────────────── */
  function renderHomeKnowledge() {
    if (!box) return;
    const st = getState(), pitfalls = [], tips = [];
    for (const project of st.projects || []) {
      if (project.locked) continue; // 加锁未解锁的项目绝不外泄；/free 只做免检暗号，同样不上墙
      const fields = projectSummaryFields(project);
      const at = project.summaryUpdatedAt || project.finalAt || project.latestAt || project.createdAt || 0;
      fields.pitfalls.forEach((text) => {
        const value = text.trim();
        if (!value || isSummaryExempt(value)) return;
        pitfalls.push({ key: `${project.id}:pitfall:${value.slice(0, 60)}`, kind: 'pitfall', text: value, project, at });
      });
      fields.tips.forEach((text) => {
        const value = text.trim();
        if (!value || isSummaryExempt(value)) return;
        tips.push({ key: `${project.id}:tip:${value.slice(0, 60)}`, kind: 'tip', text: value, project, at });
      });
    }
    const byTimeDesc = (a, b) => (b.at || 0) - (a.at || 0);
    pitfalls.sort(byTimeDesc); tips.sort(byTimeDesc);
    const filters = h('div', 'knowledge-filters',
      [['all', '全部', null], ['pitfall', '避坑', 'pitfall'], ['tip', '经验', 'tip']].map(([value, label, kind]) => {
        const button = h('button', { type: 'button', class: 'knowledge-filter',
          onClick: () => {
            if (getState().knowledgeFilter === value) return;
            getState().knowledgeFilter = value; renderHomeKnowledge();
          } }, kind ? summaryDot(kind) : null, label);
        if (st.knowledgeFilter === value) button.classList.add('active');
        return button;
      }));
    const head = h('div', 'knowledge-head',
      h('div', 'knowledge-title-group',
        h('div', 'knowledge-title-line', h('h3', 'knowledge-title', '可复用经验'),
          h('span', 'knowledge-badge', pitfalls.length || tips.length ? `避坑 ${pitfalls.length} · 经验 ${tips.length}` : '待沉淀')),
        h('p', 'knowledge-sub', '每个项目踩过的坑与好技巧，自动汇总在这里供随时查阅')),
      filters);
    const body = h('div', 'knowledge-body');
    if (!pitfalls.length && !tips.length) {
      body.append(h('div', 'knowledge-empty', summaryDot('pitfalls'), summaryDot('tips'),
        '还没有沉淀项目经验——进入任意项目在右侧写下避坑与技巧，就会自动常驻汇总到这里。'));
    } else if (st.knowledgeFilter === 'all') {
      body.append(h('div', 'knowledge-columns', buildKnowledgeLane('pitfall', pitfalls), buildKnowledgeLane('tip', tips)));
    } else {
      const kind = st.knowledgeFilter, items = kind === 'pitfall' ? pitfalls : tips;
      const showAll = kind === 'pitfall' ? st.knowledgeShowAllPitfalls : st.knowledgeShowAllTips;
      const grid = h('div', 'knowledge-grid');
      if (!items.length) grid.append(h('p', 'knowledge-lane-empty', laneByKey(kind).knowledgeEmptyText));
      for (const item of (showAll ? items : items.slice(0, KNOWLEDGE_PREVIEW_LIMIT))) grid.append(buildKnowledgeCard(item));
      if (items.length > KNOWLEDGE_PREVIEW_LIMIT) grid.append(buildKnowledgeMoreButton(kind, items, showAll));
      body.append(grid);
    }
    box.replaceChildren(head, body);
  }

  function buildKnowledgeLane(kind, items) {
    const isPitfall = kind === 'pitfall', lane = laneByKey(isPitfall ? 'pitfalls' : 'tips');
    const laneEl = h('section', `knowledge-lane is-${kind}`,
      h('div', 'knowledge-lane-head',
        h('span', 'knowledge-lane-label', summaryDot(isPitfall ? 'pitfalls' : 'tips'), lane.label),
        h('span', 'knowledge-lane-count', items.length ? `${items.length} 条` : '暂无')));
    if (!items.length) { laneEl.append(h('p', 'knowledge-lane-empty', lane.knowledgeEmptyText)); return laneEl; }
    const st = getState(), showAll = isPitfall ? st.knowledgeShowAllPitfalls : st.knowledgeShowAllTips;
    laneEl.append(h('div', 'knowledge-list', (showAll ? items : items.slice(0, KNOWLEDGE_PREVIEW_LIMIT)).map(buildKnowledgeCard)));
    if (items.length > KNOWLEDGE_PREVIEW_LIMIT) laneEl.append(buildKnowledgeMoreButton(kind, items, showAll));
    return laneEl;
  }
  /** 「查看其余 N 条 / 收起」：单栏双列与筛选网格共用一个开关 */
  function buildKnowledgeMoreButton(kind, items, showAll) {
    return h('button', { type: 'button', class: 'knowledge-more',
      onClick: () => {
        const st = getState();
        if (kind === 'pitfall') st.knowledgeShowAllPitfalls = !showAll; else st.knowledgeShowAllTips = !showAll;
        renderHomeKnowledge();
      } }, showAll ? '收起' : `查看其余 ${items.length - KNOWLEDGE_PREVIEW_LIMIT} 条`);
  }

  function buildKnowledgeCard(item) {
    const project = item.project;
    const isLong = Array.from(item.text).length > 130 || (item.text.match(/\n/g) || []).length > 4;
    const expanded = getState().knowledgeExpanded.has(item.key);
    const bodyText = h('div', { class: `knowledge-card-body${isLong && !expanded ? ' is-clamped' : ''}${isLong && expanded ? ' is-expanded' : ''}` }, item.text);
    const card = h('article', `knowledge-card is-${item.kind}`, bodyText);
    if (isLong) {
      const toggle = h('button', { type: 'button', class: 'knowledge-expand',
        onClick: () => {
          const nowState = getState(), wasExpanded = nowState.knowledgeExpanded.has(item.key);
          if (wasExpanded) nowState.knowledgeExpanded.delete(item.key); else nowState.knowledgeExpanded.add(item.key);
          const now = !wasExpanded;
          // 只切换当前卡片，绝不整墙重建 DOM
          bodyText.classList.toggle('is-clamped', !now); bodyText.classList.toggle('is-expanded', now);
          toggle.textContent = now ? '收起' : '展开全文';
        } }, expanded ? '收起' : '展开全文');
      card.append(toggle);
    }
    // 第二层：来源 / 署名 / 时间统一弱化到底栏
    const sep = () => h('span', { class: 'knowledge-sep', attrs: { 'aria-hidden': 'true' } }, '·');
    const meta = h('div', 'knowledge-card-meta');
    const source = h('button', { type: 'button', class: 'knowledge-source', title: `进入项目：${project.name}`,
      onClick: () => onOpenProject?.(project) },
    project.name, h('span', { class: 'knowledge-source-arrow', attrs: { 'aria-hidden': 'true' } }, '›'));
    meta.append(source);
    if (project.finalVideoId) meta.append(h('span', 'knowledge-final', '已定稿'));
    if (project.summaryUpdatedBy) meta.append(sep(), h('span', 'knowledge-author', project.summaryUpdatedBy));
    meta.append(sep(), h('span', 'knowledge-time', relativeTime(item.at)));
    const copyBtn = h('button', { type: 'button', class: 'knowledge-copy', title: '复制这条经验',
      onClick: () => copyWithNotice(item.text, '已复制这条经验') }, '复制');
    card.append(h('div', 'knowledge-card-foot', meta, copyBtn));
    return card;
  }

  return { renderProjectSummary, renderHomeKnowledge, openForFinal, isEditing, resetForProject, syncEditorUI };
}
