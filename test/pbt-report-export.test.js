import test from 'node:test';
import assert from 'node:assert/strict';
import { forAll, arb } from './lib/pbt.js';
import { groupEntries, buildMarkdown } from '../public/js/report.js';
import { createZip, dataUrlToBytes } from '../public/js/zip.js';
import { buildImagePdf } from '../public/js/pdf.js';

// PBT-13：报告分组不丢不重、整体意见归属、组内相邻评论间隔、隐藏署名
test('PBT-13 groupEntries / buildMarkdown 分组守恒与隐藏署名', async () => {
  const timeArb = arb.oneOf(
    arb.constant(-1),
    arb.constant(0),
    arb.constant(0.0005),
    arb.float(-2, 60),
  );
  const replyArb = arb.record({
    text: arb.unicodeString({ min: 0, max: 12 }),
  });
  const commentArb = arb.record({
    time: timeArb,
    text: arb.unicodeString({ min: 0, max: 20 }),
    done: arb.bool(),
    replies: arb.array(replyArb, { min: 0, max: 2 }),
  });
  const annotationArb = arb.record({
    start: timeArb,
    duration: arb.float(0, 5),
    done: arb.bool(),
    replies: arb.array(replyArb, { min: 0, max: 2 }),
  });
  const datasetArb = arb.record({
    comments: arb.array(commentArb, { min: 0, max: 8 }),
    annotations: arb.array(annotationArb, { min: 0, max: 6 }),
    gap: arb.constantFrom(0, 0.5, 1, 2),
    frames: arb.bool(),
  });

  await forAll(datasetArb, ({ comments: rawComments, annotations: rawAnnotations, gap, frames }) => {
    const secretNames = [];
    const comments = rawComments.map((comment, i) => {
      const author = `AUTHOR_SECRET_${i}`;
      secretNames.push(author);
      const replies = comment.replies.map((reply, j) => {
        const replyAuthor = `REPLY_SECRET_${i}_${j}`;
        secretNames.push(replyAuthor);
        return { author: replyAuthor, text: reply.text };
      });
      return {
        id: `c${i}`,
        time: comment.time,
        author,
        createdAt: i,
        text: comment.text,
        done: comment.done,
        replies,
      };
    });
    const annotations = rawAnnotations.map((annotation, i) => {
      const author = `ANNOT_AUTHOR_SECRET_${i}`;
      secretNames.push(author);
      const replies = annotation.replies.map((reply, j) => {
        const replyAuthor = `ANNOT_REPLY_SECRET_${i}_${j}`;
        secretNames.push(replyAuthor);
        return { author: replyAuthor, text: reply.text };
      });
      return {
        id: `a${i}`,
        start: annotation.start,
        end: annotation.start + annotation.duration,
        author,
        createdAt: 100 + i,
        strokes: [],
        done: annotation.done,
        replies,
      };
    });
    const data = {
      video: { title: '测试片' },
      fps: 25,
      comments,
      annotations,
    };

    const { overall, groups } = groupEntries(data, gap);
    const groupedCount = groups.reduce((sum, group) => sum + group.entries.length, 0);
    assert.equal(
      overall.length + groupedCount,
      comments.length + annotations.length,
      '分组前后条目总数应一致，无丢失无重复',
    );

    const overallIds = new Set(overall.map((entry) => entry.data.id));
    for (const comment of comments) {
      if (comment.time < 0.001) {
        assert.ok(overallIds.has(comment.id), `time<0.001 的评论 ${comment.id} 应在 overall`);
      }
    }

    if (gap > 0) {
      for (const group of groups) {
        const groupComments = group.entries.filter((entry) => entry.kind === 'comment');
        for (let i = 1; i < groupComments.length; i += 1) {
          const delta = groupComments[i].time - groupComments[i - 1].time;
          assert.ok(
            delta <= gap + 1e-5,
            `gap=${gap} 组内相邻评论时间差 ${delta} 超过上限`,
          );
        }
      }
    }

    const markdown = buildMarkdown(data, null, { frames, gap, names: false });
    for (const secret of secretNames) {
      assert.ok(
        !markdown.includes(secret),
        `names:false 时 Markdown 不应出现署名 ${secret}`,
      );
    }
  });
});

function parseStoreZip(buffer) {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.ok(eocd >= 0, '应能找到 ZIP EOCD 头');
  const total = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  assert.equal(centralOffset + centralSize, eocd, '中央目录应紧贴 EOCD');

  const decoder = new TextDecoder('utf-8');
  const files = [];
  let cursor = centralOffset;
  for (let i = 0; i < total; i += 1) {
    assert.equal(buffer.readUInt32LE(cursor), 0x02014b50, '中央目录头签名应为 PK\\x01\\x02');
    const flag = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const nameBytes = buffer.subarray(cursor + 46, cursor + 46 + nameLen);
    const name = decoder.decode(nameBytes);

    assert.equal(flag, 0x0800, '中央目录应设置 UTF-8 文件名标志位');
    assert.equal(method, 0, '应使用 STORE 不压缩');
    assert.equal(uncompressedSize, compressedSize, 'STORE 压缩前后大小应相同');

    assert.equal(buffer.readUInt32LE(localOffset), 0x04034b50, '本地文件头签名应为 PK\\x03\\x04');
    assert.equal(buffer.readUInt16LE(localOffset + 6), 0x0800, '本地文件头也应设置 UTF-8 标志位');
    assert.equal(buffer.readUInt16LE(localOffset + 8), 0, '本地文件头方法应为 STORE');
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    assert.equal(localNameLen, nameLen, '本地头文件名长度应与中央目录一致');
    const localName = decoder.decode(
      buffer.subarray(localOffset + 30, localOffset + 30 + localNameLen),
    );
    assert.equal(localName, name, '本地头文件名应与中央目录一致');

    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const data = buffer.subarray(dataStart, dataStart + compressedSize);
    assert.equal(data.length, uncompressedSize, '还原数据长度应一致');
    files.push({ name, data: Buffer.from(data) });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  assert.equal(cursor, centralOffset + centralSize, '中央目录解析应正好到达末尾');
  return files;
}

// PBT-14：ZIP 结构/UTF-8 文件名/内容还原 + PDF xref 偏移
test('PBT-14 createZip 打包结构与内容逐字节还原', async () => {
  const fileNameArb = {
    gen(rng, size) {
      const tail = arb.unicodeString({ min: 1, max: 16 }).gen(rng, size);
      return `文件🎬_${tail}`;
    },
    *shrink() {},
  };
  const fileArb = arb.record({
    name: fileNameArb,
    data: arb.bytes(0, 256),
  });
  const zipArb = arb.array(fileArb, { min: 0, max: 10 });

  await forAll(zipArb, async (files) => {
    const blob = createZip(files, { date: new Date(2026, 0, 2, 3, 4, 5) });
    assert.equal(blob.type, 'application/zip');
    const buffer = Buffer.from(await blob.arrayBuffer());
    const parsed = parseStoreZip(buffer);
    assert.equal(parsed.length, files.length);
    for (let i = 0; i < files.length; i += 1) {
      assert.equal(parsed[i].name, files[i].name, `第 ${i} 个文件名应完整还原`);
      assert.equal(
        Buffer.compare(parsed[i].data, Buffer.from(files[i].data)),
        0,
        `第 ${i} 个文件内容应逐字节一致`,
      );
    }
  });
});

test('PBT-14 buildImagePdf 页对象与 xref 偏移', async () => {
  const jpegArb = {
    gen(rng, size) {
      const body = arb.bytes(4, 80).gen(rng, size);
      return Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        body,
        Buffer.from([0xff, 0xd9]),
      ]);
    },
    *shrink() {},
  };
  const pageArb = arb.record({
    jpeg: jpegArb,
    width: arb.int(1, 4000),
    height: arb.int(1, 4000),
  });
  const pdfArb = arb.record({
    pages: arb.array(pageArb, { min: 1, max: 5 }),
    title: arb.unicodeString({ min: 0, max: 30 }),
  });

  await forAll(pdfArb, ({ pages, title }) => {
    const bytes = buildImagePdf(pages, { title });
    assert.ok(bytes instanceof Uint8Array);
    const buffer = Buffer.from(bytes);
    const text = buffer.toString('latin1');

    assert.ok(text.startsWith('%PDF-1.4'), 'PDF 应以 %PDF-1.4 开头');
    assert.ok(text.trimEnd().endsWith('%%EOF'), 'PDF 应以 %%EOF 结尾');

    const startxref = /startxref\n(\d+)\n%%EOF/.exec(text);
    assert.ok(startxref, '应能找到 startxref');
    const xrefOffset = Number(startxref[1]);
    assert.equal(text.slice(xrefOffset, xrefOffset + 5), 'xref\n', 'startxref 应指向 xref 表');

    const header = /^xref\n0 (\d+)\n/.exec(text.slice(xrefOffset));
    assert.ok(header, 'xref 表头格式应正确');
    const total = Number(header[1]);
    assert.equal(total, 4 + pages.length * 3, '对象总数应与页数匹配');

    const body = text.slice(xrefOffset + header[0].length);
    const lines = body.split('\n');
    assert.equal(lines[0], '0000000000 65535 f ', '0 号空闲对象条目格式应正确');

    for (let n = 1; n < total; n += 1) {
      const line = lines[n];
      const entry = /^(\d{10}) 00000 n $/.exec(line);
      assert.ok(entry, `xref 第 ${n} 条格式应正确，实际为 ${JSON.stringify(line)}`);
      const offset = Number(entry[1]);
      const objectHeader = Buffer.from(`${n} 0 obj\n`, 'latin1');
      assert.ok(
        buffer.subarray(offset, offset + objectHeader.length).equals(objectHeader),
        `对象 ${n} 的 xref 偏移 ${offset} 应指向 '${n} 0 obj'`,
      );
      assert.equal(
        buffer.indexOf(objectHeader),
        offset,
        `对象 ${n} 的 xref 偏移应与实际字节位置完全一致`,
      );
    }
  });
});

// dataUrlToBytes 导入用于确保 zip 模块导出签名稳定（PBT-14 配套）
test('PBT-14 dataUrlToBytes 保留导出并解析 base64 图片', () => {
  const { bytes, ext } = dataUrlToBytes('data:image/png;base64,AAEC');
  assert.equal(ext, 'png');
  assert.deepEqual([...bytes], [0, 1, 2]);
});
