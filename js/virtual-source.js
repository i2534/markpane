import { CONFIG } from './config.js';
import { escapeHtml } from './utils.js';

/**
 * 源码面板虚拟列表：只渲染可视区域附近的行
 *
 * 片段编辑：`setEditRange()` 让某一块所在的行位置空出来（保留占位，避免后续行错位），
 * 并在同一坐标空间里放一个绝对定位的编辑器容器（`.source-inline-editor`）。
 * 容器是 `#sourceCode` 的直接子节点，`paint()` 重绘行不会影响它。
 */
export function createVirtualSource({ sourceBody, sourceCode, sourceEmpty }) {
  const LH = CONFIG.SOURCE_LINE_HEIGHT;
  const OVERSCAN = CONFIG.SOURCE_OVERSCAN;

  let lines = [];
  let activeLine = -1;
  let searchMatches = new Set();
  let windowEl = null;
  let scrollBound = false;
  let raf = 0;
  let editRange = null;   // { lineStart, visualLines }
  let editorHost = null;

  function ensureDom() {
    if (windowEl) return;
    sourceCode.innerHTML = '';
    sourceCode.classList.add('source-virtual-root');
    windowEl = document.createElement('div');
    windowEl.className = 'source-virtual-window';
    sourceCode.appendChild(windowEl);
  }

  function ensureEditorHost() {
    if (!editorHost) {
      editorHost = document.createElement('div');
      editorHost.className = 'source-inline-editor';
      sourceCode.appendChild(editorHost);
    }
    return editorHost;
  }

  function layoutEditorHost() {
    if (!editorHost || !editRange) return;
    editorHost.style.top = `${(editRange.lineStart - 1) * LH}px`;
    editorHost.style.height = `${Math.max(1, editRange.visualLines) * LH}px`;
  }

  function isHiddenLine(num) {
    return Boolean(editRange)
      && num >= editRange.lineStart
      && num < editRange.lineStart + editRange.visualLines;
  }

  function totalHeight() {
    return Math.max(LH, lines.length * LH);
  }

  function paint() {
    if (!windowEl || !lines.length) return;
    const scrollTop = sourceBody.scrollTop;
    const viewH = sourceBody.clientHeight || 400;
    const start = Math.max(0, Math.floor(scrollTop / LH) - OVERSCAN);
    const count = Math.ceil(viewH / LH) + OVERSCAN * 2;
    const end = Math.min(lines.length, start + count);

    sourceCode.style.height = `${totalHeight()}px`;
    windowEl.style.transform = `translateY(${start * LH}px)`;

    let html = '';
    for (let i = start; i < end; i++) {
      const num = i + 1;
      if (isHiddenLine(num)) {
        html += `<div class="source-line-spacer" style="height:${LH}px"></div>`;
        continue;
      }
      const cls = [
        'source-line',
        num === activeLine ? 'active' : '',
        searchMatches.has(num) ? 'search-match' : '',
      ].filter(Boolean).join(' ');
      const escaped = escapeHtml(lines[i]);
      html += `<div class="${cls}" data-line="${num}" style="height:${LH}px">` +
        `<span class="source-line-num">${num}</span>` +
        `<span class="source-line-code">${escaped || '&nbsp;'}</span></div>`;
    }
    windowEl.innerHTML = html;
  }

  function schedulePaint() {
    if (raf) cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      raf = 0;
      paint();
    });
  }

  function bindScroll() {
    if (scrollBound) return;
    scrollBound = true;
    sourceBody.addEventListener('scroll', schedulePaint, { passive: true });
    window.addEventListener('resize', schedulePaint, { passive: true });
  }

  return {
    setLines(text) {
      lines = text.split('\n');
      activeLine = -1;
      searchMatches = new Set();
      ensureDom();
      sourceEmpty.style.display = 'none';
      sourceCode.style.display = 'block';
      bindScroll();
      sourceBody.scrollTop = 0;
      paint();
    },
    getLineCount() {
      return lines.length;
    },
    getLineText(lineNum) {
      return lines[lineNum - 1] || '';
    },
    setActiveLine(lineNum) {
      activeLine = lineNum;
      schedulePaint();
    },
    setSearchMatches(lineNums) {
      searchMatches = new Set(lineNums);
      schedulePaint();
    },
    clearSearch() {
      searchMatches = new Set();
      schedulePaint();
    },
    scrollToLine(lineNum, behavior = 'smooth') {
      const idx = Math.max(0, Math.min(lineNum - 1, lines.length - 1));
      activeLine = idx + 1;
      const top = Math.max(0, idx * LH - sourceBody.clientHeight / 3);
      sourceBody.scrollTo({ top, behavior });
      schedulePaint();
    },
    refresh() {
      schedulePaint();
    },
    /**
     * 把某块所在的行空出来，并返回编辑器容器。
     * @param {{lineStart: number, visualLines: number}} range
     * @returns {HTMLElement}
     */
    setEditRange({ lineStart, visualLines }) {
      editRange = { lineStart: Math.max(1, lineStart), visualLines: Math.max(1, visualLines) };
      ensureEditorHost();
      layoutEditorHost();
      paint();
      return editorHost;
    },
    /** 编辑器高度变化时更新占位行数 */
    updateEditRange({ visualLines }) {
      if (!editRange) return;
      editRange.visualLines = Math.max(1, visualLines);
      layoutEditorHost();
      paint();
    },
    clearEditRange() {
      editRange = null;
      if (editorHost) {
        editorHost.remove();
        editorHost = null;
      }
      paint();
    },
    getEditorHost() {
      return editorHost;
    },
  };
}
