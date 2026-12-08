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
  vi.mocked(runWorkflow).mockClear();
});

describe('错误终态', () => {
  it('子应用抛错：app 卡片收到 error 进度，异常继续抛出', async () => {
    const props = appProps();
    await runToolCall(props);
    vi.mocked(runWorkflow).mockImplementationOnce(async () => {
      throw new Error('子应用炸了');
    });

    await expect(callTool('app1', 'c1')).rejects.toThrow('子应用炸了');
    const errors = progressOf(props).filter((p: any) => p.kind === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].parentId).toBe('c1');
    expect(errors[0].text).toBe('子应用炸了');
  });

  it('非 Error 抛值也转成文本进度', async () => {
    const props = appProps();
    await runToolCall(props);
    vi.mocked(runWorkflow).mockImplementationOnce(async () => {
      throw '字符串错误';
    });

    await expect(callTool('app1', 'c1')).rejects.toBeTruthy();
    expect(progressOf(props).find((p: any) => p.kind === 'error').text).toBe('字符串错误');
  });

  it('开关关闭时子应用抛错不发卡片 error 进度', async () => {
    const props = appProps({ runtimeNodes: [appNode('app1', '子应用', false)] });
    await runToolCall(props);
    vi.mocked(runWorkflow).mockImplementationOnce(async () => {
      throw new Error('子应用炸了');
    });

    await expect(callTool('app1', 'c1')).rejects.toThrow('子应用炸了');
    expect(progressOf(props)).toHaveLength(0);
  });

  it('嵌套层错误只发一条，parentId 为 app callId（不与外层 emitProgressError 重复）', async () => {
    const outerSink = { consume: vi.fn() };
    const props = base({
      node: { nodeId: 'sub1', flowNodeType: FlowNodeTypeEnum.subAgent },
      toolProgressParentId: 'P',
      toolProgressSink: outerSink,
      toolNodes: [toolNode('app1', '子应用', FlowNodeTypeEnum.appModule)],
      runtimeNodes: [appNode('app1', '子应用', true)],
      params: { isResponseAnswerText: false, aiChatReasoning: true }
    });
    await runToolCall(props);
    vi.mocked(runWorkflow).mockImplementationOnce(async () => {
      throw new Error('嵌套炸了');
    });

    await expect(callTool('app1', 'c1')).rejects.toThrow('嵌套炸了');

    const errors = outerSink.consume.mock.calls
      .map(([p]: any) => p)
      .filter((p: any) => p.kind === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].parentId).toBe('c1');
  });
});

describe('写端过滤与中断', () => {
  it('showNodeStatus=false（toolProgress 被写端过滤）时 sink 仍落库', async () => {
    const forwarded: any[] = [];
    const props = appProps({
      workflowStreamResponse: vi.fn((e: any) => {
        if (e.event === 'toolProgress') return; // statusEvent 被关掉
        forwarded.push(e);
      })
    });
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('app1', 'c1');
      workflowCaptured[0].workflowStreamResponse({
        event: 'answer',
        data: textAdaptGptResponse({ text: '子正文' })
      });
      return { ...agentBase(), assistantMessages: appToolMessages() };
    });

    const res = await runToolCall(props);
    expect(forwarded.some((e: any) => e.event === 'toolProgress')).toBe(false);
    expect(toolOf(res, 'c1').childProcess).toEqual([{ text: { content: '子正文' } }]);
  });

  it('detail=false（子应用只剩 answer 事件）时卡片只含正文，无工具步骤', async () => {
    const props = appProps();
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('app1', 'c1');
      const writer = workflowCaptured[0].workflowStreamResponse;
      writer({ event: 'answer', data: textAdaptGptResponse({ text: '只有正文' }) });
      return { ...agentBase(), assistantMessages: appToolMessages() };
    });

    const res = await runToolCall(props);
    const process = toolOf(res, 'c1').childProcess;
    expect(process).toEqual([{ text: { content: '只有正文' } }]);
    expect(process.some((item: any) => item.tools?.length)).toBe(false);
  });

  it('中断（checkIsStopping）时已收集进度仍落库', async () => {
    const props = appProps({ checkIsStopping: () => true });
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('app1', 'c1');
      workflowCaptured[0].workflowStreamResponse({
        event: 'answer',
        data: textAdaptGptResponse({ text: '中断前正文' })
      });
      return { ...agentBase(), assistantMessages: appToolMessages() };
    });

    const res = await runToolCall(props);
    expect(toolOf(res, 'c1').childProcess).toEqual([{ text: { content: '中断前正文' } }]);
  });
});
