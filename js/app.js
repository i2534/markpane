import { CONFIG } from './config.js';
import { debounce, escapeHtml, isTypingTarget } from './utils.js';
import { libReady, ensureMermaid } from './deps.js';
import {
  getTopLevelBlockElements,
  tokenMatchesDom,
  extractLexerBlocks,
  findMappingForSourceLine,
  estimateSourceLineFromClick,
} from './mapping.js';
import { createVirtualSource } from './virtual-source.js';
import { createSyncScrollController } from './sync-scroll.js';
import { isFsSupported, openFileFromPicker, createFileWatcher, saveFileHandle } from './file-system.js';
import { convertToMarkdown, warmUpAnyDoc, isAnyDocEngineReady, formatForFileName, describeAnyDocError } from './anydoc-loader.js';
import { registerServiceWorker, initFileHandling } from './pwa.js';
import { buildBlocks, blockAtLine, replaceBlock, deleteBlock, countRenderableTokens } from './blocks.js';
import { openInlineEdit } from './inline-edit.js';
import { detectBom, detectEol, detectLineBreaks, encodeForWrite, saveToHandle } from './save.js';

const state = {
  rawText: '',
  renderedHtml: '',
  lineMappings: [],
  isDark: false,
  syncScroll: false,
  isScrolling: false,
  syncLock: false,
  syncLockGen: 0,
  layout: 'split',
  searchMatchIdx: -1,
  searchMatchLines: [],
  currentFileName: '',
  fileWatcher: null,
  sourceScrollTop: 0,
  renderScrollTop: 0,
  isConvertedPreview: false, // 当前是 AnyDoc 转换出的只读预览
  progressActive: false,     // 状态栏进行中（转换/读取）标记
  blocks: [],                // 源码块索引（按需构建）
  blocksStale: true,         // 需要重建块索引
  blocksForText: '',         // 块索引对应的 rawText 指纹（防异步窗口用旧索引）
  statsLines: 0,
  statsChars: 0,
  editBlock: null,           // 正在编辑的块
  editOriginal: '',          // 进入编辑时的块原文（Esc 还原用）
  editFreeze: null,          // { pendingText } 预览冻结中
  editFreezeEver: false,     // 本次编辑是否发生过冻结（结束时需整篇重建）
  editSnapshot: '',          // 进入编辑时的整篇原文（取消/undo 用）
  editValue: '',             // 编辑框当前值
  undoStack: [],             // 块级撤销栈（整篇快照）
  redoStack: [],             // 块级重做栈（整篇快照）
  currentFileHandle: null,
  savedText: '',
  fileEol: '\n',
  fileBom: false,
  fileParts: null,          // 原始逐行内容（混合换行保留用）
  fileBreaks: null,         // 原始逐行换行符
  lastStamp: '',
  saving: false,             // 正在写盘（watcher 据此推迟自写判定）
  rendering: false,          // 整篇渲染中（含 Mermaid 异步窗口），禁止进入编辑
  editDomLineStart: 0,       // 当前预览 DOM 中正在编辑块的起始行基准
  editDomLineEnd: 0,         // 当前预览 DOM 中正在编辑块的结束行基准
  diskDiverged: false,       // 磁盘已被外部修改且用户选择保留本地改动（视同 dirty）
};

const RELOAD_DEBOUNCE_MS = 500;

const DOM = {
  fileInput: document.getElementById('file-input'),
  content: document.getElementById('content'),
  emptyState: document.getElementById('emptyState'),
  sourceCode: document.getElementById('sourceCode'),
  sourceEmpty: document.getElementById('sourceEmpty'),
  editBadge: document.getElementById('editBadge'),
  undoBtn: document.getElementById('undoBtn'),
  redoBtn: document.getElementById('redoBtn'),
  historyBtn: document.getElementById('historyBtn'),
  historyMenu: document.getElementById('historyMenu'),
  fileName: document.getElementById('fileName'),
  tocItems: document.getElementById('tocItems'),
  toc: document.getElementById('toc'),
  statusInfo: document.getElementById('statusInfo'),
  statusSpinner: document.getElementById('statusSpinner'),
  statsInfo: document.getElementById('statsInfo'),
  renderBody: document.getElementById('renderBody'),
  sourceBody: document.getElementById('sourceBody'),
  copyBtn: document.getElementById('copyBtn'),
  copyHtmlBtn: document.getElementById('copyHtmlBtn'),
  themeToggle: document.getElementById('themeToggle'),
  syncScrollBtn: document.getElementById('syncScrollBtn'),
  aboutBtn: document.getElementById('aboutBtn'),
  aboutPanel: document.getElementById('aboutPanel'),
  aboutClose: document.getElementById('aboutClose'),
  lightHljs: document.getElementById('lightHljs'),
  darkHljs: document.getElementById('darkHljs'),
  lightbox: document.getElementById('lightbox'),
  lightboxImg: document.getElementById('lightboxImg'),
  lightboxClose: document.getElementById('lightboxClose'),
  searchInput: document.getElementById('searchInput'),
  searchCount: document.getElementById('searchCount'),
  loadingOverlay: document.getElementById('loadingOverlay'),
  resizeHandle: document.getElementById('resizeHandle'),
  panels: document.getElementById('panels'),
  renderPanel: document.getElementById('renderPanel'),
  sourcePanel: document.getElementById('sourcePanel'),
  layoutBtn: document.getElementById('layoutBtn'),
  appHeader: document.getElementById('appHeader'),
  fabToggle: document.getElementById('fabToggle'),
  dropOverlay: document.getElementById('dropOverlay'),
  tocWrap: document.getElementById('tocWrap'),
  tocHideBtn: document.getElementById('tocHideBtn'),
  tocEdge: document.getElementById('tocEdge'),
  tocResizeHandle: document.getElementById('tocResizeHandle'),
};

const narrowMediaQuery = window.matchMedia(`(max-width: ${CONFIG.NARROW_MAX_WIDTH}px)`);
const isNarrowViewport = () => narrowMediaQuery.matches;

const virtualSource = createVirtualSource({
  sourceBody: DOM.sourceBody,
  sourceCode: DOM.sourceCode,
  sourceEmpty: DOM.sourceEmpty,
});

const syncCtl = createSyncScrollController({
  getState: () => state,
  setState: (patch) => Object.assign(state, patch),
  renderBody: DOM.renderBody,
  sourceBody: DOM.sourceBody,
});

let lightboxLastFocus = null;

const STATUS_PERSIST_MS = 3000;
let statusPersistUntil = 0;
let statusPersistTimer = null;

function updateStatusBar(msg, type) {
  const icons = { info: '✅', warning: '⚠️', error: '❌', success: '✅' };
  const fileBit = state.currentFileName ? ` · ${state.currentFileName}` : '';
  DOM.statusInfo.textContent = `${icons[type] || '✅'} ${msg}${fileBit}`;
  DOM.statusInfo.style.color = type === 'error' ? 'var(--error-text)'
    : type === 'warning' ? 'var(--warning-text)' : '';
}

/**
 * 状态栏更新 + console 日志。
 * 全部状态栏更新都会同步输出到 console（带时间戳/类型/文件名），便于调试。
 * @param {string} msg
 * @param {'info'|'success'|'warning'|'error'} [type]
 * @param {object} [opts]
 * @param {boolean} [opts.persist] 提示在状态栏停留 STATUS_PERSIST_MS，期间忽略后续 info/success 更新
 */
function setStatus(msg, type = 'info', opts = {}) {
  // 进行中（转换/读取）时，忽略非 progress 的状态更新，避免覆盖进度提示
  if (state.progressActive && !opts.progress) {
    return;
  }

  // console 日志：全部状态栏更新都输出，方便调试
  const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const fileBitLog = state.currentFileName ? ` · ${state.currentFileName}` : '';
  const method = type === 'error' ? 'error' : type === 'warning' ? 'warn' : 'log';
  console[method](`[${ts}] [${type}] ${msg}${fileBitLog}`);

  const now = Date.now();

  if (opts.persist) {
    // 持久提示：立即显示并设定恢复窗口
    statusPersistUntil = now + STATUS_PERSIST_MS;
    if (statusPersistTimer) clearTimeout(statusPersistTimer);
    updateStatusBar(msg, type);
    statusPersistTimer = setTimeout(() => {
      statusPersistTimer = null;
      statusPersistUntil = 0;
      updateStatusBar('渲染完成', 'success');
    }, STATUS_PERSIST_MS);
    return;
  }

  // 持久窗口内：错误/警告仍显示，info/success 不覆盖（避免「已自动重载」被瞬间刷掉）
  if (now < statusPersistUntil && (type === 'info' || type === 'success')) {
    return;
  }
  updateStatusBar(msg, type);
}

/**
 * 状态栏「进行中」模式（转换/读取等长耗时操作）。
 * @param {boolean} active 是否进行中
 * @param {string} [msg] 提示文本（active 时必填）
 */
function setProgress(active, msg = '') {
  state.progressActive = active;
  if (DOM.statusSpinner) DOM.statusSpinner.classList.toggle('show', active);
  if (active) {
    // 清除 persist 定时器，避免它恢复「渲染完成」盖掉进度提示
    if (statusPersistTimer) clearTimeout(statusPersistTimer);
    statusPersistTimer = null;
    statusPersistUntil = 0;
    updateStatusBar(msg, 'info');
    // 与 setStatus 一致：进度提示也输出到 console，便于调试/测试
    const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    console.info(`[${ts}] [progress] ${msg}`);
  }
}

function showLoading(show) {
  DOM.loadingOverlay.classList.toggle('show', show);
}

function applyTheme(isDark) {
  state.isDark = isDark;
  document.documentElement.setAttribute('data-theme', isDark ? 'dark' : '');
  DOM.themeToggle.textContent = isDark ? '☀️' : '🌙';
  DOM.themeToggle.title = isDark ? '切换浅色模式' : '切换暗黑模式';
  DOM.themeToggle.setAttribute('aria-label', DOM.themeToggle.title);
  DOM.lightHljs.disabled = isDark;
  DOM.darkHljs.disabled = !isDark;
}

async function toggleTheme() {
  applyTheme(!state.isDark);
  localStorage.setItem('md-renderer-theme', state.isDark ? 'dark' : 'light');
  // 主题切换后重放图片反色状态（按主题+地址记忆）
  DOM.content.querySelectorAll('img').forEach((img) => {
    if (img._invertBtn) {
      applySavedInvert(img);
    }
  });
  if (state.rawText && libReady.mermaid) {
    await renderMermaidBlocks(true);
  }
}

function updateSyncScrollAvailability() {
  const dual = state.layout === 'split';
  DOM.syncScrollBtn.style.display = dual ? '' : 'none';
  DOM.syncScrollBtn.setAttribute('aria-hidden', dual ? 'false' : 'true');
  const toolbar = DOM.syncScrollBtn.closest('.toolbar');
  if (toolbar) toolbar.style.display = dual ? '' : 'none';
  if (!dual) {
    syncCtl.tearDown();
    return;
  }
  if (state.syncScroll) syncCtl.setup();
}

function setLayout(layout, opts = {}) {
  const persist = opts.persist !== false;
  state.layout = layout;
  const layouts = {
    split: { render: false, source: false, handle: false, btn: '📐 双栏' },
    render: { render: false, source: true, handle: true, btn: '📐 仅渲染' },
    source: { render: true, source: false, handle: true, btn: '📐 仅源码' },
  };
  const config = layouts[layout];
  DOM.renderPanel.classList.toggle('hidden', config.render);
  DOM.sourcePanel.classList.toggle('hidden', config.source);
  DOM.resizeHandle.style.display = config.handle ? 'none' : '';
  DOM.layoutBtn.textContent = config.btn;
  DOM.layoutBtn.setAttribute('aria-label', `切换布局，当前：${config.btn.replace(/^📐\s*/, '')}`);
  if (persist) localStorage.setItem(CONFIG.LAYOUT_STORAGE_KEY, layout);
  updateSyncScrollAvailability();
}

function isFabCollapsed() {
  return localStorage.getItem(CONFIG.FAB_COLLAPSED_KEY) !== '0';
}

function syncFabCollapsedUI() {
  if (!DOM.appHeader || !DOM.fabToggle) return;
  if (!isNarrowViewport()) {
    DOM.appHeader.classList.remove('header--fab-collapsed');
    return;
  }
  const collapsed = isFabCollapsed();
  DOM.appHeader.classList.toggle('header--fab-collapsed', collapsed);
  DOM.fabToggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  DOM.fabToggle.textContent = collapsed ? '☰' : '✕';
  DOM.fabToggle.title = collapsed ? '展开工具栏' : '收起工具栏';
  DOM.fabToggle.setAttribute('aria-label', DOM.fabToggle.title);
}

function applyResponsiveLayout() {
  const saved = localStorage.getItem(CONFIG.LAYOUT_STORAGE_KEY);
  if (isNarrowViewport()) {
    if (state.layout === 'split') setLayout('render', { persist: false });
    syncFabCollapsedUI();
    return;
  }
  const wideLayout = (saved && ['split', 'render', 'source'].includes(saved)) ? saved : 'split';
  if (state.layout !== wideLayout) setLayout(wideLayout, { persist: false });
  if (DOM.appHeader) DOM.appHeader.classList.remove('header--fab-collapsed');
}

/* ========== 目录：拖拽调宽 + 显示/隐藏 ========== */
function getSavedTocWidth() {
  const w = parseInt(localStorage.getItem(CONFIG.TOC_WIDTH_KEY), 10);
  if (Number.isNaN(w)) return CONFIG.TOC_DEFAULT_WIDTH;
  return Math.max(CONFIG.TOC_MIN_WIDTH, Math.min(CONFIG.TOC_MAX_WIDTH, w));
}

function setTocWidth(width) {
  const w = Math.max(CONFIG.TOC_MIN_WIDTH, Math.min(CONFIG.TOC_MAX_WIDTH, width));
  DOM.toc.style.width = `${w}px`;
  localStorage.setItem(CONFIG.TOC_WIDTH_KEY, String(w));
}

function setTocVisible(visible, opts = {}) {
  const persist = opts.persist !== false;
  DOM.tocWrap.classList.toggle('hidden', !visible);
  if (persist) localStorage.setItem(CONFIG.TOC_VISIBLE_KEY, visible ? '1' : '0');
}

function isTocVisible() {
  return !DOM.tocWrap.classList.contains('hidden');
}

function initTocControls() {
  // 恢复宽度
  DOM.toc.style.width = `${getSavedTocWidth()}px`;

  // 恢复可见性（窄屏始终隐藏，由 CSS 控制）
  if (!isNarrowViewport()) {
    const savedVisible = localStorage.getItem(CONFIG.TOC_VISIBLE_KEY);
    setTocVisible(savedVisible === null ? true : savedVisible !== '0', { persist: false });
  }

  // 隐藏按钮
  DOM.tocHideBtn.addEventListener('click', () => {
    setTocVisible(false);
    setStatus('目录已隐藏（点击左侧 ▸ 展开）', 'info');
  });

  // 展开边条
  DOM.tocEdge.addEventListener('click', () => {
    setTocVisible(true);
    setStatus('目录已显示', 'info');
  });

  // 拖拽调整宽度
  let isDragging = false;
  DOM.tocResizeHandle.addEventListener('mousedown', (e) => {
    if (isNarrowViewport()) return;
    isDragging = true;
    DOM.tocResizeHandle.classList.add('active');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    e.preventDefault();
  });
  document.addEventListener('mousemove', (e) => {
    if (!isDragging) return;
    const mainRect = document.querySelector('.main-container').getBoundingClientRect();
    const startX = mainRect.left;
    const w = e.clientX - startX;
    DOM.toc.style.width = `${Math.max(CONFIG.TOC_MIN_WIDTH, Math.min(CONFIG.TOC_MAX_WIDTH, w))}px`;
  });
  document.addEventListener('mouseup', () => {
    if (!isDragging) return;
    isDragging = false;
    DOM.tocResizeHandle.classList.remove('active');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    const w = parseInt(DOM.toc.style.width, 10);
    if (!Number.isNaN(w)) {
      setTocWidth(w);
      setStatus(`目录宽度已调整为 ${w}px`, 'info');
    }
  });
}

function loadFile(file, opts = {}) {
  if (!file) return;
  if (file.size > CONFIG.MAX_FILE_SIZE) {
    const limitMB = Math.round(CONFIG.MAX_FILE_SIZE / 1024 / 1024);
    setStatus(`文件过大 (${(file.size / 1024 / 1024).toFixed(1)}MB)，限制 ${limitMB}MB`, 'error');
    return;
  }
  const validExts = ['.md', '.markdown', '.mdown', '.txt'];
  const ext = '.' + file.name.split('.').pop().toLowerCase();
  const isMarkdown = validExts.includes(ext);
  const isAnydoc = !isMarkdown && CONFIG.ANYDOC_EXTENSIONS.includes(ext);
  // 校验必须在拆旧 watcher / 改当前文档状态之前：无效文件不能破坏已打开文档
  if (!isMarkdown && !isAnydoc) {
    setStatus(`不支持的文件类型: ${ext}`, 'warning');
    return;
  }
  // 校验通过后才收尾旧编辑会话、拆旧 watcher（同时取消挂起的重载 debounce），开启新加载世代
  if (state.editBlock) discardEditSession();
  teardownFileWatcher();
  const gen = ++loadGeneration;
  if (isAnydoc) {
    loadNonMarkdownFile(file, opts.handle, { ...opts, gen });
    return;
  }
  setProgress(false);
  setStatus('正在读取文件...', 'info');
  // 只写文件名：PWA 窗口标题由 Chromium 自动补成「Markdown 渲染器 - <页面标题>」，
  // 页面里再拼一次应用名就会重复（见 WebAppBrowserController::GetTitle）。
  document.title = file.name;
  (async () => {
    try {
      // 用 arrayBuffer 读，才能在归一化之前采集 BOM 与换行符
      const buffer = await file.arrayBuffer();
      if (gen !== loadGeneration) return;
      state.fileBom = detectBom(new Uint8Array(buffer));
      const decoded = new TextDecoder('utf-8').decode(buffer);
      state.fileEol = detectEol(decoded);
      const lb = detectLineBreaks(decoded);
      state.fileParts = lb.parts; state.fileBreaks = lb.breaks;
      state.isConvertedPreview = false;
      state.diskDiverged = false;
      await renderMarkdown(decoded, file.name);
      if (gen !== loadGeneration) return;
      state.savedText = state.rawText;
      state.currentFileHandle = opts.handle || null;
      state.undoStack = []; state.redoStack = []; updateUndoRedoUI();
      state.lastStamp = `${file.lastModified}:${file.size}`;
      updateDirtyIndicator();
      if (opts.handle) {
        setupFileWatcher({ file, handle: opts.handle });
      }
    } catch (err) {
      if (gen !== loadGeneration) return;
      console.error('读取文件失败:', err);
      setStatus('文件读取失败', 'error');
    }
  })();
}

/**
 * 用 AnyDoc 把 docx/pdf/pptx 等转换为 Markdown 预览（只读）。
 * wasm 侧无页级进度回调，转换期由主线程计时心跳刷新状态栏（秒数跳动），
 * 阶段由 worker 的 phase 事件驱动（engine → convert）。
 * @param {File} file
 * @param {FileSystemFileHandle} [handle]
 * @param {object} [opts]
 * @param {boolean} [opts.restoreScroll] 重载时恢复阅读位置
 */
async function loadNonMarkdownFile(file, handle, opts = {}) {
  const gen = opts.gen ?? ++loadGeneration;
  setProgress(true, '正在读取文件...');
  let phaseTimer = null;
  try {
    const startTs = Date.now();
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (gen !== loadGeneration) return;

    // 转换阶段：心跳计时，让状态栏进度持续刷新
    let phase = isAnyDocEngineReady() ? 'convert' : 'engine';
    phaseTimer = setInterval(() => {
      if (gen !== loadGeneration) return;
      const elapsed = Math.round((Date.now() - startTs) / 1000);
      setProgress(true, phase === 'engine'
        ? `正在加载文档引擎（首次） · ${elapsed}s`
        : `正在转换 ${file.name} · ${elapsed}s`);
    }, 500);
    // CSV 等无内容签名格式必须按扩展名显式传 format，其余交由 AnyDoc 自动检测
    const format = formatForFileName(file.name);
    const md = await convertToMarkdown(bytes, format, {
      onPhase: (p) => { if (p.phase === 'convert') phase = 'convert'; },
    });
    // 转换一结束立即停止心跳，避免后续渲染期间把“正在渲染转换结果...”刷回“正在转换...”
    clearInterval(phaseTimer);
    phaseTimer = null;
    if (gen !== loadGeneration) return;

    if (!md || !md.trim()) {
      setProgress(false);
      setStatus('文档未能提取到文本（可能是不含文字层的扫描件）', 'warning', { persist: true });
      return;
    }
    // 转换成功且内容非空后才切换文档状态：失败/为空时保持原文档与标题完好无损
    state.isConvertedPreview = true;
    state.currentFileHandle = handle || null;
    state.diskDiverged = false;
    document.title = file.name;
    setProgress(true, '正在渲染转换结果...');
    await renderMarkdown(md, file.name, { restoreScroll: opts.restoreScroll });
    if (gen !== loadGeneration) return;
    // 转换预览建立保存基线：rawText 即"已保存"，避免外部改动误弹"保留我的改动"
    state.savedText = state.rawText;
    state.lastStamp = `${file.lastModified}:${file.size}`;
    state.undoStack = []; state.redoStack = []; updateUndoRedoUI();
    updateDirtyIndicator();
    setProgress(false);
    setStatus(`已转换为 Markdown 预览（${file.name}）`, 'success', { persist: true });
    if (handle) {
      setupFileWatcher({ file, handle });
    }
  } catch (e) {
    if (gen !== loadGeneration) return;
    setProgress(false);
    console.error('AnyDoc 转换失败:', e);
    setStatus(describeAnyDocError(e), 'error', { persist: true });
  } finally {
    if (phaseTimer) { clearInterval(phaseTimer); phaseTimer = null; }
    if (gen === loadGeneration) setProgress(false);
  }
}

function teardownFileWatcher() {
  reloadFileDebounced.cancel?.();
  reloadConvertedDebounced.cancel?.();
  if (state.fileWatcher) {
    try { state.fileWatcher.stop(); } catch (_) { /* ignore */ }
    state.fileWatcher = null;
  }
}

function setupFileWatcher({ file, handle }) {
  teardownFileWatcher();
  if (!handle) return;
  const watcher = createFileWatcher({
    handle,
    getFile: () => handle.getFile(),
    onChange: function handleChange(newFile) {
      // 正在写盘：自己的保存尚未收尾，推迟到保存完成后重新取新鲜文件再比对，
      // 避免复用写入中途捕获的过期快照（其指纹与保存后的 lastStamp 不符会误判外部改动）。
      if (state.saving) {
        setTimeout(() => { handle.getFile().then((f) => handleChange(f)).catch(() => {}); }, 400);
        return;
      }
      // 自己刚保存的那次写入会被监听器当成"外部改动"，用指纹忽略
      const stamp = `${newFile.lastModified}:${newFile.size}`;
      if (stamp === state.lastStamp) return;
      // 脏状态确认统一在 reloadFileDebounced 里做一次（避免双确认）
      // 与手动打开共享防抖：合并编辑器的连续保存
      // 转换预览（PDF/Office）走重新转换，普通文本走重新渲染
      if (state.isConvertedPreview) {
        reloadConvertedDebounced(newFile, handle);
      } else {
        reloadFileDebounced(newFile);
      }
    },
    onError: (err) => {
      console.warn('文件监听失败:', err);
      teardownFileWatcher();
    },
  });
  state.fileWatcher = watcher;
  if (watcher && watcher.supported) {
    setStatus(`已开启文件监听（${state.currentFileName}），变更将自动重载`, 'info');
  }
}

function restoreScrollPosition(behavior = 'auto') {
  if (state.sourceScrollTop > 0) {
    DOM.sourceBody.scrollTop = state.sourceScrollTop;
    virtualSource.refresh();
  }
  if (state.renderScrollTop > 0) {
    DOM.renderBody.scrollTop = state.renderScrollTop;
  }
}

/* ==================== 片段就地编辑 ==================== */

const PREVIEW_DEBOUNCE_MS = 200;
let inlineEditor = null;
let blockPreviewTimer = null;
let renderGeneration = 0;    // renderMarkdown 重入保护
let loadGeneration = 0;      // 文件加载/转换世代锁（防止过期异步任务回写新文档）
const trustedMermaidContainers = new WeakSet(); // 可信 Mermaid 容器（导出时仅回填这些）
let historyMenuOpen = false;

function countCharsOf(text) {
  return String(text).replace(/\s+/g, '').length;
}

/** 判断这次编辑是否需要暂停实时预览 */
function freezeReason(block, raw) {
  if (!block || !block.element) return 'fallback';
  if (countRenderableTokens(raw) !== 1) return 'split';
  // C3 已剥离块尾换行：按 replaceBlock 实际写入的 body 检查合并/拆分，避免误判
  const body = String(raw ?? '').replace(/(?:\n[ \t]*)+$/, '');
  const fences = (raw.match(/^\s{0,3}(```|~~~)/gm) || []).length;
  if (fences % 2 === 1) return 'fence';
  if (fences > 0 && block.type !== 'code') return 'fence';
  if (/^\s{0,3}<(div|details|section|table|figure|pre|script|style|iframe)\b/im.test(raw)) return 'html';
  // 快捷引用 [foo] / 脚注：单块解析拿不到全文定义；文档含定义时任何含 [ 的编辑都冻结
  const hasDefs = /^\s{0,3}\[[^\]\n]+\]:/m.test(state.rawText) || /\[\^/.test(state.rawText);
  if (/\]\[|\[\^/.test(raw) || (hasDefs && raw.includes('['))) return 'ref';
  // 与邻块合并/边界变化：新文本+分隔+邻块一起 lex，token 数不符即冻结
  const idx = state.blocks.indexOf(block);
  const next = state.blocks[idx + 1];
  if (next) {
    const sep = state.rawText.slice(block.end, next.start);
    const nextRaw = state.rawText.slice(next.start, next.end);
    if (countRenderableTokens(body + sep + nextRaw) !== 1 + countRenderableTokens(nextRaw)) return 'merge';
  }
  const prev = state.blocks[idx - 1];
  if (prev) {
    const sep = state.rawText.slice(prev.end, block.start);
    const prevRaw = state.rawText.slice(prev.start, prev.end);
    if (countRenderableTokens(prevRaw + sep + body) !== countRenderableTokens(prevRaw) + 1) return 'merge';
  }
  if (/^\s{0,3}(```|~~~)mermaid/m.test(raw)) return 'mermaid';
  return null;
}

function updateStatsIncremental(oldText, newText) {
  const lineDelta = String(newText).split('\n').length - String(oldText).split('\n').length;
  state.statsLines += lineDelta;
  state.statsChars += countCharsOf(newText) - countCharsOf(oldText);
  DOM.statsInfo.textContent = `${state.statsLines} 行 · ${state.statsChars} 字符`;
}

function downloadCopy() {
  const text = encodeForWrite(state.rawText, { eol: state.fileEol, bom: state.fileBom, parts: state.fileParts, breaks: state.fileBreaks });
  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = state.currentFileName || 'untitled.md';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  // 不更新 savedText：原文件并未写盘，保持 dirty 与关页保护，避免毒化保存基线
  updateDirtyIndicator();
  setStatus('已下载副本（当前文件没有写入权限）', 'warning');
}

async function saveCurrentFile() {
  if (!state.currentFileName) return;
  if (state.isConvertedPreview) {
    setStatus('转换预览为只读，不能保存', 'info');
    return;
  }
  // 先结束进行中的编辑会话：把 textarea 终值（含防抖窗口内的最后输入）应用进 rawText，
  // 否则 Ctrl+S 会保存/下载旧文本，丢掉最后几次 keystroke。
  if (state.editBlock) finishBlockEdit({ cancelled: false });
  const handle = state.currentFileHandle;
  if (!handle) {
    downloadCopy();
    return;
  }
  if (state.rawText === state.savedText && !state.diskDiverged) {
    setStatus('没有需要保存的改动', 'info');
    return;
  }
  // 写盘前定格要保存的文本：await 期间用户可能继续输入，savedText 只能对应实际写盘内容
  const textToSave = state.rawText;
  state.saving = true;
  try {
    const perm = await handle.queryPermission({ mode: 'readwrite' });
    if (perm !== 'granted') {
      const req = await handle.requestPermission({ mode: 'readwrite' });
      if (req !== 'granted') {
        setStatus('没有写入权限，已改为下载副本', 'warning');
        downloadCopy();
        return;
      }
    }
    const { size, lastModified, encoded } = await saveToHandle(handle, textToSave, {
      eol: state.fileEol,
      bom: state.fileBom,
      parts: state.fileParts,
      breaks: state.fileBreaks,
    });
    // 用真实写盘内容刷新逐行基线（含 BOM / 原始混合换行），保证二次保存继续保真
    const lb = detectLineBreaks(encoded);
    state.fileParts = lb.parts;
    state.fileBreaks = lb.breaks;
    state.diskDiverged = false;
    state.lastStamp = `${lastModified}:${size}`;
    state.savedText = textToSave;
    updateDirtyIndicator();
    setStatus(`已保存 · ${new Date().toLocaleTimeString('zh-CN')}`, 'success');
  } catch (err) {
    console.error('保存失败:', err);
    setStatus('保存失败: ' + (err?.message || '未知错误'), 'error');
  } finally {
    state.saving = false;
  }
}

/** 标题与文件名旁的未保存标记 */
function updateDirtyIndicator() {
  const dirty = Boolean(state.currentFileName) && (state.rawText !== state.savedText || state.diskDiverged);
  const base = state.currentFileName || '';
  document.title = dirty ? `● ${base}` : base;
  DOM.fileName.textContent = base + (state.isConvertedPreview ? '（转换预览）' : '') + (dirty ? ' ●' : '');
}

/** 给外链补 target/rel；root 可以是整篇内容容器或单块节点 */
function decorateExternalLinks(root = DOM.content) {
  if (!root) return;
  const links = root.matches?.('a[href]')
    ? [root, ...root.querySelectorAll('a[href]')]
    : [...root.querySelectorAll('a[href]')];
  links.forEach((a) => {
    const href = a.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href) || href.startsWith('//')) {
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
    }
  });
}

/** 只重渲染被编辑的那一个块 */
function renderBlockOnly(block, raw) {
  const el = block.element;
  if (!el) return false;

  let clean;
  try {
    const html = marked.parse(raw);
    clean = DOMPurify.sanitize(html, { ADD_ATTR: ['target'], ADD_TAGS: ['details', 'summary'] });
  } catch (e) {
    console.warn('单块渲染失败', e);
    return false;
  }

  const tpl = document.createElement('template');
  tpl.innerHTML = clean;
  const nodes = Array.from(tpl.content.children);
  if (nodes.length !== 1) return false;

  const next = nodes[0];
  const elIdx = Number(el.dataset.elIdx);
  el.replaceWith(next);

  next.classList.add('render-element');
  if (Number.isFinite(elIdx)) next.dataset.elIdx = String(elIdx);
  next.dataset.sourceLine = String(block.lineStart);
  next.dataset.sourceEndLine = String(block.lineEnd);
  block.element = next;

  // 行映射增量基准：以 DOM 当前承载的旧块行跨度为准（此前可能因冻结而未与编辑框同步）
  const lineDelta = (block.lineEnd - block.lineStart) - (state.editDomLineEnd - state.editDomLineStart);
  for (const m of state.lineMappings) {
    if (m.elIdx > elIdx) {
      m.sourceLine += lineDelta;
      m.sourceEndLine += lineDelta;
      if (m.el) {
        m.el.dataset.sourceLine = String(m.sourceLine);
        m.el.dataset.sourceEndLine = String(m.sourceEndLine);
      }
    } else if (m.elIdx === elIdx) {
      m.el = next;
      m.sourceLine = block.lineStart;
      m.sourceEndLine = block.lineEnd;
    }
  }
  state.editDomLineStart = block.lineStart;
  state.editDomLineEnd = block.lineEnd;

  if (libReady.hljs) {
    next.querySelectorAll('pre code').forEach((code) => {
      const lang = Array.from(code.classList).find((c) => c.startsWith('language-'))?.replace('language-', '');
      if (lang && hljs.getLanguage(lang)) {
        try { hljs.highlightElement(code); } catch (_) { /* ignore */ }
      }
    });
  }
  renderKaTeX(next);
  addCopyCodeButtons(next);
  setupImageLightbox(next);
  decorateExternalLinks(next);
  generateToc();
  return true;
}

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

  const reason = freezeReason(block2, newText);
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

function trimStack(stack) {
  while (stack.length > 20) stack.shift();
  let total = stack.reduce((n, t) => n + t.text.length, 0);
  while (stack.length > 1 && total > 8 * 1024 * 1024) {
    total -= stack.shift().text.length;
  }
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

const BLOCK_TYPE_NAMES = {
  heading: '标题', paragraph: '段落', list: '列表', code: '代码',
  table: '表格', blockquote: '引用', hr: '分隔线', html: 'HTML',
};

/** 历史菜单条目的人类可读标签 */
/** 历史菜单条目标签：操作类型 + 块类型/行号 + 旧→新摘要 */
function editLabel(block, newText, oldText) {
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
  setStatus(`已撤销 ${n} 步`, 'info');
}

/** 一次性重做 n 步（单遍重渲染），途经状态压入 undo（不清 redo） */
function jumpRedo(n) {
  n = Math.min(n, state.redoStack.length);
  if (!n) { setStatus('没有可重做的编辑', 'info'); return; }
  const srcTop = DOM.sourceBody.scrollTop;
  const rndTop = DOM.renderBody.scrollTop;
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

  // 清空块：确认后连同后面的分隔空行一起删掉
  if (!String(finalValue).trim()) {
    if (!window.confirm('删除这个块？')) {
      discardEditSession();
      state.rawText = snapshot;
      renderMarkdown(state.rawText, state.currentFileName, { restoreScroll: true });
      updateDirtyIndicator();
      return;
    }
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

const reloadFileDebounced = debounce(async (file) => {
  if (!file) return;
  // 重载前收尾进行中的编辑会话，避免防抖窗口内的输入被静默丢弃；并复查脏状态
  if (state.editBlock) finishBlockEdit({ cancelled: false });
  if (state.rawText !== state.savedText) {
    const keepMine = window.confirm('文件已被外部修改。\n确定：保留我的改动（保存时覆盖）\n取消：重新加载磁盘内容（丢弃我的改动）');
    if (keepMine) {
      // 记录本次外部修改指纹，避免轮询反复弹窗；本地改动与磁盘分叉，视同 dirty 以便保存覆盖
      state.lastStamp = `${file.lastModified}:${file.size}`;
      state.diskDiverged = true;
      updateDirtyIndicator();
      setStatus('文件已被外部修改，保存时会覆盖', 'warning');
      return;
    }
  }
  // 保留当前阅读位置，自动重载不打断阅读
  state.sourceScrollTop = DOM.sourceBody.scrollTop;
  state.renderScrollTop = DOM.renderBody.scrollTop;
  setStatus('文件已变更，正在自动重载...', 'info', { persist: true });
  // 递增世代：连续重载与新开文件并发时，过期重载不得覆盖新内容
  const gen = ++loadGeneration;
  try {
    // 与 loadFile 一致：用 arrayBuffer 采集 BOM/EOL，并重置保存基线
    const buffer = await file.arrayBuffer();
    if (gen !== loadGeneration) return;
    state.fileBom = detectBom(new Uint8Array(buffer));
    const decoded = new TextDecoder('utf-8').decode(buffer);
    state.fileEol = detectEol(decoded);
    const lb = detectLineBreaks(decoded);
    state.fileParts = lb.parts; state.fileBreaks = lb.breaks;
    state.diskDiverged = false;
    await renderMarkdown(decoded, file.name, { restoreScroll: true });
    if (gen !== loadGeneration) return;
    state.savedText = state.rawText;
    state.lastStamp = `${file.lastModified}:${file.size}`;
    state.undoStack = []; state.redoStack = []; updateUndoRedoUI();
    updateDirtyIndicator();
  } catch (err) {
    if (gen !== loadGeneration) return;
    console.error('自动重载失败:', err);
    setStatus('自动重载失败: 文件读取失败', 'error');
  }
}, RELOAD_DEBOUNCE_MS);

const reloadConvertedDebounced = debounce(async (file, handle) => {
  if (!file) return;
  // 保留当前阅读位置，重新转换不打断阅读
  state.sourceScrollTop = DOM.sourceBody.scrollTop;
  state.renderScrollTop = DOM.renderBody.scrollTop;
  await loadNonMarkdownFile(file, handle, { restoreScroll: true });
}, RELOAD_DEBOUNCE_MS);

function renderKaTeX(root = DOM.content) {
  if (!libReady.katex) return;
  try {
    renderMathInElement(root, {
      delimiters: [
        { left: '$$', right: '$$', display: true },
        { left: '$', right: '$', display: false },
        { left: '\\(', right: '\\)', display: false },
        { left: '\\[', right: '\\]', display: true },
      ],
      throwOnError: false,
    });
  } catch (e) {
    console.warn('KaTeX 渲染失败:', e);
  }
}

async function renderMermaidBlocks(force = false) {
  const ok = await ensureMermaid();
  if (!ok || !mermaid?.render) return;

  if (force) {
    DOM.content.querySelectorAll('pre.mermaid-rendered').forEach((pre) => {
      const src = pre.dataset.mermaidSource;
      if (src == null) return;
      pre.classList.remove('mermaid-rendered');
      pre.classList.remove('mermaid-error-block');
      pre.innerHTML = '';
      const code = document.createElement('code');
      code.className = 'language-mermaid';
      code.textContent = src;
      pre.appendChild(code);
    });
  }

  const blocks = DOM.content.querySelectorAll('pre code.language-mermaid');
  if (!blocks.length) return;

  mermaid.initialize({
    startOnLoad: false,
    theme: state.isDark ? 'dark' : 'default',
    securityLevel: 'strict',
    // 关闭 mermaid 自带的错误图（否则失败时会往 body 里塞一个“Syntax error in text”覆盖界面）
    suppressErrorRendering: true,
  });

  let idCounter = 0;
  let blockIndex = 0;
  for (const codeBlock of blocks) {
    const pre = codeBlock.parentElement;
    if (!pre || pre.classList.contains('mermaid-rendered')) continue;
    const text = codeBlock.textContent.trim();
    blockIndex++;
    pre.dataset.mermaidSource = text;
    const graphId = `mermaid-${Date.now()}-${++idCounter}`;
    try {
      const { svg } = await mermaid.render(graphId, text);
      pre.classList.add('mermaid-rendered');
      pre.innerHTML = '';
      const container = document.createElement('div');
      container.className = 'mermaid-container';
      container.innerHTML = sanitizeMermaidSvg(svg);
      trustedMermaidContainers.add(container); // 仅此类容器在导出时按原样回填
      pre.appendChild(container);
    } catch (e) {
      console.warn('Mermaid 渲染失败:', e);
      pre.classList.add('mermaid-rendered');
      // 兜底：旧版本/未生效的 suppressErrorRendering 会留下 #d<graphId> 错误图，直接移除
      document.getElementById('d' + graphId)?.remove();
      document.getElementById(graphId)?.remove();
      renderMermaidError(pre, text, e, findMermaidFenceLine(blockIndex));
    }
  }
}

/**
 * 在原文里找第 n（1-based）个 mermaid 围栏所在行号，用于把图块行号换算成文档行号。
 * @param {number} index
 * @returns {number} 行号；找不到返回 0
 */
function findMermaidFenceLine(index) {
  if (!index) return 0;
  const lines = state.rawText.split('\n');
  let seen = 0;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)\s*mermaid\b/i.test(lines[i])) {
      seen++;
      if (seen === index) return i + 1;
    }
  }
  return 0;
}

/**
 * 渲染 Mermaid 语法错误：不猜、不改写用户内容，只把定位信息摊开——
 * 原始报错 + 出错行（图块行号 / 文档行号）+ 常见原因与建议写法 + 完整图块源码。
 * @param {HTMLElement} pre 承载图块的 <pre>
 * @param {string} source 图块原文
 * @param {unknown} error mermaid 抛出的错误
 */
function renderMermaidError(pre, source, error, fenceLine = 0) {
  const message = String(typeof error === 'string' ? error : (error && error.message) || error || '未知错误');
  const firstLine = message.split('\n')[0];
  const parsed = message.match(/Parse error on line (\d+)/i);
  const blockLine = parsed ? parseInt(parsed[1], 10) : 0;
  const lines = source.split('\n');
  const badLine = blockLine >= 1 && blockLine <= lines.length ? lines[blockLine - 1] : '';
  const docLine = fenceLine && blockLine ? fenceLine + blockLine : 0;

  // 高频原因：[] {} 标签里的 | ( ) 在 Mermaid 里是语法记号，需给标签内容加双引号
  const hasSpecialInLabel = /\[[^\[\]]*[|()][^\[\]]*\]/.test(badLine);
  const suggest = hasSpecialInLabel
    ? badLine.replace(/\[([^\[\]]*)\]/g, (m, inner) => (/[|()]/.test(inner) ? '["' + inner.replace(/"/g, '') + '"]' : m))
    : '';
  const hint = hasSpecialInLabel
    ? '标签 [ ] 里的 | ( ) 是 Mermaid 的语法记号，需要把标签内容用双引号包起来（例如 D["docx|xlsx"]）。'
    : '常见原因：标签里的 | ( ) 等特殊字符未用双引号包裹，或节点/箭头的写法不符合当前 Mermaid 版本的语法。';

  pre.classList.add('mermaid-error-block');
  pre.innerHTML = '';

  const box = document.createElement('div');
  box.className = 'mermaid-error';

  const title = document.createElement('div');
  title.className = 'mermaid-error-title';
  title.textContent = '⚠️ 图表渲染失败（Mermaid 语法错误）';
  box.appendChild(title);

  const msg = document.createElement('div');
  msg.className = 'mermaid-error-msg';
  msg.textContent = firstLine;
  box.appendChild(msg);

  if (badLine) {
    const loc = document.createElement('div');
    loc.className = 'mermaid-error-loc';
    loc.textContent = docLine
      ? `出错位置：图块第 ${blockLine} 行（文档第 ${docLine} 行）`
      : `出错位置：图块第 ${blockLine} 行`;
    box.appendChild(loc);

    const lineEl = document.createElement('div');
    lineEl.className = 'mermaid-error-line';
    lineEl.textContent = badLine;
    box.appendChild(lineEl);
  }

  const hintEl = document.createElement('div');
  hintEl.className = 'mermaid-error-hint';
  hintEl.textContent = '💡 ' + hint;
  box.appendChild(hintEl);

  if (suggest) {
    const fix = document.createElement('div');
    fix.className = 'mermaid-error-fix';
    fix.append('建议写法：');
    const fixCode = document.createElement('code');
    fixCode.textContent = suggest.trim();
    fix.appendChild(fixCode);
    box.appendChild(fix);
  }

  const details = document.createElement('details');
  details.className = 'mermaid-error-details';
  const summary = document.createElement('summary');
  summary.textContent = '查看图块源码';
  const srcEl = document.createElement('div');
  srcEl.className = 'mermaid-error-source';
  srcEl.textContent = source;
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'mermaid-error-copy';
  copyBtn.textContent = '复制图块源码';
  copyBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    navigator.clipboard.writeText(source).then(() => {
      copyBtn.textContent = '已复制';
      setTimeout(() => { copyBtn.textContent = '复制图块源码'; }, 1500);
    }).catch(() => setStatus('复制失败', 'error'));
  });
  details.append(summary, copyBtn, srcEl);
  box.appendChild(details);

  pre.appendChild(box);
  console.warn(`Mermaid 语法错误定位：图块第 ${blockLine} 行${docLine ? `（文档第 ${docLine} 行）` : ''} - ${firstLine}`);
}

function assignMapping(el, elIdx, sourceLine, sourceEndLine) {
  const end = sourceEndLine && sourceEndLine >= sourceLine ? sourceEndLine : sourceLine;
  el.classList.add('render-element');
  el.dataset.elIdx = String(elIdx);
  el.dataset.sourceLine = String(sourceLine);
  el.dataset.sourceEndLine = String(end);
  state.lineMappings.push({ el, elIdx, sourceLine, sourceEndLine: end });
}

function markRenderElementsFallback(topElements) {
  const lines = state.rawText.split('\n');
  let searchFrom = 0;
  function takeNext(pred) {
    for (let i = searchFrom; i < lines.length; i++) {
      if (pred(lines[i], i)) {
        searchFrom = i + 1;
        return i + 1;
      }
    }
    const line = Math.min(lines.length, searchFrom + 1) || 1;
    searchFrom = Math.min(lines.length, searchFrom + 1);
    return line;
  }
  topElements.forEach((el, elIdx) => {
    const tag = el.tagName.toLowerCase();
    let sourceLine = 1;
    if (/^h[1-6]$/.test(tag)) {
      const depth = parseInt(tag[1], 10);
      sourceLine = takeNext((l) => {
        const m = /^(#{1,6})\s/.exec(l);
        return m && m[1].length === depth;
      });
    } else if (tag === 'pre') {
      sourceLine = takeNext((l) => /^\s*(```|~~~)/.test(l));
    } else if (tag === 'hr') {
      sourceLine = takeNext((l) => /^[-*_]{3,}\s*$/.test(l.trim()));
    } else if (tag === 'ul') {
      sourceLine = takeNext((l) => /^\s*[-*+]\s+/.test(l));
    } else if (tag === 'ol') {
      sourceLine = takeNext((l) => /^\s*\d+\.\s+/.test(l));
    } else if (tag === 'blockquote') {
      sourceLine = takeNext((l) => /^\s*>/.test(l));
    } else if (tag === 'table') {
      sourceLine = takeNext((l) => /^\s*\|/.test(l));
    } else {
      sourceLine = takeNext((l) => {
        const t = l.trim();
        return t && !/^#{1,6}\s/.test(t) && !/^(```|~~~)/.test(t)
          && !/^[-*_]{3,}\s*$/.test(t) && !/^\|/.test(t)
          && !/^[-*+]\s+/.test(t) && !/^\d+\.\s+/.test(t) && !/^>/.test(t);
      });
    }
    assignMapping(el, elIdx, sourceLine, sourceLine);
  });
}

function markRenderElements() {
  state.lineMappings = [];
  const topElements = getTopLevelBlockElements(DOM.content);
  const blocks = extractLexerBlocks(state.rawText);
  if (blocks && blocks.length > 0) {
    // 渲染时一步完成块表缓存与预览元素绑定，编辑阶段直接复用（D1）
    state.blocks = blocks;
    state.blocksStale = false;
    state.blocksForText = state.rawText;
    if (topElements.length === blocks.length) {
      let ok = true;
      for (let i = 0; i < topElements.length; i++) {
        if (!tokenMatchesDom(blocks[i], topElements[i].tagName.toLowerCase())) {
          ok = false;
          break;
        }
      }
      if (ok) {
        topElements.forEach((el, i) => {
          blocks[i].element = el;
          assignMapping(el, i, blocks[i].sourceLine, blocks[i].sourceEndLine);
        });
        return;
      }
    }
    let bi = 0;
    topElements.forEach((el, elIdx) => {
      const tag = el.tagName.toLowerCase();
      let found = -1;
      for (let i = bi; i < blocks.length; i++) {
        if (tokenMatchesDom(blocks[i], tag)) {
          found = i;
          break;
        }
      }
      if (found !== -1) {
        blocks[found].element = el;
        assignMapping(el, elIdx, blocks[found].sourceLine, blocks[found].sourceEndLine);
        bi = found + 1;
      } else {
        const prev = state.lineMappings[state.lineMappings.length - 1];
        const line = prev ? prev.sourceLine + 1 : 1;
        assignMapping(el, elIdx, line, line);
      }
    });
    return;
  }
  markRenderElementsFallback(topElements);
}

/** 标题文本 → 锚点 slug（保留中文，去掉控制字符与锚点特殊字符） */
function slugifyHeading(text) {
  return String(text ?? '').trim().toLowerCase()
    .replace(/[\s\u0000-\u001f"<>#%+?]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function generateToc() {
  const allHeadings = DOM.content.querySelectorAll('h1,h2,h3,h4,h5,h6');
  if (!allHeadings.length) {
    DOM.tocItems.innerHTML = '<p style="font-size:12px;color:var(--text-secondary);opacity:0.7;">无标题</p>';
    return;
  }
  const usedIds = new Set();
  const tocHeadings = [];
  // 生成/保留 id 前检查是否已被占用：既包括本次已分配的标题 id，
  // 也包括页面外层固定容器（如 #toc、#content）的 id，避免标题与壳元素冲突
  const isInsideContent = (el) => Boolean(el && el !== DOM.content && DOM.content.contains(el));
  const isIdOccupied = (candidate) => {
    if (usedIds.has(candidate)) return true;
    const existingEl = document.getElementById(candidate);
    // #content 自身 contains(#content) 为 true，需单独视为外层容器已占用
    return Boolean(existingEl && !isInsideContent(existingEl));
  };
  allHeadings.forEach((hEl, i) => {
    const existing = (hEl.id || '').trim();
    let base;
    if (existing && !/^heading-\d+$/.test(existing)) {
      // 保留用户/历史语义化 id
      base = existing;
    } else {
      // 根据标题文本生成 slug；空文本回退 heading-i
      base = slugifyHeading(hEl.textContent) || `heading-${i}`;
    }
    let id = base;
    let suffix = 1;
    // 重名或与页面外层固定容器 id 冲突时追加 -1/-2 后缀
    while (isIdOccupied(id)) {
      id = `${base}-${suffix}`;
      suffix += 1;
    }
    hEl.id = id;
    usedIds.add(id);
    if (/^h[1-3]$/i.test(hEl.tagName)) tocHeadings.push(hEl);
  });
  if (!tocHeadings.length) {
    DOM.tocItems.innerHTML = '<p style="font-size:12px;color:var(--text-secondary);opacity:0.7;">无标题</p>';
    return;
  }
  let html = '';
  tocHeadings.forEach((hEl) => {
    const lv = hEl.tagName.toLowerCase();
    const href = `#${encodeURIComponent(hEl.id)}`;
    html += `<a class="toc-item ${lv}" href="${escapeHtml(href)}">${escapeHtml(hEl.textContent)}</a>`;
  });
  DOM.tocItems.innerHTML = html;
}

/** 页内锚点跳转：decodeURIComponent + getElementById，避免 querySelector 遇特殊字符抛错 */
function scrollToAnchorTarget(href) {
  const rawHref = String(href ?? '');
  if (!rawHref.startsWith('#') || rawHref.length < 2) return false;
  let id = rawHref.slice(1);
  try { id = decodeURIComponent(id); } catch (_) { /* 非法百分号编码时按原 id 查找 */ }
  // 优先在渲染内容内查找匹配 id，避免同 id 时命中外层固定容器壳元素
  const target = Array.from(DOM.content.querySelectorAll('[id]')).find((el) => el.id === id)
    || document.getElementById(id);
  if (!target) return false;
  syncCtl.withSyncDisabled(() => {
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    const mapped = target.closest?.('.render-element') || target;
    const elIdx = parseInt(mapped.dataset?.elIdx, 10);
    const mapping = Number.isFinite(elIdx) ? state.lineMappings.find((m) => m.elIdx === elIdx) : null;
    if (mapping) scrollSourceToLine(mapping.sourceLine);
  });
  return true;
}

function addCopyCodeButtons(root = DOM.content) {
  const pres = root.matches?.('pre') ? [root, ...root.querySelectorAll('pre')] : [...root.querySelectorAll('pre')];
  pres.forEach((pre) => {
    if (pre.querySelector('.copy-code-btn')) return;
    // 已渲染的 Mermaid 图内部已无 <code>，不要注入点击无效的复制按钮
    if (pre.classList.contains('mermaid-rendered')) return;
    // 报错块自带“复制图块源码”按钮，避免再注入一个复制不到内容的按钮
    if (pre.classList.contains('mermaid-error-block')) return;
    const btn = document.createElement('button');
    btn.className = 'copy-code-btn';
    btn.type = 'button';
    btn.textContent = '复制';
    btn.setAttribute('aria-label', '复制代码块');
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const code = pre.querySelector('code');
      if (!code) return;
      navigator.clipboard.writeText(code.textContent).then(() => {
        btn.textContent = '已复制';
        setTimeout(() => { btn.textContent = '复制'; }, 1500);
      }).catch(() => {});
    });
    pre.appendChild(btn);
  });
}

function openLightbox(src, opts = {}) {
  lightboxLastFocus = document.activeElement;
  DOM.lightboxImg.src = src;
  // 大图预览跟随原图反色状态（暗色下深色图标更清晰）
  DOM.lightboxImg.classList.toggle('img-inverted', !!opts.inverted);
  DOM.lightbox.classList.add('show');
  DOM.lightbox.setAttribute('aria-hidden', 'false');
  DOM.lightboxClose.focus();
}

function closeLightbox() {
  DOM.lightbox.classList.remove('show');
  DOM.lightbox.setAttribute('aria-hidden', 'true');
  DOM.lightboxImg.removeAttribute('src');
  if (lightboxLastFocus && typeof lightboxLastFocus.focus === 'function') {
    lightboxLastFocus.focus();
  }
  lightboxLastFocus = null;
}

/** 打开/关闭“关于”面板（快捷键说明、项目地址等），并同步 aria 状态 */
function toggleAboutPanel() {
  const willShow = !DOM.aboutPanel.classList.contains('show');
  DOM.aboutPanel.classList.toggle('show', willShow);
  DOM.aboutPanel.setAttribute('aria-hidden', willShow ? 'false' : 'true');
  DOM.aboutBtn.setAttribute('aria-expanded', willShow ? 'true' : 'false');
  if (willShow) DOM.aboutClose.focus();
}

/** 关闭“关于”面板 */
function closeAboutPanel() {
  DOM.aboutPanel.classList.remove('show');
  DOM.aboutPanel.setAttribute('aria-hidden', 'true');
  DOM.aboutBtn.setAttribute('aria-expanded', 'false');
  if (DOM.aboutPanel.contains(document.activeElement)) DOM.aboutBtn.focus();
}

function setupImageLightbox(root = DOM.content) {
  root.querySelectorAll('img').forEach((img) => {
    // 暗色主题：包一层容器用于定位悬停工具条，避免重复包裹
    let wrap = img.closest('.img-wrap');
    if (!wrap) {
      wrap = document.createElement('span');
      wrap.className = 'img-wrap';
      img.parentNode.insertBefore(wrap, img);
      wrap.appendChild(img);
    }

    // 恢复该图的反色状态（按 src 记忆）
    applySavedInvert(img);

    // 悬停工具条：反色开关
    if (!wrap.querySelector('.img-toolbar')) {
      const toolbar = document.createElement('span');
      toolbar.className = 'img-toolbar';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.title = '切换反色（适合深色图标/截图）';
      btn.textContent = '🔄';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleInvert(img, btn);
      });
      toolbar.appendChild(btn);
      wrap.appendChild(toolbar);
      img._invertBtn = btn;
      refreshInvertBtn(img);
    }

    img.setAttribute('tabindex', '0');
    img.setAttribute('role', 'button');
    img.setAttribute('aria-label', img.alt ? `查看大图：${img.alt}` : '查看大图');
    const open = (e) => {
      e.stopPropagation();
      openLightbox(img.src, { inverted: img.classList.contains('img-inverted') });
    };
    img.addEventListener('click', open);
    img.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open(e);
      }
    });
  });
}

/* ========== 图片反色（暗色主题下深色图标/截图适配） ========== */
function getImgInvertKey(src) {
  // 按「主题 + 图片地址」记忆，避免不同主题状态串扰
  const theme = state.isDark ? 'dark' : 'light';
  // 长 data: URI 直接做 key 会撑爆 localStorage：超过 256 字符改用 32-bit FNV-1a 哈希
  if (src.length > 256) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < src.length; i += 1) {
      hash ^= src.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const hex = (hash >>> 0).toString(16).padStart(8, '0');
    return `md-renderer-img-invert:${theme}:hash:${src.length}:${hex}`;
  }
  return `md-renderer-img-invert:${theme}:${src}`;
}

function isImgInverted(src) {
  try {
    return localStorage.getItem(getImgInvertKey(src)) === '1';
  } catch (_) { return false; }
}

function applySavedInvert(img) {
  if (isImgInverted(img.src)) {
    img.classList.add('img-inverted');
  } else {
    img.classList.remove('img-inverted');
  }
  if (img._invertBtn) refreshInvertBtn(img);
}

function refreshInvertBtn(img) {
  if (!img._invertBtn) return;
  const on = img.classList.contains('img-inverted');
  img._invertBtn.textContent = on ? '🔄 ✕' : '🔄';
  img._invertBtn.classList.toggle('inverted', on);
}

function toggleInvert(img, btn) {
  const on = img.classList.toggle('img-inverted');
  try {
    localStorage.setItem(getImgInvertKey(img.src), on ? '1' : '0');
  } catch (_) { /* 忽略存储失败 */ }
  refreshInvertBtn(img);
  setStatus(on ? `已对该图启用反色（${img.alt || '图片'}）` : '已取消该图反色', 'info');
}

function scrollSourceToLine(lineNum) {
  virtualSource.scrollToLine(lineNum, 'smooth');
}

function scrollRenderToMapping(mapping, lineNum) {
  if (!mapping?.el) return;
  const el = mapping.el;
  const start = mapping.sourceLine;
  const end = mapping.sourceEndLine || start;
  DOM.content.querySelectorAll('.render-element.highlighted').forEach((e) => e.classList.remove('highlighted'));
  el.classList.add('highlighted');
  setTimeout(() => el.classList.remove('highlighted'), CONFIG.HIGHLIGHT_DURATION);

  if (el.tagName.toLowerCase() === 'pre' && end > start) {
    const lines = state.rawText.split('\n');
    const isFence = /^\s*(```|~~~)/.test(lines[start - 1] || '');
    const contentStart = isFence ? start + 1 : start;
    const contentEnd = isFence ? Math.max(contentStart, end - 1) : end;
    const span = Math.max(1, contentEnd - contentStart);
    const ratio = Math.max(0, Math.min(1, (lineNum - contentStart) / span));
    const top = el.offsetTop + el.offsetHeight * ratio - DOM.renderBody.clientHeight / 3;
    DOM.renderBody.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    return;
  }
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

function clearSearch() {
  state.searchMatchIdx = -1;
  state.searchMatchLines = [];
  DOM.searchInput.value = '';
  DOM.searchCount.textContent = '';
  virtualSource.clearSearch();
}

function performSearch(query) {
  state.searchMatchLines = [];
  state.searchMatchIdx = -1;
  if (!query.trim()) {
    DOM.searchCount.textContent = '';
    virtualSource.clearSearch();
    return;
  }
  const lower = query.toLowerCase();
  const matches = [];
  const n = virtualSource.getLineCount();
  for (let i = 1; i <= n; i++) {
    if (virtualSource.getLineText(i).toLowerCase().includes(lower)) matches.push(i);
  }
  state.searchMatchLines = matches;
  virtualSource.setSearchMatches(matches);
  DOM.searchCount.textContent = matches.length > 0 ? `0/${matches.length}` : '无匹配';
}

function navigateSearch(forward = true) {
  if (!state.searchMatchLines.length) return;
  if (forward) {
    state.searchMatchIdx = (state.searchMatchIdx + 1) % state.searchMatchLines.length;
  } else {
    state.searchMatchIdx = (state.searchMatchIdx - 1 + state.searchMatchLines.length) % state.searchMatchLines.length;
  }
  const line = state.searchMatchLines[state.searchMatchIdx];
  virtualSource.scrollToLine(line, 'smooth');
  DOM.searchCount.textContent = `${state.searchMatchIdx + 1}/${state.searchMatchLines.length}`;
}

async function renderMarkdown(text, name, opts = {}) {
  // 渲染整篇会重建源码列表：先把未结束的就地编辑会话丢弃（不触发再次渲染）
  if (state.editBlock) discardEditSession();
  const gen = ++renderGeneration;
  state.rendering = true;
  state.rawText = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  text = state.rawText;
  const textAtStart = text;
  // 同步使块索引失效：mermaid 异步窗口内 rawText 已是新文本，
  // 若块索引仍旧值，进入编辑会按旧偏移切新文本→改坏文件
  state.blocks = [];
  state.blocksStale = true;
  state.blocksForText = '';
  state.currentFileName = name || '未命名.md';
  showLoading(true);
  try {
    let html;
    if (libReady.marked) {
      html = marked.parse(text);
    } else {
      html = `<div style="color:red;padding:20px;">⚠️ Markdown 解析器未加载</div>`
        + `<pre style="white-space:pre-wrap;">${escapeHtml(text)}</pre>`;
    }

    let cleanHtml;
    if (libReady.dompurify) {
      cleanHtml = DOMPurify.sanitize(html, { ADD_ATTR: ['target'], ADD_TAGS: ['details', 'summary'] });
    } else {
      console.warn('⚠️ DOMPurify 未加载，拒绝渲染 HTML，降级为纯文本');
      cleanHtml = `<div style="color:var(--error-text);padding:12px;margin-bottom:12px;background:var(--error-bg);border-radius:6px;">`
        + `安全净化库未加载，已拒绝渲染 HTML，以下为纯文本预览</div>`
        + `<pre style="background:var(--code-bg);padding:14px;border-radius:6px;overflow:auto;white-space:pre-wrap;">${escapeHtml(text)}</pre>`;
    }

    state.renderedHtml = cleanHtml;
    DOM.content.innerHTML = cleanHtml;
    DOM.content.style.display = 'block';
    DOM.emptyState.style.display = 'none';
    DOM.fileName.textContent = state.currentFileName + (state.isConvertedPreview ? '（转换预览）' : '');

    decorateExternalLinks();

    if (libReady.hljs) {
      DOM.content.querySelectorAll('pre code').forEach((block) => {
        const lang = Array.from(block.classList).find((c) => c.startsWith('language-'))?.replace('language-', '');
        if (lang && hljs.getLanguage(lang)) {
          try { hljs.highlightElement(block); } catch (_) { /* ignore */ }
        }
      });
    }

    if (libReady.katex) renderKaTeX();
    else console.warn('⚠️ KaTeX 未加载，数学公式不渲染');

    if (DOM.content.querySelector('pre code.language-mermaid')) {
      await renderMermaidBlocks();
    }

    // 重入保护：mermaid 异步期间若又开了编辑会话/又触发新渲染/文本已变，放弃本次收尾，
    // 避免用旧快照覆盖正在编辑的视图与统计。
    if (gen !== renderGeneration || state.editBlock || state.rawText !== textAtStart) return;

    virtualSource.setLines(text);
    // 渲染时一步完成块缓存与元素绑定，编辑阶段直接复用（不再清空块表）
    markRenderElements();
    generateToc();
    addCopyCodeButtons();
    setupImageLightbox();
    clearSearch();

    const lineCount = text.split('\n').length;
    const chars = text.replace(/\s+/g, '').length;
    state.statsLines = lineCount;
    state.statsChars = chars;
    DOM.statsInfo.textContent = `${lineCount} 行 · ${chars} 字符`;

    if (opts.restoreScroll) {
      restoreScrollPosition();
    }

    if (!libReady.dompurify) {
      setStatus('安全净化库未加载，已拒绝渲染 HTML（纯文本预览）', 'error');
    } else {
      const missing = Object.entries(libReady).filter(([k, r]) => !r && k !== 'mermaid').map(([n]) => n);
      if (missing.length) setStatus(`渲染完成（部分功能受限: ${missing.join(', ')}）`, 'warning');
      else setStatus('渲染完成', 'success');
    }
    updateDirtyIndicator();
  } catch (e) {
    setStatus('渲染失败: ' + e.message, 'error');
    console.error(e);
  } finally {
    if (gen === renderGeneration) state.rendering = false;
    showLoading(false);
  }
}

const MERMAID_BLOCKED_TAGS = new Set([
  'script', 'iframe', 'object', 'embed', 'form', 'base', 'meta', 'link',
  'set', 'animate', 'animatetransform', 'animatemotion', 'animatecolor', 'discard', 'mpath',
]);
const MERMAID_URL_ATTRS = new Set(['href', 'xlink:href', 'src', 'action', 'formaction', 'data']);

/**
 * mermaid 生成的 SVG 单独做最小清理，不走 DOMPurify：
 * DOMPurify 在 SVG 命名空间下会删掉 foreignObject 内的 HTML 标签，图上的文字会整块丢失。
 * 净化规则：移除危险标签/事件属性/srcdoc；URL 属性先剥离控制字符与空白再校验协议，
 * 仅放行 http(s)、mailto 与相对/锚点地址，拒绝 javascript:/vbscript:/data:/blob: 等。
 */
function sanitizeMermaidSvg(svgHtml) {
  const tpl = document.createElement('template');
  tpl.innerHTML = svgHtml;
  tpl.content.querySelectorAll('*').forEach((el) => {
    if (MERMAID_BLOCKED_TAGS.has(el.localName.toLowerCase())) {
      el.remove();
      return;
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || name === 'srcdoc') {
        el.removeAttribute(attr.name);
      } else if (MERMAID_URL_ATTRS.has(name)) {
        const cleanVal = (attr.value || '').replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
        if (cleanVal.includes(':') && !/^(https?:|mailto:)/.test(cleanVal)) {
          el.removeAttribute(attr.name);
        }
      }
    }
  });
  return tpl.content.firstElementChild ? tpl.innerHTML : '';
}

function getExportableHtml() {
  // 可信标记必须在 cloneNode 之前从原 DOM 读取：克隆节点是全新对象，WeakSet.has(clone) 恒为 false
  const origContainers = Array.from(DOM.content.querySelectorAll('.mermaid-container'));
  const trustedFlags = origContainers.map((el) => trustedMermaidContainers.has(el));
  const clone = DOM.content.cloneNode(true);
  // 清理仅预览才需要的交互控件，避免导出页出现裸露且点击无效的按钮
  clone.querySelectorAll('.copy-code-btn, .img-toolbar, .mermaid-error-copy').forEach((el) => el.remove());
  clone.querySelectorAll('.render-element').forEach((el) => {
    el.classList.remove('render-element', 'highlighted');
    el.removeAttribute('data-el-idx');
  });
  clone.querySelectorAll('[data-mermaid-source]').forEach((el) => {
    el.removeAttribute('data-mermaid-source');
    el.classList.remove('mermaid-rendered');
  });

  // 可信图块用带随机 nonce 的占位元素换出，净化其余内容后再用 DOM 节点回填；
  // 用户 Markdown 伪造的 .mermaid-container 留在 clone 内交给 DOMPurify 清洗。
  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const mermaidSvgs = [];
  const cloneContainers = Array.from(clone.querySelectorAll('.mermaid-container'));
  cloneContainers.forEach((el, i) => {
    if (trustedFlags[i] !== true) return;
    mermaidSvgs.push({ index: i, svgHtml: el.outerHTML });
    const slot = document.createElement('div');
    slot.className = 'mermaid-slot';
    slot.dataset.mermaidSlot = `${nonce}-${i}`;
    el.replaceWith(slot);
  });

  if (!libReady.dompurify) {
    return `<pre style="white-space:pre-wrap;">${escapeHtml(state.rawText)}</pre>`;
  }
  const html = DOMPurify.sanitize(clone.innerHTML, {
    ADD_ATTR: ['target', 'data-mermaid-slot'],
    ADD_TAGS: ['details', 'summary'],
  });
  if (!mermaidSvgs.length) return html;

  // 用 <template> 解析净化结果并 DOM replaceWith 回填：杜绝字符串 replace 的 $& 展开与 slot 抢占
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  for (const { index, svgHtml } of mermaidSvgs) {
    const slot = tpl.content.querySelector(`[data-mermaid-slot="${nonce}-${index}"]`);
    if (!slot) continue;
    const svgTpl = document.createElement('template');
    svgTpl.innerHTML = sanitizeMermaidSvg(svgHtml);
    const node = svgTpl.content.firstElementChild;
    if (node) slot.replaceWith(node);
    else slot.remove();
  }
  return tpl.innerHTML;
}

/** 导出页主题变量：跟随导出时的应用主题（浅色 / 暗色） */
const EXPORT_THEME_VARS = {
  light: ':root { color-scheme: light; --bg: #fff; --text: #333; --border: #eee; --code-bg: #f6f8fa; --link: #1a73e8; --quote-bg: #f8f9fa; --quote-text: #555; --cell-border: #e0e0e0; --th-bg: #f6f8fa; }',
  dark: ':root { color-scheme: dark; --bg: #1a1a2e; --text: #e0e0e0; --border: #2a2a4a; --code-bg: #1c2333; --link: #4a9eff; --quote-bg: #1c2333; --quote-text: #aaa; --cell-border: #2a2a4a; --th-bg: #1c2333; }',
};

async function exportHTML() {
  if (!state.rawText) { setStatus('没有可导出的内容', 'warning'); return; }
  // 导出前收尾编辑会话并整篇重建，确保导出的是含最后输入的最新预览
  if (state.editBlock) {
    finishBlockEdit({ cancelled: false });
    await renderMarkdown(state.rawText, state.currentFileName, {});
  }
  const htmlContent = getExportableHtml();
  const dark = state.isDark;
  let hljsCss = '';
  let katexCss = '';
  try {
    const [a, b] = await Promise.all([
      fetch(dark ? 'vendor/github-dark.min.css' : 'vendor/github.min.css').then((r) => (r.ok ? r.text() : '')),
      fetch('vendor/katex.min.css').then((r) => (r.ok ? r.text() : '')),
    ]);
    hljsCss = a;
    katexCss = b.replace(/url\(fonts\//g, 'url(https://cdn.jsdelivr.net/npm/katex@0.18.1/dist/fonts/');
  } catch (_) { /* 离线导出仍可用内联基础样式 */ }

  const fullHTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="${dark ? 'dark' : 'light'}">
<title>Markdown 导出</title>
<style>
${EXPORT_THEME_VARS[dark ? 'dark' : 'light']}
${hljsCss}
${katexCss}
body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; box-sizing: border-box; width: 100%; max-width: 1100px; margin: 0 auto; padding: clamp(20px, 4vw, 48px) clamp(16px, 5vw, 56px); line-height: 1.7; background: var(--bg); color: var(--text); }
h1, h2, h3 { margin-top: 24px; margin-bottom: 12px; }
h1 { border-bottom: 2px solid var(--border); padding-bottom: 8px; }
h2 { border-bottom: 1px solid var(--border); padding-bottom: 4px; }
code { background: var(--code-bg); padding: 2px 5px; border-radius: 3px; font-size: 13px; }
pre { background: var(--code-bg); padding: 14px; border-radius: 6px; overflow-x: auto; margin-bottom: 14px; }
pre code { background: none; padding: 0; }
blockquote { border-left: 4px solid var(--link); padding: 6px 14px; margin: 14px 0; background: var(--quote-bg); color: var(--quote-text); }
table { width: 100%; border-collapse: collapse; margin-bottom: 14px; }
th, td { border: 1px solid var(--cell-border); padding: 6px 10px; }
th { background: var(--th-bg); font-weight: 600; }
img { max-width: 100%; border-radius: 4px; }
svg { max-width: 100%; height: auto; }
a { color: var(--link); }
hr { border: none; border-top: 2px solid var(--border); margin: 20px 0; }
.mermaid-container { text-align: center; margin: 14px 0; }
</style>
</head>
<body>
${htmlContent}
</body>
</html>`;

  const blob = new Blob([fullHTML], { type: 'text/html' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = (state.currentFileName || 'document').replace(/\.(md|markdown|mdown|txt)$/i, '') + '.html';
  a.click();
  URL.revokeObjectURL(url);
  setStatus('HTML 已导出（样式已内联）', 'success');
}

function bindEvents() {
  DOM.fileInput.addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (f) loadFile(f);
    DOM.fileInput.value = '';
  });

  // 打开文件（支持时走系统文件选择器，定位到上次所在文件夹）
  async function openFile() {
    if (isFsSupported()) {
      try {
        const { file, handle } = await openFileFromPicker();
        loadFile(file, { handle });
      } catch (err) {
        if (err && err.name === 'AbortError') return; // 用户取消
        console.error('打开文件失败:', err);
        setStatus('打开文件失败: ' + (err?.message || '未知错误'), 'error');
      }
      return;
    }
    DOM.fileInput.click();
  }

  const openLabel = (DOM.fileInput.labels && DOM.fileInput.labels[0])
    || document.querySelector('label[for="file-input"]');
  if (openLabel) {
    openLabel.addEventListener('click', (e) => {
      e.preventDefault();
      openFile();
    });
  }

  let dragCounter = 0;
  const showDrop = (on) => {
    if (DOM.dropOverlay) DOM.dropOverlay.classList.toggle('show', on);
  };
  document.body.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragCounter++;
    showDrop(true);
  });
  document.body.addEventListener('dragover', (e) => e.preventDefault());
  document.body.addEventListener('dragleave', (e) => {
    e.preventDefault();
    dragCounter--;
    if (dragCounter <= 0) {
      dragCounter = 0;
      showDrop(false);
    }
  });
  document.body.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragCounter = 0;
    showDrop(false);
    const dt = e.dataTransfer;
    if (!dt || !dt.files || !dt.files.length) return;
    const f = dt.files[0];
    let handle = null;
    if (dt.items && typeof dt.items[0]?.getAsFileSystemHandle === 'function') {
      try {
        const h = await dt.items[0].getAsFileSystemHandle();
        if (h && h.kind === 'file') {
          handle = h;
          saveFileHandle(h); // 记住所在文件夹，下次打开定位到这里
        }
      } catch (_) { /* 拖拽句柄获取失败，按普通文件处理 */ }
    }
    loadFile(f, { handle });
  });

  DOM.content.addEventListener('click', (e) => {
    const anchor = e.target.closest('a');
    if (anchor) {
      const href = anchor.getAttribute('href') || '';
      // 页内锚点：用 decodeURIComponent + getElementById 定位，避免 querySelector 遇特殊字符抛错
      if (href.startsWith('#') && href.length > 1) {
        e.preventDefault();
        scrollToAnchorTarget(href);
      }
      return;
    }
    if (e.target.closest('.copy-code-btn') || e.target.closest('img')) return;
    const el = e.target.closest('.render-element');
    if (!el) return;
    const elIdx = parseInt(el.dataset.elIdx, 10);
    const mapping = state.lineMappings.find((m) => m.elIdx === elIdx);
    if (mapping) {
      const line = estimateSourceLineFromClick(el, e.clientY, mapping, state.rawText);
      syncCtl.withSyncDisabled(() => scrollSourceToLine(line));
    }
  });

  DOM.content.addEventListener('dblclick', (e) => {
    if (e.target.closest('a, img')) return;
    const el = e.target.closest('.render-element');
    if (!el) return;
    const idx = Number(el.dataset.elIdx);
    const block = ensureBlocks()[idx];
    // 只有块与元素确实绑定时才进入编辑；fallback 文档只滚动不编辑
    if (!block || !block.editable || block.element !== el) {
      if (block) syncCtl.withSyncDisabled(() => virtualSource.scrollToLine(block.lineStart));
      return;
    }
    const narrow = window.innerWidth <= CONFIG.NARROW_MAX_WIDTH;
    if (state.layout !== 'split' && state.layout !== 'source') {
      setLayout(narrow ? 'source' : 'split', { persist: false });
    } else if (narrow && state.layout !== 'source') {
      setLayout('source', { persist: false });
    }
    syncCtl.withSyncDisabled(() => virtualSource.scrollToLine(block.lineStart));
    enterBlockEdit(block);
  });

  const scrollSourceLineToRender = (lineNum) => {
    if (!Number.isFinite(lineNum)) return;
    const mapping = findMappingForSourceLine(state.lineMappings, lineNum);
    if (mapping) syncCtl.withSyncDisabled(() => scrollRenderToMapping(mapping, lineNum));
  };
  /** 取源码行在“当前文档”中的真实行号；编辑中先同步收尾，避免 blur setTimeout 竞态 */
  const resolveSourceLineTarget = (lineDiv) => {
    const targetLine = parseInt(lineDiv.dataset.displayLine || lineDiv.dataset.line, 10);
    if (state.editBlock) finishBlockEdit({ cancelled: false });
    return targetLine;
  };
  DOM.sourceCode.addEventListener('click', (e) => {
    const lineDiv = e.target.closest('.source-line');
    if (!lineDiv) return;
    scrollSourceLineToRender(resolveSourceLineTarget(lineDiv));
  });
  DOM.sourceCode.addEventListener('dblclick', (e) => {
    const lineDiv = e.target.closest('.source-line');
    if (!lineDiv) return;
    const lineNum = resolveSourceLineTarget(lineDiv);
    if (Number.isFinite(lineNum)) {
      const block = blockAtLine(ensureBlocks(), lineNum);
      if (block && block.editable && !state.isConvertedPreview) {
        e.preventDefault();
        enterBlockEdit(block);
        return;
      }
    }
    scrollSourceLineToRender(lineNum);
  });

  document.addEventListener('click', (e) => {
    const tocItem = e.target.closest?.('.toc-item');
    if (!tocItem) return;
    e.preventDefault();
    scrollToAnchorTarget(tocItem.getAttribute('href') || '');
  });

  DOM.undoBtn.addEventListener('click', () => undoBlockEdit());
  DOM.redoBtn.addEventListener('click', () => redoBlockEdit());
  DOM.historyBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (historyMenuOpen) closeHistoryMenu(); else openHistoryMenu();
  });
  DOM.historyMenu.addEventListener('click', (e) => {
    const item = e.target.closest('.history-item');
    if (!item) return;
    const steps = Number(item.dataset.steps) || 1;
    if (item.dataset.kind === 'undo') jumpUndo(steps); else jumpRedo(steps);
    closeHistoryMenu();
  });
  document.addEventListener('click', (e) => {
    if (historyMenuOpen && !DOM.historyMenu.contains(e.target) && !DOM.historyBtn.contains(e.target)) {
      closeHistoryMenu();
    }
  });

  DOM.copyBtn.addEventListener('click', () => {
    if (!state.rawText) { setStatus('没有可复制的内容', 'warning'); return; }
    // 复制前收尾编辑会话，确保复制的是含最后输入的源码
    if (state.editBlock) finishBlockEdit({ cancelled: false });
    navigator.clipboard.writeText(state.rawText).then(() => {
      DOM.copyBtn.textContent = '✅ 已复制';
      DOM.copyBtn.classList.add('copied');
      setTimeout(() => {
        DOM.copyBtn.textContent = '📋 复制';
        DOM.copyBtn.classList.remove('copied');
      }, 2000);
      setStatus('源码已复制到剪贴板', 'success');
    }).catch(() => setStatus('复制失败', 'error'));
  });

  DOM.copyHtmlBtn.addEventListener('click', async () => {
    if (!state.rawText) { setStatus('没有可导出的内容', 'warning'); return; }
    await exportHTML();
    DOM.copyHtmlBtn.textContent = '✅ 已导出';
    DOM.copyHtmlBtn.classList.add('copied');
    setTimeout(() => {
      DOM.copyHtmlBtn.textContent = '📥 导出';
      DOM.copyHtmlBtn.classList.remove('copied');
    }, 2000);
  });

  DOM.themeToggle.addEventListener('click', toggleTheme);
  DOM.syncScrollBtn.addEventListener('click', () => {
    if (state.layout !== 'split') return;
    state.syncScroll = !state.syncScroll;
    DOM.syncScrollBtn.classList.toggle('active', state.syncScroll);
    DOM.syncScrollBtn.textContent = state.syncScroll ? '🔗 已同步' : '🔗 同步';
    syncCtl.setup();
    setStatus(state.syncScroll ? '同步滚动已开启' : '同步滚动已关闭');
    localStorage.setItem('md-renderer-sync-scroll', state.syncScroll ? '1' : '0');
  });

  DOM.layoutBtn.addEventListener('click', () => {
    const narrow = isNarrowViewport();
    const layouts = narrow ? ['render', 'source'] : ['split', 'render', 'source'];
    const idx = Math.max(0, layouts.indexOf(state.layout));
    setLayout(layouts[(idx + 1) % layouts.length], { persist: !narrow });
  });

  DOM.aboutBtn.addEventListener('click', () => {
    toggleAboutPanel();
  });

  DOM.aboutClose.addEventListener('click', () => {
    closeAboutPanel();
  });

  DOM.lightboxClose.addEventListener('click', closeLightbox);
  DOM.lightbox.addEventListener('click', (e) => {
    if (e.target === DOM.lightbox) closeLightbox();
  });
  DOM.lightbox.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      DOM.lightboxClose.focus();
    }
  });

  document.addEventListener('click', (e) => {
    if (!DOM.aboutPanel.contains(e.target) && e.target !== DOM.aboutBtn) {
      closeAboutPanel();
    }
  });

  if (DOM.fabToggle) {
    DOM.fabToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!isNarrowViewport()) return;
      localStorage.setItem(CONFIG.FAB_COLLAPSED_KEY, isFabCollapsed() ? '0' : '1');
      syncFabCollapsedUI();
    });
  }

  DOM.searchInput.addEventListener('input', debounce(() => {
    performSearch(DOM.searchInput.value);
  }, 200));

  document.addEventListener('keydown', (e) => {
    if (historyMenuOpen && e.key === 'Escape') {
      closeHistoryMenu();
      return;
    }
    if (DOM.lightbox.classList.contains('show') && e.key === 'Escape') {
      closeLightbox();
      return;
    }
    if (DOM.aboutPanel.classList.contains('show') && e.key === 'Escape') {
      closeAboutPanel();
      return;
    }
    const typing = isTypingTarget(e.target);
    if (e.key === 'Enter' && e.target === DOM.searchInput && state.searchMatchLines.length > 0) {
      navigateSearch(!e.shiftKey);
      e.preventDefault();
      return;
    }
    if (typing && !(e.ctrlKey || e.metaKey)) return;
    if (e.key === '?') {
      toggleAboutPanel();
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      if (e.key === 'o') {
        e.preventDefault();
        openFile();
      }
      if (e.key === 'd') {
        e.preventDefault();
        toggleTheme();
      }
      if (e.key === 'l') {
        if (state.layout !== 'split') return;
        e.preventDefault();
        DOM.syncScrollBtn.click();
      }
      if (e.key.toLowerCase() === 'z' && !e.shiftKey) {
        if (state.editBlock) return; // 编辑态内保持原生文本撤销
        e.preventDefault();
        undoBlockEdit();
        return;
      }
      if ((e.key.toLowerCase() === 'z' && e.shiftKey) || e.key.toLowerCase() === 'y') {
        if (state.editBlock) return; // 编辑态内保持原生文本重做
        e.preventDefault();
        redoBlockEdit();
        return;
      }
      if (e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (e.shiftKey) exportHTML();
        else saveCurrentFile();
      }
      if (e.key === '\\' || e.key === '|') {
        e.preventDefault();
        DOM.layoutBtn.click();
      }
    }
  });

  window.addEventListener('beforeunload', (e) => {
    if (state.isConvertedPreview) return;
    const editingDirty = state.editBlock && inlineEditor
      && inlineEditor.getValue() !== state.editOriginal;
    if (state.currentFileName && (state.rawText !== state.savedText || state.diskDiverged || editingDirty)) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  let isResizing = false;
  DOM.resizeHandle.addEventListener('mousedown', (e) => {
    isResizing = true;
    DOM.resizeHandle.classList.add('active');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    e.preventDefault();
  });
  document.addEventListener('mousemove', (e) => {
    if (!isResizing) return;
    const containerRect = DOM.panels.getBoundingClientRect();
    const handleW = DOM.resizeHandle.offsetWidth || 8;
    const gap = 8; // .panels gap
    const usable = Math.max(1, containerRect.width - handleW - gap);
    const percentage = ((e.clientX - containerRect.left) / usable) * 100;
    const clamped = Math.max(20, Math.min(80, percentage));
    DOM.renderPanel.style.flex = `0 0 ${clamped}%`;
    DOM.sourcePanel.style.flex = `1 1 auto`;
  });
  document.addEventListener('mouseup', () => {
    if (!isResizing) return;
    isResizing = false;
    DOM.resizeHandle.classList.remove('active');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    localStorage.setItem('panel-width', DOM.renderPanel.style.flex);
  });
}

function init() {
  const savedTheme = localStorage.getItem('md-renderer-theme');
  if (savedTheme === 'dark' || savedTheme === 'light') {
    applyTheme(savedTheme === 'dark');
  } else if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
    applyTheme(true);
  } else {
    applyTheme(false);
  }

  const savedWidth = localStorage.getItem('panel-width');
  if (savedWidth) {
    DOM.renderPanel.style.flex = savedWidth;
    const match = savedWidth.match(/(\d+)/);
    if (match) DOM.sourcePanel.style.flex = `0 0 ${100 - parseInt(match[1], 10)}%`;
  }

  applyResponsiveLayout();
  if (typeof narrowMediaQuery.addEventListener === 'function') {
    narrowMediaQuery.addEventListener('change', applyResponsiveLayout);
  } else if (typeof narrowMediaQuery.addListener === 'function') {
    narrowMediaQuery.addListener(applyResponsiveLayout);
  }

  if (localStorage.getItem('md-renderer-sync-scroll') === '1') {
    state.syncScroll = true;
    DOM.syncScrollBtn.classList.add('active');
    DOM.syncScrollBtn.textContent = '🔗 已同步';
  }
  updateSyncScrollAvailability();
  syncFabCollapsedUI();
  initTocControls();

  // a11y labels
  DOM.layoutBtn.setAttribute('aria-label', '切换布局');
  DOM.aboutBtn.setAttribute('aria-label', '关于 Markpane');
  DOM.syncScrollBtn.setAttribute('aria-label', '同步滚动');
  DOM.copyBtn.setAttribute('aria-label', '复制源码');
  DOM.copyHtmlBtn.setAttribute('aria-label', '导出为 HTML 文件');
  DOM.fabToggle?.setAttribute('aria-label', '展开工具栏');
  DOM.lightbox.setAttribute('role', 'dialog');
  DOM.lightbox.setAttribute('aria-modal', 'true');
  DOM.lightbox.setAttribute('aria-hidden', 'true');
  DOM.lightboxClose.setAttribute('aria-label', '关闭图片预览');
  DOM.lightboxClose.setAttribute('tabindex', '0');

  bindEvents();

  // 系统文件关联：装成 PWA 后双击 .md，Chrome 经 launchQueue 把文件交进来，
  // 复用既有 loadFile 入口；浏览器不支持时这两步自动跳过
  initFileHandling((file, opts) => loadFile(file, opts));
  registerServiceWorker();

  setStatus('就绪 · 按 Ctrl+O 打开文件 · 按 ? 查看关于与快捷键');

  // 页面空闲时预热 AnyDoc 引擎（约 6.7MB wasm），首次打开 Office/PDF 免等待
  const warmUp = () => { warmUpAnyDoc(); };
  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(warmUp, { timeout: 3000 });
  } else {
    setTimeout(warmUp, 2000);
  }
}

init();
