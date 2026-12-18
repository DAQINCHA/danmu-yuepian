import test from 'node:test';
import assert from 'node:assert/strict';

/** 稳定序列化：对象键排序，数组保序，作为 visited 的规范编码 */
function stableEncode(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableEncode).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableEncode(value[k])}`).join(',')}}`;
}

function normalizeRules(rules, kind) {
  const list = rules == null ? [] : Array.isArray(rules) ? rules : [rules];
  return list.map((rule, index) => {
    if (typeof rule === 'function') return { name: rule.name || `${kind}#${index}`, check: rule };
    if (rule && typeof rule.check === 'function') return { name: rule.name || `${kind}#${index}`, check: rule.check };
    if (rule && typeof rule.predicate === 'function') return { name: rule.name || `${kind}#${index}`, check: rule.predicate };
    throw new Error(`invalid ${kind} rule at index ${index}`);
  });
}

/**
 * 有界状态空间 BFS 穷举模型检验器。
 * transitions(state) 返回 [{ action, next }]（也兼容 [action, next]）。
 * invariants / liveness 支持函数或 { name, check }，在每个可达状态逐一检查。
 * accepting(state) 用于活性目标可达性：至少有一个可达状态满足，否则报反例。
 */
export function bfsCheck({
  initial,
  encode = stableEncode,
  transitions,
  invariants = [],
  liveness = [],
  accepting = null,
  maxStates = 50000,
  label = 'model',
}) {
  if (typeof transitions !== 'function') throw new Error(`[${label}] transitions must be a function`);
  const safety = normalizeRules(invariants, 'invariant');
  const live = normalizeRules(liveness, 'liveness');
  const startKey = encode(initial);
  const visited = new Set([startKey]);
  const parent = new Map();
  const queue = [{ key: startKey, state: initial, depth: 0 }];
  let head = 0, states = 0, edges = 0, maxDepth = 0, acceptingKey = null;

  const pathOf = (key) => {
    const steps = [];
    let cur = key;
    while (parent.has(cur)) {
      const p = parent.get(cur);
      steps.push({ action: p.action, key: cur, state: p.state });
      cur = p.parentKey;
    }
    return steps.reverse();
  };
  const describe = (key) => {
    const steps = pathOf(key);
    return ['initial', ...steps.map((s) => `--${s.action}--> ${s.key}`)].join(' ');
  };
  const fail = (kind, name, key, detail = '') => {
    const err = new Error(`[${label}] ${kind} violation: ${name}${detail ? ` (${detail})` : ''}\n  state: ${key}\n  shortest path: ${describe(key)}`);
    err.counterexample = { invariant: name, state: key, path: pathOf(key) };
    throw err;
  };

  while (head < queue.length) {
    const node = queue[head++];
    states += 1;
    for (const rule of safety) {
      let ok;
      try { ok = rule.check(node.state); } catch (err) { fail('Safety', rule.name, node.key, `threw: ${err.message}`); }
      if (!ok) fail('Safety', rule.name, node.key);
    }
    for (const rule of live) {
      let ok;
      try { ok = rule.check(node.state); } catch (err) { fail('Liveness', rule.name, node.key, `threw: ${err.message}`); }
      if (!ok) fail('Liveness', rule.name, node.key);
    }
    if (accepting && acceptingKey === null && accepting(node.state)) acceptingKey = node.key;

    for (const edge of transitions(node.state) || []) {
      const action = Array.isArray(edge) ? edge[0] : (edge.action ?? edge.label ?? 'step');
      const next = Array.isArray(edge) ? edge[1] : (edge.next ?? edge.state);
      if (next === undefined) throw new Error(`[${label}] transition "${action}" produced undefined state`);
      edges += 1;
      const nextKey = encode(next);
      if (visited.has(nextKey)) continue;
      if (visited.size >= maxStates) {
        throw new Error(`[${label}] bounded search truncated at maxStates=${maxStates} before visiting ${nextKey}`);
      }
      visited.add(nextKey);
      parent.set(nextKey, { parentKey: node.key, action, state: next });
      const depth = node.depth + 1;
      if (depth > maxDepth) maxDepth = depth;
      queue.push({ key: nextKey, state: next, depth });
    }
  }
  if (accepting && acceptingKey === null) {
    fail('Liveness', 'accepting-reachability', startKey, `no accepting state reachable in ${states} states`);
  }
  return {
    label, states, edges, visited, maxDepth, acceptingKey,
    pathToAccepting: acceptingKey ? pathOf(acceptingKey) : [],
  };
}

/* ── Model A：项目锁与密码代次非干扰状态机 ───────────────────────── */

const canAccessA = (s, i) => s.lock === 'none' || s.tickets[i] === s.lock;
function observeA(s, i) {
  const access = canAccessA(s, i);
  return {
    access,
    video: s.owner === 'p1' ? (access ? 'p1' : 'hidden') : 'none',
    summary: access ? s.sec : 'redacted',
    presence: access ? s.presence : null,
  };
}
function transitionsA(s) {
  const out = [];
  const push = (action, next) => out.push({ action, next });
  if (s.lock === 'none') push('lock:gen1', { ...s, lock: 'gen1' });
  if (s.lock === 'gen1') {
    const tickets = [...s.tickets];
    tickets[0] = 'gen2';
    push('changePassword:gen2', { ...s, lock: 'gen2', tickets });
  }
  if (s.lock !== 'none') push('cancelPassword', { ...s, lock: 'none', tickets: [null, null] });
  for (let i = 0; i < 2; i += 1) {
    if (s.lock !== 'none' && s.tickets[i] !== s.lock) {
      const tickets = [...s.tickets];
      tickets[i] = s.lock;
      push(`unlock:observer${i}`, { ...s, tickets });
    }
  }
  if (s.owner === null) push('moveVideoIn', { ...s, owner: 'p1' });
  else push('moveVideoOut', { ...s, owner: null });
  push('editSummarySec', { ...s, sec: s.sec ? 0 : 1 });
  push('pushPresence:p1', { ...s, presence: s.presence ? 0 : 1 });
  return out;
}

test('Model A: Lock & Pass-Epoch Non-Interference (0 counterexamples)', () => {
  const result = bfsCheck({
    label: 'Model A',
    initial: { lock: 'none', owner: null, tickets: [null, null], sec: 0, presence: 0 },
    transitions: transitionsA,
    invariants: [
      {
        name: 'Revocation',
        check(s) {
          for (let i = 0; i < 2; i += 1) {
            if (s.lock !== 'none' && s.tickets[i] !== s.lock && canAccessA(s, i)) return false;
          }
          return true;
        },
      },
      {
        name: 'NonInterference',
        check(s) {
          for (let i = 0; i < 2; i += 1) {
            if (canAccessA(s, i)) continue;
            const base = stableEncode(observeA(s, i));
            if (stableEncode(observeA({ ...s, sec: s.sec ? 0 : 1 }, i)) !== base) return false;
            if (stableEncode(observeA({ ...s, presence: s.presence ? 0 : 1 }, i)) !== base) return false;
          }
          return true;
        },
      },
    ],
    accepting: (s) => s.lock === 'gen2' && s.owner === 'p1' && s.sec === 1 && s.presence === 1,
  });
  assert.ok(result.states > 0 && result.visited.size === result.states);
  assert.ok(result.states < 50000);
});
/* ── Model B：项目定稿与双栏总结门槛状态机 ───────────────────────── */

const LANE_STATES = ['empty', 'short', 'valid', 'exempt'];
const summaryReady = (pitfalls, tips) => pitfalls === 'exempt' || tips === 'exempt' || (pitfalls === 'valid' && tips === 'valid');
const videoLoc = (s, id) => (id === 'v1' ? s.v1 : s.v2);
function withLoc(s, id, value) {
  const next = { ...s, [id]: value };
  if (next.finalId === id && value !== 'p1') next.finalId = null;
  return next;
}
function transitionsB(s) {
  const out = [];
  const push = (action, next) => out.push({ action, next });
  for (const id of ['v1', 'v2']) {
    const loc = s[id];
    if (s.pExists && loc !== 'p1') push(`uploadToProject:${id}`, { ...s, [id]: 'p1' });
    if (loc === 'p1') push(`moveOut:${id}`, withLoc(s, id, 'loose'));
    if (loc !== 'absent') push(`deleteVideo:${id}`, withLoc(s, id, 'absent'));
  }
  if (s.pExists) {
    for (const p of LANE_STATES) {
      for (const t of LANE_STATES) {
        if (p === s.pitfalls && t === s.tips) continue;
        if (s.finalId !== null && !summaryReady(p, t)) continue; // 已定稿不得改成不达标总结
        push(`editSummary:${p}/${t}`, { ...s, pitfalls: p, tips: t });
      }
    }
    for (const id of ['v1', 'v2']) {
      if (s[id] === 'p1' && s.finalId !== id && summaryReady(s.pitfalls, s.tips)) {
        push(`setFinal:${id}`, { ...s, finalId: id });
      }
    }
    if (s.finalId !== null) push('clearFinal', { ...s, finalId: null });
    const deleted = { ...s, pExists: false, finalId: null };
    if (deleted.v1 === 'p1') deleted.v1 = 'loose';
    if (deleted.v2 === 'p1') deleted.v2 = 'loose';
    push('deleteProject', deleted);
  }
  return out;
}

test('Model B: Finalization-Summary Gate (0 counterexamples)', () => {
  const result = bfsCheck({
    label: 'Model B',
    initial: { pExists: true, v1: 'p1', v2: 'loose', finalId: null, pitfalls: 'empty', tips: 'empty' },
    transitions: transitionsB,
    invariants: [
      { name: 'ReferentialIntegrity', check: (s) => s.finalId === null || (s.pExists && videoLoc(s, s.finalId) === 'p1') },
      { name: 'SummaryGate', check: (s) => s.finalId === null || summaryReady(s.pitfalls, s.tips) },
      { name: 'DeletePreservesVideos', check: (s) => s.pExists || (s.v1 !== 'p1' && s.v2 !== 'p1' && s.finalId === null) },
    ],
    accepting: (s) => s.pExists && s.finalId === 'v1' && videoLoc(s, 'v1') === 'p1',
  });
  assert.ok(result.states > 0 && result.visited.size === result.states);
  assert.ok(result.states < 50000);
});
/* ── Model C：媒体并发提取与删片取消状态机 ───────────────────────── */

function transitionsC(s) {
  const out = [];
  const push = (action, next) => out.push({ action, next });
  if (s.videoExists && s.job === 'idle') push('enqueue', { ...s, job: 'queued' });
  if (s.videoExists && s.job === 'queued') push('start', { ...s, job: 'running' });
  if (s.videoExists) {
    const job = s.job === 'queued' || s.job === 'running' ? 'cancelled' : s.job;
    push('deleteVideo:concurrent', { ...s, videoExists: false, job, imgOnDisk: false, metaOnDisk: false });
  }
  if (s.job === 'running') {
    if (s.videoExists && s.job !== 'cancelled' && !s.imgOnDisk) push('childWriteImage', { ...s, imgOnDisk: true });
    if (s.imgOnDisk && s.videoExists && s.job !== 'cancelled' && !s.metaOnDisk) push('writeMeta', { ...s, metaOnDisk: true });
    push('finish', { ...s, job: 'idle' });
  }
  return out;
}

test('Model C: Media Worker Cancellation & No-Orphans (0 counterexamples)', () => {
  const result = bfsCheck({
    label: 'Model C',
    initial: { videoExists: true, job: 'idle', imgOnDisk: false, metaOnDisk: false },
    transitions: transitionsC,
    invariants: [
      { name: 'NoOrphanAfterDelete', check: (s) => s.videoExists || s.job === 'running' || (!s.imgOnDisk && !s.metaOnDisk) },
      { name: 'AtomicMetaImpliesImage', check: (s) => !s.metaOnDisk || s.imgOnDisk },
    ],
    accepting: (s) => s.videoExists && s.job === 'idle' && s.imgOnDisk && s.metaOnDisk,
  });
  assert.ok(result.states > 0 && result.visited.size === result.states);
  assert.ok(result.states < 50000);
});
/* ── Model D：前端导航、热切缓存与弹窗栈状态机 ───────────────────── */

const MODALS = ['lock', 'help', 'report'];
function escStepD(s) {
  if (s.modals.length > 0) return { ...s, modals: s.modals.slice(0, -1) };
  if (s.drawing) return { ...s, drawing: false, strokes: false };
  return s;
}
function transitionsD(s) {
  const out = [];
  const push = (action, next) => out.push({ action, next });
  for (const target of ['A', 'B']) {
    if (target === s.vid) continue;
    push(`navigate:${target}`, {
      ...s,
      vid: target,
      epoch: (s.epoch + 1) % 4,
      blobOwner: 'none',
      drawing: false,
      strokes: false,
    });
  }
  if (s.vid !== 'none' && s.hotSwapEpoch === 'none' && s.blobOwner !== s.vid) {
    push('startHotSwap', { ...s, hotSwapEpoch: s.epoch });
  }
  if (s.hotSwapEpoch !== 'none') {
    if (s.hotSwapEpoch === s.epoch && s.vid !== 'none') {
      push('hotSwapCallback:valid', { ...s, blobOwner: s.vid, hotSwapEpoch: 'none' });
    } else {
      push('hotSwapCallback:stale', { ...s, hotSwapEpoch: 'none' });
    }
  }
  if (s.vid !== 'none' && !s.drawing) push('enterDraw', { ...s, drawing: true, strokes: false });
  if (s.drawing) {
    push('exitDraw', { ...s, drawing: false, strokes: false });
    if (!s.strokes) push('drawStroke', { ...s, strokes: true });
  }
  for (const modal of MODALS) {
    if (!s.modals.includes(modal)) push(`openModal:${modal}`, { ...s, modals: [...s.modals, modal] });
  }
  push('esc', escStepD(s));
  return out;
}

test('Model D: Navigation / HotSwap / Esc Stack (0 counterexamples)', () => {
  const result = bfsCheck({
    label: 'Model D',
    initial: {
      vid: 'none', epoch: 0, blobOwner: 'none', hotSwapEpoch: 'none',
      drawing: false, strokes: false, modals: [],
    },
    transitions: transitionsD,
    invariants: [
      { name: 'NoDanglingBlob', check: (s) => s.blobOwner === 'none' || s.blobOwner === s.vid },
      {
        name: 'StaleHotSwapIgnored',
        check: (s) => s.hotSwapEpoch === 'none' || s.hotSwapEpoch === s.epoch || s.blobOwner === 'none',
      },
      {
        name: 'EscSinglePopPreservesStrokes',
        check(s) {
          const next = escStepD(s);
          if (s.modals.length > 0) {
            if (next.modals.length !== s.modals.length - 1) return false;
            if (s.modals.slice(0, -1).some((modal, i) => next.modals[i] !== modal)) return false;
            if (s.drawing && s.strokes && !(next.drawing && next.strokes)) return false;
            return true;
          }
          return !(s.drawing && next.drawing);
        },
      },
    ],
    accepting: (s) => s.vid !== 'none' && s.blobOwner === s.vid && s.drawing && s.strokes,
  });
  assert.ok(result.states > 0 && result.visited.size === result.states);
  assert.ok(result.states < 50000);
});
