import { describe, expect, it, vi, beforeEach } from 'vitest';

let agentCaptured: any = {};

vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  runWorkflow: vi.fn(async () => ({
    toolResponses: '工具输出',
    assistantResponses: [],
    flowUsages: [],
    flowResponses: [],
    runTimes: 1,
    workflowInteractiveResponse: undefined
  }))
}));
vi.mock('@fastgpt/service/core/ai/llm/agentCall', () => ({
  runAgentCall: vi.fn(async (props: any) => {
    agentCaptured = props;
    return {
      requestIds: [],
      completeMessages: [],
      inputTokens: 0,
      outputTokens: 0,
      llmTotalPoints: 0,
      compressInputTokens: 0,
      compressOutputTokens: 0,
      childrenUsages: [],
      finish_reason: 'stop',
      assistantMessages: []
    };
  })
}));
vi.mock('@fastgpt/service/core/ai/sandbox/toolCall', () => ({
  callSandboxTool: vi.fn()
}));

import { runToolCall } from '@fastgpt/service/core/workflow/dispatch/ai/tool/toolCall';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { AgentPlanType } from '@fastgpt/global/core/ai/agent/type';

const activePlan: AgentPlanType = {
  planId: 'p1',
  task: '报告',
  description: '',
  source: 'toolCall',
  steps: [{ id: 's1', title: 'a', description: '', status: 'pending' }]
};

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
    node: { nodeId: 'main', flowNodeType: FlowNodeTypeEnum.toolCall },
    toolNodes: [],
    runtimeNodes: [],
    params: { isResponseAnswerText: true, useAgentPlan: true },
    ...over
  }) as any;

const call = (name: string, args: Record<string, any>, id = 'c1') => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args) }
});
const onToolCall = (c: any) => agentCaptured.onToolCall({ call: c });
const handle = (c: any) => agentCaptured.handleToolResponse({ call: c, messages: [] });
const eventsOf = (props: any) => props.workflowStreamResponse.mock.calls.map(([e]: any) => e);
const planEvents = (props: any) => eventsOf(props).filter((e: any) => e.event === 'plan');
const statusEvents = (props: any) => eventsOf(props).filter((e: any) => e.event === 'planStatus');

beforeEach(() => {
  agentCaptured = {};
});

describe('plan 骨架闭环', () => {
  it('update_plan 无 activePlan：不推骨架，失败也不推 plan/failed', async () => {
    const props = base();
    await runToolCall(props);
    const c = call('update_plan', { updates: [{ id: 's1', status: 'in_progress' }] });
    onToolCall(c);
    expect(statusEvents(props).length).toBe(0);

    const res = await handle(c);
    expect(res.response).toContain('no active plan');
    expect(statusEvents(props).length).toBe(0);
    expect(planEvents(props).length).toBe(0);
  });

  it('set_plan 参数非法且无 activePlan：generating 骨架后推 failed 收掉', async () => {
    const props = base();
    await runToolCall(props);
    const c = call('set_plan', {});
    onToolCall(c);
    expect(statusEvents(props).map((e: any) => e.data.planStatus.status)).toEqual(['generating']);

    await handle(c);
    const statuses = statusEvents(props);
    expect(statuses.map((e: any) => e.data.planStatus.status)).toEqual(['generating', 'failed']);
    expect(statuses[0].id).toBe(statuses[1].id);
    expect(planEvents(props).length).toBe(0);
  });

  it('update_plan 步骤 id 不存在：补推当前真实 plan 收掉骨架', async () => {
    const props = base({ activePlan });
    await runToolCall(props);
    const c = call('update_plan', { updates: [{ id: 'nope', status: 'done' }] });
    onToolCall(c);
    expect(statusEvents(props).map((e: any) => e.data.planStatus.status)).toEqual(['updating']);

    const res = await handle(c);
    expect(res.response).toContain('Unknown plan step');
    const plans = planEvents(props);
    expect(plans.length).toBe(1);
    expect(plans[0].data.plan.planId).toBe('p1');
    expect(plans[0].data.plan.steps[0].status).toBe('pending');
  });

  it('成功路径回归：generating→plan、updating→plan 原位刷新', async () => {
    const props = base();
    await runToolCall(props);
    const set = call('set_plan', { name: 't', steps: ['a'] });
    onToolCall(set);
    await handle(set);
    expect(statusEvents(props).map((e: any) => e.data.planStatus.status)).toEqual(['generating']);
    const first = planEvents(props)[0].data.plan;
    expect(first.steps.length).toBe(1);

    const upd = call('update_plan', { updates: [{ id: first.steps[0].id, status: 'done' }] }, 'c2');
    onToolCall(upd);
    await handle(upd);
    expect(statusEvents(props).map((e: any) => e.data.planStatus.status)).toEqual([
      'generating',
      'updating'
    ]);
    const plans = planEvents(props);
    expect(plans.length).toBe(2);
    expect(plans[1].data.plan.steps[0].status).toBe('done');
  });
});
