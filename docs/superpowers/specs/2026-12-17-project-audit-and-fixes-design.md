# 全项目审核报告与修复设计（2026-12-17，经独立子代理复核修订版）

## 1. 背景与目标

对 `markpane` 全项目进行全面代码审核后，我们将识别出的问题与修复设计沉淀为文档，并启动了一个全新上下文的独立子代理（`audit-reviewer`）对照源码做对抗性复核。

独立复核不仅验证了全部既有问题的真实性（同时纠偏了 1 处无需改动的伪优化和 1 处 CDN 版本号事实判断），还进一步找出了初版修复方案中的 **10 处回归漏洞** 以及项目源码中额外存在的 **6 个真实缺陷**。本文档已将两轮审核的全部结论、根因与严密修复方案完整合入。

---

## 2. 严重缺陷（Critical）与修订后修复设计

### C1：`detectLineBreaks` 未剥离 `\r`，且增删行/二次保存后混合换行（CRLF + LF）保真失效

- **位置**：`js/save.js:30-37`、`js/save.js:56-72`、`js/app.js:396-399,624-631`、`tests/save.test.mjs:37-44`
- **根因**：
  1. `detectLineBreaks(text)` 用 `s.split('\n')` 切行，导致所有 CRLF 行末尾残留 `\r`。而 `encodeForWrite` 接收的 `state.rawText` 是归一化后的 LF 文本（不含 `\r`），导致 `parts[i] === cur[i]` 对任何 CRLF 行恒为 `false`，未改动的混合换行全部被多数派 `eol` 覆盖。
  2. 用固定下标 `i` 对齐，一旦某块增删了行数，后续所有行下标错位，混合换行全部丢失。
  3. `saveCurrentFile` 写盘成功后未刷新 `state.fileParts / state.fileBreaks` 基线；若刷新时误用归一化文本或带 `\uFEFF` BOM 的文本，会导致二次保存丢失混合换行或首行边界失效。
- **修订后修复方案（含子代理 C-1 / C-2 / C-3 修正）**：
  1. `detectLineBreaks(text)` 改用 `const clean = String(text ?? '').replace(/^\uFEFF/, ''); const parts = clean.split(/\r?\n/);`，确保 `parts` 不含 `\r` 且不含首字符 BOM。
  2. `encodeForWrite` **统一采用最长公共前缀 + 最长公共后缀（带不重叠约束）算法**（不再区分 `cur.length === parts.length` 与否，因为同长也可能发生“删一行又加一行”的平移）：
     - 设 `P = parts.length`，`C = cur.length`。
     - 计算最长公共前缀行数 `prefixLen`（`0 <= prefixLen <= Math.min(P, C)`，满足 `parts[k] === cur[k]`）。
     - 计算最长公共后缀行数 `suffixLen`（`0 <= suffixLen <= Math.min(P, C) - prefixLen`，满足 `parts[P - 1 - m] === cur[C - 1 - m]`）。
     - 对第 `k` 个换行边界（连接 `cur[k]` 与 `cur[k + 1]`，其中 `0 <= k <= C - 2`）：
       - 若 `k < prefixLen - 1`（边界两端都在未改动前缀内）：取 `breaks[k] ?? eol`；
       - 否则若 `k >= C - suffixLen`（边界两端都在未改动后缀内）：对应原数组下标 `idx = P - C + k`，取 `breaks[idx] ?? eol`；
       - 否则若 `P === C && parts[k] === cur[k] && parts[k + 1] === cur[k + 1]`（中间未平移的未改动相邻行）：取 `breaks[k] ?? eol`；
       - 其余情况（被修改或新增的边界）：取多数派 `eol`。
  3. **保存成功后安全刷新基线**：`saveToHandle` 返回 `{ size, lastModified, encoded }`（`encoded` 即 `encodeForWrite` 产出的真实写盘字符串）；`saveCurrentFile` 成功后用 `const lb = detectLineBreaks(encoded); state.fileParts = lb.parts; state.fileBreaks = lb.breaks;` 刷新基线，确保二次保存时原盘面的混合换行完整保留。

---

### C2：导出 HTML 存在 SVG 替换宏展开、伪造容器绕过与残留交互控件问题

- **位置**：`js/app.js:1160-1166,1405-1427,1724-1775`
- **根因（含子代理 C-4 / C-5 / C-6 / I-3 修正）**：
  1. `html.replace(slotPattern, sanitizeMermaidSvg(svgHtml))` 未使用函数作为第二参数，图表文字含 `$&`、`$'`、`$\`` 时会被当成正则替换宏展开。
  2. 若在 `cloneNode(true)` 之后用 `WeakSet` 校验 `.mermaid-container`，由于克隆节点是全新对象引用，`WeakSet.has(cloneEl)` 恒为 `false`！且若仅凭 `.mermaid-rendered` 等 class 或 `data-mermaid-slot` 属性判断，用户 Markdown 可直接写出同名标签伪造或抢占 slot。
  3. `sanitizeMermaidSvg` 的黑名单未剥离属性值内的控制字符/空白（如 `java&#x09;script:`），且未限制 `data:image/svg+xml`、`<style>`、`<iframe>`、`<object>`、`<embed>`、`<set>`、`<animate>` 等；同时预览侧 `renderMermaidBlocks` 直接 `container.innerHTML = svg` 未经过同源净化。
  4. 导出 HTML 未清理预览专用的 `.img-toolbar`（反色按钮 `🔄`）和 `.mermaid-error-copy`（错误块复制按钮），导致导出的静态 HTML 页面中图片旁出现裸露且点击无效的按钮。
  5. 预览侧 `addCopyCodeButtons` 未跳过已渲染的 `pre.mermaid-rendered`，导致正常 Mermaid 图右上角出现一个点击无效（内部已无 `<code>`）的“复制”按钮。
- **修订后修复方案**：
  1. **可信 Mermaid 容器跟踪**：模块级维护 `const trustedMermaidContainers = new WeakSet()`；在 `renderMermaidBlocks` 创建 `container` 时先经过 `sanitizeMermaidSvg(svg)` 再赋给 `container.innerHTML`，并执行 `trustedMermaidContainers.add(container)`。
  2. **Clone 前后按下标配对 + DOM 节点回填（不用字符串正则替换）**：
     - 在 `getExportableHtml()` 中，先取原 DOM 的 `origContainers = Array.from(DOM.content.querySelectorAll('.mermaid-container'))`，映射出可信标记 `trustedFlags = origContainers.map((el) => trustedMermaidContainers.has(el))`。
     - 执行 `clone = DOM.content.cloneNode(true)`，移除 `.copy-code-btn, .img-toolbar, .mermaid-error-copy`。
     - 取 `cloneContainers = Array.from(clone.querySelectorAll('.mermaid-container'))`（与 `origContainers` 严格一一对应）：仅对 `trustedFlags[i] === true` 的克隆节点换出为带随机 `nonce` 的占位元素 `<div data-mermaid-slot="${nonce}-${i}"></div>`；不可信（用户 Markdown 伪造）的 `.mermaid-container` 留在 `clone` 内交给 `DOMPurify.sanitize` 正常清洗。
     - `DOMPurify.sanitize` 完成后，将结果解析进 `<template>`，通过 `tpl.content.querySelector(`[data-mermaid-slot="${nonce}-${i}"]`)` 用 DOM `replaceWith` 将净化后的 SVG 节点插回，彻底消除正则替换宏展开与 slot 抢占问题！
  3. **强化 `sanitizeMermaidSvg`**：移除 `script, iframe, object, embed, form, base, meta, link, set, animate, animateTransform, animateMotion, animateColor, discard, mpath` 标签；移除所有 `on*` 属性与 `srcdoc`；对 `href, xlink:href, src, action, formaction, data` 属性，先剥离全部 ASCII 控制字符与空白（`value.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase()`），仅允许 `#` 锚点、相对路径或 `http://`、`https://`、`mailto:` 协议（拒绝一切 `javascript:`、`vbscript:`、`data:`、`blob:`）。
  4. `addCopyCodeButtons` 增加 `if (pre.classList.contains('mermaid-rendered')) return;`，不在 Mermaid 图上注入无效复制按钮。

---

### C3：无空行分隔的紧邻块尾随换行剥离、空块安全删除（不吞 `def/html`）

- **位置**：`js/blocks.js:38-85,120-153`、`js/app.js:552-565,986-1013`
- **根因（含子代理 C-7 / C-8 修正）**：
  1. 紧邻无空行的块（如 `# H1\nPara\n`）在 `marked.lexer` 下前一块的 `token.raw` 末尾带有 `\n`。若块区间 `[start, end)` 包含该 `\n`，编辑器会多出一个空行且行号与下一块重叠，同时 `freezeReason` 拼接时因 `sep === ""` 误判 `merge` 冻结。
  2. **空块删除吞掉 `def / html` 的数据丢失漏洞（子代理新发现）**：当前 `finishBlockEdit` 清空删除块时，用 `nextStart = state.blocks[index + 1] ? state.blocks[index + 1].start : state.rawText.length` 删除 `[block.start, nextStart)`。但 `buildBlocks` 跳过了 `space / def / html`！如果被删块后面紧跟着链接引用定义 `[foo]: url`、脚注定义 `[^1]: note` 或原始 HTML 块 `<div>...</div>`，它们正好位于 `[block.end, nextStart)` 之间，会被一并静默删掉！
- **修订后修复方案**：
  1. **剥离块尾换行符**：在 `buildBlocks(rawText)` 中，定位到 token 的 `[rawStart, rawEnd)` 后：
     - 令 `let end = rawEnd; while (end > start && text.charCodeAt(end - 1) === 10) end--;`（剥离块尾换行，使其归入块后分隔区）。
     - `lineStart = line`，`lineEnd = line + countNewlines(text, start, end)`。
     - 游标仍推进到 `rawEnd`：`line += countNewlines(text, start, rawEnd); cursor = rawEnd;`。
     - 由此保证任何块的 `slice = rawText.slice(b.start, b.end)` 恒满足 `slice.split('\n').length === b.lineEnd - b.lineStart + 1`。
  2. **`replaceBlock` 简化与保真**：`body = normalizeBlockText(newText)` 直接替换 `[block.start, block.end)`，原块尾后的 `\n` 天然保留在 `text.slice(block.end)` 中。
  3. **空块安全删除 `deleteBlock(rawText, blocks, index)`（不吞 `def / html`）**：
     - 在 `js/blocks.js` 中新增纯函数 `deleteBlock(rawText, blocks, index)`：
     - 删除起点为 `delStart = block.start`，删除终点只吞掉该块自身以及**紧随其后的连续空白行（`/[ \t]*\n/`）**，即 `let delEnd = block.end; const m = /^(?:[ \t]*\n)+/.exec(rawText.slice(delEnd)); if (m) delEnd += m[0].length;`；若该块是文件最后一个块且 `delEnd === rawText.length`、而 `delStart > 0` 前方有冗余空行（`\n\n$`），可适度收敛前导分隔空行，绝不跨越任何 `def` 或 `html` token！

---

### C4：编辑多行块增删行时，虚拟列表几何高度（含收缩）、下方显示行号与点击时序修复

- **位置**：`js/virtual-source.js:48-117,179-205`、`js/inline-edit.js:75-104`、`js/app.js:1950-1969`
- **根因（含子代理 C-9 / C-10 / C-11 修正）**：
  1. **删除行（收缩）时几何错位**：`virtual-source.js` 的 `extraRows()` 使用了 `Math.max(0, editRange.visualRows - logical)`，只能表达增高，不能表达收缩！当把一个 5 行块删成 3 行（`visualRows = 3`）时，`extraRows()` 仍为 0，导致 `totalHeight()` 和下方行的 `offsetFor(num)` 仍按 5 行计算，下方出现 2 行空白且 `lineAtOffset` 滚动定位错位。
  2. **下方行号静态不变**：`paint()` 中 `num > editRange.lineEnd` 的行显示行号写死为 `num`，增删行后与编辑器内行号断层或重复。
  3. **点击下方源码行的 blur 时序竞态**：编辑中直接点击或双击源码面板的另一行时，`textarea` 的 `blur` 用了 `setTimeout(..., 0)` 异步收尾，导致 `sourceCode` 的 `click / dblclick` 可能在 `finishBlockEdit` 之前或之后触发，拿旧 DOM 上的 `data-line` 去查表导致错位。
- **修订后修复方案**：
  1. **支持正负双向的视觉行差 `visualDelta()` 與逻辑行差 `logicalDelta()`**：
     - `inline-edit.js` 的 `MIN_ROWS` 改为 `Math.min(3, initialLogicalLines)` 或允许随实际行数收缩（最小 1 行），`onResize(visualRows, logicalLines)` 同时传视觉行数与逻辑行数（`input.value.split('\n').length`）。
     - `virtual-source.js` 中，设原始块跨度 `origSpan = editRange.lineEnd - editRange.lineStart + 1`：
       - `visualDelta = editRange ? editRange.visualRows - origSpan : 0`（可正可负）；
       - `logicalDelta = editRange ? editRange.logicalLines - origSpan : 0`（可正可负）。
     - `totalHeight()` 为 `Math.max(LH, (lines.length + visualDelta) * LH)`。
     - `offsetFor(num)`：当 `editRange && num > editRange.lineEnd` 时，返回 `(num - 1 + visualDelta) * LH`；当 `num <= editRange.lineStart` 时返回 `(num - 1) * LH`。
     - `lineAtOffset(y)` 分段计算（不再对隐藏区间做盲目二分）：
       - 若 `!editRange`，直接 `Math.max(1, Math.min(lines.length, Math.floor(y / LH) + 1))`；
       - 若有 `editRange`，设编辑器顶部 `edTop = (editRange.lineStart - 1) * LH`，底部 `edBottom = edTop + editRange.visualRows * LH`：
         - 若 `y < edTop`，返回 `Math.max(1, Math.floor(y / LH) + 1)`；
         - 若 `y < edBottom`，返回 `editRange.lineStart`；
         - 若 `y >= edBottom`，返回 `Math.min(lines.length, editRange.lineEnd + 1 + Math.floor((y - edBottom) / LH))`。
  2. **显示行号与点击收尾确定性**：
     - `paint()` 中对 `num > editRange.lineEnd` 的行，显示行号渲染为 `num + logicalDelta`，同时保持 `data-line="${num}"`（原始行号）并额外记录 `data-display-line="${num + logicalDelta}"`。
     - 在 `DOM.sourceCode` 的 `click` 和 `dblclick` 入口最前面：若 `state.editBlock` 存在，先读取被点击行在**当前（修正后）文档**中的真实行号 `targetLine = Number(lineDiv.dataset.displayLine || lineDiv.dataset.line)`，立即同步调用 `finishBlockEdit({ cancelled: false })` 完成收尾和 `setLines` 重建，然后直接用 `targetLine` 执行跳转或 `enterBlockEdit(blockAtLine(ensureBlocks(), targetLine))`！彻底消除 `blur setTimeout(0)` 带来的切块与跳转竞态。

---

## 3. 重要问题（Important）与修订后修复设计

### I1：编辑中双击预览切换到另一块时的偏移补偿与自身块重入保护

- **位置**：`js/app.js:901-926`
- **修复方案（含子代理 I-5 修正）**：
  - 若双击传入的 `block === state.editBlock`，直接让当前 `inlineEditor?.focus()` 并返回 `true`，不关闭再重开。
  - 若切换到其他块，在调用 `finishBlockEdit` 前记录 `prevEditEnd = state.editBlock ? state.editBlock.end : -1` 及 `prevLen = state.rawText.length`。`finishBlockEdit` 后，若 `prevEditEnd !== -1 && targetStart >= prevEditEnd`，将 `expectedStart = targetStart + (state.rawText.length - prevLen)` 用于最近邻匹配。

### I2：增量编辑在“首次冻结 → 随后改回合法单块”后，预览行映射基准修正

- **位置**：`js/app.js:651-753,934-940`
- **修复方案（含子代理 I-6 修正）**：
  - 在 `state` 中维护 `editDomLineStart` 和 `editDomLineEnd`（在 `enterBlockEdit` 时初始化为 `block.lineStart / block.lineEnd`，在 `discardEditSession` 时置 `0`）。
  - `renderBlockOnly(block2, newText)` 内部直接使用 `(block2.lineEnd - block2.lineStart) - (state.editDomLineEnd - state.editDomLineStart)` 计算 `lineDelta` 更新后续 `state.lineMappings`，并在 DOM 替换成功后更新 `state.editDomLineStart = block2.lineStart; state.editDomLineEnd = block2.lineEnd;`。

### I3：单块增量渲染 `renderBlockOnly` 补齐外链 `target="_blank" rel="noopener noreferrer"`

- **位置**：`js/app.js:651-708,1657-1663`
- **修复方案（含子代理 I-14 修正）**：抽取 `decorateExternalLinks(root = DOM.content)`，同时检查 `root.matches?.('a[href]')` 与 `root.querySelectorAll('a[href]')`，在 `renderMarkdown` 与 `renderBlockOnly(next)` 中统一调用。

### I4：AnyDoc 转换、文件切换、Watcher 在途回调与 Debounce 取消的全链路竞态保护（原 I5 扩展）

- **位置**：`js/utils.js:1-7`、`js/file-system.js:120-176`、`js/app.js:368-517,1065-1103`
- **修复方案（含子代理 I-7 及遗漏问题 1、2、3 修正）**：
  1. `utils.js` 的 `debounce(fn, delay)` 增加 `.cancel()` 方法（清除定时器）。
  2. `file-system.js` 的路径 A（`FileSystemObserver`）和路径 B（轮询）在 `await getFile()` 返回后均检查 `if (stopped) return;`，防止 watcher 停止后在途 Promise 仍触发 `onChange`。
  3. `teardownFileWatcher()` 同时调用 `reloadFileDebounced.cancel()` 和 `reloadConvertedDebounced.cancel()`。
  4. `loadFile(file, opts)`：
     - **先校验** `file.size <= CONFIG.MAX_FILE_SIZE` 以及扩展名是否合法，校验不通过仅提示错误/警告并直接返回，**绝不破坏当前已打开文件的 watcher、标题或 `isConvertedPreview` 状态**。
     - 校验通过后，若当前有编辑会话先调用 `discardEditSession()`，再调 `teardownFileWatcher()`，递增全局 `loadGeneration`。
  5. `loadNonMarkdownFile(file, handle, opts)`：
     - 捕获入口 `const gen = ++loadGeneration`（或由调用方传入），在 `await file.arrayBuffer()` 和 `await convertToMarkdown(...)` 后均校验 `if (gen !== loadGeneration) return;`（并在 `finally` 中仅当 `gen === loadGeneration` 时才 `setProgress(false)`）。
     - **不要在转换完成前提前篡改 `state.isConvertedPreview`、`state.savedText` 或 `document.title`**：等 `convertToMarkdown` 成功且 `md.trim()` 非空后，再设置 `state.isConvertedPreview = true; document.title = file.name;` 并调用 `renderMarkdown`。若转换失败或提取为空，保持原文档状态完好无损！
  6. `renderMarkdown` 的 Mermaid 异步窗口保护：在 `showLoading(true)` 期间（`state.rendering = true`），禁止 `enterBlockEdit` 进入编辑（提示或忽略双击），避免 Mermaid 渲染途中进入编辑导致 `markRenderElements` 与 `virtualSource.setLines` 被跳过。

### I5：外部修改冲突弹窗选“保留我的改动”后更新 `lastStamp` 并记录分叉标记（原 I6）

- **位置**：`js/app.js:607-610,1065-1072,2149-2157`
- **修复方案（含子代理 I-13 修正）**：
  - 当外部修改触发 `confirm` 且用户选择“保留我的改动”时，更新 `state.lastStamp = `${file.lastModified}:${file.size}``（防止轮询对同一次外部修改重复弹窗），同时设置 `state.diskDiverged = true` 并调用 `updateDirtyIndicator()`。
  - `updateDirtyIndicator()`、`saveCurrentFile()` 与 `beforeunload` 将 `state.diskDiverged` 视同 dirty（即使后续用户把内存文本改回与旧 `savedText` 一致，只要磁盘已被外部改过，仍允许 `Ctrl+S` 覆盖写回并保持 `●` 提示，保存成功后重置 `state.diskDiverged = false`）。

### I6：`discardEditSession` 彻底释放 `inlineEditor` 的 `ResizeObserver` 与脏标题保持（子代理新发现 7、8）

- **位置**：`js/inline-edit.js:227-237`、`js/app.js:755-766,1655,1711`
- **修复方案**：
  1. `openInlineEdit` 返回对象增加 `destroy()` 方法（设置 `closed = true` 并调用 `resizeObserver?.disconnect()`，不触发 `onDone`）；`discardEditSession()` 中调用 `inlineEditor?.destroy()`。
  2. `renderMarkdown` 结束时调用 `updateDirtyIndicator()`，避免 `exportHTML` 等触发重渲染后冲掉文件名旁的未保存标记 `●`。

---

## 4. 架构、设计优化与文档同步（Design & Minor）

### D1：合并 `mapping.js` 与 `blocks.js` 词法扫描，并在渲染时一步完成块缓存与元素绑定

- **位置**：`js/blocks.js`、`js/mapping.js`、`js/app.js:731-736,1041-1059,1347-1387,1686-1689`
- **修复方案（含子代理 I-8 / I-9 修正）**：
  1. `buildBlocks(rawText)` 产出包含 `{ type, depth, ordered, start, end, lineStart, lineEnd, sourceLine, sourceEndLine, editable, element: null }` 的完整块对象。
  2. `mapping.js` 的 `extractLexerBlocks(text)`：若 `!libReady.marked || typeof marked.lexer !== 'function'` 返回 `null`；否则调用 `buildBlocks(text)`（若 `buildBlocks` 内部捕获 `marked.lexer` 异常则返回 `null`）。
  3. `markRenderElements()` 调用 `extractLexerBlocks(state.rawText)`：
     - 当拿到 `blocks` 时，将其直接存入 `state.blocks = blocks; state.blocksStale = false; state.blocksForText = state.rawText;`。
     - 在一一对齐分支中，直接设置 `blocks[i].element = el`；在非一一对齐的顺序扫描分支中，若某个 `blocks[found]` 唯一匹配了 `el`，也设置 `blocks[found].element = el`（未匹配到的块 `element` 为 `null`，编辑时自动走 `fallback` 冻结预览）。
     - **删除 `renderMarkdown` 第 1688-1689 行**原本在 `markRenderElements()` 之后清空 `state.blocks = []; state.blocksStale = true;` 的冗余代码！
  4. 在 `applyBlockText` 每次更新 `state.rawText` 和 `state.blocks` 时，**同步更新 `state.blocksForText = state.rawText`**；并在 `ensureBlocks()` 开头增加守卫：`if (state.editBlock) return state.blocks;`，彻底杜绝编辑中途重建块表导致 `editBlock` 变孤儿！

### D2：导出 HTML 的 KaTeX 字体路径优化（修正子代理核实的 0.18.1 事实）

- **位置**：`js/app.js:1800`
- **事实核正**：经子代理联网实测，项目使用的 `katex@0.18.1` 在 npm 与 jsDelivr 上真实存在且返回 200（不可降级为 0.16.11）。
- **优化方案**：保持 `katex@0.18.1` 版本一致，无需改动或降级版本号。

### D3：图片反色 `localStorage` Key 对长 `data:` URI 使用 32-bit FNV-1a 哈希（含 `Math.imul`）

- **位置**：`js/app.js:1516-1519`
- **修复方案**：当 `src.length > 256` 时，使用 `Math.imul(hash, 16777619)` 计算 FNV-1a 32 位无符号哈希，生成 `md-renderer-img-invert:${theme}:hash:${src.length}:${hex}`，短 URL 保持原格式不变。

### D4：更新 `index.html` 关于面板、`README.md` 与标题语义化锚点跳转

- **位置**：`index.html:120-129`、`README.md:5-11`、`js/app.js:1389-1403,1971-1984`
- **修复方案（含子代理 I-12 修正）**：
  1. `generateToc()`：遍历 `DOM.content.querySelectorAll('h1,h2,h3,h4,h5,h6')` 生成唯一 `id`（若元素已有非空且非 `heading-\d+` 的 `id` 则保留；否则根据标题文本生成 slug，重复加 `-1`, `-2` 后缀，空文本回退 `heading-i`），TOC 列表仍收录 `h1,h2,h3`。
  2. TOC 点击与正文页内锚点 `a[href^="#"]` 点击：统一用 `decodeURIComponent(href.slice(1))` + `document.getElementById(id)`（替代会因特殊字符抛 `SelectorSyntaxError` 的 `document.querySelector(href)`），平滑滚动到目标元素并联动源码行。
  3. 更新 `index.html` 关于面板快捷键（补齐双击就地编辑、`Ctrl+S` 保存、`Ctrl+Shift+S` 导出 HTML、`Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y` 撤销重做）与 `README.md` 功能列表。
