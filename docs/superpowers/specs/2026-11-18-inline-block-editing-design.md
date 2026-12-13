# 片段就地编辑 + 预览按块增量更新 设计（v3）

> 日期：2026-11-18（v3：两阶段审核后修订）
> 主题：给只读渲染器加入「源码片段编辑 + 实时预览 + 写回原文件」
> 状态：已定稿，待实施
> 前置阅读：`docs/superpowers/specs/2026-08-20-editing-feature-analysis.md`（旧分析）

---

## 一、一句话

源码视图仍是虚拟列表，**只把"当前编辑的那一个块"的几行换成输入框**；打字后只重新渲染这一个块。不需要任何编辑器库。

## 二、为什么不是旧方案

旧分析认为「虚拟滚动 + 原生编辑基本不可兼得」，只给了整篇 `<textarea>` 与 CodeMirror 两条路。本方案是第三条：编辑区间只覆盖一个连续块，区间之外继续虚拟渲染。

| 旧结论 | 本方案 |
|---|---|
| `<textarea>` 无法虚拟化 | 只有一个块是 textarea，其余仍是虚拟行 |
| 行号要和 textarea 滚动同步 | textarea 顶部对齐 `(起始行-1)×22px`，行号用独立 gutter |
| 大文件编辑卡 | 只解析/渲染一个块（结构变化时冻结预览，见 §7.2） |

被否方案：整篇 textarea（1 MB ≈ 5.5 s/次）、Ace/CodeMirror（479 KB + 10–15× 内存，且不解决全量渲染瓶颈）、预览区原地编辑（丢源码参照）、富文本框架（Markdown 保真不可控）。

## 三、目标 / 非目标 / 反目标

**目标**：读文档时双击一段就地改，右侧预览只更新这段；`Ctrl+S` 写回原文件。

**非目标（v1）**：新增块、删除整个块（清空内容除外）、块排序、列表项级编辑、富文本、docx/pdf 编辑、移动端手势、协作、编辑 `hr` / 块级 HTML / 链接定义行（`[ref]: url`）。

**反目标**：
1. 块边界算错改坏文档；
2. 实时更新引起整页重排或阅读位置跳动；
3. 无写权限时静默丢弃改动；
4. 保存一次把 CRLF 文件整篇变 LF，或吞掉文件末尾换行。

## 四、代码事实（已逐条核对）

| 事实 | 位置 |
|---|---|
| 源码视图虚拟列表：22 px 行高、13 px 等宽、`white-space: pre` + 省略号 | [virtual-source.js](../../../js/virtual-source.js)、[app.css](../../../css/app.css) |
| `paint()` 会重建 `windowEl.innerHTML`；`setLines()` 还会把 `scrollTop` 归零 | [virtual-source.js](../../../js/virtual-source.js) |
| 现有 token 跳过集合是 `space`/`def`/`html`，而预览顶层元素集合（`topTags`）**包含 `hr`、不包含 `div`** | [mapping.js](../../../js/mapping.js) |
| `assignMapping()` 是唯一写入 `render-element` / `data-el-idx` / `data-source-line` 的地方；预览点击、目录跳转、导出都依赖它 | [app.js](../../../js/app.js) |
| `state.rawText` 只在 `renderMarkdown()` 内被写入 | [app.js](../../../js/app.js) |
| `renderMarkdown()` 会 `showLoading` + `setLines` + 重建 DOM —— **不能在编辑态内调用** | [app.js](../../../js/app.js) |
| `#sourceCode` 已绑定 `click` 与 `dblclick` → `onSourceLine`（滚动预览） | [app.js](../../../js/app.js) |
| 加载路径 `readAsText(file, 'UTF-8')` 会吞掉 BOM；`renderMarkdown` 会把 `\r\n` 归一化为 `\n` | [app.js](../../../js/app.js) |
| 统计数据靠 `text.split('\n')` + `replace(/\s+/g,'')`，是 O(全文) | [app.js](../../../js/app.js) |
| 全量渲染约 5.5 s/MB；统计 10 MB 约 145 ms/次 | 实测 |
| `Ctrl+Shift+S` 的 `e.key` 是 `'S'`，不是 `'s'` | 实测 |
| SW 不缓存；布局三态 split/render/source | [sw.js](../../../sw.js)、`setLayout()` |

## 五、交互规格

| 场景 | 行为 |
|---|---|
| 双击源码区某行 | 该块进入编辑；块内几行换成 textarea（行号保留），其余行不变 |
| 双击预览区某个块 | 源码滚到该块首行 + 进入编辑；`block.element` 不存在时只滚不编 |
| 双击链接 / 图片 | 不进入编辑 |
| 打字 | 停顿 200 ms 后只重渲染该块；**命中冻结条件时预览暂停**（见 §7.2） |
| `Esc` | 放弃本次修改，块还原为进入前内容 |
| `Ctrl+Enter` / 点击别处 | 结束编辑；若预览曾被冻结，此刻整篇重渲染一次 |
| `Ctrl+S` | 写回原文件；无句柄则下载 |
| `Ctrl+Shift+S` | 导出 HTML（判断用 `e.key.toLowerCase()`） |
| `Ctrl+Z` | 编辑态内：textarea 原生撤销；非编辑态：撤销最近一次块提交（栈 20，反向替换并重渲染该块）；不做 redo |
| 仅渲染布局 | 双击预览块 → 切双栏再进入编辑 |
| 窄屏（≤900 px） | 双击预览块 → 切 `source` 全宽布局再进入编辑 |
| 空块 | 确认后删除该块及其后的分隔空行，可 undo 找回 |
| 并发 | 同一时刻只有一个块在编辑；双击另一块先结束当前块 |

## 六、数据模型（新增 `js/blocks.js`）

### 6.1 块区间

```js
{
  type,                  // heading | paragraph | list | code | table | blockquote | hr
  start, end,            // token.raw 的字符区间 [start, end)，通常含尾随换行
  lineStart, lineEnd,
  editable               // type !== 'hr'；html 与 def 根本不进块表
}
```

- **过滤规则与现有映射一致**：跳过 `space`/`def`/`html`，**保留 `hr`**——因为预览顶层元素集合包含 `hr`，块与元素按下标对齐才不会整体错位。`hr` 通过 `editable=false` 禁止编辑。
- 块间分隔（`space` 与 `def` 的内容）不属于任何块，由系统持有；textarea 里只有块内容。
- 提交时保留块的尾随换行：原 `raw` 以 `\n` 结尾则新文本也补回一个 `\n`（避免吃掉文件末尾换行）。

### 6.2 提交后的状态更新（缺一不可）

1. `state.rawText = replaceBlock(...).text` —— **第一步**，脏标记、保存、复制、导出、搜索都读它。
2. 修正其后块的 `start/end/lineStart/lineEnd`（O(块数) 整数运算）。
3. 修正 `state.lineMappings` 行号；块被拆分时重建受影响条目。
4. 重挂映射属性：新节点必须带 `render-element` / `data-el-idx` / `data-source-line`，其后元素的 `elIdx` 重排（与 `lineMappings` 保持一一对应）。
5. 目录 `generateToc()`（DOM 级、O(标题数)）。
6. 统计**增量维护**：`行数 += 新块行数 − 旧块行数`，`字符数 += 新块非空白字符数 − 旧块`（禁止全文 `split`/`replace`）。

### 6.3 fallback 文档

含未闭合 `<div>`、`<details>` 等时顶元素数对不上，走现有行号启发式映射，`block.element` 为空。这类文档：源码侧仍可编辑（块区间来自词法，不依赖 DOM），**预览冻结**，结束编辑时整篇渲染一次。

## 七、增量更新算法

### 7.1 正常路径

```
输入（防抖 200 ms）
 → 判断是否冻结（§7.2），是则记 pending 并直接返回
 → state.rawText = replaceBlock(rawText, blocks, index, newText).text
 → marked.parse(newText) → DOMPurify.sanitize(...)
 → 顶层 tagName 与原元素相同：element.innerHTML = cleanHtml
 → tagName 不同（h1→h2、ul→ol、p→pre）：整体替换 outerHTML
 → 重挂映射属性 + elIdx 重排；hljs / KaTeX / 复制按钮 / lightbox 只对本块跑；
   含 mermaid 时延后 500 ms 只渲染该块
 → lineMappings 行号位移、generateToc()、增量统计
```

### 7.2 冻结条件（暂停实时预览，不调用 `renderMarkdown`）

任一成立即冻结，状态栏提示"预览已暂停，结束编辑后更新"：

1. `block.element` 不存在（fallback 文档）；
2. 新文本含落单围栏（` ``` ` / `~~~`）或块级 HTML 起始标签——否则整篇重新词法化时后续块会被吞进代码块/HTML 容器（实测：`para\n\`\`\`js` 会把后面整篇吞成一个 code token）；
3. 新文本含引用式链接 `][` 或脚注 `[^`——单块渲染拿不到跨块定义（实测单块 `parse('[a] 引用')` 只输出字面量）。

**为什么冻结而不是全量重建**：`renderMarkdown()` 会 `setLines()` 重建源码列表、归零滚动、`showLoading`，在编辑态内调用等于当场销毁输入框；而"每敲一键全量渲染"在 1 MB 文档上就是 5.5 s/键。冻结把全量代价压到"结束编辑一次"。

### 7.3 兜底

解析抛错、表格结构崩坏、replacement 校验失败：冻结 + 状态栏提示；结束编辑时整篇 `renderMarkdown` 一次。

## 八、保存链路

| 场景 | 行为 |
|---|---|
| 有 handle（选择器/拖拽/系统双击） | `createWritable()` 写回；首次需 `requestPermission({mode:'readwrite'})` |
| 只有 `File` 没有 handle | 下载 `原名.md` |
| **EOL/BOM 采集** | 加载时用 `arrayBuffer()` 读字节：前 3 字节是 `EF BB BF` 则有 BOM；解码后的文本里首个换行是 `\r\n` 则为 CRLF。采集必须在 `renderMarkdown` 归一化**之前** |
| **写回** | 按记录还原 BOM 与 EOL；末块尾换行按 §6.1 保留 |
| 自写触发 watcher | 用 `size:lastModified` 认出自写并忽略 |
| 外部改动 + 有未保存改动 | 状态栏三选：重载 / 覆盖 / 另存 |
| 关页 / 刷新 | `beforeunload` 拦截 |

## 九、边界清单

1. IME：组合期间不更新预览。
2. 编辑区间内暂停同步滚动与搜索高亮。
3. 块内长行：编辑时横向滚动、不截断；只读行保持现状。
4. 排版严格 13 px / 22 px、`wrap="off"`。
5. 源码区已有 `dblclick` → `onSourceLine`，新入口必须与它合并（同一 handler 内先判断是否进入编辑），不能另绑一个监听器重复触发。
6. `hr`、html 块、docx/pdf 转换预览不可编辑。
7. mermaid 块可编辑，语法错误由现有错误提示兜住。
8. 编辑期间不刷新源码虚拟列表、不调用 `renderMarkdown`。

## 十、分阶段

| 阶段 | 内容 | 预估 | 验收 |
|---|---|---|---|
| P0 | `js/blocks.js`：块索引 + 偏移修正 + 尾换行保持 | 0.75 d | 每块文本 === 对应 token.raw；再 lex 得 1 个同类型 token |
| P1 | 源码区编辑区间：虚拟列表跳过、textarea 定位、gutter、与既有 dblclick 合并 | 1 d | 框位置与行号对齐 ≤1 px，滚动不跳 |
| P2 | 增量预览：rawText 写回、tagName 分支、映射重挂、冻结分支、增量统计 | 1.5 d | 除目标块外其它块 `outerHTML` 与 `data-el-idx` 不变；冻结条件命中时不重建源码 |
| P3 | 保存链路：handle/权限/BOM+EOL/尾换行/自写识别/下载兜底 | 1 d | 除被改块外字节一致（Windows CRLF 真机） |
| P4 | 预览双击联动、Esc 还原、块级 undo、脏状态、冲突、窄屏、Ctrl+Shift+S | 1 d | Esc 完全还原；undo 后映射与目录正确 |
| P5 | 回归 + 真机 | 0.5 d | 见验证矩阵 |

合计约 **5.75 天**。

## 十一、验证

- **自动**：`node --test` 覆盖块切分（对照 token.raw）、偏移修正、尾换行、EOL/BOM、增量统计；`chrome-devtools-mcp` 覆盖：打字后其它块 `outerHTML` 不变、`data-el-idx` 连续、冻结条件不销毁 textarea、Esc 还原。
- **手工矩阵**：块类型全（含 hr）、引用式链接/脚注、空块删除、`<details>` 文档、外部改动、无句柄下载、IME、深浅色、窄屏、仅渲染布局。
- **真机**：Linux PWA 与 Windows（CRLF 文件）各跑"打开→编辑→保存→外部改动→重开"。

## 十二、风险与回滚

| 风险 | 处理 |
|---|---|
| 块边界错 | 提交前用旧文本比对区间；不一致拒绝提交 |
| 编辑态被重建 | 冻结分支 + "编辑期不调用 renderMarkdown/setLines" 作为硬约束，P2 验收项 |
| 映射属性丢失 | 替换后重挂 `render-element`/`data-el-idx`，P2 断言下标连续 |
| 回滚 | 新模块 + 编辑态代码整体可删；单次提交可 revert |

## 十三、默认取舍

- 不做版本历史；undo 深度 20，无 redo。
- 不自动保存，一律 `Ctrl+S`。
- 窄屏双击预览切 `source` 全宽。
- fallback / 泄漏 / 引用式链接：预览冻结，结束编辑时整篇渲染。

---

## 附：审核修订记录

**v2（首轮设计评审，5 点）**：块区间只含内容；fallback 可编但预览退化；保留 EOL/BOM；窄屏切 `source`；`Ctrl+Z` 分工。

**v3（二阶段独立审核，8 点）**：
1. 全量分支会销毁输入框 → 改为"冻结预览"，编辑期禁止 `renderMarkdown`/`setLines`。
2. 提交未写 `state.rawText` → 定为提交第一步。
3. `innerHTML` 忽略 tagName（`h1`→`h2` 会非法嵌套）→ 改判 `tagName`，不同则 `outerHTML` 替换。
4. 新节点未重挂 `assignMapping` 属性 → 列为必做步骤并纳入验收。
5. `hr` 归属矛盾（`SKIP` 不含 hr、`topTags` 含 hr）→ 块表保留 `hr`，用 `editable=false` 禁用。
6. 尾换行被 `normalize` 吃掉、BOM 采集不到 → 保留尾换行；用 `arrayBuffer` 采集 BOM/EOL。
7. 统计 O(全文)（10 MB ≈ 145 ms/键）→ 改为增量维护。
8. P0 断言是同义反复 → 改为"块文本 === token.raw"。
