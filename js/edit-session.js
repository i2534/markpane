import { escapeHtml } from './utils.js';
import { buildBlocks, replaceBlock, deleteBlock, countRenderableTokens } from './blocks.js';
import { openInlineEdit } from './inline-edit.js';

const PREVIEW_DEBOUNCE_MS = 200;

export const BLOCK_TYPE_NAMES = {
  heading: '标题', paragraph: '段落', list: '列表', code: '代码',
  table: '表格', blockquote: '引用', hr: '分隔线', html: 'HTML',
};

/** 判断这次编辑是否需要暂停实时预览（参数化，不读全局 state） */
export function freezeReason(rawText, blocks, block, raw) {
  if (!block || !block.element) return 'fallback';
  if (countRenderableTokens(raw) !== 1) return 'split';
  // C3 已剥离块尾换行：按 replaceBlock 实际写入的 body 检查合并/拆分，避免误判
  const body = String(raw ?? '').replace(/(?:\n[ \t]*)+$/, '');
  const fences = (raw.match(/^\s{0,3}(```|~~~)/gm) || []).length;
  if (fences % 2 === 1) return 'fence';
  if (fences > 0 && block.type !== 'code') return 'fence';
  if (/^\s{0,3}<(div|details|section|table|figure|pre|script|style|iframe)\b/im.test(raw)) return 'html';
  // 快捷引用 [foo] / 脚注：单块解析拿不到全文定义；文档含定义时任何含 [ 的编辑都冻结
  const hasDefs = /^\s{0,3}\[[^\]\n]+\]:/m.test(rawText) || /\[\^/.test(rawText);
  if (/\]\[|\[\^/.test(raw) || (hasDefs && raw.includes('['))) return 'ref';
  // 与邻块合并/边界变化：新文本+分隔+邻块一起 lex，token 数不符即冻结
  const idx = blocks.indexOf(block);
  const next = blocks[idx + 1];
  if (next) {
    const sep = rawText.slice(block.end, next.start);
    const nextRaw = rawText.slice(next.start, next.end);
    if (countRenderableTokens(body + sep + nextRaw) !== 1 + countRenderableTokens(nextRaw)) return 'merge';
  }
  const prev = blocks[idx - 1];
  if (prev) {
    const sep = rawText.slice(prev.end, block.start);
    const prevRaw = rawText.slice(prev.start, prev.end);
    if (countRenderableTokens(prevRaw + sep + body) !== countRenderableTokens(prevRaw) + 1) return 'merge';
  }
  if (/^\s{0,3}(```|~~~)mermaid/m.test(raw)) return 'mermaid';
  return null;
}

export function trimStack(stack) {
  while (stack.length > 20) stack.shift();
  let total = stack.reduce((n, t) => n + t.text.length, 0);
  while (stack.length > 1 && total > 8 * 1024 * 1024) {
    total -= stack.shift().text.length;
  }
}

/** 历史菜单条目标签：操作类型 + 块类型/行号 + 旧→新摘要 */
export function editLabel(block, newText, oldText) {
  const type = BLOCK_TYPE_NAMES[block?.type] || '块';
  const line = block?.lineStart ?? '?';
  const clean = (t) => String(t || '').trim().replace(/\s+/g, ' ');
  const snip = (t) => t.slice(0, 8);
  const nw = clean(newText);
  const od = clean(oldText);
  if (!nw) return `🗑 删除${type} · 行${line}${od ? ' · ' + snip(od) : ''}`;
  const op = countRenderableTokens(newText) > 1 ? '✂️ 拆分' : '✏️ 修改';
  const change = od && od !== nw ? ` · ${snip(od)}→${snip(nw)}` : ' · ' + snip(nw);
  return `${op}${type} · 行${line}${change}`;
}

export function createEditSession({
  state, DOM, virtualSource, renderMarkdown, renderBlockOnly,
  updateStatsIncremental, updateDirtyIndicator, setStatus, performSearch,
  onAfterFinish = () => {},
}) {
  let inlineEditor = null;
  let blockPreviewTimer = null;
  let historyMenuOpen = false;

  /** 编辑框内容变化（防抖）。块对象会被替换，所以永远从 state.editBlock 取当前引用 */
  function scheduleBlockPreview(value) {
    state.editValue = value;
    if (blockPreviewTimer) clearTimeout(blockPreviewTimer);
    blockPreviewTimer = setTimeout(() => {
      blockPreviewTimer = null;
      applyBlockText(value);
    }, PREVIEW_DEBOUNCE_MS);
  }

  function applyBlockText(newText) {
    const block = state.editBlock;
    if (!block) return;
    const index = state.blocks.indexOf(block);
    if (index < 0) return;

    const oldBlock = state.blocks[index];
    const oldText = state.rawText.slice(oldBlock.start, oldBlock.end);

    const { text, blocks } = replaceBlock(state.rawText, state.blocks, index, newText);
    state.rawText = text;
    state.blocks = blocks;
    state.blocksForText = state.rawText;
    const block2 = state.blocks[index];
    state.editBlock = block2;

    updateStatsIncremental(oldText, state.rawText.slice(block2.start, block2.end));
    updateDirtyIndicator();

    const reason = freezeReason(state.rawText, state.blocks, block2, newText);
    if (reason) {
      if (!state.editFreeze) setStatus('预览已暂停，结束编辑后更新', 'info');
      state.editFreeze = { pendingText: newText, reason };
      state.editFreezeEver = true;
      return;
    }
    state.editFreeze = null;
    if (!renderBlockOnly(block2, newText)) {
      state.editFreeze = { pendingText: newText, reason: 'render-failed' };
      state.editFreezeEver = true;
      setStatus('预览已暂停，结束编辑后更新', 'info');
    }
  }

  function discardEditSession() {
    if (blockPreviewTimer) {
      clearTimeout(blockPreviewTimer);
      blockPreviewTimer = null;
    }
    inlineEditor?.destroy?.();
    state.editBlock = null;
    state.editFreeze = null;
    inlineEditor = null;
    state.editDomLineStart = 0;
    state.editDomLineEnd = 0;
    if (DOM.editBadge) DOM.editBadge.classList.remove('show');
    virtualSource.clearEditRange();
    updateUndoRedoUI();
  }

  function pushUndoSnapshot(text, label) {
    state.undoStack.push({ text, label: label || '编辑', ts: Date.now() });
    trimStack(state.undoStack);
    state.redoStack.length = 0; // 新提交使 redo 分支失效
  }

  function pushRedoSnapshot(text, label) {
    state.redoStack.push({ text, label: label || '编辑', ts: Date.now() });
    trimStack(state.redoStack);
  }

  /** 同步撤销/重做/历史按钮可用态；编辑中禁用，避免误丢未提交输入 */
  function updateUndoRedoUI() {
    const editing = Boolean(state.editBlock);
    if (DOM.undoBtn) DOM.undoBtn.disabled = editing || !state.undoStack.length;
    if (DOM.redoBtn) DOM.redoBtn.disabled = editing || !state.redoStack.length;
    if (DOM.historyBtn) DOM.historyBtn.disabled = editing || (!state.undoStack.length && !state.redoStack.length);
    if (historyMenuOpen) renderHistoryMenu();
  }

  /** 一次性撤销 n 步（单遍重渲染），途经状态压入 redo */
  function jumpUndo(n) {
    n = Math.min(n, state.undoStack.length);
    if (!n) { setStatus('没有可撤销的编辑', 'info'); return; }
    const srcTop = DOM.sourceBody.scrollTop;
    const rndTop = DOM.renderBody.scrollTop;
    const before = state.rawText;
    let cur = state.rawText;
    for (let i = 0; i < n; i++) {
      const top = state.undoStack[state.undoStack.length - 1];
      pushRedoSnapshot(cur, top.label);
      cur = state.undoStack.pop().text;
    }
    state.rawText = cur;
    state.sourceScrollTop = srcTop; state.renderScrollTop = rndTop;
    renderMarkdown(state.rawText, state.currentFileName, { restoreScroll: true });
    updateDirtyIndicator();
    updateUndoRedoUI();
    onAfterFinish({ changed: cur !== before, kind: 'undo' });
    setStatus(`已撤销 ${n} 步`, 'info');
  }

  /** 一次性重做 n 步（单遍重渲染），途经状态压入 undo（不清 redo） */
  function jumpRedo(n) {
    n = Math.min(n, state.redoStack.length);
    if (!n) { setStatus('没有可重做的编辑', 'info'); return; }
    const srcTop = DOM.sourceBody.scrollTop;
    const rndTop = DOM.renderBody.scrollTop;
    const before = state.rawText;
    let cur = state.rawText;
    for (let i = 0; i < n; i++) {
      const top = state.redoStack[state.redoStack.length - 1];
      state.undoStack.push({ text: cur, label: top.label, ts: Date.now() });
      trimStack(state.undoStack);
      cur = state.redoStack.pop().text;
    }
    state.rawText = cur;
    state.sourceScrollTop = srcTop; state.renderScrollTop = rndTop;
    renderMarkdown(state.rawText, state.currentFileName, { restoreScroll: true });
    updateDirtyIndicator();
    updateUndoRedoUI();
    onAfterFinish({ changed: cur !== before, kind: 'redo' });
    setStatus(`已重做 ${n} 步`, 'info');
  }

  function fmtHistoryTime(ts) {
    return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
  }

  /** 渲染历史下拉：可重做 / 可撤销 两段，条目点击跳转到对应步 */
  function renderHistoryMenu() {
    const m = DOM.historyMenu;
    if (!m) return;
    let html = '';
    const section = (title, stack, kind) => {
      if (!stack.length) return '';
      let s = `<div class="history-section">${title}</div>`;
      for (let i = stack.length - 1; i >= 0; i--) {
        const e = stack[i];
        const steps = stack.length - i;
        s += `<button type="button" class="history-item" data-kind="${kind}" data-steps="${steps}">` +
          `<span class="history-label">${escapeHtml(e.label)}</span>` +
          `<span class="history-time">${fmtHistoryTime(e.ts)}</span></button>`;
      }
      return s;
    };
    html += section('可重做', state.redoStack, 'redo');
    html += section('可撤销', state.undoStack, 'undo');
    m.innerHTML = html || '<div class="history-empty">暂无编辑历史</div>';
  }

  function openHistoryMenu() {
    const m = DOM.historyMenu;
    if (!m || !DOM.historyBtn) return;
    renderHistoryMenu();
    const btnRect = DOM.historyBtn.getBoundingClientRect();
    const anchor = DOM.historyBtn.closest('.panel-header') || DOM.historyBtn;
    const r = anchor.getBoundingClientRect();
    m.style.left = `${Math.max(8, Math.min(btnRect.left, window.innerWidth - 280))}px`;
    m.style.top = `${r.bottom + 4}px`;
    m.hidden = false;
    historyMenuOpen = true;
  }

  function closeHistoryMenu() {
    if (DOM.historyMenu) DOM.historyMenu.hidden = true;
    historyMenuOpen = false;
  }

  function enterBlockEdit(block) {
    if (state.rendering) return false; // 整篇渲染（含 Mermaid 异步窗口）期间禁止进入编辑
    if (!block || !block.editable) return false;
    if (state.editBlock === block) {
      inlineEditor?.focus?.();
      return true;
    }
    if (state.isConvertedPreview) {
      setStatus('转换预览为只读，不能编辑', 'info');
      return false;
    }
    closeHistoryMenu(); // 历史跳转会在编辑中丢未提交输入，进入编辑即关闭
    // 先记下目标块内容与位置，再结束旧会话——旧会话若冻结过会整篇重渲染并清空块表，
    // 传入的 block 可能成"孤儿"，必须在 finish 之后重新解析。
    const targetRaw = state.rawText.slice(block.start, block.end);
    const targetStart = block.start;
    const prevEditEnd = state.editBlock ? state.editBlock.end : -1;
    const prevLen = state.rawText.length;
    if (state.editBlock) finishBlockEdit({ cancelled: false });
    // 旧会话冻结过时 finish 会触发整篇重渲染（含 Mermaid 异步窗口）：等渲染收尾后再进编辑
    if (state.rendering) return false;
    // 旧会话提交可能改变旧块长度：目标块位于旧块之后时，起点需按相同差值平移
    const expectedStart = (prevEditEnd !== -1 && targetStart >= prevEditEnd)
      ? targetStart + (state.rawText.length - prevLen)
      : targetStart;

    const fresh = ensureBlocks();
    let resolved = null;
    let bestDist = Infinity;
    for (const b of fresh) {
      if (!b.editable) continue;
      if (state.rawText.slice(b.start, b.end) === targetRaw) {
        const dist = Math.abs(b.start - expectedStart);
        if (dist < bestDist) { bestDist = dist; resolved = b; }
      }
    }
    if (!resolved) { setStatus('块位置已变化，请重新双击编辑', 'warning'); return false; }
    block = resolved;

    const raw = state.rawText.slice(block.start, block.end);
    state.editDomLineStart = block.lineStart;
    state.editDomLineEnd = block.lineEnd;
    const host = virtualSource.setEditRange({
      lineStart: block.lineStart,
      lineEnd: block.lineEnd,
      visualRows: Math.max(3, block.lineEnd - block.lineStart + 1),
      logicalLines: block.lineEnd - block.lineStart + 1,
    });

    state.editBlock = block;
    state.editOriginal = raw;
    state.editValue = raw;
    state.editSnapshot = state.rawText;
    state.editFreeze = null;
    state.editFreezeEver = false;
    if (DOM.editBadge) DOM.editBadge.classList.add('show');
    setStatus('编辑中 · Ctrl+Enter 提交 · Esc 取消 · Ctrl+S 保存', 'info');
    updateUndoRedoUI();

    const editor = openInlineEdit({
      host,
      startLine: block.lineStart,
      value: raw,
      onChange: (value) => scheduleBlockPreview(value),
      onResize: (visualRows, logicalLines) => virtualSource.updateEditRange({ visualRows, logicalLines }),
      onDone: (result) => {
        if (inlineEditor === editor) finishBlockEdit(result);
      },
    });
    inlineEditor = editor;
    return true;
  }

  function finishBlockEdit({ cancelled = false, value } = {}) {
    const block = state.editBlock;
    if (!block) return;
    const index = state.blocks.indexOf(block);
    const finalValue = typeof value === 'string'
      ? value
      : (inlineEditor ? inlineEditor.getValue() : state.editOriginal);
    const snapshot = state.editSnapshot;
    // 记录退出前的阅读位置，退出后恢复，避免定位跳变
    const srcTop = DOM.sourceBody.scrollTop;
    const rndTop = DOM.renderBody.scrollTop;
    state.sourceScrollTop = srcTop;
    state.renderScrollTop = rndTop;

    if (blockPreviewTimer) {
      clearTimeout(blockPreviewTimer);
      blockPreviewTimer = null;
    }

    // 取消：整篇回到进入编辑前的快照
    if (cancelled) {
      discardEditSession();
      state.rawText = snapshot;
      renderMarkdown(state.rawText, state.currentFileName, { restoreScroll: true });
      updateDirtyIndicator();
      return;
    }

    // 清空块：直接删除（可 Ctrl+Z 撤销），连同后面的分隔空行一起删掉
    if (!String(finalValue).trim()) {
      if (index < 0) {
        // 块已成孤儿：绝不回退到"删到文件尾"，恢复快照并提示
        discardEditSession();
        state.rawText = snapshot;
        renderMarkdown(state.rawText, state.currentFileName, { restoreScroll: true });
        updateDirtyIndicator();
        setStatus('块位置已变化，未执行删除', 'warning');
        return;
      }
      pushUndoSnapshot(snapshot, editLabel(block, '', state.editOriginal));
      discardEditSession();
      // 只删目标块及其紧随空白行：绝不吞掉块间的 def / html token（链接引用、脚注、原始 HTML）
      state.rawText = deleteBlock(state.rawText, state.blocks, index);
      renderMarkdown(state.rawText, state.currentFileName, { restoreScroll: true });
      updateDirtyIndicator();
      onAfterFinish({ changed: snapshot !== state.rawText, kind: 'delete' });
      return;
    }

    // 结束动作可能落在防抖窗口内：先把最终值应用掉，避免丢最后一次输入
    if (index >= 0) {
      const current = state.rawText.slice(state.blocks[index].start, state.blocks[index].end);
      if (finalValue !== current) {
        state.editBlock = state.blocks[index];
        applyBlockText(finalValue);
      }
    }

    // wasFrozen 必须在终值应用之后判定：终值本身可能触发冻结（落单围栏/拆块等）
    const wasFrozen = state.editFreezeEver || Boolean(state.editFreeze);
    // 无实际改动的提交不入撤销栈，避免空操作浪费一步撤销
    if (snapshot !== state.rawText) pushUndoSnapshot(snapshot, editLabel(block, finalValue, state.editOriginal));
    discardEditSession();
    virtualSource.setLines(state.rawText);
    DOM.sourceBody.scrollTop = srcTop; // 保持退出前的阅读位置
    virtualSource.refresh();
    if (DOM.searchInput.value.trim()) performSearch(DOM.searchInput.value); // setLines 会清高亮，恢复搜索

    if (wasFrozen) {
      renderMarkdown(state.rawText, state.currentFileName, { restoreScroll: true });
    }
    updateDirtyIndicator();
    onAfterFinish({ changed: snapshot !== state.rawText, kind: 'finish' });
  }

  /** 按需构建块索引，并在对齐成立时绑定预览元素 */
  function ensureBlocks() {
    // 编辑中块表由 applyBlockText 增量维护，禁止中途重建导致 editBlock 变孤儿
    if (state.editBlock) return state.blocks;
    if (!state.blocksStale && state.blocks.length > 0 && state.blocksForText === state.rawText) return state.blocks;
    state.blocks = buildBlocks(state.rawText);
    state.blocksStale = false;
    state.blocksForText = state.rawText;
    if (state.blocks.length > 0 && state.blocks.length === state.lineMappings.length) {
      let aligned = true;
      for (let i = 0; i < state.blocks.length; i += 1) {
        if (state.lineMappings[i].sourceLine !== state.blocks[i].lineStart) {
          aligned = false;
          break;
        }
      }
      if (aligned) {
        state.blocks.forEach((b, i) => { b.element = state.lineMappings[i].el; });
      }
    }
    return state.blocks;
  }

  function undoBlockEdit() { jumpUndo(1); }
  function redoBlockEdit() { jumpRedo(1); }

  return {
    scheduleBlockPreview,
    applyBlockText,
    discardEditSession,
    pushUndoSnapshot,
    pushRedoSnapshot,
    updateUndoRedoUI,
    jumpUndo,
    jumpRedo,
    renderHistoryMenu,
    openHistoryMenu,
    closeHistoryMenu,
    enterBlockEdit,
    finishBlockEdit,
    ensureBlocks,
    undoBlockEdit,
    redoBlockEdit,
    getInlineEditor: () => inlineEditor,
    isHistoryMenuOpen: () => historyMenuOpen,
  };
}
