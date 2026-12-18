const SVG_NS = 'http://www.w3.org/2000/svg';
function appendChildren(el, children) {
  for (const child of children) { if (child == null || child === false) continue; if (Array.isArray(child)) appendChildren(el, child); else el.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child); }
}
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  let p = props;
  if (typeof p === 'string') p = { class: p };
  else if (p == null || typeof p !== 'object' || Array.isArray(p) || (typeof Node !== 'undefined' && p instanceof Node)) {
    if (p != null) children.unshift(p);
    p = {};
  }
  for (const [k, v] of Object.entries(p)) {
    if (v == null || v === false) continue;
    if (k === 'class' || k === 'className') el.className = String(v);
    else if (k === 'text') el.textContent = String(v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'style') { if (typeof v === 'string') el.style.cssText = v; else for (const [sk, sv] of Object.entries(v)) sk.includes('-') ? el.style.setProperty(sk, sv) : (el.style[sk] = sv); }
    else if (k === 'attrs') { for (const [ak, av] of Object.entries(v)) el.setAttribute(ak, av); }
    else if (k === 'on') { for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev.replace(/^on/i, '').toLowerCase(), fn); }
    else if (/^on[A-Z]/.test(k)) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k in el) el[k] = v;
    else el.setAttribute(k, v);
  }
  appendChildren(el, children);
  return el;
}
function svgNode(tag, attrs = {}) { const node = document.createElementNS(SVG_NS, tag); for (const [k, v] of Object.entries(attrs || {})) if (v != null) node.setAttribute(k, v); return node; }
function svgChild(spec) {
  if (spec == null || spec === false) return null;
  if (typeof spec === 'string') return svgNode('path', { d: spec });
  if (Array.isArray(spec)) {
    const g = svgNode('g');
    for (const item of spec) { const c = svgChild(item); if (c) g.appendChild(c); }
    return g;
  }
  const { tag, attrs, children, ...rest } = spec;
  let kind = tag || (rest.circle ? 'circle' : rest.rect ? 'rect' : rest.g ? 'g' : rest.path !== undefined || rest.d !== undefined ? 'path' : rest.r !== undefined ? 'circle' : 'path');
  let data = { ...rest }, kids = children;
  if (rest.circle) data = { ...rest, ...rest.circle };
  else if (rest.rect) data = { ...rest, ...rest.rect };
  else if (rest.g) kids = rest.g;
  else if (rest.path !== undefined) data = { ...rest, d: rest.d ?? rest.path };
  delete data.path; delete data.circle; delete data.rect; delete data.g;
  const node = svgNode(kind, { ...data, ...(attrs || {}) });
  if (kids) for (const item of kids) { const c = svgChild(item); if (c) node.appendChild(c); }
  return node;
}
export function svgEl(viewBox, paths = [], attrs = {}) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  if (viewBox != null) svg.setAttribute('viewBox', viewBox);
  for (const [k, v] of Object.entries(attrs || {})) if (v != null) svg.setAttribute(k, v);
  for (const spec of paths || []) { const node = svgChild(spec); if (node) svg.appendChild(node); }
  return svg;
}
const storage = () => globalThis.localStorage;
export const kvStore = {
  get(key, fallback = '') { try { const v = storage()?.getItem(key); return v == null ? fallback : v; } catch { return fallback; } },
  set(key, value) { try { storage()?.setItem(key, String(value)); } catch {} },
  remove(key) { try { storage()?.removeItem(key); } catch {} },
  getJson(key, fallback) { try { const raw = storage()?.getItem(key); return raw == null ? fallback : JSON.parse(raw); } catch { return fallback; } },
  setJson(key, value) { try { storage()?.setItem(key, JSON.stringify(value)); } catch {} },
};
export function focusEnd(input) {
  if (!input) return;
  input.focus?.();
  try { const end = input.value?.length ?? 0; input.setSelectionRange?.(end, end); } catch {}
}
export async function copyText(text) {
  const value = String(text ?? '');
  try { if (navigator?.clipboard?.writeText) { await navigator.clipboard.writeText(value); return true; } } catch {}
  let ta = null;
  try {
    ta = document.createElement('textarea'); ta.value = value; ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0'; document.body.appendChild(ta);
    ta.select(); ta.setSelectionRange?.(0, ta.value.length);
    return Boolean(document.execCommand('copy'));
  } catch { return false; } finally { ta?.remove?.(); }
}
function fitBox(stageW, stageH, ratio) {
  let width, height;
  if (stageW / stageH > ratio) { height = stageH; width = height * ratio; } else { width = stageW; height = width / ratio; }
  if (width > stageW) { width = stageW; height = width / ratio; }
  if (height > stageH) { height = stageH; width = height * ratio; }
  return { width, height };
}
export function computeFit(stageW, stageH, videoW, videoH, { compareMode = '', isStacked = false, isFullscreen = false } = {}) {
  const aspect = videoW / videoH;
  if (!(stageW > 0 && stageH > 0 && aspect > 0 && Number.isFinite(aspect))) return { width: 0, height: 0, splitVertical: false };
  if (compareMode !== 'split') return { ...fitBox(stageW, stageH, aspect), splitVertical: false };
  if (isStacked && !isFullscreen) return { ...fitBox(stageW, stageH, aspect * 2), splitVertical: false };
  const lr = fitBox(stageW, stageH, aspect * 2), tb = fitBox(stageW, stageH, aspect / 2);
  const areaLR = (lr.width / 2) * lr.height, areaTB = tb.width * (tb.height / 2);
  return areaTB > areaLR ? { ...tb, splitVertical: true } : { ...lr, splitVertical: false };
}
