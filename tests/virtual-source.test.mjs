import test from 'node:test';
import assert from 'node:assert/strict';
import { debounce } from '../js/utils.js';
import { createVirtualSource } from '../js/virtual-source.js';
import { openInlineEdit } from '../js/inline-edit.js';

// ---------- 轻量 mock DOM（无第三方依赖，仅覆盖被测模块用到的接口） ----------
const LH = 22;

function createMockElement(tag) {
  const listeners = new Map();
  const el = {
    tagName: String(tag).toUpperCase(),
    className: '',
    style: {},
    children: [],
    parent: null,
    _html: '',
    textContent: '',
    value: '',
    clientWidth: 320,
    clientHeight: 400,
    scrollTop: 0,
    selectionStart: 0,
    selectionEnd: 0,
    attributes: {},
    classList: {
      add(...names) {
        const set = new Set(el.className.split(/\s+/).filter(Boolean));
        names.forEach((n) => set.add(n));
        el.className = [...set].join(' ');
      },
      contains(name) {
        return el.className.split(/\s+/).includes(name);
      },
      remove(...names) {
        const set = new Set(el.className.split(/\s+/).filter(Boolean));
        names.forEach((n) => set.delete(n));
        el.className = [...set].join(' ');
      },
    },
    appendChild(child) {
      el.children.push(child);
      child.parent = el;
      return child;
    },
    append(...nodes) {
      nodes.forEach((n) => el.appendChild(n));
    },
    remove() {
      if (!el.parent) return;
      const idx = el.parent.children.indexOf(el);
      if (idx >= 0) el.parent.children.splice(idx, 1);
      el.parent = null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of listeners.get(type) || []) fn(event);
    },
    setAttribute(name, value) {
      el.attributes[name] = String(value);
    },
    getAttribute(name) {
      return el.attributes[name];
    },
    focus() {
      globalThis.document.activeElement = el;
    },
    setSelectionRange(a, b) {
      el.selectionStart = a;
      el.selectionEnd = b;
    },
    scrollTo() {},
  };
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._html; },
    set(v) {
      el._html = String(v);
      if (v === '') el.children = [];
    },
  });
  // 隐藏镜像：按字符数模拟软换行（每视觉行约 40 字符）
  Object.defineProperty(el, 'offsetHeight', {
    get() {
      if (el.className === 'source-inline-mirror') {
        const width = parseFloat(el.style.width) || 320;
        const charsPerRow = Math.max(1, Math.floor(width / 8));
        const rows = Math.max(1, Math.ceil((el.textContent || '').length / charsPerRow));
        return rows * LH;
      }
      return LH;
    },
  });
  return el;
}

const computedStyle = {
  paddingLeft: '0px',
  paddingRight: '0px',
  fontFamily: 'monospace',
  fontSize: '13px',
  fontWeight: '400',
  letterSpacing: '0px',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  overflowWrap: 'break-word',
  tabSize: '4',
};

let resizeObservers = [];
class MockResizeObserver {
  constructor(callback) {
    this.callback = callback;
    this.observed = [];
    this.disconnected = false;
    resizeObservers.push(this);
  }
  observe(target) { this.observed.push(target); }
  disconnect() { this.disconnected = true; }
}

globalThis.document = {
  createElement: (tag) => createMockElement(tag),
  activeElement: null,
};
globalThis.window = {
  addEventListener() {},
  setTimeout: (cb, ms) => setTimeout(cb, ms),
};
globalThis.getComputedStyle = () => computedStyle;
globalThis.ResizeObserver = MockResizeObserver;
globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};

function setupVirtualSource(text) {
  const sourceBody = createMockElement('div');
  const sourceCode = createMockElement('div');
  const sourceEmpty = createMockElement('div');
  const vs = createVirtualSource({ sourceBody, sourceCode, sourceEmpty });
  vs.setLines(text);
  return { vs, sourceBody, sourceCode };
}

const TEN_LINES = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n');

test('debounce.cancel() 阻止待执行回调，且取消后可再次调度', async () => {
  let calls = 0;
  const fn = debounce(() => { calls += 1; }, 20);
  fn();
  fn.cancel();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(calls, 0, 'cancel 后回调不应执行');
  fn();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(calls, 1, '再次调用仍应正常触发');
});

test('虚拟列表：编辑块扩展（3→6 行）时总高度、spacer 与下方第 6 行显示行号为 9', () => {
  const { vs, sourceCode } = setupVirtualSource(TEN_LINES);
  const editorHost = vs.setEditRange({ lineStart: 3, lineEnd: 5, visualRows: 6, logicalLines: 6 });
  assert.equal(editorHost.style.top, `${(3 - 1) * LH}px`);
  assert.equal(editorHost.style.height, `${6 * LH}px`);
  // 10 行 + (6 - 3) = 13 行
  assert.equal(sourceCode.style.height, `${13 * LH}px`);
  const html = sourceCode.children[0].innerHTML;
  assert.match(html, /class="source-line-spacer" style="height:132px"/);
  // 原第 3-5 行被 spacer 隐藏
  assert.doesNotMatch(html, /data-line="3"/);
  assert.doesNotMatch(html, /data-line="4"/);
  assert.doesNotMatch(html, /data-line="5"/);
  // 原第 6 行：6 + (6 - 3) = 9
  assert.match(html, /data-line="6" data-display-line="9"/);
  assert.match(html, /<span class="source-line-num">9<\/span>/);
  assert.doesNotMatch(html, /<span class="source-line-num">6<\/span>/);
});

test('虚拟列表：编辑块收缩（3→1 行）时总高度、spacer 与下方第 6 行显示行号为 4', () => {
  const { vs, sourceCode } = setupVirtualSource(TEN_LINES);
  vs.setEditRange({ lineStart: 3, lineEnd: 5, visualRows: 1, logicalLines: 1 });
  // 10 行 + (1 - 3) = 8 行
  assert.equal(sourceCode.style.height, `${8 * LH}px`);
  const html = sourceCode.children[0].innerHTML;
  assert.match(html, /class="source-line-spacer" style="height:22px"/);
  assert.doesNotMatch(html, /data-line="3"/);
  assert.doesNotMatch(html, /data-line="4"/);
  assert.doesNotMatch(html, /data-line="5"/);
  // 原第 6 行：6 + (1 - 3) = 4
  assert.match(html, /data-line="6" data-display-line="4"/);
  assert.match(html, /<span class="source-line-num">4<\/span>/);
});

test('虚拟列表：末块编辑且 y === edBottom 时 lineAtOffset 不越界（不跳过仍应渲染的首行）', () => {
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n');
  const { vs, sourceBody, sourceCode } = setupVirtualSource(lines);
  // 40 行 + (1 - 3) = 38 视觉行；末块底部 edBottom === totalHeight === 836
  sourceBody.scrollTop = 38 * LH;
  vs.setEditRange({ lineStart: 38, lineEnd: 40, visualRows: 1, logicalLines: 1 });
  assert.equal(sourceCode.style.height, `${38 * LH}px`);
  const windowEl = sourceCode.children[0];
  // 修复前 lineAtOffset 返回 lines.length + 1 = 41，起点变成第 25 行（translateY 528px）并漏掉第 24 行
  assert.equal(windowEl.style.transform, `translateY(${23 * LH}px)`);
  assert.match(windowEl.innerHTML, /data-line="24" data-display-line="24"/);
});

test('虚拟列表：updateEditRange 支持收缩并保留未传的 logicalLines，setEditRange 默认 logicalLines 为原始跨度', () => {
  const { vs, sourceCode } = setupVirtualSource(TEN_LINES);
  vs.setEditRange({ lineStart: 3, lineEnd: 5, visualRows: 4 });
  // logicalLines 默认 = 5 - 3 + 1 = 3，高度 = (10 + 1) * 22
  assert.equal(sourceCode.style.height, `${11 * LH}px`);
  assert.match(sourceCode.children[0].innerHTML, /data-line="6" data-display-line="6"/);
  // 只更新 visualRows（软换行变化），logicalLines 保留 3
  vs.updateEditRange({ visualRows: 6 });
  assert.equal(sourceCode.style.height, `${13 * LH}px`);
  assert.match(sourceCode.children[0].innerHTML, /data-line="6" data-display-line="6"/);
  // 收缩并更新 logicalLines
  vs.updateEditRange({ visualRows: 1, logicalLines: 1 });
  assert.equal(sourceCode.style.height, `${8 * LH}px`);
  assert.match(sourceCode.children[0].innerHTML, /data-line="6" data-display-line="4"/);
});

test('inline-edit：onResize 上报 (visualRows, logicalLines)，遵守 minRows，destroy 静默释放 ResizeObserver', () => {
  resizeObservers = [];
  const host = createMockElement('div');
  const resizes = [];
  let doneCalls = 0;
  const editor = openInlineEdit({
    host,
    startLine: 2,
    value: 'a\nb', // 初始 2 逻辑行 => minRows = 2
    onChange() {},
    onResize: (visualRows, logicalLines) => resizes.push([visualRows, logicalLines]),
    onDone: () => { doneCalls += 1; },
  });
  assert.deepEqual(resizes.at(-1), [2, 2]);
  const input = host.children[1];
  assert.equal(input.tagName, 'TEXTAREA');
  // 扩展为 5 逻辑行
  input.value = 'a\nb\nc\nd\ne';
  input.dispatch('input');
  assert.deepEqual(resizes.at(-1), [5, 5]);
  assert.equal(host.style.height, `${5 * LH}px`);
  // 收缩为 1 逻辑行：minRows=2 撑住最小高度，logicalLines 如实上报 1
  input.value = 'only';
  input.dispatch('input');
  assert.deepEqual(resizes.at(-1), [2, 1]);
  assert.equal(host.style.height, `${2 * LH}px`);
  // destroy：不触发 onDone，并断开 ResizeObserver
  assert.equal(resizeObservers.length, 1);
  assert.equal(resizeObservers[0].disconnected, false);
  editor.destroy();
  assert.equal(doneCalls, 0);
  assert.equal(resizeObservers[0].disconnected, true);
});
