import { libReady, ensureMermaid } from './deps.js';

export const MERMAID_BLOCKED_TAGS = new Set([
  'script', 'iframe', 'object', 'embed', 'form', 'base', 'meta', 'link',
  'set', 'animate', 'animatetransform', 'animatemotion', 'animatecolor', 'discard', 'mpath',
]);
const MERMAID_URL_ATTRS = new Set(['href', 'xlink:href', 'src', 'action', 'formaction', 'data']);

/** 是否为 Mermaid SVG 清理时应移除的危险标签（大小写不敏感） */
export function isBlockedMermaidTag(tagName) {
  return MERMAID_BLOCKED_TAGS.has(String(tagName ?? '').toLowerCase());
}

/**
 * URL 属性是否安全：先剥离控制字符与空白再校验协议，
 * 仅放行 http(s):、mailto: 与相对/锚点地址（无协议），
 * 拒绝 javascript:/vbscript:/data:/blob: 等。
 */
export function isSafeMermaidUrl(attrValue) {
  const cleanVal = String(attrValue ?? '').replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
  if (!cleanVal.includes(':')) return true;
  return /^(https?:|mailto:)/.test(cleanVal);
}

/**
 * 在原文里找第 n（1-based）个 mermaid 围栏所在行号，用于把图块行号换算成文档行号。
 * @param {string} rawText
 * @param {number} index
 * @returns {number} 行号；找不到返回 0
 */
export function findMermaidFenceLine(rawText, index) {
  if (!index) return 0;
  const lines = String(rawText ?? '').split('\n');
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
 * mermaid 生成的 SVG 单独做最小清理，不走 DOMPurify：
 * DOMPurify 在 SVG 命名空间下会删掉 foreignObject 内的 HTML 标签，图上的文字会整块丢失。
 * 净化规则：移除危险标签/事件属性/srcdoc；URL 属性先剥离控制字符与空白再校验协议，
 * 仅放行 http(s)、mailto 与相对/锚点地址，拒绝 javascript:/vbscript:/data:/blob: 等。
 */
export function sanitizeMermaidSvg(svgHtml) {
  const tpl = document.createElement('template');
  tpl.innerHTML = svgHtml;
  tpl.content.querySelectorAll('*').forEach((el) => {
    if (isBlockedMermaidTag(el.localName)) {
      el.remove();
      return;
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || name === 'srcdoc') {
        el.removeAttribute(attr.name);
      } else if (MERMAID_URL_ATTRS.has(name)) {
        if (!isSafeMermaidUrl(attr.value)) {
          el.removeAttribute(attr.name);
        }
      }
    }
  });
  return tpl.content.firstElementChild ? tpl.innerHTML : '';
}

/** 可信 Mermaid 容器（导出时仅回填这些） */
export const trustedMermaidContainers = new WeakSet();

/**
 * 渲染 Mermaid 语法错误：不猜、不改写用户内容，只把定位信息摊开——
 * 原始报错 + 出错行（图块行号 / 文档行号）+ 常见原因与建议写法 + 完整图块源码。
 * @param {HTMLElement} pre 承载图块的 <pre>
 * @param {string} source 图块原文
 * @param {unknown} error mermaid 抛出的错误
 * @param {number} [fenceLine] 图块围栏所在文档行号
 * @param {Function} [setStatus]
 */
export function renderMermaidError(pre, source, error, fenceLine = 0, setStatus = () => {}) {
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

export function createMermaidController({ getState, contentEl, setStatus = () => {} }) {
  let mermaidGeneration = 0; // renderMermaidBlocks 独立世代锁（不复用 renderGeneration）
  let mermaidThemeDirty = false; // 主题切换发生在渲染/编辑中时待补跑标记

  /** 主题脏标记补跑：仅在无渲染/无编辑且已有文本与 mermaid 就绪时执行 */
  function maybeRerenderMermaidForTheme() {
    const state = getState();
    if (mermaidThemeDirty && !state.rendering && !state.editBlock && state.rawText && libReady.mermaid) {
      renderMermaidBlocks(true);
    }
  }

  function markThemeDirty() {
    mermaidThemeDirty = true;
  }

  async function renderMermaidBlocks(force = false) {
    const myGen = ++mermaidGeneration;
    const state = getState();
    const isDark = state.isDark; // 主题快照：批次期间主题变化不影响本批
    const ok = await ensureMermaid();
    if (myGen !== mermaidGeneration) return;
    if (!ok || !globalThis.mermaid?.render) return;

    if (force) {
      contentEl.querySelectorAll('pre.mermaid-rendered').forEach((pre) => {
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

    const blocks = contentEl.querySelectorAll('pre code.language-mermaid');
    if (!blocks.length) return;

    // 批次开始时按主题快照初始化一次（deps.js 不再提前初始化）
    globalThis.mermaid.initialize({
      startOnLoad: false,
      theme: isDark ? 'dark' : 'default',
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
        const { svg } = await globalThis.mermaid.render(graphId, text);
        if (myGen !== mermaidGeneration) return;
        if (!pre.isConnected) continue;
        pre.classList.add('mermaid-rendered');
        pre.innerHTML = '';
        const container = document.createElement('div');
        container.className = 'mermaid-container';
        container.innerHTML = sanitizeMermaidSvg(svg);
        trustedMermaidContainers.add(container); // 仅此类容器在导出时按原样回填
        pre.appendChild(container);
      } catch (e) {
        if (myGen !== mermaidGeneration) return;
        if (!pre.isConnected) continue;
        console.warn('Mermaid 渲染失败:', e);
        pre.classList.add('mermaid-rendered');
        // 兜底：旧版本/未生效的 suppressErrorRendering 会留下 #d<graphId> 错误图，直接移除
        document.getElementById('d' + graphId)?.remove();
        document.getElementById(graphId)?.remove();
        renderMermaidError(pre, text, e, findMermaidFenceLine(getState().rawText, blockIndex), setStatus);
      }
    }
    if (myGen === mermaidGeneration) mermaidThemeDirty = false;
  }

  return {
    renderMermaidBlocks,
    maybeRerenderMermaidForTheme,
    markThemeDirty,
    get mermaidThemeDirty() { return mermaidThemeDirty; },
  };
}
