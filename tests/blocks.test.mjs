import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildBlocks, blockAtLine, replaceBlock, normalizeBlockText } from '../js/blocks.js';

const require = createRequire(import.meta.url);
const { marked } = require('../vendor/marked.min.js');
globalThis.marked = marked; // blocks.js 在浏览器里读全局 marked，测试里补上

const DOC = '# 标题\n\n第一段。\n\n- a\n- b\n\n```js\nconst x = 1;\n```\n\n| h |\n| - |\n| v |\n';

test('每个块区间恰好等于对应 token 的 raw，且再 lex 只得到一个同类型 token', () => {
  const tokens = marked.lexer(DOC).filter((t) => !['space', 'def', 'html'].includes(t.type));
  const blocks = buildBlocks(DOC);
  assert.equal(blocks.length, tokens.length);
  blocks.forEach((b, i) => {
    assert.equal(DOC.slice(b.start, b.end), tokens[i].raw);
    const again = marked.lexer(DOC.slice(b.start, b.end)).filter((t) => !['space', 'def'].includes(t.type));
    assert.equal(again.length, 1);
    assert.equal(again[0].type, tokens[i].type);
  });
});

test('块类型、行号与可编辑标记', () => {
  const blocks = buildBlocks(DOC);
  assert.deepEqual(blocks.map((b) => b.type), ['heading', 'paragraph', 'list', 'code', 'table']);
  assert.equal(blocks[0].lineStart, 1);
  assert.equal(blocks[3].lineStart, 8);
  assert.equal(blocks[4].lineStart, 12);
  assert.ok(blocks.every((b) => b.editable));
});

test('hr 进块表但不可编辑（保证与预览顶层元素按下标对齐）', () => {
  const blocks = buildBlocks('# t\n\n---\n\n尾\n');
  assert.deepEqual(blocks.map((b) => b.type), ['heading', 'hr', 'paragraph']);
  assert.equal(blocks[1].editable, false);
});

test('blockAtLine 命中块内部任意行', () => {
  const blocks = buildBlocks(DOC);
  assert.equal(blockAtLine(blocks, 10).type, 'code');
  assert.equal(blockAtLine(blocks, 99), null);
});

test('替换块后，后续块偏移与行号被修正', () => {
  const blocks = buildBlocks(DOC);
  const replaced = '第一段改长了一点点，多了两行\n依旧同段。';
  const { text, blocks: next } = replaceBlock(DOC, blocks, 1, replaced);
  assert.equal(next.length, blocks.length);
  assert.equal(next[2].lineStart, 6);
  assert.equal(text.slice(next[2].start, next[2].end), '- a\n- b');
  assert.equal(next[3].lineStart, 9);
  assert.equal(next[4].lineStart, 13);
});

test('末块的尾换行不被吃掉', () => {
  const blocks = buildBlocks('# t\n\n尾\n');
  const { text } = replaceBlock('# t\n\n尾\n', blocks, 1, '尾改了');
  assert.equal(text, '# t\n\n尾改了\n');
});

test('normalizeBlockText 去掉尾部空行', () => {
  assert.equal(normalizeBlockText('abc\n\n\n'), 'abc');
  assert.equal(normalizeBlockText('a\nb'), 'a\nb');
});

test('normalizeBlockText 保留末行行内尾随空白（硬换行/缩进代码）', () => {
  assert.equal(normalizeBlockText('hello  \n'), 'hello  ');
  assert.equal(normalizeBlockText('    line1\n    line2   '), '    line1\n    line2   ');
  assert.equal(normalizeBlockText('a\n\n  \n'), 'a');
});

test('replaceBlock 不吞块尾行内空白', () => {
  const doc = '# T\n\n    line1\n    line2   \n\n尾\n';
  const blocks = buildBlocks(doc);
  const codeIdx = blocks.findIndex((b) => b.type === 'code');
  const { text } = replaceBlock(doc, blocks, codeIdx, '    line1\n    line2   ');
  assert.ok(text.includes('    line2   \n'), '缩进代码行尾空格应保留');
});

test('replaceBlock 按新文本更新块类型', () => {
  const doc = '段落甲\n\n尾\n';
  const blocks = buildBlocks(doc);
  assert.equal(blocks[0].type, 'paragraph');
  const { blocks: next } = replaceBlock(doc, blocks, 0, '# 变成标题');
  assert.equal(next[0].type, 'heading');
});
