/** 审片报告 PDF（浏览器端，零依赖）：每页画到 A4 画布再编码 JPEG，以 /DCTDecode 写进最小 PDF（文字不可选中/搜索）。 */
const PAGE_W = 1240, PAGE_H = 1754, RENDER_SCALE = 2, JPEG_QUALITY = 0.85;
const MARGIN_X = 96, MARGIN_TOP = 90, MARGIN_BOTTOM = 100;
const CONTENT_W = PAGE_W - MARGIN_X * 2, BOTTOM = PAGE_H - MARGIN_BOTTOM;
const SANS = '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", sans-serif';
const MONO = `ui-monospace, SFMono-Regular, Menlo, Consolas, ${SANS}`;
const COLORS = { text: '#16181d', dim: '#5b6270', faint: '#8a909c', line: '#dde1e7', accent: '#1f7f86', time: '#8a6100', ok: '#2f9e77', itemBg: '#f7f8fa' };
/** 弹幕的署名色是给深色背景配的浅色，印在白纸上压暗一些 */
function inkColor(hex) {
  const match = /^#([0-9a-f]{6})$/i.exec(hex || '');
  if (!match) return COLORS.accent;
  const n = parseInt(match[1], 16);
  const mix = (shift) => Math.round(((n >> shift) & 255) * 0.58);
  return `rgb(${mix(16)}, ${mix(8)}, ${mix(0)})`;
}
/** 去掉正文前后的空行，中间的换行保留 */
function trimEdgeBlankLines(lines) {
  let start = 0, end = lines.length;
  while (start < end && !String(lines[start] ?? '').trim()) start += 1;
  while (end > start && !String(lines[end - 1] ?? '').trim()) end -= 1;
  return lines.slice(start, end);
}
// 按 ctx.font 分桶缓存字符 / 短词宽度，避免每加一个字都重新 measureText 整行
const widthCache = new Map();
function measure(ctx, token) {
  let bucket = widthCache.get(ctx.font);
  if (!bucket) widthCache.set(ctx.font, bucket = new Map());
  let width = bucket.get(token);
  if (width === undefined) { width = ctx.measureText(token).width; bucket.set(token, width); }
  return width;
}
/** 中文按字断行；连续的英文 / 数字尽量整词换行，单词比一行还长时再按字断 */
function wrapText(ctx, text, width) {
  const lines = [];
  for (const paragraph of String(text ?? '').split('\n')) {
    const tokens = paragraph.match(/[A-Za-z0-9_\-.,:;!?'"()\[\]@#%&+=/\\]+\s*|\s+|./gsu) || [''];
    let line = '', lineW = 0;
    for (const token of tokens) {
      const tokenW = measure(ctx, token);
      if (lineW + tokenW <= width) { line += token; lineW += tokenW; continue; }
      if (line.trim()) lines.push(line.trimEnd());
      line = ''; lineW = 0;
      if (tokenW <= width) { line = token.trimStart(); lineW = measure(ctx, line); continue; }
      for (const ch of token) {
        const chW = measure(ctx, ch);
        if (line && lineW + chW > width) { lines.push(line); line = ch; lineW = chW; }
        else { line += ch; lineW += chW; }
      }
    }
    lines.push(line.trimEnd());
  }
  return lines;
}
function loadImage(url) {
  return new Promise((resolve) => {
    if (!url) return resolve(null);
    const img = new Image();
    img.onload = () => resolve(img); img.onerror = () => resolve(null);
    img.src = url;
  });
}
function canvasToJpeg(canvas) {
  return new Promise((resolve, reject) => canvas.toBlob(async (blob) => {
    if (!blob) return reject(new Error('生成 PDF 页面失败'));
    resolve(new Uint8Array(await blob.arrayBuffer()));
  }, 'image/jpeg', JPEG_QUALITY));
}
/* ── 排版 ─────────────────────────────────────────────────────────── */
function createPager(footerText, onPage) {
  let canvas = null, ctx = null, pageNo = 0, y = MARGIN_TOP;
  function start() {
    canvas = document.createElement('canvas'); canvas.width = PAGE_W * RENDER_SCALE; canvas.height = PAGE_H * RENDER_SCALE;
    ctx = canvas.getContext('2d'); ctx.setTransform(RENDER_SCALE, 0, 0, RENDER_SCALE, 0, 0);
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, PAGE_W, PAGE_H); ctx.textBaseline = 'alphabetic';
    pageNo += 1; y = MARGIN_TOP;
  }
  async function finish() {
    if (!canvas) return;
    ctx.save(); ctx.font = `15px ${SANS}`; ctx.fillStyle = COLORS.faint; ctx.textAlign = 'center';
    ctx.fillText(`${footerText} · 第 ${pageNo} 页`, PAGE_W / 2, PAGE_H - 50); ctx.restore();
    const jpeg = await canvasToJpeg(canvas);
    onPage({ jpeg, width: canvas.width, height: canvas.height });
    canvas.width = 0; canvas.height = 0; canvas = null; // 尽快释放大画布
  }
  return {
    get ctx() { return ctx; },
    get y() { return y; },
    set y(value) { y = value; },
    start, finish,
    /** 剩余空间不够 h 就翻页；本页一点都没画时不翻（避免超高内容死循环） */
    async ensure(h) {
      if (y + h <= BOTTOM || y <= MARGIN_TOP + 0.5) return;
      await finish(); start();
    },
  };
}
function setFont(ctx, size, weight = 400, family = SANS) {
  ctx.font = `${weight} ${size}px ${family}`;
}
const ITEM = { padX: 18, padY: 14, head: 22, headGap: 8, text: 21, textLine: 32, reply: 18, replyLine: 27, replyIndent: 22, gap: 12 };
/** 正文行（可选删除线），lead 与 text 共用 */
function drawBody(c, text, x, base, done) {
  setFont(c, ITEM.text); c.fillStyle = done ? COLORS.faint : COLORS.text;
  c.fillText(text, x, base);
  if (done && text) c.fillRect(x, base - 7, c.measureText(text).width, 1.5);
}
/** 一条意见：先量出各行，再逐行画；超过一页的长文本按行分页 */
async function drawItem(pager, item) {
  const { ctx } = pager;
  const textW = CONTENT_W - ITEM.padX * 2 - 44;
  const hasMeta = Boolean(item.time || item.author || item.extra);
  // 只有编号时，正文跟编号同一行，避免表头空出一行再缩进
  const x0 = MARGIN_X + ITEM.padX;
  const tx = x0 + 44;
  const indexLabel = String(item.index + 1).padStart(2, '0');
  setFont(ctx, 17, 500, MONO); const leadX = x0 + ctx.measureText(indexLabel).width + 12;
  const leadWidth = Math.max(80, MARGIN_X + CONTENT_W - ITEM.padX - leadX);
  const body = String(item.text ?? '').replace(/\r\n?/g, '\n').trim();
  setFont(ctx, ITEM.text); const textLines = trimEdgeBlankLines(wrapText(ctx, body, hasMeta ? textW : leadWidth));
  setFont(ctx, ITEM.reply);
  const replyBlocks = (item.replies || []).map((reply) => {
    // author 为 null = 报告设成不显示名字
    const label = reply.author ? `↳ ${reply.author}` : '↳';
    setFont(ctx, ITEM.reply, 650); const labelW = ctx.measureText(label).width + 10;
    setFont(ctx, ITEM.reply);
    const lines = wrapText(ctx, reply.text, Math.max(120, textW - ITEM.replyIndent - labelW));
    return { reply, label, labelW, lines };
  });
  // 有时间码或署名时，第一行是表头，正文紧接着；否则编号和第一行正文同一行
  const rows = [];
  if (!hasMeta && textLines.length) {
    rows.push({ type: 'lead', h: ITEM.textLine, line: textLines[0] });
    for (const line of textLines.slice(1)) rows.push({ type: 'text', h: ITEM.textLine, line, x: leadX });
  } else {
    rows.push({ type: 'head', h: ITEM.head + 4 });
    for (const line of textLines) rows.push({ type: 'text', h: ITEM.textLine, line });
  }
  if (replyBlocks.length) rows.push({ type: 'space', h: 6 });
  for (const block of replyBlocks) block.lines.forEach((line, i) => rows.push({ type: 'reply', h: ITEM.replyLine, line, block, first: i === 0 }));
  // 表头 + 至少两行正文放在一起，别把署名孤零零留在页尾
  await pager.ensure(ITEM.padY + rows.slice(0, 3).reduce((s, r) => s + r.h, 0));
  const drawBox = (c, top, bottom) => {
    c.save();
    c.fillStyle = COLORS.itemBg; c.strokeStyle = COLORS.line; c.lineWidth = 1.5;
    c.beginPath();
    if (c.roundRect) c.roundRect(MARGIN_X, top, CONTENT_W, bottom - top, 12);
    else c.rect(MARGIN_X, top, CONTENT_W, bottom - top);
    c.fill(); c.stroke();
    // 左侧署名色细条
    c.fillStyle = inkColor(item.color); c.fillRect(MARGIN_X, top + 10, 4, Math.max(0, bottom - top - 20));
    c.restore();
  };
  let i = 0, bottom = pager.y;
  while (i < rows.length) {
    if (i > 0) { pager.y = BOTTOM + 1; await pager.ensure(Number.POSITIVE_INFINITY); }
    const top = pager.y;
    let y = top + ITEM.padY, j = i, h = 0;
    // 先算出本页能放下的行，再画底框，最后画字
    while (j < rows.length && (j === i || y + h + rows[j].h + ITEM.padY / 2 <= BOTTOM)) { h += rows[j].h; j += 1; }
    const c = pager.ctx;
    bottom = y + h + ITEM.padY / 2;
    drawBox(c, top, bottom);
    for (; i < j; i += 1) {
      const row = rows[i];
      if (row.type === 'head' || row.type === 'lead') {
        const base = y + (row.type === 'lead' ? ITEM.textLine - 9 : ITEM.head - 4);
        setFont(c, 17, 500, MONO); c.fillStyle = COLORS.faint;
        c.fillText(indexLabel, x0, base);
        let hx = tx;
        if (item.time) {
          setFont(c, 18, 600, MONO); c.fillStyle = COLORS.time; c.fillText(item.time, hx, base);
          hx += c.measureText(item.time).width + 14;
        }
        if (item.author) {
          setFont(c, 18, 650); c.fillStyle = inkColor(item.color); c.fillText(item.author, hx, base);
          hx += c.measureText(item.author).width + 14;
        }
        if (item.extra) {
          setFont(c, 16); c.fillStyle = COLORS.faint; c.fillText(item.extra, hx, base);
        }
        if (row.type === 'lead') drawBody(c, row.line, leadX, base, item.done);
      } else if (row.type === 'text') {
        drawBody(c, row.line, row.x || tx, y + ITEM.textLine - 9, item.done);
      } else if (row.type === 'reply') {
        const base = y + ITEM.replyLine - 8, rx = tx + ITEM.replyIndent;
        c.fillStyle = COLORS.line; c.fillRect(tx + 4, y, 3, row.h);
        if (row.first) {
          setFont(c, ITEM.reply, 650); c.fillStyle = inkColor(row.block.reply.color);
          c.fillText(row.block.label, rx, base);
        }
        setFont(c, ITEM.reply); c.fillStyle = '#3a3f48';
        c.fillText(row.line, rx + row.block.labelW, base);
      }
      y += row.h;
    }
  }
  pager.y = bottom + ITEM.gap;
}
async function drawSection(pager, section) {
  const { ctx } = pager;
  const headingH = section.heading ? 44 : 0;
  const captionH = section.imageCaption ? 30 : 0;
  let img = section.image ? await loadImage(section.image) : null;
  let imgW = 0, imgH = 0;
  if (img && img.naturalWidth) {
    imgW = Math.min(CONTENT_W * 0.82, img.naturalWidth); imgH = (img.naturalHeight / img.naturalWidth) * imgW;
    if (imgH > 620) { imgW *= 620 / imgH; imgH = 620; }
  } else img = null;
  const imageBlock = img ? imgH + captionH + 14 : (section.image || section.imageCaption ? captionH : 0);
  // 标题和截帧放在同一页，再带上第一条意见的开头
  await pager.ensure(headingH + imageBlock + 110);
  let y = pager.y;
  const c = pager.ctx || ctx;
  if (section.heading) {
    c.fillStyle = COLORS.accent; c.fillRect(MARGIN_X, y + 6, 5, 26);
    setFont(c, 22, 700); c.fillText(section.heading, MARGIN_X + 18, y + 28);
    y += headingH;
  }
  if (img) {
    c.drawImage(img, MARGIN_X, y, imgW, imgH);
    c.strokeStyle = '#c9ced6'; c.lineWidth = 1.5; c.strokeRect(MARGIN_X, y, imgW, imgH);
    y += imgH + 6;
  }
  if (section.imageCaption) {
    setFont(c, 15, 500, MONO); c.fillStyle = img ? COLORS.faint : '#c0392b';
    c.fillText(img ? section.imageCaption : `${section.imageCaption}（截帧失败）`, MARGIN_X, y + 18);
    y += captionH;
  }
  if (imageBlock) y += 8;
  pager.y = y;
  for (const item of section.items) await drawItem(pager, item);
  pager.y += section.heading ? 18 : 0;
}
async function drawHeader(pager, model) {
  const c = pager.ctx;
  let y = pager.y;
  setFont(c, 34, 700); c.fillStyle = COLORS.text;
  for (const line of wrapText(c, model.title, CONTENT_W)) { c.fillText(line, MARGIN_X, y + 36); y += 48; }
  setFont(c, 18); c.fillStyle = COLORS.dim;
  for (const line of model.meta || []) {
    for (const part of wrapText(c, line, CONTENT_W)) { c.fillText(part, MARGIN_X, y + 24); y += 30; }
  }
  if (model.summary) {
    setFont(c, 18, 600); c.fillStyle = COLORS.accent;
    c.fillText(model.summary, MARGIN_X, y + 26); y += 34;
  }
  // 表头和正文之间只留一条细分隔线
  c.fillStyle = COLORS.line; c.fillRect(MARGIN_X, y + 14, CONTENT_W, 1.5);
  pager.y = y + 40;
}
/* ── PDF 封装 ─────────────────────────────────────────────────────── */
const encoder = new TextEncoder();
/** pages: { jpeg: Uint8Array, width, height }[] -> 一页一张图的 PDF（A4，595×842pt） */
export function buildImagePdf(pages, { title = '' } = {}) {
  const chunks = [], offsets = [];
  let length = 0;
  const push = (part) => {
    const bytes = typeof part === 'string' ? encoder.encode(part) : part;
    chunks.push(bytes); length += bytes.length;
  };
  const objStart = (n) => { offsets[n] = length; push(`${n} 0 obj\n`); };
  // 对象编号：1 Catalog，2 Pages，3 Info，之后每页 3 个（Page、内容流、图片）
  const pageObj = (i) => 4 + i * 3, W = 595.28, H = 841.89;
  push('%PDF-1.4\n');
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])); // 二进制标记行
  objStart(1); push('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objStart(2);
  push(`<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${pageObj(i)} 0 R`).join(' ')}] >>\nendobj\n`);
  // Info 里的标题用 UTF-16BE 十六进制串，中文不乱码
  const hex = ['FEFF', ...[...String(title)].flatMap((ch) => {
    const code = ch.codePointAt(0), v = code - 0x10000;
    return code <= 0xffff ? [code.toString(16).padStart(4, '0')]
      : [(0xd800 + (v >> 10)).toString(16), (0xdc00 + (v & 0x3ff)).toString(16)];
  })].join('').toUpperCase();
  objStart(3); push(`<< /Title <${hex}> /Producer (danmu-yuepian) >>\nendobj\n`);
  pages.forEach((page, i) => {
    const p = pageObj(i);
    objStart(p);
    push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im${i} ${p + 2} 0 R >> >> /Contents ${p + 1} 0 R >>\nendobj\n`);
    const content = `q\n${W} 0 0 ${H} 0 0 cm\n/Im${i} Do\nQ\n`;
    objStart(p + 1); push(`<< /Length ${encoder.encode(content).length} >>\nstream\n${content}endstream\nendobj\n`);
    objStart(p + 2);
    push(`<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>\nstream\n`);
    push(page.jpeg); push('\nendstream\nendobj\n');
  });
  const total = 4 + pages.length * 3, xrefAt = length;
  let xref = `xref\n0 ${total}\n0000000000 65535 f \n`;
  for (let n = 1; n < total; n += 1) xref += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  push(xref); push(`trailer\n<< /Size ${total} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`);
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of chunks) { out.set(part, at); at += part.length; }
  return out;
}
/** 把报告 model 排成若干 A4 页，返回 PDF 的字节 */
export async function renderReportPdf(model) {
  const pages = [];
  const pager = createPager(model.footer || model.title, (page) => pages.push(page));
  pager.start();
  await drawHeader(pager, model);
  if (!model.sections.length && model.empty) {
    setFont(pager.ctx, 20);
    pager.ctx.fillStyle = COLORS.dim;
    pager.ctx.fillText(model.empty, MARGIN_X, pager.y + 24);
  }
  for (const section of model.sections) await drawSection(pager, section);
  await pager.finish();
  return buildImagePdf(pages, { title: model.title });
}
