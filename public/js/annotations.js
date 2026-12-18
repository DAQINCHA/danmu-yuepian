function setupCanvas(canvas) {
  const ctx = canvas.getContext('2d');
  const size = { w: 0, h: 0 };
  function fit() {
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return false;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    size.w = rect.width; size.h = rect.height;
    canvas.width = Math.round(rect.width * dpr); canvas.height = Math.round(rect.height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return true;
  }
  return { ctx, size, fit };
}

export function drawStrokes(ctx, strokes, width, height) {
  ctx.save();
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  for (const stroke of strokes) {
    if (!stroke.points || stroke.points.length < 2) continue;
    ctx.beginPath();
    ctx.strokeStyle = stroke.color || '#ff5a4d';
    ctx.lineWidth = Math.max(1, (stroke.width || 0.004) * width);
    ctx.shadowColor = 'rgba(0, 0, 0, 0.55)'; ctx.shadowBlur = Math.max(2, ctx.lineWidth * 0.7);
    const pts = stroke.points;
    ctx.moveTo(pts[0][0] * width, pts[0][1] * height);
    for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i][0] * width, pts[i][1] * height);
    ctx.stroke();
  }
  ctx.restore();
}

export function createAnnotationView(canvas) {
  const { ctx, size, fit } = setupCanvas(canvas);
  let lastIds = null;
  const isActive = (a, time) => time >= a.start - 0.03 && time < a.end;
  function render(annotations, time) {
    let count = 0, same = lastIds !== null;
    for (const a of annotations) {
      if (!isActive(a, time)) continue;
      if (same && lastIds[count] !== a.id) same = false;
      count += 1;
    }
    if (same && count === lastIds.length) return;
    const ids = [];
    ctx.clearRect(0, 0, size.w, size.h);
    ctx.save(); ctx.globalAlpha = 0.95;
    for (const a of annotations) {
      if (!isActive(a, time)) continue;
      ids.push(a.id); drawStrokes(ctx, a.strokes, size.w, size.h);
    }
    ctx.restore(); lastIds = ids;
  }
  function clear() { lastIds = null; ctx.clearRect(0, 0, size.w, size.h); }
  return {
    fit() { fit(); lastIds = null; if (size.w) ctx.clearRect(0, 0, size.w, size.h); },
    render,
    clear,
  };
}

export function createDrawPad(canvas, { onChange } = {}) {
  const { ctx, size, fit } = setupCanvas(canvas);
  let strokes = [], active = null, enabled = false, color = '#ff5a4d', width = 0.004, padRect = null;
  function redraw() { ctx.clearRect(0, 0, size.w, size.h); drawStrokes(ctx, strokes, size.w, size.h); }
  const clamp = (v) => Math.min(1, Math.max(0, v));
  function pointFrom(event) {
    const rect = padRect || (padRect = canvas.getBoundingClientRect());
    return [clamp((event.clientX - rect.left) / rect.width), clamp((event.clientY - rect.top) / rect.height)];
  }
  function drawSegment(stroke, from, to) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.strokeStyle = stroke.color || '#ff5a4d';
    ctx.lineWidth = Math.max(1, (stroke.width || 0.004) * size.w);
    ctx.shadowColor = 'rgba(0, 0, 0, 0.55)'; ctx.shadowBlur = Math.max(2, ctx.lineWidth * 0.7);
    ctx.moveTo(from[0] * size.w, from[1] * size.h);
    ctx.lineTo(to[0] * size.w, to[1] * size.h);
    ctx.stroke();
    ctx.restore();
  }
  canvas.addEventListener('pointerdown', (event) => {
    if (!enabled) return;
    event.preventDefault(); canvas.setPointerCapture(event.pointerId);
    padRect = canvas.getBoundingClientRect();
    strokes.push((active = { color, width, points: [pointFrom(event)] }));
    onChange?.();
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!enabled || !active) return;
    event.preventDefault();
    const next = pointFrom(event);
    const last = active.points[active.points.length - 1];
    if (Math.abs(next[0] - last[0]) < 0.0015 && Math.abs(next[1] - last[1]) < 0.0015) return;
    active.points.push(next);
    drawSegment(active, last, next);
  });
  const finish = () => {
    if (!active) return;
    if (active.points.length < 2) strokes.pop();
    active = null; padRect = null;
    redraw(); onChange?.();
  };
  canvas.addEventListener('pointerup', finish);
  canvas.addEventListener('pointercancel', finish);
  canvas.addEventListener('pointerleave', () => { if (active) finish(); });
  const wipe = () => { strokes = []; active = null; padRect = null; redraw(); onChange?.(); };
  return {
    fit() { fit(); padRect = null; redraw(); },
    setEnabled(next) {
      enabled = Boolean(next);
      if (!enabled) { active = null; padRect = null; }
    },
    setColor(next) { color = next; },
    undo() { strokes.pop(); redraw(); onChange?.(); },
    clear: wipe,
    reset: wipe,
    get strokes() { return strokes; },
  };
}
