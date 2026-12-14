/**
 * 源码块索引
 *
 * 用 marked.lexer 的 token.raw 定位每个 Markdown 块在原文里的**精确字符区间**
 * （token.raw 拼接逐字节等于原文），供"片段就地编辑"使用：
 *   - 编辑框里放的是块内容本身，块间空行不归用户管；
 *   - 替换一个块后，只对后续块做整数偏移修正，不重新 lex 全文。
 *
 * 过滤规则与 js/mapping.js 保持一致：跳过 space / def / html；
 * **保留 hr**，因为预览顶层元素集合包含 hr，块与元素按下标对齐才不会错位，
 * hr 通过 editable=false 禁止编辑。
 */

import { countNewlines } from './utils.js';

const SKIP = new Set(['space', 'def', 'html']);

function getMarked() {
  const marked = globalThis.marked;
  return marked && typeof marked.lexer === 'function' ? marked : null;
}

/**
 * @typedef {object} Block
 * @property {string} type      token 类型（heading/paragraph/list/code/table/blockquote/hr…）
 * @property {number} start     块内容起始字符下标（含）
 * @property {number} end       块内容结束字符下标（不含），通常含尾随换行
 * @property {number} lineStart 起始行号（1 基）
 * @property {number} lineEnd   结束行号（1 基）
 * @property {boolean} editable 是否允许进入编辑
 */

/**
 * 把原文切成块。
 * @param {string} rawText
 * @returns {Block[]} 无法解析时返回空数组（调用方据此禁用编辑）
 */
export function buildBlocks(rawText) {
  const text = String(rawText ?? '');
  const marked = getMarked();
  if (!text || !marked) return [];

  let tokens;
  try {
    tokens = marked.lexer(text);
  } catch (e) {
    console.warn('buildBlocks: marked.lexer 失败', e);
    return [];
  }

  const blocks = [];
  let cursor = 0;
  let line = 1;

  for (const token of tokens) {
    if (!token || !token.raw) continue;
    const idx = text.indexOf(token.raw, cursor);
    const start = idx === -1 ? cursor : idx;
    const end = Math.min(text.length, start + token.raw.length);

    // [cursor, start) 之间的内容（通常为空）也要计入行号
    line += countNewlines(text, cursor, start);

    if (SKIP.has(token.type)) {
      line += countNewlines(text, start, end);
      cursor = end;
      continue;
    }

    const spanNewlines = countNewlines(text, start, Math.max(start, end - 1));
    blocks.push({
      type: token.type,
      start,
      end,
      lineStart: line,
      lineEnd: line + spanNewlines,
      editable: token.type !== 'hr',
    });

    line += countNewlines(text, start, end);
    cursor = end;
  }

  return blocks;
}

/**
 * 找到包含指定行的块。
 * @param {Block[]} blocks
 * @param {number} line 1 基行号
 * @returns {Block|null}
 */
export function blockAtLine(blocks, line) {
  if (!Array.isArray(blocks) || !Number.isFinite(line)) return null;
  for (const block of blocks) {
    if (line >= block.lineStart && line <= block.lineEnd) return block;
  }
  return null;
}

/**
 * 去掉块内容的尾部空行（块间分隔由系统持有），但保留末行行内尾随空白
 * （硬换行两空格、缩进代码行尾空格等不能被吞）。
 * @param {string} text
 * @returns {string}
 */
export function normalizeBlockText(text) {
  return String(text ?? '').replace(/(?:\n[ \t]*)+$/, '');
}

/**
 * 用 newText 替换第 index 个块，并修正后续块的偏移与行号。
 * 原文该块以 '\n' 结尾时，替换后补回一个 '\n'（避免吃掉文件末尾换行）。
 * @param {string} rawText
 * @param {Block[]} blocks
 * @param {number} index
 * @param {string} newText
 * @returns {{ text: string, blocks: Block[] }}
 */
export function replaceBlock(rawText, blocks, index, newText) {
  const text = String(rawText ?? '');
  const block = blocks[index];
  if (!block) return { text, blocks };

  const suffix = text.slice(block.start, block.end).endsWith('\n') ? '\n' : '';
  const body = normalizeBlockText(newText) + suffix;
  const nextText = text.slice(0, block.start) + body + text.slice(block.end);

  const delta = body.length - (block.end - block.start);
  const newlineDelta = countNewlines(body, 0, body.length) - countNewlines(text, block.start, block.end);

  const nextBlocks = blocks.slice();
  const newType = firstRenderableType(body) || block.type;
  nextBlocks[index] = {
    ...block,
    type: newType,
    editable: newType !== 'hr',
    end: block.start + body.length,
    lineEnd: block.lineStart + countNewlines(body, 0, Math.max(0, body.length - 1)),
  };
  for (let i = index + 1; i < nextBlocks.length; i += 1) {
    const b = nextBlocks[i];
    nextBlocks[i] = {
      ...b,
      start: b.start + delta,
      end: b.end + delta,
      lineStart: b.lineStart + newlineDelta,
      lineEnd: b.lineEnd + newlineDelta,
    };
  }

  return { text: nextText, blocks: nextBlocks };
}

/**
 * 这段文本会被解析成几个可渲染块（用于判断块是否被拆开）。
 * @param {string} text
 * @returns {number}
 */
export function countRenderableTokens(text) {
  const marked = getMarked();
  if (!marked) return 0;
  try {
    return marked.lexer(String(text ?? '')).filter((t) => !SKIP.has(t.type)).length;
  } catch (e) {
    return 0;
  }
}

/** 首个可渲染 token 的类型（用于替换后更新块类型） */
export function firstRenderableType(text) {
  const marked = getMarked();
  if (!marked) return null;
  try {
    const t = marked.lexer(String(text ?? '')).find((x) => !SKIP.has(x.type));
    return t ? t.type : null;
  } catch (e) {
    return null;
  }
}
