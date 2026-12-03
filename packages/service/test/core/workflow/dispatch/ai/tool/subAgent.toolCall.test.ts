import { describe, expect, it, vi, beforeEach } from 'vitest';

const workflowCaptured: any[] = [];
let agentCaptured: any = {};
let workflowResponse: any = {};
let agentResponseExtra: any = {};

vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  runWorkflow: vi.fn(async (props: any) => {
    workflowCaptured.push(props);
    if (props.simulateStream && props.streamTracker) props.streamTracker.count++;
    return {
      toolResponses: '工具输出',
      assistantResponses: [],
      flowUsages: [],
      flowResponses: [],
      runTimes: 1,
      workflowInteractiveResponse: undefined,
      ...workflowResponse
    };
  })
}));
vi.mock('@fastgpt/service/core/ai/llm/agentCall', () => ({
  runAgentCall: vi.fn(async (props: any) => {
    agentCaptured = props;
    return {
      requestIds: [],
      completeMessages: [],
      assistantMessages: [],
      inputTokens: 0,
      outputTokens: 0,
      llmTotalPoints: 0,
      compressInputTokens: 0,
      compressOutputTokens: 0,
      childrenUsages: [],
      finish_reason: 'stop',
      ...agentResponseExtra
    };
  })
}));
vi.mock('@fastgpt/service/core/ai/sandbox/toolCall', () => ({
  callSandboxTool: vi.fn()
}));

import { runToolCall } from '@fastgpt/service/core/workflow/dispatch/ai/tool/toolCall';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';

const poolTool = {
  nodeId: 'poolA',
  name: '池工具A',
  flowNodeType: FlowNodeTypeEnum.skill,
  toolParams: []
};

const buildProps = (nodeDirectOutput = false, stream = false) =>
  ({
    messages: [{ role: 'user', content: 'q' }],
    toolNodes: [
      {
        nodeId: 'tool1',
        name: '工具1',
        flowNodeType: FlowNodeTypeEnum.skill,
        intro: '简介',
        toolParams: []
      }
    ],
    toolModel: { model: 'm', name: 'm', maxContext: 100000, toolChoice: true },
    childToolPool: [poolTool],
    runtimeNodes: [
      {
        nodeId: 'tool1',
        name: '工具1',
        flowNodeType: FlowNodeTypeEnum.skill,
        isEntry: false,
        inputs: [
          { key: 'directOutput', valueType: 'boolean', value: nodeDirectOutput },
          { key: 'userChatInput', valueType: 'string', value: '' }
        ],
        outputs: []
      }
    ],
    runtimeEdges: [],
    params: { isResponseAnswerText: false },
    checkIsStopping: () => false,
    requestOrigin: '',
    stream,
    externalProvider: {},
    workflowStreamResponse: vi.fn(),
    usagePush: vi.fn(),
    runningAppInfo: { id: 'a1', teamId: 't', tmbId: 'm', name: 'app' },
    uid: 'u',
    chatId: 'c',
    histories: []
  }) as any;

const callTool = (args: Record<string, any>) =>
  agentCaptured.handleToolResponse({
    call: {
      id: 'c1',
      type: 'function',
      function: { name: 'tool1', arguments: JSON.stringify(args) }
    },
    messages: []
  });

beforeEach(() => {
  workflowCaptured.length = 0;
  agentCaptured = {};
  workflowResponse = {};
  agentResponseExtra = {};
});

describe('runToolCall directOutput hook (read at call time)', () => {
  it('LLM arg true promotes segment without stopping; passes pool/model down', async () => {
    const props = buildProps(false);
    await runToolCall(props);
    const res = await callTool({ directOutput: true });

    expect(res.stop).toBeFalsy();
    expect(res.terminalResponse).toBe('工具输出');
    expect(workflowCaptured[0].parentToolNodes).toEqual([poolTool]);
    expect(workflowCaptured[0].parentToolModel).toBe('m');
    expect(props.runtimeNodes[0].inputs.find((i: any) => i.key === 'directOutput').value).toBe(
      true
    );
    const fast = props.workflowStreamResponse.mock.calls.filter(
      ([e]: any) => e.event === 'fastAnswer'
    );
    expect(fast).toHaveLength(1);
  });

  it('omitted arg with node default false stays in summary mode', async () => {
    const props = buildProps(false);
    await runToolCall(props);
    const res = await callTool({});
    expect(res.stop).toBeFalsy();
    expect(res.terminalResponse).toBeUndefined();
  });

  it('node default true applies when arg omitted; arg false overrides', async () => {
    const props = buildProps(true);
    await runToolCall(props);
    const resDefault = await callTool({});
    expect(resDefault.terminalResponse).toBe('工具输出');

    workflowCaptured.length = 0;
    const resOverride = await callTool({ directOutput: false });
    expect(resOverride.terminalResponse).toBeUndefined();
    expect(resOverride.stop).toBeFalsy();
  });

  it('interactive response is not promoted', async () => {
    workflowResponse = { workflowInteractiveResponse: { type: 'userSelect', params: {} } };
    const props = buildProps(false);
    await runToolCall(props);
    const res = await callTool({ directOutput: true });
    expect(res.terminalResponse).toBeUndefined();
    expect(res.interactive).toBeTruthy();
  });

  it('runToolCall surfaces terminalResponse from agent loop', async () => {
    agentResponseExtra = { terminalResponse: '成品' };
    const res = await runToolCall(buildProps(false));
    expect(res.terminalResponse).toBe('成品');
  });
});

describe('runToolCall interactive resume restores LLM params', () => {
  it('restores directOutput/task from memory messages and promotes final answer', async () => {
    const props = buildProps(false);
    await runToolCall(props);

    const res = await agentCaptured.handleInteractiveTool({
      childrenResponse: { entryNodeIds: ['tool1'], type: 'userSelect', params: {} },
      toolParams: {
        toolCallId: 'c1',
        memoryRequestMessages: [
          { role: 'user', content: 'q' },
          {
            role: 'assistant',
            tool_calls: [
              {
                id: 'c1',
                type: 'function',
                function: {
                  name: 'tool1',
                  arguments: '{"directOutput":true,"userChatInput":"任务"}'
                }
              }
            ]
          }
        ]
      }
    });

    const inputs = props.runtimeNodes[0].inputs;
    expect(inputs.find((i: any) => i.key === 'directOutput').value).toBe(true);
    expect(inputs.find((i: any) => i.key === 'userChatInput').value).toBe('任务');
    expect(workflowCaptured[0].parentToolNodes).toEqual([poolTool]);
    expect(workflowCaptured[0].lastInteractive).toBeTruthy();
    expect(res.terminalResponse).toBe('工具输出');
    expect(res.stop).toBeFalsy();
  });
});

describe('directOutput keeps child streaming; tracker dedups parent push', () => {
  const resumeCall = (args: string) =>
    agentCaptured.handleInteractiveTool({
      childrenResponse: { entryNodeIds: ['tool1'], type: 'userSelect', params: {} },
      toolParams: {
        toolCallId: 'c1',
        memoryRequestMessages: [
          { role: 'user', content: 'q' },
          {
            role: 'assistant',
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'tool1', arguments: args } }
            ]
          }
        ]
      }
    });

  it('LLM arg true: child stream passthrough, promotion unchanged', async () => {
    const props = buildProps(false, true);
    await runToolCall(props);
    const res = await callTool({ directOutput: true });
    expect(workflowCaptured[0].stream).toBe(true);
    expect(workflowCaptured[0].workflowStreamResponse).toBe(props.workflowStreamResponse);
    expect(res.terminalResponse).toBe('工具输出');
    expect(res.stop).toBeFalsy();
  });

  it('child streaming during run: no duplicate push', async () => {
    const props = buildProps(false, true);
    props.simulateStream = true;
    props.streamTracker = { count: 0 };
    await runToolCall(props);
    const res = await callTool({ directOutput: true });
    const fast = props.workflowStreamResponse.mock.calls.filter(
      ([e]: any) => e.event === 'fastAnswer'
    );
    expect(fast).toHaveLength(0);
    expect(props.streamTracker.count).toBe(1);
    expect(res.terminalResponse).toBe('工具输出');
  });

  it('node default true with omitted arg keeps passthrough', async () => {
    const props = buildProps(true, true);
    await runToolCall(props);
    await callTool({});
    expect(workflowCaptured[0].stream).toBe(true);
    expect(workflowCaptured[0].workflowStreamResponse).toBe(props.workflowStreamResponse);
  });

  it('arg false overrides node true: no terminal', async () => {
    const props = buildProps(true, true);
    await runToolCall(props);
    const res = await callTool({ directOutput: false });
    expect(res.terminalResponse).toBeUndefined();
    expect(workflowCaptured[0].stream).toBe(true);
  });

  it('suspend with directOutput: interactive bubbles, no promotion', async () => {
    workflowResponse = { workflowInteractiveResponse: { type: 'userSelect', params: {} } };
    const props = buildProps(false, true);
    await runToolCall(props);
    const res = await callTool({ directOutput: true });
    expect(res.interactive).toBeTruthy();
    expect(res.terminalResponse).toBeUndefined();
  });

  it('resume with directOutput true keeps passthrough and promotion', async () => {
    const props = buildProps(false, true);
    await runToolCall(props);
    const res = await resumeCall('{"directOutput":true}');
    expect(workflowCaptured[0].stream).toBe(true);
    expect(workflowCaptured[0].workflowStreamResponse).toBe(props.workflowStreamResponse);
    expect(workflowCaptured[0].lastInteractive).toBeTruthy();
    expect(res.terminalResponse).toBe('工具输出');
  });

  it('resume streaming: no duplicate push', async () => {
    const props = buildProps(false, true);
    props.simulateStream = true;
    props.streamTracker = { count: 0 };
    await runToolCall(props);
    await resumeCall('{"directOutput":true}');
    const fast = props.workflowStreamResponse.mock.calls.filter(
      ([e]: any) => e.event === 'fastAnswer'
    );
    expect(fast).toHaveLength(0);
    expect(props.streamTracker.count).toBe(1);
  });
});

describe('directOutput multi-segment continuation', () => {
  it('two unstreamed segments push in call order', async () => {
    const props = buildProps(false, true);
    props.streamTracker = { count: 0 };
    await runToolCall(props);
    workflowResponse = { toolResponses: '段A' };
    const r1 = await callTool({ directOutput: true });
    workflowResponse = { toolResponses: '段B' };
    const r2 = await callTool({ directOutput: true });
    const fast = props.workflowStreamResponse.mock.calls
      .filter(([e]: any) => e.event === 'fastAnswer')
      .map(([e]: any) => e.data.choices[0].delta.content);
    expect(fast).toEqual(['段A', '段B']);
    const fastFinal = props.workflowStreamResponse.mock.calls
      .filter(([e]: any) => e.event === 'fastAnswer')
      .map(([e]: any) => e.data.choices[0].delta.isFinal);
    expect(fastFinal).toEqual([true, true]);
    expect(props.streamTracker.count).toBe(2);
    expect(r1.stop).toBeFalsy();
    expect(r2.stop).toBeFalsy();
  });

  it('forbidStream child (empty assistantResponses) injects segment into history', async () => {
    const props = buildProps(false, true);
    await runToolCall(props);
    workflowResponse = { assistantResponses: [], toolResponses: '段F' };
    const res = await callTool({ directOutput: true });
    expect(
      res.assistantMessages.some((m: any) => m.role === 'assistant' && m.content === '段F')
    ).toBe(true);
  });

  it('child history with text: no injection duplicate', async () => {
    const props = buildProps(false, true);
    await runToolCall(props);
    workflowResponse = {
      assistantResponses: [{ text: { content: '子正文' } }],
      toolResponses: '子正文'
    };
    const res = await callTool({ directOutput: true });
    const texts = res.assistantMessages
      .filter((m: any) => m.role === 'assistant')
      .map((m: any) => m.content);
    expect(texts).toEqual(['子正文']);
  });

  it('global non-stream: no push, terminal still promoted', async () => {
    const props = buildProps(false, false);
    props.workflowStreamResponse = undefined;
    await runToolCall(props);
    const res = await callTool({ directOutput: true });
    expect(res.terminalResponse).toBe('工具输出');
    expect(res.stop).toBeFalsy();
  });

  it('stopTool still stops the loop', async () => {
    const props = buildProps(false, true);
    await runToolCall(props);
    workflowResponse = { flowResponses: [{ toolStop: true }] };
    const res = await callTool({});
    expect(res.stop).toBe(true);
  });
});
