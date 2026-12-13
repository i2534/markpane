/**
 * 写回保存：换行符与 BOM 保真
 *
 * 加载时记录原始 EOL/BOM，写回时还原——否则 Windows 用户保存一次，
 * 整篇 CRLF 会被改成 LF，diff 全红。
 */

const BOM_CHAR = '\uFEFF';

/**
 * 判断原始文本用哪种换行符。
 * @param {string} text 已解码、未归一化的原文
 * @returns {'\r\n' | '\n'}
 */
export function detectEol(text) {
  const idx = String(text ?? '').indexOf('\n');
  if (idx > 0 && String(text)[idx - 1] === '\r') return '\r\n';
  return '\n';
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
export function encodeForWrite(normalizedText, { eol = '\n', bom = false } = {}) {
  const body = String(normalizedText ?? '').replace(/^\uFEFF/, '');
  const withEol = eol === '\r\n' ? body.replace(/\n/g, '\r\n') : body;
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
