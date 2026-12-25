# 文档写入可靠性修复 — 实现阶段独立测试验收报告

- 验收角色：测试验收（独立复跑，不修改业务代码）
- 验收时间：2026-12-24 12:02（本地时间）
- 仓库：`/Users/macos/Documents/GitHub/FastGPT`
- 分支 / 基线：`ch-v4.14.31` / `79918506f4`（`fix: 文档标签属性支持 XML 实体解码与带空格自闭合`）
- 被测改动：工作区未提交（`git status --short` 共 7 个文件，未 commit / 未 push）
  - `packages/service/core/workflow/dispatch/tools/documentEdit.ts`
  - `packages/service/core/workflow/dispatch/ai/tool/documentStream.ts`
  - `packages/service/core/workflow/dispatch/ai/tool/toolCall.ts`
  - `packages/service/core/workflow/dispatch/ai/tool/index.ts`
  - `packages/service/test/core/workflow/dispatch/ai/tool/documentTag.toolCall.test.ts`
  - `packages/service/test/core/workflow/dispatch/tools/documentEdit.test.ts`
  - `packages/global/test/common/string/markdownBlocks.test.ts`
- 设计依据：`.codex/design/document-write-reliability.md`（重点：四、五节）
- 运行环境：macOS，Node v25.7.0，pnpm 9.15.9，Vitest 4.1.5

---

## 一、独立复跑的命令与真实输出摘要

> 以下均为本人在工作区直接执行的原始结果，未采信实现阶段摘要。

### 1. packages/service 指定测试（含 documentStream）

命令：

```bash
cd packages/service && pnpm exec vitest run -c vitest.config.ts \
  test/core/workflow/dispatch/tools/documentEdit.test.ts \
  test/core/workflow/dispatch/ai/tool/documentTag.toolCall.test.ts \
  test/core/workflow/dispatch/ai/tool/documentStream.test.ts \
  --coverage.enabled=false
```

真实结果摘要：

```text
✓ test/core/workflow/dispatch/ai/tool/documentTag.toolCall.test.ts  (28 tests) 20439ms
✓ test/core/workflow/dispatch/tools/documentEdit.test.ts            (34 tests) 10337ms
✓ test/core/workflow/dispatch/ai/tool/documentStream.test.ts       (36 tests) 6926ms
 Test Files  3 passed (3)
      Tests  98 passed (98)
   Duration  52.92s
```

### 2. packages/global markdownBlocks

命令：

```bash
cd packages/global && pnpm exec vitest run -c vitest.config.ts \
  test/common/string/markdownBlocks.test.ts --coverage.enabled=false
```

真实结果摘要：

```text
✓ test/common/string/markdownBlocks.test.ts (21 tests) 62ms
 Test Files  1 passed (1)
      Tests  21 passed (21)
   Duration  670ms
```

### 3. 提示词相关 subAgent 用例

命令：

```bash
cd packages/service && pnpm exec vitest run -c vitest.config.ts \
  test/core/workflow/dispatch/ai/tool/subAgent.dispatch.test.ts \
  -t documentTagSystemPrompt --coverage.enabled=false
```

真实结果摘要：

```text
✓ test/core/workflow/dispatch/ai/tool/subAgent.dispatch.test.ts (29 tests | 25 skipped) 5221ms
   ✓ review 关闭（默认）：提示直接写入报告，不含修订建议文案
   ✓ review 开启：保留修订建议文案
   ✓ review 开启时批注模式仍保留修订建议文案且附批注上下文
      Tests  4 passed | 25 skipped (29)
```

结论：实现阶段声称的三组测试命令全部独立复跑通过（服务端 98/98、全局 21/21、提示词 4/4），无失败/跳过（`-t` 过滤导致的 25 skipped 属预期）。

---

## 二、设计文档“新增/调整测试”1—7 逐项映射与真实断言核查

| # | 设计要求 | 对应用例（文件 :: 用例名） | 关键真实断言（已核对源码，非仅跑通） | 判定 |
|---|---|---|---|---|
| 1 | 多轮对话：第一轮读大纲后压缩历史，第二轮上下文仍含真实 `version/blockId`，不再出现“请重新读取” | ① `documentTag.toolCall.test.ts` :: `P0-1 每轮注入服务端文档快照：版本/块ID以服务端为准，不依赖历史记忆`<br>② `P0-1 读取结果落库为结构化摘要：保留版本/块ID/预览，不再出现“请重新读取”`<br>③ `documentEdit.test.ts` :: `summarizeDocumentToolResponse 保留版本/块ID/短预览…`、`buildDocumentSnapshotPrompt 注入权威版本、段落 ID 与短摘要`<br>④ `P0-1` 用例第二次 `run` 传入 `first.completeMessages` 复现第二轮 | ①断言 `system.content` 含 `【当前文档快照】`、`version=2`、`#3`，且不含模型传来的 `version=99`；第二轮重新注入仍含 `version=2/#3`。<br>②断言 `handleToolResponse.response`（同轮真实返回）`version===2`；落库 `completeMessages` 的 tool 消息为 `{docId:'A',version:2,total:1,blocks:[{blockId:3,type:'p',preview:'旧'}]}`，且整个历史 JSON 不含 `请重新读取`。<br>③断言 80 字截断预览、`pendingCommit:true` 保留、输入长正文不出现在摘要中；列表摘要保留 `docId/title/version`。 | 通过（附轻微缺口：第②项没有真正以“压缩后的历史”再发起第二轮模型调用，仅在①中两次 run 验证了快照重注入；落库摘要以 `completeMessages` 断言，未直接断言 `assistantResponses` 历史重建后的 tool 内容） |
| 2 | 同轮标签写后 `doc_outline/doc_read` 能看到新块号和待提交版本 | ① `documentTag.toolCall.test.ts` :: `P0-1 同轮标签写后读：doc_read 看到工作副本新块号与待提交版本`<br>② `documentEdit.test.ts` :: `runDocumentTool 同轮写后读优先返回批次工作副本与待提交版本` | ①同一模型调用内先流式输出 `<doc op="insert" after="3">插入段</doc>`，再调用 `doc_read`；断言返回 `version===3`、`pendingCommit===true`、块 ID 含新块 `6` 且其 `markdown==='插入段'`；最终 `editDocument` 只调用 1 次（写入仍在轮末）。<br>②断言提供 `getWorkingDocument` 时 `getDocument` 未被调用，返回 `version:3`、`pendingCommit:true`、块 `[3,6]`。 | 通过 |
| 3 | 模型带旧 `version` 不被拒绝；用户中途手动保存冲突时安全标签 rebase 成功、冲突标签单条失败 | ① `documentTag.toolCall.test.ts` :: `P0-2 模型旧 version 不再拒绝：服务端以本轮基线提交`<br>② `P0-2 提交冲突安全 rebase：未冲突标签继续落库，冲突标签单条失败`<br>③ `P0-2` 旧用例改造：`attrs.version 为旧版本：忽略模型版本，仍按本轮基线生成建议`（review 模式）<br>④ `documentEdit.test.ts` 既有用例调整：`replace/delete 读取最新版本并写入单条 op`、`prepareDocumentTagProposal` 旧 version 用例 | ①输入 `version="1"`、上下文 `version:2`，断言 `editDocument` 收到 `expectedVersion:2`，可见文本含 `已替换第 3 段（v3）` 且不含 `版本冲突`。<br>②`editDocument` 首次 `expectedVersion=2` 抛冲突（同时模拟用户写入使版本变 3）；断言被调用 2 次，第二次 `expectedVersion=3`、`ops` 仅含未冲突块 `blockId:3`；`documentUpdate` 事件**恰好 1 个**，数据 `{version:4,baseVersion:3}`；可见文本含 `已替换第 3 段（v4）`、不含 `已替换第 5 段`、含 `第 5 段已被修改，未执行`；结构化结果 `status==='partial'`、`versionBefore:3`、`versionAfter:4`、`appliedOps` 长 1、`failedOps[0]` 为 `{blockId:5,code:'conflict'}`、`latestOutline` 长 2。 | 通过 |
| 4 | 28 标签响应截断：自动续写并一次提交；续写失败时部分完成且无虚假成功回执 | ① `documentTag.toolCall.test.ts` :: `P0-3 28 标签输出截断：自动续写并在合并后只提交一次、版本只 +1`<br>② `P0-3 续写仍截断：提交完整标签为 partial，明确列出未执行块且无虚假回执` | ①首轮 27 个闭合 + 第 28 个残缺标签且 `finish_reason:'length'`，续写输出 `正文</doc>`；断言 `editDocument` 1 次、`expectedVersion=2`、`ops.length===28`、`documentUpdate` 1 个且 `{version:3,baseVersion:2}`；续写请求最后一条 user 消息含 `【文档续写】` 与 `不要重复`；结果 `status==='applied'`、`appliedOps.length===28`、`failedOps.length===0`。<br>②两轮均截断（第二轮空），模型终轮注入 `已替换第 3 段（v3）`；断言仅提交块 1、2；`documentUpdate` 1 次；文本含 `已替换第 1、2 段（v3）`、`未保存`、`替换第 3 段未执行`，且**不含**模型自写的 `已替换第 3 段（v3）`；结果 `status==='partial'`、`appliedOps` 长 2、`failedOps[0]` 为 `{blockId:3,code:'unclosed'}`。 | 通过（附轻微弱点：用例①中 `expect(h.runs).toHaveLength(2)` 断言的是测试自己预先赋值的数组长度，属恒真断言，无实际证明力；但续写确已发生由续写请求消息内容与 28 条 ops 合并提交等断言独立证明。另“续写次数上限 2 次”仅由代码 `truncationRounds < 2` 保证，无用例直接断言上限） |
| 5 | 单标签块不存在：其余标签仍落库并各得回执 | `documentTag.toolCall.test.ts` :: `P0-3 单标签块不存在：其余标签仍落库并各自得到回执` | 输入块 99 坏标签 + 块 3 好标签；断言 `editDocument` 1 次且 `ops` 仅含 `{replace, blockId:3}`；可见文本同时含 `目标段落不存在` 与 `已替换第 3 段（v3）`；结果 `status==='partial'`、`appliedOps` 长 1、`failedOps` 长 1 且 `blockId===99`。 | 通过 |
| 6 | 无有效标签但正文声称“已替换第 X 段”：强制提示未修改，版本不变 | `documentTag.toolCall.test.ts` :: `P1-1 无有效标签但正文声称“已替换第 X 段（vN）”：提示未修改、版本不变、伪回执不进入可见回复` | 输入纯文本 `已替换第 3 段（v2）\n这是说明文字`；断言 `editDocument`/`createDocument` 均未调用（版本不变的实际保障）、`documentUpdate` 0 个；可见文本与 `assistantResponses` 均含 `文档写入未执行` 与该说明文字、且均不含 `已替换第 3 段（v2）`。 | 通过（“版本不变”通过“无写入调用”间接断言，未直接比对文档 version 值；属可接受强度） |
| 7 | 表格→图片 replace / insert+delete 单测与渲染检查 | `packages/global/test/common/string/markdownBlocks.test.ts` :: `表格替换为图片，以及先插图后删表两条路径均保持图片段落且无表格残留` | 构造 `table+paragraph` 文档：<br>①`replace` 表格块为 `![图](url)`：断言类型变为 `['paragraph','paragraph']`、首块 `markdown===image`、`joinDocBlocks` 含图片、无 `table` 块、`getDocOutline` 首块 `{blockId:1,type:'paragraph',preview:image}`。<br>②同一次 `applyDocBlockOps` 中 `insert` 图片后 `delete` 原表格块：断言结果块 ID 为 `[3,2]`、首块为图片段落、无 `table`、`joinDocBlocks===` 图片 + `尾段` 精确字符串。 | 单测通过；**前端真实渲染/导出链路未覆盖**（见第五节） |

映射结论：设计文档 1—7 项均有对应测试与真实断言，无仅“跑通无断言”的项。

---

## 三、旧断言是否被弱化以掩盖回归（重点核查）

被修改的既有断言只有三处，均为设计 P0-2“版本权威在服务端”的直接行为变更，**不属于掩盖回归**：

1. `documentEdit.test.ts` `replace/delete 读取最新版本并写入单条 op`：模型传 `version:3`（文档实际 v2）时，`expectedVersion` 由旧值 `3` 改为 `2`。
   - 合理性：旧行为 `expectedVersion = attrs.version ?? snapshot.version` 正是设计文档点名的 P0 缺陷（模型历史版本成为拒绝/错基线理由）；新行为与设计 P0-2 第 1 条一致，且用例保留了对写入 ops、回执文本与注释的完整断言。
2. `documentEdit.test.ts` `prepareDocumentTagProposal` 旧 version 用例：由“返回 `版本冲突`”改为“`ok:true` 且 `baseVersion===2`”。
   - 合理性：同上，且仍断言块不存在错误、空正文错误、缺 `defaultDocId` 等其余校验未被放松。
3. `documentTag.toolCall.test.ts` `attrs.version 与基线不一致：失败且不发建议` 改为 `attrs.version 为旧版本：忽略模型版本，仍按本轮基线生成建议`：由“0 个 proposal、未 dryRun”改为“1 个 proposal 且 `baseVersion:2`、dryRun 1 次、不写库”。
   - 合理性：与设计一致，且要求更强（不仅不报错，还断言 baseVersion 取服务端基线）。

其他既有用例（未闭合标签、同块冲突、批注门控、直写合并一次提交、documentUpdate、review 模式等）断言均保持原强度。未发现通过删除断言、放宽匹配或 `.skip` 掩盖回归的情况。

---

## 四、TypeScript 类型检查（实现阶段 tsc 输出核查）

命令与结果：

```bash
cd packages/service && pnpm exec tsc --noEmit -p tsconfig.json   # 419 个错误（几乎全部为 test/ 下路径别名无法解析的基线问题）
cd packages/global  && pnpm exec tsc --noEmit -p tsconfig.json   # 292 个错误（同上）
```

甄别结论：
- **本次改动的 4 个业务源文件（`documentEdit.ts`、`documentStream.ts`、`toolCall.ts`、`tool/index.ts`）错误数为 0**。
- `packages/service` 非 `test/` 目录仅 2 个基线错误且与本次改动无关：`common/middle/httpAgent.ts(6,12) TS7017`、`core/ai/config.ts(18,23) TS7017`。
- 改动测试文件新增部分（`documentEdit.test.ts` 第 893 行以后、`documentTag.toolCall.test.ts`、`markdownBlocks.test.ts` 新增用例）未引入新的类型错误；`documentEdit.test.ts` 中 `TS2339 Property 'error' ...` 均位于改动前既有行（基线文件 891 行内）。
- 说明：两个包 `tsc -p` 本身因 tsconfig 未配置 `paths` 对 test 别名解析失败，属基线环境状态，不代表本次改动引入错误。

---

## 五、真实模型 E2E / 故障注入 / 截图留痕

环境核查（本人实际执行）：

| 检查项 | 结果 | 证据 |
|---|---|---|
| FastGPT 应用服务（3000 / 20001） | 未运行 | `curl localhost:3000` 连接失败（000）；`localhost:20001` 连接失败（000）；`lsof -iTCP -sTCP:LISTEN` 无 3000/20001 监听 |
| MongoDB / PG / Redis 容器 | 运行中 | `docker ps`：`fastgpt-mongo:27017`、`fastgpt-pg:5432`、`fastgpt-redis:6379`、`openviking:1933` |
| 模型配置 | 不可用 | `projects/app/data/config.json` 仅 24 行，无模型通道配置；`config.local.json` 虽声明 `llmModels`（gpt-5/gpt-4o 等），但无 `requestUrl`/`baseUrl`/API Key 字段，无可访问模型端点 |
| 前端文档卡片渲染代码 | 不在本仓库 | `projects/app/src`、`packages/web` 内无 `documentUpdate`/`documentDraft`/`documentProposal` 引用；相关消费在独立仓库 `/Users/macos/Documents/GitHub/ch-ai`（`src/views/embed/chat/useChatDocuments.js` 等） |

结论：本地不具备启动 FastGPT 服务并接入真实模型的条件，**未执行真实模型 E2E 与线上故障注入**；本报告不包含任何伪造的 E2E 结果或截图（未创建 `docs/test-evidence/` 目录，无截图）。

未覆盖项清单：
1. 真实模型长报告 20+ 段整章修改、多轮连续追问、表格换图片、写入前手动编辑冲突、断流/截断、纯文字伪回执等 E2E 场景。
2. 成功率指标统计（写入意图轮次成功提交率 ≥95%、重试次数、部分完成率、虚假成功次数=0）无真实流量数据。
3. 前端文档卡片渲染与导出链路（图片段落在 ch-ai 卡片/导出中的呈现）未经自动化或人工 UI 验证；第 7 项仅覆盖后端块操作与大纲，不覆盖渲染。
4. 续写次数上限（2 次）的显式用例、存储层/网络层真实异常（`editDocument` 写入成功但响应丢失的幂等边界）未覆盖。
5. 网络级故障注入（Mongo 写入超时、断流）未覆盖，冲突仅以 mock `editDocument` 抛错模拟。

---

## 六、发现的问题（不阻断 1—7 验收，建议后续处理）

1. **【契约完整性-中低】rebase 成功时 `writeResults.failedOps` 会漏掉提交前已判失败的标签**
   - 证据：`toolCall.ts:1181` 先 `priorFailed = toFailedOps(failuresFor(batch.docId))` 并把它们加入 `includedFailures`；若随后 `editDocument` 冲突且 rebase 部分成功，`toolCall.ts:1259-1288` 的 `failures` 只取 `!includedFailures` 的剩余失败 + rebase 失败，`failedOps` 由该数组生成。即“单标签无效（如块不存在）+ 另一标签提交冲突 rebase”同时发生时，结构化结果 `failedOps` 缺少先前的无效标签（用户可见文本已输出其失败，但模型消费的工具结果缺失）。
   - 影响：P0-0 结构化结果与实际失败项不一致；现有 1—7 用例未覆盖“预校验失败 + 提交冲突”组合。
2. **【契约完整性-低】rebase 全部成功时 `status` 仍固定为 `'partial'`**
   - 证据：`toolCall.ts:1290` rebase 成功分支无条件 `status: 'partial'`。若首次提交因非冲突瞬时异常失败、重读后所有标签均成功应用（`failedOps` 为空），结果仍报 `partial`，与 P0-0 的 `applied/partial/failed` 定义不一致。
3. **【测试质量-低】续写用例存在恒真断言**：`documentTag.toolCall.test.ts` 中 `expect(h.runs).toHaveLength(2)` 断言的是测试自身赋值的 mock 数组；建议改为断言 `h.snapshots.length`（主请求 + 续写请求 + 结果续轮）或续写请求被调用的次数。
4. **【测试质量-低】第 1 项“压缩历史后第二轮”未做真正的端到端多轮回放**：现有用例以直接传入 `completeMessages` 复现第二轮，未经过 `GPTMessages2Chats → chats2GPTMessages` 的历史重建路径验证落库摘要（尤其 `reserveTool:true` 下 tool 摘要）在下一轮被模型实际看到；同时快照用例第一次 run 未产生文档读取，第二次 run 的 `messages` 来自第一次纯文本回复。建议补一条“第一轮 doc_outline + 落库摘要 → 重建历史 → 第二轮不含‘请重新读取’且含块 ID/版本”的用例。

---

## 七、验收结论：**有条件通过**

- 通过依据：
  - 三条指定测试命令独立复跑全部通过：服务端 98/98、全局 21/21、提示词 4/4。
  - 设计文档“新增/调整测试”1—7 项均能映射到具体用例并有实质断言，覆盖多轮快照/结构摘要、同轮写后读、旧 version 忽略、冲突安全 rebase 且 `documentUpdate` 仅一次、28 标签截断续写合并一次提交与续写失败 partial、单标签失败隔离、无标签伪回执拦截、表格→图片两条路径。
  - 旧断言修改均对应设计 P0-2 预期行为，未发现弱化断言掩盖回归。
  - 改动业务源文件 `tsc --noEmit` 无新增类型错误。
- 条件/未覆盖：
  - 真实模型 E2E、故障注入、指标留痕未执行（本地无 FastGPT 服务运行且无模型端点/凭据），前端文档卡片渲染与导出未验证（相关代码在 `ch-ai` 仓库）。
  - 第六节 1、2 两个非阻断契约小缺陷建议在后续阶段修复并补组合场景用例。

报告路径：`.codex/issue/document-write-reliability/report.md`

---

# 回归修复复测（第二轮独立验收）

- 复测时间：2026-12-24 12:28—12:45（本地时间）
- 分支 / 基线：`ch-v4.14.31` / `79918506f4`（改动仍未提交）
- 被测改动（9 个文件）：
  - 业务：`packages/service/core/chat/document/controller.ts`、`packages/service/core/workflow/dispatch/ai/tool/toolCall.ts`、`documentStream.ts`、`index.ts`、`packages/service/core/workflow/dispatch/tools/documentEdit.ts`
  - 测试：`documentTag.toolCall.test.ts`、`documentStream.test.ts`、`documentEdit.test.ts`、`packages/global/test/common/string/markdownBlocks.test.ts`
- 复测方式：独立重跑指定命令 + Node 直接调用过滤函数/解析器管线做边界复现 + 静态核对实现与断言；未修改业务代码，临时探针测试已删除。

## 一、命令与真实输出摘要

### 1. service 五个测试文件

```bash
cd packages/service && pnpm exec vitest run -c vitest.config.ts \
  test/core/chat/document.test.ts \
  test/core/workflow/dispatch/ai/tool/documentDraft.test.ts \
  test/core/workflow/dispatch/ai/tool/documentStream.test.ts \
  test/core/workflow/dispatch/tools/documentEdit.test.ts \
  test/core/workflow/dispatch/ai/tool/documentTag.toolCall.test.ts \
  --coverage.enabled=false
```

真实输出：

```text
✓ test/core/workflow/dispatch/ai/tool/documentTag.toolCall.test.ts (43 tests) 15038ms
✓ test/core/chat/document.test.ts (9 tests) 8823ms
✓ test/core/workflow/dispatch/ai/tool/documentStream.test.ts (41 tests) 4529ms
✓ test/core/workflow/dispatch/ai/tool/documentDraft.test.ts (9 tests) 5729ms
✓ test/core/workflow/dispatch/tools/documentEdit.test.ts (36 tests) 5421ms
 Test Files  5 passed (5)
      Tests  138 passed (138)
   Duration  55.33s
```

### 2. global markdownBlocks

```text
✓ test/common/string/markdownBlocks.test.ts (21 tests) 60ms
 Test Files  1 passed (1)
      Tests  21 passed (21)
```

### 3. subAgent 提示词回归

```text
✓ test/core/workflow/dispatch/ai/tool/subAgent.dispatch.test.ts (29 tests | 25 skipped) 3664ms
      Tests  4 passed | 25 skipped (29)
```

三组命令全部通过（138 + 21 + 4），无失败/跳过（25 skipped 为 `-t` 过滤）。

## 二、上轮评审缺陷逐项独立验证结果

> 除跑实现用例外的独立复现：将 `documentStream.ts` 用 `node --experimental-transform-types` 直接加载，编写 `/tmp` 探针脚本调用 `createReceiptClaimFilter` / `stripReceiptClaims` / `hasReceiptClaim` 与 `createDocumentTagParser` 管线；L1 额外用临时 vitest 探针（已删除）打印 `answerText()` 与 `assistantResponses`。

| 缺陷 | 实现用例 | 独立复现结果 | 判定 |
|---|---|---|---|
| B1 | `documentStream.test.ts` B1 三条 | 直接调用 `createReceiptClaimFilter`：<br>①`['好的，已为您','修改完毕。','接下来说明','第二点']` → `"好的，已为您修改完毕。接下来说明第二点"`（与期望一致，无重复）；<br>②`已`+70 字拆两段 + `尾巴` → 原文完整，`已` 仅出现 1 次；<br>③回执跨 chunk `['已替换第 3 ','段（v2）','\n说明']` → `"\n说明"`；`已替换第 3 段（v2）` 不泄露。<br>**但独立边界复现发现 2 类文本损坏缺陷（见下）** | 部分失败 |
| H1 | `H1 先前失败标签 + 冲突 rebase 成功…` | 用例断言 `status==='partial'`、`appliedOps` 长 1、`failedOps` 含 `blockId:99` 且不含 3；代码 `toolCall.ts:1467-1476` 已将 `priorFailed` 合并进 rebase 成功分支的 `failedOps`，`recordAppliedSuccess` 按 `failedOps.length` 计算 partial。静态与用例一致 | 通过 |
| H2 | `H2 写入轮主轮文本不外发…`、`H2 失败轮不保留主轮成功声明…` | 写入轮主轮文本 `好的，已替换第 3 段（v2）`/`以上是初稿。` 不出现在可见文本与 `assistantResponses`；最终答复仅终轮产生一次（`已完成第 3 段修改。` 在 text 与 visible 各出现 1 次）；失败轮 `status:'failed'`、`failedOps[0].code==='storage'`，主轮成功声明被剔除；无标签普通回复既有用例 `未闭合标签…；无标签时文本原样透传` 与 M6 非文档场景断言完整保留 | 通过 |
| H3 | `H3 finalize 阶段跨 chunk <doc> 不泄露正文…` | 终轮 `['前文<d','oc op="replace" block="4">泄露正文</d','oc>结尾']` → 可见文本含 `前文结尾`、不含 `<doc`/`泄露正文`；`finalize` 请求 `body.tools` 为 `[]`；`handleToolResponse` 返回 `最终答复阶段不允许调用工具`；无 `toolCall` 事件。代码 `toolCall.ts:2050-2053` 整段缓冲终轮文本，结束后统一过滤输出 | 通过（轻微缺口：用例未断言 `assistantResponses` 含 `前文结尾`，仅断言不含泄露内容） |
| M1 | `M1 写入结果续轮与持久化不留未声明 doc_apply…` | 终轮以 user 消息 `【文档写入结果】` 传递（`toolCall.ts:2833-2836`），无合成 `doc_apply tool_calls/tool` 消息；`completeMessages` 不含 `doc_apply`/`"tool_call_id"`、含 `【文档写入结果】`；`assistantResponses` 不含 `doc_apply` | 通过 |
| M2 | `M2 首次提交已生效但响应丢失…` | 失败后重读 `getFullDocument`，`requestIds[baseVersion]===requestId` 时按成功复用（`toolCall.ts:1393-1412`）；用例断言 `editDocument` 1 次、`documentUpdate` 1 次（v3/base2）、`status:'applied'`、`versionAfter:3`、`appliedOps` 长 1 | 通过 |
| M3 | `M3 仅版本冲突触发 rebase…` | `controller.ts` 引入结构化错误码；`classifyDocumentError` 优先读 `error.code`；`isVersionConflictError` 才进入 rebase（`toolCall.ts:1414-1450`）。用例：`DOC_STORAGE_ERROR` 仅调用 1 次 `editDocument`、`status:'failed'`、code `storage`；`DOC_VERSION_CONFLICT`（无中文文案）重试 1 次后全部成功 → `status:'applied'`、`versionBefore:3`、`versionAfter:4`；坏标签隔离见 H1/P0-3 | 通过 |
| M4 | `M4 部分 rebase 成功时…草稿 phase failed` | 用例断言存在 `phase:'failed'` 的 `documentDraft` 事件且含 `第 5 段已被修改，未执行`；代码在 rebase 失败条目处调用 `emitTagFailed(index)`（`toolCall.ts:1477-1482`），按草稿索引发 failed | 通过 |
| M5 | `M5 截断续写重复已完成标签…`、`M5 同 block 多次 replace 不同内容…` | 重复 insert 指纹（op+doc+目标+规范化正文）被跳过并计入 `skippedOps`（长 2），`status:'applied'`、`failedOps` 空；同 block 两次不同正文 replace 均保留在 `ops`；仅续写轮启用去重（`continuationRoundActive`） | 通过 |
| M6 | `M6 快照只追加到第一条 system…`、`M6 文档快照上限`（2 条） | 仅第一条 system 追加，第二条 `S2` 不变；无文档工具场景不调用 `getDocument`、不注入快照；90 块/60 标题场景截断并提示 `doc_outline 分页`，块行数 ≤50，prompt 长度 ≤4500 | 通过 |
| M7 | `M7 空批次（标签试算全失败）时…` | `getWorkingDocument` 增加 `!batch.ops.length` 判空（`toolCall.ts:2211`）；用例坏标签后 `doc_read` 返回 `version:2`、`pendingCommit` 为 `undefined` | 通过 |
| L1 | `L1 仅失败标签不算有效标签…` | `hasValidTags` 改用 `successfulTagIndices`（`toolCall.ts:2899`），仅失败标签时流式文本含 `目标段落不存在` 与 `文档写入未执行`、不含伪回执。<br>**独立探针发现落库不一致（见下）** | 部分失败 |
| L2 | `L2 回执与普通文本同 chunk…` | 覆盖的 7 个断言均通过；**独立边界复现发现误删/漏删（见下）** | 部分失败 |
| L3 | `L3 tagQueue 异常兜底` | SSE 回调抛错后 `runToolCall` 仍 resolve，文本含 `文档写入失败`，结构化结果 `failedOps` ≥1；`finishDocumentStream` 中 `await tagQueue.catch(() => undefined)`（`toolCall.ts:1664`） | 通过 |
| L4/L5 | 未发现以 L4/L5 命名的新增用例 | `executeDocumentTag` 契约由既有用例覆盖并全部通过：`replace/delete 读取最新版本并写入单条 op`、`缺目标报告、选区模式禁止 create/replace、停止后不写`、`写入异常转为简短中文说明`、`批注模式允许 create…`；静态核对所有失败均 `return fail(...)`、异常落入 `catch` 返回 `fail(describeDocumentError)`，不抛出。**缺专项新增用例** | 通过（依赖既有用例） |

## 三、独立复现发现的失败项（需修复后复测）

### F1【B1 过滤导致普通文本丢字/丢换行】（中）
`createReceiptClaimFilter.push` 每次都对未完成的 `pending` 执行 `stripReceiptClaims` → `cleanupReceiptResidue`，其中 `^[ \t]*[，,。；;、]+` 与 `^[\s,，。；;、]+$` 会把“单独成 chunk 的标点/换行”当作残留删除。真实流式按 token/字符分包时（`documentStream` 解析器逐字符输入也会逐字符产出 text 事件）会丢标点。
- 证据（Node 直接调用）：
  - `['好的','的','，','已','为','您',...]` 逐字输入 `好的，已为您修改完毕。接下来说明第二点` → 输出 `好的已为您修改完毕。接下来说明第二点`（丢 `，`）。
  - `['Hello', ',', ' world', '!']` → `Hello world!`（丢 `,`）。
  - `['第一段。', '\n', '第二段。']` → `第一段。第二段。`（丢换行）。
  - 通过 `createDocumentTagParser` + 过滤器逐字输入同一句，同样丢 `，`。
- 影响：文档场景/写入轮可见回复丢标点或段落换行；现有 B1 用例只测多字 chunk 未覆盖。

### F2【L2 回执正则误删正常说明、无空格版本变体漏删】（中）
- `hasReceiptClaim` / `stripReceiptClaims` 对裸 `已保存`、`已追加到文末` 匹配过宽：
  - `已保存的版本是 v2` → `has:true`，strip 后为 `""`（整句被删）。
  - `已保存的设置可以在历史记录中查看` → strip 后 `的设置可以在历史记录中查看`。
  - `已追加到文末的内容` → strip 后 `的内容`。
- 版本尾无括号且无空格：`已替换第3段v12` → strip 后残留 `v12`（`VERSION_TAIL` 的 `\s(?:v|…)\s*\d+` 要求前导空白）。
- 现有 L2 用例的“正常说明不被误删”只覆盖 `已替换的内容如下`，未覆盖上述变体。

### F3【L1 失败标签轮：流式与落库不一致，未修改提示不进 `assistantResponses`】（低-中）
探针（`<doc op="replace" block="99">坏标签</doc>` 且正文含伪回执）：
- `answerText()` = `"\n\n[文档写入失败：目标段落不存在，请重新读取大纲]\n\n[文档写入未执行：回复中没有有效的 <doc> 标签，报告未修改]"`；
- `assistantResponses` = `[{"text":{"content":"[文档写入失败：目标段落不存在，请重新读取大纲]","isFinal":true}}]`。
原因：`writeResults` 非空使 `isWriteTurn=true`，主轮消息经 `compactDocumentText(..., {omitText:true})` 丢弃标签外文本，追加在其后的 `[文档写入未执行…]` 通知一并被丢弃。用例 L1 只断言 `answerText()`，未断言 `assistantResponses`，掩盖了该不一致。

## 四、新增/调整测试有效性核查

- 上轮恒真断言 `expect(h.runs).toHaveLength(2)` 已改为 `expect(h.snapshots).toHaveLength(3)` 并校验续写/结果消息内容，有效。
- 新增测试未见恒真断言；H1/H2/H3/M1-M5/M7/L1/L3 均对结构化结果或事件数组做具体值/长度断言。
- 旧断言调整仅两处且符合 H2 设计：`新建` 用例改为断言主轮前后说明不外发、历史不保留主轮正文；`attrs.version` 用例沿用上轮 P0-2 调整。未见用 `.skip`/删断言掩盖回归。
- 弱点：L1 仅断言流式文本未断言落库（导致 F3 漏网）；H3 未断言落库包含 `前文结尾`；B1/L2 缺少逐字符分包与 `已保存的…` 类正常句边界用例。
- 既有 7 项设计场景（多轮快照/结构摘要、同轮写后读、旧 version 忽略与冲突 rebase+单次 documentUpdate、28 标签续写与 partial、单标签失败隔离、无标签伪回执、表格→图片）对应用例全部仍在且通过，新增的“多轮历史重建：经 GPTMessages2Chats -> chats2GPTMessages…”用例补上了上轮指出的多轮回放缺口。

## 五、tsc 核查

```bash
cd packages/service && pnpm exec tsc --noEmit -p tsconfig.json   # 419 个错误（与上轮基线一致）
cd packages/global  && pnpm exec tsc --noEmit -p tsconfig.json   # 292 个错误（与上轮基线一致）
```

- 本次改动的 5 个业务源文件（含 `controller.ts`）错误数 **0**；`packages/service` 非 `test/` 目录仅 2 个既有基线错误（`httpAgent.ts`、`ai/config.ts` TS7017）。
- 改动测试文件新增行（`documentEdit.test.ts` 893 行以后等）未引入新的类型错误；保留的 `TS2339 Property 'error'` 均位于改动前既有行。

## 六、真实模型 E2E / 前端渲染（仍未覆盖）

复查与上轮一致：
- `curl localhost:3000` → `000`，`curl localhost:20001` → `000`，`lsof` 无 3000/20001 监听；
- `projects/app/data/config.json` 无模型通道配置；`config.local.json` 无 `requestUrl`/`baseUrl`/`apiKey` 字段；
- 前端文档卡片在独立仓库 `ch-ai`（`src/views/embed/chat/useChatDocuments.js` 存在），未纳入本次仓库验收。
故未执行真实模型 E2E、线上故障注入、成功率指标统计与前端渲染/导出验证，无截图。

## 七、最终验收结论：**不通过**

- 上轮评审缺陷的主要修复与新增用例整体有效：138+21+4 测试全部通过；H1/H2/H3/M1/M2/M3/M4/M5/M6/M7/L3 与 L4/L5 既有契约验证通过；tsc 无新增错误；上轮两项契约小缺陷（rebase 漏失败项、rebase 全成功误报 partial）已修复。
- 但不通过原因（独立复现的失败项）：
  1. F1：B1 回执过滤器在逐字符/单标点 chunk 下丢弃标点与换行，用户可见回复文本损坏；
  2. F2：L2 回执正则误删正常说明（如 `已保存的版本是 v2` 被整句清除）、无空格版本回执残留 `v12`；
  3. F3：L1 仅失败标签轮，流式输出含 `[文档写入未执行…]` 提示但落库 `assistantResponses` 缺失，且用例未覆盖该通道。
- 修复建议：过滤器的标点清理只应在确认剥离回执的片段上执行或保留单字符标点/换行；收窄 `已保存`/`已追加到文末` 的无目标匹配边界并覆盖无括号版本写法；把未写入提示写入最终可见文本并补 `assistantResponses` 断言。上述修复后复测本报告第三节 F1—F3 即可转入通过。
- 未覆盖项：真实模型 E2E/故障注入/指标、前端 ch-ai 渲染与导出（环境不可用，同第六节）。

报告路径：`.codex/issue/document-write-reliability/report.md`

---

# 第三轮独立复测（回归修复验收）

- 复测时间：2026-12-24 12:52—13:10（本地时间）
- 分支 / 基线：`ch-v4.14.31` / `79918506f4`（改动未提交，10 个改动文件，新增 `packages/service/test/core/chat/document.test.ts`）
- 方式：独立重跑全部指定命令 + Node 直接加载 `documentStream.ts` 做 F1/F2/H-1 探针 + 临时 vitest 探针验证 F3（已删除）+ 实现与断言静态核对。未修改业务代码，未 push。

## 一、命令与真实输出摘要

### 1. service 五个测试文件

```text
✓ test/core/chat/document.test.ts (10 tests) 12162ms
✓ test/core/workflow/dispatch/ai/tool/documentTag.toolCall.test.ts (50 tests) 18240ms
✓ test/core/workflow/dispatch/ai/tool/documentDraft.test.ts (9 tests) 2699ms
✓ test/core/workflow/dispatch/tools/documentEdit.test.ts (36 tests) 12337ms
✓ test/core/workflow/dispatch/ai/tool/documentStream.test.ts (46 tests) 4528ms
 Test Files  5 passed (5)
      Tests  151 passed (151)
   Duration  80.36s
```

### 2. global markdownBlocks

```text
✓ test/common/string/markdownBlocks.test.ts (21 tests) 84ms
 Test Files  1 passed (1)
      Tests  21 passed (21)
```

### 3. subAgent 提示词回归

```text
✓ test/core/workflow/dispatch/ai/tool/subAgent.dispatch.test.ts (29 tests | 25 skipped) 3459ms
      Tests  4 passed | 25 skipped (29)
```

三组命令全部通过（151 + 21 + 4），无失败/跳过（25 skipped 为 `-t` 过滤）。

## 二、F1 / F2 / F3 独立复现结果

> 探针直接将 `documentStream.ts` 以 `node --experimental-transform-types` 加载调用 `createReceiptClaimFilter` / `stripReceiptClaims` / `hasReceiptClaim` 与 `createDocumentTagParser` 管线；F3 另用临时 vitest 探针打印 `answerText()`、`assistantResponses`、`completeMessages`（探针文件已删除）。

### F1 标点/换行丢失 — 已修复

| 独立用例 | 结果 |
|---|---|
| 逐字输入 `好的，已为您修改完毕。接下来说明第二点`（filter 与 parser+filter 管线） | 原样输出，标点/换行无丢失 |
| `['Hello', ',', ' world', '!']` | `Hello, world!` |
| 独立 `'\n'` chunk `['第一段。','\n','第二段。']` | `第一段。\n第二段。` |
| 中文单标点 chunk `['第一段','，','第二段','。','结束']` | `第一段，第二段。结束` |
| 回执仍过滤 `['已替换第 3 段（v2）','。结束']` | `结束` |
| 回执+说明 `['已替换第 3 段（v2）。\n接下来是说明。']` | `\n接下来是说明。` |
| 普通含“已”跨 chunk 原输入 | `好的，已为您修改完毕。接下来说明第二点` |

### F2 回执正则边界 — 已修复（附 2 条已知取舍）

| 独立用例 | 实际输出 | 判定 |
|---|---|---|
| `已保存的版本是 v2` | 原样保留 | 通过 |
| `已保存的设置可以在历史记录中查看` | 原样保留 | 通过 |
| `已追加到文末的内容` | 原样保留 | 通过 |
| `已替换第3段v12` | `""`（无 v12 残留） | 通过 |
| `已保存（v2）的配置说明` | 原样保留整句 | 通过 |
| `内容已保存` | `内容`（保留正文“内容”，剥离裸声明） | 通过（与实现用例一致） |
| 裸声明 `已修改` / `已替换` / `已完成修改` / `已写入报告` / `已保存` / `已删除` | `hasReceiptClaim` 均为 `true` | 通过 |
| 正常句 `已保存的版本是 v2` / `已保存的设置…` / `已替换的内容如下` / `已完成修改的版本` | `hasReceiptClaim` 均为 `false` | 通过 |
| `已替换后的内容说明` / `已保存后请查看` / `已删除的内容` | 原样保留 | 通过 |
| 多次回执 `已替换第 3 段（v2）。\n已删除第 4 段（v3）。\n说明` | `\n\n说明` | 通过 |

已知取舍（非阻断，记录备查）：
- 回执后紧跟英文句点 `已替换第 3 段（v2）.\n说明` 会残留 `.`（`consumeTrailingPunctuation` 只含中文/半角逗号分号顿号与中文句号）；
- 无任何标点/空格分隔的声明紧接中文（如 `已替换第 3 段这是普通说明`）按新边界不剥离，以避免误删正常定语/叙述；测试输入已相应由 `'已替换第 3 段','这是普通说明'` 调整为 `'已替换第 3 段','，这是普通说明'`。

### F3 仅失败标签轮 notice 流式/落库一致性 — 已修复

临时探针对 L1 场景（`已替换第 3 段（v2）。\n<doc op="replace" block="99">坏标签</doc>`）实测：
- `answerText()` = `"\n\n\n[文档写入失败：目标段落不存在，请重新读取大纲]\n\n[文档写入未执行：回复中没有有效的 <doc> 标签，报告未修改]"`
- `assistantResponses` = `[{"text":{"content":"\n[文档写入失败：目标段落不存在，请重新读取大纲]\n\n[文档写入未执行：回复中没有有效的 <doc> 标签，报告未修改]","isFinal":true}}]`
- `completeMessages` 的 assistant 内容同样包含失败原因与 `[文档写入未执行…]`，不含 `已替换第 3 段（v2）` 伪回执。

流式、落库 `assistantResponses`、最终上下文三处内容一致，伪回执均已剔除（仅首部空行数 3 vs 1 的空白差异，不影响内容）。

## 三、H / M / L 缺陷逐项验证

| 缺陷 | 验证方式与结果 | 判定 |
|---|---|---|
| H-1 断包 | 独立复现：`['已替换第 3 段','（v2）']`→`""`；`['已保存','（v2）']`→`""`；`['已替换第 3 段（v','2）']`→`""`；`['已替换第 3 段',' ','v','2']`→`""`；`['已替换第 3 段','（v2）','。','正常文本']`→`正常文本`（实现用例同样通过） | 通过 |
| H-2 | 用例 `H2 写入轮保留主轮非回执说明…`：主轮 `好的，`/`已按你的要求处理。`/`以上是初稿。` 可见，主轮/终轮自写版本回执被剥离；`已完成第 3 段修改。` 在 text 与 visible 各仅 1 次；续轮指令含 `不要重复主轮已说过的叙述`；传入 finalize 的 compacted 主轮文本已剥离回执。`H2 失败轮…`：主轮说明保留、无成功声明、`status:'failed'`、`failedOps[0].code==='storage'`。`H-2 finalize 为空或报错时仍保留主轮说明与服务端回执`：finalChunks=null 与 `h.finalizeError` 两种降级下 `answerText` 与 `assistantResponses` 均保留主轮说明 + 服务端回执。`H-2 普通问答（无标签）保持逐字流式输出且回执过滤不丢标点换行`：answer 事件数 >1 且文本为 `好的，这是普通问答。\n第二点!`。实现上主轮文本经 `pushTagStream` 直接外发（不再攒到流末），`visibleAssistantMessages` 仅剥离回执保留说明 | 通过 |
| M-1 | 用例 `M-1 finalize 裸成功声明同样被过滤，正常叙述保留` 与 `M-1 裸成功声明与版本声明在同一判定中…`：`已修改。`/`已替换第 3 段。`/`已完成修改。`/`已写入报告。` 被过滤，`请稍后查看结果。` 保留；`已修改后的内容保持不变`、`已写入报告后请查看`、`已完成修改，这是后续说明` 保留原文/仅剥离声明；独立探针裸声明识别全部为 true | 通过 |
| M-2 | 用例 `M-2 finalize 不携带 childrenInteractiveParams，resume 结果消息不丢失`：主请求保留 `childrenInteractiveParams===resumeParams`，finalize 快照为 `undefined`，finalize 最后一条消息含 `【文档写入结果】`，答复 `已处理结果。` 正常输出；实现 `callAgent` finalize 调用未透传该参数 | 通过 |
| M-3 | 用例 `M-3 rebase 冲突 latestOutline 受 50 块/4000 字上限约束并提示 doc_outline 分页`：160 块场景 `latestOutline.length<=50`、`latestOutlineNote` 含 `doc_outline`、结果 JSON <8000、结果消息 <12000；`limitDocumentOutline` 复用快照上限 | 通过 |
| M-4 | `document.test.ts` 新增用例（连真实 Mongo）：`MongoChatDocument.updateOne` 抛网络错误被包装为 `{code:'DOC_STORAGE_ERROR',type:'document'}`，业务冲突仍为 `DOC_VERSION_CONFLICT`；`documentStream.test.ts` `M-4 describeDocumentError` 覆盖各错误码可操作原因 | 通过 |
| L-A | rebase 部分失败用例断言 `failedDrafts` 长度恰为 1（同一批次共享 draftId 只发一次 failed）；实现 `emitDraftFailed` 去重 | 通过 |
| L-B | M5 用例断言续轮指令含 `skippedOps`，且结果中不存在 `status:'failed' && failedOps.length===0` 的空失败项；实现仅跳过项时不生成空 failed 项 | 通过 |
| L-C | 用例 `L-C finalize 幻觉 tool_calls/tool 消息…`：回答仅保留纯文本 `已完成说明。`，`completeMessages` 与 `assistantResponses` 均不含 `hallucinated-1` / `danger_tool`；实现收集 finalize tool_call id 并剥离对应 tool 消息与非空 assistant 的 `tool_calls` | 通过 |
| L-E | 用例 `L-E 快照选第一条 content 为 string 的 system 消息…`：多模态数组 system 原样保留，快照追加到第二条字符串 system（含 `S2`） | 通过 |
| L-F | 未发现以其命名的专项用例；静态核对 `toolCall.ts:1290-1318`：rebase 应用集合改为逐条渐进试算，仅将触发边界异常的单个条目移入 `failed`，保留其余 `applied`/`ops`，不再整批回退。逻辑符合要求，但**无独立自动化断言直接覆盖该分支** | 通过（静态核对，缺专项用例） |
| L-G | 未在代码或测试中找到 `L-G` 命名标签；按本轮要求范围内与“最后几项”对应的 `latestOutline` 限长（M-3）、失败轮 notice 对齐（F3/L1 断言 + 探针）、`describeDocumentError` 结构化归因（M-4）均通过 | 通过（无同名标签，按相邻项核实） |

## 四、回归与测试有效性

- 既有 7 项设计场景（多轮快照/结构摘要与历史重建、同轮写后读、旧 version 忽略、冲突 rebase + `documentUpdate` 仅 1 次 + 版本只 +1、28 标签续写一次提交与续写截断 partial、单标签失败隔离、无标签伪回执、表格→图片）用例全部仍在且通过；批注门控、review 不写库、`documentUpdate` 一次、`P0-3`、`M1`–`M7` 回归均通过。
- 新增测试（documentTag +7、documentStream +5、document.test +1）均含具体值/长度断言（如 `failedDrafts` 长度 1、`latestOutline.length<=50`、`answer` 事件 >1、落库 `assistantResponses` 文本断言），未发现恒真断言。
- 旧断言调整：`已替换第 3 段` 跨 chunk 用例输入补 `，`，与新边界语义一致（已在 F2 取舍中说明）；其余旧断言未见弱化或跳过。
- 新增用例中，L1 已补齐 `assistantResponses`/`completeMessages` 断言，直接覆盖此前 F3 缺口。

## 五、tsc 核查

```bash
cd packages/service && pnpm exec tsc --noEmit -p tsconfig.json   # 419（与上两轮基线一致）
cd packages/global  && pnpm exec tsc --noEmit -p tsconfig.json   # 292（与上两轮基线一致）
```

- 本次改动的 5 个业务源文件错误数 **0**；非 `test/` 目录仍仅 2 个既有基线错误（`httpAgent.ts`、`ai/config.ts` TS7017）。
- 改动测试文件中 `documentTag.toolCall.test.ts`、`documentStream.test.ts` 无新增非别名错误；`documentEdit.test.ts` 18 个 `TS2339` 与基线一致（均位于改动前既有行）。

## 六、未覆盖项

- 真实模型 E2E、线上故障注入、成功率指标：本轮复查 `localhost:3000`/`20001` 连接失败（000），`config.json` 无模型配置、`config.local.json` 无 `requestUrl/baseUrl/apiKey`，仍不可执行；无截图。
- 前端 ch-ai 文档卡片渲染/导出未覆盖（代码位于独立仓库）。
- L-F 仅有实现静态核对，无专项自动化用例；英文句点残留与无标点紧邻中文的声明边界为已知取舍。

## 七、第三轮最终验收结论：**通过**

- 命令真实结果：service 151/151、global 21/21、提示词 4/4 全部通过；tsc 改动源文件 0 新增错误。
- 上轮失败项 F1（逐字/单标点/换行丢字）、F2（正常说明误删与残片）、F3（失败标签轮 notice 流式/落库不一致）经独立探针复现均已修复；H-1/H-2/M-1~M-4/L-A/L-B/L-C/L-E 均有对应断言并通过，L-F/L-G 经静态与相邻项核实。
- 既有 7 项设计场景与批注、版本 +1、documentUpdate 单次、review 不写库均无退化。
- 遗留为未覆盖项（真实模型 E2E/故障注入、ch-ai 前端渲染）与 2 条低风险边界取舍，不阻断本次实现阶段验收。

报告路径：`.codex/issue/document-write-reliability/report.md`

---

# 第四轮独立复测（收尾修复验收）

- 复测时间：2026-12-24 13:16—13:35（本地时间）
- 分支 / 基线：`ch-v4.14.31` / `79918506f4`（改动未提交，仍为 10 个改动文件）
- 方式：独立重跑全部命令 + Node 直接加载 `documentStream.ts` 做 G-1/G-2/F1/F2/L-6 探针 + 临时 vitest 探针验证 F3/G-1 失败流/G-3 JSON 模式/L-2 顺序/L-3 残片（探针已删除）+ 静态核对。未修改业务代码，未 push。

## 一、命令与真实输出摘要

### 1. service 五个测试文件

```text
✓ test/core/workflow/dispatch/ai/tool/documentTag.toolCall.test.ts (54 tests) 22060ms
✓ test/core/chat/document.test.ts (11 tests) 18589ms
✓ test/core/workflow/dispatch/ai/tool/documentDraft.test.ts (9 tests) 7644ms
✓ test/core/workflow/dispatch/tools/documentEdit.test.ts (36 tests) 8834ms
✓ test/core/workflow/dispatch/ai/tool/documentStream.test.ts (49 tests) 6176ms
 Test Files  5 passed (5)
      Tests  159 passed (159)
   Duration  82.75s
```

### 2. global markdownBlocks

```text
✓ test/common/string/markdownBlocks.test.ts (21 tests) 57ms
 Test Files  1 passed (1)
      Tests  21 passed (21)
```

### 3. subAgent 提示词回归

```text
✓ test/core/workflow/dispatch/ai/tool/subAgent.dispatch.test.ts (29 tests | 25 skipped) 9964ms
      Tests  4 passed | 25 skipped (29)
```

三组命令全部通过（159 + 21 + 4），与实现声称的 159 项一致，无失败/跳过（25 skipped 为 `-t` 过滤）。

## 二、G-1 / G-2 / G-3 独立复现

### G-1 失败/部分失败轮成功声明变体与正常文本保留 — 通过

Node 直接调用 `stripReceiptClaims` / 逐字 `createReceiptClaimFilter` / `hasReceiptClaim`：

| 输入 | 整句 strip | 逐字流式 | hasReceiptClaim |
|---|---|---|---|
| `已成功修改第 3 段` | `""` | `""` | true |
| `已经修改` | `""` | `""` | true |
| `修改已完成` | `""` | `""` | true |
| `已完成第 3 段修改` | `""` | `""` | true |
| `已为您修改完毕` | `""` | `""` | true |
| `已成功保存` / `已经成功修改第 3 段（v3）` / `修改已完成（v2）` / `已成功修改第 3 段。` | `""` | `""` | true |

正常说明/疑问逐字与整句均**原样保留**：`已修改第 3 段吗？`、`已完成第 3 段修改的说明`、`已保存的版本是 v2`、`本段已修改的内容如下`、`是否已修改第 3 段？`、`可以修改第 3 段的设置`。

失败轮端到端探针（`editDocument` 抛大小限制错误；主轮含 3 种成功声明 + 正常说明 + 疑问 + 标签；终轮含 3 种成功声明 + `请查看失败说明。`）：
- 流式文本 = `"\n\n\n请保留原始依据。\n是否可以修改第 3 段？\n\n\n[文档写入失败：文档超过 MongoDB 大小限制，请拆分后重试]\n\n\n请查看失败说明。"`；
- 5 个成功声明短语在 `answerText`、`assistantResponses`、`completeMessages` 中均为 `false`；
- `请保留原始依据。`、`是否可以修改第 3 段？`、`请查看失败说明。` 均保留；结构化结果 `status:'failed'`。
- 部分失败轮（冲突 rebase 保留块 3、块 5 冲突）用例通过：`已成功修改第 3 段`、`已完成第 3 段修改` 不残留，`已替换第 3 段（v4）` 与 `第 5 段已被修改，未执行` 保留，`status:'partial'`。

### G-2 数量/连接表达与断包 — 通过

| 整句 | 整句 strip | 逐字流式 | 一致 |
|---|---|---|---|
| `已追加到文末 2 段（v3）` | `""` | `""` | 是 |
| `已插入 2 段（v2）` | `""` | `""` | 是 |
| `已改写选中段落 2 处（v3）` | `""` | `""` | 是 |
| `已修改第 3、4 段（v2）` | `""` | `""` | 是 |

断包用例（独立执行）与整句 strip 全部一致、无 ` 2 段/处（vN）` 残留：`['已追加到文末 2',' 段（v','3）','\n说明']`→`"\n说明"`；`['已插入 ','2',' 段','（v','2）']`→`""`；`['已改写选中段落 2',' 处（v3）']`→`""`；`['已修改第 3','、','4 段（v2）']`→`""`；`['已修改第 3、4 段（v','2）']`→`""`；`['已追加到文末 2 段','（v3）']`→`""`。

### G-3 JSON 模式不误删正常确认语 — 通过

`DOCUMENT_WRITE_MODE=json` + `docWriteMode:'json'` 临时探针：`doc_edit` 工具调用 1 次，模型最终回复 `已修改第 3 段。\n已保存。`：
- `answerText()` = `"已修改第 3 段。\n已保存。"`；`assistantResponses` 同时含 `已修改第 3 段。` 与 `已保存。` 且含 `doc_edit` 工具结果 `{"version":3,"saved":true}`。
- 实现上 `isClaimFilterEnabled = !!tagStream`（`toolCall.ts:2970`），JSON 模式无 `tagStream`，不剥离回执；标签模式回执过滤在上述 F/G 探针中仍生效。

## 三、F1/F2/F3 回归

| 项 | 独立探针结果 | 判定 |
|---|---|---|
| F1 逐字原句 `好的，已为您修改完毕。接下来说明第二点` | 输出 `"好的，接下来说明第二点"`：正常前缀 `好的，`（含逗号）与 `接下来说明第二点` 保留，句尾 `已为您修改完毕。` 作为回执按实现取舍整体剥离（含其后句号），无重复、无残片 | 通过 |
| F1 英文标点 chunk `['Hello',',',' world','!']` | `Hello, world!` | 通过 |
| F1 独立换行 chunk `['第一段。','\n','第二段。']` | `第一段。\n第二段。` | 通过 |
| F2 `已保存的版本是 v2` / `已追加到文末的内容` | 原样保留 | 通过 |
| F2 `已替换第3段v12`（整句与逐字） | `""`，无 v12 残留 | 通过 |
| F3 仅失败标签轮 | `answerText()` 含失败原因与 `[文档写入未执行…]`；`assistantResponses` 同样包含两段文案；`completeMessages` 含 `文档写入未执行`；伪回执 `已替换第 3 段（v2）` 三处均剔除（仅首部空行 3 vs 1 的空白差异） | 通过 |

## 四、L 项逐项验证

| 项 | 验证结果 | 判定 |
|---|---|---|
| L-1 跳过项不产生矛盾结果项 | M5 用例断言结果中无 `status:'applied' && appliedOps.length===0 && versionBefore===versionAfter` 项，也断言无 `status:'failed' && failedOps.length===0` 空失败项；静态核对 `toolCall.ts:1668-1683`：`tagSkips` 仅合并进既有同 doc 结果，无既有结果时不凭空生成项 | 通过 |
| L-2 写入轮顺序 | 探针（create 带前后说明）：流式文本含 `好的，开始撰写。`→`已新建报告《新报告》（v1）`→`以上是初稿。`，索引 0 < 11 < 26；`assistantResponses` 顺序一致且无重复/丢失（流式在回执前多 2 个换行、落库为单换行，属空白差异）。实现 `toolCall.ts:1057` 将首个标签后正文暂存并待回执发出后按序 flush | 通过 |
| L-3 续写残片不进 finalize/completeMessages | 探针（截断 `<doc op="replace" block="1">部分` + 续写 `正文</doc>\n<doc ...>第二段</doc>\n说明文字`）：finalize 请求消息不含 `</doc>`、`部分正文`、`正文</doc>`，含 `说明文字` 与 `【文档写入结果】`；`completeMessages` 不含 `</doc>`/`部分正文` | 通过 |
| L-4 错误码归类 | `document.test.ts`（真实 Mongo）用例通过：`MongoChatDocument.updateOne` 网络异常 → `DOC_STORAGE_ERROR`，版本冲突保持 `DOC_VERSION_CONFLICT`；Mongoose `ValidationError` → `DOC_INVALID_ARGS`；非法 delete(block 999) 经 `runApplyOps` 包装 → `DOC_INVALID_ARGS`。静态核对 controller `asDocumentError`/`runApplyOps` | 通过 |
| L-6 `本段已修改。` | 整句 `stripReceiptClaims` = `""`（`第 3 段已修改。`/`该段已修改。`/`这一段已修改（v2）。` 同样整句删除）。**已知逐字取舍**：逐字流式仅剥离动作部分，主语前缀残留（`本段`/`第 3 段`/`该段`/`这一段`），如 `本段已修改。\n请保留依据。` 逐字为 `本段\n请保留依据。`；实现用例仅断言整句 strip，未断言主语类逐字形态。已按要求记录，不阻断验收 | 通过（附已记录取舍） |

## 五、新增测试有效性与回归

- 本轮新增测试（documentTag +4：G-1 失败轮/部分失败轮、G-3 JSON、L-3；documentStream +3：G-1 变体、G-2×2；document.test +1：L-4）均对文本、事件或错误码做具体断言（如 5 个声明短语在三处均 `not.toContain`、断包结果与整句 strip 相等、`DOC_*` code 匹配），未发现恒真断言。
- 既有断言调整：`新建` 用例恢复断言主轮前后说明（`好的，开始撰写。`/`以上是初稿。`）可见并新增 L-2 顺序断言；无删减或 `.skip`。前三轮既有移除行仅为 mock 重构与设计内版本权威调整。
- 回归：既有 7 项设计场景、批注门控、review 不写库、版本只 +1、`documentUpdate` 一次、普通问答逐字流式（`H-2 普通问答…` answer 事件 >1）均在 159 项中通过，无退化。

## 六、tsc 核查

```bash
cd packages/service && pnpm exec tsc --noEmit -p tsconfig.json   # 419（与前三轮基线一致）
cd packages/global  && pnpm exec tsc --noEmit -p tsconfig.json   # 292（与前三轮基线一致）
```

- 5 个改动业务源文件错误数 **0**；非 `test/` 目录仍仅 2 个既有基线错误（`httpAgent.ts`、`ai/config.ts` TS7017）。
- 改动测试文件：`documentTag.toolCall.test.ts`、`documentStream.test.ts` 无新增非别名错误；`documentEdit.test.ts` 18 个 `TS2339` 与基线一致（均位于改动前既有行）。

## 七、未覆盖项与已知取舍

- 真实模型 E2E、线上故障注入、成功率指标未执行：`localhost:3000`/`20001` 连接失败（000），`config.json` 无模型配置、`config.local.json` 无 `requestUrl/baseUrl/apiKey`；无截图。
- 前端 ch-ai 文档卡片渲染/导出未覆盖（独立仓库）。
- 已知取舍：①主语前缀类声明（`本段已修改。` 等）整句剥离、逐字流式残留主语前缀（L-6）；②无标点紧邻中文的声明不剥离、英文句点可能残留（前三轮已记录）。

## 八、第四轮最终验收结论：**通过**

- 命令真实结果：service 159/159、global 21/21、提示词 4/4 全部通过；tsc 改动源文件 0 新增错误。
- G-1（成功声明变体识别且疑问/定语/正常说明不误删）、G-2（数量/连接表达及断包一致）、G-3（JSON 模式保留正常确认语）经独立探针均通过；F1/F2/F3 回归无退化；L-1/L-2/L-3/L-4 通过，L-6 整句删除通过且逐字取舍已记录。
- 既有 7 项设计场景、批注、review 不写库、版本只 +1、`documentUpdate` 一次、普通问答逐字流式无退化；新增测试无恒真断言、未见弱化旧断言。
- 遗留为未覆盖项（真实模型 E2E/故障注入、ch-ai 前端渲染）与已记录的 2 类低风险取舍，不阻断本次收尾验收。

报告路径：`.codex/issue/document-write-reliability/report.md`

---

# 第五轮独立复测（精修验收）

- 复测时间：2026-12-24 13:33—13:52（本地时间）
- 分支 / 基线：`ch-v4.14.31` / `79918506f4`（改动未提交，仍为 10 个改动文件）
- 方式：独立重跑全部命令 + Node 直接加载 `documentStream.ts` 做 N-1/N-2/N-3/F/G/F1/F2 探针 + 临时 vitest 探针验证 F3/G-1 失败流/H-2 普通问答/L-10 错误码（探针已删除）+ 静态核对。未修改业务代码，未 push。

## 一、命令与真实输出摘要

### 1. service 五个测试文件

```text
✓ test/core/workflow/dispatch/ai/tool/documentTag.toolCall.test.ts (55 tests) 23147ms
✓ test/core/chat/document.test.ts (11 tests) 15631ms
✓ test/core/workflow/dispatch/ai/tool/documentDraft.test.ts (9 tests) 7448ms
✓ test/core/workflow/dispatch/tools/documentEdit.test.ts (36 tests) 3954ms
✓ test/core/workflow/dispatch/ai/tool/documentStream.test.ts (52 tests) 2666ms
 Test Files  5 passed (5)
      Tests  163 passed (163)
   Duration  70.44s
```

### 2. global markdownBlocks

```text
✓ test/common/string/markdownBlocks.test.ts (21 tests) 50ms
 Test Files  1 passed (1)
      Tests  21 passed (21)
```

### 3. subAgent 提示词回归

```text
✓ test/core/workflow/dispatch/ai/tool/subAgent.dispatch.test.ts (29 tests | 25 skipped) 6004ms
      Tests  4 passed | 25 skipped (29)
```

三组命令全部通过（163 + 21 + 4），与实现声称的 163 项一致，无失败/跳过（25 skipped 为 `-t` 过滤）。

## 二、N-1 / N-2 / N-3 独立复现

### N-1 疑问守卫流式保留上下文 — 通过

Node 直接调用 `stripReceiptClaims`、逐字 `createReceiptClaimFilter`、`hasReceiptClaim`，并额外用 token 切片（`['是否','已经','修改第 3 段','。']` 等）复测：

| 输入 | 整句 | 逐字 | token 切片 | hasReceiptClaim |
|---|---|---|---|---|
| `是否已经修改第 3 段。` | 原样 | 原样 | 原样 | false |
| `是否已修改第 3 段。` | 原样 | 原样 | `是不是已修改第 3 段。` 原样 | false |
| `是否已保存` | 原样 | 原样 | — | false |
| `是不是已完成修改` | 原样 | 原样 | — | false |
| `有没有修改第 3 段。` | 原样 | 原样 | 原样 | false |
| `能否完成修改。` | 原样 | 原样 | 原样 | false |
| 以上 6 句带 `？` 变体 | 全部原样 | 全部原样 | — | false |

反例（真实声明仍被剥离）：`已修改第 3 段。`、`已经修改第 3 段。`、`已保存。` 整句与逐字均为 `""`。实现通过保留已输出文本尾部 16 字符作为 lookbehind 上下文（`documentStream.ts:206-218`）修复流式丢失 `是否/有没有/是不是/能否` 上下文的问题。

### N-2 文法派生前缀与标题/标注保留 — 通过

| 输入 | 整句 strip | 逐字 | 3 字 token | hasReceiptClaim |
|---|---|---|---|---|
| `已写入报告` | `""` | `""` | `""` | true |
| `已成功创建报告《测试》` | `""` | `""` | `""` | true |
| `已创建报告《年度总结》` | `""` | `""` | `""` | true |
| `已删除第 3 段【草稿】` | `""` | `""` | `""` | true |
| `已替换第 3 段【草稿】（v2）` | `""` | `""` | `""` | true |
| `已创建报告《2024 年度总结》\n请查收。` | `"\n请查收。"` | `"\n请查收。"` | `"\n请查收。"` | true |

标题《…》与标注【…】无残留，整句/逐字/token 结果完全一致。实现前缀字符集由回执文法词表派生且续写字符改为“任意非句末标点字符”（`documentStream.ts:109-119`）。

### N-3 变体识别与正常说明保留 — 通过

| 声明变体 | 整句 strip | 逐字流式 | hasReceiptClaim |
|---|---|---|---|
| `已成功修改第 3 段并保存` | `""` | `""` | true |
| `已修改第 3 段为新内容` | `""` | `""` | true |
| `已将第 3 段修改为（v2）新内容` | `""` | `""` | true |
| `已完成对第 3 段的修改` | `""` | `""` | true |
| `已处理完成` / `已替您处理` | `""` | `""` | true |
| `已成功修改第 3 段并保存。` | `""` | `""` | true |

正常说明逐字与整句均原样保留：`已处理的内容保持不变`、`已完成对第 3 段的修改的说明`、`已按你的要求处理。`、`已按你的要求处理。\n请查看。`（`hasReceiptClaim` 均为 false）。

失败轮端到端探针（`editDocument` 抛大小限制错误；主轮含 `已成功修改第 3 段并保存。`、`已创建报告《年度总结》。`、`是否已经修改第 3 段。`、`已处理完成。`、`请保留依据。` + 标签；终轮含 `已将第 3 段修改为（v2）新内容。`、`已替您处理。`、`第 3 段未修改。`）：
- 5 个声明短语在 `answerText`、`assistantResponses`、`completeMessages` 中均为 `false`；
- `是否已经修改第 3 段。`、`请保留依据。`、`第 3 段未修改。` 保留；流式输出含失败原因与未写入提示。

## 三、L-7 ~ L-10 验证

| 项 | 验证结果 | 判定 |
|---|---|---|
| L-7 / L-8 | 代码与测试中未见 `L-7`/`L-8` 命名标签；本轮可见的对应改动为 `index.ts` 提示词两处收紧：修订建议模式规则 3 增加“标签外只写简短过程说明、勿写结果性声明”，标签写入模式规则 3 增加“结果性声明（如已修改/已保存/已完成）仅由服务端回执表达，标签外只写简短过程说明，勿写结果性声明”、规则 5 增加“是否保存以服务端返回的写入结果为准”。提示词回归 4/4 通过（review 关/开及批注模式文案保留正常） | 通过（按代码改动对应核实，无同名标签） |
| L-9 续写 `</doc>` 前片段含句末标点时保留说明 | 专项用例 `L-9 续写轮 </doc> 前片段含句末标点时保留说明、仅去标签` 通过（属于 163 项）；静态核对 `toolCall.ts:380-395`：`closeMatch[1]` 不含 `。；;！!？?\n` 才视为截断标签体残片剥离，否则只去标签保留说明 | 通过 |
| L-10 BSON 校验/存储错误归类 | 独立临时探针（真实 Mongo + spy `updateOne`）：`BSONError: Invalid BSON: bad field` → `{code:'DOC_INVALID_ARGS', msg:'文档内容校验失败：Invalid BSON: bad field'}`；`BSONError: connection closed` → `{code:'DOC_STORAGE_ERROR'}`。实现 `controller.ts:44-64`；无同名专项用例 | 通过 |

## 四、回归验证（F1/F2/F3、G-1/G-2/G-3、H-2、L 项）

| 项 | 独立结果 | 判定 |
|---|---|---|
| F1 逐字原句 `好的，已为您修改完毕。接下来说明第二点` | 输出 `"好的，接下来说明第二点"`：逗号与正常前缀/后文保留，回执按取舍剥离，无重复残片 | 通过 |
| F1 `['Hello',',',' world','!']` / 独立 `'\n'` chunk | `Hello, world!` / `第一段。\n第二段。` | 通过 |
| F2 `已保存的版本是 v2`、`已追加到文末的内容` | 原样保留 | 通过 |
| F2 `已替换第3段v12`（整句/逐字） | `""` | 通过 |
| F3 仅失败标签轮（临时探针） | `answerText`、`assistantResponses` 均含失败原因与 `[文档写入未执行…]`；`completeMessages` 含 `文档写入未执行`；伪回执剔除 | 通过 |
| G-1 声明变体（`已成功修改第 3 段`/`已经修改`/`修改已完成`/`已完成第 3 段修改`/`已为您修改完毕`） | 整句与逐字均为 `""` | 通过 |
| G-2 数量/连接（`已追加到文末 2 段（v3）`/`已插入 2 段（v2）`/`已改写选中段落 2 处（v3）`/`已修改第 3、4 段（v2）`） | 整句与逐字均为 `""` | 通过 |
| G-3 JSON 模式 | `G-3 JSON 模式 doc_edit 成功回复…` 用例通过（属于 163 项），标签模式过滤不受影响 | 通过 |
| H-2 普通问答逐字流式 | 临时探针：chunks 逐片进入，`answerText()="好的，这是普通问答。\n第二点!"`，`answer` 事件数 5（>1），`assistantResponses` 含 `好的，这是普通问答。`；主轮说明可见与落库一致性用例通过 | 通过 |
| L-1 ~ L-6、L-9 | 既有对应用例全部在 163 项中通过；L-6 逐字取舍本轮进一步改善：`本段已修改。` 与 `第 3 段已修改。` 整句与逐字流式均为 `""` | 通过 |
| 既有 7 项设计场景、批注、review 不写库、版本只 +1、`documentUpdate` 一次 | 对应用例全部在 163 项中通过，无退化 | 通过 |

## 五、新增测试有效性

- 本轮新增 4 个用例（documentStream +3：N-1、N-2、N-3；documentTag +1：L-9），均为具体断言：疑问句整句/逐字/token 与 `hasReceiptClaim===false`、标题/标注断言 `""`、变体整句/逐字断言与正常说明逐字保留、L-9 finalize 消息含 `继续说明。` 且不含 `</doc>`；未发现恒真断言。
- 既有测试无新增删减或弱化（`git diff` 移除行仍仅来自首轮 mock 重构与设计内版本权威调整）；`L-6` 用例未新增逐字断言但独立探针确认已修复；`L-10` 无专项测试，由独立探针验证。
- `index.ts` 提示词变更同样受现有 4 项提示词回归用例覆盖。

## 六、tsc 核查

```bash
cd packages/service && pnpm exec tsc --noEmit -p tsconfig.json   # 419（与基线一致）
cd packages/global  && pnpm exec tsc --noEmit -p tsconfig.json   # 292（与基线一致）
```

- 5 个改动业务源文件错误数 **0**；非 `test/` 目录仍仅 2 个既有基线错误（`httpAgent.ts`、`ai/config.ts` TS7017）。
- 改动测试文件：`documentTag.toolCall.test.ts`（含本轮 +1）、`documentStream.test.ts`（含本轮 +3）无新增非别名错误；`documentEdit.test.ts` 18 个 `TS2339` 与基线一致。

## 七、未覆盖项与已知取舍

- 真实模型 E2E、线上故障注入、成功率指标未执行：`localhost:3000`/`20001` 连接失败（000），`config.json` 无模型配置、`config.local.json` 无 `requestUrl/baseUrl/apiKey`；无截图。
- 前端 ch-ai 文档卡片渲染/导出未覆盖（独立仓库）。
- 无 `L-7`/`L-8`/`L-10` 命名专项用例（L-7/L-8 按 `index.ts` 提示词改动与提示词回归核实，L-10 由独立临时探针核实）。
- 前三轮已记录的低风险取舍仍存在（无标点紧邻中文声明不剥离、英文句点残留）；L-6 逐字主语残留问题已随本轮修复消除。

## 八、第五轮最终验收结论：**通过**

- 命令真实结果：service 163/163、global 21/21、提示词 4/4 全部通过；tsc 改动源文件 0 新增错误。
- N-1（无问号/带问号疑问句整句与逐字流式保留，不删成“是否”）、N-2（`已写入报告`/标题《…》/标注【…】整句、逐字、token 一致过滤无残留）、N-3（并保存/改为/已完成对/处理/替您 等变体过滤且正常说明保留）经独立探针均通过。
- F1/F2/F3、G-1/G-2/G-3、H-2 普通问答逐字流式、L-1~L-6、L-9、L-10 回归无退化；既有 7 项设计场景、批注、review 不写库、版本只 +1、`documentUpdate` 一次通过；新增测试无恒真、未见弱化旧断言。
- 遗留仅为环境限制导致的未覆盖项（真实模型 E2E/故障注入、ch-ai 前端渲染），不阻断本次精修验收。

报告路径：`.codex/issue/document-write-reliability/report.md`

---

# 第六轮独立复测（P-1~P-5 修复验收）

- 复测时间：2026-12-24 13:49—14:15（本地时间）
- 分支 / 基线：`ch-v4.14.31` / `79918506f4`（改动未提交，仍为 10 个改动文件）
- 方式：独立重跑全部命令 + Node 直接加载 `documentStream.ts` 做 P-2/P-3/P-4 及 F/G/N 回归探针 + 临时 vitest 探针验证 P-1 续写、F3、H-2（探针已删除）+ 静态核对。未修改业务代码，未 push。

## 一、命令与真实输出摘要

### 1. service 五个测试文件

```text
✓ test/core/workflow/dispatch/ai/tool/documentTag.toolCall.test.ts (57 tests) 19131ms
✓ test/core/chat/document.test.ts (12 tests) 15887ms
✓ test/core/workflow/dispatch/ai/tool/documentStream.test.ts (56 tests) 6291ms
✓ test/core/workflow/dispatch/ai/tool/documentDraft.test.ts (9 tests) 7386ms
✓ test/core/workflow/dispatch/tools/documentEdit.test.ts (36 tests) 6354ms
 Test Files  5 passed (5)
      Tests  170 passed (170)
   Duration  72.29s
```

### 2. global markdownBlocks

```text
✓ test/common/string/markdownBlocks.test.ts (21 tests) 83ms
 Test Files  1 passed (1)
      Tests  21 passed (21)
```

### 3. subAgent 提示词回归

```text
✓ test/core/workflow/dispatch/ai/tool/subAgent.dispatch.test.ts (29 tests | 25 skipped) 9628ms
      Tests  4 passed | 25 skipped (29)
```

三组命令全部通过（170 + 21 + 4），与实现声称的 170 项一致，无失败/跳过（25 skipped 为 `-t` 过滤）。

## 二、P-1 ~ P-5 独立复现结果

### P-1 续写标签体泄漏 — 通过

临时探针（每轮 `flush` 后打印 `answerText`、`assistantResponses`、`completeMessages`、finalize 请求消息与最终 ops）：

| 场景 | 结果 |
|---|---|
| 首轮 `<doc op="replace" block="1">` 截断 + 续写 `第一句。第二句。\n第三句。</doc>\n说明文字` | ops markdown = `第一句。第二句。\n第三句。`；流式/`assistantResponses`/`completeMessages`/finalize 消息均**不含** `第一句/第二句/第三句/</doc>`，均保留 `说明文字` 与 `完成说明。` |
| 首轮已含 `<doc ...>第一句。` 截断 + 续写 `第二句。\n第三句。</doc>\n说明文字` | 同上，无标签体泄漏，ops 合并完整 |
| 多标签续写（块 1 截断后 `正文一</doc>` + 块 2、3） | ops 三块均完整；三块正文与 `</doc>` 均不出现在流式/落库/finalize；仅保留 `说明文字` |
| 标签已闭合后的纯说明续写 `补充说明文字。\n第二行说明。` | finalize、`assistantResponses`、流式均完整保留 |

低风险观察：上述续写场景中 `assistantResponses` 首部会带 `[文档写入中断：输出未完成，正文未保存]`（首轮截断 assistant 消息的既有降级提示），流式文本中无该提示；不含标签体，不影响验收。

### P-2 流式即时输出 — **部分失败（见失败项 F-P2）**

逐字符 push 记录每一步返回值：

| 文本 | push 返回值 | 判定 |
|---|---|---|
| `这是最终结论` | `["这","是","最","终","结","论",""]`，每次 push 即返回对应字 | 通过 |
| `请查收以下内容：第 3 段的说明` | 逐字即时返回，无滞留 | 通过 |
| `已为您整理说明` | `["","","","已为您整","理","说","明",""]`：前 3 字因潜在回执前缀 `已为您` 缓冲，第 4 字起即时；内容完整 | 部分（3 字前缀延迟，有界） |
| `已按你的要求处理` | `["","已按","你","的","要","求","","","处理"]`：首字与末尾 `处理` 最多延迟 2 字；内容完整 | 部分（2 字延迟，有界） |
| **`已保存的版本是 v2。接下来是说明。`** | 前 11 次 push 全为 `""`，直到 `。` 才一次吐出整句 `已保存的版本是 v2。`，后续 `接下来是说明。` 逐字 | **失败：句末滞留/句级批输出** |
| **`已处理的内容保持不变。`** | 前 10 次 push 为 `""`，到 `。` 才整句输出 | **失败** |
| **`已追加到文末的内容。`** | 前 9 次 push 为 `""`，到 `。` 才整句输出 | **失败** |
| **`已保存（v2）的配置说明。`** | 前 12 次 push 为 `""`，到 `。` 才整句输出 | **失败** |
| **`已修改第 3 段吗？请确认。`** | 前 9 次 push 为 `""`，到 `？` 才整句输出 | **失败** |

真实回执逐字/token 仍完整过滤：`已修改第 3 段。`、`已保存。`、`已成功修改第 3 段（v3）`、`已创建报告《年度总结》`、`已处理完成`、`已替您处理` 整句与逐字均为 `""`。

**失败项 F-P2（中）**：普通说明文本若以回执动词前缀开头并后接 `的`/`（vN）的` 等，`isPotentialClaimPrefix` 仅凭 `CLAIM_TAIL_START_RE` 首字符判断即返回 true，导致整个句子被持续持有到句末标点或 flush，流式退化为句级批输出；`已保存的版本是 v2。` 是前几轮明确要求保留的正常说明，却在该场景下整句滞留。现有 P-2 用例只断言 `这是最终结论`、`请查收以下内容：第 3 段的说明` 两条无回执前缀的即时性，未覆盖回执前缀式正常说明的流式粒度，因此 170 项全绿未能暴露该问题。

### P-3 非紧邻/词表外疑问句 — 通过

| 输入 | 整句 | 逐字 | 2 字 token | hasReceiptClaim |
|---|---|---|---|---|
| `是否在昨天这次操作里已经修改第 3 段。` | 原样 | 原样 | 原样 | false |
| `有无已经修改第 3 段。` | 原样 | 原样 | 原样 | false |
| `能不能已经修改第 3 段。` | 原样 | 原样 | 原样 | false |
| `可否已保存` | 原样 | 原样 | 原样 | false |
| `请确认是否在昨天这次操作里已经修改第 3 段。` | 原样 | 原样 | 原样 | false |
| 既有 N-1 六组（带/不带 `？`） | 全部原样 | 全部原样 | 全部原样 | false |
| `是否在昨天这次操作里已经修改第 3 段。已保存。` | `是否在昨天这次操作里已经修改第 3 段。` | 同左 | 同左 | — |
| `是否在昨天这次操作里已经修改第 3 段。已修改第 3 段（v2）。` | 仅保留第一句 | 同左 | 同左 | — |

内容正确；注：带 `？` 的疑问句在流式下同样存在句末一次性输出（属 F-P2 同类缓冲问题，归类 P-2）。

### P-4 长标题/长标注 — 通过

- `已创建报告《甲×90》`、`已删除第 3 段【乙×90】`、`已替换第 3 段【乙×90】（v2）`、`已创建报告《季度。总结；报告》`：整句/逐字/2 字 token 均为 `""`，无半截标题/标注残留；`已创建报告《甲×90》\n请查收。` 三种方式均为 `"\n请查收。"`。

### P-5 测试修正 — 通过

- `documentStream.test.ts` N-2 mixed 用例已改为真实换行 `'已创建报告《2024 年度总结》\n请查收。'` 并断言结果为 `'\n请查收。'`（整句与逐字），不再恒真。
- `document.test.ts` 新增 `P-5 BSONError 错误码分流`：序列化 `BSONError` → `DOC_INVALID_ARGS`，`connection closed` → `DOC_STORAGE_ERROR`（真实 Mongo + spy `updateOne`），断言具体 code/type。独立探针（上一轮）与现用例一致。

## 三、回归验证

| 项 | 结果 | 判定 |
|---|---|---|
| F1 逐字 `好的，已为您修改完毕。接下来说明第二点` | 输出 `"好的，接下来说明第二点"`（逗号与正常前后文保留，回执按取舍剥离） | 通过 |
| F1 `['Hello',',',' world','!']` / 独立 `'\n'` chunk | `Hello, world!` / `第一段。\n第二段。` | 通过 |
| F2 `已保存的版本是 v2`、`已追加到文末的内容` | 内容保留（注意：流式即时性见 F-P2） | 通过 |
| F2 `已替换第3段v12` | `""` | 通过 |
| F3 仅失败标签轮（临时探针） | 流式、`assistantResponses` 均含失败原因与 `[文档写入未执行…]`；`completeMessages` 含 `文档写入未执行`；伪回执剔除 | 通过 |
| G-1/G-2 声明与数量变体 | 9 类声明整句/逐字均为 `""`；4 类正常说明整句/逐字原样保留 | 通过 |
| G-3 JSON 模式 | 用例通过（属 170 项） | 通过 |
| H-2 普通问答逐字流式（临时探针） | `answerText="好的，这是普通问答。\n第二点!"`，`answer` 事件 10 个（逐片），`assistantResponses` 一致 | 通过 |
| L-1~L-6 | 既有用例全部通过；L-6 逐字残留回退为 `本段`（整句 `""`），与第四轮已记录取舍一致 | 通过 |
| N-1/N-2/N-3 | 既有用例通过；独立探针复测内容全部保留/正确过滤（即时性见 F-P2） | 通过 |
| 7 项设计场景、批注、review 不写库、版本只 +1、`documentUpdate` 一次 | 对应用例全部在 170 项中通过 | 通过 |

## 四、测试有效性

- 本轮新增 7 项（documentStream +4：P-2×2、P-3、P-4；documentTag +3：P-1 三项；document.test +1：P-5，净增 7 因 L-9 用例并入 P-1 结构修复）均有具体断言；P-5 mixed 恒真问题已修正；未发现新增恒真断言。
- 未见旧断言弱化或 `.skip`；`git diff` 移除行仍仅来自首轮 mock 重构与设计内版本权威调整。
- 测试缺口：P-2 用例未覆盖“回执前缀式正常说明”（如 `已保存的版本是 v2。`）的逐字即时输出；P-3 未覆盖 `？` 疑问句的即时性。正是该缺口使 F-P2 未被 170 项测试发现。

## 五、tsc 核查

```bash
cd packages/service && pnpm exec tsc --noEmit -p tsconfig.json   # 419（与基线一致）
cd packages/global  && pnpm exec tsc --noEmit -p tsconfig.json   # 292（与基线一致）
```

- 5 个改动业务源文件错误数 **0**；非 `test/` 目录仍仅 2 个既有基线错误（`httpAgent.ts`、`ai/config.ts` TS7017）。
- `documentTag.toolCall.test.ts`、`documentStream.test.ts` 无新增非别名错误；`documentEdit.test.ts` 18 个 `TS2339` 与基线一致。

## 六、未覆盖项

- 真实模型 E2E、线上故障注入、成功率指标未执行：`localhost:3000`/`20001` 连接失败（000），`config.json` 无模型配置、`config.local.json` 无 `requestUrl/baseUrl/apiKey`；无截图。
- 前端 ch-ai 文档卡片渲染/导出未覆盖（独立仓库）。
- 已记录低风险取舍仍存在：无标点紧邻中文声明不剥离、英文句点残留、L-6 主语逐字残留；续写场景 `assistantResponses` 首部带 `[文档写入中断…]` 提示。

## 七、第六轮最终验收结论：**不通过**

- 通过部分：命令真实结果 service 170/170、global 21/21、提示词 4/4 全部通过；tsc 改动源文件 0 新增错误。P-1（续写标签体按结构剥离，单标签/已含前句/多标签/纯说明续写均无泄漏）、P-3（非紧邻与词表外疑问句整句/逐字/token 保留，混合句仅剥第二句）、P-4（长标题/标注/含标点标题整句/逐字/token 一致无残留）、P-5（mixed 真实换行断言、BSONError 分流单测）均通过；F1/F2/F3、G、N、L、H-2 与既有 7 项场景无退化。
- 不通过原因（失败项 F-P2）：普通说明文本以回执动词前缀开头并后接 `的`/`（vN）的` 时（如 `已保存的版本是 v2。`、`已处理的内容保持不变。`、`已追加到文末的内容。`、`已保存（v2）的配置说明。`），逐字流式前 9—12 次 push 均无输出，直到句末标点才整句吐出；`已修改第 3 段吗？请确认。` 同样滞留到 `？`。这与 P-2“普通文本逐字符即时输出、无句末滞留、不退化为句级批输出”的要求不符；任务列出的 `已为您整理说明`、`已按你的要求处理` 也存在 2—3 字有界前缀延迟（push 未立即返回对应文本）。
- 修复建议：`isPotentialClaimPrefix` 在 `已保存的`、`已处理的`、`已追加到文末的`、`已完成…的…说明` 等不可继续构成合法回执的形态上应判定为非候选（可对当前后缀做回执前缀语法完整匹配，或对 `的/为/成/对/并/且/然` 等续写分支继续校验后续字符是否仍能落入 `CLAIM_BODY`/`CLAIM_VERSION` 结构，遇不匹配立即释放原文）；同时补充“回执前缀式正常说明/带问号疑问句逐字即时输出”用例。

报告路径：`.codex/issue/document-write-reliability/report.md`

---

# 第七轮独立复测（F-P2 / Q-1~Q-5 修复验收）

- 复测时间：2026-12-24 14:06—14:30（本地时间）
- 分支 / 基线：`ch-v4.14.31` / `79918506f4`（改动未提交，仍为 10 个改动文件）
- 方式：独立重跑全部命令 + Node 直接加载 `documentStream.ts` 做 F-P2/Q-2/Q-3/Q-4 与 F/G/N 回归探针 + 临时 vitest 探针验证 Q-1/Q-5（探针已删除）+ 静态核对。未修改业务代码，未 push。

## 一、命令与真实输出摘要

### 1. service 五个测试文件

```text
✓ test/core/workflow/dispatch/ai/tool/documentTag.toolCall.test.ts (62 tests) 25348ms
✓ test/core/workflow/dispatch/ai/tool/documentStream.test.ts (60 tests) 9600ms
✓ test/core/chat/document.test.ts (12 tests) 25593ms
✓ test/core/workflow/dispatch/tools/documentEdit.test.ts (36 tests) 12793ms
✓ test/core/workflow/dispatch/ai/tool/documentDraft.test.ts (9 tests) 18061ms
 Test Files  5 passed (5)
      Tests  179 passed (179)
   Duration  108.33s
```

### 2. global markdownBlocks

```text
✓ test/common/string/markdownBlocks.test.ts (21 tests) 57ms
 Test Files  1 passed (1)
      Tests  21 passed (21)
```

### 3. subAgent 提示词回归

```text
✓ test/core/workflow/dispatch/ai/tool/subAgent.dispatch.test.ts (29 tests | 25 skipped) 9786ms
      Tests  4 passed | 25 skipped (29)
```

三组命令全部通过（179 + 21 + 4），与实现声称的 179 项一致，无失败/跳过（25 skipped 为 `-t` 过滤）。

## 二、F-P2 / Q-2 流式即时输出 — 通过

逐字符 push 记录每个返回值（`firstEmit` 为首个非空 push 下标，下标从 0 起）：

| 文本 | firstEmit/长度 | 非空次数 | flush | 输出完整（===原文） |
|---|---|---|---|---|
| `已保存的版本是 v2。接下来是说明。` | 3/18（第 4 字起释放 `已保存的` 后逐字） | 15 | `""` | 是 |
| `已处理的内容保持不变。` | 3/11 | 7 | `""` | 是 |
| `已追加到文末的内容。` | 6/10 | 4 | `""` | 是 |
| `已保存（v2）的配置说明。` | 7/13 | 6 | `""` | 是 |
| `已修改第 3 段吗？请确认。` | 8/14（`已修改第 3 段吗` 在 `？` 前释放） | 6 | `""` | 是 |
| `已为您整理说明` | 3/7 | 4 | `""` | 是 |
| `已按你的要求处理` | 1/8 | 5 | `处理` | 是 |
| `这是最终结论` | 0/6 | 6 | `""` | 是 |
| `请查收以下内容：第 3 段的说明` | 0/16 | 16 | `""` | 是 |

对比第六轮：`已保存的版本是 v2。` 由“前 10 次 push 全空、到 `。` 整句吐出”变为第 4 字起逐字释放，其余同类句均不再滞留到句末，F-P2 已修复。

真实回执（整句 / 逐字 / 3 字 token 三者一致）均完整过滤为 `""`：`已保存（v2）`、`已修改第 3 段（v2）`、`已成功修改第 3 段并保存`、`已追加到文末 2 段（v3）`、`已将第 3 段修改为（v2）新内容`、`已写入报告`、`已成功创建报告《测试》`、`已创建报告《甲×700》`（707 字）、`已创建报告《乙×1800》`（1807 字）。

## 三、Q-1 / Q-5 续写清洗 — 通过

独立临时探针（每轮结束打印 ops、流式文本、`assistantResponses`、`completeMessages`、finalize 请求消息）：

| 场景 | 结果 |
|---|---|
| 两次截断：首轮开标签 → 次轮 `正文一</doc>\n<doc op="replace" block="2">部分正文2`（length）→ 三轮 `续文二</doc>\n说明文字` | ops = 块 1 `正文一`、块 2 `部分正文2续文二`；`正文一 / 部分正文2 / 续文二 / </doc>` 在流式、`assistantResponses`、`completeMessages`、finalize 消息中均不存在；`说明文字` 在流式/落库/finalize 均保留 |
| 多标签混合（首轮截断在新标签体，续写含自闭合 delete、闭合 replace、未闭合 insert 自闭合） | 自闭合 delete 计入 ops（`{delete, blockId:3}`）；`甲`/`乙` 标签体无泄漏；自闭合 insert 因无正文按既有规则返回 `插入内容为空`（invalid）并在失败结果/文本体现；`说明文字` 保留，无 `</doc>` 泄漏 |
| 外部未闭合 `<doc>` 后续文本：首轮闭合标签后，续写 `前说明\n<doc op="replace" block="2">未闭合正文\n后说明` | `未闭合正文`、`后说明`、`</doc>` 均不泄漏；`前说明` 保留 |
| 完整闭合标签后续写（从标签外开始）`<doc ... block="2">正文二</doc>\n说明文字` | `正文二` 不泄漏，`说明文字` 在流式/`assistantResponses`/`completeMessages`/finalize 保留 |
| Q-5 续写轮含工具调用 + 后续纯说明（`continuationFollowupExplanation='后续说明文字'`） | ops 完整；finalize、`assistantResponses`、流式均含 `后续说明文字` 且不含 `</doc>` |

说明：探针中曾出现 `<doc` 字样命中，经核对为 finalize 结果消息指令文案中的“不得输出 `<doc>` 标签”，非标签残留；标签体与 `</doc>` 均未泄漏。

## 四、Q-3 / Q-4 — 通过

### Q-3 分句疑问状态

| 输入 | 整句 / 逐字 / 3 字 token |
|---|---|
| `请确认是否满足条件，已修改第 3 段。` | 三者均为 `请确认是否满足条件，`（保留疑问分句、剥离后续回执） |
| `请确认是否满足条件，已修改第 3 段。已保存。` | 三者均为 `请确认是否满足条件，` |
| `是否在昨天这次操作里已经修改第 3 段。` | 三者均原样保留 |
| `是否满足条件，已保存。` | 三者均为 `是否满足条件，` |
| `已修改第 3 段。是否满足条件？` | 三者均为 `是否满足条件？`（保留正常疑问句） |
| 612 字长疑问句 `是否…已经修改第 3 段。` | 整句与逐字均原样保留（530 字同句式亦一致） |

### Q-4

| 输入 | 整句 / 逐字 / 3 字 token |
|---|---|
| `》已保存。普通说明` | 三者均为 `》普通说明` |
| `已创建报告《长×1800》\n请查收。` | 三者均为 `"\n请查收。"` |
| `已创建报告《长×1800。第二版》` | 三者均为 `""` |

## 五、回归验证

| 项 | 结果 | 判定 |
|---|---|---|
| F1 逐字 `好的，已为您修改完毕。接下来说明第二点` | `"好的，接下来说明第二点"`（逗号与正常前后文保留，回执按取舍剥离） | 通过 |
| F1 `Hello, world!` / 独立 `'\n'` chunk | 原样保留 | 通过 |
| F2 `已处理的内容保持不变。`、`已完成对第 3 段的修改的说明`、`已按你的要求处理。`、`本段已修改的内容如下`、`已保存的版本是 v2。`、`已替换的内容如下：\n- 条目` | 整句与逐字均原样保留 | 通过 |
| G-1/G-2 声明与数量变体（12 类，含 `已成功修改第 3 段`、`已经修改`、`修改已完成`、`已完成第 3 段修改`、`已为您修改完毕`、`已追加到文末 2 段（v3）`、`已插入 2 段（v2）`、`已改写选中段落 2 处（v3）`、`已修改第 3、4 段（v2）`、`已处理完成`、`已替您处理`、`已成功修改第 3 段并保存`） | 整句与逐字均为 `""` | 通过 |
| N-1/N-2/N-3、P-3 疑问句 | 整句/逐字/token 均一致保留 | 通过 |
| F3、G-3、P-1/P-4/P-5、L-1~L-6、H-2（普通问答逐字流式、主轮说明可见、finalize 不重复/降级） | 对应用例全部在 179 项中通过 | 通过 |
| 7 项设计场景、批注、review 不写库、版本只 +1、`documentUpdate` 一次 | 对应用例全部在 179 项中通过 | 通过 |

## 六、测试有效性

- 本轮新增 9 项（documentStream +4：Q-2/F-P2、Q-2 回执、Q-3、Q-4；documentTag +5：Q-1×4、Q-5）均有具体断言：`firstNonEmpty` 范围与 `非空次数≥3`、逐字/整句/`tokenRun` 三者一致、ops 精确值、四通道泄漏检查（finalize/`assistantResponses`/`completeMessages`/流式）、Q-5 后续说明保留。未发现恒真断言。
- 未见旧断言弱化或 `.skip`；`git diff` 移除行仍仅来自首轮 mock 重构与设计内版本权威调整。

## 七、未覆盖项

- 真实模型 E2E、线上故障注入、成功率指标未执行：`localhost:3000`/`20001` 连接失败（000），`config.json` 无模型配置、`config.local.json` 无 `requestUrl/baseUrl/apiKey`；无截图。
- 前端 ch-ai 文档卡片渲染/导出未覆盖（独立仓库）。
- 已记录低风险取舍仍存在（无标点紧邻中文声明不剥离、英文句点残留、L-6 主语逐字残留、续写场景 `assistantResponses` 首部带 `[文档写入中断…]` 降级提示）。

## 八、第七轮最终验收结论：**通过**

- 命令真实结果：service 179/179、global 21/21、提示词 4/4 全部通过；tsc 改动源文件 0 新增错误（service 419 / global 292 与基线一致）。
- F-P2/Q-2：第五章表列普通说明句与 `已修改第 3 段吗？请确认。` 均在第 1—9 次 push 内开始逐字释放，不再滞留到句末/整句；真实回执（含 700/1800 字长标题）逐字与整句一致完整过滤。
- Q-1：两次截断、多标签混合、自闭合、属性含 `>`/引号、外部未闭合 `<doc>` 后续说明均无标签体或 `</doc>` 泄漏，标签体完整进入 ops；Q-5 续写轮工具调用后的纯说明保留。
- Q-3/Q-4 与 F1/F2/F3、G、L、N、P、H-2、既有 7 项场景全部回归通过；新增测试无恒真、未见弱化旧断言。
- 遗留仅为环境限制导致的未覆盖项与既有低风险取舍，不阻断本次验收。

报告路径：`.codex/issue/document-write-reliability/report.md`
