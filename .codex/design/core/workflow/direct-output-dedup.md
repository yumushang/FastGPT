# 直出钩子（directOutput）重复输出修复（fix24）

> 状态：已实现并验证（2026-11-26）。计划：rugged-mountain-moorhen.md（用户批准方案 B）。

## 现象与根因

toolCall 挂子应用/插件工具且直出命中时，对话气泡全文输出两遍；完整响应详情一份。

同一段文本两次进入父级 SSE 文本气泡：
1. 子应用流式透传：`dispatch/child/runApp.ts:90,150-159` 透传父 `workflowStreamResponse`（仅 `system_forbid_stream` 切断）；子 answerNode `dispatch/tools/answer.ts:25-30` 推 `fastAnswer`。
2. 父级直出补推：`dispatch/ai/tool/index.ts:302-309` `if (terminalResponse)` 再推 `fastAnswer`（91d1ba027 引入；639ecd5f6/f6aa94499 使 appModule 可命中）。

前端 `ChatBox/index.tsx:459-508` 将 answer/fastAnswer 累加进同一 `value.text.content` → 单气泡两遍。详情走 `flowNodeResponse→responseData` 隔离 → 一份。

## 修复（方案 B：直出命中子运行静默）

唯一文件 `packages/service/core/workflow/dispatch/ai/tool/toolCall.ts` 两处：
- canvas 分支：`initToolNodes` 后求值 `directOutput = readDirectOutput(node, startParams)`；子 `runWorkflow` props 条件 spread `...(directOutput ? { stream:false, workflowStreamResponse:undefined } : {})`（不 mutate workflowProps）；`isTerminal = directOutput && !workflowInteractiveResponse`。
- resume 分支：`directOutput = entryNodeIds.some(id => readDirectOutput(...))`；同 spread；isTerminal 复用。

静默经 props 透传任意深度；唯一输出=持活 SSE 层的 index.ts:302 补推；嵌套内层补推 no-op。非直出 props 逐字节不变。

## 影响面（复核结论）

零影响：非直出路径、内置工具（plan/sandbox/user_confirm）、父 LLM body.stream、一轮多工具、resume 未还原参数、交互卡片下发（interactive 仅根级推）、详情面板、usage/assistantResponses、既有单测断言。
预期变化（仅直出）：子树静默、文本完成时一次输出；直出工具内部 toolCall/toolResponse 卡片不进根气泡（明细仍在面板）；子 LLM 改非流式（同 system_forbid_stream 既有模式）；runApp 自动 `\n` 不再推。
极端组合 system_forbid_stream + subAgent(isResponseAnswerText=false) 直出：index.ts:302 不受 isResponseAnswerText 约束 → 仍唯一输出。

## 验证

- 单测：subAgent.toolCall.test.ts +7（静默/透传/覆盖/挂起/resume×2）、subAgent.dispatch.test.ts fastAnswer 计数 1/0；局部 72/72。
- 全量：global 1593；service 1839/1840（仅存量 clearDirFiles）；app 590/591（仅存量 request.test）；lint、tsc 通过。
- E2E 8/8（隔离栈+mock）：S1 节点直出单份无总结；S2 非直出子流式单份+总结（总结引用子文本属正常）；S3 LLM 传参 true 覆盖节点 false 单份；S4 嵌套 root→subAgent(直出)→appModule 单份（mock 日志 SUB stream=false）；S5 子应用挂 user_confirm 卡片下发/resume 单份（CHILD stream=false）。
- 浏览器截图核对**未完成**：MCP 浏览器实例本次会话水合持续损坏（__next 空、重启 dev 无效），属环境问题；SSE 层断言已精确覆盖气泡文本流（answer+fastAnswer 合计份数）。
- 附带发现（非本修复范围）：子应用图若为 toolCall→answerNode(引用 toolCall.answerText)，runApp 的 answerText=join(全部 assistantResponses) 会把中间答复与回显拼接成双份——既有语义，建图应避免回显环。

## TODO

- [x] 修复两处 + 单测 + 全量门禁 + E2E 8/8
- [x] 设计文档归档
- [x] 提交：1a3937f9c 已 push origin/ch-v4.14.31；tag v4.14.31-ch-fix25 指向 1a3937f9c 已 push（fix24 被并行任务占用）
## 修订（2026-11-26 晚）：恢复子流式，tracker 增量去重

fix24 的"子运行静默"在生产暴露体验问题：直出子应用执行期间零流式反馈（长报告只剩转圈）。
修订为**保留子流式**：父子运行按引用共享 `streamTracker:{count}`（ChatDispatchProps，runWorkflow
初始化、spread 透传）；正文 SSE 推送点计数（tools/answer.ts fastAnswer、toolCall onStreaming answer、
dispatchRunTools 直出补推）；canvas/resume 分支运行前后取增量 `childStreamed`，返回
`terminalResponseStreamed`（经 handleToolResponse wrapper、runToolCall、agentCall 冒泡）；
index.ts 补推条件改为 `terminalResponse && !terminalResponseStreamed`。
嵌套天然成立：孙级流式计入共享 tracker，子层 delta>0 → 子层补推跳过与否由其父层 delta 决定，逐层唯一。
pluginOutput 不推 SSE（父补推为唯一输出，不计数）；runApp 自动换行不计数（避免误判）。
验证：单测 177/177（fix24 静默断言改为流式透传+tracker 标记）；E2E 3/3（子流式 fastAnswer 携带正文且全文仅一份、嵌套孙级流式仅一份）。

## fix29（2026-11-30）：直出多段续跑，不终止循环

需求：主节点依次调用多个直出子应用；原 stop=toolStop||isTerminal 使第一段后循环终止、
terminalResponse last-wins 丢段。定稿：直出=段落原文流式+空行分隔；循环继续由模型判断任务
是否结束；并行批批内串行（执行层本串行）；历史=live。

改动：
- agentCall：terminalResponse 累积（\n\n 拼接）；resume 种子写入循环变量；直出段清零
  consecutiveRequestToolTimes（防 >5 墙）；删 terminalResponseStreamed 全链路。
- toolCall canvas/resume：stop 仅 toolStop；per-call 补推（isTerminal && !childStreamed，
  不受 isResponseAnswerText 门控）+ tracker count++；forbidStream 子历史无正文时注入
  assistant 段（守卫=无正文，非 !childStreamed）。
- index.ts：删层末补推；assistantResponses 仅删 terminalResponse 特判、保留
  isResponseAnswerText/useAgentPlan 门控（silent sub 靠 answerText 兜底进父历史）。
- answer.ts 前缀 \n→\n\n（空行分隔；runApp 自动 \n 叠加为三换行，渲染折叠为一个空行）。
- 提示词/i18n/catalog：删 "end the loop"，改"调用后判断任务是否完成，未完成继续调工具或收尾，勿复述段落"。

验证：单测 189/189（含 agentCall.directOutput 5 例、answer 前缀 2 例、stopTool 回归、
嵌套混合/全局非流式/注入/顺序补推）；E2E 10/10（跨轮顺序+空行+历史一致、并行批串行、
forbidStream 历史注入、挂起 resume、7 轮长链 tool_choice 恒 auto、嵌套唯一）。
环境注记：GeoLite2-City.mmdb 曾缺失致 init-geo 失败与 geo 单测 20 失败（环境非代码），
已从 P3TERX/GeoLite.mmdb download 分支恢复；chatTest 不落历史，历史断言须用
/api/v2/chat/completions(stream:true，纯 data 无 event 行) + POST getRecords_v2。

## fix30（2026-11-30）：收尾总结与末段空行分隔

用户反馈：主节点收尾总结紧贴末段（提示词约束不足）。修订：agentCall 循环内，当
terminalResponse 已存在（已有直出段）时——流式首块前经 onStreaming 补推 `\n\n`
（roundStreamPrefixed 每轮重置），且 llmAssistantMessage.content 同前缀（历史=live）。
非流式/静默子代理不受影响（onStreaming no-op；silent sub assistantResponses=undefined）。
验证：单测 93/93（含收尾 content 前缀断言）；E2E 4/4（跨轮/并行批/嵌套的 live 与历史
均 `段落BBB\n\n收尾`）。
