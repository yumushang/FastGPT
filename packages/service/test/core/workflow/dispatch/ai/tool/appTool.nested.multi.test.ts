import { describe, expect, it, vi, beforeEach } from 'vitest';

const workflowCaptured: any[] = [];
let agentCaptured: any = {};
let workflowResponse: any = {};

vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  runWorkflow: vi.fn(async (props: any) => {
    workflowCaptured.push(props);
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
import { applySetPlan } from '@fastgpt/service/core/workflow/dispatch/ai/tool/plan/state';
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
    runtimeNodes: [appNode('app1', '子应用', true)],
    params: { isResponseAnswerText: true, aiChatReasoning: true },
    ...over
  });

const appToolMessages = (id = 'c1', name = 'app1', args = '{}', content = '工具输出') => [
  {
    role: 'assistant',
    content: '',
    tool_calls: [{ id, type: 'function', function: { name, arguments: args } }]
  },
  { role: 'tool', tool_call_id: id, content }
];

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
const toolOf = (res: any, id: string) =>
  res.assistantResponses
    .flatMap((v: any) => v.tools ?? (v.tool ? [v.tool] : []))
    .find((t: any) => t.id === id);

beforeEach(() => {
  workflowCaptured.length = 0;
  agentCaptured = {};
  workflowResponse = {};
  vi.mocked(runAgentCall).mockClear();
});

describe('同轮多工具', () => {
  it('两个 app 工具各自挂自己的 parentId，进度互不串', async () => {
    const props = appProps({
      toolNodes: [
        toolNode('app1', '子应用A', FlowNodeTypeEnum.appModule),
        toolNode('app2', '子应用B', FlowNodeTypeEnum.appModule)
      ],
      runtimeNodes: [appNode('app1', '子应用A', true), appNode('app2', '子应用B', true)]
    });
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('app1', 'c1');
      await callTool('app2', 'c2');
      workflowCaptured[0].workflowStreamResponse({
        event: 'answer',
        data: textAdaptGptResponse({ text: 'A 正文' })
      });
      workflowCaptured[1].workflowStreamResponse({
        event: 'answer',
        data: textAdaptGptResponse({ text: 'B 正文' })
      });
      return {
        ...agentBase(),
        assistantMessages: [...appToolMessages('c1', 'app1'), ...appToolMessages('c2', 'app2')]
      };
    });

    const res = await runToolCall(props);
    expect(workflowCaptured.map((c: any) => c.toolProgressParentId)).toEqual(['c1', 'c2']);
    expect(toolOf(res, 'c1').childProcess).toEqual([{ text: { content: 'A 正文' } }]);
    expect(toolOf(res, 'c2').childProcess).toEqual([{ text: { content: 'B 正文' } }]);
  });

  it('app 工具与 subAgent 工具同轮：两张卡片各自正确', async () => {
    const props = appProps({
      toolNodes: [
        toolNode('app1', '子应用', FlowNodeTypeEnum.appModule),
        toolNode('sub1', '子代理', FlowNodeTypeEnum.subAgent)
      ],
      runtimeNodes: [
        appNode('app1', '子应用', true),
        rtNode('sub1', '子代理', FlowNodeTypeEnum.subAgent)
      ]
    });
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('app1', 'c1');
      await callTool('sub1', 'c2');
      workflowCaptured[0].workflowStreamResponse({
        event: 'answer',
        data: textAdaptGptResponse({ text: '子应用正文' })
      });
      // 子代理内层循环写 sink
      workflowCaptured[1].toolProgressSink.consume({
        parentId: 'c2',
        kind: 'text',
        text: '子代理正文'
      });
      return {
        ...agentBase(),
        assistantMessages: [...appToolMessages('c1', 'app1'), ...appToolMessages('c2', 'sub1')]
      };
    });

    const res = await runToolCall(props);
    expect(toolOf(res, 'c1').childProcess).toEqual([{ text: { content: '子应用正文' } }]);
    expect(toolOf(res, 'c2').childProcess).toEqual([{ text: { content: '子代理正文' } }]);
    // 子代理子运行不包装 writer，app 子运行包装
    expect(workflowCaptured[1].workflowStreamResponse).toBe(props.workflowStreamResponse);
    expect(workflowCaptured[0].workflowStreamResponse).not.toBe(props.workflowStreamResponse);
  });
});

describe('主节点特性共存', () => {
  it('useAgentPlan 压缩后 app 工具项仍在且 childProcess 挂上', async () => {
    const plan = applySetPlan({ input: { name: 'p', steps: ['a', 'b'] } }).plan;
    const props = appProps({
      activePlan: plan,
      params: { isResponseAnswerText: true, aiChatReasoning: true, useAgentPlan: true }
    });
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('app1', 'c1');
      workflowCaptured[0].workflowStreamResponse({
        event: 'answer',
        data: textAdaptGptResponse({ text: '子正文' })
      });
      return {
        ...agentBase(),
        assistantMessages: [
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'p1',
                type: 'function',
                function: { name: 'set_plan', arguments: '{"name":"p","steps":["a","b"]}' }
              }
            ]
          },
          { role: 'tool', tool_call_id: 'p1', content: 'ok' },
          ...appToolMessages('c1', 'app1')
        ]
      };
    });

    const res = await runToolCall(props);
    expect(res.assistantResponses.some((v: any) => v.plan)).toBe(true);
    expect(toolOf(res, 'c1').childProcess).toEqual([{ text: { content: '子正文' } }]);
  });

  it('sealFinalAnswerText 只封缄主答复，不动卡片内文本', async () => {
    const props = appProps();
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('app1', 'c1');
      workflowCaptured[0].workflowStreamResponse({
        event: 'answer',
        data: textAdaptGptResponse({ text: '卡片内正文' })
      });
      return {
        ...agentBase(),
        assistantMessages: [
          ...appToolMessages('c1', 'app1'),
          { role: 'assistant', content: '主答复' }
        ]
      };
    });

    const res = await runToolCall(props);
    const mainText = res.assistantResponses.find((v: any) => v.text?.content === '主答复');
    expect(mainText.text.isFinal).toBe(true);
    const cardText = toolOf(res, 'c1').childProcess[0].text;
    expect(cardText.content).toBe('卡片内正文');
    expect(cardText.isFinal).toBeUndefined();
  });

  it('子应用 flowResponses 仍进 toolDispatchFlowResponses（nodeResponse.toolDetail 不丢）', async () => {
    workflowResponse = {
      toolResponses: '工具输出',
      flowResponses: [{ nodeId: 'n1', moduleName: '子应用节点' }],
      flowUsages: [{ moduleName: '子应用', totalPoints: 2 }]
    };
    const props = appProps();
    let toolRes: any;
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      toolRes = await callTool('app1', 'c1');
      return { ...agentBase(), assistantMessages: appToolMessages() };
    });

    const res = await runToolCall(props);
    expect(res.toolDispatchFlowResponses).toHaveLength(1);
    expect(res.toolDispatchFlowResponses[0].flowResponses).toEqual([
      { nodeId: 'n1', moduleName: '子应用节点' }
    ]);
    expect(toolRes.usages).toEqual([{ moduleName: '子应用', totalPoints: 2 }]);
  });
});
