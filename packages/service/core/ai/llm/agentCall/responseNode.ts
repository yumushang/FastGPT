import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { i18nT } from '../../../../../web/i18n/utils';
import type { AgentLLMRequestRecord } from './index';

/**
 * 把一次 LLM 请求记录转成节点响应（完整响应的调用链子节点）。
 * 挂在 Agent / 工具调用节点的子响应数组里，可展开看到每次请求的模型、耗时、tokens、思考与输出。
 */
export const buildLLMRequestResponseNode = (
  record: AgentLLMRequestRecord
): ChatHistoryItemResType => {
  return {
    nodeId: getNanoid(6),
    id: record.requestId || getNanoid(6),
    moduleType: FlowNodeTypeEnum.chatNode,
    moduleName: i18nT('chat:llm_request_node'),
    moduleLogo: 'core/workflow/template/aiChat',
    model: record.model,
    runningTime: record.runningTime,
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    totalPoints: record.totalPoints,
    ...(record.finishReason ? { finishReason: record.finishReason } : {}),
    ...(record.requestId ? { llmRequestIds: [record.requestId] } : {}),
    ...(record.reasoningText ? { reasoningText: record.reasoningText } : {}),
    ...(record.answerText ? { textOutput: record.answerText } : {}),
    ...(record.error ? { errorText: getErrText(record.error) } : {})
  };
};
