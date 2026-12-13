/**
 * 源码区的就地编辑器
 *
 * 一个绝对定位的容器里放「行号列 + textarea」，覆盖在某个块的原始行位置上。
 * 只负责输入与外观，不碰文档状态：内容变化通过 onChange 交回调用方。
 */

const LINE_HEIGHT = 22;
const MIN_ROWS = 3;

/**
 * @param {object} opts
 * @param {HTMLElement} opts.host       virtual-source 提供的容器
 * @param {number} opts.startLine       该块首行的行号（1 基）
 * @param {string} opts.value           块原文
 * @param {(value: string) => void} opts.onChange
 * @param {(visualLines: number) => void} [opts.onResize]
 * @param {(result: {cancelled: boolean, value: string}) => void} opts.onDone
 */
export function openInlineEdit({ host, startLine, value, onChange, onResize, onDone }) {
  host.innerHTML = '';

  const gutter = document.createElement('div');
  gutter.className = 'source-inline-gutter';
  const gutterInner = document.createElement('div');
  gutterInner.className = 'source-inline-gutter-inner';
  gutter.appendChild(gutterInner);

  const input = document.createElement('textarea');
  input.className = 'source-inline-input';
  input.value = value;
  input.wrap = 'off';
  input.spellcheck = false;
  input.autocapitalize = 'off';
  input.setAttribute('aria-label', '编辑源码片段');

  host.append(gutter, input);

  let closed = false;
  let composing = false;

  function renderGutter() {
    const rows = input.value.split('\n').length;
    let html = '';
    for (let i = 0; i < rows; i += 1) {
      html += `<div class="source-inline-num">${startLine + i}</div>`;
    }
    gutterInner.innerHTML = html;
  }

  function syncGutter() {
    gutterInner.style.transform = `translateY(${-input.scrollTop}px)`;
  }

  function syncHeight() {
    const rows = Math.max(MIN_ROWS, input.value.split('\n').length + 1);
    const height = rows * LINE_HEIGHT;
    host.style.height = `${height}px`;
    input.style.height = `${height}px`;
    if (typeof onResize === 'function') onResize(Math.ceil(height / LINE_HEIGHT));
  }

  function emitChange() {
    if (composing) return;
    if (typeof onChange === 'function') onChange(input.value);
  }

  function finish(cancelled) {
    if (closed) return;
    closed = true;
    if (typeof onDone === 'function') onDone({ cancelled, value: input.value });
  }

  input.addEventListener('input', () => {
    renderGutter();
    syncHeight();
    syncGutter();
    emitChange();
  });
  input.addEventListener('scroll', syncGutter, { passive: true });
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => {
    composing = false;
    renderGutter();
    syncHeight();
    emitChange();
  });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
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

  renderGutter();
  syncHeight();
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
  };
}
