import { libReady } from './deps.js';
import { buildBlocks } from './blocks.js';

export function getTopLevelBlockElements(container) {
  const topTags = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'blockquote', 'pre', 'ul', 'ol', 'table', 'hr']);
  const result = [];
  for (let i = 0; i < container.children.length; i++) {
    const el = container.children[i];
    if (topTags.has(el.tagName.toLowerCase())) result.push(el);
  }
  return result;
}

function domTagToTokenType(tag) {
  switch (tag) {
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6':
      return 'heading';
    case 'p': return 'paragraph';
    case 'pre': return 'code';
    case 'ul': case 'ol': return 'list';
    case 'blockquote': return 'blockquote';
    case 'table': return 'table';
    case 'hr': return 'hr';
    default: return null;
  }
}

function headingDepthFromTag(tag) {
  const m = /^h([1-6])$/.exec(tag);
  return m ? parseInt(m[1], 10) : 0;
}

export function tokenMatchesDom(block, tag) {
  const want = domTagToTokenType(tag);
  if (!want || block.type !== want) return false;
  if (want === 'heading') {
    const d = headingDepthFromTag(tag);
    return !block.depth || block.depth === d;
  }
  if (want === 'list') {
    if (tag === 'ol') return !!block.ordered;
    if (tag === 'ul') return !block.ordered;
  }
  return true;
}

/**
 * 用统一的词法块扫描（blocks.js 的 buildBlocks）得到块列表，
 * 与片段编辑共用同一份块边界/行号定义，避免两套游标扫描漂移。
 * marked 未就绪或 marked.lexer 抛错时返回 null，由调用方回退模糊映射。
 */
export function extractLexerBlocks(text) {
  if (!libReady.marked || typeof marked === 'undefined' || !marked || typeof marked.lexer !== 'function') {
    return null;
  }

  const source = String(text ?? '');
  let blocks;
  try {
    blocks = buildBlocks(source);
  } catch (e) {
    console.warn('marked.lexer 失败，回退模糊映射:', e);
    return null;
  }

  // buildBlocks 内部会吞掉 marked.lexer 异常并返回 []；仅在空结果时复核一次，
  // 区分“文档确实没有可渲染块”与“词法解析抛错”，后者按约定返回 null。
  if (blocks.length === 0 && source) {
    try {
      marked.lexer(source);
    } catch (e) {
      console.warn('marked.lexer 失败，回退模糊映射:', e);
      return null;
    }
  }

  return blocks;
}

export function findMappingForSourceLine(lineMappings, lineNum) {
  let best = null;
  for (let i = 0; i < lineMappings.length; i++) {
    const m = lineMappings[i];
    if (m.sourceLine <= lineNum) best = m;
    else break;
  }
  return best;
}

export function estimateSourceLineFromClick(el, clientY, mapping, rawText) {
  const start = mapping.sourceLine;
  const end = mapping.sourceEndLine || start;
  if (end <= start) return start;

  const rect = el.getBoundingClientRect();
  if (rect.height <= 0) return start;

  const tag = el.tagName.toLowerCase();
  const lines = rawText.split('\n');
  const openLine = lines[start - 1] || '';
  const isFence = /^\s*(```|~~~)/.test(openLine);

  if (tag === 'pre') {
    const code = el.querySelector('code') || el;
    const style = window.getComputedStyle(code);
    const preStyle = window.getComputedStyle(el);
    let lh = parseFloat(style.lineHeight);
    if (!lh || Number.isNaN(lh)) lh = (parseFloat(style.fontSize) || 14) * 1.5;
    const padTop = (parseFloat(preStyle.paddingTop) || 0) + (parseFloat(style.paddingTop) || 0);
    const y = clientY - rect.top - padTop;
    const visualIdx = Math.max(0, Math.floor(y / lh));
    const contentStart = isFence ? start + 1 : start;
    const contentEnd = isFence ? Math.max(contentStart, end - 1) : end;
    return Math.min(contentEnd, contentStart + visualIdx);
  }

  const ratio = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
  return Math.round(start + (end - start) * ratio);
}
