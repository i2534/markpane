import { CONFIG } from './config.js';
import { escapeHtml } from './utils.js';
import { sanitizeMermaidSvg } from './mermaid.js';

/** 导出页主题变量：跟随导出时的应用主题（浅色 / 暗色） */
const EXPORT_THEME_VARS = {
  light: ':root { color-scheme: light; --bg: #fff; --text: #333; --border: #eee; --code-bg: #f6f8fa; --link: #1a73e8; --quote-bg: #f8f9fa; --quote-text: #555; --cell-border: #e0e0e0; --th-bg: #f6f8fa; }',
  dark: ':root { color-scheme: dark; --bg: #1a1a2e; --text: #e0e0e0; --border: #2a2a4a; --code-bg: #1c2333; --link: #4a9eff; --quote-bg: #1c2333; --quote-text: #aaa; --cell-border: #2a2a4a; --th-bg: #1c2333; }',
};

export function getExportableHtml({ contentEl, rawText, hasDomPurify, trustedContainers }) {
  // 可信标记必须在 cloneNode 之前从原 DOM 读取：克隆节点是全新对象，WeakSet.has(clone) 恒为 false
  const origContainers = Array.from(contentEl.querySelectorAll('.mermaid-container'));
  const trustedFlags = origContainers.map((el) => trustedContainers.has(el));
  const clone = contentEl.cloneNode(true);
  // 清理仅预览才需要的交互控件，避免导出页出现裸露且点击无效的按钮
  clone.querySelectorAll('.copy-code-btn, .img-toolbar, .mermaid-error-copy, .mermaid-toolbar').forEach((el) => el.remove());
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
    // 1:1 模式的内联原始宽高在静态导出页会溢出：克隆中恢复适应样式（容器 overflow-x:auto 兜底横向滚动）
    if (el.classList.contains('mermaid-actual')) {
      el.classList.remove('mermaid-actual');
      el.classList.add('mermaid-fit');
      const svg = el.querySelector('svg');
      if (svg) { svg.style.maxWidth = '100%'; svg.style.width = ''; svg.style.height = 'auto'; }
    }
    mermaidSvgs.push({ index: i, svgHtml: el.outerHTML });
    const slot = document.createElement('div');
    slot.className = 'mermaid-slot';
    slot.dataset.mermaidSlot = `${nonce}-${i}`;
    el.replaceWith(slot);
  });

  if (!hasDomPurify) {
    return `<pre style="white-space:pre-wrap;">${escapeHtml(rawText)}</pre>`;
  }
  const html = globalThis.DOMPurify.sanitize(clone.innerHTML, {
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

export async function exportHTML({ state, contentEl, hasDomPurify, finishEdit, renderMarkdown, setStatus, trustedContainers }) {
  if (state.rendering) { setStatus('渲染尚未完成，请稍后再导出', 'info'); return; }
  if (!state.rawText) { setStatus('没有可导出的内容', 'warning'); return; }
  // 导出前收尾编辑会话并整篇重建，确保导出的是含最后输入的最新预览
  if (state.editBlock) {
    finishEdit({ cancelled: false });
    await renderMarkdown(state.rawText, state.currentFileName, {});
  }
  const htmlContent = getExportableHtml({ contentEl, rawText: state.rawText, hasDomPurify, trustedContainers });
  const dark = state.isDark;
  let hljsCss = '';
  let katexCss = '';
  try {
    const [a, b] = await Promise.all([
      fetch(dark ? 'vendor/github-dark.min.css' : 'vendor/github.min.css').then((r) => (r.ok ? r.text() : '')),
      fetch('vendor/katex.min.css').then((r) => (r.ok ? r.text() : '')),
    ]);
    hljsCss = a;
    katexCss = b.replace(/url\(fonts\//g, `url(https://cdn.jsdelivr.net/npm/katex@${CONFIG.KATEX_VERSION}/dist/fonts/`);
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
.mermaid-container { text-align: center; margin: 14px 0; overflow-x: auto; }
.mermaid-container.mermaid-fit svg { max-width: 100%; height: auto; }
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
