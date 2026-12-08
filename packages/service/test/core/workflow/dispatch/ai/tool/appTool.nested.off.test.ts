import { describe, expect, it, vi, beforeEach } from 'vitest';

const workflowCaptured: any[] = [];
let agentCaptured: any = {};
let workflowResponse: any = {};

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
    return { ...agentBase(), assistantMessages: [] };
  })
}));
vi.mock('@fastgpt/service/core/ai/sandbox/toolCall', () => ({
  callSandboxTool: vi.fn()
}));

import { runToolCall } from '@fastgpt/service/core/workflow/dispatch/ai/tool/toolCall';
import { runAgentCall } from '@fastgpt/service/core/ai/llm/agentCall';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { textAdaptGptResponse } from '@fastgpt/global/core/workflow/runtime/utils';

const agentBase = () => ({
  requestIds: [],
  completeMessages: [],
  inputTokens: 0,
  outputTokens: 0,
  llmTotalPoints: 0,
  compressInputTokens: 0,
  compressOutputTokens: 0,
  childrenUsages: [],
  finish_reason: 'stop'
});

const rtNode = (nodeId: string, name: string, flowNodeType: string, extraInputs: any[] = []) => ({
  nodeId,
  name,
  flowNodeType,
  isEntry: false,
  inputs: [
    { key: NodeInputKeyEnum.directOutput, valueType: 'boolean', value: false },
    { key: 'userChatInput', valueType: 'string', value: '' },
    ...extraInputs
  ],
  outputs: []
});

/** appModule 节点；switchValue 省略表示存量节点（无该 input） */
const appNode = (nodeId: string, name: string, switchValue?: unknown) =>
  rtNode(
    nodeId,
    name,
    FlowNodeTypeEnum.appModule,
    switchValue === undefined
      ? []
      : [{ key: NodeInputKeyEnum.processInCard, valueType: 'boolean', value: switchValue }]
  );

const toolNode = (nodeId: string, name: string, flowNodeType: string) => ({
  nodeId,
  name,
  flowNodeType,
  avatar: `${nodeId}-avatar`,
  intro: '',
  toolParams: []
});

const base = (over: any = {}) =>
  ({
    messages: [{ role: 'user', content: 'q' }],
    toolModel: { model: 'm', name: 'm', maxContext: 100000, toolChoice: true },
    runtimeEdges: [],
    checkIsStopping: () => false,
    requestOrigin: '',
    stream: false,
    externalProvider: {},
    workflowStreamResponse: vi.fn(),
    usagePush: vi.fn(),
    runningAppInfo: { id: 'a1', teamId: 't', tmbId: 'm', name: 'app' },
    uid: 'u',
    chatId: 'c',
    histories: [],
    ...over
  }) as any;

const appProps = (over: any = {}) =>
  base({
    node: { nodeId: 'main', flowNodeType: FlowNodeTypeEnum.toolCall },
    toolNodes: [toolNode('app1', '子应用', FlowNodeTypeEnum.appModule)],
    runtimeNodes: [appNode('app1', '子应用')],
    params: { isResponseAnswerText: true, aiChatReasoning: true },
    ...over
  });

const directOutputNode = () => ({
  ...appNode('app1', '子应用'),
  inputs: [
    { key: NodeInputKeyEnum.directOutput, valueType: 'boolean', value: true },
    { key: 'userChatInput', valueType: 'string', value: '' }
  ]
});

const callTool = (name: string, id: string, args: Record<string, any> = {}) =>
  agentCaptured.handleToolResponse({
    call: { id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
    messages: []
  });

const eventsOf = (props: any) => props.workflowStreamResponse.mock.calls.map(([e]: any) => e);
const progressOf = (props: any) =>
  eventsOf(props)
    .filter((e: any) => e.event === 'toolProgress')
    .map((e: any) => e.data.toolProgress);

beforeEach(() => {
  workflowCaptured.length = 0;
  agentCaptured = {};
  workflowResponse = {};
  vi.mocked(runAgentCall).mockClear();
});

describe('开关关闭（默认）：零改动', () => {
  it('存量节点无 processInCard input：不包装 writer、不挂 parentId、无 progress', async () => {
    const props = appProps();
    await runToolCall(props);
    await callTool('app1', 'c1');

    expect(workflowCaptured[0].workflowStreamResponse).toBe(props.workflowStreamResponse);
    expect(workflowCaptured[0].toolProgressParentId).toBeUndefined();
    expect(workflowCaptured[0].toolProgressSink).toBeUndefined();
    expect(progressOf(props)).toHaveLength(0);
  });

  it.each([false, 'true', 1, null])('value 为 %p（非严格 true）→ 仍关闭', async (value) => {
    const props = appProps({ runtimeNodes: [appNode('app1', '子应用', value)] });
    await runToolCall(props);
    await callTool('app1', 'c1');

    expect(workflowCaptured[0].workflowStreamResponse).toBe(props.workflowStreamResponse);
    expect(workflowCaptured[0].toolProgressParentId).toBeUndefined();
    expect(progressOf(props)).toHaveLength(0);
  });

  it('子应用事件原样写主会话顶层', async () => {
    const props = appProps();
    await runToolCall(props);
    await callTool('app1', 'c1');

    const childWriter = workflowCaptured[0].workflowStreamResponse;
    childWriter({ event: 'answer', data: textAdaptGptResponse({ text: '子正文' }) });
    childWriter({ event: 'toolCall', data: { tool: { id: 'k1', toolName: '搜索' } } });
    childWriter({ event: 'toolParams', data: { tool: { id: 'k1', params: '{}' } } });
    childWriter({ event: 'toolResponse', data: { tool: { id: 'k1', response: 'r' } } });

    const events = eventsOf(props);
    expect(events.map((e: any) => e.event)).toEqual(
      expect.arrayContaining(['answer', 'toolCall', 'toolParams', 'toolResponse'])
    );
    expect(events.some((e: any) => e.event === 'toolProgress')).toBe(false);
  });

  it('directOutput 直出照旧：fastAnswer(isFinal) + terminalResponse + 历史补段', async () => {
    const props = appProps({ runtimeNodes: [directOutputNode()] });
    await runToolCall(props);
    const res = await callTool('app1', 'c1');

    const fast = eventsOf(props).filter((e: any) => e.event === 'fastAnswer');
    expect(fast).toHaveLength(1);
    expect(fast[0].data.choices[0].delta.isFinal).toBe(true);
    expect(res.terminalResponse).toBe('工具输出');
    expect(
      res.assistantMessages.some((m: any) => m.role === 'assistant' && m.content === '工具输出')
    ).toBe(true);
  });

  it('子应用已流式时不补推 fastAnswer（tracker 观测不受开关影响）', async () => {
    const props = appProps({
      runtimeNodes: [directOutputNode()],
      simulateStream: true,
      streamTracker: { count: 0 }
    });
    await runToolCall(props);
    const res = await callTool('app1', 'c1');

    expect(eventsOf(props).filter((e: any) => e.event === 'fastAnswer')).toHaveLength(0);
    expect(res.terminalResponse).toBe('工具输出');
    expect(props.streamTracker.count).toBe(1);
  });

  it('childAssistantMessages 原样透出子应用正文', async () => {
    workflowResponse = { assistantResponses: [{ text: { content: '子正文' } }] };
    const props = appProps();
    await runToolCall(props);
    const res = await callTool('app1', 'c1');

    expect(
      res.assistantMessages.some((m: any) => m.role === 'assistant' && m.content === '子正文')
    ).toBe(true);
  });

  it('appModule 工具项 SSE toolCall 不带 childProcess 标记；subAgent 仍带 []', async () => {
    const appTool = appProps();
    await runToolCall(appTool);
    agentCaptured.onToolCall({ call: { id: 'c1', function: { name: 'app1', arguments: '{}' } } });
    const appToolCall = eventsOf(appTool).find((e: any) => e.event === 'toolCall');
    expect(appToolCall.data.tool.childProcess).toBeUndefined();

    const subProps = appProps({
      toolNodes: [toolNode('sub1', '子代理', FlowNodeTypeEnum.subAgent)],
      runtimeNodes: [rtNode('sub1', '子代理', FlowNodeTypeEnum.subAgent)]
    });
    await runToolCall(subProps);
    agentCaptured.onToolCall({ call: { id: 'c2', function: { name: 'sub1', arguments: '{}' } } });
    const subToolCall = eventsOf(subProps).find((e: any) => e.event === 'toolCall');
    expect(subToolCall.data.tool.childProcess).toEqual([]);
  });

  it.each([
    FlowNodeTypeEnum.pluginModule,
    FlowNodeTypeEnum.tool,
    FlowNodeTypeEnum.toolSet,
    FlowNodeTypeEnum.runApp
  ])('%s 节点即使带 processInCard:true 也不启用', async (flowNodeType) => {
    const props = appProps({
      toolNodes: [toolNode('t1', '工具', flowNodeType)],
      runtimeNodes: [
        rtNode('t1', '工具', flowNodeType, [
          { key: NodeInputKeyEnum.processInCard, valueType: 'boolean', value: true }
        ])
      ]
    });
    await runToolCall(props);
    await callTool('t1', 'c1');

    expect(workflowCaptured[0].toolProgressParentId).toBeUndefined();
    expect(workflowCaptured[0].workflowStreamResponse).toBe(props.workflowStreamResponse);
    expect(progressOf(props)).toHaveLength(0);
  });

  it('新开关不进 LLM 工具 schema', async () => {
    const props = appProps({
      toolNodes: [
        {
          ...toolNode('app1', '子应用', FlowNodeTypeEnum.appModule),
          toolParams: [{ key: 'query', valueType: 'string', toolDescription: 'q', required: true }]
        }
      ],
      runtimeNodes: [appNode('app1', '子应用', true)]
    });
    await runToolCall(props);

    const keys = agentCaptured.body.tools.flatMap((t: any) =>
      Object.keys(t.function.parameters?.properties ?? {})
    );
    expect(keys).toContain('query');
    expect(keys).not.toContain(NodeInputKeyEnum.processInCard);
  });

  it('开关关闭时子应用抛错行为不变（无卡片 error progress）', async () => {
    const props = appProps();
    await runToolCall(props);
    const { runWorkflow } = await import('@fastgpt/service/core/workflow/dispatch');
    vi.mocked(runWorkflow).mockImplementationOnce(async () => {
      throw new Error('子应用炸了');
    });

    await expect(callTool('app1', 'c1')).rejects.toThrow('子应用炸了');
    expect(progressOf(props)).toHaveLength(0);
  });
});
