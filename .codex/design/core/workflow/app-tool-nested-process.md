# 应用作为工具的嵌套过程可视化（appModule 收进卡片）

关联：[sub-agent-progress.md](./sub-agent-progress.md)、[sub-agent-node.md](./sub-agent-node.md)、[../chat/final-answer-protocol-and-process-fold.md](../chat/final-answer-protocol-and-process-fold.md)

状态：**已实现并通过测试（2026-12-08）**。开关默认关闭；未提交 git。

## 背景与现状（已核实）

主节点（`toolCall` / `subAgent`）通过连线把「工作流型应用」当工具调用时，被调节点是 `FlowNodeTypeEnum.appModule`（创建处 `projects/app/src/web/core/app/api/tool.ts:71-76`，`app.type === workflow` → `appModule`），执行器 `packages/service/core/workflow/dispatch/child/runApp.ts`。

子代理有、而应用工具完全没有的三层机制：

| 层 | 子代理 | 应用工具（appModule） |
| --- | --- | --- |
| 模板静默 | `subAgent.ts:84-90` `aiChatIsResponseText=false` | 无 |
| 调用层改道 | `toolCall.ts:311-312` 只对 `flowNodeType===subAgent` 发 `toolProgressParentId`；内层 `isSubAgentLoop`（`toolCall.ts:287-288`）把 reasoning/text/toolCall/toolParams/toolResponse 改发 `toolProgress` | 不改道 |
| 落库挂载 | `toolCall.ts:952` `attachChildProcess` | 无 |

应用工具当前的两条泄漏通道：

1. **实时**：`child/runApp.ts:175-199` 内层 `runWorkflow({...props})` 原样继承 `workflowStreamResponse`（除非 `system_forbid_stream`）→ 子应用内部节点的 `answer` / `toolCall` / `toolParams` / `toolResponse` 直接写主会话顶层。
2. **落库/历史**：`child/runApp.ts:256` 回传 `assistantResponses` → `toolCall.ts:703-718` 转 `childAssistantMessages` → `agentCall/index.ts:439-441` 推进主 `assistantMessages` → 落进主 value。

顺序后果：子应用输出紧跟主工具卡之后、主节点正式答复之前；ch-ai 折叠按「最后一个过程锚点之后为正文」切分（`src/components/ChatHistory/components/process-fold.js:49-84`），子应用文本不是锚点 → 与主节点正文同区，**显示在正式答复最前面**。该现象已记为已知边界（`sub-agent-progress.md:103`）。

## 已确认决策（用户，2026-12-08）

1. 范围 = **appModule（工作流型应用）**；`pluginModule` / `tool` / `toolSet` 不在本次范围。
2. 「子应用最终答复是否收进卡片」由**画布开关**决定（新增节点 input `processInCard`）。
3. 子应用内部交互（人工确认 / 表单）**与子代理保持一致**（继续冒泡，底部卡片承接）。
4. 开关默认值 = **关闭**（存量行为零改动）。
5. 落库 `childProcess` = **sink 增量为主 + 子应用 `assistantResponses` 重放兜底**（`sawCardEvent=false` 时才兜底）。
6. `directOutput` 冲突 = **收进卡片优先**（开关开时该节点直出整体失效）。
7. 子应用内 `plan` / `planStatus` / `stepTitle` = **抑制**。

## 交互链路（已核实，本次不需要改类型）

- 子运行 `isToolCall=true` → `interactive` SSE 不发（`dispatch/index.ts:1602`）。
- `runApp.ts:248-255` 返回 `{type:'childrenInteractive', params:{childrenResponse}}`；父队列 `handleInteractiveResult` 补 `entryNodeIds=[appNodeId]`（`dispatch/index.ts:1547-1551`）。
- `agentCall/index.ts:443-454` 包成 `toolChildrenInteractive`；resume 走 `toolCall.ts:770-921` `handleInteractiveTool`：`restoreToolStartParams` 还原参数（`toolCall.ts:812-818`）→ 父队列把 `lastInteractive` 传给 app 节点 → `runApp.ts:149-164` 用 `params.childrenResponse` 续跑。

结论：冒泡与 resume 已与子代理同构。收进卡片只需保证卡片内过程在挂起/续跑两轮按 `call.id` 合并（复用 `attachChildProcess` 合成 + ch-ai `mergeSubAgentToolItems`）。

## 画布开关

- 新增 `NodeInputKeyEnum` key（建议 `processInCard`）+ `Input_Template_*`（`renderTypeList: [switch]`，**无 `toolDescription`** → 不进 LLM 工具 schema；对照 `visibleToMain`：`template/input.ts:138-145`）。
- 挂载点：`packages/global/core/workflow/utils.ts:289-302` `appData2FlowNodeIO`（仅 appModule 使用：`service/core/app/tool/controller.ts:586`），**不动 `concatToolVisibilityInputs`**（否则 plugin/tool/toolSet 也会长出开关）。
- 运行时读取：`toolCall.ts` 从 `runtimeNodes` 读 `input.value`，**不读 `startParams`**，模型不能覆盖。
- **存量节点会自动出现该开关**（早期结论已纠正）：`appModule` 有系统模板 `RunAppNode`（`template/system/runApp.ts`，已含在 `moduleTemplatesFlat`，`template/constants.ts:96`），`storeNode2FlowNode`（`projects/app/src/web/core/workflow/utils.ts:86-92,109-122`）对 store 缺失的 key 回退模板项 → 新模板 input 自动注入存量草稿，值为模板默认 `false`。因此模板 input **不得设 `canEdit`**。
- **开关必须在 `initToolNodes` 之前快照**：`dispatch/ai/tool/utils.ts` 的 `updateToolInputValue` 会用模型入参覆写节点 input（`value = params[input.key] ?? input.value`），模型可伪造同名 key 翻转开关；`readDirectOutput` 在 `initToolNodes` 之后读 input，不能照抄。实现用 `Map<nodeId, boolean>` + 严格 `=== true`。
- i18n：`packages/web/i18n/{zh-CN,en,zh-Hant}/app.json`（`process_in_card` / `process_in_card_desc`，无 ja）。

## 实现落点（FastGPT）

1. `toolCall.ts` `getProgressParentId` 与两处 `childProcess: []` 标记：从「仅 subAgent」扩到「appModule 且开关开」（`shouldMarkChildProcess`）。标记仍是 `childProcess: []`（ch-ai `isSubAgentTool` 只看字段存在）。
2. 根层 `emitProgress` 第一行 `if (!toolProgressParentId) return` 会 no-op → 拆出 `emitProgressTo(parentId, progress)`（`activeSink.consume` + SSE `toolProgress`），翻译子应用事件时以 `call.id` 为 parentId。
3. 子运行 writer 包一层 `createChildCardWriter(parentId)`（`handleToolResponse` 与 `handleInteractiveTool` 各一处，覆写继承的 `workflowStreamResponse`）：
   - `answer` / `fastAnswer` 的 `choices[0].delta.content` → `kind:'text'`；`delta.reasoning_content` → `kind:'reasoning'`；**空增量丢弃**（心跳与 `runApp.ts:92-100` 开头的 `'\n'` 会让 `applyToolProgress` 造空 text 项，破坏 `summarizeChildProcess` 阶段判断）；开头纯空白丢弃、中间换行保留；`isFinal` 不外泄
   - `toolCall` / `toolParams` / `toolResponse` → 对应 kind（保留 incoming `childProcess` 标记，供内层子代理递归；缺 `id` 丢弃）
   - `toolProgress` → **只转发 SSE，不 consume**（内层 `emitProgress` / `emitProgressError` 已消费过 sink，再消费会步骤翻倍；也不合成占位工具项，`mergeDelta` 的 `findToolById` 幂等会丢真实工具名）
   - `plan` / `planStatus` / `stepTitle` → 抑制（不污染主计划卡，与子代理一致）
   - 其余事件（`updateVariables` / `skillCall` / `sandboxStatus` 等）→ 原样透传；`data` 为字符串且 event 是 answer/fastAnswer → 丢弃
   - 进度正文**不计 `streamTracker`**（与子代理一致，保住父层 directOutput 补推去重）
4. `childProgressProps(parentId)` 照传：子应用内的子代理因此拿到 `toolProgressParentId=appCallId`，其内部循环 `canShowCard` 变 true，过程递归落到 app 卡片内（`applyToolProgress` 已支持下钻）。
5. 开关开时**不把子应用 `assistantResponses` 回传父级**（`childAssistantMessages` / resume 的 `assistantMessages` 置空），避免污染主 value 与后续历史；主模型仍只拿到 `toolResponses` 文本（与子代理一致）。`directOutput` 强制 false。
6. 落库：复用 `registerProgressEntry` / `attachChildProcess`；`sawCardEvent=false`（如 `system_forbid_stream` 子应用）时用 `replayAssistantResponsesToProgress` 兜底重放（跳过 plan 系、保留 `hideInUI` 与内层 `childProcess`）。
7. 错误终态：`agentCall/index.ts` 无 try/catch，子 `runWorkflow` 抛错会冒到 `dispatchRunTools` 的 catch，而 `emitProgressError` 用的是 props 级 `toolProgressParentId`（根 toolCall 节点为空）→ app 卡片拿不到 error。因此两处子 `runWorkflow` 外包 try/catch：`collapseToCard` 时先 `emitProgressTo(progressParentId, {kind:'error', text})`，**再原样 rethrow**。
8. 降级：`canShowCard=false`（主节点 `isResponseAnswerText=false` 且非子代理）→ 不启用卡片模式，完整走存量路径（避免 progress 落进 void 与占位分支造幽灵卡）。

## 影响面核查

- **主节点循环**：开关关 = 零改动（`parentId` 未设 → `emitProgress` 全短路、不包 writer、不置空 `childAssistantMessages`）。
- **写出端过滤**：`toolProgress` 已在 `statusEvent`（`dispatch/utils/index.ts:86-93`）、不在 `notDetailEvent` → 与子代理同一条路，无需改。
- **交互 / resume**：不改类型、不改冒泡；仅需保证卡片过程两轮按 id 合并。
- **value 加工链**：`childProcess` 已是工具项合法字段（Mongo schema、`removeAIResponseCite` 下钻、`compactChildProcess`、`mergeSubAgentToolItems` 均已支持），扩展到 app 工具项**无需改这些函数**。
- **ch-ai**：`tool-progress.js:299-302` 只看 `Array.isArray(childProcess)`；UI 文案是阶段式（「正在调用 X」「共 N 步」），无「子代理」硬编码 → **前端零改动**（仅注释）。
- **风险点**：
  1. `directOutput` 与「收进卡片」语义冲突 → 已定：收进卡片优先（开关开时直出整体失效）。
  2. 子应用 `answerNode` 直出会自增 `streamTracker`（`dispatch/tools/answer.ts:32`）→ 开关开时 `directOutput=false`，`childStreamed` 无消费者，无害。
  3. `system_forbid_stream` 的子应用无流式 → sink 与兜底双空，卡片 `childProcess: []`。**已知边界**，不注入 `stringToolResponse` 兜底（会与工具卡自身 response 重复），已在 i18n 描述注明。
  4. 子应用引用标记 `[^n]` 在卡片内无法关联主 `quoteList`（`removeAIResponseCite` 已下钻 `childProcess`，`flowResponses` 仍进 `nodeResponse.toolDetail`）：纯展示降级。

## 测试覆盖（已落地）

| 场景 | 位置 |
| --- | --- |
| 开关关 = 零改道（无 parentId、不包 writer、`childAssistantMessages` 原样、directOutput 照旧、非 appModule 类型不命中、开关不进 LLM schema） | `packages/service/test/core/workflow/dispatch/ai/tool/appTool.nested.off.test.ts`（16） |
| 开关开：五类 kind 映射、顶层零泄漏、空增量/开头换行/isFinal/plan 抑制/未知事件透传/字符串 data/缺 id、内层 toolProgress 只转发、tracker 不计数、返回值与降级、hideInUI | `.../appTool.nested.progress.test.ts`（20） |
| 落库 sink 为主 + 兜底重放（跳过 plan、保留 hideInUI/内层 childProcess、限长、命中不新增项、跨轮合并）+ resume 轮（合成项、兜底、directOutput 失效、快照、错误） | `.../appTool.nested.resume.test.ts`（12） |
| 开关读取（缺省/非严格 true/true/模型伪造/同节点两次/resume/subAgent 不受影响/runApp 不误命中）、toolSet 归属、嵌套（parentId 与 sink 归属、外层标记、落库归属、三层下钻） | `.../appTool.nested.switch.test.ts`（16） |
| 错误终态（app 卡片 error + rethrow、非 Error 抛值、开关关不发、嵌套不重复）、写端过滤（`showNodeStatus=false` / `detail=false`）、中断仍落库 | `.../appTool.nested.error.test.ts`（7） |
| 同轮两个 app 工具、app+subAgent 同轮、`useAgentPlan` 压缩、`sealFinalAnswerText` 不误标、`toolDispatchFlowResponses` 不丢 | `.../appTool.nested.multi.test.ts`（5） |
| 画布 input（模板 / 预览 / 不进 LLM schema / `concatToolVisibilityInputs` 不新增该 key） | `packages/global/test/core/workflow/utils.test.ts`、`packages/global/test/core/workflow/template/runApp.test.ts` |
| 真实引擎 e2e（开关关现状、开关开收进卡片 + 上下文收窄、子应用内 user_confirm 挂起续跑双轮同 id） | `projects/app/test/api/core/chat/appTool.nested.e2e.test.ts`（3） |

## TODO

- [x] 决策 1–7 确认，回填本文档
- [x] 画布开关：`NodeInputKeyEnum` key + `Input_Template_*` + `appData2FlowNodeIO` / `RunAppNode` 挂载 + 三语 i18n + `toolCall.ts` 入口快照
- [x] `toolCall.ts`：改道判定扩展 + 子运行 writer 包装 + 抑制回传父级 + 错误终态
- [x] 落库挂载 + 兜底重放 + resume 合成
- [x] 新增测试（见上表）+ 既有子代理/工具回归（21 文件 286 例全绿）
- [x] 全量门禁（2026-12-08）：global 71 文件 / 1663 例全绿；service 102 文件 / 2026 例通过，仅 `test/common/file/utils.test.ts` 失败（Node24 `rmdirSync recursive` 存量基线）；app 72 文件 / 620 例通过，仅 `test/web/common/api/request.test.ts` 失败（zustand mock `storage.setItem` 存量基线）；`projects/app` `tsc --noEmit` 无报错
- [x] i18n 三语键 grep 校验（zh-CN / en / zh-Hant 各含 `process_in_card` + `process_in_card_desc`）
- [ ] ch-ai 注释同步 + lint + `build:prod`
- [ ] 浏览器联调（需用户安排环境与登录）
