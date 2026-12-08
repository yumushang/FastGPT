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
import {
  applySetPlan,
  applyPlanUpdate
} from '@fastgpt/service/core/workflow/dispatch/ai/tool/plan/state';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';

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

const rtNode = (nodeId: string, name: string, flowNodeType: string) => ({
  nodeId,
  name,
  flowNodeType,
  isEntry: false,
  inputs: [
    { key: 'directOutput', valueType: 'boolean', value: false },
    { key: 'userChatInput', valueType: 'string', value: '' }
  ],
  outputs: []
});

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

/** 主节点（toolCall）调用子代理 sub1 */
const mainProps = (over: any = {}) =>
  base({
    node: { nodeId: 'main', flowNodeType: FlowNodeTypeEnum.toolCall },
    toolNodes: [toolNode('sub1', '财务子代理', FlowNodeTypeEnum.subAgent)],
    runtimeNodes: [rtNode('sub1', '财务子代理', FlowNodeTypeEnum.subAgent)],
    params: { isResponseAnswerText: true, aiChatReasoning: true },
    ...over
  });

/** 子代理自身循环（node=subAgent + parentId），内部调用技能工具 kb */
const loopProps = (over: any = {}) =>
  base({
    node: { nodeId: 'sub1', flowNodeType: FlowNodeTypeEnum.subAgent },
    toolProgressParentId: 'P',
    toolNodes: [toolNode('kb', '知识库搜索', FlowNodeTypeEnum.skill)],
    runtimeNodes: [rtNode('kb', '知识库搜索', FlowNodeTypeEnum.skill)],
    params: { isResponseAnswerText: false, aiChatReasoning: true },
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

beforeEach(() => {
  workflowCaptured.length = 0;
  agentCaptured = {};
  workflowResponse = {};
  vi.mocked(runAgentCall).mockClear();
});

describe('主节点路径零影响', () => {
  it('不发 toolProgress，旧事件照旧，子代理工具带 childProcess 标记', async () => {
    const props = mainProps();
    await runToolCall(props);
    agentCaptured.onReasoning({ text: '想' });
    agentCaptured.onStreaming({ text: '答' });
    agentCaptured.onToolCall({
      call: { id: 'c1', function: { name: 'sub1', arguments: '{}' } }
    });
    agentCaptured.onToolParam({ tool: { id: 'c1', function: { name: 'sub1' } }, params: '{}' });
    await callTool('sub1', 'c1');

    const events = eventsOf(props);
    expect(events.some((e: any) => e.event === 'toolProgress')).toBe(false);
    expect(events.map((e: any) => e.event)).toEqual(
      expect.arrayContaining(['answer', 'toolCall', 'toolParams', 'toolResponse'])
    );
    const toolCall = events.find((e: any) => e.event === 'toolCall');
    expect(toolCall.data.tool.childProcess).toEqual([]);
  });

  it('非子代理工具不带 childProcess 标记', async () => {
    const props = mainProps({
      toolNodes: [toolNode('kb', '搜索', FlowNodeTypeEnum.skill)],
      runtimeNodes: [rtNode('kb', '搜索', FlowNodeTypeEnum.skill)]
    });
    await runToolCall(props);
    agentCaptured.onToolCall({ call: { id: 'c1', function: { name: 'kb', arguments: '{}' } } });
    const toolCall = eventsOf(props).find((e: any) => e.event === 'toolCall');
    expect(toolCall.data.tool.childProcess).toBeUndefined();
  });

  it('正文增量照常计入 streamTracker', async () => {
    const props = mainProps({ streamTracker: { count: 0 } });
    await runToolCall(props);
    agentCaptured.onStreaming({ text: '答' });
    expect(props.streamTracker.count).toBe(1);
  });
});

describe('子代理循环改道发射', () => {
  it('五类 kind 依次发射且 parentId 恒为归属卡片 id，旧事件全不发', async () => {
    const props = loopProps();
    await runToolCall(props);
    agentCaptured.onReasoning({ text: '想' });
    agentCaptured.onStreaming({ text: '答' });
    agentCaptured.onToolCall({ call: { id: 'k1', function: { name: 'kb', arguments: '{"q":' } } });
    agentCaptured.onToolParam({ tool: { id: 'k1', function: { name: 'kb' } }, params: '"x"}' });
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
    expect(progress[2].tool.toolName).toBe('知识库搜索');
    expect(progress[4].tool.response).toBe('工具输出');
    expect(eventsOf(props).every((e: any) => e.event === 'toolProgress')).toBe(true);
  });

  it('正文增量不计 streamTracker（保住父层 directOutput 补推去重）', async () => {
    const props = loopProps({ streamTracker: { count: 0 } });
    await runToolCall(props);
    agentCaptured.onStreaming({ text: '答' });
    expect(props.streamTracker.count).toBe(0);
  });

  it('aiChatReasoning 关闭时不发思考进度', async () => {
    const props = loopProps({ params: { isResponseAnswerText: false, aiChatReasoning: false } });
    await runToolCall(props);
    agentCaptured.onReasoning({ text: '想' });
    expect(progressOf(props)).toHaveLength(0);
  });

  it('plan/planStatus 抑制，不外泄到主消息计划卡', async () => {
    const planArgs = { name: '计划', steps: ['第一步'] };
    const loop = loopProps({
      params: { isResponseAnswerText: false, aiChatReasoning: true, useAgentPlan: true }
    });
    await runToolCall(loop);
    agentCaptured.onToolCall({
      call: { id: 'p1', function: { name: 'set_plan', arguments: JSON.stringify(planArgs) } }
    });
    await callTool('set_plan', 'p1', planArgs);
    expect(eventsOf(loop).map((e: any) => e.event)).not.toContain('planStatus');
    expect(eventsOf(loop).map((e: any) => e.event)).not.toContain('plan');

    const main = mainProps({
      params: { isResponseAnswerText: true, aiChatReasoning: true, useAgentPlan: true }
    });
    await runToolCall(main);
    agentCaptured.onToolCall({
      call: { id: 'p2', function: { name: 'set_plan', arguments: JSON.stringify(planArgs) } }
    });
    await callTool('set_plan', 'p2', planArgs);
    expect(eventsOf(main).map((e: any) => e.event)).toContain('planStatus');
    expect(eventsOf(main).map((e: any) => e.event)).toContain('plan');
  });

  it('directOutput 补推仍走 fastAnswer+isFinal，不改道进卡片', async () => {
    const props = loopProps({
      runtimeNodes: [
        {
          ...rtNode('kb', '知识库搜索', FlowNodeTypeEnum.skill),
          inputs: [
            { key: 'directOutput', valueType: 'boolean', value: true },
            { key: 'userChatInput', valueType: 'string', value: '' }
          ]
        }
      ]
    });
    await runToolCall(props);
    await callTool('kb', 'k1');
    const fast = eventsOf(props).filter((e: any) => e.event === 'fastAnswer');
    expect(fast).toHaveLength(1);
    expect(fast[0].data.choices[0].delta.isFinal).toBe(true);
  });

  it('node 缺失时不抛错（buildProps 无 node 字段的存量形态）', async () => {
    const props = loopProps();
    delete props.node;
    await runToolCall(props);
    agentCaptured.onStreaming({ text: '答' });
    expect(progressOf(props)).toHaveLength(0);
  });
});

describe('parentId 归属 gate', () => {
  it('主节点卡片可见时挂 parentId 与 sink', async () => {
    const props = mainProps();
    await runToolCall(props);
    await callTool('sub1', 'c1');
    expect(workflowCaptured[0].toolProgressParentId).toBe('c1');
    expect(workflowCaptured[0].toolProgressSink).toBeTruthy();
  });

  it('主节点 isResponseAnswerText=false 时不挂 parentId（防凭空造卡）', async () => {
    const props = mainProps({ params: { isResponseAnswerText: false } });
    await runToolCall(props);
    await callTool('sub1', 'c1');
    expect(workflowCaptured[0].toolProgressParentId).toBeUndefined();
    expect(workflowCaptured[0].toolProgressSink).toBeUndefined();
  });

  it('非子代理被调工具不挂 parentId', async () => {
    const props = mainProps({
      toolNodes: [toolNode('kb', '搜索', FlowNodeTypeEnum.skill)],
      runtimeNodes: [rtNode('kb', '搜索', FlowNodeTypeEnum.skill)]
    });
    await runToolCall(props);
    await callTool('kb', 'c1');
    expect(workflowCaptured[0].toolProgressParentId).toBeUndefined();
  });

  it('嵌套：内层子代理循环调用子代理时挂内层 callId，且沿用外层 sink', async () => {
    const outerSink = { consume: vi.fn() };
    const props = loopProps({
      toolProgressSink: outerSink,
      toolNodes: [toolNode('sub2', '内层子代理', FlowNodeTypeEnum.subAgent)],
      runtimeNodes: [rtNode('sub2', '内层子代理', FlowNodeTypeEnum.subAgent)]
    });
    await runToolCall(props);
    await callTool('sub2', 'c2');
    expect(workflowCaptured[0].toolProgressParentId).toBe('c2');
    expect(workflowCaptured[0].toolProgressSink).toBe(outerSink);
  });

  it('内层循环自身不建收集器', async () => {
    const props = loopProps();
    await runToolCall(props);
    await callTool('kb', 'k1');
    expect(workflowCaptured[0].toolProgressSink).toBeUndefined();
  });
});

describe('落库 childProcess', () => {
  const subAgentMessages = [
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'sub1', arguments: '{"t":"任务"}' } }
      ]
    },
    { role: 'tool', tool_call_id: 'c1', content: '子终答' }
  ];

  it('工具项 childProcess 与事件流合并结果一致', async () => {
    const props = mainProps();
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('sub1', 'c1', { t: '任务' });
      const sink = workflowCaptured[0].toolProgressSink;
      sink.consume({ parentId: 'c1', kind: 'reasoning', reasoning: '想' });
      sink.consume({
        parentId: 'c1',
        kind: 'toolCall',
        id: 'k1',
        tool: { id: 'k1', toolName: '搜索', toolAvatar: '', functionName: 'kb', params: '{}' }
      });
      sink.consume({
        parentId: 'c1',
        kind: 'toolResponse',
        id: 'k1',
        tool: { id: 'k1', response: '结果' }
      });
      sink.consume({ parentId: 'c1', kind: 'text', text: '子终答' });
      return { ...agentBase(), assistantMessages: subAgentMessages };
    });

    const res = await runToolCall(props);
    const tool = res.assistantResponses
      .flatMap((v: any) => v.tools ?? [])
      .find((t: any) => t.id === 'c1');
    expect(tool.childProcess).toEqual([
      { reasoning: { content: '想' } },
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
      },
      { text: { content: '子终答' } }
    ]);
  });

  it('嵌套进度归内层工具项，不串到外层', async () => {
    const props = mainProps();
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('sub1', 'c1');
      const sink = workflowCaptured[0].toolProgressSink;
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
      sink.consume({ parentId: 'c2', kind: 'text', text: '内层正文' });
      sink.consume({ parentId: 'c1', kind: 'text', text: '外层正文' });
      return { ...agentBase(), assistantMessages: subAgentMessages };
    });

    const res = await runToolCall(props);
    const outer = res.assistantResponses
      .flatMap((v: any) => v.tools ?? [])
      .find((t: any) => t.id === 'c1');
    expect(outer.childProcess[1].text.content).toBe('外层正文');
    const inner = outer.childProcess[0].tools[0];
    expect(inner.id).toBe('c2');
    expect(inner.childProcess).toEqual([{ text: { content: '内层正文' } }]);
  });

  it('超长过程落库前被压缩', async () => {
    const props = mainProps();
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('sub1', 'c1');
      const sink = workflowCaptured[0].toolProgressSink;
      sink.consume({ parentId: 'c1', kind: 'text', text: 'x'.repeat(5000) });
      return { ...agentBase(), assistantMessages: subAgentMessages };
    });
    const res = await runToolCall(props);
    const tool = res.assistantResponses
      .flatMap((v: any) => v.tools ?? [])
      .find((t: any) => t.id === 'c1');
    expect(tool.childProcess[0].text.content.length).toBeLessThan(5000);
  });

  it('resume 轮无锚点时合成同 id 工具项并带本轮结果', async () => {
    const props = mainProps();
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await p.handleInteractiveTool({
        childrenResponse: { entryNodeIds: ['sub1'], type: 'userInput', params: {} },
        toolParams: {
          toolCallId: 'c1',
          memoryRequestMessages: [
            {
              role: 'assistant',
              tool_calls: [
                {
                  id: 'c1',
                  type: 'function',
                  function: { name: 'sub1', arguments: '{"t":"任务"}' }
                }
              ]
            }
          ]
        }
      });
      const sink = workflowCaptured[0].toolProgressSink;
      sink.consume({ parentId: 'c1', kind: 'text', text: '续跑答复' });
      return { ...agentBase(), assistantMessages: [] };
    });

    const res = await runToolCall(props);
    const tool = res.assistantResponses
      .flatMap((v: any) => v.tools ?? [])
      .find((t: any) => t.id === 'c1');
    expect(tool).toBeTruthy();
    expect(tool.toolName).toBe('财务子代理');
    expect(tool.response).toBe('工具输出');
    expect(tool.childProcess).toEqual([{ text: { content: '续跑答复' } }]);
  });

  it('无子代理调用时 assistantResponses 逐字不变', async () => {
    const props = mainProps({
      toolNodes: [toolNode('kb', '搜索', FlowNodeTypeEnum.skill)],
      runtimeNodes: [rtNode('kb', '搜索', FlowNodeTypeEnum.skill)]
    });
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('kb', 'c1');
      return {
        ...agentBase(),
        assistantMessages: [
          {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'c1', type: 'function', function: { name: 'kb', arguments: '{}' } }]
          },
          { role: 'tool', tool_call_id: 'c1', content: '结果' }
        ]
      };
    });
    const res = await runToolCall(props);
    const tool = res.assistantResponses
      .flatMap((v: any) => v.tools ?? [])
      .find((t: any) => t.id === 'c1');
    expect(tool.childProcess).toBeUndefined();
  });
});

describe('循环结束 plan 收尾', () => {
  const runningPlan = () => {
    const plan = applySetPlan({ input: { name: 'p', steps: ['a', 'b'] } }).plan;
    return applyPlanUpdate({
      plan,
      update: { updates: [{ id: plan.steps[0].id, status: 'in_progress' }] }
    }).plan;
  };
  const planParams = { isResponseAnswerText: true, aiChatReasoning: true, useAgentPlan: true };
  const planEventsOf = (props: any) => eventsOf(props).filter((e: any) => e.event === 'plan');

  it('干净结束收尾 in_progress 并补推一次 plan 事件', async () => {
    const plan = runningPlan();
    const props = mainProps({ params: planParams, activePlan: plan });
    const res = await runToolCall(props);

    const events = planEventsOf(props);
    expect(events).toHaveLength(1);
    expect(events[0].id).toBeTruthy();
    expect(events[0].data.plan.steps.map((s: any) => s.status)).toEqual(['done', 'pending']);
    expect(res.assistantResponses[0].plan?.planId).toBe(plan.planId);
    expect(res.assistantResponses[0].plan?.steps[0].status).toBe('done');
    expect(res.assistantResponses[0].tools).toBeUndefined();
  });

  it('非干净结束（tool_calls/出错/交互挂起）不收尾不补推', async () => {
    const extras = [
      { finish_reason: 'tool_calls' },
      { error: 'boom' },
      { interactiveResponse: { type: 'toolChildrenInteractive', params: {} } }
    ];
    for (const extra of extras) {
      const plan = runningPlan();
      const props = mainProps({ params: planParams, activePlan: plan });
      vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
        agentCaptured = p;
        return { ...agentBase(), assistantMessages: [], ...extra };
      });
      const res = await runToolCall(props);
      expect(planEventsOf(props)).toHaveLength(0);
      expect(res.assistantResponses[0].plan?.steps[0].status).toBe('in_progress');
    }
  });

  it('用户中止不收尾', async () => {
    const plan = runningPlan();
    const props = mainProps({
      params: planParams,
      activePlan: plan,
      checkIsStopping: () => true
    });
    const res = await runToolCall(props);
    expect(planEventsOf(props)).toHaveLength(0);
    expect(res.assistantResponses[0].plan?.steps[0].status).toBe('in_progress');
  });

  it('直出成品答复（finish_reason 非 stop）也收尾', async () => {
    const plan = runningPlan();
    const props = mainProps({ params: planParams, activePlan: plan });
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      return {
        ...agentBase(),
        assistantMessages: [],
        finish_reason: 'tool_calls',
        terminalResponse: '成品'
      };
    });
    const res = await runToolCall(props);
    expect(planEventsOf(props)).toHaveLength(1);
    expect(res.assistantResponses[0].plan?.steps[0].status).toBe('done');
  });

  it('子代理循环只收尾状态不推事件', async () => {
    const plan = runningPlan();
    const props = loopProps({
      params: { isResponseAnswerText: false, aiChatReasoning: true, useAgentPlan: true },
      activePlan: plan
    });
    const res = await runToolCall(props);
    expect(eventsOf(props).map((e: any) => e.event)).not.toContain('plan');
    expect(progressOf(props)).toHaveLength(0);
    expect(res.assistantResponses[0].plan?.steps[0].status).toBe('done');
  });

  it('续跑轮普通工具调用后头部裸 plan、工具顺序不变', async () => {
    const plan = runningPlan();
    const props = mainProps({
      params: planParams,
      activePlan: plan,
      toolNodes: [toolNode('kb', '搜索', FlowNodeTypeEnum.skill)],
      runtimeNodes: [rtNode('kb', '搜索', FlowNodeTypeEnum.skill)]
    });
    vi.mocked(runAgentCall).mockImplementationOnce(async (p: any) => {
      agentCaptured = p;
      await callTool('kb', 't1');
      return {
        ...agentBase(),
        assistantMessages: [
          {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 't1', type: 'function', function: { name: 'kb', arguments: '{}' } }]
          },
          { role: 'tool', tool_call_id: 't1', content: '结果' }
        ]
      };
    });
    const res = await runToolCall(props);
    expect(res.assistantResponses[0].plan?.planId).toBe(plan.planId);
    expect(res.assistantResponses[0].tools).toBeUndefined();
    expect(res.assistantResponses[1].tools?.map((t: any) => t.id)).toEqual(['t1']);
  });
});

describe('plan 维护协议注入', () => {
  it('useAgentPlan 时注入系统协议且工具描述含步骤边界约束', async () => {
    const props = mainProps({
      params: { isResponseAnswerText: true, aiChatReasoning: true, useAgentPlan: true }
    });
    await runToolCall(props);

    const system = agentCaptured.body.messages.find((m: any) => m.role === 'system');
    expect(system.content).toContain('update_plan');
    expect(system.content).toContain('in_progress');
    expect(system.content).toContain('禁止连续执行两个步骤而不更新计划');

    const upd = agentCaptured.body.tools.find((t: any) => t.function.name === 'update_plan');
    expect(upd.function.description).toContain('step boundary');
    const set = agentCaptured.body.tools.find((t: any) => t.function.name === 'set_plan');
    expect(set.function.description).toContain('mark the first step in_progress');
  });

  it('已有 system 提示词时追加而非覆盖', async () => {
    const props = mainProps({
      messages: [
        { role: 'system', content: '原有系统提示词' },
        { role: 'user', content: 'q' }
      ],
      params: { isResponseAnswerText: true, aiChatReasoning: true, useAgentPlan: true }
    });
    await runToolCall(props);
    const system = agentCaptured.body.messages.find((m: any) => m.role === 'system');
    expect(system.content).toContain('原有系统提示词');
    expect(system.content).toContain('禁止连续执行两个步骤而不更新计划');
  });

  it('未开启 useAgentPlan 不注入协议与 plan 工具', async () => {
    const props = mainProps();
    await runToolCall(props);
    const system = agentCaptured.body.messages.find((m: any) => m.role === 'system');
    expect(system?.content ?? '').not.toContain('禁止连续执行两个步骤而不更新计划');
    expect(agentCaptured.body.tools.some((t: any) => t.function.name === 'update_plan')).toBe(
      false
    );
  });
});
