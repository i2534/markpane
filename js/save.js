/**
 * 写回保存：换行符与 BOM 保真
 *
 * 加载时记录原始 EOL/BOM，写回时还原——否则 Windows 用户保存一次，
 * 整篇 CRLF 会被改成 LF，diff 全红。
 */

const BOM_CHAR = '\uFEFF';

/**
 * 判断原始文本的主流换行符（多数派；混合文件按多数）。
 * @param {string} text 已解码、未归一化的原文
 * @returns {'\r\n' | '\n'}
 */
export function detectEol(text) {
  const s = String(text ?? '');
  let crlf = 0, lf = 0;
  const re = /\r?\n/g;
  let m;
  while ((m = re.exec(s))) { if (m[0] === '\r\n') crlf++; else lf++; }
  return crlf > lf ? '\r\n' : '\n';
}

/**
 * 逐行换行信息：parts 为按 \n 切分的行，breaks[i] 为第 i 与 i+1 行之间的原始换行符。
 * 用于写回时对「未改动的相邻行」保留其原始换行（混合 CRLF/LF 文件不被整体重写）。
 * @param {string} text
 * @returns {{parts: string[], breaks: string[]}}
 */
export function detectLineBreaks(text) {
  const s = String(text ?? '');
  const parts = s.split('\n');
  const breaks = [];
  const re = /\r?\n/g;
  let m;
  while ((m = re.exec(s))) breaks.push(m[0] === '\r\n' ? '\r\n' : '\n');
  return { parts, breaks };
}

/**
 * 前 3 字节是否为 UTF-8 BOM。
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function detectBom(bytes) {
  if (!bytes || bytes.length < 3) return false;
  return bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF;
}

/**
 * 把归一化（LF）的文本还原成要写盘的样子。
 * @param {string} normalizedText
 * @param {{ eol?: '\r\n' | '\n', bom?: boolean }} opts
 * @returns {string}
 */
export function encodeForWrite(normalizedText, { eol = '\n', bom = false, parts = null, breaks = null } = {}) {
  const body = String(normalizedText ?? '').replace(/^\uFEFF/, '');
  let withEol;
  if (parts && breaks) {
    // 逐行保留：相邻两行都未改动时用原始换行，否则用主流换行
    const cur = body.split('\n');
    withEol = cur[0];
    for (let i = 1; i < cur.length; i++) {
      const br = (i - 1 < breaks.length && parts[i - 1] === cur[i - 1] && parts[i] === cur[i])
        ? breaks[i - 1] : eol;
      withEol += br + cur[i];
    }
  } else {
    withEol = eol === '\r\n' ? body.replace(/\n/g, '\r\n') : body;
  }
  return (bom ? BOM_CHAR : '') + withEol;
}

/**
 * 写回文件句柄，返回写入后文件的 size / lastModified（用于识别自写）。
 * @param {FileSystemFileHandle} handle
 * @param {string} normalizedText
 * @param {{ eol?: string, bom?: boolean }} opts
 * @returns {Promise<{ size: number, lastModified: number }>}
 */
export async function saveToHandle(handle, normalizedText, opts) {
  const writable = await handle.createWritable();
  try {
    await writable.write(encodeForWrite(normalizedText, opts));
    await writable.close();
  } catch (err) {
    // 写入失败必须 abort：close() 会把半截内容提交进原文件，反而改坏它
    try { await writable.abort(); } catch (_) { /* ignore */ }
    throw err;
  }
  const file = await handle.getFile();
  return { size: file.size, lastModified: file.lastModified };
}
