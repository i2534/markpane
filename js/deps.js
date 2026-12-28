import { CONFIG } from './config.js';

/** 本地依赖加载状态（名称沿用历史字段） */
export const libReady = {
  marked: typeof marked !== 'undefined',
  hljs: typeof hljs !== 'undefined',
  mermaid: typeof mermaid !== 'undefined',
  katex: typeof renderMathInElement !== 'undefined',
  dompurify: typeof DOMPurify !== 'undefined',
};

Object.entries(libReady).forEach(([name, ready]) => {
  // mermaid / katex 均为按需懒加载，首屏未加载不打 warn
  if (!ready && name !== 'mermaid' && name !== 'katex') {
    console.warn(`⚠️ 依赖库未加载: ${name}`);
  }
});

if (libReady.marked) {
  marked.setOptions({ breaks: true, gfm: true });
}

let mermaidLoadPromise = null;

/** 按需加载 Mermaid（约 3.5MB，避免首屏阻塞） */
export function ensureMermaid() {
  if (libReady.mermaid && typeof mermaid !== 'undefined') {
    return Promise.resolve(true);
  }
  if (mermaidLoadPromise) return mermaidLoadPromise;

  mermaidLoadPromise = new Promise((resolve) => {
    function finish(ok) {
      if (ok && typeof mermaid !== 'undefined') {
        libReady.mermaid = true;
        // 不在此处 initialize：统一由 app.js 的 renderMermaidBlocks() 在批次开始时
        // 按当前主题快照初始化一次，避免双重初始化竞态
        resolve(true);
      } else {
        libReady.mermaid = false;
        mermaidLoadPromise = null; // 允许后续重试加载
        console.warn('⚠️ Mermaid 未加载，图表不渲染');
        resolve(false);
      }
    }

    if (typeof mermaid !== 'undefined') {
      finish(true);
      return;
    }

    const existing = document.querySelector('script[data-md-mermaid]');
    if (existing) {
      if (typeof mermaid !== 'undefined') {
        finish(true);
        return;
      }
      existing.addEventListener('load', () => finish(true));
      existing.addEventListener('error', () => finish(false));
      return;
    }
    const s = document.createElement('script');
    s.src = CONFIG.MERMAID_SRC;
    s.async = true;
    s.dataset.mdMermaid = '1';
    s.onload = () => finish(true);
    s.onerror = () => finish(false);
    document.head.appendChild(s);
  });
  return mermaidLoadPromise;
}

/**
 * 检测文本是否含数学公式分隔符（宁可略宽松也不漏真实公式）：
 * 成对的 `$...$` / `$$...$$`、或 `\(...\)` / `\[...\]`。
 * 单个孤立的货币符号（如 `$100`）不算。
 * @param {string} text
 * @returns {boolean}
 */
export function hasMathDelimiters(text) {
  if (!text || typeof text !== 'string') return false;
  // 转义的 \$ 不是分隔符，先剔除再判断
  const unescaped = text.replace(/\\\$/g, '');
  if (unescaped.includes('\\(') || unescaped.includes('\\[')) return true;
  // 块级 $$...$$
  if (/\$\$[\s\S]+?\$\$/.test(unescaped)) return true;
  // 行内 $...$：至少成对出现，内容非空且不跨行
  return /\$(?!\$)[^\$\n]+?\$(?!\$)/.test(unescaped);
}

let katexLoadPromise = null;

function loadScript(src) {
  return new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve(true);
    s.onerror = () => resolve(false);
    document.head.appendChild(s);
  });
}

/**
 * 按需加载 KaTeX（CSS + katex.min.js + auto-render.min.js）：
 * CSS 立即插入（去重），两个脚本顺序加载，保证 auto-render 执行时 katex 已就绪。
 * 失败时重置缓存，允许后续重试。
 * @returns {Promise<boolean>}
 */
export function ensureKaTeX() {
  if (libReady.katex && typeof renderMathInElement !== 'undefined') {
    return Promise.resolve(true);
  }
  if (katexLoadPromise) return katexLoadPromise;

  katexLoadPromise = (async () => {
    // CSS 与脚本加载并行发起，但脚本之间必须顺序执行
    if (!document.querySelector('link[data-md-katex-css]')) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = CONFIG.KATEX_CSS_SRC;
      link.dataset.mdKatexCss = '1';
      document.head.appendChild(link);
    }
    const jsOk = await loadScript(CONFIG.KATEX_JS_SRC);
    const autoOk = jsOk && (await loadScript(CONFIG.KATEX_AUTO_RENDER_SRC));
    if (autoOk && typeof renderMathInElement !== 'undefined') {
      libReady.katex = true;
      return true;
    }
    libReady.katex = false;
    katexLoadPromise = null; // 允许后续重试加载
    console.warn('⚠️ KaTeX 未加载，数学公式不渲染');
    return false;
  })();
  return katexLoadPromise;
}
