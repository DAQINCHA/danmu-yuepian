import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');

function readPublic(name) {
  return fs.readFileSync(path.join(PUBLIC, name), 'utf8');
}

function readBraceBlock(text, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return { body: text.slice(openIndex + 1, i), end: i + 1 };
    }
  }
  throw new Error('CSS 花括号不平衡');
}

function findMediaBlocks(css, conditionWithoutSpaces) {
  const blocks = [];
  const mediaRe = /@media\s+([^{]+)\{/g;
  let match;
  while ((match = mediaRe.exec(css))) {
    const query = match[1].replace(/\s+/g, '');
    if (!query.includes(conditionWithoutSpaces)) continue;
    const open = match.index + match[0].length - 1;
    const block = readBraceBlock(css, open);
    blocks.push(block.body);
    mediaRe.lastIndex = block.end;
  }
  return blocks;
}

// PBT-20：视口 / 主题变量 / 移动端顶栏 / 静态资源引用
test('PBT-20 移动端视口、主题变量、顶栏无模糊与资源引用完整', () => {
  const html = readPublic('index.html');
  const styles = readPublic('styles.css');
  const film = readPublic('skin-film.css');

  assert.ok(
    /<meta\b[^>]*name=["']viewport["'][^>]*viewport-fit=cover/.test(html),
    'index.html 的 viewport 必须包含 viewport-fit=cover',
  );
  assert.ok(
    !html.includes('black-translucent'),
    'index.html 不得包含 black-translucent',
  );

  const allCss = `${styles}\n${film}`;
  const requiredVars = [
    '--wave-played',
    '--wave-rest',
    '--heat-fill-0',
    '--heat-fill-1',
    '--heat-fill-2',
    '--heat-stroke-0',
    '--heat-stroke-1',
    '--heat-stroke-2',
  ];
  for (const variable of requiredVars) {
    const pattern = new RegExp(`${variable.replace(/[-]/g, '\\-')}\\s*:`, 'm');
    assert.ok(pattern.test(allCss), `两个 CSS 合计必须定义 ${variable}`);
  }

  const mediaBlocks = findMediaBlocks(styles, 'max-width:860px');
  const topbarRules = [];
  for (const block of mediaBlocks) {
    const ruleRe = /\.topbar\s*\{([^{}]*)\}/g;
    let match;
    while ((match = ruleRe.exec(block))) topbarRules.push(match[1]);
  }
  assert.ok(topbarRules.length > 0, 'styles.css 的 max-width: 860px 中应有 .topbar 规则');
  const hasNoBlur = /(^|[;\s])backdrop-filter\s*:\s*none\b/;
  const hasNoShadow = /(^|[;\s])box-shadow\s*:\s*none\b/;
  assert.ok(
    topbarRules.some((declarations) => hasNoBlur.test(declarations) && hasNoShadow.test(declarations)),
    'max-width: 860px 下的 .topbar 必须同时包含 backdrop-filter: none 与 box-shadow: none',
  );

  const refRe = /(?:href|src)\s*=\s*["'](\.\/[^"']+)["']/g;
  const refs = new Set();
  for (const match of html.matchAll(refRe)) {
    const ref = match[1].split('#')[0].split('?')[0];
    if (!/^\.\/(?:[^/]+\.(?:css|js)|assets\/.*|manifest\.webmanifest)$/.test(ref)) continue;
    refs.add(ref);
  }
  assert.ok(refs.has('./styles.css'), 'index.html 应引用 ./styles.css');
  assert.ok(refs.has('./skin-film.css'), 'index.html 应引用 ./skin-film.css');
  assert.ok(refs.has('./app.js'), 'index.html 应引用 ./app.js');
  assert.ok(refs.has('./manifest.webmanifest'), 'index.html 应引用 ./manifest.webmanifest');
  assert.ok(
    [...refs].some((ref) => ref.startsWith('./assets/')),
    'index.html 应引用 ./assets/* 资源',
  );
  for (const ref of refs) {
    const target = path.join(PUBLIC, ref.slice(2));
    assert.ok(fs.existsSync(target), `index.html 引用的 ${ref} 必须存在于 public/`);
  }
});

// PBT-21：启动脚本端口检测必须带 -sTCP:LISTEN
test('PBT-21 启动脚本 lsof 端口检测均带 -sTCP:LISTEN', () => {
  const files = ['启动弹幕阅片-品牌组.command', '启动弹幕阅片-短视频组.command'];
  for (const file of files) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.ok(text.includes('-sTCP:LISTEN'), `${file} 必须包含 -sTCP:LISTEN`);
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/\blsof\b/.test(line) && /(?:^|\s)-ti(?:\s|$)/.test(line)) {
        assert.ok(
          line.includes('-sTCP:LISTEN'),
          `${file}:${i + 1} 存在未带 -sTCP:LISTEN 的裸 lsof -ti：${line.trim()}`,
        );
      }
    }
  }
});
