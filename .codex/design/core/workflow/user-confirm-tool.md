# 内置人工确认工具（user_confirm）

> 状态：已实现并验证（2026-11-24）。适用节点：工具调用（toolCall）、子代理（subAgent）。

## 背景

agent 循环缺少"AI 判断需人工确认时输出问题让用户作答"的能力。既有 userSelect 仅单问题单选且选项画布静态配置；formInput(userInput) 交互具备多字段表单/剥壳/回填/resume 全链路，但 select/multipleSelect 是下拉控件，不符合"平铺 radio/checkbox"的要求。

用户决策：开关默认开；平铺 radio（单选）/checkbox（多选）；两者均支持手动输入自定义答案；一次确认支持多个问题（1-5）；选项个数不限（2026-12-04 确认，原实现侧默认上限 8 已移除）。

## 工具契约

- 名称 `user_confirm`（`SubAppIds.confirm`），定义于 `packages/global/core/workflow/node/agent/confirmTools.ts`。
- 参数 zod：`{ questions: [{ question: string.min(1), options?: string[], multiple?: boolean }].min(1).max(5) }`。
- 归一化 `normalizeConfirm`：options trim/去空/去重（不限个数）；question 空白或 questions 空 → 返回错误文本**不挂起**。
- 每问合成一个表单字段：options 非空 → `radio`（multiple=false）/`checkbox`（multiple=true）；options 空 → `input` 纯手动。字段 key=`q0..q4`，`required:true`、`allowCustom:true`，valueType string/arrayString。
- 交互类型用 **userInput**（不用 agentPlanAskUserForm：其 query 分支不回填会死循环）。
- 挂起返回 `{ response:'等待用户确认：…', interactive, flowResponse:getConfirmToolWorkflowResponse(...), usages:[] }`；卡片显示名"人工确认"（systemSubInfo 注册）。
- 同轮守卫：runToolCall 闭包 `pendingInteractive`，本轮已有交互时确认返回错误文本不挂起；工具 description 禁止与其他工具并行调用。
- 开关 `NodeInputKeyEnum.useUserConfirm`：toolCall/subAgent 模板 switch 默认 true，运行时 `!== false` 注入工具（存量节点无该键时默认开）。

## 用户回答回流链路

```
浏览器表单提交 ──JSON({q0:…,q1:[…]})──> 新一轮用户消息(query) ──API resume──>
handleInteractiveTool 拦截解析 ──> 替换占位 tool message.content ──> LLM 下一轮(role:'tool')
```

1. 前端 FormInputComponent 按 inputForm key 组装 JSON → `onSendPrompt(JSON.stringify(answers))`；本地 `rewriteHistoriesByInteractiveResponse` 回填展示态；请求只发最后一条 Human 消息。
2. API resume：concatHistories 取 DB 外壳（toolChildrenInteractive）→ entryNodeIds 入口 → dispatchRunTools 收 lastInteractive → 子层 childrenInteractiveParams。
3. `toolCall.ts handleInteractiveTool` 开头反查 memoryRequestMessages 中 toolCallId 对应 assistant.tool_calls：name===user_confirm → `chatValue2RuntimePrompt(query).text` JSON.parse（try/catch→{}）→ 全空返回错误文本不挂起；否则 `formatToolResponse(answers)` 返回，**跳过 initToolNodes/runWorkflow**。
4. `agentCall/index.ts` resume 分支把占位 tool message 的 content 替换为用户答案 JSON → 续跑循环。AI 以"工具返回结果"形式读到回答。
5. 嵌套 subAgent：外层反查命中的是 subAgent nodeId → 走画布路径下传内层壳 → 子层门控命中 → 子层拦截解析 → 子终答作为 subAgent 工具结果回外层。
6. 持久化：saveChat.updateInteractiveChat 按 key 回填 value+submitted（表单置灰回显）；该轮用户消息按 form submit 消费，不新增会话轮次；resume 轮复用挂起轮 usageId 计费。

## 前端平铺控件

- 枚举增量：`FlowNodeInputTypeEnum.radio/checkbox`（FlowNodeInputMap 补条目；画布 RenderList 补 undefined 不渲染）；formRender `InputTypeEnum` + `nodeInputTypeToInputType` 映射。
- `formRender/index.tsx`：radio 复用 LeftRadio（平铺竖排点选）；checkbox 用 CheckboxGroup+Stack 平铺；`allowCustom` 时控件下方 Chakra Input：radio 自定义值直接写字段（value 不在 list 即自定义态）；checkbox Enter append（trim/去重），list 外值以附加 checkbox 行回显。
- 多问题零改动：FormInputComponent 已 inputForm.map 多字段 + 逐字段 required + 按 key 合并提交。
- 回填/剥壳零改动：rewriteHistoriesByInteractiveResponse、updateInteractiveChat、extractDeepestInteractive 通用生效。
- i18n：`use_user_confirm`（人工确认）、`use_user_confirm_desc`、`confirm_custom_placeholder`（zh-CN/en/zh-Hant）。

## v2 卡片 UI（2026-11-24 重做，参考 4.17.4 agent v2 截图）

用户否决聊天内堆叠表单，要求 4.17.4 的**底部悬浮问答卡片**效果。定稿语义：

- 卡片挂载于 ChatBox 输入区（pending 时替换输入框）：`ConfirmCard.tsx`（Interactive 目录）。
- 头部：当前问题标题 + 翻页器 `‹ 1/N ›` + ×；多问逐页作答。
- 选项行：单选=编号圆点+加粗标题+灰色描述（点选即答）；多选=行内 Checkbox 勾选累加；options 支持 `{label, description}`（兼容纯字符串），normalize 按 label 去重（不限个数）。
- 底部：自由输入「告诉 FastGPT 你的想法」（回车=当前题自定义答案；多选回车追加）+「跳过」按钮。
- 提交时机：单选点击/自定义回车后若全部已答且当前为末题→自动提交；否则跳下一未答题；多选勾选不自动提交，末题右箭头=完成提交；全答非末题自动跳末题。
- 跳过/×：发送 `{skip:true}` → resume 拦截返回「用户跳过本次确认，请按默认策略继续执行。」不挂起。
- 契约增量：`userInput.params.confirmCard:true` 标记卡片模式；`inputForm[].list[].description` 可选；存量无标记的 userInput 仍走旧表单（formRender radio/checkbox 分支保留作旧记录回显）。
- 回显：提交后卡片消失，气泡内 `ConfirmCardSummary` 逐题「问题：答案」；全空（跳过）显示「跳过」。
- i18n：chat.confirm_card_input_placeholder / confirm_card_skip（三语）。

## 子代理空工具守卫

`dispatch/ai/tool/index.ts`：子代理自身边工具+白名单追加为空时，仅当 `useUserConfirm === false` 才报"子代理没有可用工具"；默认开时裸子代理仍可以仅靠内置确认工具运行（与主节点行为一致）。

## 边界

- 新枚举仅交互表单使用；画布编辑器 InputTypeSelector 显式清单不变，存量节点零影响。
- API 自带 histories 的 resume 失效为既有边界（外壳取自 DB）。
- master/piAgent 不在范围；同轮多交互 last-wins 既有行为，确认自护+description 禁并行。

## TODO

- [x] Phase 1 后端：confirmTools.ts / constants / 枚举 / 模板开关 / type / constants 卡片 / toolCall 注入+挂起+resume 拦截+同轮守卫
- [x] Phase 2 前端：formRender radio/checkbox/allowCustom、RenderList、i18n
- [x] Phase 3 单测：userConfirm.toolCall.test.ts(8)、agentCall.userConfirm.test.ts(2)、subAgent.dispatch 守卫用例更新+新增（14）
- [x] Phase 4 全量：global 1593 通过；app 590/591（仅存量 request.test 失败）；service 仅存量 clearDirFiles 失败（Node24 rmdir）；lint 通过；tsc --noEmit 通过；next build 类型门禁通过（产物阶段 macOS fsevents/nunjucks 存量报错，CI linux 不受影响）。注意：同包并发 vitest 会互删 coverage/.tmp 致崩溃，全量复跑需独占或 --coverage.enabled=false
- [x] Phase 5 E2E：API 7/7（挂起形状 radio/checkbox/allowCustom、主 resume 回流、嵌套 subAgent 挂起/恢复）；浏览器：画布两节点开关默认开、平铺 radio/checkbox+自定义输入（无下拉）、点选提交回流+置灰回显、radio 自定义值+checkbox 回车追加回流回显、纯文本问 input 回流只读回显
- [x] 子代理空工具守卫放行内置确认工具（index.ts + 测试）
- [x] v2 后端：options {label,description}、list.description、confirmCard 标记、skip 语义（单测 +2）
- [x] v2 前端：ConfirmCard 卡片（翻页/点选即答/多选勾选/自定义/跳过）+ ChatBox 挂载 + 摘要回显 + i18n
- [x] v2 验证：API E2E 7/7（confirmCard/description/skip/嵌套）；浏览器卡片全链路（布局对照截图/翻页/点选即答/多选勾选/末题完成/自定义回车/跳过/摘要回显）；global 1593、service 1777/1778、app 590/591（仅存量失败）；tsc 与 next build 类型门禁通过；E2E 环境已清理
- [x] 提交并打 tag：bf33ddd15 / v4.14.31-ch-fix23（2026-11-24，用户指示；branch 与 tag 已 push origin）

## 修复记录：用户选择未回写持久化历史（2026-12-01）

现象：调用大模型时 messages 里 earlier 的 user_confirm tool 消息仍是「等待用户确认：…」占位，模型以为用户没答 → 反复发起确认。

根因：resume 只在运行时内存替换占位（`agentCall/index.ts:191`），confirm 分支返回 `assistantMessages:[]`（`toolCall.ts`），答案从未写回 DB `tools[].response`；`updateInteractiveChat` 只回填 `interactive.params.inputForm[].value`（供 UI），下一轮 `chats2GPTMessages` 原样取占位 `tool.response`（`adapt.ts:263`），interactive 被跳过（`adapt.ts:313`）→ 占位回流。与业界共识（LangGraph/OpenAI Agents SDK/Vercel AI SDK：答案须作为原 tool_call_id 的 tool 结果写回并持久化）相悖。

修复（仅核心，用户定范围）：
- `confirmTools.ts` 新增 `getConfirmToolResponseText(answers)` + `CONFIRM_SKIP_RESPONSE`/`CONFIRM_EMPTY_RESPONSE`，`toolCall.ts` confirm 分支改用之（文案/流式行为逐字保持）。
- `updateInteractiveChat`（`saveChat.ts`）在 inputForm 回填后，`confirmCard` 守卫下按 `toolParams.toolCallId` 把答案文本写回匹配 `tools[].response`。下一轮历史还原天然带答案，`adapt.ts` 无需改。

不在本轮：存量脏会话（不处理）、重复 user 消息的通用 resume 加固（不动）、嵌套 subAgent 内层回写（外层 no-op，后续）。

验证：global 1603/1603；service 1887 通过（仅存量 clearDirFiles Node24 失败）；app 595 通过（仅存量 request.test 失败）；新增格式化单测 7、saveChat 写回/历史还原回归/skip/非确认守卫 3、userConfirm parity 12 全过；改动源文件 tsc 零报错、eslint 0。

## 修复记录二：resume 同轮子应用继承历史缺答案（方案 A，2026-12-01）

现象：外层主 toolCall 正常，但子应用内层 toolCall（如「业务口径」）继承的对话历史仍为「等待用户确认」占位，内层模型与 historyPreview 缺用户选择。

根因：resume 同轮内，API 开头 getChatItems 加载的内存 histories 为写回前旧快照；该 lean 数组经 dispatch/index.ts:993 全节点共享、经 toolCall.ts:517 `...workflowProps` 下传子应用（runApp.ts:102,195 / plugin/run.ts:207），内层经 adapt.ts:263 原样还原占位。DB 写回在 dispatch 结束后才执行，只利于跨轮（修复记录一）。主 agent 正常仅因 resume 对自己的 memoryRequestMessages 注入答案（agentCall:191-198）。

方案 A（已实施）：dispatch 之前把答案就地 patch 进共享 histories。
- 新增纯函数 `packages/service/core/workflow/dispatch/utils/confirmResume.ts` 的 `patchConfirmResumeHistories({histories,lastInteractive,query})`：extractDeepestInteractive→userInput+confirmCard 守卫（排除 hostToolShell）→沿 childrenResponse 下钻取最深 toolParams.toolCallId（镜像 saveChat:1029-1040）→getConfirmToolResponseText(JSON.parse(chatValue2RuntimePrompt(query).text) catch→{})（镜像 toolCall:609-617）→遍历 histories AI 项匹配 tools[].id（兼容 deprecated value.tool）写 response。
- 单点调用：dispatch/index.ts runWorkflow 内 :1698 后、queue 构造前，`if (isRootRuntime)` 守卫。**root 守卫必要**：plugin/run.ts:225-229 覆写 query 但继承 lastInteractive，无守卫子层会用插件输入误覆盖正确答案；子运行 deep≥2 不 patch。

影响面核查（均安全）：rewriteHistories slice(0,-2) 仅 userSelect/formInput/hostTool 产出且浅拷贝保留引用；getLastInteractiveValue 只读 interactive 且在 patch 前；concatHistories 在 patch 前；filter/compress 只受文本长度影响（属修复目标）；historyPreview 读 toolName 不读 response；DB 写回重新 findOne 新 mongoose doc、文本同源逐字一致、时序在后不互覆盖；variableState histories 为 runtimeOnly 不落库；全仓无 cloneDeep(histories)。
不改清单：saveChat/toolCall/agentCall/adapt/hostToolShell/runApp/plugin/getHistories/rewriteHistories 现有逻辑零改动。
显式不修边界：memoryRequestMessages 壳内其它历史 confirm 占位（agentCall:191 只替换当前 toolCallId）；正常路径上一轮 DB 写回已修正。

测试覆盖映射：
- helper 正确性 → test/core/workflow/dispatch/utils/confirmResume.test.ts（10 例：命中/重建/skip/空/非法JSON/无confirmCard/无interactive/嵌套只改最深/无匹配/deprecated+null/非AI）。
- 同轮继承 → test/core/workflow/dispatch/ai/tool/userConfirm.resumeInherit.test.ts（4 例：内层 messages 带答案、子 runWorkflow 同引用继承、未 patch 基线仍占位、历史重建带答案）。
- 回归 → userConfirm.toolCall(10)/agentCall.userConfirm(2)/saveChat/runApp/dispatch index 全过。
验证：global 1605/1605；service 1904 通过（仅存量 clearDirFiles）；app 595 通过（仅存量 request.test）；改动文件 tsc 无真实错误（仅测试包自引用基线 TS2307）、eslint 0。
回滚：删除调用块+import+confirmResume.ts 及其测试即可，零现有逻辑改动、无数据迁移。