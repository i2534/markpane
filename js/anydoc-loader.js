/**
 * AnyDoc 转换封装（懒加载 + Worker 化）
 *
 * 用 module worker 加载 anydoc wasm，在主线程外把 docx/pdf/pptx 等
 * 转换为 Markdown。Worker 常驻复用，首次初始化后转换秒开。
 *
 * 进度：worker 的 toMarkdownBytes 是同步调用，无法中途发心跳，
 * 因此模块只转发 worker 的「阶段事件」（engine/convert），
 * 转换中的已耗时计时由调用方（app.js）自行完成。
 */

const WORKER_URL = 'vendor/anydoc/anydoc-worker.js';

let workerPromise = null;
let seq = 0;
const pending = new Map();

/** 引擎（wasm）是否已完成加载/编译；true 后转换无需「加载文档引擎」等待 */
let readyState = false;

/** 无内容签名、必须按扩展名显式指定格式的类型 */
const EXPLICIT_FORMATS = { '.csv': 'csv' };

/**
 * 根据文件名推导 AnyDoc 需要的显式 format；无签名格式（CSV）必须显式传入，
 * 其他格式返回 undefined 交由 AnyDoc 按内容自动检测。
 * @param {string} name
 * @returns {string|undefined}
 */
export function formatForFileName(name) {
  const m = /\.([^.\\/]+)$/.exec(String(name ?? ''));
  if (!m) return undefined;
  return EXPLICIT_FORMATS['.' + m[1].toLowerCase()];
}

/**
 * 把 AnyDoc 0.2.5 的结构化错误码转换为面向用户的中文提示。
 * @param {{code?: string, message?: string, pages?: number[]}} err
 * @returns {string}
 */
export function describeAnyDocError(err) {
  switch (err && err.code) {
    case 'encrypted':
      return '文档已加密或受密码保护，无法转换';
    case 'unsupported':
      return '不支持的文件格式，或文档内容无法识别';
    case 'malformed':
      return '文档结构损坏，无法解析';
    case 'resourceLimit':
      return '文档超出安全限制（如解压体积过大或嵌套过深），无法转换';
    case 'missingPart':
      return '文档缺少必要组成部分，无法转换';
    case 'needsOcr': {
      const list = Array.isArray(err.pages) ? err.pages : [];
      const shown = list.slice(0, 5).join('、');
      const more = list.length > 5 ? '等' : '';
      const pageInfo = shown ? `（第 ${shown} 页${more}）` : '';
      return `文档为扫描件或纯图片 PDF，需要 OCR 才能提取文本${pageInfo}`;
    }
    default:
      return '文档转换失败: ' + ((err && err.message) || '未知错误');
  }
}

/** 引擎是否已就绪（预热完成或转换阶段进入 convert） */
export function isAnyDocEngineReady() {
  return readyState;
}

/** 获取（或创建）常驻转换 Worker */
export function getAnyDocWorker() {
  if (workerPromise) return workerPromise;
  workerPromise = new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker(WORKER_URL, { type: 'module' });
    } catch (e) {
      reject(new Error('AnyDoc Worker 创建失败: ' + e.message));
      return;
    }
    worker.onerror = (e) => {
      // 致命错误：清空所有挂起请求
      const err = new Error('AnyDoc Worker 加载失败: ' + (e.message || '未知错误'));
      pending.forEach(({ reject: r }) => r(err));
      pending.clear();
      workerPromise = null;
      readyState = false;
      reject(err);
    };
    worker.onmessage = (e) => {
      const d = e.data || {};
      // 预热完成
      if (d.type === 'ready') {
        readyState = true;
        return;
      }
      // 阶段事件（engine / convert）
      if (d.type === 'phase') {
        if (d.phase === 'convert') readyState = true;
        const h = pending.get(d.id);
        if (h && typeof h.onPhase === 'function') h.onPhase(d);
        return;
      }
      const { id, ok, md, error, code, pages, pageCount } = d;
      const h = pending.get(id);
      if (!h) return;
      pending.delete(id);
      if (ok) {
        h.resolve(md);
      } else {
        const err = new Error(error || 'AnyDoc 转换失败');
        if (code) err.code = code;
        if (Array.isArray(pages)) err.pages = pages;
        if (pageCount) err.pageCount = pageCount;
        h.reject(err);
      }
    };
    resolve(worker);
  });
  return workerPromise;
}

/** 终止并丢弃 Worker（一般无需调用） */
export function destroyAnyDocWorker() {
  if (workerPromise) {
    workerPromise.then((w) => {
      try { w.terminate(); } catch (_) { /* ignore */ }
    }).catch(() => {});
  }
  workerPromise = null;
  pending.clear();
  readyState = false;
}

/**
 * 预热：提前创建 Worker 并加载/编译 wasm。
 * 页面空闲时调用，首次打开 Office/PDF 时免去引擎等待。
 * 失败静默，不影响后续正常转换。
 */
export async function warmUpAnyDoc() {
  try {
    const worker = await getAnyDocWorker();
    worker.postMessage({ type: 'warmup' });
  } catch (_) { /* 预热失败静默 */ }
}

/**
 * 把文档字节转换为 Markdown。
 * @param {Uint8Array} bytes 文件字节
 * @param {string} [format] 可选：显式指定格式（如 'csv'）；不传则自动检测
 * @param {object} [opts]
 * @param {(phase: {phase: 'engine' | 'convert'}) => void} [opts.onPhase] 阶段事件回调
 * @returns {Promise<string>} Markdown 文本
 */
export async function convertToMarkdown(bytes, format, opts = {}) {
  const worker = await getAnyDocWorker();
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject, onPhase: opts.onPhase });
    worker.postMessage({ id, bytes, format: format || undefined }, [bytes.buffer]);
  });
}
