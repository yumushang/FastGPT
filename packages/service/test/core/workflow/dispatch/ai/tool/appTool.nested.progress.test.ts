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
import { runWorkflow } from '@fastgpt/service/core/workflow/dispatch';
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

/** 主节点调用开启开关的 app 工具 */
const appProps = (over: any = {}) =>
  base({
    node: { nodeId: 'main', flowNodeType: FlowNodeTypeEnum.toolCall },
    toolNodes: [toolNode('app1', '子应用', FlowNodeTypeEnum.appModule)],
    runtimeNodes: [appNode('app1', '子应用', true)],
    params: { isResponseAnswerText: true, aiChatReasoning: true },
    ...over
  });

/** 子代理自身循环（回归用） */
const loopProps = (over: any = {}) =>
  base({
    node: { nodeId: 'sub1', flowNodeType: FlowNodeTypeEnum.subAgent },
    toolProgressParentId: 'P',
    toolNodes: [toolNode('kb', '知识库搜索', FlowNodeTypeEnum.skill)],
    runtimeNodes: [rtNode('kb', '知识库搜索', FlowNodeTypeEnum.skill)],
    params: { isResponseAnswerText: false, aiChatReasoning: true },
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

describe('回归：subAgent 行为不变', () => {
  it('子代理循环 progress 序列与 parentId 不变', async () => {
    const props = loopProps();
    await runToolCall(props);
    agentCaptured.onReasoning({ text: '想' });
    agentCaptured.onStreaming({ text: '答' });
    agentCaptured.onToolCall({ call: { id: 'k1', function: { name: 'kb', arguments: '{}' } } });
    agentCaptured.onToolParam({ tool: { id: 'k1', function: { name: 'kb' } }, params: '{}' });
    await callTool('kb', 'k1');

    const progress = progressOf(props);
    expect(progress.map((p: any) => p.kind)).toEqual([
      'reasoning',
      'text',
      'toolCall',
      'toolParams',
      'toolResponse'
    ]);
    expect(progress.every((p: any) => p.parentId === 'P')).toBe(true);
  });

  it('主节点调 subAgent 仍挂 parentId 与 sink', async () => {
    const props = base({
      node: { nodeId: 'main', flowNodeType: FlowNodeTypeEnum.toolCall },
      toolNodes: [toolNode('sub1', '子代理', FlowNodeTypeEnum.subAgent)],
      runtimeNodes: [rtNode('sub1', '子代理', FlowNodeTypeEnum.subAgent)],
      params: { isResponseAnswerText: true, aiChatReasoning: true }
    });
    await runToolCall(props);
    await callTool('sub1', 'c1');

    expect(workflowCaptured[0].toolProgressParentId).toBe('c1');
    expect(workflowCaptured[0].toolProgressSink).toBeTruthy();
  });
});

describe('开关开启：子应用事件翻译', () => {
  it('五类 kind 依次发射且 parentId 恒为 call.id', async () => {
    const props = appProps();
    await runToolCall(props);
    await callTool('app1', 'c1');

    const writer = workflowCaptured[0].workflowStreamResponse;
    writer({ event: 'answer', data: textAdaptGptResponse({ reasoning_content: '想' }) });
    writer({ event: 'answer', data: textAdaptGptResponse({ text: '答' }) });
    writer({
      event: 'toolCall',
      data: {
        tool: { id: 'k1', toolName: '搜索', toolAvatar: '', functionName: 'kb', params: '{}' }
      }
    });
    writer({ event: 'toolParams', data: { tool: { id: 'k1', params: '"x"}' } } });
    writer({ event: 'toolResponse', data: { tool: { id: 'k1', response: '结果' } } });

    const progress = progressOf(props);
    expect(progress.map((p: any) => p.kind)).toEqual([
      'reasoning',
      'text',
      'toolCall',
      'toolParams',
      'toolResponse'
    ]);
    expect(progress.every((p: any) => p.parentId === 'c1')).toBe(true);
    expect(progress[0].reasoning).toBe('想');
    expect(progress[1].text).toBe('答');
    expect(progress[2].tool.toolName).toBe('搜索');
    expect(progress[4].tool.response).toBe('结果');
  });

  it('子应用正文/思考不写主会话顶层', async () => {
    const props = appProps();
    await runToolCall(props);
    await callTool('app1', 'c1');

    const writer = workflowCaptured[0].workflowStreamResponse;
    writer({ event: 'answer', data: textAdaptGptResponse({ text: '子正文' }) });
    writer({ event: 'answer', data: textAdaptGptResponse({ reasoning_content: '子思考' }) });

    const events = eventsOf(props);
    expect(events.some((e: any) => e.event === 'answer')).toBe(false);
    expect(events.some((e: any) => e.event === 'fastAnswer')).toBe(false);
  });

  it('空增量丢弃（心跳/空 delta），落库不产生空 text 项', async () => {
    const props = appProps();
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('app1', 'c1');
      const writer = workflowCaptured[0].workflowStreamResponse;
      writer({ event: 'answer', data: textAdaptGptResponse({ text: '' }) });
      writer({ event: 'answer', data: textAdaptGptResponse({ reasoning_content: '' }) });
      writer({ event: 'answer', data: textAdaptGptResponse({}) });
      return { ...agentBase(), assistantMessages: appToolMessages() };
    });

    const res = await runToolCall(props);
    expect(progressOf(props)).toHaveLength(0);
    expect(toolOf(res, 'c1').childProcess).toEqual([]);
  });

  it('开头纯换行丢弃，中间换行保留', async () => {
    const props = appProps();
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('app1', 'c1');
      const writer = workflowCaptured[0].workflowStreamResponse;
      writer({ event: 'answer', data: textAdaptGptResponse({ text: '\n' }) });
      writer({ event: 'answer', data: textAdaptGptResponse({ text: 'a' }) });
      writer({ event: 'answer', data: textAdaptGptResponse({ text: '\n' }) });
      writer({ event: 'answer', data: textAdaptGptResponse({ text: 'b' }) });
      return { ...agentBase(), assistantMessages: appToolMessages() };
    });

    const res = await runToolCall(props);
    expect(progressOf(props).map((p: any) => p.text)).toEqual(['a', '\n', 'b']);
    expect(toolOf(res, 'c1').childProcess).toEqual([{ text: { content: 'a\nb' } }]);
  });

  it('子应用 isFinal 不外泄到主会话', async () => {
    const props = appProps();
    await runToolCall(props);
    await callTool('app1', 'c1');

    const writer = workflowCaptured[0].workflowStreamResponse;
    writer({ event: 'fastAnswer', data: textAdaptGptResponse({ text: '终答', isFinal: true }) });

    const events = eventsOf(props);
    expect(events.some((e: any) => e.event === 'fastAnswer')).toBe(false);
    expect(events.some((e: any) => e.event === 'answer')).toBe(false);
    expect(progressOf(props).map((p: any) => p.kind)).toEqual(['text']);
  });

  it('plan/planStatus/stepTitle 抑制，其余事件原样透传且保留 id', async () => {
    const props = appProps();
    await runToolCall(props);
    await callTool('app1', 'c1');

    const writer = workflowCaptured[0].workflowStreamResponse;
    writer({ id: 'v1', event: 'plan', data: { plan: {} } });
    writer({ id: 'v2', event: 'planStatus', data: { planStatus: { status: 'generating' } } });
    writer({ id: 'v3', event: 'stepTitle', data: { stepTitle: '第一步' } });
    writer({ id: 'v4', event: 'flowNodeStatus', data: { status: 'running' } });
    writer({ id: 'v5', event: 'flowNodeResponse', data: { nodeResponse: {} } });
    writer({ id: 'v6', event: 'updateVariables', data: { variables: {} } });
    writer({ id: 'v7', event: 'sandboxStatus', data: { sandboxStatus: {} } });
    writer({ id: 'v8', event: 'skillCall', data: { skill: {} } });
    writer({ id: 'v9', event: 'error', data: { error: 'e' } });
    writer({ id: 'v10', event: 'workflowDuration', data: { durationSeconds: 1 } });

    const events = eventsOf(props).filter((e: any) => e.id?.startsWith('v'));
    expect(events.map((e: any) => e.event)).toEqual([
      'flowNodeStatus',
      'flowNodeResponse',
      'updateVariables',
      'sandboxStatus',
      'skillCall',
      'error',
      'workflowDuration'
    ]);
    expect(events.map((e: any) => e.id)).toEqual(['v4', 'v5', 'v6', 'v7', 'v8', 'v9', 'v10']);
  });

  it('内层 toolProgress 只转发 SSE，不重复 consume', async () => {
    const props = appProps();
    // 内层循环在子运行期间消费 sink 并经本层 writer 发 SSE
    vi.mocked(runWorkflow).mockImplementationOnce(async (child: any) => {
      workflowCaptured.push(child);
      child.toolProgressSink.consume({
        parentId: 'c1',
        kind: 'toolCall',
        id: 'inner1',
        tool: {
          id: 'inner1',
          toolName: '内层子代理',
          toolAvatar: '',
          functionName: 'sub2',
          params: '',
          childProcess: []
        }
      });
      child.toolProgressSink.consume({ parentId: 'inner1', kind: 'text', text: '内层正文' });
      child.workflowStreamResponse({
        event: 'toolProgress',
        data: { toolProgress: { parentId: 'inner1', kind: 'text', text: '内层正文' } }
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
      await callTool('app1', 'c1');
      return { ...agentBase(), assistantMessages: appToolMessages() };
    });

    const res = await runToolCall(props);
    const forwarded = progressOf(props).filter((p: any) => p.parentId === 'inner1');
    expect(forwarded).toHaveLength(1);

    const inner = toolOf(res, 'c1').childProcess[0].tools[0];
    expect(inner.id).toBe('inner1');
    expect(inner.childProcess).toEqual([{ text: { content: '内层正文' } }]);
  });

  it('只有内层 toolProgress 时不触发兜底重放', async () => {
    const props = appProps();
    vi.mocked(runWorkflow).mockImplementationOnce(async (child: any) => {
      workflowCaptured.push(child);
      child.toolProgressSink.consume({
        parentId: 'c1',
        kind: 'toolCall',
        id: 'inner1',
        tool: {
          id: 'inner1',
          toolName: '内层子代理',
          toolAvatar: '',
          functionName: 'sub2',
          params: '',
          childProcess: []
        }
      });
      child.workflowStreamResponse({
        event: 'toolProgress',
        data: { toolProgress: { parentId: 'inner1', kind: 'text', text: '内层正文' } }
      });
      return {
        toolResponses: '工具输出',
        assistantResponses: [{ text: { content: '不该重放' } }],
        flowUsages: [],
        flowResponses: [],
        runTimes: 1
      };
    });
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('app1', 'c1');
      return { ...agentBase(), assistantMessages: appToolMessages() };
    });

    const res = await runToolCall(props);
    const process = toolOf(res, 'c1').childProcess;
    expect(JSON.stringify(process)).not.toContain('不该重放');
  });

  it('子工具 toolCall progress 保留 incoming childProcess 标记（内层可递归）', async () => {
    const props = appProps();
    await runToolCall(props);
    await callTool('app1', 'c1');

    const writer = workflowCaptured[0].workflowStreamResponse;
    writer({
      event: 'toolCall',
      data: {
        tool: {
          id: 'inner1',
          toolName: '内层子代理',
          toolAvatar: '',
          functionName: 'sub2',
          params: '',
          childProcess: []
        }
      }
    });

    const progress = progressOf(props).find((p: any) => p.kind === 'toolCall');
    expect(progress.tool.childProcess).toEqual([]);
  });

  it('字符串 data：answer 丢弃，其余透传', async () => {
    const props = appProps();
    await runToolCall(props);
    await callTool('app1', 'c1');

    const writer = workflowCaptured[0].workflowStreamResponse;
    writer({ id: 's1', event: 'answer', data: 'raw' });
    writer({ id: 's2', event: 'fastAnswer', data: 'raw' });
    writer({ id: 's3', event: 'flowNodeResponse', data: 'raw' });

    const events = eventsOf(props).filter((e: any) => e.id?.startsWith('s'));
    expect(events.map((e: any) => e.id)).toEqual(['s3']);
    expect(progressOf(props)).toHaveLength(0);
  });

  it('工具事件缺 id 时丢弃且不抛错', async () => {
    const props = appProps();
    await runToolCall(props);
    await callTool('app1', 'c1');

    const writer = workflowCaptured[0].workflowStreamResponse;
    expect(() => {
      writer({ event: 'toolCall', data: { tool: { toolName: '无 id' } } });
      writer({ event: 'toolParams', data: { tool: { params: '{}' } } });
      writer({ event: 'toolResponse', data: { tool: { response: 'r' } } });
      writer({ event: 'toolCall', data: {} });
    }).not.toThrow();
    expect(progressOf(props)).toHaveLength(0);
  });

  it('经包装 writer 的正文不计 streamTracker', async () => {
    const props = appProps({ streamTracker: { count: 0 } });
    await runToolCall(props);
    await callTool('app1', 'c1');

    const writer = workflowCaptured[0].workflowStreamResponse;
    writer({ event: 'answer', data: textAdaptGptResponse({ text: 'a' }) });
    writer({ event: 'answer', data: textAdaptGptResponse({ text: 'b' }) });
    writer({ event: 'answer', data: textAdaptGptResponse({ text: 'c' }) });

    expect(props.streamTracker.count).toBe(0);
  });
});

describe('开关开启：返回值与降级', () => {
  it('assistantMessages 置空，工具响应仍回模型', async () => {
    workflowResponse = { assistantResponses: [{ text: { content: '子正文' } }] };
    const props = appProps();
    await runToolCall(props);
    const res = await callTool('app1', 'c1');

    expect(res.assistantMessages).toEqual([]);
    expect(res.response).toBe('工具输出');
    expect(res.terminalResponse).toBeUndefined();
  });

  it('usages 原样返回，子应用 flowResponses 仍进 toolDispatchFlowResponses', async () => {
    workflowResponse = {
      toolResponses: '工具输出',
      flowUsages: [{ moduleName: '子应用', totalPoints: 3 }],
      flowResponses: [{ nodeId: 'n1' }]
    };
    const props = appProps();
    let toolRes: any;
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      toolRes = await callTool('app1', 'c1');
      return { ...agentBase(), assistantMessages: appToolMessages() };
    });

    const res = await runToolCall(props);
    expect(toolRes.usages).toEqual([{ moduleName: '子应用', totalPoints: 3 }]);
    expect(res.toolDispatchFlowResponses[0].flowResponses).toEqual([{ nodeId: 'n1' }]);
    expect(res.toolDispatchFlowResponses[0].toolResponses).toBe('工具输出');
  });

  it('directOutput 强制失效：无 fastAnswer、无 terminalResponse、无历史补段', async () => {
    const props = appProps({
      runtimeNodes: [
        {
          ...appNode('app1', '子应用', true),
          inputs: [
            { key: NodeInputKeyEnum.directOutput, valueType: 'boolean', value: true },
            { key: 'userChatInput', valueType: 'string', value: '' },
            { key: NodeInputKeyEnum.processInCard, valueType: 'boolean', value: true }
          ]
        }
      ]
    });
    await runToolCall(props);
    const res = await callTool('app1', 'c1');

    expect(eventsOf(props).some((e: any) => e.event === 'fastAnswer')).toBe(false);
    expect(res.terminalResponse).toBeUndefined();
    expect(res.assistantMessages).toEqual([]);
  });

  it('主节点卡片不可见时走存量路径（不包装 writer、不发 progress、正文照旧）', async () => {
    workflowResponse = { assistantResponses: [{ text: { content: '子正文' } }] };
    const props = appProps({ params: { isResponseAnswerText: false, aiChatReasoning: true } });
    await runToolCall(props);
    const res = await callTool('app1', 'c1');

    expect(workflowCaptured[0].workflowStreamResponse).toBe(props.workflowStreamResponse);
    expect(workflowCaptured[0].toolProgressParentId).toBeUndefined();
    expect(progressOf(props)).toHaveLength(0);
    expect(
      res.assistantMessages.some((m: any) => m.role === 'assistant' && m.content === '子正文')
    ).toBe(true);
  });

  it('子应用交互与 toolStop 原样返回', async () => {
    workflowResponse = {
      workflowInteractiveResponse: {
        type: 'toolChildrenInteractive',
        params: { entryNodeIds: ['app1'] }
      },
      flowResponses: [{ toolStop: true }]
    };
    const props = appProps();
    await runToolCall(props);
    const res = await callTool('app1', 'c1');

    expect(res.interactive).toEqual({
      type: 'toolChildrenInteractive',
      params: { entryNodeIds: ['app1'] }
    });
    expect(res.stop).toBe(true);
  });

  it('hideInUI 工具保留标记且 response 不被截断', async () => {
    const props = appProps();
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('app1', 'c1');
      const sink = workflowCaptured[0].toolProgressSink;
      sink.consume({
        parentId: 'c1',
        kind: 'toolCall',
        id: 'k1',
        tool: {
          id: 'k1',
          toolName: '隐藏工具',
          toolAvatar: '',
          functionName: 'hide',
          params: '',
          hideInUI: true
        }
      });
      sink.consume({
        parentId: 'c1',
        kind: 'toolResponse',
        id: 'k1',
        tool: { id: 'k1', response: 'x'.repeat(5000) }
      });
      return { ...agentBase(), assistantMessages: appToolMessages() };
    });

    const res = await runToolCall(props);
    const inner = toolOf(res, 'c1').childProcess[0].tools[0];
    expect(inner.hideInUI).toBe(true);
    expect(inner.response.length).toBe(5000);
  });
});
