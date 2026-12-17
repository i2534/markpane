# 全项目审核问题修复 Implementation Plan（经独立子代理复核修订版）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复全项目审核与独立子代理复核确认的全部严重缺陷（C1-C4）、重要问题（I1-I6）及架构与文档问题（D1, D3, D4），并通过自动化单测与验证。

**Architecture:** 统一 `blocks.js` 与 `mapping.js` 为单一词法块索引源，剥离块尾换行符并提供不吞 `def/html` 的 `deleteBlock`；`save.js` 用 `split(/\r?\n/)` 及带不重叠约束的最长公共前后缀算法修复混合换行与二次保存基线；`virtual-source.js` 与 `inline-edit.js` 支持正负双向 `visualDelta` 与 `logicalDelta` 及确定性点击收尾；`app.js` 补齐 DOM 节点级安全导出、编辑切换偏移补偿、冻结后行映射基准及异步加载世代锁。

**Tech Stack:** 原生 ES module（无构建步骤、无新增第三方依赖），测试采用 Node 内置 `node --test`。

**Spec:** `docs/superpowers/specs/2026-12-17-project-audit-and-fixes-design.md`

## Global Constraints

- 不引入任何第三方依赖或构建链；保持浏览器原生 ES module 直接加载。
- 写回文件必须保留原始 BOM 与未改动行的原始换行符（CRLF / LF），二次保存同样保真。
- 单测覆盖 `save.js`、`blocks.js`、`virtual-source.js`、`utils.js` 核心逻辑并全部通过 `node --test tests/*.test.mjs`。

## Review Focus

- 混合 CRLF/LF + BOM 文件在编辑、增删行、以及连续两次保存后，未改动行的 CRLF 与 LF 边界是否各自保留且首行边界不因 BOM 失效。
- 无空行分隔的紧邻块（`# H1\nPara\n`）进入编辑时，`rawText.slice(b.start, b.end)` 不含尾随 `\n`、行数等于 `lineEnd - lineStart + 1`；删除块时绝不吞掉紧邻的 `[ref]: url`、`[^1]: note` 或 `<div>` HTML 块。
- 编辑多行块无论是增加行（3→6 行）还是删除行（5→2 行），虚拟列表占位高度、下方行偏移与显示行号均严密对齐，点击下方源码行立即收尾并准确命中目标行。
- Mermaid 图表文字含 `$&`、伪造 `<div class="mermaid-container">`、`<div data-mermaid-slot="0">` 或控制字符协议 `java\tscript:` 时，导出 HTML 不展开替换宏、不绕过净化，且不包含裸露的 `.img-toolbar` / `.mermaid-error-copy` 按钮。
- 转换耗时或文件监听触发期间切换文件、拖入无效文件、或在 Mermaid 异步渲染窗口双击源码，不会破坏已有状态或产生孤儿编辑块。

---

### Task 1: 修复混合换行（CRLF/LF）保存保真與二次保存基线（C1）

**Files:**
- Modify: `js/save.js`
- Modify: `tests/save.test.mjs`

**Interfaces:**
- Produces:
  - `detectLineBreaks(text) -> { parts: string[], breaks: string[] }`（剥离首字符 `\uFEFF` 后按 `/\r?\n/` 切分，`parts` 不含 `\r`）
  - `encodeForWrite(normalizedText, { eol, bom, parts, breaks }) -> string`（统一走带不重叠约束的最长公共前缀/后缀 + 同长双邻行匹配）
  - `saveToHandle(handle, normalizedText, opts) -> Promise<{ size: number, lastModified: number, encoded: string }>`

- [ ] **Step 1: 在 `tests/save.test.mjs` 顶部导入 `detectLineBreaks` 并编写失败测试**

```js
test('detectLineBreaks 切分出的 parts 不含残留 \\r 或 BOM，归一化后编辑及二次保存仍保留混合换行', () => {
  const original = '\uFEFFline1\r\nline2\nline3\r\n';
  const eol = detectEol(original);
  const lb1 = detectLineBreaks(original);
  assert.ok(lb1.parts.every((p) => !p.includes('\r') && !p.includes('\uFEFF')));
  const edited1 = 'line1_edited\nline2\nline3\n';
  const out1 = encodeForWrite(edited1, { eol, bom: true, parts: lb1.parts, breaks: lb1.breaks });
  assert.equal(out1, '\uFEFFline1_edited\r\nline2\nline3\r\n');
  // 模拟 saveCurrentFile 用写出内容刷新基线后第二次保存（改第 3 行，验证第 1->2 与 2->3 边界）
  const lb2 = detectLineBreaks(out1);
  const edited2 = 'line1_edited\nline2\nline3_edited\n';
  const out2 = encodeForWrite(edited2, { eol, bom: true, parts: lb2.parts, breaks: lb2.breaks });
  assert.equal(out2, '\uFEFFline1_edited\r\nline2\nline3_edited\r\n');
});

test('encodeForWrite 在增删行及含重复空行时通过不重叠前后缀保留未改动区混合换行', () => {
  const original = 'head1\nhead2\r\nmid\r\ntail1\ntail2\r\n';
  const eol = detectEol(original);
  const { parts, breaks } = detectLineBreaks(original);
  const edited = 'head1\nhead2\nmid_a\nmid_b\ntail1\ntail2\n';
  const out = encodeForWrite(edited, { eol, parts, breaks });
  assert.equal(out, 'head1\nhead2\r\nmid_a\r\nmid_b\r\ntail1\ntail2\r\n');
});
```

- [ ] **Step 2: 运行测试验证失败**

Run: `node --test tests/save.test.mjs`
Expected: FAIL

- [ ] **Step 3: 实现 `js/save.js`**

- 按 Spec C1 实现 `detectLineBreaks`（剥离 `^\uFEFF` 并 `split(/\r?\n/)`）、`encodeForWrite`（带 `suffixLen = Math.min(suffixLen, Math.min(P, C) - prefixLen)` 不重叠约束的前后缀边界映射，`idx = P - C + k`）及 `saveToHandle`（返回 `encoded`）。

- [ ] **Step 4: 运行测试验证通过**

Run: `node --test tests/save.test.mjs`
Expected: PASS

---

### Task 2: 剥离块尾换行、新增安全删除 `deleteBlock` 并统一词法扫描（C3, D1）

**Files:**
- Modify: `js/blocks.js`
- Modify: `js/mapping.js`
- Modify: `tests/blocks.test.mjs`

**Interfaces:**
- Produces:
  - `buildBlocks(rawText) -> Block[]`（含 `type, depth, ordered, start, end, lineStart, lineEnd, sourceLine, sourceEndLine, editable, element: null`，且 `[start, end)` 剥离尾部 `\n`）
  - `replaceBlock(rawText, blocks, index, newText) -> { text, blocks }`
  - `deleteBlock(rawText, blocks, index) -> string`（只删目标块及其紧随的空行，绝不吞掉 `def` 或 `html` token）
  - `extractLexerBlocks(text)`（`js/mapping.js`）：委托 `buildBlocks(text)`，当 `marked` 未就绪或词法解析失败时返回 `null`

- [ ] **Step 1: 在 `tests/blocks.test.mjs` 中更新并新增测试**

```js
test('紧邻无空行的块（# H1\\nPara\\n）区间不含尾随换行，行数恒等于 lineEnd - lineStart + 1', () => {
  const doc = '# H1\nPara\n';
  const blocks = buildBlocks(doc);
  assert.equal(blocks.length, 2);
  assert.equal(doc.slice(blocks[0].start, blocks[0].end), '# H1');
  assert.equal(blocks[0].lineStart, 1);
  assert.equal(blocks[0].lineEnd, 1);
  assert.equal(doc.slice(blocks[1].start, blocks[1].end), 'Para');
  assert.equal(blocks[1].lineStart, 2);
  assert.equal(blocks[1].lineEnd, 2);
  const { text } = replaceBlock(doc, blocks, 0, '# H1改');
  assert.equal(text, '# H1改\nPara\n');
});

test('deleteBlock 删除块时保留块间的链接引用定义、脚注定义与原始 HTML 块', () => {
  const doc1 = 'para[^1]\n\n[^1]: note\n';
  assert.equal(deleteBlock(doc1, buildBlocks(doc1), 0), '[^1]: note\n');
  const doc2 = 'A\n\n[foo]: https://example.com\n\nB [foo]\n';
  assert.equal(deleteBlock(doc2, buildBlocks(doc2), 0), '[foo]: https://example.com\n\nB [foo]\n');
  const doc3 = 'A\n\n<div>raw</div>\n\nB\n';
  assert.equal(deleteBlock(doc3, buildBlocks(doc3), 0), '<div>raw</div>\n\nB\n');
});
```

- [ ] **Step 2: 运行测试验证失败**

Run: `node --test tests/blocks.test.mjs`
Expected: FAIL

- [ ] **Step 3: 实现 `js/blocks.js` 与 `js/mapping.js`**

- 按 Spec C3 与 D1 实现 `buildBlocks`、`replaceBlock`、`deleteBlock` 及 `extractLexerBlocks`。

- [ ] **Step 4: 运行测试验证通过**

Run: `node --test tests/blocks.test.mjs`
Expected: PASS

---

### Task 3: 修复虚拟列表双向几何高度（含收缩）、下方显示行号与 `debounce.cancel`（C4, I4）

**Files:**
- Modify: `js/utils.js`
- Modify: `js/inline-edit.js`
- Modify: `js/virtual-source.js`
- Test: `tests/virtual-source.test.mjs`（新增）

**Interfaces:**
- `debounce(fn, delay)` 返回带 `.cancel()` 的函数
- `onResize(visualRows: number, logicalLines: number)`
- `virtualSource.setEditRange({ lineStart, lineEnd, visualRows, logicalLines })`
- `virtualSource.updateEditRange({ visualRows, logicalLines })`

- [ ] **Step 1: 新建 `tests/virtual-source.test.mjs` 编写针对 `debounce.cancel` 及虚拟列表增删行几何/行号计算的失败测试**

- 测试场景：
  1. `debounce` 调用后 `.cancel()` 可阻止回调执行。
  2. 用轻量 mock DOM 测试 `createVirtualSource`：10 行文档编辑第 3–5 行（3 行）：
     - 扩展到 6 行（`visualRows: 6, logicalLines: 6`）时，总高度为 `13 * 22 = 286px`，原第 6 行的 `data-display-line` 与显示行号为 `9`；
     - 收缩到 1 行（`visualRows: 1, logicalLines: 1`）时，总高度为 `8 * 22 = 176px`，原第 6 行的 `data-display-line` 与显示行号为 `4`！

- [ ] **Step 2: 运行测试验证失败**

Run: `node --test tests/virtual-source.test.mjs`
Expected: FAIL

- [ ] **Step 3: 实现 `js/utils.js`、`js/inline-edit.js`、`js/virtual-source.js`**

- 按 Spec C4 与 I4 实现 `debounce.cancel`、`inline-edit.js` 的 `destroy()` 与 `(visualRows, logicalLines)` 回调、`virtual-source.js` 的正负双向 `visualDelta / logicalDelta`、分段 `lineAtOffset` 与 `data-display-line`。

- [ ] **Step 4: 运行测试验证通过**

Run: `node --test tests/virtual-source.test.mjs`
Expected: PASS

---

### Task 4: 修复 `app.js`、`file-system.js` 与文档（C2, I1-I6, D1-D4）

**Files:**
- Modify: `js/file-system.js`
- Modify: `js/app.js`
- Modify: `index.html`
- Modify: `README.md`

- [ ] **Step 1: 在 `js/file-system.js` 中补齐 `await getFile()` 后的 `if (stopped) return;` 守卫**
- [ ] **Step 2: 在 `js/app.js` 中合入全部修复**
  - **C1 基线**：`saveCurrentFile` 使用 `saveToHandle` 返回的 `encoded` 刷新 `state.fileParts / state.fileBreaks`，并重置 `state.diskDiverged = false`。
  - **C2 导出与 Mermaid**：维护 `trustedMermaidContainers = new WeakSet()`；`renderMermaidBlocks` 渲染时调用 `sanitizeMermaidSvg` 并登记 `WeakSet`；`addCopyCodeButtons` 跳过 `pre.mermaid-rendered`；`getExportableHtml` 在 `cloneNode` 前记录 `trustedFlags`，移除 `.copy-code-btn, .img-toolbar, .mermaid-error-copy`，用 `<template>` DOM `replaceWith` 回填可信 Mermaid SVG；强化 `sanitizeMermaidSvg` 协议白名单与标签过滤。
  - **C3 / D1 块表与删除**：`finishBlockEdit` 空块删除改调 `deleteBlock`；`markRenderElements` 直接将 `extractLexerBlocks` 结果缓存进 `state.blocks` 并绑定 `element`，删除 `renderMarkdown` 中清空 `state.blocks` 的两行；`applyBlockText` 同步 `state.blocksForText = state.rawText`；`ensureBlocks` 在 `state.editBlock` 存在时直接返回 `state.blocks`。
  - **C4 点击收尾**：`DOM.sourceCode` 的 `click / dblclick` 若检测到 `state.editBlock`，先读取 `targetLine = Number(lineDiv.dataset.displayLine || lineDiv.dataset.line)`，立即同步 `finishBlockEdit({ cancelled: false })`，再按 `targetLine` 跳转或进入新块编辑。
  - **I1 / I2 / I3 / I6 编辑细节**：`enterBlockEdit` 支持同块重入短路与 `targetStart >= prevEditEnd` 偏移补偿；`renderBlockOnly` 使用 `state.editDomLineStart / editDomLineEnd` 计算 `lineDelta` 并调用 `decorateExternalLinks(next)`；`discardEditSession` 调用 `inlineEditor?.destroy()`；`renderMarkdown` 末尾调用 `updateDirtyIndicator()`。
  - **I4 / I5 加载与冲突保护**：`loadFile` 先校验大小和扩展名，再拆 watcher（含取消 reload debounce）并递增 `loadGeneration`；`loadNonMarkdownFile` 全程校验 `loadGeneration`，转换成功后再改 `isConvertedPreview / title / savedText`；`renderMarkdown` 期间设置 `state.rendering` 阻止半状态进入编辑；`reloadFileDebounced` 在 `keepMine` 时更新 `state.lastStamp` 并标记 `state.diskDiverged = true`。
  - **D3 / D4 哈希与锚点**：`getImgInvertKey` 对 `src.length > 256` 用 `Math.imul` FNV-1a 哈希；`generateToc` 生成不冲突的语义化标题 `id`，TOC 与正文 `a[href^="#"]` 统一用 `document.getElementById(decodeURIComponent(...))` 跳转并联动源码。
- [ ] **Step 3: 更新 `index.html` 关于面板快捷键与 `README.md` 功能列表**
- [ ] **Step 4: 运行全量测试与语法检查**
  - Run: `node --check js/app.js && node --test tests/*.test.mjs`
  - Expected: 全部 PASS 且 0 语法错误
