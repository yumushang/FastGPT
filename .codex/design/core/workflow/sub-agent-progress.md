# 子代理执行过程可视化（toolProgress 协议 + 卡片内时间线）

关联：[sub-agent-node.md](./sub-agent-node.md)、[../chat/final-answer-protocol-and-process-fold.md](../chat/final-answer-protocol-and-process-fold.md)

状态：**P1–P4 已实现并通过全量门禁（零回归）；P6 文档已回填；P5 浏览器联调待用户安排**（2026-12-07）。未提交、未推送、未部署。

## 背景与根因

主节点委派子代理后，客户端只看到一张工具卡转圈，长任务被误判"系统卡死"。静默是三层门控叠加：

| 位置 | 门控 | 后果 |
| --- | --- | --- |
| `packages/global/core/workflow/template/system/subAgent.ts:85-90` | `aiChatIsResponseText` 默认 `false` | 子代理 `isResponseAnswerText=false` |
| `dispatch/ai/tool/toolCall.ts:298 / 318 / 576` | `if (!isResponseAnswerText) return` | 内部 toolCall/toolParams/toolResponse 全不发 |
| `toolCall.ts:274-284` | 同上 | 正文增量不发 |
| `dispatch/index.ts:974` | `node.showStatus && !isToolCall` | 子运行节点状态不发 |

例外：`onReasoning` 只看 `aiChatReasoning` → 子代理思考原本混进主消息思考区。

## 已确认决策

1. 客户端 = ch-ai；FastGPT 只做协议 + 落库 + 测试，不改自带聊天页 UI。
2. 粒度 = 步骤 + 思考 + 正文；reasoning 改道进卡片。
3. 需要持久化。
4. 视觉复用过程折叠单行时间线。
5. 运行中：行内摘要实时变化 + 详情自动展开，收口自动收起，尊重手动点击。
6. 人工确认挂起续跑：resume 轮合成同 id 工具项 + ch-ai 按 id 跨 value 合并去重。

## 协议

### 新事件 `toolProgress`

`SseResponseEventEnum.toolProgress`（`runtime/constants.ts`）。payload：

```jsonc
{ "toolProgress": {
    "parentId": "call_abc",   // 归属工具调用 id（子代理卡片）
    "kind": "reasoning",      // reasoning|text|toolCall|toolParams|toolResponse|error
    "id": "call_xyz",         // 子步骤 id（tool 系列 = 内部 call.id）
    "reasoning": "增量", "text": "增量",
    "tool": { "id": "...", "toolName": "...", "toolAvatar": "...",
              "functionName": "...", "params": "", "response": "" }
} }
```

**不复用 answer/toolCall 事件名的理由**：`dispatch/utils/index.ts:79-83` 对 `detail=false` 只放行 answer/fastAnswer，子代理正文走 answer 会污染 v1 OpenAI 兼容回复；复用 toolCall 会让未升级前端把子工具渲染成主级卡片。新事件名对旧消费者天然静默（FastGPT `fetch.ts:225-231` 的 `default: throw` 被外层 `catch{//NOOP}` 吞掉；ch-ai if-else 链丢弃；outLink 只认 answer/fastAnswer）。parentId 必须放 data 内——writer 只解构 `{id,stepId,event,data}`。

### 落库字段 `childProcess`

`ToolModuleResponseItemSchema.childProcess: z.array(z.any()).nullish()`，TS 标注 `AIChatItemValueItemType[]`（`Omit<z.infer<…>,'childProcess'> & {…}`）。递归用 `z.any()` 沿用 `interactive/type.ts` 惯例。

**子代理标记 = childProcess 字段存在**（SSE toolCall 即带 `childProcess: []`），因此不改 `adapt.ts` 工具项构造与 `getToolInfo` 签名。

### 共享纯函数 `packages/global/core/chat/toolProgress.ts`

全部不可变风格（Vue 响应式 + 两端语义一致）：`findToolById`（递归、深度上限 5）、`applyToolProgress`（定位 parentId 含嵌套，未命中建占位）、`compactChildProcess`（限步 50 保留尾部 / text·reasoning 1000+1000 / 工具 response 500+500，hideInUI 不截）、`summarizeChildProcess`（返回 `{stage,toolName,done,total}` 素材，**文案由消费端组装，保持本包 i18n 中立**）、`mergeSubAgentToolItems`（仅带 childProcess 的工具按 id 合并，**子步骤按 id 去重取最新态**，保留首现位置/顺序/type，不跨记录）。

ch-ai 持同构副本 `src/utils/tool-progress.js`（改动需同步）。

## 发射点分类处置（toolCall.ts 全部 11 处）

| 事件 | progress 模式 |
| --- | --- |
| answer(reasoning) | 改道 `kind:'reasoning'`（保留 aiChatReasoning 开关） |
| answer(text) | 改道 `kind:'text'`，**不计 streamTracker** |
| planStatus / plan | **抑制**（子代理模板暴露 useAgentPlan，否则污染主计划卡；activePlan 内部逻辑不变） |
| toolCall / toolParams / toolResponse | 改道对应 kind（绕过 isResponseAnswerText 门控） |
| fastAnswer+isFinal（directOutput 补推，正常轮与 resume 轮各一处） | **保持不改道**，成品仍进主答复 |
| confirm resume toolResponse | 改道 `kind:'toolResponse'` |

另：`ai/tool/index.ts` **三处**错误返回（无可用工具 / 循环 error / catch）补 `kind:'error'`。
不改道：`tools/answer.ts`（子代理内 answerNode 直出，计 tracker → 父不补推，无重复）、`child/runApp.ts:93-99`（塞 `\n`，既有行为）。

## 实现落点

### FastGPT
- `runtime/type.ts` `ChatDispatchProps` 加 `toolProgressParentId` + `toolProgressSink`。贯通链已验证：`dispatch/index.ts:309-321 {...data}` → `:514 this.data=data` → `:988-1002 {...this.data}`。
- `toolCall.ts`：`isSubAgentLoop = !!parentId && props.node?.flowNodeType===subAgent`（**必须可选链**，存量 buildProps 无 node）；`canShowCard = isResponseAnswerText || !!parentId`；`emitProgress` = `activeSink.consume` + writer 发新事件。
- **sink 不包裹 writer**（保住既有 4 处 writer 身份断言；且那些用例被调工具是 skill，严格 gate 后本就不受影响）。
- **收集器只在最外层建**（`!toolProgressParentId`）：内层 assistantResponses 经 `adapt.ts:251-265` 往返只留 id/type/function，挂内层会丢；内层沿用 props 传下来的 sink（`childProgressProps` 仅在 ownSink 存在时覆写）。
- gate：被调工具 `flowNodeType===subAgent` **且 canShowCard**，否则不挂 parentId（防主节点静默时占位项凭空造卡）。
- 落库：`attachChildProcess` 在 GPTMessages2Chats 之后按 call.id 挂 `compactChildProcess(entry.childProcess)`；**resume 轮无锚点时合成同 id 工具项追加**（依据：`agentCall/index.ts:201` 只 push toolAssistantMessages；`saveChat.ts:1077` 追加语义）。
- call.id 关联键已验证：`request.ts:462-471` 同一 call 对象既进 toolCalls 又回调 onToolCall，兜底 `getNanoid(6)` 两侧同值；`dsmlCall.ts:235-250` mergeToolCalls 只追加不改写。
- `dispatch/utils/index.ts` statusEvent 表加 toolProgress（跟随 showRunningStatus），**不加入 notDetailEvent**。注：`showNodeStatus = true` 是默认参数，鉴权未返回该字段时落默认值 → ch-ai 的 token/cookie 路径不会被过滤。
- CITE：`global/core/chat/utils.ts` `removeAIResponseCite` 加可选 depth 参数并下钻 tools/tool 的 childProcess，gate 在 childProcess 存在，其它路径逐字不变。

### ch-ai
- `utils/const.js` 补枚举；`utils/fetch.js` 把 toolProgress 并入 tool* 分支（队列原样透传字段）。
- `hooks/chat/useChat.js`：解构 `toolProgress`；分支 = `mergeSubAgentToolItems(applyToolProgress(item.value, p))`，**不依赖 lastValue、不新增顶层 value**；历史还原管道 `mergeSubAgentToolItems(normalizeReportValues(...))`。
- `AIProcessFold.vue`：新增 `embedded/active/cardFinished/depth` props；embedded 隐藏头部、恒展开、`isGenerating=active`、**绕过 isLastChild/isGenerating 两个 watch 与 resetChatScroll**；`toolsOf` 在 embedded 过滤 hideInUI；`rowPreview` 对子代理改用摘要（"正在调用 X（已完成 N 步）"/"共 N 步"）；详情块 `canEmbed` 时渲染自引用 `<AIProcessFold embedded>`（深度上限 5）并**隐藏"结果"块**（避免与正文步骤同文重复），保留参数块；`detailTouched` + `runningSubAgentKeys` watch 实现运行中自动展开/收口自动收起；`settled` 让未完成子步骤显示中性终止图标而非永久转圈。
- `SmartQueryToolCard.vue`：`progressActivity` watch 在有进度活动时续期 90s 超时。

**ch-ai 关键修正**：折叠开启时子代理走 `AIProcessFold` 步骤行（`AIContentCard.vue:64-69` + `process-fold.js:39-73`，`bodyStart=lastAnchor+1`），**不是** SmartQueryToolCard；后者仅在 `isSmartQueryTool` 时于详情块内出现且 `show-animation=false` → 90s 超时不触发。超时误报只发生在折叠关闭的应用（智能问数/评查）经 `RenderTool.vue:100-105`，或工具落进正文区的边缘情形。故 `RenderTool.vue` compact 判定、`process-fold.js` 锚点/计数、`ChatHistory/index.vue` 历史分组均无需改。

## 影响面核查（已验证）

主节点循环零影响（parentId 未设全短路）；主节点静默时不造卡（canShowCard gate）；v1/v2 OpenAI 兼容输出零影响；FastGPT 自带页零渲染回归（子代理 reasoning 不再进主思考区属决策 2 预期）；directOutput 补推不改道且 progress 正文不计 tracker；子代理内 answerNode 无重复；own-edge/resume 工具边未碰；user_confirm 仍冒泡到根；落库字段经 merge/reorder/transformPreview/compactPlan/Mongo Mixed 全链存活；outLink 整项过滤随卡片消失；断线续传自动覆盖（writeStreamChunk 统一镜像）；嵌套由最外层收集器递归归属；无枚举穷举结构、openapi 无聊天工具项 schema 重定义。

### 已知边界
- 子代理内 answerNode 直出进主答复、不进卡片。
- 子代理调应用工具时向主 answer 塞 `\n`（既有行为）。
- 子代理 plan 被抑制，不展示计划卡。
- 非子代理的慢工具（插件/HTTP/子应用）无进度。
- resume 落库为同 id 两条，由 ch-ai 合并；FastGPT 自带页会看到两张卡（不改自带 UI 的既定代价）。
- 嵌套渲染深度上限 5。
- 挂起轮之前的步骤不跨请求前置合并（靠前端按 id 合并两轮达成连续）。

## 测试与结果

| 测试 | 位置 | 结果 |
| --- | --- | --- |
| 纯函数 28 例（合并/嵌套/交错/不可变/深度/压缩/摘要/去重） | `packages/global/test/core/chat/toolProgress.test.ts`（新） | 28/28 |
| CITE 下钻 5 例 | `packages/global/test/core/chat/chatUtils.test.ts`（追加） | 62/62（含既有） |
| 发射/gate/落库/嵌套/resume 合成 19 例 | `packages/service/test/.../subAgent.progress.test.ts`（新） | 19/19 |
| 三处错误终态 5 例 | `packages/service/test/.../subAgent.progressError.test.ts`（新） | 5/5 |
| writer 过滤策略 5 例 | `packages/service/test/core/workflow/dispatch/utils.test.ts`（追加） | 76/76（含既有） |
| 真实引擎落库 + user_confirm 挂起续跑双轮 | `projects/app/test/api/core/chat/subAgent.ownEdgeResume.e2e.test.ts`（追加 2 例） | 4/4 |
| 回归：dispatch 全目录 | service | 36 文件 / 589 全绿 |
| 回归：global chat 全目录 | global | 11 文件 / 273 全绿 |
| app 类型门禁 | `npx tsc --noEmit` | exit 0 |
| ch-ai 纯函数断言 18 例 | `/tmp/tp-assert.mjs`（对 `src/utils/tool-progress.js`） | 18/18 |
| ch-ai lint（改动文件） | eslint | 0 error；5 个 v-html warning 为存量（diff 新增 v-html = 0） |
| ch-ai 生产构建 | `npm run build:prod` | 成功 |

**既有断言零修改**：`subAgent.toolCall.test.ts` 全部（含 4 处 writer 身份断言）、`subAgent.dispatch.test.ts:294`、e2e 原两例均原样复跑通过。新增用例放独立文件，未改既有文件断言。

### 与计划的偏差（均为降风险）
1. 压缩放在 `attachChildProcess`（落库挂载点）而非 `filterToolResponseToPreview`——少改一处共享 util，且覆盖合成项。
2. 新增独立测试文件而非扩写既有文件——既有文件零改动。
3. `summarizeChildProcess` 返回 stage 素材而非中文文案——保持 global 包 i18n 中立。
4. **未做 handler 级 SSE 线路 e2e**：mock res 经 `NextAPI` 包装后 stream 分支不写出（workflow 确实执行、记录确实落库），调试成本超出其价值；writer 的 detail/showNodeStatus/streamResponse 门控与 payload 完整性已由 5 个单测直接覆盖。

### 全量门禁结果（2026-12-07，逐包）
| 包 | 结果 | 失败归因 |
| --- | --- | --- |
| global | 70 文件 / **1655 全绿** | — |
| service | 98 文件 / **1928 通过** / 26 跳过 / 2 失败 | ① `common/file/utils.test.ts clearDirFiles`：Node24 移除 `rmdirSync recursive`（既有基线）② `common/secret/aes256gcm.test.ts` 篡改密文用例：把首字节改成 `ff`，原字节本就是 `ff` 时篡改为空操作（1/256 固有 flaky）；**复跑两次均 22/22 通过**。该源文件仅依赖 Node `crypto` 与 `./constants`，与本次改动零依赖 |
| app | 71 文件 / **614 通过** / 1 失败 | `web/common/api/request.test.ts` zustand localStorage mock（既有基线） |

**结论：零回归。** 三个失败全部为既有环境/固有问题，与本次改动无依赖关系。

### 门禁补充核实
- **根 `pnpm test` 不可用**：`test:workspace` 过滤 `@fastgpt/admin`，本 fork workspace 无该包 → turbo 直接报 "No package found"。属既有基础设施问题，按约束未改 CI 配置；改用 `pnpm test:global` / `test:service` / `test:app` 逐包全量。
- **service tsc**：351 错 vs 基线 347，增量 4 条全部来自两个新测试文件的 `TS2307 @fastgpt/service 自引用`（与既有兄弟测试文件同类同因）。**源码文件零新增错误**；非 test 报错仅 2 条既有 `TS7017 globalThis`。
- **ch-ai SFC 递归自引用已在生产产物中证实**：编译为 `resolveComponent("AIProcessFold", true)`（第二参 true = maybeSelfReference）+ 组件 `__name:"AIProcessFold"`，未被 unplugin-vue-components 自动导入覆盖；`embedded` 头部抑制分支亦正确编译。
- **ch-ai 鉴权不会过滤新事件**：`getWorkflowResponseWrite` 的 `showNodeStatus = true` 是默认参数，`authHeaderRequest` 未返回 showRunningStatus 时落默认值 → token/cookie 路径放行。

### 尚未验证（不得声称已完成）
- **P5 浏览器联调全部 14 项**：本地隔离栈已拆、浏览器通道受限且需用户登录交接，未执行。ch-ai 侧 UI 仅通过构建 + 纯函数断言 + 产物核对 + 代码复核，**未经浏览器实测**。
- **handler 级 SSE 线路 e2e 未做成**：mock res 经 `NextAPI` 包装后 stream 分支不写出（workflow 确实执行、记录确实落库），已移除该用例；writer 门控与 payload 完整性由 5 个单测直接覆盖。

## TODO

- [x] P1 协议与纯函数
- [x] P2 后端发射（含 plan 抑制、三处错误终态）
- [x] P3 后端落库（含 resume 合成、CITE 下钻）
- [x] P4 ch-ai 接入（lint + build + 18 条断言）
- [ ] P5 浏览器联调 14 项（需用户安排环境与登录；**唯一未完成项**）
- [x] P6 全量门禁（零回归）+ 文档回填（本文、sub-agent-node.md 交叉链接、chat.mdx / chat.en.mdx 各 2 处事件说明）