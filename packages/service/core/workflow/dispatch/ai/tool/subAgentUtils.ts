import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import type { ChatCompletionMessageParam } from '@fastgpt/global/core/ai/llm/type';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import { parseJsonArgs } from '../../../../ai/utils';
import type { ToolNodeItemType } from './type';

export const buildToolPoolCatalog = (hiddenPool: ToolNodeItemType[]): string => {
  if (hiddenPool.length === 0) return '';

  const lines = hiddenPool.map((t) => {
    const intro = (t.toolDescription || t.intro || '').replace(/\s+/g, ' ').slice(0, 80);
    return `- 名称: ${t.name} | id: ${t.nodeId} | 简介: ${intro}`;
  });

  return `## 工具池目录（委派参考）
子代理仅使用其自身连线的工具。目录中的工具当前不可被你直接调用，也不能追加给子代理：需在画布中挂到对应子代理的工具边，或开启"对主节点可见"后直调。已直接出现在你工具列表中的工具（含声明直出的成品工具）可直接调用，成品工具调用后用户将直接收到其原文段落；调用后判断任务是否完成，未完成继续调用其他工具，收尾前空一行且不复述成品段落，无需开场白。

${lines.join('\n')}

### 委派指引
1. userChatInput：完整、自包含的任务描述（子代理看不到本对话历史，需写清背景、输入与期望输出）。
2. systemPrompt：可选，为本次调用特化子代理的角色与输出格式；不填则使用子代理的静态人设。
3. directOutput：仅当工具输出即成品（如固定格式的工作流回复）时填 true，用户将直接收到原文段落且不再经过你总结；调用后判断任务是否完成，未完成可继续调用其他工具；信息收集/多步任务一律 false（默认），由你整合后回答。
示例：用户问"出差打车费怎么报销" → 调用财务子代理（其自身边已挂财务工具），userChatInput="用户询问出差打车费报销流程，请给出步骤与政策依据"，directOutput=false。
4. 子代理的答复会作为工具响应返回给你，由你整合后回复用户；不要替子代理重复执行其工具。`;
};

export const splitPoolForLLM = (
  toolNodes: ToolNodeItemType[],
  poolMode: boolean
): { llmToolNodes: ToolNodeItemType[]; catalog: string } => {
  const subAgents = toolNodes.filter((t) => t.flowNodeType === FlowNodeTypeEnum.subAgent);
  const active = poolMode && subAgents.length > 0;
  if (!active) return { llmToolNodes: toolNodes, catalog: '' };

  const isVisible = (t: ToolNodeItemType) =>
    t.flowNodeType === FlowNodeTypeEnum.subAgent || t.visibleToMain === true;
  const visible = toolNodes.filter(isVisible);
  const hidden = toolNodes.filter((t) => !isVisible(t));
  return { llmToolNodes: visible, catalog: buildToolPoolCatalog(hidden) };
};

export const restoreToolStartParams = (
  memoryRequestMessages: ChatCompletionMessageParam[],
  toolCallId: string,
  entryNodeIds: string[]
): Record<string, any> | undefined => {
  for (const m of memoryRequestMessages) {
    if (m.role !== 'assistant' || !m.tool_calls) continue;
    const call = m.tool_calls.find((tc) => tc.id === toolCallId);
    if (!call) continue;
    if (!entryNodeIds.includes(call.function.name)) return undefined;
    return parseJsonArgs(call.function.arguments);
  }
  return undefined;
};

export const readDirectOutput = (
  runtimeNode: RuntimeNodeItemType | undefined,
  startParams: Record<string, any> | undefined
): boolean => {
  const fromParams = startParams?.[NodeInputKeyEnum.directOutput];
  if (typeof fromParams === 'boolean') return fromParams;
  const fromNode = runtimeNode?.inputs.find((i) => i.key === NodeInputKeyEnum.directOutput)?.value;
  return fromNode === true;
};
