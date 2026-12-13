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
  let editRange = null;   // { lineStart, lineEnd, visualRows }（visualRows 为软换行后的视觉行数）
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
    editorHost.style.height = `${Math.max(1, editRange.visualRows) * LH}px`;
  }

  /** 块软换行多出来的视觉行数（相对其逻辑行数） */
  function extraRows() {
    if (!editRange) return 0;
    const logical = editRange.lineEnd - editRange.lineStart + 1;
    return Math.max(0, editRange.visualRows - logical);
  }

  /** 第 num（1 基）逻辑行顶部的纵向偏移；块之后的行整体下移 extra */
  function offsetFor(num) {
    const extra = extraRows() * LH;
    return (num - 1) * LH + (editRange && num > editRange.lineEnd ? extra : 0);
  }

  function isHiddenLine(num) {
    return Boolean(editRange)
      && num >= editRange.lineStart
      && num <= editRange.lineEnd;
  }

  function totalHeight() {
    return Math.max(LH, lines.length * LH + extraRows() * LH);
  }

  /** 二分找顶部偏移 <= y 的最大逻辑行号 */
  function lineAtOffset(y) {
    let lo = 1, hi = lines.length, ans = 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (offsetFor(mid) <= y) { ans = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    return ans;
  }

  function paint() {
    if (!windowEl || !lines.length) return;
    const scrollTop = sourceBody.scrollTop;
    const viewH = sourceBody.clientHeight || 400;
    let start = Math.max(0, lineAtOffset(scrollTop) - 1 - OVERSCAN);
    // 起点落在被隐藏块内部时，回退到块首行，保证整块占位完整渲染
    if (editRange && start + 1 > editRange.lineStart && start + 1 <= editRange.lineEnd) {
      start = editRange.lineStart - 1;
    }
    const count = Math.ceil(viewH / LH) + OVERSCAN * 2 + extraRows();
    const end = Math.min(lines.length, start + count);

    sourceCode.style.height = `${totalHeight()}px`;
    windowEl.style.transform = `translateY(${offsetFor(start + 1)}px)`;

    let html = '';
    for (let i = start; i < end; i++) {
      const num = i + 1;
      if (editRange && num === editRange.lineStart) {
        // 整块用一个占位撑出软换行后的视觉高度，块后行自然下移
        html += `<div class="source-line-spacer" style="height:${editRange.visualRows * LH}px"></div>`;
        i = editRange.lineEnd - 1;
        continue;
      }
      if (isHiddenLine(num)) continue;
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
      const top = Math.max(0, offsetFor(idx + 1) - sourceBody.clientHeight / 3);
      sourceBody.scrollTo({ top, behavior });
      schedulePaint();
    },
    refresh() {
      schedulePaint();
    },
    /**
     * 把某块所在的逻辑行空出来（整块占位撑出软换行视觉高度），并返回编辑器容器。
     * @param {{lineStart: number, lineEnd: number, visualRows: number}} range
     * @returns {HTMLElement}
     */
    setEditRange({ lineStart, lineEnd, visualRows }) {
      const ls = Math.max(1, lineStart);
      editRange = {
        lineStart: ls,
        lineEnd: Math.max(ls, lineEnd),
        visualRows: Math.max(1, visualRows),
      };
      ensureEditorHost();
      layoutEditorHost();
      paint();
      return editorHost;
    },
    /** 编辑器软换行高度变化时更新占位视觉行数 */
    updateEditRange({ visualRows }) {
      if (!editRange) return;
      editRange.visualRows = Math.max(1, visualRows);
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
