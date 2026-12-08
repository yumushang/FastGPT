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
import { runWorkflow } from '@fastgpt/service/core/workflow/dispatch';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { textAdaptGptResponse } from '@fastgpt/global/core/workflow/runtime/utils';
import { applyToolProgress } from '@fastgpt/global/core/chat/toolProgress';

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

const switchInput = (value: unknown) => ({
  key: NodeInputKeyEnum.processInCard,
  valueType: 'boolean',
  value
});

const appNode = (nodeId: string, name: string, switchValue?: unknown) =>
  rtNode(
    nodeId,
    name,
    FlowNodeTypeEnum.appModule,
    switchValue === undefined ? [] : [switchInput(switchValue)]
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

/** 真实外层 sink：预置最外层登记的子代理工具项 P，按 applyToolProgress 累积 */
const makeOuterSink = () => {
  let values: any[] = [
    {
      tools: [
        {
          id: 'P',
          toolName: '子代理',
          toolAvatar: '',
          functionName: 'sub1',
          params: '',
          childProcess: []
        }
      ]
    }
  ];
  return {
    get values() {
      return values;
    },
    consume: (progress: any) => {
      values = applyToolProgress(values, progress);
    }
  };
};

const findToolDeep = (values: any[], id: string): any => {
  for (const v of values ?? []) {
    for (const t of v.tools ?? (v.tool ? [v.tool] : [])) {
      if (!t) continue;
      if (t.id === id) return t;
      const nested = t.childProcess?.length ? findToolDeep(t.childProcess, id) : undefined;
      if (nested) return nested;
    }
  }
  return undefined;
};

beforeEach(() => {
  workflowCaptured.length = 0;
  agentCaptured = {};
  workflowResponse = {};
  vi.mocked(runAgentCall).mockClear();
  vi.mocked(runWorkflow).mockClear();
});

describe('开关读取', () => {
  it('input 缺失 → 关闭', async () => {
    const props = appProps({ runtimeNodes: [appNode('app1', '子应用')] });
    await runToolCall(props);
    await callTool('app1', 'c1');

    expect(workflowCaptured[0].toolProgressParentId).toBeUndefined();
    expect(workflowCaptured[0].workflowStreamResponse).toBe(props.workflowStreamResponse);
  });

  it.each([false, 'true', 1, null])('value 为 %p → 关闭（严格 === true）', async (value) => {
    const props = appProps({ runtimeNodes: [appNode('app1', '子应用', value)] });
    await runToolCall(props);
    await callTool('app1', 'c1');

    expect(workflowCaptured[0].toolProgressParentId).toBeUndefined();
    expect(progressOf(props)).toHaveLength(0);
  });

  it('value 为 true → 挂 call.id 与 sink，writer 被包装', async () => {
    const props = appProps();
    await runToolCall(props);
    await callTool('app1', 'c1');

    expect(workflowCaptured[0].toolProgressParentId).toBe('c1');
    expect(workflowCaptured[0].toolProgressSink).toBeTruthy();
    expect(workflowCaptured[0].workflowStreamResponse).not.toBe(props.workflowStreamResponse);
  });

  it('模型入参伪造 processInCard:true 无法开启（入口快照早于 initToolNodes）', async () => {
    const props = appProps({ runtimeNodes: [appNode('app1', '子应用', false)] });
    await runToolCall(props);
    await callTool('app1', 'c1', { processInCard: true });

    expect(workflowCaptured[0].toolProgressParentId).toBeUndefined();
    expect(workflowCaptured[0].workflowStreamResponse).toBe(props.workflowStreamResponse);
    expect(progressOf(props)).toHaveLength(0);
  });

  it('同节点两次调用都按入口快照（第二次参数无法翻转）', async () => {
    const offProps = appProps({ runtimeNodes: [appNode('app1', '子应用', false)] });
    await runToolCall(offProps);
    await callTool('app1', 'c1', { processInCard: true });
    await callTool('app1', 'c2');
    expect(workflowCaptured.map((c: any) => c.toolProgressParentId)).toEqual([
      undefined,
      undefined
    ]);

    workflowCaptured.length = 0;
    const onProps = appProps();
    await runToolCall(onProps);
    await callTool('app1', 'c1', { processInCard: false });
    await callTool('app1', 'c2');
    expect(workflowCaptured.map((c: any) => c.toolProgressParentId)).toEqual(['c1', 'c2']);
  });

  it('resume 轮开关开启时同样挂 call.id 并包装 writer', async () => {
    const props = appProps();
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await p.handleInteractiveTool({
        childrenResponse: { entryNodeIds: ['app1'], type: 'userInput', params: {} },
        toolParams: {
          toolCallId: 'c1',
          memoryRequestMessages: [
            {
              role: 'assistant',
              tool_calls: [
                { id: 'c1', type: 'function', function: { name: 'app1', arguments: '{}' } }
              ]
            }
          ]
        }
      });
      return { ...agentBase(), assistantMessages: [] };
    });

    await runToolCall(props);
    expect(workflowCaptured[0].toolProgressParentId).toBe('c1');
    expect(workflowCaptured[0].workflowStreamResponse).not.toBe(props.workflowStreamResponse);
  });

  it('subAgent 分支不受开关影响（开关为 false 仍挂 call.id）', async () => {
    const props = appProps({
      toolNodes: [toolNode('sub1', '子代理', FlowNodeTypeEnum.subAgent)],
      runtimeNodes: [rtNode('sub1', '子代理', FlowNodeTypeEnum.subAgent, [switchInput(false)])]
    });
    await runToolCall(props);
    await callTool('sub1', 'c1');

    expect(workflowCaptured[0].toolProgressParentId).toBe('c1');
  });

  it('runApp 类型节点不误命中', async () => {
    const props = appProps({
      toolNodes: [toolNode('r1', '运行应用', FlowNodeTypeEnum.runApp)],
      runtimeNodes: [rtNode('r1', '运行应用', FlowNodeTypeEnum.runApp, [switchInput(true)])]
    });
    await runToolCall(props);
    await callTool('r1', 'c1');

    expect(workflowCaptured[0].toolProgressParentId).toBeUndefined();
  });
});

describe('toolSet 与开关归属', () => {
  it('app 节点开关为 false 时，toolSet 父节点的同名 input 不生效', async () => {
    const props = appProps({
      runtimeNodes: [
        rtNode('ts1', '工具集', FlowNodeTypeEnum.toolSet, [switchInput(true)]),
        appNode('app1', '子应用', false)
      ]
    });
    await runToolCall(props);
    await callTool('app1', 'c1');

    expect(workflowCaptured[0].toolProgressParentId).toBeUndefined();
  });

  it('app 节点自身开关为 true 时生效（不被 toolSet 父节点覆盖）', async () => {
    const props = appProps({
      runtimeNodes: [
        rtNode('ts1', '工具集', FlowNodeTypeEnum.toolSet, [switchInput(false)]),
        appNode('app1', '子应用', true)
      ]
    });
    await runToolCall(props);
    await callTool('app1', 'c1');

    expect(workflowCaptured[0].toolProgressParentId).toBe('c1');
  });
});

describe('嵌套：子代理循环内调用 app 工具', () => {
  const loopAppProps = (outerSink: any, over: any = {}) =>
    base({
      node: { nodeId: 'sub1', flowNodeType: FlowNodeTypeEnum.subAgent },
      toolProgressParentId: 'P',
      toolProgressSink: outerSink,
      toolNodes: [toolNode('app1', '子应用', FlowNodeTypeEnum.appModule)],
      runtimeNodes: [appNode('app1', '子应用', true)],
      params: { isResponseAnswerText: false, aiChatReasoning: true },
      ...over
    });

  it('子运行挂内层 callId 且沿用外层 sink；外层工具项带 childProcess 标记', async () => {
    const outerSink = { consume: vi.fn() };
    const props = loopAppProps(outerSink);
    await runToolCall(props);
    agentCaptured.onToolCall({ call: { id: 'c1', function: { name: 'app1', arguments: '{}' } } });
    await callTool('app1', 'c1');

    expect(workflowCaptured[0].toolProgressParentId).toBe('c1');
    expect(workflowCaptured[0].toolProgressSink).toBe(outerSink);

    const toolCallProgress = progressOf(props).find((p: any) => p.kind === 'toolCall');
    expect(toolCallProgress.parentId).toBe('P');
    expect(toolCallProgress.tool.childProcess).toEqual([]);
  });

  it('子应用正文落在 app 工具项 childProcess 内，不进外层顶层', async () => {
    const outerSink = makeOuterSink();
    const props = loopAppProps(outerSink);
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      p.onToolCall({ call: { id: 'c1', function: { name: 'app1', arguments: '{}' } } });
      await callTool('app1', 'c1');
      workflowCaptured[0].workflowStreamResponse({
        event: 'answer',
        data: textAdaptGptResponse({ text: '子正文' })
      });
      return { ...agentBase(), assistantMessages: [] };
    });

    await runToolCall(props);
    expect(outerSink.values.flatMap((v: any) => v.tools ?? []).map((t: any) => t.id)).toEqual([
      'P'
    ]);
    expect(findToolDeep(outerSink.values, 'c1').childProcess).toEqual([
      { text: { content: '子正文' } }
    ]);
    expect(outerSink.values.some((v: any) => v.text?.content === '子正文')).toBe(false);
  });

  it('三层嵌套（子代理 → app → 内层子代理 → 工具）下钻到正确层', async () => {
    const outerSink = makeOuterSink();
    const props = loopAppProps(outerSink);
    vi.mocked(runWorkflow).mockImplementationOnce(async (child: any) => {
      workflowCaptured.push(child);
      const sink = child.toolProgressSink;
      sink.consume({
        parentId: 'c1',
        kind: 'toolCall',
        id: 'c2',
        tool: {
          id: 'c2',
          toolName: '内层子代理',
          toolAvatar: '',
          functionName: 'sub2',
          params: '',
          childProcess: []
        }
      });
      sink.consume({
        parentId: 'c2',
        kind: 'toolCall',
        id: 'c3',
        tool: {
          id: 'c3',
          toolName: '最内层工具',
          toolAvatar: '',
          functionName: 'kb',
          params: '',
          childProcess: []
        }
      });
      sink.consume({ parentId: 'c3', kind: 'text', text: '最内层正文' });
      child.workflowStreamResponse({
        event: 'toolProgress',
        data: { toolProgress: { parentId: 'c3', kind: 'text', text: '最内层正文' } }
      });
      return {
        toolResponses: '工具输出',
        assistantResponses: [],
        flowUsages: [],
        flowResponses: [],
        runTimes: 1
      };
    });
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      p.onToolCall({ call: { id: 'c1', function: { name: 'app1', arguments: '{}' } } });
      await callTool('app1', 'c1');
      return { ...agentBase(), assistantMessages: [] };
    });

    await runToolCall(props);
    const appTool = findToolDeep(outerSink.values, 'c1');
    const innerAgent = appTool.childProcess[0].tools[0];
    expect(innerAgent.id).toBe('c2');
    const innerTool = innerAgent.childProcess[0].tools[0];
    expect(innerTool.id).toBe('c3');
    expect(innerTool.childProcess).toEqual([{ text: { content: '最内层正文' } }]);
  });
});
