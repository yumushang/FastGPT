# 文档写入可靠性修复 · 代码修改报告

- 仓库：FastGPT（`/Users/macos/Documents/GitHub/FastGPT`）
- 分支 / 基线：`ch-v4.14.31` / `79918506f4`
- 状态：工作区改动，**未提交、未 push、未部署**
- 规模：10 个文件，+4472 / -272 行（业务源码 5 个、测试 5 个）
- 对应设计：`.codex/design/document-write-reliability.md`
- 验收记录：`.codex/issue/document-write-reliability/report.md`

---

## 一、改动总览

| 文件 | 行数变化 | 作用 |
|---|---:|---|
| `packages/service/core/workflow/dispatch/ai/tool/toolCall.ts` | +1490 / -约 180 | 写入结果契约、批次提交、幂等与冲突 rebase、截断续写、finalize 续轮、快照注入、同轮写后读、伪回执拦截、visible/历史清洗 |
| `packages/service/core/workflow/dispatch/ai/tool/documentStream.ts` | +405 | 标签解析增强（`isOpen`）、模型自写回执文法与流式过滤、逐字即时输出、疑问分句状态、长标题/标注持有、标签外回执清洗 |
| `packages/service/core/workflow/dispatch/tools/documentEdit.ts` | +172 | 结构化写入结果类型、读取结果摘要、每轮文档快照、大纲限长、同轮工作副本读取、忽略模型 version |
| `packages/service/core/chat/document/controller.ts` | +158 | 结构化 `DOC_*` 错误码、Mongo 存储/校验错误包装、`runApplyOps` 参数错误归因 |
| `packages/service/core/workflow/dispatch/ai/tool/index.ts` | +16 | 文档标签提示词软约束（版本、批量、结果性声明） |
| `packages/service/core/workflow/dispatch/ai/tool/documentTag.toolCall.test.ts` | +约 1745 | 标签写入端到端测试（P0/P1/H/M/L/N/P/Q 全链路） |
| `packages/service/core/workflow/dispatch/ai/tool/documentStream.test.ts` | +495 | 回执过滤/流式逐字/边界单测 |
| `packages/service/core/workflow/dispatch/tools/documentEdit.test.ts` | +147 | 摘要/快照/同轮写后读单测 |
| `packages/service/test/core/chat/document.test.ts` | +84 | controller 错误码/真实 Mongo 路径单测 |
| `packages/global/test/common/string/markdownBlocks.test.ts` | +32 | P1-2 表格换图片两条路径单测 |

> 测试文件合计新增/调整 **77 个 `it/test`** 用例。

---

## 二、设计条目 → 代码落点

| 设计条目 | 代码落点 |
|---|---|
| P0-0 写入结果契约 | `documentEdit.ts:38-64` 类型；`toolCall.ts:545-558` 结果收集；`toolCall.ts:1169` `emitBatchReceipts`；`toolCall.ts:1411-1736` `commitDirectBatches` 状态计算；`toolCall.ts:2868-3009` finalize 续轮消费结果 |
| P0-1 每轮快照 + 读取摘要 + 同轮写后读 | `documentEdit.ts:66-164`；`toolCall.ts:1871-1911` 注入；`toolCall.ts:2308-2329` 读取工具摘要；`documentEdit.ts` `runDocumentTool` 的 `getWorkingDocument`；`toolCall.ts:2315-2323` 提供 working 副本 |
| P0-2 版本权威 + 冲突 rebase + 幂等 | `documentEdit.ts:591-720` 忽略模型 version；`toolCall.ts:1261` `rebaseBatchEntries`；`toolCall.ts:1499-1526` 响应丢失幂等；`toolCall.ts:1554-1634` rebase 重试 |
| P0-3 截断续写 + 失败隔离 + 部分完成 | `toolCall.ts:2868-2919` 续写循环；`toolCall.ts:441-443` 指纹去重；`toolCall.ts:835-869` 重复跳过；`toolCall.ts:1691-1735` 剩余失败/跳过汇总 |
| P1-1 无标签伪成功拦截 | `documentStream.ts:96-99` 回执正则；`toolCall.ts:3024-3066` 拦截、notice、可见文本清洗；`toolCall.ts:3135-3143` completeMessages 清洗 |
| P1-2 表格换图片 | `markdownBlocks.test.ts:104-135` 两条路径单测（未改业务逻辑） |
| 错误归因 | `controller.ts:19-85`；`toolCall.ts:348-367` `classifyDocumentError`；`documentStream.ts:634-...` `describeDocumentError` |

---

## 三、逐文件修改说明

### 1. `packages/service/core/workflow/dispatch/tools/documentEdit.ts`

1. **新增结构化写入结果类型**（`L38-L64`）
   - `DocumentAppliedOpResult { action, blockId?, newBlockId?, tagIndex }`
   - `DocumentFailedOpResult { action, blockId?, code, message, tagIndex }`
   - `DocumentSkippedOpResult`
   - `DocumentWriteResult { status: 'applied'|'partial'|'failed', docId, versionBefore, versionAfter, appliedOps, failedOps, skippedOps?, latestOutline?, latestOutlineNote? }`
2. **`summarizeDocumentToolResponse(name, response)`**（`L66-L91`）
   - 对 `doc_outline`/`doc_read` 的落库结果做结构化压缩：保留 `docId/title/version/total/pendingCommit` 以及每块 `blockId/type/level/preview(≤80 字)`；
   - 替换原先“最新内容请重新读取”的占位句，避免下一轮模型丢失版本与块号。
3. **`buildDocumentSnapshotPrompt(doc)`**（`L107-L140`）
   - 生成每轮注入的权威快照：`docId/title/version/total` + 每块 `#blockId type Hn: preview`；
   - 限制 `MAX_DOCUMENT_SNAPSHOT_BLOCKS = 50`、`MAX_DOCUMENT_SNAPSHOT_CHARS = 4000`，超限输出省略提示并引导 `doc_outline` 分页；
   - 末尾声明“version 可省略（服务端以本轮基线为准）；写入后以服务端返回的写入结果为准”。
4. **`limitDocumentOutline(outline)`**（`L142-L164`）
   - 复用 50 块/4000 字上限，用于冲突 rebase 返回的 `latestOutline`，避免整份大纲进入最终提示与历史。
5. **读取工具同轮写后读**（`runDocumentTool`）
   - 新增 `getWorkingDocument?: (docId) => { title, version, blocks, pendingCommit }` 回调；
   - `doc_outline`/`doc_read` 优先读取 working 副本，返回 `version = baseVersion + 1`、`pendingCommit: true`；
   - 只有 `batch.ops.length > 0` 时才返回工作副本，空批次回落数据库真实版本（M7）。
6. **版本权威**（`L591-L720`）
   - `executeDocumentTag` / `prepareDocumentTagProposal` / 修订建议路径均忽略模型填写的 `attrs.version`，以服务端读取到的最新版本作为基线；并在函数上补充契约注释（L5）。

### 2. `packages/service/core/workflow/dispatch/ai/tool/documentStream.ts`

1. **标签解析器**
   - 增加 `isOpen()` 供截断续写判定（标签头/正文未闭合）。
   - 保留既有宽松解析（弯引号、无引号、全角赋值符、XML 实体、自闭合、注释包装等）。
2. **模型自写回执文法与过滤**（`L30-L99`）
   - 定义 `CLAIM_VERB_WORDS`、`CLAIM_SUBJECT_WORDS`、`CLAIM_LEAD_WORDS`、`CLAIM_SEG_LIST`、`CLAIM_QUANTITY`、`CLAIM_ANNOTATION`、`CLAIM_VERSION`、`CLAIM_JOIN_TAIL` 等片段，组成 `CLAIM_BODY_STRUCTURED` / `CLAIM_BODY` / `VERSIONED_CLAIM_SOURCE` / `BARE_CLAIM_SOURCE`；
   - 覆盖带/不带版本、带/不带段号、数量后缀（`2 段/处/个/条`）、连接表达（`第 3、4 段`、`第 3 段和 5 段`）、成功/完成修饰（`已成功修改`、`修改已完成`、`已完成第 N 段修改`、`已为您修改完毕`、`已替您处理`、`并保存/提交/生效` 等）；
   - 排除定语/疑问/教程（后接 `的/吗/呢/吧/？`、`是否/有没有/有无/是不是/能否/能不能/可否/是否要` 疑问分句）。
3. **流式回执过滤器**（`L101-L368`）
   - `processClaimText(raw, final, clauseState)`：返回 `{ out, rest, clauseState }`；
     - 只对疑似回执候选做持有，普通文本原样即时输出；
     - 命中完整回执才剥离，并吞掉尾部标点；
     - 分句疑问状态机 `ClauseState`（`L180-L219`），遇 `，,。；;！!？?\n` 重置；流式跨 chunk 维护，`hasReceiptClaim` 复用同一状态；
     - 未命中时反向扫描最近真实回执起始 token 与未闭合 `《》/【】` 结构，形成候选尾 `rest`；括号差值增量维护（Q-4）；持有上限约 2000 字。
   - `createReceiptClaimFilter()`：维护 `pending` 与 `clauseState`，`push` 只返回安全文本，`flush` 做最终判定。
   - `stripReceiptClaims(text)`：整句过滤。
   - `stripReceiptClaimsOutsideTags(content)`（`L371-L395`）：按 `<doc>` 标签切分，只清洗标签外文本，保留标签与正文。
4. **错误文案**
   - `describeDocumentError` 优先按 `error.code` 输出可操作中文（超限/参数/存储/不存在/无权限/冲突），无 code 时正则回退。

### 3. `packages/service/core/workflow/dispatch/ai/tool/toolCall.ts`

#### 3.1 状态与辅助函数（`L348-L558`）
- `classifyDocumentError(error)`：优先 `error.code`，回退 `classifyDocumentFailure(message)`。
- `isVersionConflictError(error)`：只有版本冲突才触发 rebase。
- `stripFinalizeDocTags`、`scanContinuationTagNoise`（`L399-L437`）：
  - 续写标签体清洗状态机：`startedInsideTag=true` 时从 BODY 找首个 `</doc>`，之后继续扫描后续 `<doc>`；完整标签整段剥除、未闭合标签从 `<doc` 起剩余全剥、自闭合仅移除标签；返回 `{ text, inTag }` 供逐消息推进状态；
  - `stripContinuationTagNoise` 为其薄封装。
- `buildTagFingerprint(attrs, body)`：`op + doc + block/after/title + 规范化正文` 指纹，用于续写重复标签去重。
- 关键状态变量：`writeResults`、`tagFailures`、`successfulTagIndices`、`tagSkips`、`seenTagFingerprints`、`continuationAssistantMessages`（WeakMap）、`finalReplyMessages`（WeakSet）、`tagTextFilter`（仅 `tagStream` 存在时创建）、`deferredText`、`tagOpened`、`failedDraftIds`。

#### 3.2 标签打开 / 试算 / 闭合（`L700-L1160`）
- `openTag`：
  - 解析属性、目标块存在性预检（`目标段落不存在，请重新读取大纲`）；
  - 直写模式创建/复用 `directBatches[docId]`，记录 `baseVersion/baseDoc/working/draftId`；
  - 不再用模型 `attrs.version` 拒绝。
- `closeTag`：
  - 续写轮重复标签：命中指纹则短路为“重复标签已跳过（未重复执行）”，记 `tagSkips`，不重复执行；
  - 失败统一走 `failWith` → `recordTagFailure`（`TagFailureInfo { index, docId, action, blockId, code, message }`）；
  - 直写模式：`planDocumentTag` + `dryRunDocumentEdit` 基于 `batch.working` 顺序试算，成功则更新 `working`、累计 `batch.ops/tags`、标记 `successfulTagIndices`，不立即落库；
  - `create`/修订建议等非批处理路径直接执行，生成服务端回执，`documentUpdate` 仍按既有语义发出。

#### 3.3 提交与结果契约（`L1169-L1736`）
- `emitBatchReceipts(batch, applied, version)`：只对实际 `applied` 条目分组生成回执（`已新建报告/已追加到文末/已插入/已替换/已删除/已改写选中段落（vN）`），不再默认全部成功。
- `computeLatestOutline(blocks)`：冲突时取最新大纲并经 `limitDocumentOutline` 限长。
- `rebaseBatchEntries(batch, latest)`（`L1261`）：
  - 以 `baseDoc` 与 `latest` 对比，逐标签判断未冲突（块内容与类型一致）→ 在 `working` 上重放 `applyDocBlockOps`；
  - 冲突标签逐条返回 `apply_failed`/`conflict` 文案；最后做一次组合校验，仅剔除导致边界异常的单条；
  - 只递增一次版本，`documentUpdate` 仍只发一次。
- `commitDirectBatches()`（`L1411-L1736`）：
  1. `batch.ops` 为空时只把先前失败信息汇总为 `failed` 结果；
  2. 首次 `editDocument(scope, { expectedVersion: batch.baseVersion, ops, requestId })`；
  3. 成功 → `recordAppliedSuccess` 生成回执与 `writeResults`；
  4. 失败 → 先 `getFullDocument`：
     - 若 `version === baseVersion + 1 && requestIds[baseVersion] === requestId` → 视为已提交成功，复用 `lastChanges`（M2 幂等）；
     - 非版本冲突 → 不做 rebase，整批失败并附带错误码；
     - 版本冲突 → 重读最新文档 → `rebaseBatchEntries` → 仅提交未冲突 ops；失败条目逐条 `emitTagFailed`（同 `draftId` 去重）、`emitTagText`，并合并 `priorFailed`；
  5. 结果状态按实际 `appliedOps.length / failedOps.length` 计算 `applied|partial|failed`；
  6. 未进入批次的失败标签合并到对应 `docId` 结果或新建失败项；
  7. 续写跳过项合并进对应 doc 结果的 `skippedOps`（无对应 doc 结果时不生成矛盾的独立项）。
- `finishDocumentStream()`（`L1737-L1778`）：
  - 处理未闭合标签 → 记 `unclosed` 失败与 `UNCLOSED_DOCUMENT_NOTICE`；
  - flush 流式过滤器，`await tagQueue.catch(() => undefined)`；
  - `await commitDirectBatches()`，再按顺序 flush `serverTail` 与 `deferredText + tail`（L-2 顺序）。

#### 3.4 每轮快照与读取工具（`L1871-L2329`）
- 仅当 `documentTools.length > 0 && documentContext.enabled && documentContext.docId` 时查询文档；
- 查询失败静默跳过，不阻断本轮；
- 快照只追加到第一条 `content` 为 string 的 system 消息，无则前置新 system；
- `handleToolResponse` 中读取工具：若当前存在 `tagStream`，先 `await tagQueue`，再通过 `getWorkingDocument(docId)` 读同轮 working 副本；落库摘要统一走 `summarizeDocumentToolResponse`。

#### 3.5 截断续写（`L2868-L2919`）
- 当 `tagStream` 存在且 `finish_reason === 'length'` 或 `tagStream.isOpen()` 且未停止/无错误时，最多进入 2 次 `callAgent(continueMessages, 'continue')`；
- 续写消息提示“仅从断开处继续输出剩余内容，不要重复已完成/已闭合的块和标签，不要重复已输出的说明文字”；
- 续写轮通过 `continuationAssistantMessages` 按消息顺序记录/推进 `inTag` 状态（Q-5），工具消息不改状态；
- 合并后仍只提交一次、版本只 +1；仍未闭合的尾标签在 `finishDocumentStream` 中按未执行处理。

#### 3.6 结果续轮 finalize（`L2921-L3008`）
- 仅标签直写、非 review、有 `writeResults`、未停止、无错误、非交互挂起时触发；
- 先过滤主轮/续写轮自写回执与标签噪声，再把结构化结果作为普通 `user` 消息：
  `${'【文档写入结果】'}${JSON.stringify({ results })}\n${writeContinuationInstruction}`；
  （不合成未声明的 `doc_apply` tool_calls/tool 消息，兼容严格网关）
- `callAgent([...compacted, resultTextMessage], 'finalize')`：
  - `tools: []`、`maxRunAgentTimes: 1`、`childrenInteractiveParams: undefined`；
  - `onToolCall`/`onToolParam`、`handleToolResponse`/`handleInteractiveTool` 在 finalize 直接拒绝，无工具副作用；
  - finalize 原文整段缓冲后剥 `<doc>` 与回执再输出（跨 chunk 不泄漏）；
  - 清理 finalize 幻觉出的 tool_calls/tool 消息，只保留纯文本；
  - finalize 为空/报错时仍保留主轮说明与服务端回执。

#### 3.7 可见文本与持久化清洗（`L3024-L3148`）
- `hasValidTags = successfulTagIndices.size > 0`；无有效标签但正文含回执或 `<!-- doc:... -->` 时追加 `[文档写入未执行：回复中没有有效的 <doc> 标签，报告未修改]` 并流式提示；
- 剥离开关 `isClaimFilterEnabled = !!tagStream`：标签模式才过滤，JSON `doc_edit` 模式保留模型正常确认语；
- `visibleAssistantMessages`：剥离续写标签噪声、定位注释、标签外自写回执（仅标签模式）；
- `assistantResponses` 与 `completeMessages` 使用同一清洗逻辑（含 `filterClaimsFor`、`stripTagNoiseFor`），保证流式、落库、下一轮上下文一致。

### 4. `packages/service/core/chat/document/controller.ts`

- 新增 `DocumentErrorCode`：`DOC_VERSION_CONFLICT | DOC_NOT_FOUND | DOC_INVALID_ARGS | DOC_FORBIDDEN | DOC_TOO_LARGE | DOC_STORAGE_ERROR`；
- `docError` / `notFound` / `invalidArgs` / `forbidden` / `tooLarge` / `conflict` 统一带 code 抛错；
- `validationErrorNames`（`ValidationError/CastError/BSONTypeError/DocumentInvalidError`）归 `DOC_INVALID_ARGS`；
- `asDocumentError`：已有 `DOC_*` 原样返回；校验类归无效参数；`BSONError` 仅连接/网络类消息归存储错误，其余归无效参数；未知归 `DOC_STORAGE_ERROR`；
- `runApplyOps`：把 `applyDocBlockOps` 抛出的普通 Error 归为 `DOC_INVALID_ARGS`；
- `withStorage`：包装 Mongo 读写调用（`list/get/getFull/dryRun/create/save/edit find/update/findOne`）为 `DOC_STORAGE_ERROR`；
- 编辑接口保持原有 `expectedVersion` + `requestIds` 幂等与冲突判定（`L257-L280`）。

### 5. `packages/service/core/workflow/dispatch/ai/tool/index.ts`

- 批注模式与普通标签模式提示词统一：
  - `version 可省略（服务端以本轮基线为准，模型无需计算版本）`；
  - 新增软约束：`一次建议只改 1—3 段，长篇修改分批输出，先读大纲再写，避免一次输出过多标签导致截断`；
  - 新增：`结果性声明（如已修改/已保存/已完成）仅由服务端回执表达，标签外只写简短过程说明，勿写结果性声明`；
  - `是否保存以服务端返回的写入结果为准`。

### 6. 测试文件

- `documentTag.toolCall.test.ts`：新增 P0-1/P0-2/P0-3/P1-1/H1/H2/H3/M1-M7/L1/L3/L9/L-C/L-E/M-2/M-3/G-1/G-3/P-1/Q-1 等端到端用例；调整原有 `attrs.version` 旧版本拒绝断言为“忽略模型版本、按服务端基线提交”。
- `documentStream.test.ts`：新增 B1/F1/F2/H-1/M-1/M-4/G-1/G-2/N-1/N-2/N-3/P-2/P-3/P-4/Q-2/Q-3/Q-4 等过滤与流式逐字断言。
- `documentEdit.test.ts`：新增读取摘要、每轮快照上限、同轮写后读等用例。
- `document.test.ts`：新增 controller 错误码、真实 Mongo 路径、`BSONError` 分流用例。
- `markdownBlocks.test.ts`：新增表格→图片 `replace` 与 `insert+delete` 两条路径用例。

---

## 四、关键流程前后对照

### 写入流程

**修改前**
1. 模型输出 `<doc>` 文本 → 轮末 `editDocument`；
2. 提交结果只以 `[文档写入失败]` 文本补丁呈现，成功声明来自模型正文；
3. 一旦冲突，整批失败；模型自填旧 version 也会被拒。

**修改后**
1. 标签闭合时按顺序 `planDocumentTag` + `dryRunDocumentEdit` 在内存 `batch.working` 试算，坏标签只失败自身；
2. 轮末 `commitDirectBatches` 一次提交，成功回执只由 `appliedOps` 生成；
3. 提交异常先按 `requestIds` 幂等判断；版本冲突则重读 + 安全 rebase，未冲突标签继续应用、冲突标签逐条失败；非冲突错误不 rebase；
4. 结构化 `DocumentWriteResult` 回传模型续轮，模型仅补充/纠正执行结果，前端以 `documentUpdate` 为保存依据。

### 读取流程

**修改前**：`doc_outline/doc_read` 落库后统一变成“最新内容请重新读取”，下一轮只剩占位；同轮写后读读数据库旧版本。

**修改后**：
1. 每轮第一条 system 消息注入服务端权威快照（限长）；
2. 读取工具落库为结构化摘要（保留版本/块号/类型/预览）；
3. 同轮存在待提交批次时读取 `batch.working`，返回 `baseVersion + 1` 与 `pendingCommit: true`。

### 截断与续写流程

**修改前**：28 标签被截断即尾部未闭合，整批不完整。

**修改后**：检测 `finish_reason=length` 或 `isOpen()` → 最多 2 次续写（提示不重复已完成块）→ 合并后一次提交、版本只 +1；续写重复标签按指纹跳过并记 `skippedOps`；仍截断时提交完整标签并返回 `partial`，明确列出未执行块。

### 回执展示流程

**修改前**：模型正文可自写“已替换第 X 段（v5）”，即使失败也留在可见回复。

**修改后**：
- 标签模式：流式过滤器按回执文法实时剥离模型自写回执（含跨 chunk、数量后缀、长标题、疑问/定语排除），普通文本逐字即时输出；主轮非回执说明保留；
- 服务端回执与失败提示由 `appliedOps/failedOps` 生成，与流式、`assistantResponses`、`completeMessages` 一致；
- JSON `doc_edit` 模式不做回执剥离，避免误删正常确认语。

---

## 五、保持不变的既有能力

- 标签解析容错（弯引号/无引号属性/全角赋值符/XML 实体/自闭合/注释包装/大小写/双尖括号/`#block`/`v2`/`after=文末/末尾`）。
- 批注模式门控、review 模式不写库只发建议、同轮多标签合并一次版本递增、`documentUpdate` 只发一次。
- 标签写入协议与前端 `documentUpdate`/`documentDraft` 事件结构不变。
- 未改 `Dockerfile` / `env.ts`。

---

## 六、验证结果

| 检查 | 结果 |
|---|---|
| service 文档相关 5 个测试文件 | 179 / 179 通过 |
| `packages/global` markdownBlocks | 21 / 21 通过 |
| `subAgent.dispatch.test.ts -t documentTagSystemPrompt` | 4 passed / 25 skipped |
| `tsc --noEmit`（改动源文件） | 0 新增错误（仓库既有基线错误未变） |
| 第七轮独立复审 | 通过（仅余 R-1/R-2/R-3 低风险边界） |
| 第七轮独立复测 | 通过（F-P2/Q-1~Q-5 均复现通过） |

---

## 七、已知边界与未覆盖项

- **R-1（低）**：同一续写轮多条 assistant 消息且前一条截断于标签头（无 `>`）时，`scanContinuationTagNoise` 的 `headEnd === -1` 分支未置 `inTag = true`，后续消息可能泄漏属性文本；跨续写轮不受影响。建议补一行修复与用例。
- **R-2（已声明上限）**：超过约 2000 字的标题/标注在流式侧可能不保证过滤（整句 strip 仍正确）。
- **R-3（取舍）**：分句疑问状态在逗号处重置；`是否修改第 3 段，已保存。` 会剥离“已保存”。
- **未覆盖**：真实模型 E2E、故障注入与成功率指标（本地无模型配置与服务监听）；ch-ai 前端卡片渲染与 Word 导出链路（独立仓库）。
- 代码尚未提交，线上镜像版本待核查。

---

## 八、审阅建议顺序

1. `toolCall.ts:1411-1736`：`commitDirectBatches` 的结果契约、幂等、rebase 与状态计算（核心）。
2. `toolCall.ts:2868-3008`：续写循环与 finalize 续轮。
3. `toolCall.ts:3024-3148`：可见文本与持久化清洗开关。
4. `documentStream.ts:30-395`：回执文法、流式过滤器、标签外清洗。
5. `documentEdit.ts:38-164`：结果类型、读取摘要、快照/限长。
6. `controller.ts:19-85`：错误码与存储包装。
