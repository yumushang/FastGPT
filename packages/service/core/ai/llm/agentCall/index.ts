import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
  ChatCompletionMessageToolCall,
  CompletionFinishReason
} from '@fastgpt/global/core/ai/llm/type';
import { ChatCompletionRequestMessageRoleEnum } from '@fastgpt/global/core/ai/constants';
import type {
  ToolCallChildrenInteractive,
  WorkflowInteractiveResponseType
} from '@fastgpt/global/core/workflow/template/system/interactive/type';
import type { CreateLLMResponseProps, ResponseEvents } from '../request';
import { createLLMResponse } from '../request';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import { compressRequestMessages, compressToolResponse } from '../compress';
import { filterGPTMessageByMaxContext } from '../utils';
import { getLLMModel } from '../../model';
import { filterEmptyAssistantMessages } from './utils';
import { countGptMessagesTokens } from '../../../../common/string/tiktoken/index';
import { formatModelChars2Points } from '../../../../support/wallet/usage/utils';
import { i18nT } from '../../../../../web/i18n/utils';
import { getLogger, LogCategories } from '../../../../common/logger';

const logger = getLogger(LogCategories.MODULE.AI.AGENT);

/** 单次 LLM 请求记录（用于完整响应里展示 Agent 内部调用链） */
export type AgentLLMRequestRecord = {
  requestId: string;
  model: string;
  runningTime: number;
  inputTokens: number;
  outputTokens: number;
  totalPoints: number;
  finishReason?: CompletionFinishReason;
  answerText?: string;
  reasoningText?: string;
  toolCalls?: { id: string; name: string }[];
  error?: any;
};

type RunAgentCallProps = {
  maxRunAgentTimes: number;
  compressTaskDescription?: string;

  body: CreateLLMResponseProps['body'] & {
    tools: ChatCompletionTool[];

    temperature?: number;
    top_p?: number;
    stream?: boolean;
  };

  usagePush: (usages: ChatNodeUsageType[]) => void;
  isAborted: CreateLLMResponseProps['isAborted'];
  userKey?: CreateLLMResponseProps['userKey'];

  childrenInteractiveParams?: ToolCallChildrenInteractive['params'];
  // 控制工具（如 plan）：纯控制工具轮不计入连续工具调用强制回答计数
  controlToolNames?: string[];
  // LLM 压缩后回调
  onCompressContext?: (usage: {
    modelName: string;
    inputTokens?: number;
    outputTokens?: number;
    totalPoints: number;
    seconds: number;
  }) => void;
  // 每次 LLM 请求结束后回调（供完整响应记录调用链）
  onLLMResponse?: (record: AgentLLMRequestRecord) => void;
  // 工具压缩后回调
  onToolCompress?: (e: {
    call: ChatCompletionMessageToolCall;
    response: string;
    usage: {
      inputTokens: number;
      outputTokens: number;
      totalPoints: number;
    };
  }) => void;
  // 处理交互工具
  handleInteractiveTool: (e: ToolCallChildrenInteractive['params']) => Promise<{
    response: string;
    assistantMessages: ChatCompletionMessageParam[];
    usages: ChatNodeUsageType[];
    interactive?: WorkflowInteractiveResponseType;
    stop?: boolean;
    terminalResponse?: string;
  }>;
  // 工具执行仍使用原参数，仅缩减发回模型和写入历史的调用副本。
  compactToolCall?: (call: ChatCompletionMessageToolCall) => ChatCompletionMessageToolCall;
  // 处理工具响应
  handleToolResponse: (e: {
    call: ChatCompletionMessageToolCall;
    messages: ChatCompletionMessageParam[];
  }) => Promise<{
    response: string;
    assistantMessages: ChatCompletionMessageParam[];
    usages: ChatNodeUsageType[];
    interactive?: WorkflowInteractiveResponseType;
    stop?: boolean;
    terminalResponse?: string;
  }>;
} & ResponseEvents;

type RunAgentResponse = {
  requestIds: string[];
  error?: any;
  completeMessages: ChatCompletionMessageParam[]; // Step request complete messages
  assistantMessages: ChatCompletionMessageParam[]; // Step assistant response messages
  interactiveResponse?: ToolCallChildrenInteractive;
  terminalResponse?: string;

  // Usage
  model: string;
  inputTokens: number;
  outputTokens: number;
  llmTotalPoints: number; // 每次 LLM 调用单独计价后的累计价格（用于梯度计费）
  compressInputTokens: number;
  compressOutputTokens: number;
  childrenUsages: ChatNodeUsageType[];

  finish_reason: CompletionFinishReason | undefined;
};

/* 
  一个循环进行工具调用的 LLM 请求封装。

  AssistantMessages 组成：
  1. 调用 AI 时生成的 messages
  2. tool 内部调用产生的 messages
  3. tool 响应的值，role=tool，content=tool response

  RequestMessages 为模型请求的消息，组成:
  1. 历史对话记录
  2. 调用 AI 时生成的 messages
  3. tool 响应的值，role=tool，content=tool response

  memoryRequestMessages 为上一轮中断时，requestMessages 的内容
*/
export const runAgentCall = async ({
  maxRunAgentTimes,
  body: { model, messages, max_tokens, tools, ...body },

  userKey,
  usagePush,
  isAborted,

  onCompressContext,
  onLLMResponse,
  childrenInteractiveParams,
  controlToolNames,
  compactToolCall,
  handleInteractiveTool,
  handleToolResponse,
  onToolCompress,

  onReasoning,
  onStreaming,
  onToolCall,
  onToolParam
}: RunAgentCallProps): Promise<RunAgentResponse> => {
  const modelData = getLLMModel(model);

  let runTimes = 0;
  let interactiveResponse: ToolCallChildrenInteractive | undefined;

  // Init messages
  // 本轮产生的 assistantMessages，包括 tool 内产生的
  const assistantMessages: ChatCompletionMessageParam[] = [];
  // 多轮运行时候的请求 messages
  let requestMessages = (
    await filterGPTMessageByMaxContext({
      messages,
      maxContext: modelData.maxContext - 8000 // 始终预留 8000 个 token 响应空间。
    })
  ).map((item) => {
    if (item.role === 'assistant' && item.tool_calls) {
      return {
        ...item,
        tool_calls: item.tool_calls.map((tool) => ({
          id: tool.id,
          type: tool.type,
          function: tool.function
        }))
      };
    }
    return item;
  });

  let inputTokens: number = 0;
  let outputTokens: number = 0;
  let llmTotalPoints: number = 0; // 每次 LLM 调用单独计价后累加，避免梯度计费错误
  let compressInputTokens = 0;
  let compressOutputTokens = 0;
  let finish_reason: CompletionFinishReason | undefined;
  let requestError: any;
  let terminalResponse: string | undefined;
  const childrenUsages: ChatNodeUsageType[] = [];

  // 处理 tool 里的交互
  if (childrenInteractiveParams) {
    const {
      response,
      assistantMessages: toolAssistantMessages,
      usages,
      interactive,
      stop,
      terminalResponse: resumeTerminalResponse
    } = await handleInteractiveTool(childrenInteractiveParams);

    // 将 requestMessages 复原成上一轮中断时的内容，并附上 tool response
    requestMessages = childrenInteractiveParams.toolParams.memoryRequestMessages.map((item) =>
      item.role === 'tool' && item.tool_call_id === childrenInteractiveParams.toolParams.toolCallId
        ? {
            ...item,
            content: response
          }
        : item
    );

    // 只需要推送本轮产生的 assistantMessages
    assistantMessages.push(...filterEmptyAssistantMessages(toolAssistantMessages));
    childrenUsages.push(...usages);
    usagePush?.(usages);

    // 相同 tool 触发了多次交互, 调用的 toolId 认为是相同的
    if (interactive) {
      // console.dir(interactive, { depth: null });
      interactiveResponse = {
        type: 'toolChildrenInteractive',
        params: {
          childrenResponse: interactive,
          toolParams: {
            memoryRequestMessages: requestMessages,
            toolCallId: childrenInteractiveParams.toolParams.toolCallId
          }
        }
      };
    }

    if (interactiveResponse || stop) {
      return {
        requestIds: [],
        model: modelData.model,
        inputTokens: 0,
        outputTokens: 0,
        llmTotalPoints: 0,
        compressInputTokens: 0,
        compressOutputTokens: 0,
        childrenUsages,
        completeMessages: requestMessages,
        assistantMessages,
        interactiveResponse,
        terminalResponse: resumeTerminalResponse,
        finish_reason: 'stop'
      };
    }

    // 正常完成该工具的响应，继续进行工具调用；resume 续跑不丢挂起前已产生的直出段
    if (resumeTerminalResponse !== undefined) {
      terminalResponse = resumeTerminalResponse;
    }
  }

  // 自循环运行
  const requestIds: string[] = [];
  let consecutiveRequestToolTimes = 0; // 连续多次工具调用后会强制回答，避免模型自身死循环。
  while (runTimes < maxRunAgentTimes) {
    // TODO: 费用检测

    runTimes++;

    // 1. Compress request messages
    const compressStartTime = Date.now();
    const result = await compressRequestMessages({
      checkIsStopping: isAborted,
      messages: requestMessages,
      model: modelData,
      userKey
    });
    requestMessages = result.messages;
    if (result.usage) {
      compressInputTokens += result.usage.inputTokens || 0;
      compressOutputTokens += result.usage.outputTokens || 0;
      childrenUsages.push(result.usage);
      usagePush?.([result.usage]);
      onCompressContext?.({
        modelName: modelData.name,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        totalPoints: result.usage.totalPoints,
        seconds: +((Date.now() - compressStartTime) / 1000).toFixed(2)
      });
    }

    // 2. Request LLM
    const requestStartTime = Date.now();
    // 已有直出段落时，收尾正文与末段之间补空行（流式首块前推送，历史 content 同前缀）
    let roundStreamPrefixed = false;
    let {
      requestId,
      answerText: answer,
      reasoningText: reasoning = '',
      toolCalls = [],
      usage,
      responseEmptyTip,
      assistantMessage: llmAssistantMessage,
      finish_reason: finishReason,
      error
    } = await createLLMResponse({
      throwError: false,
      body: {
        ...body,
        max_tokens,
        model,
        messages: requestMessages,
        tool_choice: consecutiveRequestToolTimes > 5 ? 'none' : 'auto',
        toolCallMode: modelData.toolChoice ? 'toolChoice' : 'prompt',
        tools,
        parallel_tool_calls: true
      },
      userKey,
      isAborted,
      onReasoning,
      onStreaming: (e) => {
        if (!roundStreamPrefixed && terminalResponse !== undefined) {
          roundStreamPrefixed = true;
          onStreaming?.({ text: '\n\n' });
        }
        onStreaming?.(e);
      },
      onToolCall,
      onToolParam
    });
    if (answer && terminalResponse !== undefined) {
      answer = `\n\n${answer}`;
      if (llmAssistantMessage && typeof llmAssistantMessage.content === 'string') {
        llmAssistantMessage.content = `\n\n${llmAssistantMessage.content}`;
      }
    }

    finish_reason = finishReason;
    requestError = error;
    requestIds.push(requestId);

    // 单次 LLM 请求记录（完整响应调用链 / 计费）
    const requestInputTokens = usage?.inputTokens ?? 0;
    const requestOutputTokens = usage?.outputTokens ?? 0;
    const requestTotalPoints = userKey
      ? 0
      : formatModelChars2Points({
          model: modelData,
          inputTokens: requestInputTokens,
          outputTokens: requestOutputTokens
        }).totalPoints;
    onLLMResponse?.({
      requestId,
      model: modelData.name,
      runningTime: +((Date.now() - requestStartTime) / 1000).toFixed(2),
      inputTokens: requestInputTokens,
      outputTokens: requestOutputTokens,
      totalPoints: requestTotalPoints,
      finishReason,
      answerText: answer,
      reasoningText: reasoning,
      toolCalls: toolCalls.map((tool) => ({
        id: tool.id,
        name: tool.function?.name || ''
      })),
      error: requestError
    });

    if (requestError) {
      break;
    }
    if (responseEmptyTip) {
      return Promise.reject(responseEmptyTip);
    }
    if (
      (finishReason === 'tool_calls' || finishReason === 'function_call') &&
      toolCalls.length === 0 &&
      !answer &&
      !isAborted?.()
    ) {
      logger.warn('[Agent] tool_calls finish_reason but empty toolCalls', {
        requestId,
        model: modelData.model,
        finishReason
      });
      return Promise.reject(i18nT('chat:LLM_tool_call_response_empty'));
    }
    if (toolCalls.length) {
      const pureControlTurn =
        !!controlToolNames?.length &&
        toolCalls.every((call) => controlToolNames.includes(call.function.name));
      if (!pureControlTurn) consecutiveRequestToolTimes++;
    }
    if (answer) {
      consecutiveRequestToolTimes = 0;
    }

    // Record usage
    inputTokens += requestInputTokens;
    outputTokens += requestOutputTokens;
    llmTotalPoints += requestTotalPoints; // 每次调用单独计价后累加，保证梯度计费正确

    usagePush?.([
      {
        moduleName: i18nT('account_usage:agent_call'),
        model: modelData.name,
        totalPoints: requestTotalPoints,
        inputTokens: requestInputTokens,
        outputTokens: requestOutputTokens
      }
    ]);

    // 3. 更新 messages
    const cloneRequestMessages = requestMessages.slice();
    // 推送 AI 生成后的 assistantMessages
    if (llmAssistantMessage) {
      const rawToolCalls =
        'tool_calls' in llmAssistantMessage ? llmAssistantMessage.tool_calls : undefined;
      const message =
        compactToolCall && rawToolCalls
          ? { ...llmAssistantMessage, tool_calls: rawToolCalls.map(compactToolCall) }
          : llmAssistantMessage;
      assistantMessages.push(message);
      requestMessages.push(message);
    }

    // 4. Call tools
    let toolCallStep = false;
    for await (const tool of toolCalls) {
      const {
        response,
        assistantMessages: toolAssistantMessages,
        usages: toolUsages,
        interactive,
        stop,
        terminalResponse: toolTerminalResponse
      } = await handleToolResponse({
        call: tool,
        messages: cloneRequestMessages
      });
      if (toolTerminalResponse !== undefined) {
        terminalResponse =
          terminalResponse !== undefined
            ? `${terminalResponse}\n\n${toolTerminalResponse}`
            : toolTerminalResponse;
        // 直出段视同用户可见正文，防长链撞 >5 连续工具轮墙
        consecutiveRequestToolTimes = 0;
      }
      childrenUsages.push(...toolUsages);
      usagePush(toolUsages);

      // 5. Add tool response to messages
      // 获取当前 messages 的 token 数，用于动态调整 tool response 的压缩阈值（防止下一个工具直接打爆上下文）
      const currentMessagesTokens = await countGptMessagesTokens(requestMessages);

      const { compressed: compressed_context, usage: compressionUsage } =
        await compressToolResponse({
          response,
          model: modelData,
          currentMessagesTokens,
          toolLength: toolCalls.length,
          reservedTokens: 8000, // 预留 8k tokens 给输出
          userKey
        });
      if (compressionUsage) {
        childrenUsages.push(compressionUsage);
        usagePush?.([compressionUsage]);
        onToolCompress?.({
          call: tool,
          response: compressed_context,
          usage: {
            inputTokens: compressionUsage.inputTokens!,
            outputTokens: compressionUsage.outputTokens!,
            totalPoints: compressionUsage.totalPoints!
          }
        });
      }

      const toolMessage: ChatCompletionMessageParam = {
        tool_call_id: tool.id,
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        content: compressed_context
      };
      assistantMessages.push(toolMessage);
      requestMessages.push(toolMessage);
      assistantMessages.push(...filterEmptyAssistantMessages(toolAssistantMessages)); // 因为 toolAssistantMessages 也需要记录成 AI 响应，所以这里需要推送。

      if (interactive) {
        interactiveResponse = {
          type: 'toolChildrenInteractive',
          params: {
            childrenResponse: interactive,
            toolParams: {
              memoryRequestMessages: [],
              toolCallId: tool.id
            }
          }
        };
      }
      if (stop) {
        toolCallStep = true;
      }
    }
    if (toolCalls.length === 0 || !!interactiveResponse || toolCallStep || isAborted?.()) {
      break;
    }
  }

  if (interactiveResponse) {
    interactiveResponse.params.toolParams.memoryRequestMessages = requestMessages;
  }

  return {
    requestIds,
    error: requestError,
    model: modelData.model,
    inputTokens,
    outputTokens,
    llmTotalPoints,
    compressInputTokens,
    compressOutputTokens,
    childrenUsages,
    completeMessages: requestMessages,
    assistantMessages,
    interactiveResponse,
    terminalResponse,
    finish_reason
  };
};
