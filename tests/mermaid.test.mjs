import test from 'node:test';
import assert from 'node:assert/strict';
import { isBlockedMermaidTag, isSafeMermaidUrl, findMermaidFenceLine } from '../js/mermaid.js';

test('isBlockedMermaidTag 拦截危险标签（大小写不敏感）', () => {
  for (const t of ['script', 'SCRIPT', 'iframe', 'object', 'embed', 'form', 'base', 'meta', 'link', 'set', 'animate', 'animateTransform', 'animateMotion', 'animateColor', 'discard', 'mpath']) {
    assert.equal(isBlockedMermaidTag(t), true, t);
  }
  for (const t of ['svg', 'g', 'path', 'text', 'foreignObject', 'div', '', null, undefined]) {
    assert.equal(isBlockedMermaidTag(t), false, String(t));
  }
});

test('isSafeMermaidUrl 放行 https / http / mailto / 相对 / 锚点', () => {
  assert.equal(isSafeMermaidUrl('https://example.com/a.png'), true);
  assert.equal(isSafeMermaidUrl('http://example.com'), true);
  assert.equal(isSafeMermaidUrl('HTTPS://EXAMPLE.COM'), true);
  assert.equal(isSafeMermaidUrl('mailto:a@example.com'), true);
  assert.equal(isSafeMermaidUrl('/abs/path.svg'), true);
  assert.equal(isSafeMermaidUrl('relative/path.svg'), true);
  assert.equal(isSafeMermaidUrl('#anchor'), true);
  assert.equal(isSafeMermaidUrl('//cdn.example.com/x.svg'), true);
  assert.equal(isSafeMermaidUrl(''), true);
});

test('isSafeMermaidUrl 拒绝危险协议', () => {
  assert.equal(isSafeMermaidUrl('javascript:alert(1)'), false);
  assert.equal(isSafeMermaidUrl('JavaScript:alert(1)'), false);
  assert.equal(isSafeMermaidUrl('vbscript:msgbox'), false);
  assert.equal(isSafeMermaidUrl('data:image/svg+xml,<svg/>'), false);
  assert.equal(isSafeMermaidUrl('blob:https://example.com/123'), false);
  assert.equal(isSafeMermaidUrl('file:///etc/passwd'), false);
});

test('isSafeMermaidUrl 剥离控制字符与空白后仍拒绝绕过', () => {
  assert.equal(isSafeMermaidUrl('java\tscript:alert(1)'), false);
  assert.equal(isSafeMermaidUrl('java\nscript:alert(1)'), false);
  assert.equal(isSafeMermaidUrl('  javascript:alert(1)'), false);
  assert.equal(isSafeMermaidUrl('\x01\x02javascript:alert(1)'), false);
  assert.equal(isSafeMermaidUrl('java\x7fscript:alert(1)'), false);
  assert.equal(isSafeMermaidUrl(' vbscript :msgbox'), false);
  // 空白剥离后仍是合法协议则放行
  assert.equal(isSafeMermaidUrl(' https://example.com '), true);
});

test('findMermaidFenceLine 定位第 n 个 mermaid 围栏（1-based 行号）', () => {
  const doc = '# T\n\n```mermaid\ngraph TD\nA-->B\n```\n\n```js\nx=1\n```\n\n~~~mermaid\ngraph TD\nC-->D\n~~~\n';
  assert.equal(findMermaidFenceLine(doc, 1), 3);
  assert.equal(findMermaidFenceLine(doc, 2), 12);
  assert.equal(findMermaidFenceLine(doc, 3), 0);
  assert.equal(findMermaidFenceLine(doc, 0), 0);
  assert.equal(findMermaidFenceLine('', 1), 0);
  assert.equal(findMermaidFenceLine('```MERMAID\nx\n```', 1), 1);
});
