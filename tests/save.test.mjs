import test from 'node:test';
import assert from 'node:assert/strict';
import { detectEol, detectBom, encodeForWrite } from '../js/save.js';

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
