# 片段就地编辑 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让用户在双栏阅读时双击任意块，就地编辑该块的 Markdown 源码，右侧预览只更新这一个块，`Ctrl+S` 写回原文件。

**Architecture:** 源码视图仍是虚拟列表，仅把当前编辑块的连续几行替换成一个绝对定位的 `textarea`；块区间由 `marked.lexer` 的 `token.raw` 精确定位（新增 `js/blocks.js` 纯函数模块）；预览更新只重新解析被编辑的块并替换对应 DOM 元素，永不整篇重渲染（兜底分支除外）。

**Tech Stack:** 原生 ES module、无构建链、无新增运行时依赖；测试用 Node 24 内建 `node --test`；DOM 行为用 `chrome-devtools-mcp` 脚本化验证。

**Spec:** `docs/superpowers/specs/2026-11-18-inline-block-editing-design.md`

## Global Constraints

- 不引入任何运行时第三方依赖，不新增构建步骤；新文件一律原生 ES module。
- 源码视图排版固定：行高 `22px`、字号 `13px`、等宽字体；编辑用 `textarea` 必须 `wrap="off"`。
- 同一时刻只允许一个块处于编辑态。
- 不可编辑：`hr`、原始 HTML 块、docx/pdf 转换预览。
- 写回文件必须保留原始 EOL（CRLF/LF）与 BOM。
- 快捷键：`Ctrl+S` 保存、`Ctrl+Shift+S` 导出 HTML。
- 所有提交使用中文 commit message，只做本地提交，不 push。

## Review Focus

- 用户在块内敲出空行（块分裂）：预览必须变成两个块，行号、目录、行数字符数同步正确。
- 用户清空块并确认删除：文档不残留多余空行，且可 undo 找回。
- 含 `<details>` 或未闭合 `<div>` 的文档（fallback 对齐）：仍可在源码侧编辑，预览不实时、不串行、不改错位置。
- CRLF + BOM 文件保存：除被编辑块外，磁盘字节完全不变。
- 中文输入法组合期间打字：预览不跳动、不吞字。

---

### Task 1: 块切分与偏移修正（纯逻辑）

**Files:**
- Create: `js/blocks.js`
- Test: `tests/blocks.test.mjs`

**Interfaces:**
- Consumes: `marked.lexer`（`vendor/marked.min.js`，页面已加载全局 `marked`；Node 测试里用 `createRequire` 加载同一文件）
- Produces:
  - `buildBlocks(rawText) -> Block[]`，`Block = { type, start, end, lineStart, lineEnd, editable }`，区间取 `token.raw` 全长（含尾随换行），块间分隔不属于任何块
  - `blockAtLine(blocks, line) -> Block | null`
  - `replaceBlock(rawText, blocks, index, newText) -> { text, blocks }`（返回替换后的原文与修正后的块表；原文块尾以 `\n` 结尾则替换后补回一个 `\n`）
  - `normalizeBlockText(text) -> string`（去掉尾部空行/换行）

- [ ] **Step 1: 写失败测试**

```js
// tests/blocks.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildBlocks, blockAtLine, replaceBlock, normalizeBlockText } from '../js/blocks.js';

const require = createRequire(import.meta.url);
const { marked } = require('../vendor/marked.min.js');

const DOC = '# 标题\n\n第一段。\n\n- a\n- b\n\n```js\nconst x = 1;\n```\n\n| h |\n| - |\n| v |\n';

test('每个块区间恰好等于对应 token 的 raw，且再 lex 只得到一个同类型 token', () => {
  const tokens = marked.lexer(DOC).filter(t => !['space', 'def', 'html'].includes(t.type));
  const blocks = buildBlocks(DOC);
  assert.equal(blocks.length, tokens.length);
  blocks.forEach((b, i) => {
    assert.equal(DOC.slice(b.start, b.end), tokens[i].raw);
    const again = marked.lexer(DOC.slice(b.start, b.end)).filter(t => !['space', 'def'].includes(t.type));
    assert.equal(again.length, 1);
    assert.equal(again[0].type, tokens[i].type);
  });
});

test('块类型、行号与可编辑标记', () => {
  const blocks = buildBlocks(DOC);
  assert.deepEqual(blocks.map(b => b.type), ['heading', 'paragraph', 'list', 'code', 'table']);
  assert.equal(blocks[0].lineStart, 1);
  assert.equal(blocks[3].lineStart, 8);
  assert.equal(blocks[4].lineStart, 12);
  assert.ok(blocks.every(b => b.editable));
});

test('hr 进块表但不可编辑（保证与预览顶层元素按下标对齐）', () => {
  const blocks = buildBlocks('# t\n\n---\n\n尾\n');
  assert.deepEqual(blocks.map(b => b.type), ['heading', 'hr', 'paragraph']);
  assert.equal(blocks[1].editable, false);
});

test('blockAtLine 命中块内部任意行', () => {
  const blocks = buildBlocks(DOC);
  assert.equal(blockAtLine(blocks, 10).type, 'code');
  assert.equal(blockAtLine(blocks, 99), null);
});

test('替换块后，后续块偏移与行号被修正', () => {
  const blocks = buildBlocks(DOC);
  const replaced = '第一段改长了一点点，多了两行\n依旧同段。';
  const { text, blocks: next } = replaceBlock(DOC, blocks, 1, replaced);
  assert.equal(next.length, blocks.length);
  assert.equal(next[2].lineStart, 6);            // 原 5，段落后移 1 行
  assert.equal(text.slice(next[2].start, next[2].end), '- a\n- b');
  assert.equal(next[3].lineStart, 9);
  assert.equal(next[4].lineStart, 13);
});

test('末块的尾换行不被吃掉', () => {
  const blocks = buildBlocks('# t\n\n尾\n');
  const { text } = replaceBlock('# t\n\n尾\n', blocks, 1, '尾改了');
  assert.equal(text, '# t\n\n尾改了\n');
});

test('normalizeBlockText 去掉尾部空行', () => {
  assert.equal(normalizeBlockText('abc\n\n\n'), 'abc');
  assert.equal(normalizeBlockText('a\nb'), 'a\nb');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test tests/blocks.test.mjs`
Expected: FAIL，报 `Cannot find module '../js/blocks.js'`

- [ ] **Step 3: 实现 `js/blocks.js`**

实现要点（签名已定，正文自写）：
- 用 `marked.lexer(rawText)` 遍历 token；**跳过 `space`/`def`/`html`，保留 `hr`**（预览顶层元素集合包含 `hr`，不保留会整体错一位）；跳过的 token 用 `indexOf(token.raw, cursor)` 推进游标（照抄 `js/mapping.js` 的游标策略）。
- 每个保留的 token 记录 `start = indexOf(token.raw, cursor)`、`end = start + token.raw.length`（含尾随换行）；行号用 `countNewlines`（`js/utils.js`）累加；`editable = token.type !== 'hr'`。
- `replaceBlock`：`suffix = 原块文本以 '\n' 结尾 ? '\n' : ''`；`text = raw.slice(0, b.start) + normalizeBlockText(newText) + suffix + raw.slice(b.end)`；对其后块做 `delta = 新块长度 − 旧块长度` 与行号差修正。
- Node 下取 `marked`：`const require = createRequire(import.meta.url); const { marked } = require('../vendor/marked.min.js');`；浏览器下用全局 `marked`（`globalThis.marked`）。
- 若 `marked` 不可用或 `lexer` 抛错，返回空数组（调用方据此禁用编辑）。

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test tests/blocks.test.mjs`
Expected: PASS（5 tests）

- [ ] **Step 5: 提交**

```bash
git add js/blocks.js tests/blocks.test.mjs
git commit -m "feat(edit): 块切分与偏移修正（纯逻辑）"
```

---

### Task 2: 源码区编辑区间与输入框

**Files:**
- Modify: `js/virtual-source.js`（`paint()` 跳过编辑区间、暴露 `setEditRange` / `clearEditRange`）
- Create: `js/inline-edit.js`
- Modify: `css/app.css`
- Modify: `index.html`（如需容器）

**Interfaces:**
- Consumes: Task 1 的 `Block`
- Produces:
  - `virtualSource.setEditRange(block)` / `virtualSource.clearEditRange()`
  - `openInlineEdit({ container, block, value, onInput, onDone }) -> { getValue, close, focus }`
  - `closeInlineEdit()`

- [ ] **Step 1: 写浏览器验证脚本（失败的检查）**

在页面控制台执行（等价于自动化步骤）：

```js
// 期望失败：现在没有 inline edit
document.querySelector('.source-inline-editor') === null   // → true（尚未实现）
```

- [ ] **Step 2: 运行确认当前行为**

用 `chrome-devtools-mcp` 打开 `http://127.0.0.1:<port>/index.html`，拖入一个 `.md`，执行 Step 1 的表达式；另执行
`document.querySelectorAll('.source-line').length` 记录基线（只渲染可视区，应为几十行）。

- [ ] **Step 3: 实现编辑区间**

- `virtual-source.js`：新增内部状态 `editRange`；`paint()` 生成行 HTML 时跳过 `[lineStart, lineEnd]` 区间；在该区间的绝对位置（`(lineStart-1) * 22`）插入/复用一个 `div.source-inline-editor` 容器，其高度 = `(lineEnd-lineStart+1) * 22`。
- `js/inline-edit.js`：在容器内建 `textarea`（`wrap="off"`、`spellcheck=false`），样式与 `.source-line` 完全一致（`font: 13px/22px monospace`、`padding: 0 12px`、背景 `var(--source-bg)`、前景 `var(--source-text)`、无边框、`resize: none`、`white-space: pre`、`overflow: auto`）；左侧画行号 gutter（同 `.source-line-num` 宽度 44 px），随 `textarea.scrollTop` 重新编号。
- `js/app.js`：**不要另绑监听器**——现有 `#sourceCode` 的 `dblclick` 已指向 `onSourceLine`（滚动预览）。在同一个 handler 里先判断：`blockAtLine(blocks, Number(lineDiv.dataset.line))` 命中可编辑块则进入编辑并 `preventDefault()`，否则维持原来的滚动行为。
- 入口守卫（在 `app.js` 的入口函数里集中判断）：`state.isConvertedPreview` 为真、块类型为 `hr`、块类型为 `html`（`buildBlocks` 本就不产出 `hr`/`html`，仍要显式判断 `block == null`）时直接返回，不进入编辑。
- `css/app.css`：新增 `.source-inline-editor`、`.source-inline-gutter` 规则，颜色走既有 CSS 变量。

- [ ] **Step 4: 浏览器验证**

用 `chrome-devtools-mcp` 断言：
- `document.querySelector('.source-inline-editor').getBoundingClientRect().top` 与目标块首行 `.source-line[data-line="<lineStart>"]` 的 `top` 相差 ≤ 1 px；
- 编辑区间内不再有 `.source-line[data-line]`；
- 输入 10 行后 `textarea.scrollHeight` 增大而其它行位置不变。

- [ ] **Step 5: 提交**

```bash
git add js/virtual-source.js js/inline-edit.js css/app.css
git commit -m "feat(edit): 源码区支持单块就地编辑"
```

---

### Task 3: 增量预览（单块重渲染）

**Files:**
- Modify: `js/app.js`（新增 `renderBlockOnly()`；输入事件接到 `openInlineEdit` 的 `onInput`）
- Modify: `js/mapping.js`（如需暴露顶层元素定位）

**Interfaces:**
- Consumes: Task 1 的 `replaceBlock`、`buildBlocks`；Task 2 的 `openInlineEdit`
- Produces: `renderBlockOnly({ block, index, newText }) -> { ok: boolean, reason?: string }`

- [ ] **Step 1: 写纯逻辑测试（多块拆分判定）**

```js
// tests/blocks.test.mjs 追加
test('块内出现空行时切出多个可渲染 token', async () => {
  const { countRenderableTokens } = await import('../js/blocks.js');
  assert.equal(countRenderableTokens('一段话'), 1);
  assert.equal(countRenderableTokens('一段话\n\n又一段'), 2);
  assert.equal(countRenderableTokens('```js\nx\n```'), 1);
});
```

Run: `node --test tests/blocks.test.mjs` → FAIL（未导出）

- [ ] **Step 2: 实现 `countRenderableTokens`**

在 `js/blocks.js` 中实现（`marked.lexer(text)` 后过滤 `space`/`def`），跑测试至 PASS。

- [ ] **Step 3: 实现 `renderBlockOnly` 并接线**

- **冻结判定（先做，命中就返回）**：`block.element` 不存在（fallback 文档）、`newText` 含落单围栏（``` / ~~~）或块级 HTML 起始标签、`newText` 含 `][`（引用式链接）或 `[^`（脚注）。命中时只记 `pendingText = newText`、`setStatus('预览已暂停，结束编辑后更新', 'info')`，**不解析、不渲染、不调用 `renderMarkdown`**（它会 `setLines` 重建源码列表、销毁输入框）。
- **写回内存原文（第一步，先于任何 DOM 操作）**：`state.rawText = replaceBlock(state.rawText, blocks, index, newText).text`，同时得到修正后的块表。
- 取 `newText` → `marked.parse(newText)` → `DOMPurify.sanitize(...)`（与 `renderMarkdown` 同参数）。
- **顶层 tagName 相同**才 `element.innerHTML = cleanHtml`；tagName 不同（`h1`→`h2`、`ul`→`ol`、`p`→`pre`）必须整体替换 `outerHTML`，否则会产生 `<h1><h2>…</h2></h1>` 这类非法嵌套，让 `tokenMatchesDom` 永久失配。
- `countRenderableTokens > 1`（块被拆开）：用 `template` 解析出的 N 个顶层节点整体替换，并 `buildBlocks` 重建块表。
- **重挂映射属性**：替换/新增的每个顶层节点写 `render-element`、`data-el-idx`、`data-source-line`（与 `markRenderElements` 的约定一致），其后元素 `elIdx` 重排，保证与 `lineMappings` 一一对应；不重挂会导致预览点击、目录跳转、导出全部错位。
- **块级后处理**：把 `renderKaTeX()`、`addCopyCodeButtons()`、`setupImageLightbox()` 改为接受可选 `root = DOM.content`，只对本块调用；块内含 `pre code.language-mermaid` 时延后 500 ms 调 `renderMermaidBlocksIn(block.element)`（新增 scoped 版本）。hljs 只处理本块 `pre code`。
- **行映射与统计**：其后 `lineMappings` 的 `sourceLine/sourceEndLine` 加行号差；`generateToc()` 重算目录；`DOM.statsInfo` 用**差量**更新（`行数 += 新块行数 − 旧块行数`，字符数同理），禁止对全文 `split`/`replace`（10 MB 全文统计实测 145 ms/次）。
- **编辑期间不刷新源码虚拟列表**：增量路径不得调用 `virtualSource.setLines`。
- 编辑结束（`onDone`）：`virtualSource.clearEditRange()` → `virtualSource.setLines(state.rawText)` → 恢复 `sourceBody.scrollTop` 到该块首行；若本次编辑曾被冻结，此时才调用整篇 `renderMarkdown`。
- 失败或异常：冻结 + 提示，**不在编辑态内**调用 `renderMarkdown`。

- [ ] **Step 4: 浏览器验证**

`chrome-devtools-mcp`：
1. 记录除目标块外所有顶层元素的 `outerHTML` 数组。
2. 双击源码行进入编辑，输入新文本，等待 300 ms。
3. 断言：目标块文本已更新；其它块的 `outerHTML` **逐项相等**；`#statsInfo` 行数变化符合预期。

- [ ] **Step 5: 提交**

```bash
git add js/app.js js/blocks.js js/mapping.js tests/blocks.test.mjs
git commit -m "feat(edit): 预览按块增量更新"
```

---

### Task 4: 保存链路（写回 / 权限 / EOL+BOM）

**Files:**
- Create: `js/save.js`
- Modify: `js/app.js`（`Ctrl+S`、脏状态、`beforeunload`、watcher 自写识别、`state.currentFileHandle`）
- Test: `tests/save.test.mjs`

**Interfaces:**
- Produces:
  - `detectEol(text) -> '\r\n' | '\n'`
  - `detectBom(bytes) -> boolean`
  - `encodeForWrite(normalizedText, { eol, bom }) -> string`
  - `saveToHandle(handle, text, { eol, bom }) -> Promise<{ size, lastModified }>`

- [ ] **Step 1: 写失败测试**

```js
// tests/save.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectEol, encodeForWrite } from '../js/save.js';

test('detectEol 识别 CRLF 与 LF', () => {
  assert.equal(detectEol('a\r\nb\r\n'), '\r\n');
  assert.equal(detectEol('a\nb\n'), '\n');
});

test('encodeForWrite 还原 EOL 与 BOM', () => {
  assert.equal(encodeForWrite('a\nb', { eol: '\r\n', bom: false }), 'a\r\nb');
  assert.equal(encodeForWrite('a\nb', { eol: '\n', bom: true }).charCodeAt(0), 0xFEFF);
});

test('detectBom 识别 UTF-8 BOM 字节', async () => {
  const { detectBom } = await import('../js/save.js');
  assert.equal(detectBom(new Uint8Array([0xEF, 0xBB, 0xBF, 0x61])), true);
  assert.equal(detectBom(new Uint8Array([0x61, 0x62])), false);
});

test('只有被编辑的块改变（模拟）', () => {
  const original = 'a\r\n\r\nb\r\n';
  const edited = 'a改\r\n\r\nb\r\n';
  assert.equal(encodeForWrite(edited.replace(/\r\n/g, '\n'), { eol: '\r\n', bom: false }), edited);
});
```

- [ ] **Step 2: 跑测试确认失败** → `node --test tests/save.test.mjs`，FAIL（模块不存在）

- [ ] **Step 3: 实现 `js/save.js` 与接线**

- `saveToHandle`：`queryPermission` → 必要时 `requestPermission`（在 `Ctrl+S` 手势内）→ `createWritable()` → `write(encodeForWrite(...))` → `close()` → 重新 `getFile()` 取 `size/lastModified` 返回。
- `app.js`：`state.currentFileHandle` 在 `loadFile`/`loadNonMarkdownFile` 的 `opts.handle` 处保存；`state.savedText` 记录最近保存内容；脏 = `rawText !== savedText`。
- **BOM/EOL 采集**：`loadFile` 改用 `file.arrayBuffer()` 读字节 → 前 3 字节为 `EF BB BF` 则记 `bom=true` → `new TextDecoder('utf-8').decode(bytes)` → 首个 `\n` 前是否有 `\r` 决定 `eol` → 归一化后交给 `renderMarkdown`。必须在 `renderMarkdown` 内部归一化之前完成，否则拿不到原始信息。
- watcher：`onChange` 里若 `size:lastModified` 等于保存后记录值 → 忽略。
- `app.js`：`Ctrl+S` 保存（有 handle → 写回；无 handle → `Blob` 下载 `原名.md`，`text/markdown`）；`Ctrl+Shift+S` 导出 HTML——注意 Shift+S 的 `e.key` 是 `'S'`，分支里必须用 `e.key.toLowerCase()`，否则既不会导出、又会落到浏览器原生保存。
- `beforeunload`：脏时拦截。
- 标题：脏时前缀 `● `。

- [ ] **Step 4: 跑测试确认通过** → `node --test tests/save.test.mjs`，PASS（3 tests）

- [ ] **Step 5: 手工验证写回**

用 `chrome-devtools-mcp` + 系统文件选择器（需人工点一次）：选一个 CRLF 的 `.md`，改一个字，`Ctrl+S`，再用 `xxd` 断言除该处外字节未变、保存后未触发重载。

- [ ] **Step 6: 提交**

```bash
git add js/save.js js/app.js tests/save.test.mjs
git commit -m "feat(edit): 写回保存，保留原始换行与 BOM"
```

---

### Task 5: 预览双击联动、Esc 还原、块级 undo、冲突与窄屏

**Files:**
- Modify: `js/app.js`、`js/inline-edit.js`、`css/app.css`

**Interfaces:**
- Consumes: Task 1–4 的全部接口
- Produces: `enterEditFromPreview(event)`, `cancelEdit()`, `pushUndo(entry)` / `popUndo()`

- [ ] **Step 1: 写失败检查（浏览器）**

```js
// 期望当前为 false
typeof window.__markpane_test__?.cancelEdit === 'function'
```

- [ ] **Step 2: 实现**

- 预览 `dblclick`：`e.target.closest('a, img')` 时忽略；否则用 `block.element` 反查块索引 → `setLayout('split')`（窄屏 `setLayout('source')`）→ 滚到 `lineStart` → 进入编辑；无 `element` 时只滚不编。
- 结束编辑的三个入口：`Ctrl+Enter`、点击编辑框以外的地方、双击另一个块（先结束当前块）；统一走 `onDone`（保留改动）。
- `Esc`：用进入编辑时的快照还原该块（`replaceBlock` + 重渲染），恢复光标/滚动，不标记为脏。
- 块级 undo：每次提交前压入 `{ start, oldText, newText }`（栈 20）；非编辑态 `Ctrl+Z` 撤销栈顶（编辑态交给 textarea）。撤销时用反向替换改写 `state.rawText`、重建块表并重渲染该块（与增量路径共用同一函数，`newText = oldText`）。
- 外部改动冲突：watcher 发现 `stamp` 变化且 `dirty` → 状态栏三选（重载 / 覆盖 / 另存），阻塞自动重载。
- 空块删除确认：`newText.trim() === ''` 时 `confirm('删除这个块？')`，确认后连紧随的分隔空行一起删。

- [ ] **Step 3: 浏览器验证**

`chrome-devtools-mcp`：
1. 双击预览段落 → 断言源码面板出现 `.source-inline-editor` 且首行 = 该块 `lineStart`。
2. 输入后按 `Esc` → 断言该块 HTML 与编辑前一致。
3. 修改后结束编辑，非编辑态 `Ctrl+Z` → 断言回到修改前文本。

- [ ] **Step 4: 提交**

```bash
git add js/app.js js/inline-edit.js css/app.css
git commit -m "feat(edit): 预览双击联动与撤销"
```

---

### Task 6: 回归与真机验证

**Files:** 无新增（仅修复回归问题）

- [ ] **Step 1: 只读路径回归**：打开 ≤50 KB、1 MB 两个文件，确认滚动、搜索、目录、同步滚动、导出 HTML、主题切换与改动前一致。
- [ ] **Step 2: 边界矩阵**：块类型全覆盖（标题/段落/列表/引用/代码/mermaid/表格/HTML/hr）、引用式链接、脚注、空块删除、`<details>` 文档（fallback）。
- [ ] **Step 3: 真机**：Linux 桌面 Chrome（PWA 双击 `.md`）与 Windows 客户机（`vmcp`，CRLF 文件）各跑"打开→编辑→保存→外部改动→重开"。
- [ ] **Step 4: 提交**

```bash
git add -A
git commit -m "test(edit): 片段编辑回归与真机验证"
```

---

## 实施记录（与计划的偏离）

实施过程中按实际情况做了以下裁决，均已生效并有验证：

1. **结构变化一律"冻结预览"**，不再做"1 个元素替换成 N 个"。触发条件：块被拆开（空行）、落单围栏、块级 HTML 起始、引用式链接/脚注、mermaid、fallback 无元素绑定。代价：这类编辑的预览要等结束编辑才更新；收益：避免编辑态内调用 `renderMarkdown` 重建源码列表。
2. **外部改动冲突用 `confirm` 二选一**（保留我的 / 重载），未做状态栏三选；"另存为"由"无句柄下载"覆盖。
3. **块索引改为按需构建**（`ensureBlocks()`）：打开文件不再多跑一遍全量 `marked.lexer`，成本（1 MB 约 0.4–1 s）挪到第一次进入编辑时。
4. **编辑器容器随内容伸缩并遮住下方若干行**（`updateEditRange`），而不是固定块高内部滚动——避免 1 行段落只能看到 22 px 输入区。
5. **保存链路用 OPFS 真句柄验证**：BOM（EF BB BF）、CRLF、末尾换行在写回后均保持，只有被编辑的文本变化。
6. **未做**：Windows/Linux 真机双击 `.md` 的端到端验证（需要 vmcp/桌面环境，留待真机阶段）；`mermaid` 块的增量渲染（当前走冻结）。

## 最终评审与修复（2026-11-18）

独立评审（fresh context）在 `5c0943f` 上给出 2 Critical / 6 Important / 2 Minor，全部复现后一次修复完毕（`662c41c`）：

| # | 级别 | 问题 | 修复 |
|---|---|---|---|
| 1 | Critical | 结束编辑丢弃 textarea 终值（防抖窗口内点别处/Ctrl+Enter 丢最后输入） | `finishBlockEdit` 先应用终值再收尾 |
| 2 | Critical | 外部改动自动重载不刷新 BOM/EOL/保存基线，之后保存会把 CRLF 整篇改回 LF | 重载改 `arrayBuffer` + 重置 `savedText/lastStamp/fileEol/fileBom` |
| 3 | Important | 整篇重渲染后 undo 必失败；拆分编辑撤销会复制内容 | undo 改为整篇快照回放（20 步 / 8 MB 上限） |
| 4 | Important | 清空块未确认、残留空行、不可撤销 | 确认后连同后随分隔空行整段删除 |
| 5 | Important | 冻结类提交后脏标记丢失；转换预览误触发 beforeunload | 收尾统一刷新脏标记；转换预览建立保存基线并在 beforeunload 排除 |
| 6 | Important | fallback 文档预览双击会编辑错块 | 要求 `block.element === el`，否则只滚不编 |
| 7 | Important | 冻结往返后 `lineMappings` 漂移 | 记录 `editFreezeEver`，一旦冻结过，结束编辑整篇重建 |
| 8 | Important | `renderMarkdown` 重入导致源码面板停留在旧文档 | 抽 `discardEditSession()`，整篇渲染只丢弃会话不反向渲染 |
| 9 | Minor | 切换块时旧编辑器 blur 关掉新编辑器 | `onDone` 校验 editor 身份 |
| 10 | Minor | 编辑代码块后复制按钮消失 | `addCopyCodeButtons` 处理 root 自身 |

验证：`node --test` 12/12；浏览器实测覆盖上述 1–10 条场景（提交终值、拆分后撤销、清空删除、fallback 双击、复制按钮、切换块、冻结往返映射）。

## 第二轮对抗评审与修复（2026-12-13）

用户要求再审查测试。独立评审（fresh context，真实 Chrome + OPFS 真句柄 + FileSystemObserver 实测）在第一轮修复基础上又发现 3 Critical / 5 Important / 2 Minor，全部修复（`ff03761`）：

| # | 级别 | 问题 | 修复 | 验证 |
|---|---|---|---|---|
| C1 | Critical | Ctrl+S/下载/导出/复制不冲刷编辑会话，防抖窗口内最后输入丢失；关页不拦截 | 这些操作前先 finishBlockEdit；beforeunload 纳入编辑态脏判定 | 实测：窗口内输入 XYZ 立即 Ctrl+S，下载含 XYZ |
| C2 | Critical | savedText 在写盘 await 后用实时 rawText，写盘期间继续输入被误判已保存 | 写盘前定格 textToSave，savedText=textToSave | 代码核实（全路径需 OS 选择器，无法自动化） |
| C3 | Critical | 冻结/删除收尾后切换块产生孤儿引用，输入静默丢弃；空块删除 index<0 截断到文件尾 | enterBlockEdit 在 finish 后按内容+位置重解析目标块；index<0 拒绝删除；renderMarkdown generation 重入保护 | 实测：冻结后切换块输入正常应用；空块删除只删该块 |
| I4 | Important | wasFrozen 在终值应用前定格，终值触发冻结跳过整篇重建 | wasFrozen 移到终值应用之后 | 实测：终值含落单围栏，结束后整篇重建、状态栏不再谎报 |
| I5 | Important | 外部改动撞编辑会话静默重载丢输入；重载防抖窗口内提交也丢 | onChange 把编辑会话视同脏；重载前收尾会话并复查 | 代码核实 |
| I6 | Important | saveToHandle 写失败 finally close() 提交半截内容改坏原文件 | 改 try/catch abort | 实测：模拟写失败，原文件完整保留 |
| I7 | Important | 自写识别竞态，watcher 先于保存收尾误报外部修改 | saving 标志 + watcher 推迟比对 | 代码核实 |
| I8 | Important | 转换预览保存基线未建立，只读预览弹无意义 confirm | 转换成功后 savedText=rawText+lastStamp；提取为空重置标记 | 代码核实 |
| M9 | Minor | 增量替换不刷新后续元素 data-source-line | 位移循环同步写 dataset | 代码核实 |
| M10 | Minor | 无改动提交污染 undo 栈；编辑期间脏标记不刷新 | 有改动才入栈；applyBlockText 刷新脏标记 | 实测：无改动提交后 undo 提示"没有可撤销" |

回归实测：增量只改目标块、三次编辑三次撤销精确还原、Esc 还原、CRLF+BOM 往返保真、控制台 0 error、node --test 12/12。

**验证边界**：C2/I5/I7/I8 涉及"带文件句柄的完整保存/watcher 路径"，需 OS 文件选择器授权（无法自动化），已逐行核实补丁逻辑正确；其余均浏览器实测。Windows 真机 CRLF 写回仍待真机环境。

## Windows 真机验证（2026-12-13，aigc-wpstest7 / Win10 + Edge 159）

本地 vbox-win10 因沙箱无 root、/dev/vboxdrv 设备节点缺失无法启动；改用在线远程 Win10 真机 aigc-wpstest7（Edge 159.0.4402.55，Chromium 内核）。经 vmcp 部署 markpane（PowerShell HttpListener 静态服务 :8088）+ Edge CDP（vm_tunnel 9222）+ UIA 操作系统文件对话框驱动。

| 场景 | 结果 | 证据 |
|---|---|---|
| 文件选择器拿真实句柄 | ✅ | 状态栏「已开启文件监听」；CRLF 文件解析 9 行 |
| 编辑 → 真实 Ctrl+S → 权限弹窗「保存更改」→ 写回 NTFS | ✅ | 字节：BOM EF BB BF 保留、全 CRLF（bareLF=0）、尾换行保留、仅改块变化 |
| 第二次保存（权限已授予，无弹窗） | ✅ | 数据正确写入（118 字节） |
| 外部改动 → 自动重载 | ✅ | 页面显示外部内容、统计更新 |
| 自写保存误报「自动重载失败」 | 🐛→✅ | 真机测出 I7 竞态（推迟复核复用过期 File 快照）；修复后显示「已保存」无错误（54e226e） |

**真机新增修复**：`54e226e` 自写识别推迟复核改用 `handle.getFile()` 新鲜快照（此前复用写入中途的过期快照导致误判外部改动 + 重载失败）。

**验证边界**：合成 `dispatchEvent` 不带用户激活，首次保存的 `requestPermission` 弹窗须用真实按键（CDP `Input.dispatchKeyEvent`）触发——已用真实 Ctrl+S + UIA 点击「保存更改」走通完整真实用户路径。

## 第二阶段对抗评审（2026-12-14，fresh subagent）与修复

评审 HEAD=1162bf6，报 1 Critical + 4 Important + 4 Minor。Critical/Important 一轮修复（`d165b62`），均浏览器/单测验证：

| # | 级别 | 问题 | 修复 | 验证 |
|---|---|---|---|---|
| C1 | Critical | mermaid 异步窗口内块索引/源码视图滞后于 rawText，进入编辑按旧偏移切新文本→改坏/删错块 | 块索引失效提前到 rawText 更新时（同步）；ensureBlocks 加 rawText 指纹 | 实测窗口内双击编辑值=正确片段 |
| I2 | Important | normalize 吞末行行内尾随空白（硬换行/缩进代码） | 只剥尾部空行 | 单测 14/14 |
| I3 | Important | 快捷引用 [foo] 编辑后预览永久字面 | 含定义时含 [ 编辑冻结→整篇恢复链接 | 实测 hasLink=true |
| I4 | Important | 段落改列表项与后列表合并→预览双 UL/块表漂移 | 新文本+分隔+邻块一起 lex，边界变化冻结 | 实测单 UL 3 项 |
| I5 | Important | downloadCopy 更新 savedText→脏标记/关页保护消失、毒化保存基线 | 下载不更新 savedText | 实测下载后仍 ● |

### Minor M6-M9（已于 d8ed106 修复）

- M6 freeze 正则兼容 ~~~mermaid，编辑后图不再变回源码（实测 afterSvg=true）
- M7 外部改动脏确认统一在 reloadFileDebounced 一处，去掉 watcher 重复 confirm
- M8 replaceBlock 按新文本更新块 type（实测标签「修改标题」）
- M9 混合 CRLF/LF 逐行保留未改动行原始换行；detectEol 改多数派（单测覆盖）

### 评审确认无问题

单块编辑后续偏移/行号无漂移；EOF 尾换行/BOM/CRLF 保真；hr 对齐；几何 22px/44px 一致；undo/redo n 步双栈顺序；Esc/提交终值/删除 index<0 回退；写失败 abort；Tab 选区数学。
