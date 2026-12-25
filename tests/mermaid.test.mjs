import test from 'node:test';
import assert from 'node:assert/strict';
import { isBlockedMermaidTag, isSafeMermaidUrl, findMermaidFenceLine, parseSvgDimensions, clampMermaidScale, rewriteClonedSvgIds, flipFlowchartDirection } from '../js/mermaid.js';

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

test('parseSvgDimensions 优先 viewBox 解析原始宽高', () => {
  assert.deepEqual(parseSvgDimensions('0 0 1200 400', '100%', 'auto'), { width: 1200, height: 400 });
  assert.deepEqual(parseSvgDimensions('0,0,800,300', null, null), { width: 800, height: 300 });
  assert.deepEqual(parseSvgDimensions(' -10 -20 640.5 480.25 ', '10', '10'), { width: 640.5, height: 480.25 });
});

test('parseSvgDimensions viewBox 无效时回退 width/height 属性', () => {
  assert.deepEqual(parseSvgDimensions('', '900px', '450px'), { width: 900, height: 450 });
  assert.deepEqual(parseSvgDimensions(null, 700, 350), { width: 700, height: 350 });
  assert.deepEqual(parseSvgDimensions('0 0 0 100', '600', '200'), { width: 600, height: 200 });
});

test('parseSvgDimensions 无法定长时返回 null', () => {
  assert.equal(parseSvgDimensions(null, '100%', 'auto'), null);
  assert.deepEqual(parseSvgDimensions('0 0 100', '100', '100'), { width: 100, height: 100 }); // 段数不足回退属性
  assert.equal(parseSvgDimensions('0 0 -5 100', null, null), null);
  assert.equal(parseSvgDimensions(undefined, undefined, undefined), null);
});

test('clampMermaidScale 钳制到 0.2 – 4.0', () => {
  assert.equal(clampMermaidScale(1), 1);
  assert.equal(clampMermaidScale(0.1), 0.2);
  assert.equal(clampMermaidScale(10), 4);
  assert.equal(clampMermaidScale(NaN), 1);
  assert.equal(clampMermaidScale(2, 1, 3), 2);
});

test('rewriteClonedSvgIds 改写 #origId 样式作用域与 url()/href 引用', () => {
  const css = '#mermaid-123-1 .flowchart .edgePath { fill: none; } #mermaid-123-1 .node rect { fill: #ececff; }';
  assert.equal(rewriteClonedSvgIds('mermaid-123-1', 'mermaid-123-1-lb', css),
    '#mermaid-123-1-lb .flowchart .edgePath { fill: none; } #mermaid-123-1-lb .node rect { fill: #ececff; }');
  assert.equal(rewriteClonedSvgIds('mermaid-1', 'mermaid-1-lb', 'marker-end="url(#mermaid-1-arrow)" href="#mermaid-1"'),
    'marker-end="url(#mermaid-1-lb-arrow)" href="#mermaid-1-lb"');
});

test('rewriteClonedSvgIds 改写 id= 前缀（含下划线分隔的派生 id，如 marker）', () => {
  assert.equal(rewriteClonedSvgIds('mermaid-1', 'mermaid-1-lb', '<marker id="mermaid-1-arrow">'),
    '<marker id="mermaid-1-lb-arrow">');
  assert.equal(rewriteClonedSvgIds('mermaid-1', 'mermaid-1-lb', "<clipPath id='mermaid-1-clip'>"),
    "<clipPath id='mermaid-1-lb-clip'>");
  assert.equal(rewriteClonedSvgIds('mermaid-1', 'mermaid-1-lb', 'marker-end="url(#mermaid-1_flowchart-v2-pointEnd)"'),
    'marker-end="url(#mermaid-1-lb_flowchart-v2-pointEnd)"');
  assert.equal(rewriteClonedSvgIds('mermaid-1', 'mermaid-1-lb', '<marker id="mermaid-1_flowchart-v2-pointEnd">'),
    '<marker id="mermaid-1-lb_flowchart-v2-pointEnd">');
});

test('rewriteClonedSvgIds 缺参 / 非字符串原样返回', () => {
  assert.equal(rewriteClonedSvgIds('', 'x-lb', '#a {}'), '#a {}');
  assert.equal(rewriteClonedSvgIds('a', '', '#a {}'), '#a {}');
  assert.equal(rewriteClonedSvgIds('a', 'a-lb', null), null);
  assert.equal(rewriteClonedSvgIds('a', 'a-lb', '#a {}'), '#a-lb {}');
});

test('flipFlowchartDirection flowchart TD ↔ LR（其余内容原样）', () => {
  const td = 'flowchart TD\n  A --> B\n  B --> C';
  const lr = flipFlowchartDirection(td);
  assert.equal(lr, 'flowchart LR\n  A --> B\n  B --> C');
  // 再翻一次回到 TD
  assert.equal(flipFlowchartDirection(lr), td);
});

test('flipFlowchartDirection graph TB → LR，BT ↔ RL，大小写不敏感', () => {
  assert.equal(flipFlowchartDirection('graph TB\nA-->B'), 'graph LR\nA-->B');
  assert.equal(flipFlowchartDirection('FLOWCHART BT\nA-->B'), 'FLOWCHART RL\nA-->B');
  assert.equal(flipFlowchartDirection('flowchart rl\nA-->B'), 'flowchart BT\nA-->B');
  assert.equal(flipFlowchartDirection('  flowchart   lr\nA-->B'), '  flowchart   TD\nA-->B');
});

test('flipFlowchartDirection 跳过前导空行、%% 注释与 %%{...}%% 指令块', () => {
  const src = '\n\n%% 这是注释\n%%{init: {"theme":"dark"}}%%\nflowchart TD\nA-->B';
  assert.equal(flipFlowchartDirection(src), '\n\n%% 这是注释\n%%{init: {"theme":"dark"}}%%\nflowchart LR\nA-->B');
  const multi = '%%{\n  "theme": "dark"\n}%%\n%% 普通注释\ngraph TD\nA-->B';
  assert.equal(flipFlowchartDirection(multi), '%%{\n  "theme": "dark"\n}%%\n%% 普通注释\ngraph LR\nA-->B');
});

test('flipFlowchartDirection 非 flowchart/graph 返回 null', () => {
  assert.equal(flipFlowchartDirection('sequenceDiagram\n  Alice->>Bob: hi'), null);
  assert.equal(flipFlowchartDirection('classDiagram\nclass A'), null);
  assert.equal(flipFlowchartDirection(''), null);
  assert.equal(flipFlowchartDirection('%% only a comment'), null);
  assert.equal(flipFlowchartDirection(null), null);
});
