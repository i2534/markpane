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
  // { lineStart, lineEnd, visualRows, logicalLines }
  // visualRows 为软换行后的视觉行数，logicalLines 为编辑后的逻辑行数
  let editRange = null;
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

  /** 被编辑块在原始文档中的逻辑行跨度 */
  function origSpan() {
    return editRange ? editRange.lineEnd - editRange.lineStart + 1 : 0;
  }

  /** 视觉行数相对原始跨度的差值（可正可负：增行/软换行增高，删行收缩） */
  function visualDelta() {
    return editRange ? editRange.visualRows - origSpan() : 0;
  }

  /** 逻辑行数相对原始跨度的差值（可正可负），用于计算下方行显示行号 */
  function logicalDelta() {
    return editRange ? editRange.logicalLines - origSpan() : 0;
  }

  /** 第 num（1 基）逻辑行顶部的纵向偏移；块之后的行整体平移 visualDelta */
  function offsetFor(num) {
    return (num - 1 + (editRange && num > editRange.lineEnd ? visualDelta() : 0)) * LH;
  }

  function isHiddenLine(num) {
    return Boolean(editRange)
      && num >= editRange.lineStart
      && num <= editRange.lineEnd;
  }

  function totalHeight() {
    return Math.max(LH, (lines.length + visualDelta()) * LH);
  }

  /** 按分段几何找 y 偏移对应的逻辑行号（块内统一命中块首行） */
  function lineAtOffset(y) {
    if (!lines.length) return 1;
    const yy = Math.max(0, y);
    if (!editRange) {
      return Math.max(1, Math.min(lines.length, Math.floor(yy / LH) + 1));
    }
    const edTop = (editRange.lineStart - 1) * LH;
    const edBottom = edTop + editRange.visualRows * LH;
    if (y < edTop) {
      return Math.max(1, Math.min(editRange.lineStart - 1, Math.floor(yy / LH) + 1));
    }
    if (y < edBottom) return editRange.lineStart;
    return Math.min(lines.length, editRange.lineEnd + 1 + Math.floor((y - edBottom) / LH));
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
    const count = Math.ceil(viewH / LH) + OVERSCAN * 2 + Math.max(0, visualDelta()) + origSpan();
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
      const isAfterEdit = Boolean(editRange) && num > editRange.lineEnd;
      const displayLine = isAfterEdit ? num + logicalDelta() : num;
      html += `<div class="${cls}" data-line="${num}" data-display-line="${displayLine}" style="height:${LH}px">` +
        `<span class="source-line-num">${displayLine}</span>` +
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
     * @param {{lineStart: number, lineEnd: number, visualRows: number, logicalLines?: number}} range
     * @returns {HTMLElement}
     */
    setEditRange({ lineStart, lineEnd, visualRows, logicalLines }) {
      const ls = Math.max(1, lineStart);
      const le = Math.max(ls, lineEnd);
      editRange = {
        lineStart: ls,
        lineEnd: le,
        visualRows: Math.max(1, visualRows),
        logicalLines: logicalLines == null ? le - ls + 1 : Math.max(1, logicalLines),
      };
      ensureEditorHost();
      layoutEditorHost();
      paint();
      return editorHost;
    },
    /** 编辑器软换行/增删行变化时更新占位视觉行数；未传 logicalLines 时保留原值 */
    updateEditRange({ visualRows, logicalLines }) {
      if (!editRange) return;
      editRange.visualRows = Math.max(1, visualRows);
      if (logicalLines != null) editRange.logicalLines = Math.max(1, logicalLines);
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
