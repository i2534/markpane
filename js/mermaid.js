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
 * 解析 SVG 原始尺寸：优先 viewBox（"minX minY width height"），
 * 其次 width/height 属性（仅接受正数数值，含 "px" 后缀；% 等无法定长）。
 * 两者都无法得到正宽高时返回 null。
 * @returns {{width:number, height:number} | null}
 */
export function parseSvgDimensions(viewBox, widthAttr, heightAttr) {
  if (typeof viewBox === 'string' && viewBox.trim()) {
    const parts = viewBox.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n)) && parts[2] > 0 && parts[3] > 0) {
      return { width: parts[2], height: parts[3] };
    }
  }
  const parseLen = (v) => {
    if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : 0;
    const m = /^(\d+(?:\.\d+)?)\s*(?:px)?$/i.exec(String(v ?? '').trim());
    return m ? parseFloat(m[1]) : 0;
  };
  const width = parseLen(widthAttr);
  const height = parseLen(heightAttr);
  if (width > 0 && height > 0) return { width, height };
  return null;
}

const FLOWCHART_DIRECTION_FLIP = { TD: 'LR', TB: 'LR', LR: 'TD', BT: 'RL', RL: 'BT' };

/**
 * 把首条 flowchart/graph 声明的方向翻转一档（纯视图级操作，不改原文）：
 * 跳过前导空行、`%%` 注释行与 `%%{...}%%` 指令块后匹配首条声明，
 * TD/TB → LR、LR → TD、BT → RL、RL → BT；其余内容原样不动。
 * 非 flowchart/graph（如 sequenceDiagram / classDiagram）返回 null。
 */
export function flipFlowchartDirection(source) {
  if (typeof source !== 'string') return null;
  const lines = source.split('\n');
  let inDirective = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (inDirective) {
      if (trimmed.includes('%%')) inDirective = false;
      continue;
    }
    if (trimmed.startsWith('%%')) {
      // %%{ ... }%% 指令块：未在本行闭合则进入多行指令状态
      if (trimmed.startsWith('%%{') && !trimmed.slice(3).includes('%%')) inDirective = true;
      continue;
    }
    const m = /^(\s*(?:flowchart|graph)\s+)(TD|TB|BT|LR|RL)\b/i.exec(line);
    if (!m) return null;
    const flipped = FLOWCHART_DIRECTION_FLIP[m[2].toUpperCase()];
    lines[i] = line.replace(/^(\s*(?:flowchart|graph)\s+)(TD|TB|BT|LR|RL)\b/i, `$1${flipped}`);
    return lines.join('\n');
  }
  return null;
}

/** 按主题快照初始化 Mermaid（整批与单块重绘共用，避免重复配置漂移） */
function initializeMermaid(isDark) {
  globalThis.mermaid.initialize({
    startOnLoad: false,
    theme: isDark ? 'dark' : 'default',
    securityLevel: 'strict',
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif",
    flowchart: { useMaxWidth: true, htmlLabels: true, curve: 'basis', wrappingWidth: 140, nodeSpacing: 30, rankSpacing: 65 },
    // 关闭 mermaid 自带的错误图（否则失败时会往 body 里塞一个“Syntax error in text”覆盖界面）
    suppressErrorRendering: true,
  });
}

/** 灯箱缩放钳制：范围 0.2 – 4.0，非有限数回退 1 */
export function clampMermaidScale(scale, min = 0.2, max = 4) {
  if (!Number.isFinite(scale)) return 1;
  return Math.min(max, Math.max(min, scale));
}

/**
 * 把克隆 SVG 文本里的原图 id 作用域改写为灯箱克隆 id（纯函数，便于单测）。
 *
 * Mermaid 生成的 `<svg id="mermaid-xxx">` 内嵌 `<style>` 全部用 `#mermaid-xxx ...`
 * 作为作用域选择器；若克隆时直接删掉根 id，样式规则瞬间失效、连线 `<path>` 失去
 * `fill: none` 退化为默认黑色。故克隆时改用 `${origId}-lb` 并同步改写：
 *  - `#${origId}`（样式选择器、`url(#...)`、`href="#..."` 等引用）→ `#${cloneId}`
 *  - `id="..."/id='...'` 值以 origId 开头时把前缀换成 cloneId
 * 单遍全局替换（不重扫已替换文本）；单张 SVG 内全部 id 都派生自同一 graphId
 * （如 `${origId}_flowchart-v2-pointEnd`、`${origId}-arrow`），故前缀替换安全。
 * origId / cloneId 缺失或 text 非字符串时原样返回。
 */
export function rewriteClonedSvgIds(origId, cloneId, text) {
  if (!origId || !cloneId || typeof text !== 'string') return text;
  const escaped = String(origId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text
    .replace(new RegExp(`#${escaped}`, 'g'), `#${cloneId}`)
    .replace(new RegExp(`(\\bid\\s*=\\s*["'])${escaped}`, 'gi'), `$1${cloneId}`);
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

/** 读取 SVG 原始尺寸：viewBox / width-height 属性，兜底 getBBox() */
function getSvgNaturalDimensions(svg) {
  const dims = parseSvgDimensions(svg.getAttribute('viewBox'), svg.getAttribute('width'), svg.getAttribute('height'));
  if (dims) return dims;
  try {
    const box = svg.getBBox();
    if (box && box.width > 0 && box.height > 0) return { width: box.width, height: box.height };
  } catch (_) { /* getBBox 在未布局时可能抛错 */ }
  return null;
}

/** 应用 fit / actual 模式：切换类名并同步 SVG 内联尺寸限制，更新工具条激活态 */
function applyMermaidMode(container, mode) {
  const actual = mode === 'actual';
  container.classList.toggle('mermaid-actual', actual);
  container.classList.toggle('mermaid-fit', !actual);
  const svg = container.querySelector('svg');
  if (svg) {
    if (actual) {
      const w = parseFloat(container.dataset.naturalWidth);
      const h = parseFloat(container.dataset.naturalHeight);
      svg.style.maxWidth = 'none';
      svg.style.width = w > 0 ? `${w}px` : '';
      svg.style.height = h > 0 ? `${h}px` : '';
    } else {
      svg.style.maxWidth = '100%';
      svg.style.width = '';
      svg.style.height = 'auto';
    }
  }
  container.querySelectorAll('.mermaid-toolbar button[data-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  });
}

/** 注入右上角工具条（适应 / 1:1 / ⇄ 横竖（仅 flowchart）/ ⛶ 全屏）；按钮 stopPropagation 不触发预览同步滚动与双击编辑 */
function createMermaidToolbar(container, onFlip = null) {
  if (container.querySelector('.mermaid-toolbar')) return;
  const pre = container.parentElement;
  const bar = document.createElement('div');
  bar.className = 'mermaid-toolbar';
  const makeBtn = (label, mode, ariaLabel) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.dataset.mode = mode;
    btn.setAttribute('aria-label', ariaLabel);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (mode === 'fullscreen') openMermaidLightbox(container);
      else applyMermaidMode(container, mode);
    });
    return btn;
  };
  bar.append(
    makeBtn('适应', 'fit', '适应容器宽度'),
    makeBtn('1:1', 'actual', '按原始大小显示'),
  );
  // flowchart 才显示横竖切换（视图级翻转，不改 pre.dataset.mermaidSource 原文）
  const source = pre?.dataset.mermaidSource;
  if (source && onFlip && flipFlowchartDirection(source) !== null) {
    const flipped = pre.dataset.mermaidFlipped === '1';
    const flipBtn = document.createElement('button');
    flipBtn.type = 'button';
    flipBtn.textContent = '⇄ 横竖';
    flipBtn.dataset.flip = '1';
    flipBtn.classList.toggle('active', flipped);
    flipBtn.setAttribute('aria-label', flipped ? '已切换为横/竖向视图，点击恢复（不改源码）' : '切换横/竖向视图（不改源码）');
    flipBtn.title = flipped ? '已切换为横/竖向视图，点击恢复（不改源码）' : '切换横/竖向视图（不改源码）';
    flipBtn.addEventListener('click', (e) => { e.stopPropagation(); onFlip(pre); });
    bar.appendChild(flipBtn);
  }
  bar.appendChild(makeBtn('⛶ 全屏', 'fullscreen', '全屏查看图表'));
  container.prepend(bar);
}

/** 渲染成功后：记录原始尺寸、注入工具条、默认适应模式（1:1 由工具条手动切换） */
function enhanceMermaidContainer(container, onFlip = null) {
  const svg = container.querySelector('svg');
  if (!svg) return;
  const dims = getSvgNaturalDimensions(svg);
  if (dims) {
    container.dataset.naturalWidth = String(Math.round(dims.width));
    container.dataset.naturalHeight = String(Math.round(dims.height));
  }
  createMermaidToolbar(container, onFlip);
  applyMermaidMode(container, 'fit');
}

/* ---------- Mermaid 全屏缩放平移灯箱（独立于图片 #lightbox） ---------- */
const mermaidLightboxState = {
  bound: false, open: false, lastFocus: null,
  scale: 1, tx: 0, ty: 0, naturalWidth: 0, naturalHeight: 0,
  dragging: false, dragMoved: false, startX: 0, startY: 0, startTx: 0, startTy: 0,
};

function mermaidLightboxEls() {
  return {
    root: document.getElementById('mermaidLightbox'),
    stage: document.getElementById('mermaidStage'),
    canvas: document.getElementById('mermaidCanvas'),
    zoomLabel: document.getElementById('mermaidZoomLabel'),
    closeBtn: document.getElementById('mermaidLightboxClose'),
  };
}

function applyMermaidLightboxTransform() {
  const { canvas, zoomLabel } = mermaidLightboxEls();
  if (!canvas) return;
  canvas.style.transform = `translate(${mermaidLightboxState.tx}px, ${mermaidLightboxState.ty}px) scale(${mermaidLightboxState.scale})`;
  if (zoomLabel) zoomLabel.textContent = `${Math.round(mermaidLightboxState.scale * 100)}%`;
}

function fitMermaidLightbox() {
  const { stage } = mermaidLightboxEls();
  if (!stage || !mermaidLightboxState.naturalWidth || !mermaidLightboxState.naturalHeight) return;
  const scale = clampMermaidScale(Math.min(
    stage.clientWidth / mermaidLightboxState.naturalWidth,
    stage.clientHeight / mermaidLightboxState.naturalHeight,
    1,
  ));
  mermaidLightboxState.scale = scale;
  mermaidLightboxState.tx = (stage.clientWidth - mermaidLightboxState.naturalWidth * scale) / 2;
  mermaidLightboxState.ty = (stage.clientHeight - mermaidLightboxState.naturalHeight * scale) / 2;
  applyMermaidLightboxTransform();
}

/** 以视口点为支点缩放（滚轮/按钮均经此保持指针下内容不动） */
function zoomMermaidLightboxAt(clientX, clientY, factor) {
  const { stage } = mermaidLightboxEls();
  if (!stage) return;
  const rect = stage.getBoundingClientRect();
  const px = clientX - rect.left;
  const py = clientY - rect.top;
  const next = clampMermaidScale(mermaidLightboxState.scale * factor);
  const worldX = (px - mermaidLightboxState.tx) / mermaidLightboxState.scale;
  const worldY = (py - mermaidLightboxState.ty) / mermaidLightboxState.scale;
  mermaidLightboxState.tx = px - worldX * next;
  mermaidLightboxState.ty = py - worldY * next;
  mermaidLightboxState.scale = next;
  applyMermaidLightboxTransform();
}

function zoomMermaidLightboxCenter(factor) {
  const { stage } = mermaidLightboxEls();
  if (!stage) return;
  zoomMermaidLightboxAt(stage.getBoundingClientRect().left + stage.clientWidth / 2, stage.getBoundingClientRect().top + stage.clientHeight / 2, factor);
}

function bindMermaidLightboxOnce() {
  if (mermaidLightboxState.bound) return;
  const { root, stage, closeBtn } = mermaidLightboxEls();
  if (!root || !stage) return;
  mermaidLightboxState.bound = true;
  document.getElementById('mermaidZoomIn')?.addEventListener('click', (e) => { e.stopPropagation(); zoomMermaidLightboxCenter(1.25); });
  document.getElementById('mermaidZoomOut')?.addEventListener('click', (e) => { e.stopPropagation(); zoomMermaidLightboxCenter(1 / 1.25); });
  document.getElementById('mermaidZoomActual')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const { stage: s } = mermaidLightboxEls();
    if (!s) return;
    const rect = s.getBoundingClientRect();
    // 1:1 以视口中心为支点
    zoomMermaidLightboxAt(rect.left + s.clientWidth / 2, rect.top + s.clientHeight / 2, 1 / mermaidLightboxState.scale);
  });
  document.getElementById('mermaidZoomFit')?.addEventListener('click', (e) => { e.stopPropagation(); fitMermaidLightbox(); });
  closeBtn?.addEventListener('click', (e) => { e.stopPropagation(); closeMermaidLightbox(); });
  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoomMermaidLightboxAt(e.clientX, e.clientY, e.deltaY < 0 ? 1.1 : 1 / 1.1);
  }, { passive: false });
  stage.addEventListener('mousedown', (e) => {
    mermaidLightboxState.dragging = true;
    mermaidLightboxState.dragMoved = false;
    mermaidLightboxState.startX = e.clientX;
    mermaidLightboxState.startY = e.clientY;
    mermaidLightboxState.startTx = mermaidLightboxState.tx;
    mermaidLightboxState.startTy = mermaidLightboxState.ty;
    stage.classList.add('dragging');
  });
  window.addEventListener('mousemove', (e) => {
    if (!mermaidLightboxState.dragging) return;
    const dx = e.clientX - mermaidLightboxState.startX;
    const dy = e.clientY - mermaidLightboxState.startY;
    if (Math.abs(dx) + Math.abs(dy) > 4) mermaidLightboxState.dragMoved = true;
    mermaidLightboxState.tx = mermaidLightboxState.startTx + dx;
    mermaidLightboxState.ty = mermaidLightboxState.startTy + dy;
    applyMermaidLightboxTransform();
  });
  window.addEventListener('mouseup', () => {
    mermaidLightboxState.dragging = false;
    stage.classList.remove('dragging');
  });
  root.addEventListener('click', (e) => {
    if (e.target === stage && !mermaidLightboxState.dragMoved) closeMermaidLightbox();
  });
  window.addEventListener('resize', () => {
    if (mermaidLightboxState.open) fitMermaidLightbox();
  });
}

export function openMermaidLightbox(container) {
  const svg = container?.querySelector('svg');
  const { root, canvas, closeBtn } = mermaidLightboxEls();
  if (!svg || !root || !canvas) return;
  bindMermaidLightboxOnce();
  const w = parseFloat(container.dataset.naturalWidth || 0);
  const h = parseFloat(container.dataset.naturalHeight || 0);
  const clone = svg.cloneNode(true);
  // 不删根 id：Mermaid 内嵌 <style> 以 `#${origId}` 为作用域，删 id 会使样式全部失效
  // （连线 <path> 失去 fill: none 退化为黑色色块）。改用 `${origId}-lb` 并同步改写
  // 克隆内样式 / 子元素 id / marker、clip-path、filter、mask、href 等引用，避免与正文 SVG 冲突。
  const origId = svg.getAttribute('id');
  if (origId) {
    const cloneId = `${origId}-lb`;
    clone.setAttribute('id', cloneId);
    clone.querySelectorAll('style').forEach((style) => {
      style.textContent = rewriteClonedSvgIds(origId, cloneId, style.textContent);
    });
    const REF_ATTRS = new Set(['marker-end', 'marker-start', 'marker-mid', 'clip-path', 'filter', 'mask', 'href', 'xlink:href']);
    clone.querySelectorAll('*').forEach((el) => {
      const elId = el.getAttribute('id');
      if (elId && elId.startsWith(origId)) {
        el.setAttribute('id', cloneId + elId.slice(origId.length));
      }
      for (const attr of Array.from(el.attributes)) {
        if (REF_ATTRS.has(attr.name.toLowerCase())) {
          el.setAttribute(attr.name, rewriteClonedSvgIds(origId, cloneId, attr.value));
        }
      }
    });
  }
  clone.style.maxWidth = 'none';
  if (w > 0) clone.style.width = `${w}px`;
  if (h > 0) clone.style.height = `${h}px`;
  canvas.replaceChildren(clone);
  mermaidLightboxState.naturalWidth = w || svg.getBBox?.().width || 0;
  mermaidLightboxState.naturalHeight = h || svg.getBBox?.().height || 0;
  mermaidLightboxState.lastFocus = document.activeElement;
  mermaidLightboxState.open = true;
  root.classList.add('show');
  root.setAttribute('aria-hidden', 'false');
  fitMermaidLightbox();
  closeBtn?.focus();
}

export function closeMermaidLightbox() {
  const { root, canvas } = mermaidLightboxEls();
  if (!root || !mermaidLightboxState.open) return;
  mermaidLightboxState.open = false;
  root.classList.remove('show');
  root.setAttribute('aria-hidden', 'true');
  canvas?.replaceChildren(); // 顺手清空克隆节点，释放内存
  if (mermaidLightboxState.lastFocus?.focus) mermaidLightboxState.lastFocus.focus();
  mermaidLightboxState.lastFocus = null;
}

export function isMermaidLightboxOpen() {
  return mermaidLightboxState.open;
}

/** 全局 keydown 集成：Esc 关闭、+ / − 缩放、0 重置为适应。处理过返回 true */
export function handleMermaidLightboxKey(e) {
  if (!mermaidLightboxState.open) return false;
  if (e.key === 'Escape') { e.preventDefault(); closeMermaidLightbox(); return true; }
  if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomMermaidLightboxCenter(1.25); return true; }
  if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomMermaidLightboxCenter(1 / 1.25); return true; }
  if (e.key === '0') { e.preventDefault(); fitMermaidLightbox(); return true; }
  return false;
}

export function createMermaidController({ getState, contentEl, setStatus = () => {} }) {
  let mermaidGeneration = 0; // renderMermaidBlocks 独立世代锁（不复用 renderGeneration）
  let mermaidThemeDirty = false; // 主题切换发生在渲染/编辑中时待补跑标记
  const flipInFlight = new Set(); // 单块横竖重绘防并发：同一 pre 同时只允许一次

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

  /** 仅重绘当前这一个 pre（横竖切换用）；复用世代锁防与整篇渲染并发，原文 dataset.mermaidSource 不动 */
  async function renderSingleMermaidBlock(pre) {
    if (!pre.isConnected || flipInFlight.has(pre)) return;
    const source = pre.dataset.mermaidSource;
    if (!source) return;
    const myGen = mermaidGeneration; // 不递增世代：整篇渲染开始时会使本单块重绘失效
    const ok = await ensureMermaid();
    if (!ok || myGen !== mermaidGeneration || !pre.isConnected || !globalThis.mermaid?.render) return;
    const renderText = pre.dataset.mermaidFlipped === '1' ? (flipFlowchartDirection(source) ?? source) : source;
    initializeMermaid(getState().isDark);
    flipInFlight.add(pre);
    const graphId = `mermaid-${Date.now()}-flip`;
    try {
      const { svg } = await globalThis.mermaid.render(graphId, renderText);
      if (myGen !== mermaidGeneration || !pre.isConnected) return;
      pre.classList.add('mermaid-rendered');
      pre.classList.remove('mermaid-error-block');
      pre.innerHTML = '';
      const container = document.createElement('div');
      container.className = 'mermaid-container';
      container.innerHTML = sanitizeMermaidSvg(svg);
      trustedMermaidContainers.add(container);
      pre.appendChild(container);
      enhanceMermaidContainer(container, toggleMermaidFlip);
    } catch (e) {
      if (myGen !== mermaidGeneration || !pre.isConnected) return;
      console.warn('Mermaid 单块重绘失败:', e);
      pre.classList.add('mermaid-rendered');
      document.getElementById('d' + graphId)?.remove();
      document.getElementById(graphId)?.remove();
      renderMermaidError(pre, renderText, e, findMermaidFenceLine(getState().rawText, 0), setStatus);
    } finally {
      flipInFlight.delete(pre);
    }
  }

  /** ⇄ 横竖：只翻转 pre.dataset.mermaidFlipped 并单块重绘，state.rawText / mermaidSource 原样不动 */
  function toggleMermaidFlip(pre) {
    if (!pre.isConnected || flipInFlight.has(pre)) return;
    if (flipFlowchartDirection(pre.dataset.mermaidSource ?? '') === null) return;
    pre.dataset.mermaidFlipped = pre.dataset.mermaidFlipped === '1' ? '' : '1';
    void renderSingleMermaidBlock(pre);
  }

  async function renderMermaidBlocks(force = false) {
    const myGen = ++mermaidGeneration;
    const state = getState();
    const isDark = state.isDark; // 主题快照：批次期间主题变化不影响本批
    const ok = await ensureMermaid();
    if (myGen !== mermaidGeneration) return;
    if (!ok || !globalThis.mermaid?.render) return;

    if (force) {
      // dataset.mermaidSource / mermaidFlipped 保留：主题重绘时按已翻转状态重绘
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
    initializeMermaid(isDark);

    let idCounter = 0;
    let blockIndex = 0;
    for (const codeBlock of blocks) {
      const pre = codeBlock.parentElement;
      if (!pre || pre.classList.contains('mermaid-rendered')) continue;
      const text = codeBlock.textContent.trim();
      blockIndex++;
      pre.dataset.mermaidSource = text;
      if (pre.dataset.mermaidFlipped == null) pre.dataset.mermaidFlipped = '';
      const renderText = pre.dataset.mermaidFlipped === '1' ? (flipFlowchartDirection(text) ?? text) : text;
      const graphId = `mermaid-${Date.now()}-${++idCounter}`;
      try {
        const { svg } = await globalThis.mermaid.render(graphId, renderText);
        if (myGen !== mermaidGeneration) return;
        if (!pre.isConnected) continue;
        pre.classList.add('mermaid-rendered');
        pre.innerHTML = '';
        const container = document.createElement('div');
        container.className = 'mermaid-container';
        container.innerHTML = sanitizeMermaidSvg(svg);
        trustedMermaidContainers.add(container); // 仅此类容器在导出时按原样回填
        pre.appendChild(container);
        enhanceMermaidContainer(container, toggleMermaidFlip);
      } catch (e) {
        if (myGen !== mermaidGeneration) return;
        if (!pre.isConnected) continue;
        console.warn('Mermaid 渲染失败:', e);
        pre.classList.add('mermaid-rendered');
        // 兜底：旧版本/未生效的 suppressErrorRendering 会留下 #d<graphId> 错误图，直接移除
        document.getElementById('d' + graphId)?.remove();
        document.getElementById(graphId)?.remove();
        renderMermaidError(pre, renderText, e, findMermaidFenceLine(getState().rawText, blockIndex), setStatus);
      }
    }
    if (myGen === mermaidGeneration) mermaidThemeDirty = false;
  }

  return {
    renderMermaidBlocks,
    maybeRerenderMermaidForTheme,
    markThemeDirty,
    get mermaidThemeDirty() { return mermaidThemeDirty; },
    openMermaidLightbox,
    closeMermaidLightbox,
    isMermaidLightboxOpen,
    handleMermaidLightboxKey,
  };
}
