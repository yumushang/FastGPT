# FastGPT 日志同步 ch-ai 修改（协议标签不直显 + 完整响应调用链）

> 状态：需求已与用户确认（2026-12-31），开发中。

## 1. 背景

AI 文书标签协议（`<wenshu>` 与 `<field>`）与长报告文档写入标签协议（`<doc>`）已在 ch-ai 落地展示：
- ch-ai 的 `RenderText`：正文里的 `<wenshu>` 标签不直显（文书卡片由记录级渲染）；
  `<doc>` 标签渲染为 `RenderDoc` 折叠卡片（摘要 + 预览正文）。
- ch-ai 的 `stripFlowTags`：复制、朗读、摘要等纯文本出口统一去掉 `<doc>` 与 `<wenshu>` 标签。

FastGPT 的日志详情（后台「日志」→ 对话记录，`DetailLogsModal` 里的 `ChatBox`）仍在直接渲染这些协议标签：
- 对话消息正文、过程区「说明」文本里能看到 `<doc op="replace" block="…">…</doc>` 原文；
- 复制/朗读同样带标签。

同时，日志里「完整响应」弹窗（`WholeResponseModal`）对「工具调用」节点只显示「流程开始 + 工具调用」两项：
- `toolCall` 节点内部调用了 `runAgentCall`，但每次 LLM 请求没有作为子响应记录；
- 上下文压缩（`onCompressContext`）、文档工具调用也没有进入调用链；
- 只有工具子流程（`flowResponse`）会进 `toolDetail`，模型直接输出标签的轮次里 `toolDetail` 为空，链路是空的。

## 2. 需求（已确认）

1. **FastGPT 日志的对话消息**同步 ch-ai 的修改：
   - 协议标签（`<wenshu>`、`<doc>`）不直显；
   - 复制、朗读等纯文本出口同步去掉标签。
2. **完整响应弹窗**更好地反映调用链：把 Agent / 工具调用节点内部的每次 LLM 请求、工具调用、上下文压缩等子响应，作为可展开的链路节点列出。

不做的内容：
- 不同步 ch-ai 的思考折叠样式（已思考/说明/工具时间线），仅保持现有折叠；
- 完整响应弹窗里的原始字段（如 LLM 请求详情、文本输出原文）保持原样，不做标签替换。

## 3. 方案

### 3.1 对话消息协议标签不直显（FastGPT 前端）

1. **解析工具** `projects/app/src/components/core/chat/utils/flowTags.ts`（移植 ch-ai `doc-tag.js` / `wenshu-tag.js` 为 TS）：
   - `<doc>`：`splitDocSegments`、`stripDocTags`、`describeDocTag`、`describeDocCard`；
   - `<wenshu>`：`splitWenshuSegments`、`stripFieldTags`、`stripWenshuTags`、`pendingWenshuPrefixLength`；
   - 组合：`splitFlowSegments`（先按 `<wenshu>` 拆，再对文字段按 `<doc>` 拆）、`stripFlowTags`。
   - 语义与 ch-ai 完全一致（单双引号/无引号属性、自闭合、实体转义、代码块围栏、未闭合标签、`<doc>` 需合法 `op`）。
2. **渲染组件** `projects/app/src/components/core/chat/components/FlowTagText.tsx`：
   - 无标签时行为与原来的 `<Markdown source={text} />` 完全一致；
   - 文字段照常走 `Markdown`（保留 `showAnimation` / `chatAuthData` / `onOpenCiteModal` / `isDisabled`）；
   - `<doc>` 段渲染为折叠卡片（标题 `describeDocCard`，可展开预览正文，未闭合显示「生成中…」）；
   - `<wenshu>` 段渲染为折叠卡片（标题「AI文书 · {name}」，可展开预览正文，预览前用 `stripFieldTags` 去掉 `<field>` 标签保留值）；
   - 流式时（`showAnimation`）：暂扣尾部半截 `<wenshu` 前缀（与 ch-ai 一致）。
3. **接入位置**：
   - `AIResponseBox.tsx` 的 `RenderText` 用 `FlowTagText` 替换 `Markdown`（覆盖正文与过程区文本）；
   - `ChatController.tsx` 的 `chatText`（复制 + TTS）用 `stripFlowTags`；
   - `ChatItem.tsx` 底部悬浮复制用 `stripFlowTags`；
   - `ChatBox/index.tsx` 的自动 TTS 文本与后台反馈 `a` 文本用 `stripFlowTags`。
4. **i18n**：新增标签卡片文案（zh-CN / zh-Hant / en）。
5. **单测**：`projects/app/test/components/core/chat/flowTags.test.ts`，覆盖 ch-ai 现有 doc-tag / wenshu-tag 用例。

### 3.2 完整响应弹窗反映调用链（FastGPT 后端）

1. `runAgentCall`（`packages/service/core/ai/llm/agentCall/index.ts`）：
   - 新增可选回调 `onLLMResponse`；
   - 每轮 `createLLMResponse` 结束后回调：`requestId`、`model`、`runningTime`、`inputTokens`、`outputTokens`、`totalPoints`、`finishReason`、`answerText`、`reasoningText`、`toolCalls`（名称列表）、`error`。
2. 新增 `buildLLMRequestResponseNode`（`packages/service/core/ai/llm/agentCall/responseNode.ts`）：
   - 产出 `ChatHistoryItemResType`：`moduleType: chatNode`、`moduleName: chat:llm_request_node`（「模型请求」）、`moduleLogo: core/workflow/template/aiChat`、`model`、`runningTime`、`inputTokens/outputTokens/totalPoints`、`finishReason`、`llmRequestIds: [requestId]`、`reasoningText`、`textOutput`、`errorText`。
3. `toolCall.ts`（「工具调用」节点，截图对应的节点）：
   - 新增调用链数组 `callChainResponses`，按时间顺序收集：
     - 每次 LLM 请求节点（`onLLMResponse`）；
     - 上下文压缩节点（`onCompressContext`，`compress_llm_messages`，含模型与 tokens、耗时）；
     - 工具子流程响应（`flowResponse.flowResponses` 的 3 处 push）；
     - 文档工具调用节点（`isDocumentCall` 分支，`toolInput` 用参数摘要、`toolRes` 用返回摘要，耗时按调用计时）。
   - `runToolCall` 返回 `toolDetailResponses: callChainResponses`；`tool/index.ts` 组装 `nodeResponse.toolDetail` 时优先用它。
4. `master/call.ts`（Agent 节点主调用）：
   - 传 `onLLMResponse`，把每次 LLM 请求节点 push 进 `childrenResponses`（与已有压缩节点、工具节点同数组，顺序即时间顺序）。
5. 完整响应弹窗本身已支持 `toolDetail` / `childrenResponses` 子节点展开（`SideTabItem`），无需改 UI。
6. **单测**：
   - `runAgentCall` 回调记录（新增用例或扩展现有 agentCall 测试）；
   - `buildLLMRequestResponseNode` 字段与模块名。

## 4. 文件清单

| 文件 | 动作 |
| --- | --- |
| `projects/app/src/components/core/chat/utils/flowTags.ts` | 新增 |
| `projects/app/src/components/core/chat/components/FlowTagText.tsx` | 新增 |
| `projects/app/src/components/core/chat/components/AIResponseBox.tsx` | 修改 |
| `projects/app/src/components/core/chat/ChatContainer/ChatBox/components/ChatController.tsx` | 修改 |
| `projects/app/src/components/core/chat/ChatContainer/ChatBox/components/ChatItem.tsx` | 修改 |
| `projects/app/src/components/core/chat/ChatContainer/ChatBox/index.tsx` | 修改 |
| `projects/app/test/components/core/chat/flowTags.test.ts` | 新增 |
| `packages/service/core/ai/llm/agentCall/index.ts` | 修改 |
| `packages/service/core/ai/llm/agentCall/responseNode.ts` | 新增 |
| `packages/service/core/workflow/dispatch/ai/tool/toolCall.ts` | 修改 |
| `packages/service/core/workflow/dispatch/ai/tool/index.ts` | 修改 |
| `packages/service/core/workflow/dispatch/ai/agent/master/call.ts` | 修改 |
| `packages/web/i18n/{zh-CN,zh-Hant,en}/chat.json` | 新增 key |
| `packages/service/test/core/ai/llm/agentCall.llmResponse.test.ts` | 新增 |

## 5. TODO

1. [x] 移植 doc/wenshu 解析工具 + 单测
2. [x] 新增 FlowTagText 组件与 i18n，接入 AIResponseBox
3. [x] 复制 / TTS / 反馈文本出口去掉标签
4. [x] runAgentCall 记录每次 LLM 请求 + 节点构造工具
5. [x] toolCall.ts / tool/index.ts 接入调用链（LLM 请求、压缩、文档工具）
6. [x] master/call.ts 接入 LLM 请求子节点
7. [x] 局部测试（app flowTags 单测、service agentCall / toolCall 相关测试）；service 全量 2303 passed / 26 skipped，app 组件与工具单测 177 passed，app `tsc --noEmit` 无错误

## 6. 实现记录

- `FlowTagText` 挂在 `AIResponseBox` 的 `RenderText`，正文与过程区「说明」文本都经过标签拆分；`<wenshu>` 卡片预览 create 用 `stripFieldTags` 保留文书文字、update 用字段列表「参数名：值」。
- 「工具调用」节点（`toolCall` 节点）的 `toolDetail` 改为 `callChainResponses`：按时间顺序包含 上下文压缩节点、每次 LLM 请求节点、工具子流程响应、plan 工具节点、文档工具调用节点（`toolInput: { summary }`、`toolRes: 摘要`）。
- Agent 节点（`master/call.ts`）的 `childrenResponses` 同步加入每次 LLM 请求节点。
- 完整响应弹窗无需改 UI：`toolDetail` / `childrenResponses` 已支持树形展开。

