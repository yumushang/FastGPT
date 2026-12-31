import { beforeEach, describe, expect, it, vi } from 'vitest';

let turn = 0;

vi.mock('@fastgpt/service/core/ai/llm/request', () => ({
  createLLMResponse: vi.fn(async () => {
    turn++;
    if (turn === 1) {
      const call = {
        id: 'c1',
        type: 'function',
        function: { name: 'get_weather', arguments: '{}' }
      };
      return {
        requestId: 'r1',
        answerText: '',
        reasoningText: 'think first',
        toolCalls: [call],
        usage: { inputTokens: 10, outputTokens: 2 },
        assistantMessage: { role: 'assistant', tool_calls: [call] },
        finish_reason: 'tool_calls'
      };
    }
    return {
      requestId: 'r2',
      answerText: 'done',
      reasoningText: '',
      toolCalls: [],
      usage: { inputTokens: 20, outputTokens: 5 },
      assistantMessage: { role: 'assistant', content: 'done' },
      finish_reason: 'stop'
    };
  })
}));
vi.mock('@fastgpt/service/core/ai/llm/compress', () => ({
  compressRequestMessages: vi.fn(async ({ messages }: any) => ({ messages })),
  compressToolResponse: vi.fn(async ({ response }: any) => ({ compressed: response }))
}));
vi.mock('@fastgpt/service/core/ai/model', () => ({
  getLLMModel: vi.fn(() => ({
    model: 'test-model',
    name: 'test-model',
    maxContext: 100000,
    toolChoice: true
  }))
}));
vi.mock('@fastgpt/service/core/ai/llm/utils', () => ({
  filterGPTMessageByMaxContext: vi.fn(async ({ messages }: any) => messages)
}));
vi.mock('@fastgpt/service/common/string/tiktoken/index', () => ({
  countGptMessagesTokens: vi.fn(async () => 0)
}));
vi.mock('@fastgpt/service/support/wallet/usage/utils', () => ({
  formatModelChars2Points: vi.fn(({ inputTokens, outputTokens }: any) => ({
    totalPoints: inputTokens + outputTokens
  }))
}));
vi.mock('@fastgpt/web/i18n/utils', () => ({
  i18nT: vi.fn((key: string) => key)
}));

import { runAgentCall } from '../../../../core/ai/llm/agentCall';
import { buildLLMRequestResponseNode } from '../../../../core/ai/llm/agentCall/responseNode';

const baseProps = () => ({
  maxRunAgentTimes: 10,
  body: {
    model: 'test',
    messages: [{ role: 'user' as const, content: 'hi' }],
    tools: [],
    stream: false
  },
  usagePush: vi.fn(),
  isAborted: () => false,
  handleInteractiveTool: vi.fn(),
  handleToolResponse: vi.fn(async () => ({
    response: 'ok',
    assistantMessages: [],
    usages: []
  }))
});

describe('runAgentCall onLLMResponse', () => {
  beforeEach(() => {
    turn = 0;
  });

  it('每次 LLM 请求都会回调记录（模型、tokens、完成原因、输出与工具调用）', async () => {
    const records: any[] = [];
    const props = { ...baseProps(), onLLMResponse: (record: any) => records.push(record) };
    await runAgentCall(props as any);

    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      requestId: 'r1',
      model: 'test-model',
      inputTokens: 10,
      outputTokens: 2,
      totalPoints: 12,
      finishReason: 'tool_calls',
      reasoningText: 'think first',
      toolCalls: [{ id: 'c1', name: 'get_weather' }]
    });
    expect(records[0].runningTime).toBeGreaterThanOrEqual(0);
    expect(records[1]).toMatchObject({
      requestId: 'r2',
      model: 'test-model',
      inputTokens: 20,
      outputTokens: 5,
      totalPoints: 25,
      finishReason: 'stop',
      answerText: 'done',
      toolCalls: []
    });
  });
});

describe('buildLLMRequestResponseNode', () => {
  it('产出可放入调用链的节点响应', () => {
    const node = buildLLMRequestResponseNode({
      requestId: 'r1',
      model: 'test-model',
      runningTime: 1.2,
      inputTokens: 10,
      outputTokens: 2,
      totalPoints: 12,
      finishReason: 'stop',
      answerText: 'hello',
      reasoningText: 'thinking',
      toolCalls: []
    });

    expect(node).toMatchObject({
      id: 'r1',
      moduleType: 'chatNode',
      moduleName: 'chat:llm_request_node',
      moduleLogo: 'core/workflow/template/aiChat',
      model: 'test-model',
      runningTime: 1.2,
      inputTokens: 10,
      outputTokens: 2,
      totalPoints: 12,
      finishReason: 'stop',
      llmRequestIds: ['r1'],
      reasoningText: 'thinking',
      textOutput: 'hello'
    });
    expect(node.nodeId).toBeTruthy();
  });

  it('没有输出与错误时不写多余字段', () => {
    const node = buildLLMRequestResponseNode({
      requestId: 'r1',
      model: 'test-model',
      runningTime: 0.1,
      inputTokens: 0,
      outputTokens: 0,
      totalPoints: 0,
      toolCalls: []
    });

    expect(node.finishReason).toBeUndefined();
    expect(node.textOutput).toBeUndefined();
    expect(node.reasoningText).toBeUndefined();
    expect(node.errorText).toBeUndefined();
    expect(node.llmRequestIds).toEqual(['r1']);
  });
});
