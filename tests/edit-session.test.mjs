import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildBlocks } from '../js/blocks.js';
import { freezeReason, trimStack, editLabel, BLOCK_TYPE_NAMES } from '../js/edit-session.js';

const require = createRequire(import.meta.url);
const { marked } = require('../vendor/marked.min.js');
globalThis.marked = marked; // blocks.js 在浏览器里读全局 marked，测试里补上

function makeBlocks(doc) {
  const blocks = buildBlocks(doc);
  blocks.forEach((b) => { b.element = {}; }); // freezeReason 要求 block.element 存在
  return blocks;
}

test('freezeReason 无块或无 element 回退 fallback', () => {
  assert.equal(freezeReason('x', [], null, 'x'), 'fallback');
  assert.equal(freezeReason('x', [{ type: 'paragraph' }], { type: 'paragraph' }, 'x'), 'fallback');
});

test('freezeReason 未闭合围栏与非代码块含围栏返回 fence', () => {
  const doc = 'para\n';
  const blocks = makeBlocks(doc);
  assert.equal(freezeReason(doc, blocks, blocks[0], '```js\nconst x = 1;'), 'fence');
  assert.equal(freezeReason(doc, blocks, blocks[0], '```js\nx\n```'), 'fence'); // paragraph 含围栏
});

test('freezeReason 拆块返回 split', () => {
  const doc = 'para\n';
  const blocks = makeBlocks(doc);
  assert.equal(freezeReason(doc, blocks, blocks[0], '第一段\n\n第二段'), 'split');
});

test('freezeReason 与邻块合并返回 merge', () => {
  const doc = '# H1\nPara\n';
  const blocks = makeBlocks(doc);
  assert.equal(blocks.length, 2);
  assert.equal(freezeReason(doc, blocks, blocks[0], 'Para'), 'merge');
});

test('freezeReason 引用/脚注定义与引用语法返回 ref', () => {
  const doc = 'A [foo]\n\n[foo]: https://example.com\n';
  const blocks = makeBlocks(doc);
  assert.equal(freezeReason(doc, blocks, blocks[0], 'A [foo] 改'), 'ref');
  const doc2 = 'para\n';
  assert.equal(freezeReason(doc2, makeBlocks(doc2), makeBlocks(doc2)[0], 'para[^1]'), 'ref');
});

test('freezeReason 原始 HTML 返回 html', () => {
  const doc = 'para\n';
  const blocks = makeBlocks(doc);
  assert.equal(freezeReason(doc, blocks, blocks[0], 'para\n<div>hi</div>'), 'html');
});

test('freezeReason mermaid 围栏返回 mermaid，普通编辑返回 null', () => {
  const doc = '```js\nx = 1\n```\n';
  const blocks = makeBlocks(doc);
  assert.equal(blocks[0].type, 'code');
  assert.equal(freezeReason(doc, blocks, blocks[0], '```mermaid\ngraph TD\nA-->B\n```'), 'mermaid');
  const doc2 = 'para\n';
  const blocks2 = makeBlocks(doc2);
  assert.equal(freezeReason(doc2, blocks2, blocks2[0], 'para 改'), null);
});

test('trimStack 20 条上限', () => {
  const stack = Array.from({ length: 25 }, (_, i) => ({ text: `t${i}`, label: '编辑', ts: i }));
  trimStack(stack);
  assert.equal(stack.length, 20);
  assert.equal(stack[0].text, 't5');
});

test('trimStack 8MB 上限（保留至少 1 条）', () => {
  const big = 'x'.repeat(3 * 1024 * 1024);
  const stack = [{ text: big }, { text: big }, { text: big }];
  trimStack(stack);
  assert.equal(stack.length, 2);
});

test('editLabel 删除/拆分/修改摘要', () => {
  assert.equal(editLabel({ type: 'paragraph', lineStart: 3 }, '', '旧内容'), '🗑 删除段落 · 行3 · 旧内容');
  assert.equal(editLabel({ type: 'paragraph', lineStart: 1 }, '新段一\n\n新段二', '旧'), '✂️ 拆分段落 · 行1 · 旧→新段一 新段二');
  assert.equal(editLabel({ type: 'heading', lineStart: 2 }, '新标题', '旧标题'), '✏️ 修改标题 · 行2 · 旧标题→新标题');
  assert.equal(editLabel({ type: 'unknown', lineStart: 5 }, 'abc', ''), '✏️ 修改块 · 行5 · abc');
  assert.ok(BLOCK_TYPE_NAMES.heading === '标题');
});
