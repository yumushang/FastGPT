import { describe, expect, it, vi, beforeEach } from 'vitest';

const workflowCaptured: any[] = [];
let agentCaptured: any = {};

vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  runWorkflow: vi.fn(async (props: any) => {
    workflowCaptured.push(props);
    return {
      toolResponses: '工具输出',
      assistantResponses: [],
      flowUsages: [],
      flowResponses: [],
      runTimes: 1,
      workflowInteractiveResponse: undefined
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
      finish_reason: 'stop'
    };
  })
}));
vi.mock('@fastgpt/service/core/ai/sandbox/toolCall', () => ({
  callSandboxTool: vi.fn()
}));

import { runToolCall } from '@fastgpt/service/core/workflow/dispatch/ai/tool/toolCall';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';

const buildToolNode = (nodeId: string, toolAlias?: string) => ({
  nodeId,
  name: `工具${nodeId}`,
  flowNodeType: FlowNodeTypeEnum.skill,
  intro: '简介',
  toolParams: [],
  ...(toolAlias && { toolAlias })
});

const buildProps = (toolNodes: ReturnType<typeof buildToolNode>[]) =>
  ({
    messages: [{ role: 'user', content: 'q' }],
    toolNodes,
    toolModel: { model: 'm', name: 'm', maxContext: 100000, toolChoice: true },
    runtimeNodes: toolNodes.map((tool) => ({
      nodeId: tool.nodeId,
      name: tool.name,
      flowNodeType: tool.flowNodeType,
      isEntry: false,
      inputs: [{ key: 'userChatInput', valueType: 'string', value: '' }],
      outputs: []
    })),
    runtimeEdges: [],
    params: { isResponseAnswerText: false, useUserConfirm: false },
    checkIsStopping: () => false,
    requestOrigin: '',
    stream: false,
    externalProvider: {},
    workflowStreamResponse: vi.fn(),
    usagePush: vi.fn(),
    runningAppInfo: { id: 'a1', teamId: 't', tmbId: 'm', name: 'app' },
    uid: 'u',
    chatId: 'c',
    histories: []
  }) as any;

const callTool = (name: string, args: Record<string, any> = {}) =>
  agentCaptured.handleToolResponse({
    call: {
      id: 'c1',
      type: 'function',
      function: { name, arguments: JSON.stringify(args) }
    },
    messages: []
  });

const fnNames = () => agentCaptured.body.tools.map((tool: any) => tool.function.name);

beforeEach(() => {
  workflowCaptured.length = 0;
  agentCaptured = {};
});

describe('runToolCall 工具别名（模型侧函数名）', () => {
  it('未配置别名时函数名仍为 nodeId', async () => {
    await runToolCall(buildProps([buildToolNode('tool1')]));

    expect(fnNames()).toEqual(['tool1']);
  });

  it('配置别名后函数名为别名，且按别名调用能路由到原节点', async () => {
    const props = buildProps([buildToolNode('tool1', 'query_order')]);
    await runToolCall(props);

    expect(fnNames()).toEqual(['query_order']);

    const res = await callTool('query_order', { userChatInput: '任务' });

    expect(workflowCaptured).toHaveLength(1);
    expect(
      props.runtimeNodes[0].inputs.find((input: any) => input.key === 'userChatInput').value
    ).toBe('任务');
    expect(res.response).toBeTruthy();
  });

  it('别名与节点 nodeId 冲突时回落 nodeId，历史 nodeId 名仍可解析', async () => {
    const props = buildProps([buildToolNode('tool1', 'tool2'), buildToolNode('tool2')]);
    await runToolCall(props);

    expect(fnNames()).toEqual(['tool1', 'tool2']);

    await callTool('tool1', { userChatInput: '任务' });
    expect(
      props.runtimeNodes[0].inputs.find((input: any) => input.key === 'userChatInput').value
    ).toBe('任务');
  });

  it('别名重复时后者回落 nodeId', async () => {
    await runToolCall(
      buildProps([buildToolNode('tool1', 'same_name'), buildToolNode('tool2', 'same_name')])
    );

    expect(fnNames()).toEqual(['same_name', 'tool2']);
  });
});
