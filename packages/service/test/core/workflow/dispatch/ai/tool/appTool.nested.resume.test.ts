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
import { mergeSubAgentToolItems } from '@fastgpt/global/core/chat/toolProgress';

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

const resumeTool = (id = 'c1', name = 'app1', args = '{"t":"任务"}') =>
  agentCaptured.handleInteractiveTool({
    childrenResponse: { entryNodeIds: [name], type: 'userInput', params: {} },
    toolParams: {
      toolCallId: id,
      memoryRequestMessages: [
        {
          role: 'assistant',
          tool_calls: [{ id, type: 'function', function: { name, arguments: args } }]
        }
      ]
    }
  });

const eventsOf = (props: any) => props.workflowStreamResponse.mock.calls.map(([e]: any) => e);
const progressOf = (props: any) =>
  eventsOf(props)
    .filter((e: any) => e.event === 'toolProgress')
    .map((e: any) => e.data.toolProgress);
const toolsOfRes = (res: any) =>
  res.assistantResponses.flatMap((v: any) => v.tools ?? (v.tool ? [v.tool] : []));
const toolOf = (res: any, id: string) => toolsOfRes(res).find((t: any) => t.id === id);

beforeEach(() => {
  workflowCaptured.length = 0;
  agentCaptured = {};
  workflowResponse = {};
  vi.mocked(runAgentCall).mockClear();
  vi.mocked(runWorkflow).mockClear();
});

describe('落库 childProcess：sink 为主 + 兜底重放', () => {
  it('sink 有进度时不触发兜底重放', async () => {
    const props = appProps();
    vi.mocked(runWorkflow).mockImplementationOnce(async (child: any) => {
      workflowCaptured.push(child);
      // 子运行期间内层已写入进度
      child.toolProgressSink.consume({ parentId: 'c1', kind: 'text', text: '子终答' });
      child.workflowStreamResponse({
        event: 'toolProgress',
        data: { toolProgress: { parentId: 'c1', kind: 'text', text: '子终答' } }
      });
      return {
        toolResponses: '工具输出',
        assistantResponses: [{ text: { content: '兜底不该出现' } }],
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
    expect(toolOf(res, 'c1').childProcess).toEqual([{ text: { content: '子终答' } }]);
  });

  it('子应用无卡片事件时兜底重放 assistantResponses', async () => {
    workflowResponse = {
      assistantResponses: [
        { reasoning: { content: '想' } },
        { text: { content: '答' } },
        {
          tools: [
            {
              id: 'k1',
              toolName: '搜索',
              toolAvatar: '',
              functionName: 'kb',
              params: '{}',
              response: '结果'
            }
          ]
        }
      ]
    };
    const props = appProps();
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('app1', 'c1');
      return { ...agentBase(), assistantMessages: appToolMessages() };
    });

    const res = await runToolCall(props);
    expect(toolOf(res, 'c1').childProcess).toEqual([
      { reasoning: { content: '想' } },
      { text: { content: '答' } },
      {
        id: 'k1',
        tools: [
          {
            id: 'k1',
            toolName: '搜索',
            toolAvatar: '',
            functionName: 'kb',
            params: '{}',
            response: '结果'
          }
        ]
      }
    ]);
  });

  it('兜底重放跳过 plan 系', async () => {
    workflowResponse = {
      assistantResponses: [
        { plan: { planId: 'p1', steps: [] } },
        { planStatus: { status: 'generating' } },
        { stepTitle: '第一步' },
        { text: { content: '答' } }
      ]
    };
    const props = appProps();
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('app1', 'c1');
      return { ...agentBase(), assistantMessages: appToolMessages() };
    });

    const res = await runToolCall(props);
    expect(toolOf(res, 'c1').childProcess).toEqual([{ text: { content: '答' } }]);
  });

  it('兜底重放保留 hideInUI 与内层 childProcess 标记', async () => {
    workflowResponse = {
      assistantResponses: [
        {
          tools: [
            {
              id: 'k1',
              toolName: '隐藏工具',
              toolAvatar: '',
              functionName: 'hide',
              params: '',
              hideInUI: true,
              childProcess: [{ text: { content: '内层' } }]
            }
          ]
        }
      ]
    };
    const props = appProps();
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('app1', 'c1');
      return { ...agentBase(), assistantMessages: appToolMessages() };
    });

    const res = await runToolCall(props);
    const inner = toolOf(res, 'c1').childProcess[0].tools[0];
    expect(inner.hideInUI).toBe(true);
    expect(inner.childProcess).toEqual([{ text: { content: '内层' } }]);
  });

  it('超长过程落库前被压缩', async () => {
    const props = appProps();
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('app1', 'c1');
      workflowCaptured[0].toolProgressSink.consume({
        parentId: 'c1',
        kind: 'text',
        text: 'x'.repeat(5000)
      });
      return { ...agentBase(), assistantMessages: appToolMessages() };
    });

    const res = await runToolCall(props);
    expect(toolOf(res, 'c1').childProcess[0].text.content.length).toBeLessThan(5000);
  });

  it('工具项已存在时只挂 childProcess，不新增合成项', async () => {
    const props = appProps();
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('app1', 'c1');
      workflowCaptured[0].toolProgressSink.consume({
        parentId: 'c1',
        kind: 'text',
        text: '子终答'
      });
      return { ...agentBase(), assistantMessages: appToolMessages() };
    });

    const res = await runToolCall(props);
    expect(toolsOfRes(res).filter((t: any) => t.id === 'c1')).toHaveLength(1);
    expect(toolOf(res, 'c1').childProcess).toEqual([{ text: { content: '子终答' } }]);
  });

  it('跨轮同 id 工具项合并后只留一项，childProcess 递归合并', () => {
    const merged = mergeSubAgentToolItems([
      {
        tools: [
          {
            id: 'c1',
            toolName: '子应用',
            toolAvatar: '',
            functionName: 'app1',
            params: '{"t":"任务"}',
            childProcess: [{ text: { content: '第一轮' } }]
          }
        ]
      },
      {
        tools: [
          {
            id: 'c1',
            toolName: '',
            toolAvatar: '',
            functionName: '',
            params: '',
            response: '工具输出',
            childProcess: [{ text: { content: '续跑' } }]
          }
        ]
      }
    ]);

    const tools = merged.flatMap((v: any) => v.tools ?? []);
    expect(tools).toHaveLength(1);
    expect(tools[0].toolName).toBe('子应用');
    expect(tools[0].response).toBe('工具输出');
    expect(tools[0].childProcess).toEqual([
      { text: { content: '第一轮' } },
      { text: { content: '续跑' } }
    ]);
  });
});

describe('resume 轮', () => {
  it('无锚点时合成同 id 工具项，toolName/params/response 齐备', async () => {
    const props = appProps();
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await resumeTool();
      workflowCaptured[0].toolProgressSink.consume({
        parentId: 'c1',
        kind: 'text',
        text: '续跑答复'
      });
      return { ...agentBase(), assistantMessages: [] };
    });

    const res = await runToolCall(props);
    const tool = toolOf(res, 'c1');
    expect(tool).toBeTruthy();
    expect(tool.toolName).toBe('子应用');
    expect(tool.toolAvatar).toBe('app1-avatar');
    expect(tool.functionName).toBe('app1');
    expect(tool.params).toBe('{"t":"任务"}');
    expect(tool.response).toBe('工具输出');
    expect(tool.childProcess).toEqual([{ text: { content: '续跑答复' } }]);
  });

  it('resume 轮兜底重放写入同一 progressParentId', async () => {
    workflowResponse = { assistantResponses: [{ text: { content: '续跑正文' } }] };
    const props = appProps();
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await resumeTool();
      return { ...agentBase(), assistantMessages: [] };
    });

    const res = await runToolCall(props);
    expect(progressOf(props).every((p: any) => p.parentId === 'c1')).toBe(true);
    expect(toolOf(res, 'c1').childProcess).toEqual([{ text: { content: '续跑正文' } }]);
  });

  it('resume 轮 directOutput 失效：无 fastAnswer、terminalResponse 为空、assistantMessages 置空', async () => {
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
    let toolRes: any;
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      toolRes = await resumeTool();
      return { ...agentBase(), assistantMessages: [] };
    });

    await runToolCall(props);
    expect(eventsOf(props).some((e: any) => e.event === 'fastAnswer')).toBe(false);
    expect(toolRes.terminalResponse).toBeUndefined();
    expect(toolRes.assistantMessages).toEqual([]);
  });

  it('resume 轮开关取入口快照：历史参数无法翻转', async () => {
    const props = appProps({ runtimeNodes: [appNode('app1', '子应用', false)] });
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await resumeTool('c1', 'app1', '{"t":"任务","processInCard":true}');
      return { ...agentBase(), assistantMessages: [] };
    });

    await runToolCall(props);
    expect(workflowCaptured[0].workflowStreamResponse).toBe(props.workflowStreamResponse);
    expect(workflowCaptured[0].toolProgressParentId).toBeUndefined();
    expect(progressOf(props)).toHaveLength(0);
  });

  it('resume 轮子应用抛错：卡片收到 error 进度且异常继续抛出', async () => {
    const props = appProps();
    vi.mocked(runWorkflow).mockImplementationOnce(async () => {
      throw new Error('续跑炸了');
    });
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await expect(resumeTool()).rejects.toThrow('续跑炸了');
      return { ...agentBase(), assistantMessages: [] };
    });

    await runToolCall(props);
    const errors = progressOf(props).filter((p: any) => p.kind === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].parentId).toBe('c1');
    expect(errors[0].text).toBe('续跑炸了');
  });
});
