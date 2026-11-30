import { describe, expect, it, vi, beforeEach } from 'vitest';

const llmBodies: any[] = [];
let turn = 0;
let toolTurns = 2;

vi.mock('@fastgpt/service/core/ai/llm/request', () => ({
  createLLMResponse: vi.fn(async ({ body }: any) => {
    llmBodies.push(body);
    turn++;
    if (turn <= toolTurns) {
      const call = {
        id: `c${turn}`,
        type: 'function',
        function: { name: 'finished_tool', arguments: '{}' }
      };
      return {
        requestId: `r${turn}`,
        answerText: '',
        toolCalls: [call],
        usage: { inputTokens: 1, outputTokens: 1 },
        assistantMessage: { role: 'assistant', content: '', tool_calls: [call] },
        finish_reason: 'tool_calls'
      };
    }
    return {
      requestId: 'rF',
      answerText: '收尾',
      toolCalls: [],
      usage: { inputTokens: 1, outputTokens: 1 },
      assistantMessage: { role: 'assistant', content: '收尾' },
      finish_reason: 'stop'
    };
  })
}));
vi.mock('@fastgpt/service/core/ai/llm/compress', () => ({
  compressRequestMessages: vi.fn(async ({ messages }: any) => ({ messages })),
  compressToolResponse: vi.fn(async ({ response }: any) => ({ compressed: response }))
}));
vi.mock('@fastgpt/service/core/ai/model', () => ({
  getLLMModel: vi.fn(() => ({ model: 'test', name: 'test', maxContext: 100000, toolChoice: true }))
}));
vi.mock('@fastgpt/service/core/ai/llm/utils', () => ({
  filterGPTMessageByMaxContext: vi.fn(async ({ messages }: any) => messages)
}));
vi.mock('@fastgpt/service/common/string/tiktoken/index', () => ({
  countGptMessagesTokens: vi.fn(async () => 0)
}));
vi.mock('@fastgpt/service/support/wallet/usage/utils', () => ({
  formatModelChars2Points: vi.fn(() => ({ totalPoints: 0 }))
}));
vi.mock('@fastgpt/web/i18n/utils', () => ({
  i18nT: vi.fn((key: string) => key)
}));

import { runAgentCall } from '../../../../core/ai/llm/agentCall';

let segments: string[] = [];
let toolCallIndex = 0;

const baseProps = (over: any = {}) => ({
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
  handleToolResponse: vi.fn(async () => {
    const seg = segments[toolCallIndex++] ?? '段';
    return {
      response: seg,
      assistantMessages: [],
      usages: [],
      terminalResponse: seg
    };
  }),
  ...over
});

beforeEach(() => {
  llmBodies.length = 0;
  turn = 0;
  toolTurns = 2;
  segments = ['段A', '段B'];
  toolCallIndex = 0;
});

describe('runAgentCall directOutput multi-segment continuation', () => {
  it('accumulates segments and continues loop to model closing', async () => {
    const res = await runAgentCall(baseProps() as any);
    expect(res.terminalResponse).toBe('段A\n\n段B');
    expect(llmBodies.length).toBe(3);
    expect(res.finish_reason).toBe('stop');
    const closing = res.completeMessages[res.completeMessages.length - 1];
    expect(closing.content).toBe('\n\n收尾');
  });

  it('directOutput rounds reset consecutive tool counter (7 rounds stay auto)', async () => {
    toolTurns = 7;
    segments = Array.from({ length: 7 }, (_, i) => `段${i}`);
    await runAgentCall(baseProps() as any);
    expect(llmBodies.length).toBe(8);
    expect(llmBodies[6].tool_choice).toBe('auto');
  });

  it('plain tool rounds still force none at 7th (regression)', async () => {
    toolTurns = 7;
    const props = baseProps({
      handleToolResponse: vi.fn(async () => ({
        response: 'ok',
        assistantMessages: [],
        usages: []
      }))
    });
    await runAgentCall(props as any);
    expect(llmBodies[6].tool_choice).toBe('none');
  });

  it('resume with terminalResponse seeds accumulation and continues', async () => {
    toolTurns = 0;
    const props = baseProps({
      childrenInteractiveParams: {
        childrenResponse: { type: 'userInput', params: {} },
        toolParams: { toolCallId: 'c0', memoryRequestMessages: [] }
      },
      handleInteractiveTool: vi.fn(async () => ({
        response: '段R',
        assistantMessages: [],
        usages: [],
        terminalResponse: '段R'
      }))
    });
    const res = await runAgentCall(props as any);
    expect(res.terminalResponse).toBe('段R');
    expect(llmBodies.length).toBe(1);
  });

  it('resume with stop still early-returns', async () => {
    const props = baseProps({
      childrenInteractiveParams: {
        childrenResponse: { type: 'userInput', params: {} },
        toolParams: { toolCallId: 'c0', memoryRequestMessages: [] }
      },
      handleInteractiveTool: vi.fn(async () => ({
        response: '段R',
        assistantMessages: [],
        usages: [],
        terminalResponse: '段R',
        stop: true
      }))
    });
    const res = await runAgentCall(props as any);
    expect(res.terminalResponse).toBe('段R');
    expect(llmBodies.length).toBe(0);
  });
});
