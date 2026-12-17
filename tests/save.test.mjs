import test from 'node:test';
import assert from 'node:assert/strict';
import { detectEol, detectBom, detectLineBreaks, encodeForWrite, saveToHandle } from '../js/save.js';

test('detectEol 识别 CRLF 与 LF', () => {
  assert.equal(detectEol('a\r\nb\r\n'), '\r\n');
  assert.equal(detectEol('a\nb\n'), '\n');
  assert.equal(detectEol('没有换行'), '\n');
});

test('detectBom 识别 UTF-8 BOM 字节', () => {
  assert.equal(detectBom(new Uint8Array([0xEF, 0xBB, 0xBF, 0x61])), true);
  assert.equal(detectBom(new Uint8Array([0x61, 0x62])), false);
});

test('encodeForWrite 还原 EOL 与 BOM', () => {
  assert.equal(encodeForWrite('a\nb', { eol: '\r\n', bom: false }), 'a\r\nb');
  assert.equal(encodeForWrite('a\nb', { eol: '\n', bom: true }), '\uFEFFa\nb');
});

test('encodeForWrite 不重复添加 BOM', () => {
  assert.equal(encodeForWrite('\uFEFFa\n', { eol: '\n', bom: true }), '\uFEFFa\n');
});

test('只有被编辑的块改变时，除该块外字节不变（模拟）', () => {
  const original = 'a\r\n\r\nb\r\n';
  const editedNormalized = 'a改\n\nb\n';
  assert.equal(encodeForWrite(editedNormalized, { eol: '\r\n', bom: false }), 'a改\r\n\r\nb\r\n');
});

test('detectEol 混合换行按多数派', async () => {
  const { detectEol } = await import('../js/save.js');
  assert.equal(detectEol('a\r\nb\r\nc\n'), '\r\n');
  assert.equal(detectEol('a\nb\nc\r\n'), '\n');
});

test('encodeForWrite 逐行保留未改动行的原始换行（混合文件）', async () => {
  const { detectLineBreaks, encodeForWrite } = await import('../js/save.js');
  const original = 'a\r\nb\nc\n';              // 混合：CRLF, LF, LF
  const { parts, breaks } = detectLineBreaks(original);
  const edited = 'a改\nb\nc\n';                // 只改 a
  const out = encodeForWrite(edited, { eol: '\r\n', parts, breaks });
  assert.equal(out, 'a改\r\nb\nc\n');           // 改动行边界用多数派，未改动 b-c 保留 LF
});

test('detectLineBreaks 切分出的 parts 不含残留 \\r 或 BOM，归一化后编辑及二次保存仍保留混合换行', () => {
  const original = '\uFEFFline1\r\nline2\nline3\r\n';
  const eol = detectEol(original);
  assert.equal(eol, '\r\n');
  const lb1 = detectLineBreaks(original);
  assert.deepEqual(lb1.parts, ['line1', 'line2', 'line3', '']);
  assert.deepEqual(lb1.breaks, ['\r\n', '\n', '\r\n']);
  assert.ok(lb1.parts.every((p) => !p.includes('\r') && !p.includes('\uFEFF')));
  // 归一化文本编辑后写回：首行边界（BOM 已剥离）与未改动的 2->3 边界保真
  const edited1 = 'line1_edited\nline2\nline3\n';
  const out1 = encodeForWrite(edited1, { eol, bom: true, parts: lb1.parts, breaks: lb1.breaks });
  assert.equal(out1, '\uFEFFline1_edited\r\nline2\nline3\r\n');
  // 模拟 saveCurrentFile 用写出内容（而非归一化文本）刷新基线后第二次保存
  const lb2 = detectLineBreaks(out1);
  assert.deepEqual(lb2.parts, ['line1_edited', 'line2', 'line3', '']);
  assert.deepEqual(lb2.breaks, ['\r\n', '\n', '\r\n']);
  // 第二次保存只改第 1 行：line2 -> line3 的 LF 边界必须继续保留（基线刷新成功的关键证据）
  const edited2 = 'line1_edited2\nline2\nline3\n';
  const out2 = encodeForWrite(edited2, { eol, bom: true, parts: lb2.parts, breaks: lb2.breaks });
  assert.equal(out2, '\uFEFFline1_edited2\r\nline2\nline3\r\n');
  // 第二次保存改第 3 行（与基线等长）：未改动的 1->2 边界保持 CRLF，被改动的 2->3 边界回退多数派 eol
  const edited3 = 'line1_edited\nline2\nline3_edited\n';
  const out3 = encodeForWrite(edited3, { eol, bom: true, parts: lb2.parts, breaks: lb2.breaks });
  assert.equal(out3, '\uFEFFline1_edited\r\nline2\r\nline3_edited\r\n');
});

test('encodeForWrite 在增删行及含重复空行时通过不重叠前后缀保留未改动区混合换行', () => {
  // 新增行：前缀为 head1/head2，后缀为 tail1/tail2/''，中间被替换为多数派 eol
  const original = 'head1\nhead2\r\nmid\r\ntail1\ntail2\r\n';
  const eol = detectEol(original);
  assert.equal(eol, '\r\n');
  const { parts, breaks } = detectLineBreaks(original);
  const edited = 'head1\nhead2\nmid_a\nmid_b\ntail1\ntail2\n';
  const out = encodeForWrite(edited, { eol, parts, breaks });
  assert.equal(out, 'head1\nhead2\r\nmid_a\r\nmid_b\r\ntail1\ntail2\r\n');

  // 删除行：前缀 head1/head2/mid1，后缀 tail1/tail2/''，被删行之后的下标正确换算
  const original2 = 'head1\nhead2\r\nmid1\r\nmid2\r\nmid3\r\ntail1\ntail2\r\n';
  const eol2 = detectEol(original2);
  assert.equal(eol2, '\r\n');
  const lb2 = detectLineBreaks(original2);
  const edited2 = 'head1\nhead2\nmid1\ntail1\ntail2\n';
  const out2 = encodeForWrite(edited2, { eol: eol2, parts: lb2.parts, breaks: lb2.breaks });
  assert.equal(out2, 'head1\nhead2\r\nmid1\r\ntail1\ntail2\r\n');
});

test('encodeForWrite 在文档头部插入行（前缀为空、后缀覆盖整段）时保真混合换行', () => {
  const original = 'a\r\nb\nc\r\na\r\nb\n';
  const eol = detectEol(original);
  assert.equal(eol, '\r\n');
  const { parts, breaks } = detectLineBreaks(original);
  const edited = 'new\na\nb\nc\na\nb\n';
  const out = encodeForWrite(edited, { eol, parts, breaks });
  assert.equal(out, 'new\r\na\r\nb\nc\r\na\r\nb\n');
});

test('encodeForWrite 前后缀不重叠且同长平移时按相邻未改动行保真', () => {
  // 纯重复行插入：前缀已匹配到 parts 末尾，后缀必须受不重叠约束，新增边界不能复用旧 breaks
  const repeated = 'a\r\na\na\r\n';
  const repeatedEol = detectEol(repeated);
  assert.equal(repeatedEol, '\r\n');
  const lb = detectLineBreaks(repeated);
  const inserted = 'a\na\na\na\na\n';
  const out = encodeForWrite(inserted, { eol: repeatedEol, parts: lb.parts, breaks: lb.breaks });
  assert.equal(out, 'a\r\na\na\r\na\r\na\r\n');

  // 同长但首尾被替换（中间平移）：未改动的相邻行 k1->k2 保留原 LF，被改动的 k4->Z2 回退多数派 CRLF
  const shifted = 'X\r\nk1\nk2\r\nk3\r\nk4\nZ\r\n';
  const shiftedEol = detectEol(shifted);
  assert.equal(shiftedEol, '\r\n');
  const lb2 = detectLineBreaks(shifted);
  const edited = 'X2\nk1\nk2\nk3\nk4\nZ2\n';
  const out2 = encodeForWrite(edited, { eol: shiftedEol, parts: lb2.parts, breaks: lb2.breaks });
  assert.equal(out2, 'X2\r\nk1\nk2\r\nk3\r\nk4\r\nZ2\r\n');
});

test('saveToHandle 写出 encoded 内容并返回 encoded / size / lastModified', async () => {
  const written = [];
  let closed = false;
  let aborted = false;
  const disk = { content: '', size: 0, lastModified: 456 };
  const handle = {
    async createWritable() {
      return {
        async write(chunk) { written.push(chunk); disk.content += chunk; },
        async close() {
          closed = true;
          disk.size = new TextEncoder().encode(disk.content).length;
        },
        async abort() { aborted = true; },
      };
    },
    async getFile() { return { size: disk.size, lastModified: disk.lastModified }; },
  };
  const original = '\uFEFFa\r\nb\nc\r\n';
  const eol = detectEol(original);
  const { parts, breaks } = detectLineBreaks(original);
  const res = await saveToHandle(handle, 'a改\nb\nc\n', { eol, bom: true, parts, breaks });
  const expected = '\uFEFFa改\r\nb\nc\r\n';
  assert.equal(written.join(''), expected);
  assert.equal(disk.content, expected);
  assert.equal(closed, true);
  assert.equal(aborted, false);
  assert.equal(res.encoded, expected);
  assert.equal(res.size, new TextEncoder().encode(expected).length);
  assert.equal(res.lastModified, 456);
});
