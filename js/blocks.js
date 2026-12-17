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
 *
 * 块区间 [start, end) 已剥离尾随换行（块间分隔/块尾换行归入块后分隔区），
 * 因此 rawText.slice(start, end) 的行数恒等于 lineEnd - lineStart + 1。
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
 * @property {number} depth     token.depth || 0（标题层级等）
 * @property {boolean} ordered  是否有序列表
 * @property {number} start     块内容起始字符下标（含）
 * @property {number} end       块内容结束字符下标（不含），已剥离尾随换行
 * @property {number} lineStart 起始行号（1 基）
 * @property {number} lineEnd   结束行号（1 基）
 * @property {number} sourceLine    源码起始行号（与 lineStart 同步）
 * @property {number} sourceEndLine 源码结束行号（与 lineEnd 同步）
 * @property {boolean} editable 是否允许进入编辑
 * @property {Element|null} element 绑定的预览顶层元素（初始为 null）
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
    const rawEnd = Math.min(text.length, start + token.raw.length);

    // [cursor, start) 之间的内容（通常为空）也要计入行号
    line += countNewlines(text, cursor, start);

    if (SKIP.has(token.type)) {
      line += countNewlines(text, start, rawEnd);
      cursor = rawEnd;
      continue;
    }

    // 剥离块尾换行：紧邻无空行的块（如 `# H1\nPara\n`）的 token.raw 末尾带 '\n'，
    // 该换行属于块间分隔，必须留在块区间之外，避免编辑器多出空行且行号与下一块重叠。
    let end = rawEnd;
    while (end > start && text.charCodeAt(end - 1) === 10) end -= 1;

    const lineStart = line;
    const lineEnd = lineStart + countNewlines(text, start, end);

    blocks.push({
      type: token.type,
      depth: token.depth || 0,
      ordered: !!token.ordered,
      start,
      end,
      lineStart,
      lineEnd,
      sourceLine: lineStart,
      sourceEndLine: lineEnd,
      editable: token.type !== 'hr',
      element: null,
    });

    // 游标仍推进到 rawEnd，后续块行号按原文继续累计
    line += countNewlines(text, start, rawEnd);
    cursor = rawEnd;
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
 * 块区间 [start, end) 已不含块尾换行，原块后的换行天然保留在 text.slice(block.end) 中：
 * 无论原文末尾是否有换行，替换后都原样保留原块的块尾状态。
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

  const body = normalizeBlockText(newText);
  const nextText = text.slice(0, block.start) + body + text.slice(block.end);

  const delta = body.length - (block.end - block.start);
  const newlineDelta = countNewlines(body, 0, body.length) - countNewlines(text, block.start, block.end);

  const nextBlocks = blocks.slice();
  const newType = firstRenderableType(body) || block.type;
  const newLineEnd = block.lineStart + countNewlines(body, 0, body.length);
  nextBlocks[index] = {
    ...block,
    type: newType,
    editable: newType !== 'hr',
    end: block.start + body.length,
    lineStart: block.lineStart,
    lineEnd: newLineEnd,
    sourceLine: block.lineStart,
    sourceEndLine: newLineEnd,
  };
  for (let i = index + 1; i < nextBlocks.length; i += 1) {
    const b = nextBlocks[i];
    nextBlocks[i] = {
      ...b,
      start: b.start + delta,
      end: b.end + delta,
      lineStart: b.lineStart + newlineDelta,
      lineEnd: b.lineEnd + newlineDelta,
      sourceLine: (b.sourceLine ?? b.lineStart) + newlineDelta,
      sourceEndLine: (b.sourceEndLine ?? b.lineEnd) + newlineDelta,
    };
  }

  return { text: nextText, blocks: nextBlocks };
}

/**
 * 删除第 index 个块，并安全处理相邻空白行。
 * 只吞掉该块自身以及紧随其后的连续空白行（/[ \t]*\n/），绝不跨越或删除
 * 相邻的链接引用定义（def）、脚注定义或原始 HTML（html）块。
 * 删除文件末尾块时收敛前方多余空行，保留前一块末尾的单个换行。
 * @param {string} rawText
 * @param {Block[]} blocks
 * @param {number} index
 * @returns {string} 删除后的文本
 */
export function deleteBlock(rawText, blocks, index) {
  const text = String(rawText ?? '');
  const block = Array.isArray(blocks) ? blocks[index] : null;
  if (!block) return text;

  let delStart = Math.max(0, Math.min(block.start, text.length));
  let delEnd = Math.max(delStart, Math.min(block.end, text.length));

  // 仅吞掉块后连续空白行；一旦遇到 def / html 等非空白内容立即停止
  const blankRun = /^(?:[ \t]*\n)+/.exec(text.slice(delEnd));
  if (blankRun) delEnd += blankRun[0].length;

  // 删除的是文件末尾内容（后面已无任何 def / html）：收敛前方多余空行，
  // 但保留前一块末尾的单个换行，绝不跨越或删除任何 def / html token。
  if (delEnd === text.length && delStart > 0) {
    while (
      delStart > 0 &&
      text.charCodeAt(delStart - 1) === 10 &&
      (delStart === 1 || text.charCodeAt(delStart - 2) === 10)
    ) {
      delStart -= 1;
    }
  }

  return text.slice(0, delStart) + text.slice(delEnd);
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
