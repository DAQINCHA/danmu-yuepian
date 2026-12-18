export function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

export function sendError(res, status, message) { sendJson(res, status, { error: message }); }

export function sendEmpty(res, status = 204) {
  res.writeHead(status, { 'Cache-Control': 'no-store' });
  res.end();
}

function readBody(req, limit, tooLargeMsg, asJson = false) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      size += chunk.length;
      if (size > limit) {
        aborted = true;
        chunks.length = 0;
        // 不掐断 socket，继续把余下数据读掉，好让上层还能正常回 413
        reject(Object.assign(new Error(tooLargeMsg), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      if (!asJson) return resolve(Buffer.concat(chunks));
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export function readJsonBody(req, limit = 1024 * 1024) { return readBody(req, limit, '请求体过大', true); }
/** 读原始请求体。超过 limit 就拒绝，但把剩余数据读完，避免连接被掐断。 */
export function readRawBody(req, limit) { return readBody(req, limit, '封面过大'); }

export function headerText(req, name, fallback = '') {
  const raw = req.headers[name];
  if (typeof raw !== 'string' || !raw) return fallback;
  try { return decodeURIComponent(raw); } catch { return raw; }
}

export function matchEtag(req, etag) {
  const raw = req.headers?.['if-none-match'];
  if (!raw || !etag) return false;
  const norm = (v) => String(v).trim().replace(/^W\//, '');
  const header = Array.isArray(raw) ? raw.join(',') : String(raw);
  const want = norm(etag);
  return header.split(',').some((part) => {
    const tag = part.trim();
    return tag === '*' || norm(tag) === want;
  });
}

export function sendPrepared(req, res, {
  status = 200, type, raw, gzip, br, etag, cacheControl = 'no-store', vary = false,
}) {
  if (etag && matchEtag(req, etag)) {
    const headers = { ETag: etag, 'Cache-Control': cacheControl };
    if (vary) headers.Vary = 'Accept-Encoding';
    res.writeHead(304, headers);
    return res.end();
  }
  const enc = String(req.headers?.['accept-encoding'] || '').toLowerCase();
  const allows = (name) => enc.split(',').some((part) => {
    const [token, ...params] = part.trim().split(';');
    const zero = params.some((p) => /^\s*q\s*=\s*0+(?:\.0*)?\s*$/.test(p));
    return token.trim() === name && !zero;
  });
  let body = raw;
  let encoding = '';
  if (br && allows('br')) { body = br; encoding = 'br'; }
  else if (gzip && allows('gzip')) { body = gzip; encoding = 'gzip'; }
  const headers = {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': cacheControl,
  };
  if (etag) headers.ETag = etag;
  if (encoding) headers['Content-Encoding'] = encoding;
  if (vary) headers.Vary = 'Accept-Encoding';
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();
  res.end(body);
}
