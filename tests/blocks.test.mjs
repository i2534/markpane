import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildBlocks, blockAtLine, replaceBlock, deleteBlock, normalizeBlockText } from '../js/blocks.js';

const require = createRequire(import.meta.url);
const { marked } = require('../vendor/marked.min.js');
globalThis.marked = marked; // blocks.js 在浏览器里读全局 marked，测试里补上

const DOC = '# 标题\n\n第一段。\n\n- a\n- b\n\n```js\nconst x = 1;\n```\n\n| h |\n| - |\n| v |\n';

test('每个块区间等于对应 token 的 raw（剥离尾部换行），行数恒等于 lineEnd - lineStart + 1，且再 lex 只得到一个同类型 token', () => {
  const tokens = marked.lexer(DOC).filter((t) => !['space', 'def', 'html'].includes(t.type));
  const blocks = buildBlocks(DOC);
  assert.equal(blocks.length, tokens.length);
  blocks.forEach((b, i) => {
    const slice = DOC.slice(b.start, b.end);
    assert.equal(slice, tokens[i].raw.replace(/\n+$/, ''));
    assert.equal(slice.split('\n').length, b.lineEnd - b.lineStart + 1);
    const again = marked.lexer(slice).filter((t) => !['space', 'def'].includes(t.type));
    assert.equal(again.length, 1);
    assert.equal(again[0].type, tokens[i].type);
  });
});

test('紧邻无空行的块（# H1\nPara\n）区间不含尾随换行，行数恒等于 lineEnd - lineStart + 1', () => {
  const doc = '# H1\nPara\n';
  const blocks = buildBlocks(doc);
  assert.equal(blocks.length, 2);
  assert.equal(doc.slice(blocks[0].start, blocks[0].end), '# H1');
  assert.equal(blocks[0].lineStart, 1);
  assert.equal(blocks[0].lineEnd, 1);
  assert.equal(doc.slice(blocks[1].start, blocks[1].end), 'Para');
  assert.equal(blocks[1].lineStart, 2);
  assert.equal(blocks[1].lineEnd, 2);
  const { text } = replaceBlock(doc, blocks, 0, '# H1改');
  assert.equal(text, '# H1改\nPara\n');
});

test('块类型、行号与可编辑标记', () => {
  const blocks = buildBlocks(DOC);
  assert.deepEqual(blocks.map((b) => b.type), ['heading', 'paragraph', 'list', 'code', 'table']);
  assert.equal(blocks[0].lineStart, 1);
  assert.equal(blocks[0].lineEnd, 1);
  assert.equal(blocks[3].lineStart, 8);
  assert.equal(blocks[3].lineEnd, 10);
  assert.equal(blocks[4].lineStart, 12);
  assert.equal(blocks[4].lineEnd, 14);
  assert.ok(blocks.every((b) => b.editable));
});

test('块对象字段完整：depth / ordered / sourceLine / sourceEndLine 与 lineStart / lineEnd 同步，element 初始为 null', () => {
  const blocks = buildBlocks(DOC);
  blocks.forEach((b) => {
    assert.equal(b.sourceLine, b.lineStart);
    assert.equal(b.sourceEndLine, b.lineEnd);
    assert.equal(b.element, null);
    assert.equal(typeof b.depth, 'number');
    assert.equal(typeof b.ordered, 'boolean');
  });
  assert.equal(blocks[0].depth, 1);
  assert.equal(blocks[2].ordered, false);
  const ordered = buildBlocks('1. a\n2. b\n');
  assert.equal(ordered[0].type, 'list');
  assert.equal(ordered[0].ordered, true);
});

test('hr 进块表但不可编辑（保证与预览顶层元素按下标对齐）', () => {
  const blocks = buildBlocks('# t\n\n---\n\n尾\n');
  assert.deepEqual(blocks.map((b) => b.type), ['heading', 'hr', 'paragraph']);
  assert.equal(blocks[1].editable, false);
});

test('blockAtLine 命中块内部任意行', () => {
  const blocks = buildBlocks(DOC);
  assert.equal(blockAtLine(blocks, 10).type, 'code');
  assert.equal(blockAtLine(blocks, 7), null); // 块间空行不再属于任何块
  assert.equal(blockAtLine(blocks, 99), null);
});

test('替换块后，后续块偏移与行号被修正', () => {
  const blocks = buildBlocks(DOC);
  const replaced = '第一段改长了一点点，多了两行\n依旧同段。';
  const { text, blocks: next } = replaceBlock(DOC, blocks, 1, replaced);
  assert.equal(next.length, blocks.length);
  assert.equal(next[1].lineStart, 3);
  assert.equal(next[1].lineEnd, 4);
  assert.equal(next[1].sourceLine, 3);
  assert.equal(next[1].sourceEndLine, 4);
  assert.equal(next[2].lineStart, 6);
  assert.equal(next[2].sourceLine, 6);
  assert.equal(next[2].sourceEndLine, 7);
  assert.equal(text.slice(next[2].start, next[2].end), '- a\n- b');
  assert.equal(next[3].lineStart, 9);
  assert.equal(next[3].sourceLine, 9);
  assert.equal(next[4].lineStart, 13);
  assert.equal(next[4].sourceLine, 13);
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

test('replaceBlock 保留原文件末尾无换行的状态', () => {
  const doc = 'A\n\nB';
  const blocks = buildBlocks(doc);
  assert.equal(doc.slice(blocks[1].start, blocks[1].end), 'B');
  const { text } = replaceBlock(doc, blocks, 1, 'B 改');
  assert.equal(text, 'A\n\nB 改');
});

test('deleteBlock 删除块时保留块间的链接引用定义、脚注定义与原始 HTML 块', () => {
  const doc1 = 'para[^1]\n\n[^1]: note\n';
  assert.equal(deleteBlock(doc1, buildBlocks(doc1), 0), '[^1]: note\n');
  const doc2 = 'A\n\n[foo]: https://example.com\n\nB [foo]\n';
  assert.equal(deleteBlock(doc2, buildBlocks(doc2), 0), '[foo]: https://example.com\n\nB [foo]\n');
  const doc3 = 'A\n\n<div>raw</div>\n\nB\n';
  assert.equal(deleteBlock(doc3, buildBlocks(doc3), 0), '<div>raw</div>\n\nB\n');
});

test('deleteBlock 删除中间块只吞掉块自身与紧邻空白行，不影响前后块', () => {
  const doc = 'A\n\nB\n\nC\n';
  const blocks = buildBlocks(doc);
  assert.equal(deleteBlock(doc, blocks, 1), 'A\n\nC\n');
  assert.equal(deleteBlock(doc, blocks, 0), 'B\n\nC\n');
  assert.equal(deleteBlock(doc, blocks, 2), 'A\n\nB\n');
});

test('deleteBlock 删除紧邻无空行块时不影响相邻块', () => {
  const doc = '# H1\nPara\n';
  const blocks = buildBlocks(doc);
  assert.equal(deleteBlock(doc, blocks, 0), 'Para\n');
  assert.equal(deleteBlock(doc, blocks, 1), '# H1\n');
});

test('deleteBlock 删除末尾块时收敛前方多余空行但保留前一块的单个换行', () => {
  const doc = '# t\n\n尾\n\n\n';
  assert.equal(deleteBlock(doc, buildBlocks(doc), 1), '# t\n');
  const doc2 = '# t\n\n尾';
  assert.equal(deleteBlock(doc2, buildBlocks(doc2), 1), '# t\n');
  // 仅剩一个块时整体删空
  assert.equal(deleteBlock('尾\n', buildBlocks('尾\n'), 0), '');
});

test('deleteBlock 删除最后一个块时仍保留前面的引用定义与 HTML 块', () => {
  const doc1 = '[foo]: https://example.com\n\nA\n';
  const blocks1 = buildBlocks(doc1);
  assert.equal(blocks1.length, 1);
  assert.equal(deleteBlock(doc1, blocks1, 0), '[foo]: https://example.com\n');
  const doc2 = '<div>raw</div>\n\nA\n';
  const blocks2 = buildBlocks(doc2);
  assert.equal(blocks2.length, 1);
  assert.equal(deleteBlock(doc2, blocks2, 0), '<div>raw</div>\n');
});
