import { escapeHtml } from './utils.js';

/** 标题文本 → 锚点 slug（保留中文，去掉控制字符与锚点特殊字符） */
export function slugifyHeading(text) {
  return String(text ?? '').trim().toLowerCase()
    .replace(/[\s\u0000-\u001f"<>#%+?]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function generateToc(contentEl, tocItemsEl) {
  const allHeadings = contentEl.querySelectorAll('h1,h2,h3,h4,h5,h6');
  if (!allHeadings.length) {
    tocItemsEl.innerHTML = '<p style="font-size:12px;color:var(--text-secondary);opacity:0.7;">无标题</p>';
    return;
  }
  const usedIds = new Set();
  const tocHeadings = [];
  // 生成/保留 id 前检查是否已被占用：既包括本次已分配的标题 id，
  // 也包括页面外层固定容器（如 #toc、#content）的 id，避免标题与壳元素冲突
  const isInsideContent = (el) => Boolean(el && el !== contentEl && contentEl.contains(el));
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
    tocItemsEl.innerHTML = '<p style="font-size:12px;color:var(--text-secondary);opacity:0.7;">无标题</p>';
    return;
  }
  let html = '';
  tocHeadings.forEach((hEl) => {
    const lv = hEl.tagName.toLowerCase();
    const href = `#${encodeURIComponent(hEl.id)}`;
    html += `<a class="toc-item ${lv}" href="${escapeHtml(href)}">${escapeHtml(hEl.textContent)}</a>`;
  });
  tocItemsEl.innerHTML = html;
}
