/**
 * 源码区的就地编辑器
 *
 * 一个绝对定位的容器里放「行号列 + textarea」，覆盖在某个块的原始行位置上。
 * 只负责输入与外观，不碰文档状态：内容变化通过 onChange 交回调用方。
 *
 * 长行采用软换行（pre-wrap，无横向滚动条）。由于换行后「1 逻辑行 ≠ 1 视觉行」，
 * 用一个隐藏镜像元素量出每个逻辑行换行后的视觉行数，据此动态计算容器高度、
 * 行号列（逻辑行首行显示行号、续行留空）与虚拟列表占位，保持几何对齐。
 */

const LINE_HEIGHT = 22;
const MIN_ROWS = 3;

/**
 * @param {object} opts
 * @param {HTMLElement} opts.host       virtual-source 提供的容器
 * @param {number} opts.startLine       该块首行的行号（1 基）
 * @param {string} opts.value           块原文
 * @param {(value: string) => void} opts.onChange
 * @param {(visualRows: number, logicalLines: number) => void} [opts.onResize]
 * @param {(result: {cancelled: boolean, value: string}) => void} opts.onDone
 */
export function openInlineEdit({ host, startLine, value, onChange, onResize, onDone }) {
  host.innerHTML = '';
  const initialLines = Math.max(1, String(value ?? '').split('\n').length);
  // 原块不足 3 行时按实际行数起步；允许随实际行数收缩（但不少于 minRows）
  const minRows = Math.min(MIN_ROWS, initialLines);

  const gutter = document.createElement('div');
  gutter.className = 'source-inline-gutter';
  const gutterInner = document.createElement('div');
  gutterInner.className = 'source-inline-gutter-inner';
  gutter.appendChild(gutterInner);

  const input = document.createElement('textarea');
  input.className = 'source-inline-input';
  input.value = value ?? '';
  input.wrap = 'soft';
  input.spellcheck = false;
  input.autocapitalize = 'off';
  input.setAttribute('aria-label', '编辑源码片段');

  // 隐藏镜像：与 textarea 内容区同宽同字体同换行规则，用于量每逻辑行的视觉行数
  const mirror = document.createElement('div');
  mirror.className = 'source-inline-mirror';
  mirror.setAttribute('aria-hidden', 'true');

  host.append(gutter, input, mirror);

  let closed = false;
  let composing = false;
  let lastWidth = -1;
  let perLineRows = [];
  let logicalLines = initialLines;

  function contentWidth(cs) {
    return Math.max(1, input.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
  }

  /** 量一个逻辑行软换行后占几个视觉行 */
  function measureLineRows(line, width, cs) {
    mirror.style.width = `${width}px`;
    mirror.style.fontFamily = cs.fontFamily;
    mirror.style.fontSize = cs.fontSize;
    mirror.style.fontWeight = cs.fontWeight;
    mirror.style.lineHeight = `${LINE_HEIGHT}px`;
    mirror.style.letterSpacing = cs.letterSpacing;
    mirror.style.whiteSpace = cs.whiteSpace;
    mirror.style.wordBreak = cs.wordBreak;
    mirror.style.overflowWrap = cs.overflowWrap;
    mirror.style.tabSize = cs.tabSize;
    mirror.textContent = line;
    return Math.max(1, Math.round(mirror.offsetHeight / LINE_HEIGHT));
  }

  function computeLayout() {
    const cs = getComputedStyle(input);
    const width = contentWidth(cs);
    const lines = input.value.split('\n');
    perLineRows = lines.map((l) => measureLineRows(l, width, cs));
    logicalLines = lines.length;
    const rawVisual = perLineRows.reduce((a, b) => a + b, 0);
    return { rawVisual, logicalLines };
  }

  function renderGutter() {
    let html = '';
    perLineRows.forEach((rows, i) => {
      html += `<div class="source-inline-num">${startLine + i}</div>`;
      for (let k = 1; k < rows; k += 1) html += '<div class="source-inline-num source-inline-cont"></div>';
    });
    gutterInner.innerHTML = html;
  }

  function syncGutter() {
    gutterInner.style.transform = `translateY(${-input.scrollTop}px)`;
  }

  function relayout() {
    const { rawVisual, logicalLines: linesCount } = computeLayout();
    const visualRows = Math.max(minRows, rawVisual);
    renderGutter();
    const height = visualRows * LINE_HEIGHT;
    host.style.height = `${height}px`;
    input.style.height = `${height}px`;
    lastWidth = input.clientWidth;
    if (typeof onResize === 'function') onResize(visualRows, linesCount);
    syncGutter();
  }

  function emitChange() {
    if (composing) return;
    if (typeof onChange === 'function') onChange(input.value);
  }

  function finish(cancelled) {
    if (closed) return;
    closed = true;
    if (resizeObserver) resizeObserver.disconnect();
    if (typeof onDone === 'function') onDone({ cancelled, value: input.value });
  }

  /** 静默销毁（不触发 onDone），供丢弃编辑会话时释放 ResizeObserver */
  function destroy() {
    closed = true;
    if (resizeObserver) resizeObserver.disconnect();
  }

  input.addEventListener('input', () => {
    relayout();
    emitChange();
  });
  input.addEventListener('scroll', syncGutter, { passive: true });
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => {
    composing = false;
    relayout();
    emitChange();
  });
  /** 对选区覆盖的行按行缩进/反缩进 */
  function replaceRange(text, start, end, selectMode) {
    if (typeof input.setRangeText === 'function') {
      input.setRangeText(text, start, end, selectMode);
    } else {
      input.value = input.value.slice(0, start) + text + input.value.slice(end);
      input.selectionStart = input.selectionEnd = start + text.length;
    }
  }

  function indentLines(outdent) {
    const val = input.value;
    const s = input.selectionStart;
    const epos = input.selectionEnd;
    const lineStart = val.lastIndexOf('\n', s - 1) + 1;
    let nl = val.indexOf('\n', epos);
    // 选区恰好止于某行行首时，不把该行计入缩进范围
    if (epos > lineStart && val[epos - 1] === '\n') nl = epos - 1;
    const blockEnd = nl === -1 ? val.length : nl;
    const lines = val.slice(lineStart, blockEnd).split('\n');
    let firstRemoved = 0, totalRemoved = 0;
    const newSeg = lines.map((l, i) => {
      if (!outdent) return '\t' + l;
      const m = /^(\t| {1,2})/.exec(l);
      const n = m ? m[0].length : 0;
      if (i === 0) firstRemoved = n;
      totalRemoved += n;
      return l.slice(n);
    }).join('\n');
    replaceRange(newSeg, lineStart, blockEnd, 'end');
    const ns = Math.max(lineStart, s + (outdent ? -firstRemoved : 1));
    input.selectionStart = ns;
    input.selectionEnd = Math.max(ns, epos + (outdent ? -totalRemoved : lines.length));
  }

  /**
   * Tab：光标处插入制表符（多行选区按行缩进）。
   * Shift+Tab：优先删光标前的缩进字符（可撤销行中 Tab），否则按行反缩进。
   * 阻止默认焦点移动（否则会 blur 退出编辑）。
   */
  function applyTab(outdent) {
    const val = input.value;
    const s = input.selectionStart;
    const epos = input.selectionEnd;
    if (!outdent && s === epos) {
      replaceRange('\t', s, s, 'end');
    } else if (outdent && s === epos) {
      const m = /(\t| {1,2})$/.exec(val.slice(0, s));
      if (m) {
        const at = s - m[0].length;
        replaceRange('', at, s, 'end');
      } else {
        indentLines(true);
      }
    } else {
      indentLines(outdent);
    }
    relayout();
    emitChange();
  }

  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      applyTab(e.shiftKey);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      finish(true);
      return;
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      e.stopPropagation();
      finish(false);
    }
  });
  input.addEventListener('blur', () => {
    // 让点击别处先完成聚焦切换，再判断是否真的离开了编辑器
    window.setTimeout(() => {
      if (closed) return;
      if (document.activeElement === input) return;
      finish(false);
    }, 0);
  });

  // 面板拖宽/窗口缩放改变 textarea 宽度时重新量换行
  const resizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => {
      if (closed) return;
      if (input.clientWidth !== lastWidth) relayout();
    })
    : null;
  if (resizeObserver) resizeObserver.observe(input);

  relayout();
  input.focus();
  const caret = input.value.length;
  input.setSelectionRange(caret, caret);
  syncGutter();

  return {
    getValue() {
      return input.value;
    },
    focus() {
      input.focus();
    },
    close(cancelled = false) {
      finish(cancelled);
    },
    destroy,
  };
}
