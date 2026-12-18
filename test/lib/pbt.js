/** 轻量零依赖属性测试：SplitMix32 确定性随机 + 自动 shrink，支持同步/异步 predicate。 */
const DEFAULT_SEED = 0x517cc1b7, DEFAULT_RUNS = 120;
const ASCII = Array.from("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-.,:;!?/\\'\"<>()[]{}\n\r\t");
const UNICODE = Array.from(new Set([
  ...Array.from("abcXYZ012 _-.,:;!?'\"<>\n\r\t"),
  ...Array.from('弹幕阅片审片员甲乙丙丁你好世界镜头剪辑'), '😀', '🎬', '👍',
]));
const WEIRD = [NaN, Infinity, -Infinity, -0, 0, -1, 1e9];

function bounds(min, max, trunc = false) {
  let a = Number(min), b = Number(max);
  if (!Number.isFinite(a) || !Number.isFinite(b)) throw new TypeError('min/max 必须是有限数字');
  if (trunc) { a = Math.trunc(a); b = Math.trunc(b); }
  return a <= b ? [a, b] : [b, a];
}
const iter = (v) => (!v ? [] : typeof v[Symbol.iterator] === 'function' ? v : [v]);

export function createRng(seed = DEFAULT_SEED) {
  const n = Number(seed);
  let state = (Number.isFinite(n) ? n : DEFAULT_SEED) >>> 0;
  function nextUint32() {
    state = (state + 0x9e3779b9) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 16), 0x21f0aaad);
    z = Math.imul(z ^ (z >>> 15), 0x735a2d97);
    return (z ^ (z >>> 15)) >>> 0;
  }
  const nextFloat = () => nextUint32() / 0x100000000;
  return {
    nextUint32, nextFloat,
    int(min, max) { const [lo, hi] = bounds(min, max, true); return lo + Math.floor(nextFloat() * (hi - lo + 1)); },
    bool(p = 0.5) { return nextFloat() < p; },
    pick(arr) { return Array.isArray(arr) && arr.length ? arr[Math.floor(nextFloat() * arr.length)] : undefined; },
  };
}

function* shrinkInt(v, lo, hi) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return;
  v = Math.trunc(v);
  for (const c of [lo <= 0 && 0 <= hi ? 0 : lo, Math.trunc(v / 2), v > 0 ? v - 1 : v + 1]) {
    if (c >= lo && c <= hi && c !== v) yield c;
  }
}

function* shrinkFloat(v, lo, hi) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return;
  for (const c of [lo <= 0 && 0 <= hi ? 0 : lo, Math.trunc(v), v / 2, v > 0 ? v - 1 : v + 1]) {
    if (Number.isFinite(c) && c >= lo && c <= hi && !Object.is(c, v)) yield c;
  }
}

function* shrinkString(v, lo, pool) {
  if (typeof v !== 'string') return;
  const a = Array.from(v);
  if (a.length > lo) {
    if (!lo) yield '';
    yield a.slice(0, lo).join('');
    if (a.length > 1) yield a.slice(0, Math.floor(a.length / 2)).join('');
    if (a.length - 1 >= lo) { yield a.slice(1).join(''); yield a.slice(0, -1).join(''); }
  }
  for (let i = 0; i < Math.min(a.length, 32); i += 1) {
    if (a[i] !== pool[0]) { const c = a.slice(); c[i] = pool[0]; yield c.join(''); }
  }
}

function strArb(pool, min = 0, max = 40) {
  const lo = Math.max(0, Math.trunc(Number(min) || 0));
  const hi = Math.max(lo, Math.trunc(Number(max) || 0));
  const chars = pool.length ? pool : ['a'];
  return {
    gen(rng) { let s = ''; for (let i = rng.int(lo, hi); i > 0; i -= 1) s += rng.pick(chars); return s; },
    shrink: (v) => shrinkString(v, lo, chars),
  };
}

function bytesArb(min = 0, max = 256) {
  const [a, b] = bounds(min, max, true);
  const lo = Math.max(0, a), hi = Math.max(lo, b);
  return {
    gen(rng) { const buf = Buffer.alloc(rng.int(lo, hi)); for (let i = 0; i < buf.length; i += 1) buf[i] = rng.int(0, 255); return buf; },
    *shrink(v) {
      if (!Buffer.isBuffer(v)) return;
      const len = v.length;
      if (len > lo) {
        if (!lo) yield Buffer.alloc(0);
        yield Buffer.from(v.subarray(0, lo));
        const half = Math.floor(len / 2);
        if (half >= lo && half < len) yield Buffer.from(v.subarray(0, half));
        if (len - 1 >= lo) { yield Buffer.from(v.subarray(1)); yield Buffer.from(v.subarray(0, -1)); }
      }
      for (let i = 0; i < Math.min(len, 64); i += 1) {
        if (v[i] !== 0) { const c = Buffer.from(v); c[i] = 0; yield c; }
      }
    },
  };
}

function arrayArb(item, { min = 0, max = 20 } = {}) {
  if (!item || typeof item.gen !== 'function' || typeof item.shrink !== 'function') {
    throw new TypeError('array 的 itemArb 必须包含 gen 和 shrink');
  }
  const [a, b] = bounds(min, max, true);
  const lo = Math.max(0, a), hi = Math.max(lo, b);
  return {
    gen(rng, size) {
      const out = [];
      for (let i = rng.int(lo, hi); i > 0; i -= 1) out.push(item.gen(rng, size));
      return out;
    },
    *shrink(v) {
      if (!Array.isArray(v)) return;
      const len = v.length;
      if (len > lo) {
        if (!lo) yield [];
        yield v.slice(0, lo);
        const half = Math.floor(len / 2);
        if (half >= lo && half < len) yield v.slice(0, half);
        if (len - 1 >= lo) { yield v.slice(1); yield v.slice(0, -1); }
      }
      for (let i = 0; i < len; i += 1) {
        let out;
        try { out = item.shrink(v[i]); } catch { continue; }
        for (const c of iter(out)) { const copy = v.slice(); copy[i] = c; yield copy; }
      }
    },
  };
}

function recordArb(shape) {
  const entries = Object.entries(shape || {});
  for (const [k, item] of entries) {
    if (!item || typeof item.gen !== 'function' || typeof item.shrink !== 'function') {
      throw new TypeError(`record 字段 ${k} 必须包含 gen 和 shrink`);
    }
  }
  return {
    gen(rng, size) { const out = {}; for (const [k, item] of entries) out[k] = item.gen(rng, size); return out; },
    *shrink(v) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return;
      for (const [k, item] of entries) {
        let out;
        try { out = item.shrink(v[k]); } catch { continue; }
        for (const c of iter(out)) yield { ...v, [k]: c };
      }
    },
  };
}

export const arb = {
  int(min, max) {
    const [lo, hi] = bounds(min, max, true);
    return { gen: (rng) => rng.int(lo, hi), shrink: (v) => shrinkInt(v, lo, hi) };
  },
  float(min, max) {
    const [lo, hi] = bounds(min, max);
    return {
      gen(rng) {
        if (lo === hi) return lo;
        const mode = rng.int(0, 5);
        if (mode === 0) return lo;
        if (mode === 1) return hi;
        if (mode === 2 && lo <= 0 && hi >= 0) return 0;
        const raw = lo + rng.nextFloat() * (hi - lo);
        return Math.min(hi, Math.max(lo, mode === 3 ? Number(raw.toFixed(3)) : raw));
      },
      shrink: (v) => shrinkFloat(v, lo, hi),
    };
  },
  weirdNumber() {
    return {
      gen: (rng) => rng.pick(WEIRD),
      *shrink(v) { for (const c of WEIRD) if (!Object.is(c, v)) yield c; },
    };
  },
  bool() { return { gen: (rng) => rng.bool(), shrink: (v) => (v === false ? [] : [false]) }; },
  constant(v) { return { gen: () => v, shrink: () => [] }; },
  constantFrom(...values) {
    const vals = values.length === 1 && Array.isArray(values[0]) ? values[0] : values;
    if (!vals.length) throw new Error('constantFrom 至少需要一个值');
    return {
      gen: (rng) => rng.pick(vals),
      shrink(v) { const i = vals.findIndex((x) => Object.is(x, v)); return i <= 0 ? [] : vals.slice(0, i); },
    };
  },
  oneOf(...items) {
    const arbs = items.length === 1 && Array.isArray(items[0]) ? items[0] : items;
    if (!arbs.length) throw new Error('oneOf 至少需要一个 arbitrary');
    for (const item of arbs) {
      if (!item || typeof item.gen !== 'function' || typeof item.shrink !== 'function') {
        throw new TypeError('oneOf 的每一项都必须包含 gen 和 shrink');
      }
    }
    return {
      gen: (rng, size) => rng.pick(arbs).gen(rng, size),
      *shrink(v) {
        for (const item of arbs) {
          let out;
          try { out = item.shrink(v); } catch { continue; }
          for (const c of iter(out)) yield c;
        }
      },
    };
  },
  string({ min = 0, max = 40, charset } = {}) {
    const pool = charset === undefined ? ASCII
      : Array.from(typeof charset === 'string' ? charset : Array.isArray(charset) ? charset.join('') : String(charset));
    return strArb(pool, min, max);
  },
  unicodeString({ min = 0, max = 40 } = {}) { return strArb(UNICODE, min, max); },
  bytes: (min = 0, max = 256) => bytesArb(min, max),
  array: (item, options = {}) => arrayArb(item, options),
  record: (shape) => recordArb(shape),
};

function fmt(value) {
  try {
    const text = JSON.stringify(value, (key, item) => {
      if (typeof item === 'bigint') return `${item}n`;
      if (typeof item === 'number' && !Number.isFinite(item)) return String(item);
      if (Object.is(item, -0)) return '-0';
      if (Buffer.isBuffer(item)) return { type: 'Buffer', hex: item.toString('hex').slice(0, 200) };
      return item;
    }, 2);
    return text === undefined ? String(value) : text;
  } catch {
    return String(value);
  }
}

async function evaluate(predicate, value) {
  try { return (await predicate(value)) === false ? { ok: false, error: null } : { ok: true, error: null }; }
  catch (error) { return { ok: false, error }; }
}

export async function forAll(arbitrary, predicate, options = {}) {
  if (!arbitrary || typeof arbitrary.gen !== 'function' || typeof arbitrary.shrink !== 'function') {
    throw new TypeError('forAll 的第一个参数必须包含 gen 和 shrink');
  }
  if (typeof predicate !== 'function') throw new TypeError('forAll 的 predicate 必须是函数');
  const envRuns = Number(process.env.PBT_RUNS);
  const requested = options.runs !== undefined ? Number(options.runs) : (envRuns || DEFAULT_RUNS);
  const runs = Math.max(1, Math.floor(Number.isFinite(requested) && requested > 0 ? requested : DEFAULT_RUNS));
  let seed;
  if (options.seed === 'random') seed = Date.now() >>> 0;
  else if (options.seed !== undefined) seed = Number(options.seed) >>> 0;
  else seed = (Number(process.env.PBT_SEED) || DEFAULT_SEED) >>> 0;
  const maxShrinks = options.maxShrinks === undefined ? 200 : Math.max(0, Math.floor(Number(options.maxShrinks) || 0));

  const rng = createRng(seed);
  let failure = null;
  for (let iteration = 1; iteration <= runs; iteration += 1) {
    const value = arbitrary.gen(rng, iteration);
    const outcome = await evaluate(predicate, value);
    if (!outcome.ok) { failure = { value, error: outcome.error, iteration }; break; }
  }
  if (!failure) return { runs, seed };

  let minimal = failure.value, shrinks = 0;
  const seen = new Set([`${typeof minimal}:${fmt(minimal)}`]);
  while (shrinks < maxShrinks) {
    let improved = false;
    let candidates;
    try { candidates = [...iter(arbitrary.shrink(minimal))]; } catch { break; }
    for (const candidate of candidates) {
      if (shrinks >= maxShrinks) break;
      const key = `${typeof candidate}:${fmt(candidate)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      shrinks += 1;
      if (!(await evaluate(predicate, candidate)).ok) { minimal = candidate; improved = true; break; }
    }
    if (!improved) break;
  }

  const original = failure.error ? (failure.error.message || String(failure.error)) : 'predicate returned false';
  const error = new Error([
    `Property failed at iteration ${failure.iteration}/${runs} (seed=${seed})`,
    `Original error: ${original}`,
    `Original value:\n${fmt(failure.value)}`,
    `Minimal counterexample (${shrinks} shrink evaluations):\n${fmt(minimal)}`,
  ].join('\n'));
  error.name = 'PropertyTestError';
  Object.assign(error, {
    seed, runs, iteration: failure.iteration, originalValue: failure.value,
    counterexample: minimal, originalError: failure.error, shrinkCount: shrinks,
  });
  throw error;
}
