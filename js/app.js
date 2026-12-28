import { CONFIG } from './config.js';
import { debounce, escapeHtml, isTypingTarget } from './utils.js';
import { libReady, ensureKaTeX, hasMathDelimiters } from './deps.js';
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
import { registerServiceWorker, initFileHandling } from './pwa.js';
import { blockAtLine } from './blocks.js';
import { createMermaidController, trustedMermaidContainers } from './mermaid.js';
import { generateToc } from './toc.js';
import { createEditSession } from './edit-session.js';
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
  // 仅存浏览器可提供的相对路径（webkitRelativePath）或文件名；
  // 浏览器出于隐私不向网页暴露本地绝对路径，故不伪造绝对路径。
  currentFilePath: '',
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
  autoSave: false,           // 可选自动保存（默认关闭，localStorage 持久化偏好）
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
  saveBtn: document.getElementById('saveBtn'),
  autoSaveBtn: document.getElementById('autoSaveBtn'),
  dirtyBadge: document.getElementById('dirtyBadge'),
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
  appVersion: document.getElementById('appVersion'),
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

const mermaidCtl = createMermaidController({
  getState: () => state,
  contentEl: DOM.content,
  setStatus: (...args) => setStatus(...args),
});

/** 自动保存是否“会跑”（仅看开关/预览/句柄；权限与脏状态在执行时再复查） */
function autoSaveWillRun() {
  return state.autoSave === true && !state.isConvertedPreview && Boolean(state.currentFileHandle);
}

function updateAutoSaveUI() {
  if (!DOM.autoSaveBtn) return;
  DOM.autoSaveBtn.classList.toggle('active', state.autoSave);
  DOM.autoSaveBtn.setAttribute('aria-pressed', state.autoSave ? 'true' : 'false');
}

/**
 * 可选自动保存（默认关闭）：防抖后静默写盘。
 * 安全边界全部满足才写盘：开关开启、非转换预览、有句柄、非保存/渲染/编辑中、
 * 有实际改动、磁盘未分叉；且只在已有 readwrite 权限时写盘——绝不弹窗请求权限，
 * 绝不触发 downloadCopy() 下载框。
 */
const scheduleAutoSave = debounce(async () => {
  if (!state.autoSave) return;
  if (state.isConvertedPreview || !state.currentFileHandle) return;
  if (state.saving || state.rendering || state.editBlock) return;
  if (state.rawText === state.savedText) return;
  if (state.diskDiverged) {
    setStatus('磁盘文件已被外部修改，自动保存已暂停，请手动确认保存', 'warning');
    return;
  }
  try {
    if (await state.currentFileHandle.queryPermission({ mode: 'readwrite' }) !== 'granted') return;
  } catch (_) { return; }
  await writeCurrentFileToHandle({ silent: true });
}, CONFIG.AUTO_SAVE_DEBOUNCE_MS);

// editSession 依赖的 renderMarkdown / renderBlockOnly / performSearch /
// updateStatsIncremental / updateDirtyIndicator 均为函数声明（提升），此处可安全引用。
const editSession = createEditSession({
  state,
  DOM,
  virtualSource,
  renderMarkdown: (...args) => renderMarkdown(...args),
  renderBlockOnly: (...args) => renderBlockOnly(...args),
  updateStatsIncremental: (...args) => updateStatsIncremental(...args),
  updateDirtyIndicator: () => updateDirtyIndicator(),
  setStatus: (...args) => setStatus(...args),
  performSearch: (...args) => performSearch(...args),
  onAfterFinish: (info) => {
    mermaidCtl.maybeRerenderMermaidForTheme();
    if (!info?.changed) return;
    if (info.kind === 'delete') {
      // 删块靠撤销兜底，必须让用户看到可撤销提示；自动保存时不附加未保存后缀
      const willAutoSave = autoSaveWillRun();
      setStatus(
        willAutoSave
          ? '已删除块（Ctrl+Z 可撤销）'
          : '已删除块（Ctrl+Z 可撤销） · 尚未保存到文件（Ctrl+S 或点「保存」）',
        willAutoSave ? 'info' : 'warning',
      );
      if (willAutoSave) scheduleAutoSave();
      return;
    }
    if (autoSaveWillRun()) {
      scheduleAutoSave();
    } else if (info.kind === 'finish') {
      // 提交产生了改动但不会自动写盘：退出编辑时提醒，别让用户以为已保存
      setStatus('已提交改动 · 尚未保存到文件（Ctrl+S 或点「保存」）', 'warning');
    }
  },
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
    if (state.rendering || state.editBlock) {
      mermaidCtl.markThemeDirty();
    } else {
      await mermaidCtl.renderMermaidBlocks(true);
    }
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
  // 未保存保护：校验通过后、拆旧 watcher / 丢弃编辑会话之前先确认，取消则原文档毫发无损
  const editDirty = Boolean(state.editBlock) && editSession.getInlineEditor?.()?.getValue() !== state.editOriginal;
  if (state.currentFileName && !state.isConvertedPreview
      && (state.rawText !== state.savedText || state.diskDiverged || editDirty)) {
    if (!window.confirm('当前文件有未保存改动，打开新文件将丢失这些改动，确定继续吗？')) return;
  }
  // 校验通过后才收尾旧编辑会话、拆旧 watcher（同时取消挂起的重载 debounce），开启新加载世代
  if (state.editBlock) editSession.discardEditSession();
  teardownFileWatcher();
  // 仅记录浏览器可提供的相对路径（webkitRelativePath 非空时），否则退回文件名；
  // 浏览器出于隐私不暴露本地绝对路径，此处不伪造绝对路径。
  state.currentFilePath = file.webkitRelativePath || file.name;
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
      state.undoStack = []; state.redoStack = []; editSession.updateUndoRedoUI();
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
  // anydoc-loader 按需动态加载：纯 Markdown 场景不拉取 6.4 MB wasm
  let describeAnyDocError = null;
  try {
    const { convertToMarkdown, isAnyDocEngineReady, formatForFileName, describeAnyDocError: describeError } = await import('./anydoc-loader.js');
    describeAnyDocError = describeError;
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
    state.undoStack = []; state.redoStack = []; editSession.updateUndoRedoUI();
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
    // 动态 import 失败时 describeAnyDocError 尚未加载，做安全降级
    setStatus(describeAnyDocError ? describeAnyDocError(e) : '文档转换失败: ' + ((e && e.message) || '未知错误'), 'error', { persist: true });
  } finally {
    if (phaseTimer) { clearInterval(phaseTimer); phaseTimer = null; }
    if (gen === loadGeneration) setProgress(false);
  }
}

function teardownFileWatcher() {
  scheduleAutoSave.cancel?.();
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

let renderGeneration = 0;    // renderMarkdown 重入保护
let loadGeneration = 0;      // 文件加载/转换世代锁（防止过期异步任务回写新文档）

function countCharsOf(text) {
  return String(text).replace(/\s+/g, '').length;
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

/**
 * 共享写盘 helper：手动保存与自动保存共用。
 * @param {{ silent?: boolean }} opts silent 时绝不请求权限、绝不下载副本（自动保存）
 * @returns {Promise<boolean>} 是否成功写盘
 */
async function writeCurrentFileToHandle({ silent = false } = {}) {
  const handle = state.currentFileHandle;
  if (!handle || state.saving) return false;
  // 写盘前定格要保存的文本：await 期间用户可能继续输入，savedText 只能对应实际写盘内容
  const textToSave = state.rawText;
  state.saving = true;
  try {
    const perm = await handle.queryPermission({ mode: 'readwrite' });
    if (perm !== 'granted') {
      if (silent) return false; // 自动保存绝不弹窗请求权限
      const req = await handle.requestPermission({ mode: 'readwrite' });
      if (req !== 'granted') {
        setStatus('没有写入权限，已改为下载副本', 'warning');
        downloadCopy();
        return false;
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
    setStatus(silent
      ? `已自动保存 · ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`
      : `已保存 · ${new Date().toLocaleTimeString('zh-CN')}`, 'success');
    return true;
  } catch (err) {
    console.error('保存失败:', err);
    if (!silent) setStatus('保存失败: ' + (err?.message || '未知错误'), 'error');
    return false;
  } finally {
    state.saving = false;
  }
}

async function saveCurrentFile() {
  if (!state.currentFileName) return;
  if (state.isConvertedPreview) {
    setStatus('转换预览为只读，不能保存', 'info');
    return;
  }
  // 先结束进行中的编辑会话：把 textarea 终值（含防抖窗口内的最后输入）应用进 rawText，
  // 否则 Ctrl+S 会保存/下载旧文本，丢掉最后几次 keystroke。
  if (state.editBlock) editSession.finishBlockEdit({ cancelled: false });
  if (!state.currentFileHandle) {
    downloadCopy();
    return;
  }
  if (state.rawText === state.savedText && !state.diskDiverged) {
    setStatus('没有需要保存的改动', 'info');
    return;
  }
  await writeCurrentFileToHandle({ silent: false });
}

async function toggleAutoSave() {
  if (state.autoSave) {
    state.autoSave = false;
    try { localStorage.setItem(CONFIG.AUTO_SAVE_STORAGE_KEY, '0'); } catch (_) { /* 忽略存储失败 */ }
    scheduleAutoSave.cancel?.();
    updateAutoSaveUI();
    setStatus('自动保存已关闭', 'info');
    return;
  }
  if (state.currentFileHandle && !state.isConvertedPreview) {
    try {
      let perm = await state.currentFileHandle.queryPermission({ mode: 'readwrite' });
      if (perm !== 'granted') perm = await state.currentFileHandle.requestPermission({ mode: 'readwrite' });
      if (perm !== 'granted') {
        setStatus('未获得文件写入权限，自动保存未开启', 'warning');
        return; // 保持关闭，不写偏好
      }
    } catch (_) {
      setStatus('未获得文件写入权限，自动保存未开启', 'warning');
      return;
    }
  }
  state.autoSave = true;
  try { localStorage.setItem(CONFIG.AUTO_SAVE_STORAGE_KEY, '1'); } catch (_) { /* 忽略存储失败 */ }
  updateAutoSaveUI();
  if (!state.currentFileHandle || state.isConvertedPreview) {
    setStatus('当前文件无写入句柄，打开支持写入的文件后将自动生效', 'warning');
  } else if (state.rawText !== state.savedText && !state.diskDiverged) {
    scheduleAutoSave();
  } else {
    setStatus('自动保存已开启', 'success');
  }
}

/** 同步 #fileName 的悬停提示：优先相对路径，否则完整文件名（含转换预览后缀） */
function syncFileNameTitle() {
  const suffix = state.isConvertedPreview ? '（转换预览）' : '';
  DOM.fileName.title = state.currentFilePath
    ? state.currentFilePath + suffix
    : (state.currentFileName ? state.currentFileName + suffix : '');
}

/** 标题与文件名旁的未保存标记 + 保存按钮状态 */
function updateDirtyIndicator() {
  const dirty = Boolean(state.currentFileName) && !state.isConvertedPreview
    && (state.rawText !== state.savedText || state.diskDiverged);
  const base = state.currentFileName || '';
  document.title = dirty ? `● ${base}` : base;
  DOM.fileName.textContent = base
    ? base + (state.isConvertedPreview ? '（转换预览）' : '')
    : '未选择文件';
  syncFileNameTitle();
  if (DOM.dirtyBadge) DOM.dirtyBadge.hidden = !dirty;
  if (!DOM.saveBtn) return;
  if (!state.currentFileName || state.isConvertedPreview) {
    DOM.saveBtn.disabled = true;
    DOM.saveBtn.textContent = '💾 保存';
    DOM.saveBtn.classList.remove('is-dirty');
    DOM.saveBtn.title = state.isConvertedPreview ? '转换预览为只读，不能保存' : '打开文件后才能保存';
  } else if (state.currentFileHandle) {
    DOM.saveBtn.textContent = '💾 保存';
    DOM.saveBtn.disabled = !dirty;
    DOM.saveBtn.classList.toggle('is-dirty', dirty);
    DOM.saveBtn.title = dirty ? '有未保存改动 · 点击保存 (Ctrl+S)' : '没有未保存改动';
  } else {
    // 无句柄（普通 <input> / 无句柄拖拽）：随时可下载副本，有改动时仍亮起
    DOM.saveBtn.textContent = '💾 另存';
    DOM.saveBtn.disabled = false;
    DOM.saveBtn.classList.toggle('is-dirty', dirty);
    DOM.saveBtn.title = '无文件句柄 · 点击下载副本 (Ctrl+S)';
  }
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
  renderKaTeX(next, raw);
  addCopyCodeButtons(next);
  setupImageLightbox(next);
  decorateExternalLinks(next);
  generateToc(DOM.content, DOM.tocItems);
  return true;
}












const reloadFileDebounced = debounce(async (file) => {
  if (!file) return;
  // 重载前收尾进行中的编辑会话，避免防抖窗口内的输入被静默丢弃；并复查脏状态
  if (state.editBlock) editSession.finishBlockEdit({ cancelled: false });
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
    state.undoStack = []; state.redoStack = []; editSession.updateUndoRedoUI();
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

function renderKaTeXNow(root) {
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

/**
 * 渲染公式：无分隔符时不加载 KaTeX；已就绪则同步渲染，
 * 否则按需加载后补渲染（加载期间节点已脱离 DOM 则放弃）。
 * @param {Element} [root]
 * @param {string} [sourceText] 判定是否含公式的原文（默认当前全文）
 * @returns {Promise<void>}
 */
async function renderKaTeX(root = DOM.content, sourceText = state.rawText) {
  if (!hasMathDelimiters(sourceText)) return;
  if (libReady.katex && typeof renderMathInElement !== 'undefined') {
    renderKaTeXNow(root);
    return;
  }
  const ok = await ensureKaTeX();
  if (!ok || !root.isConnected) return;
  renderKaTeXNow(root);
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

    if (img.dataset.lightboxBound === '1') return;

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
    img.dataset.lightboxBound = '1';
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
  if (state.editBlock) editSession.discardEditSession();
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
    syncFileNameTitle();

    decorateExternalLinks();

    if (libReady.hljs) {
      DOM.content.querySelectorAll('pre code').forEach((block) => {
        const lang = Array.from(block.classList).find((c) => c.startsWith('language-'))?.replace('language-', '');
        if (lang && hljs.getLanguage(lang)) {
          try { hljs.highlightElement(block); } catch (_) { /* ignore */ }
        }
      });
    }

    await renderKaTeX(DOM.content, text);

    if (DOM.content.querySelector('pre code.language-mermaid')) {
      await mermaidCtl.renderMermaidBlocks();
    }

    // 重入保护：mermaid 异步期间若又开了编辑会话/又触发新渲染/文本已变，放弃本次收尾，
    // 避免用旧快照覆盖正在编辑的视图与统计。
    if (gen !== renderGeneration || state.editBlock || state.rawText !== textAtStart) return;

    virtualSource.setLines(text);
    // 渲染时一步完成块缓存与元素绑定，编辑阶段直接复用（不再清空块表）
    markRenderElements();
    generateToc(DOM.content, DOM.tocItems);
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
      const missing = Object.entries(libReady).filter(([k, r]) => !r && k !== 'mermaid' && k !== 'katex').map(([n]) => n);
      if (missing.length) setStatus(`渲染完成（部分功能受限: ${missing.join(', ')}）`, 'warning');
      else setStatus('渲染完成', 'success');
    }
    updateDirtyIndicator();
  } catch (e) {
    setStatus('渲染失败: ' + e.message, 'error');
    console.error(e);
  } finally {
    if (gen === renderGeneration) {
      state.rendering = false;
      showLoading(false);
      // 本次渲染已收尾（gen 仍为当前世代）：补跑主题脏标记
      mermaidCtl.maybeRerenderMermaidForTheme();
    }
  }
}

/** 按需动态加载 export.js 再导出（首屏不加载导出模块） */
async function triggerExportHTML() {
  const { exportHTML } = await import('./export.js');
  return exportHTML({ state, contentEl: DOM.content, hasDomPurify: libReady.dompurify, finishEdit: (...a) => editSession.finishBlockEdit(...a), renderMarkdown: (...a) => renderMarkdown(...a), setStatus: (...a) => setStatus(...a), trustedContainers: trustedMermaidContainers });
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
    const block = editSession.ensureBlocks()[idx];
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
    editSession.enterBlockEdit(block);
  });

  const scrollSourceLineToRender = (lineNum) => {
    if (!Number.isFinite(lineNum)) return;
    const mapping = findMappingForSourceLine(state.lineMappings, lineNum);
    if (mapping) syncCtl.withSyncDisabled(() => scrollRenderToMapping(mapping, lineNum));
  };
  /**
   * 以稳定的 data-line（原始逻辑行）为锚点；编辑中先同步收尾，避免 blur setTimeout 竞态。
   * finishBlockEdit 前记录旧编辑块跨度，提交后若目标位于旧块之后，
   * 按“新块行数 − 旧块行数”平移目标行号（块表已失效时按整篇行数差平移，覆盖删除情形）。
   * 触发整篇重渲染（state.rendering）时返回 null，调用方直接放弃旧行号操作。
   */
  const resolveSourceLineTarget = (lineDiv) => {
    const rawLine = parseInt(lineDiv.dataset.line, 10);
    if (!Number.isFinite(rawLine)) return null;
    if (!state.editBlock) return rawLine;
    const oldBlock = state.editBlock;
    const oldSpan = oldBlock.lineEnd - oldBlock.lineStart + 1;
    const oldIndex = state.blocks.indexOf(oldBlock);
    const totalBefore = state.rawText.split('\n').length;
    editSession.finishBlockEdit({ cancelled: false });
    if (state.rendering) return null;
    if (rawLine <= oldBlock.lineEnd) return rawLine;
    const newBlock = oldIndex >= 0 ? state.blocks[oldIndex] : null;
    if (newBlock && newBlock.lineStart === oldBlock.lineStart) {
      return rawLine + ((newBlock.lineEnd - newBlock.lineStart + 1) - oldSpan);
    }
    // 旧块被删除/拆分导致块表失效：仅本次编辑改变文档，按整篇行数差平移
    return rawLine + (state.rawText.split('\n').length - totalBefore);
  };
  DOM.sourceCode.addEventListener('click', (e) => {
    const lineDiv = e.target.closest('.source-line');
    if (!lineDiv) return;
    const lineNum = resolveSourceLineTarget(lineDiv);
    if (state.rendering || !Number.isFinite(lineNum)) return;
    scrollSourceLineToRender(lineNum);
  });
  DOM.sourceCode.addEventListener('dblclick', (e) => {
    let lineDiv = e.target.closest('.source-line');
    if (!lineDiv) return;
    if (!lineDiv.isConnected) {
      // 首次 click 的收尾已重绘行列表，旧节点被 detach：按 data-line 重新查询
      const fresh = DOM.sourceCode.querySelector(`.source-line[data-line="${lineDiv.dataset.line}"]`);
      if (!fresh) return;
      lineDiv = fresh;
    }
    const lineNum = resolveSourceLineTarget(lineDiv);
    if (state.rendering || !Number.isFinite(lineNum)) return;
    const block = blockAtLine(editSession.ensureBlocks(), lineNum);
    if (block && block.editable && !state.isConvertedPreview) {
      e.preventDefault();
      editSession.enterBlockEdit(block);
      return;
    }
    scrollSourceLineToRender(lineNum);
  });

  document.addEventListener('click', (e) => {
    const tocItem = e.target.closest?.('.toc-item');
    if (!tocItem) return;
    e.preventDefault();
    scrollToAnchorTarget(tocItem.getAttribute('href') || '');
  });

  DOM.saveBtn?.addEventListener('click', () => saveCurrentFile());
  DOM.autoSaveBtn?.addEventListener('click', () => toggleAutoSave());

  DOM.undoBtn.addEventListener('click', () => editSession.undoBlockEdit());
  DOM.redoBtn.addEventListener('click', () => editSession.redoBlockEdit());
  DOM.historyBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (editSession.isHistoryMenuOpen()) editSession.closeHistoryMenu(); else editSession.openHistoryMenu();
  });
  DOM.historyMenu.addEventListener('click', (e) => {
    const item = e.target.closest('.history-item');
    if (!item) return;
    const steps = Number(item.dataset.steps) || 1;
    if (item.dataset.kind === 'undo') editSession.jumpUndo(steps); else editSession.jumpRedo(steps);
    editSession.closeHistoryMenu();
  });
  document.addEventListener('click', (e) => {
    if (editSession.isHistoryMenuOpen() && !DOM.historyMenu.contains(e.target) && !DOM.historyBtn.contains(e.target)) {
      editSession.closeHistoryMenu();
    }
  });

  DOM.copyBtn.addEventListener('click', () => {
    if (!state.rawText) { setStatus('没有可复制的内容', 'warning'); return; }
    // 复制前收尾编辑会话，确保复制的是含最后输入的源码
    if (state.editBlock) editSession.finishBlockEdit({ cancelled: false });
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
    await triggerExportHTML();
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
    // Mermaid 全屏灯箱优先：Esc 关闭、+ / − 缩放、0 重置为适应（关闭后恢复焦点在 mermaid.js 内处理）
    if (mermaidCtl.handleMermaidLightboxKey(e)) return;
    if (editSession.isHistoryMenuOpen() && e.key === 'Escape') {
      editSession.closeHistoryMenu();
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
        editSession.undoBlockEdit();
        return;
      }
      if ((e.key.toLowerCase() === 'z' && e.shiftKey) || e.key.toLowerCase() === 'y') {
        if (state.editBlock) return; // 编辑态内保持原生文本重做
        e.preventDefault();
        editSession.redoBlockEdit();
        return;
      }
      if (e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (e.shiftKey) triggerExportHTML();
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
    const editingDirty = state.editBlock && editSession.getInlineEditor()
      && editSession.getInlineEditor().getValue() !== state.editOriginal;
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
  if (DOM.appVersion) DOM.appVersion.textContent = 'v' + CONFIG.APP_VERSION;
  console.info('[markpane v' + CONFIG.APP_VERSION + '] initialized');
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
  // 恢复自动保存偏好（无句柄时仍显示偏好，开启后打开可写文件即生效）
  try { state.autoSave = localStorage.getItem(CONFIG.AUTO_SAVE_STORAGE_KEY) === '1'; } catch (_) { state.autoSave = false; }
  updateAutoSaveUI();
  updateDirtyIndicator();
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
}

init();
