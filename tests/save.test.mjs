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
