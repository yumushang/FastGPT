# 最终答复协议级显式分离 + 过程折叠展示

## 背景与目标

统一入口等 agent 工作流回复时，思考（reasoning）、工具调用（tool）、中间文本与最终正文按 SSE 到达顺序堆叠在同一 AI 气泡，用户无法分辨正式答复起点。引擎在 agent 循环 break 时知道「哪一轮是最终轮」，但该信息未进入 SSE/历史协议，前端只能位置推断。

对标 DeepSeek（reasoning_content/content 协议双通道）与 DeepSeek Harness（过程记入独立 Trajectory、聊天区只呈现最终答复），本方案给「最终答复」增加显式标记 `isFinal`，并在 FastGPT 本站与 ch-ai 两端实现「过程折叠 + 正文分离」展示。

目标：
- 协议层显式标记最终答复，覆盖全部 dispatch 路径；旧记录/未部署环境位置推断兜底，不回归。
- 两端聊天 UI（除专属形态/调试面）过程区可折叠、完成后默认收起一行摘要，正文独立清晰。
- 加性兼容：既有测试断言零修改；第三方 OpenAI 兼容调用方透明。

## 协议设计

### isFinal 双层载体（单一语义：该 text 值属于本条 AI 记录的最终答复）

| 层 | 载体 | 规则 |
|---|---|---|
| 落库 | `AIChatItemValueSchema.text.isFinal: z.boolean().optional()` | 加性可选；Mongo Mixed 直存；只来自服务端封缄/读时补标 |
| SSE 实时 | `delta.isFinal?: true` | 仅写进 `choices[0].delta`、仅 `===true` 条件展开；禁顶层/禁 choices[0]；心跳绝不带 |
| SSE 封缄 | v1/v2 收尾 answer 事件 `delta.isFinal:true` + 顶层 `finalAnswerCharCount` | 仅干净最终时带；复用既有 `text:null,finish_reason:'stop'` 收尾事件 |

不新增 SSE 事件类型（detail 门控 + 严格 SDK 风险）；不给 answer 加 round id（须改 ResponseEvents 签名 + ChatBox 同 id 重复建值 bug）。`finalAnswerCharCount` 供第三方 detail=false 调用方回溯切出末 N 字符。

### 标记策略矩阵

| 路径 | 策略 | 插入点 |
|---|---|---|
| directOutput 终端直出（toolCall.ts） | 实时（整段 fastAnswer，执行时即知 isTerminal） | delta.isFinal:true |
| 指定回复（tools/answer.ts） | 实时（整段 fastAnswer） | delta.isFinal:true |
| tools/subAgent 节点（toolCall.ts） | 事后封缄 | finalAssistantResponses（compact 之后）打标；留在 toolCall.ts 内，禁上移 ai/tool/index.ts |
| chatNode / master onStreaming | 不逐 chunk 标（语义错误） | 靠记录级封缄 + 读时补标 + 前端位置兜底 |
| master agent（agent/index.ts） | 事后 | 全部 capability push 完成后、answerText join 之前统一打标 |
| piAgent | 事后 | 聚合 text 单值整值标（中间文本混入为现状局限） |
| agent/sub/tool、child/runTool、topAgent | 不标（过程/无正文通道） | — |
| child/runApp | 不实时标 | 子内部自标 + 父记录封缄收敛 |
| 记录级权威封缄（v1/v2 completions.ts） | 事后 | aiResponse.value 组装前对 assistantResponses 调 helper；收尾发封缄 delta |

clean 判据：`!error && !interactiveResponse && finish_reason==='stop'`（撞 50 轮上限 finish_reason 仍 tool_calls → 不标）。

### 共享封缄纯函数 sealFinalAnswerText(values, {clean})

落 `packages/global/core/chat/utils.ts`，服务端封缄与读时补标共用：
1. 清除所有 text.isFinal（幂等归一）。
2. clean===false → 不标。
3. 守卫：含 plan/planStatus/stepTitle/interactive/stepId 值 → 不标。
4. lastAnchor = 最后一个「tools/skills 非空 或 reasoning-only（有 reasoning 无 text）」值下标。**{reasoning,text} 合并值不算锚点**（adapt.ts 同轮合并；ch-ai 历史 type 归一为 text，故 ch-ai 侧按 value.reasoning?.content 不论 type 判定）。
5. trailing-run = lastAnchor+1 起连续「有 text」值（含合并值）→ 逐值标 isFinal:true。

### 前端 hybrid 切分 splitProcessAndAnswer(values)

- 切分最小单位 = value 对象整体，禁止构造 {reasoning}/{text} 子对象（保持合并值与 AIResponseBox 早返回语义）。
- 显式优先：尾段 text.isFinal===true → bodyStart = 尾段首 marked 下标；否则位置推断 bodyStart = lastAnchor+1。
- 强制排除（不进过程区）：interactive、plan/planStatus/stepTitle、任何带 stepId 值、空 text 占位（content===''，打字光标本体）、report/file（恒正文）。
- report/file 出现在 bodyStart 前 → 保守降级整组不折叠。
- 守卫：process.length===0 → 完全走原路径不渲染折叠容器；body 为空 → 保持展开；过程含待确认工具 → 保持展开 + 摘要「等待确认」。
- 续聊多轮：取最后一个 isFinal。

## 展示层与回归保护要点

- FastGPT：只改 ChatItem 的 AIContentCard + 新增 AIProcessFold/processFold；AIResponseBox 零改动（插件输出页复用）。key/isLastResponseValue/样式按原始组内索引（弃用 _notFirst）；Collapse 保持挂载（防 Accordion/iframe/ECharts 状态重置）+ 展开触发宽度重测；展开态独立 state；收起仅轮次结束一次 + isLastChild 守卫 + 滚动补偿。test 不启用、log 默认展开不收起、chat/home/share 启用；HelperBot 一期不接入。
- ch-ai：fetch.js 解析封缄 delta（isFinal 来源）；useChat threading + 收口补标 + resume 取最后标 + normalizeReportValues 只 after 段补标；provide processFoldEnabled（排除问数/评查）；AIProcessFold v-show 保持挂载 + -8px 工具间距补偿 + chrome63；主站收起调 scrollToBottom 防自动跟随停摆；图表工具归正文；空气泡/占位守卫。
- 读时补标只在 getRecords_v2/getPaginationRecords 两个 handler 内，禁改 reorderAIResponseValue/共享 chat utils，resume 不调。

## 分阶段 TODO

### P0 协议 + schema + 封缄纯函数
- [ ] runtime/utils.ts textAdaptGptResponse 增 isFinal 条件写入 delta
- [ ] chat/type.ts AIChatItemValueSchema.text 增 isFinal optional
- [ ] chat/utils.ts 新增 sealFinalAnswerText
- [ ] 单测：utils.test（条件写入/默认形状/收尾）、type.test（safeParse）、sealFinalAnswerText（trailing-run/合并值/守卫/幂等）
- [ ] 局部测试通过

### P1 服务端各路径 + 封缄 + 读时补标
- [ ] toolCall.ts 直出实时标 + finalAssistantResponses 事后封缄
- [ ] tools/answer.ts fastAnswer 标
- [ ] agent/index.ts master 事后封缄（capability push 后）
- [ ] piAgent/index.ts 聚合 text 整值标
- [ ] v1/v2 completions.ts 记录级封缄 + 收尾 delta + finalAnswerCharCount
- [ ] getRecords_v2.ts / getPaginationRecords.ts handler 内读时补标
- [ ] 新增/扩展测试，既有断言零修改；局部测试通过

### P2 FastGPT 前端过程折叠
- [ ] fetch.ts 解析 isFinal/封缄信号
- [ ] ChatBox generatingMessage 落 value.text.isFinal + 收尾封缄标记
- [ ] 新增 processFold.ts 纯函数 + AIProcessFold.tsx（Collapse 保持挂载/独立 state/宽度重测）
- [ ] ChatItem AIContentCard 切分（原始索引 key/flag/显式样式）+ chatType 配置
- [ ] 滚动保护；AIResponseBox 零改动；HelperBot 不接入
- [ ] 新增 split 纯函数单测；逐面手工验收

### P3 ch-ai 前端过程折叠
- [ ] fetch.js 解析封缄 delta（isFinal 来源）
- [ ] useChat threading + 收口补标 + resume 取最后标 + normalizeReportValues after 段补标
- [ ] provide processFoldEnabled（排除问数/评查）
- [ ] 新增 process-fold.js + AIProcessFold.vue（v-show/-8px/chrome63）
- [ ] AIContentCard 切分整组索引；chat-util 共享 confirm 判定；RenderTool 引用
- [ ] 主站 scrollToBottom 保护；图表工具/空气泡守卫
- [ ] lint --max-warnings 0 + build:prod + 手工矩阵 T1-T20

### P4 联调验证与灰度
- [ ] FastGPT 全量测试 + lint + next build
- [ ] 两端浏览器联调（Chrome+CDP）
- [ ] 灰度：后端先 → FastGPT 前端 → ch-ai 前端
- [ ] 部署前提需用户确认；提交/推送听用户指示，排除 WIP

## 约束
- 不改：agentCall/request/adapt/saveChat/chatItemSchema/removeAIResponseCite/reorderAIResponseValue/共享 chat utils/resume/getWorkflowResponseWrite/AIResponseBox/splitAiResponseResults/Dockerfile/env.ts。
- ch-ai WIP（.env.production/agents.js/embed index.vue）零改动；FastGPT 用户 WIP 排除提交。
- 遵循 AGENTS.md：局部测试 → 最后全量；中文输出。

## 实施进度与偏差注记（P0–P3 代码完成）

- P0/P1/P2/P3 代码已实现；局部测试全绿（global chatUtils/type/utils/adapt、service tool/answer/saveChat/agentCall、app getRecords_v2/resume/hostTool.e2e/processFold），既有断言零修改；FastGPT app `tsc --noEmit` 干净；ch-ai eslint 零告警 + `build:prod` exit 0。
- 偏差 1：人工确认共享判定落在 `process-fold.js`（导出 isConfirmToolName/isConfirmToolPending），RenderTool 与折叠守卫共同引用（单一事实源），未放 chat-util.js。
- 偏差 2：ch-ai 直播最终标记统一由「SSE 封缄分支 + 收口 sealFinalAnswer」完成，不在 generatingMessage text 分支逐值写 isFinal（降低 report/图片/questionGuide 路径改动风险）；续聊清旧标由 seal 幂等清除保证。
- 偏差 3：`ChatHistory/index.vue` 增加最小 `provide('resetChatScroll')`（调用 BubbleList.scrollToBottom），用于 B1 主站自动跟随保护——属附加 provide，非渲染/分组改动。
- 偏差 4：FastGPT 正文框保持为根 Flex 直接兄弟节点（Fragment 不产生 DOM），`_notFirst` 语义自然保留，无需弃用改显式样式；过程框在折叠面板内同样用 `_notFirst`。
- 待 P4：FastGPT 三包全量测试 + next build CI 门禁；两端浏览器联调（Chrome+CDP，T1–T20）；FastGPT 侧折叠收缩误翻页补偿按实测调优；灰度部署需用户确认（连云港生产须先部署本 fork）。
- P4 自动化门禁已通过：三包全量测试零新增失败（仅 service clearDirFiles / app request.test 两个存量基线）；app tsc --noEmit 干净；next build TS 阶段通过（产物阶段 fsevents/styled-jsx 为 macOS 环境基线）；**docker build -f projects/app/Dockerfile . exit 0，镜像 sha256:5e67d74e… 产出**（CI Linux 门禁确证）；ch-ai eslint 零告警 + build:prod exit 0。
- P4 剩余（需用户环境/确认）：两端浏览器联调（需登录态）、灰度部署（共享系统操作需确认）、两仓提交（听用户指示，排除 WIP）。