import fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto';
/** 项目密码。明文存在 data/project-locks.json 里，忘了密码直接改/删文件即生效。 */
const COOKIE = 'dy_lock', TICKET_VERSION = 1, FREE_TRIES = 5; // FREE_TRIES：错几次开始冷却
const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
/** 先各自 sha256 再定长比较：长度不同不会抛错，耗时上也漏不出密码长度 */
function sameSecret(a, b) {
  const left = crypto.createHash('sha256').update(String(a)).digest(), right = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(left, right);
}
const passFp = (password) => crypto.createHash('sha256').update(String(password)).digest('base64url').slice(0, 12);
function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq >= 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return '';
}
export function createLocks({ file, keyFile, days = 7 }) {
  // 缓存按文件 mtime 失效：既不用每个请求都重读，又能让手工改文件立刻生效
  let cache = { mtimeMs: -1, size: -1, projects: {} }, version = 0, key = null;
  const fails = new Map(); // 失败计数按「IP + 项目」记，重启清零，内部工具够用
  function snapshot() {
    let stat = null;
    try { stat = fs.statSync(file); } catch {
      if (cache.mtimeMs !== -1) { cache = { mtimeMs: -1, size: -1, projects: {} }; version += 1; }
      return cache.projects;
    }
    if (stat.mtimeMs === cache.mtimeMs && stat.size === cache.size) return cache.projects;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const projects = parsed && typeof parsed.projects === 'object' && parsed.projects ? parsed.projects : {};
      cache = { mtimeMs: stat.mtimeMs, size: stat.size, projects };
    } catch (err) {
      // 文件被改坏了：沿用上一份读成功的，别把所有人锁在门外
      console.warn(`[lock] 读取 ${file} 失败，沿用上一次的内容：${err.message}`);
      cache = { ...cache, mtimeMs: stat.mtimeMs, size: stat.size };
    }
    version += 1; return cache.projects;
  }
  function save(projects) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`, payload = JSON.stringify({ version: 1, projects }, null, 2);
    fs.writeFileSync(tmp, payload);
    try { fs.chmodSync(tmp, 0o600); } catch { /* 有些文件系统不支持 */ }
    try { fs.renameSync(tmp, file); } catch (err) {
      if (!RETRY_CODES.has(err.code)) throw err;
      fs.writeFileSync(file, payload); try { fs.unlinkSync(tmp); } catch {}
    }
    // 写完立刻按新文件更新缓存，下一次 snapshot 不用重复 parse
    const stat = fs.statSync(file);
    cache = { mtimeMs: stat.mtimeMs, size: stat.size, projects }; version += 1;
  }
  const recordOf = (projectId) => snapshot()[projectId] || null;
  function isLocked(projectId) { const rec = recordOf(projectId); return Boolean(rec && typeof rec.password === 'string' && rec.password); }
  function info(projectId) {
    const rec = recordOf(projectId);
    if (!rec || !rec.password) return { locked: false, hint: '' };
    return { locked: true, hint: typeof rec.hint === 'string' ? rec.hint : '' };
  }
  /** 没上锁的项目一律放行；上锁的比密码 */
  function verify(projectId, password) {
    const rec = recordOf(projectId);
    return !rec || !rec.password ? true : sameSecret(rec.password, password ?? '');
  }
  /** password 为空就是取消密码（整条记录删掉） */
  function set(projectId, { name, password, hint, setBy }) {
    const projects = { ...snapshot() };
    if (!password) delete projects[projectId];
    else projects[projectId] = {
      name: String(name || '').slice(0, 40), password, hint: hint ? String(hint).slice(0, 60) : '',
      setBy: setBy ? String(setBy).slice(0, 16) : '', updatedAt: Date.now(),
    };
    save(projects); return projects[projectId] || null;
  }
  function remove(projectId) {
    const projects = { ...snapshot() }; if (!projects[projectId]) return false;
    delete projects[projectId]; save(projects); return true;
  }
  /** 项目改名时把文件里的 name 同步过去，方便你在文件里认项目 */
  function rename(projectId, name) {
    const projects = snapshot(), rec = projects[projectId];
    if (!rec || rec.name === name) return;
    save({ ...projects, [projectId]: { ...rec, name: String(name).slice(0, 40) } });
  }
  function sessionKey() {
    if (key) return key;
    try { const raw = fs.readFileSync(keyFile); if (raw.length >= 32) return (key = raw); } catch { /* 还没生成过 */ }
    const fresh = crypto.randomBytes(32); fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    try { fs.writeFileSync(keyFile, fresh, { flag: 'wx', mode: 0o600 }); key = fresh; }
    catch { key = fs.readFileSync(keyFile); } // 另一个进程抢先写了，用它的
    return key;
  }
  const sign = (payload) => crypto.createHmac('sha256', sessionKey()).update(payload).digest('base64url');
  /** 读出这次请求带的通行证：Map<projectId, 到期毫秒>，过期的顺手丢掉；票里带密码指纹，改密即失效 */
  function unlocked(req) {
    const value = readCookie(req, COOKIE), dot = value.lastIndexOf('.');
    if (dot <= 0) return new Map();
    const payload = value.slice(0, dot), sig = value.slice(dot + 1), expect = sign(payload);
    if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return new Map();
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      const projects = snapshot(), map = new Map(), now = Date.now();
      for (const [id, raw] of Object.entries(data?.p || {})) {
        const exp = Number(Array.isArray(raw) ? raw[0] : raw), fp = Array.isArray(raw) ? raw[1] : undefined;
        if (!(exp > now)) continue;
        const rec = projects[id];
        if (rec && typeof rec.password === 'string' && rec.password && (typeof fp !== 'string' || fp !== passFp(rec.password))) continue;
        map.set(id, exp);
      }
      return map;
    } catch { return new Map(); }
  }
  function writeTicket(res, map, fps) {
    const projects = snapshot(), p = {};
    for (const [id, exp] of map) {
      const rec = projects[id];
      const fp = fps && Object.prototype.hasOwnProperty.call(fps, id) ? fps[id] : (rec && rec.password ? passFp(rec.password) : '');
      p[id] = [exp, fp];
    }
    const payload = Buffer.from(JSON.stringify({ v: TICKET_VERSION, p }), 'utf8').toString('base64url');
    const maxAge = map.size ? days * 86400 : 0;
    res.setHeader('Set-Cookie', `${COOKIE}=${payload}.${sign(payload)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`);
  }
  function grant(req, res, projectId) {
    const map = unlocked(req), expiresAt = Date.now() + days * 86400000, rec = recordOf(projectId);
    const fp = rec && rec.password ? passFp(rec.password) : '';
    map.set(projectId, expiresAt); writeTicket(res, map, { [projectId]: fp }); return expiresAt;
  }
  function revoke(req, res, projectId) { const map = unlocked(req); map.delete(projectId); writeTicket(res, map); }
  const keyOf = (ip, projectId) => `${ip}|${projectId}`;
  function throttle(ip, projectId) {
    const rec = fails.get(keyOf(ip, projectId)), now = Date.now();
    if (!rec || rec.until <= now) return { blocked: false, wait: 0 };
    return { blocked: true, wait: Math.ceil((rec.until - now) / 1000) };
  }
  /** 桶满时只淘汰过期/最老条目，绝不整体清空，保护正在冷却中的项目 */
  function pruneFails(now) {
    for (const [k, rec] of fails) if (rec.until <= now && now - rec.at > 300000) fails.delete(k);
    if (fails.size < 2000) return;
    const expired = [];
    for (const [k, rec] of fails) if (rec.until <= now) expired.push([rec.at ?? 0, k]);
    if (expired.length) {
      expired.sort((a, b) => a[0] - b[0]);
      for (const [, k] of expired) { fails.delete(k); if (fails.size < 2000) return; }
      return;
    }
    let oldestKey = null, oldestAt = Infinity;
    for (const [k, rec] of fails) if ((rec.at ?? 0) < oldestAt) { oldestAt = rec.at ?? 0; oldestKey = k; }
    if (oldestKey !== null) fails.delete(oldestKey);
  }
  /** 记一次失败，返回还能试几次 */
  function noteFail(ip, projectId) {
    const now = Date.now();
    if (fails.size >= 2000) pruneFails(now);
    const k = keyOf(ip, projectId), rec = fails.get(k) || { count: 0, until: 0, at: now };
    rec.count += 1; rec.at = now;
    // 前 5 次只记账，之后 60 秒起、每多错一次翻倍，最多 5 分钟
    if (rec.count >= FREE_TRIES) rec.until = now + Math.min(60 * 2 ** (rec.count - FREE_TRIES), 300) * 1000;
    fails.set(k, rec); return Math.max(0, FREE_TRIES - rec.count);
  }
  const noteOk = (ip, projectId) => { fails.delete(keyOf(ip, projectId)); };
  return {
    file, days, get version() { return version; },
    snapshot, isLocked, info, verify, set, remove, rename,
    unlocked, grant, revoke, throttle, noteFail, noteOk,
  };
}
