# 长报告 Word 观感与合并单元格支持方案

日期：2026-12-24（2026-12-25 扩充 Word 观感方案）
状态：已实施并按 GB/T 9704-2012 调整（2026-12-25），ch-ai 回归 24 项通过；FastGPT 侧本轮未改动（上轮 global 1705 / service 2267）。待生产提示词同步与人工验收

## 一、背景与目标

长报告由模型输出纯 GFM Markdown，GFM 表格不支持合并单元格，模型遇到多层表头、分组汇总类表格时只能留空近似或强行拆列，输出不理想。

**2026-12-25 补充（用户反馈）**：导出 Word 的公文观感已达标，但页面展示不像 Word——无首行缩进、标题与正文字体不区分、编辑态与只读态两套排版。目标升级为：**页面展示效果对齐导出的 Word 公文版式**，同时支持合并单元格。

目标：长报告（report-editor 链路）**展示如真实 Word 公文**（仿宋正文、首行缩进、黑体标题、固定行距、纸张页面），支持真正的合并单元格（跨行/跨列），且**人工可直接编辑**、批注可用、预览与 Word 导出正确。

## 二、产品决策（已确认）

1. **编辑能力：完整编辑** —— 报告编辑器中支持改文字、增删行列、合并/拆分单元格（tiptap table 扩展原生支持 colspan/rowspan 与 mergeCells/splitCell 命令）。
2. **模型输出：按需 HTML** —— 普通表格继续输出 GFM Markdown；需要合并单元格的表格输出完整 HTML `<table>`。提示词加规则与示例。
3. **覆盖范围：仅长报告编辑器**（含其预览与 Word 导出链路），AI文书不在本次范围。
4. **（2026-12-25）Word 观感范围**：仅报告场景——长报告面板（编辑/只读/流式）、聊天气泡内报告（RenderReport）、纯案/类案/信访人分析报告弹窗；普通聊天 Markdown 展示不动。
5. **（2026-12-25）字体策略**：仿宋_GB2312 → FangSong/仿宋 → STFangsong/华文仿宋 → SimSun/宋体 → serif 回退链，标题黑体（SimHei → Heiti SC → 黑体 →  sans），不加载网络字体；未装仿宋的机器显示宋体，属预期。
6. **（2026-12-25）版式单一数据源**：新建 `reportLayout.js` JS 版式规范对象，同时派生页面 CSS 变量与 Word 导出 docx 样式（`reportExport.js` 改为由其计算），以后调整版式只改一处。
7. **（2026-12-25）版式严格程度**：按《党政机关公文处理工作条例》与 GB/T 9704-2012（2026-12-25 用户给定要点，替换最初的「沿用旧导出配置」）——公文标题 2 号方正小标宋简体不加粗、行距 35 磅、居中；一级标题「一、」3 号黑体不加粗；二级标题「（一）」3 号楷体_GB2312 加粗；三级标题「1.」3 号仿宋_GB2312 加粗；正文 3 号仿宋_GB2312 不加粗、行距 30 磅、首行缩进 2 字符，数字用 3 号 Times New Roman；页码 4 号宋体、一字线、单页居右空一字双页居左空一字。

## 三、现状与缺口

| 环节 | 位置 | 现状 |
|---|---|---|
| 预览渲染 | ch-ai `src/components/Markdown/index.vue` | XMarkdown 已开 `allow-html`，sanitize 白名单已放行 `table/thead/tbody/tr/th/td` 与 `colSpan/rowSpan`，HTML 表格可直接渲染，**无需改动** |
| Word 导出 | ch-ai `src/hooks/basic/html-to-docx.js` `buildTable` | 已解析 `colspan/rowspan` 并写入 docx `columnSpan/rowSpan`，**无需改动** |
| 报告编辑器解析/序列化 | ch-ai `report-editor-blocks.js` | `markdown-it({html:false})`；`parse()` 正则直接拒绝含 HTML 标签的块；表格序列化只输出 GFM；HTML 表格降级为 `reportSource` 只读块 |
| 编辑器表格操作 | ch-ai `report-editor.vue` | 已有加行/加列/删行/删列/删表，无合并/拆分单元格命令 |
| 批注 | ch-ai `useChatDocuments.js` + `report-editor-blocks.js` | 锚点为顶层块 `blockId` + 整块 `anchorText`，选区自动对齐整块，校验为整块 markdown 精确匹配，**机制不变** |
| 模型提示词 | FastGPT 工具描述在 `packages/service/core/workflow/dispatch/tools/documentEdit.ts`（仓库内可改）；应用级系统提示词在生产配置 | 无合并单元格输出规则，需同步补充 |

## 四、技术方案

### 4.1 编辑器：HTML 表格双向解析

改 `ch-ai/src/views/embed/chat/components/report-editor-blocks.js`：

1. **新增 HTML 表格识别分支**（在 `createReport()` / `parse()` 内，不动原兜底逻辑）：
   - 判定：块内容 `trim` 后以 `<table` 开头、以 `</table>` 结尾，且整块只含一个 `<table>`（不允许 table 前后混排其它内容）。
   - 校验：`DOMParser` 解析后，标签白名单仅 `table/thead/tbody/tfoot/tr/th/td/strong/em/b/i/br`（与预览 sanitize 白名单对齐，可再收紧为文本 + strong/em/br）；属性白名单仅 `colspan/rowspan/align`（`>0` 整数，`<=100` 上限同 html-to-docx）。
   - 校验不通过 → 仍抛 `invalid()` 走原 `reportSource` 只读兜底，保证不丢原文。
   - 转换：HTML table → tiptap `table/tableRow/tableHeader/tableCell` 节点，文本/strong/em/br 转行内节点；`th` 归属 thead → 表头行（首行），tfoot 不承诺支持（模型提示词禁止输出 tfoot）。
2. **单元格属性**：`ReportTableCell` / `ReportTableHeader` 的 `addAttributes()` 继承父级 `colspan/rowspan/colwidth` 后显式补 `parseHTML`（读 `colspan/rowspan` 属性）与默认值 1；`renderHTML` 仅在 span>1 时输出属性，避免 `colspan="1"` 噪音。
3. **序列化**（`serializer.table`）：检测表格是否含 `colspan>1 || rowspan>1`：
   - 否 → 维持现有 GFM 输出（保证普通表格往返不变）。
   - 是 → 输出规范 HTML `<table>`（thead/tbody/tr/th/td，属性小写），作为整块 markdown 落盘；**必须无空行的紧凑输出**（原因见 9.1）。
4. **往返一致性**：`encode()` 的 `parse(serialized).eq(node)` 必须对合并表格成立，否则会退化为只读。这是本项第一优先的单元测试对象。
   - **实施补充（2026-12-25）**：含 `<br>`（hardBreak）的表格 GFM 同样无法表达，序列化一并走紧凑 HTML 分支（`tableNeedsHtml`），否则往返校验失败误判只读。
5. **合并/拆分 UI**：`report-editor.vue` 工具栏表格命令区增加「合并单元格」「拆分单元格」：
   - `mergeCells` 需选中 ≥2 个相邻单元格，`can().mergeCells()` 才可用；`splitCell` 仅在已合并单元格上可用，其余禁用。
   - 复用现有 `cmd()` 机制，不新增工具条结构。

### 4.2 模型输出策略与提示词

生产提示词补充规则（示例文案，落地时按实际应用提示词风格调整）：

- 普通表格使用 GFM Markdown 表格语法。
- 当表格需要合并单元格（跨行/跨列、多级表头）时，整块输出 HTML `<table>`：`<thead>` 一行表头、`<tbody>` 数据行，仅在需要合并的 `th/td` 上写 `rowspan/colspan`，被覆盖位置不写空单元格；不使用 `tfoot`、不写 `style/class`、不在 HTML 表格内嵌 Markdown 语法（可用 `<strong>/<em>/<br>`）。
- **HTML 表格内部禁止空行**（紧凑输出），整个表格必须是一个完整块；replace 该块时只能返回这一个块，不得拆成多段（原因见 9.1）。
- 修改已有 HTML 表格块时保持 HTML 形式与合并结构，不要改回 GFM；仅改单元格文字时优先用 `replace_text` 做局部文本替换，避免整表重写。
- 示例（两行表头 + 跨列小计 + 跨行分组）随提示词给出。

### 4.3 预览与 Word 导出

现状已支持，无需改代码。需验证两点：
- XMarkdown 流式输出阶段：HTML 表格在 `</table>` 到达前的中间态可能短暂显示源码，属已知行为，验收时确认结束后渲染正确。
- Word 导出：`marked` 将整块 `<table>` 识别为 html token → `appendHtmlToDocx` → `buildTable`，验证 rowSpan 续行槽位与 `columnSpan` 宽度百分比。

## 五、批注影响

- 批注锚点、选区对齐、stale 判定逻辑不改；合并表格按整块批注，定位徽标正常。
- 需额外验证：对 HTML 表格块添加批注 → 模型按批注 `replace` 该块 → `anchorText` 整块匹配与回包解析正常；模型返回 HTML 表格时 `encode()` 往返失败会被判失败并保留原块（符合写入可靠性契约）。
- 提示词需强调「批注修改 HTML 表格时保留合并结构」，避免被模型改回普通表格导致合并丢失或整块 stale。

## 六、现有能力保留矩阵与测试映射

| 现有能力 | 保留方式 | 测试覆盖 |
|---|---|---|
| 普通 GFM 表格解析/对齐/原样往返 | 序列化仍走 GFM 分支；解析入口不变 | 既有 `带对齐语法的表格可解析、渲染对齐并原样往返` 必须保持通过 |
| 公式/脚注/链接/HTML 只读兜底 | 仅放行"单块合法 HTML 表格"，其余 HTML 仍走 `reportSource` | 新增用例：非表格 HTML、混排 HTML 仍只读；既有 `公式、脚注、链接、HTML 只读` 保持通过 |
| 任意选区对齐到完整块（含表格） | 未改 `mapSelection` | 既有 `任意选区（含表格/列表/跨段）向上对齐到完整块` 保持通过 |
| 批注创建/定位/stale/AI 消费 | 未改批注逻辑 | 既有批注相关测试保持通过；新增 HTML 表格块批注往返用例 |
| 重复编辑、拆段/合段、回执认领 | 未改键/版本机制 | 既有相关测试保持通过 |
| 纯图片块只读、图文混排只读 | 未改 | 既有用例保持通过 |
| 预览渲染 HTML 表格（colspan/rowspan） | 未改 | 手动/浏览器验证合并表格渲染与批注徽标 |
| Word 导出合并单元格 | 未改 | 手工导出含 rowspan/colspan 表格核对 Word 效果 |
| 编辑器表格加/删行列、删表 | 保留命令，新增合并/拆分 | 新增 merge/split 后往返与 GFM/HTML 序列化切换用例 |

新增测试文件/用例（ch-ai `report-editor-blocks.test.js`，node:test + jsdom 环境）：
1. HTML 合并表格解析 → 节点含正确 colspan/rowspan → `encode()` 往返相等。
2. 普通 GFM 表格仍输出 GFM；含合并的表格输出 HTML，再次解析相等。
3. merge/split 后序列化：合并 → HTML；拆分回普通 → 若所有 span=1 输出 GFM 仍往返相等。
4. 非法 HTML（未闭合、混排内容、非法属性、非白名单标签）→ 退化为 `reportSource` 只读且原文不丢。
5. HTML 表格块选区对齐、批注锚点与 stale 判定。

## 七、实施顺序

1. `report-editor-blocks.js`：HTML 表格解析分支 + 单元格 span 属性 + HTML 序列化 + 往返校验（含单测）。
2. `report-editor.vue`：合并/拆分单元格命令（含禁用态）。
3. 预览/Word 导出与批注的端到端验证（浏览器手工 + 导出核对）。
4. 生产应用提示词补充规则与示例；真实模型试跑复杂表格与批注修改。

## 八、风险与边界

- 模型输出 HTML 表格偶发结构错误（标签不闭合、行宽不齐）：解析失败即退化为只读块，内容不丢；抽查失败率后决定是否加强提示词或做容错修补（如补齐未闭合 `<tr>/<td>` 不在本期）。
- 流式阶段 HTML 表格短暂显示源码：影响仅限生成过程，不阻断后续编辑/批注/导出。
- 表格宽度：HTML 表格无列宽语义，docx 导出按等分列宽 × colSpan，预览沿用现有 table 样式。

## 九、影响范围核查（2026-12-24 复核，逐文件）

### 9.1 FastGPT 写入链路：HTML 表格块边界（必须处理的硬约束）

- `packages/global/common/string/markdownBlocks.ts` 用 remark 解析切块，HTML 表格识别为 `html` 类型块。**表格内部若有空行会被拆成多个块**；`applyDocBlockOps()` 末尾还会整批重解析并要求块边界与类型逐块一致，不一致则整批写入失败。
- **实施复核补充（2026-12-25）**：`replace` 含空行表格不会报错，而是静默拆成多块（仅 `replace_text` 有单块硬约束）——块结构破坏是静默的，提示词「无空行/单块」约束是唯一防线，前端序列化也保证紧凑输出。已用用例固化该行为。
- 结论：提示词与前端序列化都必须输出无空行的紧凑 HTML 表格；replace 该块只能产出 1 个块。需新增 FastGPT 侧用例覆盖（无空行/含空行/与相邻段落混排）。
- `replace_text` 局部文本替换走 `replaceInBlockText`，只改单元格文字不动结构是可行的，提示词引导优先使用。
- 尺寸限制仅 `checkSize`（BSON 体积），HTML 表格体积略大但不构成新限制；`<doc>` 流式写入解析与 HTML 表格无耦合。

### 9.2 模型上下文大纲

- `getDocOutline()`（`markdownBlocks.ts`，被 `toolCall.ts` / `documentEdit.ts` 使用）的 `preview` 直接截取 markdown 前 80 字，HTML 表格块会向模型展示原始 HTML（`type: 'html'`）。功能不受影响、可读性变差。
- 建议（小改，global 包有既有测试）：html 表格块的 preview 去标签提取纯文本。

### 9.3 批注与修订建议的原文展示

- `report-target.vue` / `annotation-list.vue` 的 `summary()` 只压缩空白，HTML 表格的 `anchorText` 会显示为 `<table><thead>…` 源码；`title` 悬浮同样是源码。
- 建议：这两处对 HTML 块去标签取纯文本（共用一个小工具函数），批注创建/定位/stale 逻辑不变。
- `report-proposals.vue` 修订建议按块展示原始 markdown，HTML 表格显示源码，与现有只读块表现一致，**本期不改**。

### 9.4 既有文档行为变化（需确认）

- 历史上"单块、符合白名单的 HTML 表格"只读块将变为**可编辑**。未编辑时 `entries()` 命中 `base.node.eq(node)` 仍返回原始 `base.markdown`，字节不变、批注不 stale；只有人工编辑后才序列化为规范 HTML。
- 含 `style/class` 等白名单外属性的 HTML 表格仍只读。注意预览 sanitize 允许 `caption/colgroup/col/width/border` 等更宽属性，会出现"预览能显示、编辑器只读"的差异；本期以提示词禁止多余属性来规避，不扩大编辑器白名单。

### 9.5 不受影响项（已核实）

- `Markdown/index.vue` 预览与 `html-to-docx.js` Word 导出：零改动。
- 批注数据结构与 stale 判定、版本/回执机制、`mapSelection` 选区对齐：零改动。
- `report-editor-blocks.js` 仅被 `report-editor.vue` 引用（另有自身测试），无其它隐式消费方；`report-panel.vue` 仅挂载 `ReportEditor`。
- AI文书不在本次范围。

## 十、Word 观感展示方案（2026-12-25 新增）

### 10.1 根因（逐文件核实）

- 导出样式唯一来源 `ch-ai/src/hooks/basic/reportExport.js`：仿宋_GB2312 三号（docx size 32 = 16pt）、固定行距 580 twips（29pt）、首行缩进 640 twips（2 字符）、黑体标题（h1 size 44 = 22pt 居中）、A4 页边距 37/35/28/26mm、表格小四（24 = 12pt）浅灰表头黑边框。
- 页面样式与导出完全脱节，且**编辑态与只读态两套排版**：
  - `report-editor.vue`：`.report-editor` max-width 720px、16px、行高 1.8、无首行缩进、h1 26px/h2 22px/h3 18px。
  - `report-panel.vue` article（Markdown 只读/流式）：17px、行高 1.95、h1 左对齐 30px、h2 21px、h3 18px；`article :deep(td/th)` 的 10px 14px padding 因 scoped 属性选择器特异性高于 `Markdown/index.vue` 的 `.ch-raw table` 覆盖而生效。
  - `RenderReport.vue` / 3 个报告弹窗：直接 `<Markdown>`，无任何公文字体/缩进。
- 结论：建立版式规范单一数据源，页面与导出同源派生；编辑态与只读态共用同一套版式类。

### 10.2 版式规范 `ch-ai/src/hooks/basic/reportLayout.js`（新建）

导出 `REPORT_LAYOUT`（docx 单位 twips/half-point 为准），取值依据 GB/T 9704-2012：

- page：A4 11906×16838，边距 top 2098 / bottom 1984 / left 1587 / right 1474（37/35/28/26mm）。
- body：font 仿宋_GB2312、size 32（16pt）、line 600 exact（30pt）、firstLineIndent 640（32pt = 2 字符）、margin 0、color #000；数字与字母 latinFont = Times New Roman。
- heading（各级字体与加粗不同，故字体下沉到各级）：
  - h1 公文标题：方正小标宋简体 44（22pt）、不加粗、居中、独立行距 700 exact（35pt）。
  - h2 一级标题：黑体 32（16pt）、不加粗、左对齐。
  - h3 二级标题：楷体_GB2312 32、加粗、左对齐。
  - h4 三级标题：仿宋_GB2312 32、加粗、左对齐。
  - h5/h6：条例未规定，同三级。
  - 除 h1 外行距同正文 600 exact，marginAfter 0。
- list：仿宋 32，indentLeft 720 / hanging 360（沿用 useMdConvertDoc 默认），margin 60。
- table：仿宋 24（12pt）、headerBg #F2F2F2、边框 #000（borderSize 沿用 useMdConvertDoc 默认 8）、cellMargin 40、width 100%。
- footer：4 号宋体页码，数字左右各一条一字线，单页居右空一字、双页居左空一字（`pageNumberOutside: true`）。

导出两个派生函数：
- `reportDocxStyles()`：生成 reportExport.js 的完整结构（global/heading/paragraph/list/table），`reportExport.js` 改为 `useMdToWord(reportDocxStyles())`。
- `reportCssVars()`：twips→px（×96/1440）、half-point→px（×96/144），输出 `--rw-*` 变量字典（字体栈、字号、行距、缩进、页边距、各级标题、表格），供样式表消费。

导出器 `useMdConvertDoc.js` 为落实国标做了四处改动（均向后兼容，未配置时行为不变）：
1. 标题可单独指定行距（`heading.hN.lineSpacing`），未指定仍沿用正文行距——公文标题 35 磅。
2. `TextRun` 字体同时写 `w:eastAsia`；此前只写 `ascii/hAnsi`，中文在 Word 中不按指定字体显示。
3. 配置 `paragraph.latinFont` 后，正文/列表文字按西文片段切换字体（`createBodyTextRun`）：以字母或数字开头和结尾、中间可含小数点/千分位/冒号的片段用西文字体，其余保持中文字体。**首版用 `[0-9A-Za-z]+` 切分，会把 `120.5` 的小数点归给仿宋**，已改为带捕获组的 split，`120.5`、`1,234.56` 整体为 Times New Roman。
4. 配置 `global.pageNumberOutside` 后启用奇偶页不同页脚：单页居右空一字、双页居左空一字，`Document` 设 `evenAndOddHeaderAndFooters`；未配置仍是原居中页码。

### 10.3 页面样式 `ch-ai/src/styles/report-word.scss`（新建，main.js 引入）

- `.report-word-vars`：挂 `reportCssVars()` 生成的 CSS 变量（由 JS 注入 style，或在 scss 中静态写死同值并以单测保证与 REPORT_LAYOUT 一致——**采用 JS 注入**：`ReportWordStyle` 极小组件/组合式函数 `useReportWordVars()` 在报告容器上绑定 `:style`，避免双份数值）。
- `.report-word`（版式类，编辑态 ProseMirror 与只读 Markdown 容器共用）：
  - 字体：`font-family: var(--rw-body-font)`；正文 `font-size: var(--rw-body-size)`（16pt≈21.3px）、`line-height: var(--rw-line)`（29pt≈38.7px 固定值）。
  - `p { margin: 0; text-indent: var(--rw-indent) }`（2em 按正文字号）；列表项、表格单元格、标题、blockquote 内 p 不缩进（`text-indent: 0`）。
  - h1：小标宋字体栈（方正小标宋简体→华文中宋→宋体）、22pt、不加粗、行距 35 磅、居中；h2：黑体、16pt、不加粗；h3：楷体栈、16pt、加粗；h4–h6：仿宋、16pt、加粗；均左对齐、margin 0。
  - 正文数字用 Times New Roman：浏览器无法按字符切换字体，用 `@font-face` + `unicode-range`（仅数字与拉丁字母）建一个本地字体放在 `p / li / td` 字体栈最前，汉字回退到仿宋；标题不在该选择器内，保持各自字体。
  - 局限：未安装方正小标宋/楷体_GB2312 的机器按字体栈回退显示（小标宋→宋体），与 Word 中打开的效果会有差异。
  - 表格：`width: 100%`、`border-collapse: collapse`、12pt、黑 0.5pt 边框、表头 #F2F2F2 加粗、单元格 padding 40twips≈2.7px 6px、居中（无 align 时）；**覆盖 `.ch-raw` 的 `display:block; width:max-content`**：`.report-word .ch-raw.elx-xmarkdown-container table { display: table; width: 100%; max-width: 100%; overflow-x: visible }`，超宽表格由外层 `.canvas`/弹窗容器横向滚动兜底。
  - 列表：沿用导出 indentLeft/hanging 换算；`li::marker` 黑色。
  - blockquote/hr/code 等保留编辑器现有功能样式，仅字体字号并入版式。
- 纸张页面（`report-panel.vue` article）：宽度改为版心 `calc(var(--rw-page-w) - var(--rw-margin-l) - var(--rw-margin-r))` ≈ 595px 上限 100%，padding 上下取页边距（37/35mm），去掉 7% 侧 padding 与 14px 圆角（改 2px 直角+细边框+浅阴影，接近 Word 页面）；canvas 灰底保留。
- 响应式：≤600px 时页边距收窄为 16px、正文降至 14pt（导出不变，仅屏幕阅读适配）。

### 10.4 接入点

| 文件 | 改动 |
|---|---|
| `report-panel.vue` | article 挂 `report-word report-word-vars`（:style 注入变量），替换现有 article :deep 排版段；draft 流式与只读 Markdown 均生效；编辑态由 report-editor 内部同类覆盖 |
| `report-editor.vue` | `.report-editor` 根挂版式类与变量；删除 720px/16px/1.8 与 h1-h3 旧尺寸段，改由 report-word.scss 提供；宽度交给外层 article；批注/选区样式保留 |
| `RenderReport.vue` | `__body` 挂版式类与变量，去 16px padding 改为页面式 padding；h1 旧覆盖删除 |
| `Cafx/Lafx/XfrfxReportDialog.vue` | 报告滚动容器挂版式类与变量（弹窗内不做整页纸张，仅版式；容器白底） |
| `reportExport.js` | 样式对象改为 `reportDocxStyles()` 派生，行为不变 |
| `useMdConvertDoc.js` | 标题独立行距、`w:eastAsia`、正文西文片段字体、奇偶页页码（见 10.2） |
| `html-to-docx.js` | 零改动（HTML 表格合并单元格导出已支持） |

### 10.5 验证与测试

- 单测（`reportLayout.test.js`）：逐项断言 GB/T 9704 取值（四级标题字体/加粗/行距、正文 30 磅、Times New Roman、页边距、页码外侧）；CSS 换算 twips/half-point→px 数值正确。
- 浏览器：编辑态/只读态/流式三种状态排版一致；首行缩进、黑体标题、固定行距、表格边框目测对齐导出的 Word；合并表格在编辑与预览两侧渲染一致。
- 导出回归：同一报告导出 docx 与改造前二进制级样式一致（样式对象逐字段相等保证）。

## TODO

### A. Word 观感（先做，独立可交付）

- [x] `reportLayout.js`：REPORT_LAYOUT 规范 + reportDocxStyles() + reportCssVars()/useReportWordVars()
- [x] `report-word.scss`：版式类（正文缩进/行距/黑体标题/表格黑边框）+ main.js 引入
- [x] `reportExport.js` 改为派生样式；`reportLayout.test.js` 逐字段相等 + 换算单测
- [x] `report-panel.vue`：article 纸张页面 + 版式接入（编辑/只读/流式统一）
- [x] `report-editor.vue`：版式接入，移除旧排版段
- [x] `RenderReport.vue` + Cafx/Lafx/Xfrfx 弹窗：版式接入
- [x] 浏览器验证三态排版一致 + 与导出 Word 目测对照

### B. 合并单元格

- [x] `report-editor-blocks.js`：单块 HTML 表格识别与白名单校验，非表格 HTML 仍只读
- [x] `report-editor-blocks.js`：HTML table ↔ tiptap 节点转换（文本/strong/em/br、th/td、colspan/rowspan/align）
- [x] `report-editor-blocks.js`：`ReportTableCell/Header` 补 span 属性 parseHTML/renderHTML
- [x] `report-editor-blocks.js`：`serializer.table` 按是否含合并输出 HTML 或 GFM，保证 `encode()` 往返相等
- [x] `report-editor.vue`：合并/拆分单元格命令与禁用态
- [x] 单测：合并表格往返、GFM/HTML 切换、merge/split、非法 HTML 只读兜底、批注锚点/stale

### C. FastGPT 侧

- [x] `markdownBlocks` 用例：无空行 HTML 表格单块、含空行被拆块的拦截、replace 单块约束、整批边界校验
- [x] `getDocOutline`：html 表格块 preview 去标签提取纯文本（含既有测试回归）
- [x] `documentEdit.ts` 工具描述 + `index.ts` documentTagSystemPrompt：补充按需 HTML 表格规则、无空行/单块约束与示例（生产应用系统提示词需同步，仓库外人工操作）

### D. 批注展示与回归

- [x] `report-target.vue` / `annotation-list.vue`：批注摘要对 HTML 块去标签显示纯文本（共用工具函数）
- [x] Word 导出验证：含 rowspan/colspan 表格版面与边框
- [x] 回归：`report-editor-blocks.test.js`、`report-editor.test.js`、`report-target.test.js`、`report-proposals.test.js`、`reportLayout.test.js`、`markdownBlocks.test.ts` 全量通过
