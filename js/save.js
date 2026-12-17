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
  // 先剥离首字符 BOM：否则首行会带 \uFEFF，归一化后的文本永远匹配不上首行边界
  const clean = String(text ?? '').replace(/^\uFEFF/, '');
  // 按 /\r?\n/ 切分，parts 不残留 CRLF 中的 \r，才能与归一化（LF）文本逐行比对
  const parts = clean.split(/\r?\n/);
  const breaks = [];
  const re = /\r?\n/g;
  let m;
  while ((m = re.exec(clean))) breaks.push(m[0] === '\r\n' ? '\r\n' : '\n');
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
 * @param {{ eol?: '\r\n' | '\n', bom?: boolean, parts?: string[] | null, breaks?: string[] | null }} opts
 * @returns {string}
 */
export function encodeForWrite(normalizedText, { eol = '\n', bom = false, parts = null, breaks = null } = {}) {
  const body = String(normalizedText ?? '').replace(/^\uFEFF/, '');
  let withEol;
  if (parts && breaks) {
    // 统一采用带不重叠约束的最长公共前缀 + 最长公共后缀算法定位未改动区：
    // 即使增删行导致下标整体平移，未改动区内的原始换行也能映射回正确边界。
    const cur = body.split('\n');
    const P = parts.length;
    const C = cur.length;
    const minLen = Math.min(P, C);
    let prefixLen = 0;
    while (prefixLen < minLen && parts[prefixLen] === cur[prefixLen]) prefixLen++;
    let suffixLen = 0;
    // 后缀不得与前缀重叠：相同文本整篇未改时，边界全部由前缀分支处理
    const maxSuffix = minLen - prefixLen;
    while (suffixLen < maxSuffix && parts[P - 1 - suffixLen] === cur[C - 1 - suffixLen]) suffixLen++;

    withEol = cur[0];
    for (let k = 0; k < C - 1; k++) {
      // 第 k 个换行边界连接 cur[k] 与 cur[k + 1]
      let br;
      if (k < prefixLen - 1) {
        // 边界两端都在未改动前缀内：原始下标与当前下标一致
        br = breaks[k] ?? eol;
      } else if (k >= C - suffixLen) {
        // 边界两端都在未改动后缀内：按后缀长度换算回原数组下标
        br = breaks[P - C + k] ?? eol;
      } else if (P === C && parts[k] === cur[k] && parts[k + 1] === cur[k + 1]) {
        // 同长但中间存在平移时，仍保留「两端相邻行都未改动」的边界
        br = breaks[k] ?? eol;
      } else {
        // 被修改或新增的边界：采用多数派换行符
        br = eol;
      }
      withEol += br + cur[k + 1];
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
 * @param {{ eol?: string, bom?: boolean, parts?: string[] | null, breaks?: string[] | null }} opts
 * @returns {Promise<{ size: number, lastModified: number, encoded: string }>}
 */
export async function saveToHandle(handle, normalizedText, opts) {
  // 先编码，确保写盘内容与返回给调用方用于刷新基线的文本完全一致
  const encoded = encodeForWrite(normalizedText, opts);
  const writable = await handle.createWritable();
  try {
    await writable.write(encoded);
    await writable.close();
  } catch (err) {
    // 写入失败必须 abort：close() 会把半截内容提交进原文件，反而改坏它
    try { await writable.abort(); } catch (_) { /* ignore */ }
    throw err;
  }
  const file = await handle.getFile();
  return { size: file.size, lastModified: file.lastModified, encoded };
}
