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
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';

const HOST_NODE_ID = 'host1';

const buildProps = (paramsOver: any = {}, query: any[] = []) =>
  ({
    messages: [{ role: 'user', content: 'q' }],
    toolNodes: [
      {
        nodeId: HOST_NODE_ID,
        name: '获取当前页面信访件信息',
        flowNodeType: FlowNodeTypeEnum.hostTool,
        intro: '调用宿主页面桥接工具获取当前页面数据',
        toolParams: [],
        inputs: [
          { key: NodeInputKeyEnum.hostToolName, value: 'getCurrentXfjInfoForKhzb' },
          { key: NodeInputKeyEnum.hostToolArgs, value: {} }
        ]
      }
    ],
    toolModel: { model: 'm', name: 'm', maxContext: 100000, toolChoice: true },
    runtimeNodes: [
      {
        nodeId: HOST_NODE_ID,
        name: '获取当前页面信访件信息',
        flowNodeType: FlowNodeTypeEnum.hostTool,
        isEntry: false,
        inputs: [
          { key: NodeInputKeyEnum.hostToolName, value: 'getCurrentXfjInfoForKhzb' },
          { key: NodeInputKeyEnum.hostToolArgs, value: {} }
        ],
        outputs: []
      }
    ],
    runtimeEdges: [],
    query,
    params: { isResponseAnswerText: false, ...paramsOver },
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

beforeEach(() => {
  workflowCaptured.length = 0;
  agentCaptured = {};
  workflowResponse = {};
});

describe('hostTool as canvas tool', () => {
  it('exposes a zero-LLM-param tool described by node name and intro', async () => {
    await runToolCall(buildProps());
    const tool = agentCaptured.body.tools.find((t: any) => t.function.name === HOST_NODE_ID);
    expect(tool).toBeDefined();
    expect(tool.function.description).toContain('获取当前页面信访件信息');
    expect(tool.function.description).toContain('调用宿主页面桥接工具');
    expect(Object.keys(tool.function.parameters?.properties || {})).toEqual([]);
  });

  it('bubbles the userInput suspend shell from child workflow', async () => {
    workflowResponse = {
      workflowInteractiveResponse: {
        type: 'userInput',
        params: {
          description: '{"tool":"getCurrentXfjInfoForKhzb","args":{}}',
          inputForm: [{ key: 'hostToolResult' }]
        },
        entryNodeIds: [HOST_NODE_ID]
      }
    };
    await runToolCall(buildProps());
    const res = await agentCaptured.handleToolResponse({
      call: {
        id: 'h1',
        type: 'function',
        function: { name: HOST_NODE_ID, arguments: '{}' }
      },
      messages: []
    });
    expect(res.interactive.type).toBe('userInput');
    expect(res.interactive.entryNodeIds).toEqual([HOST_NODE_ID]);
  });

  it('resume goes through canvas path, not the confirm intercept', async () => {
    const memory = [
      { role: 'user', content: 'q' },
      {
        role: 'assistant',
        tool_calls: [
          {
            id: 'h1',
            type: 'function',
            function: { name: HOST_NODE_ID, arguments: '{}' }
          }
        ]
      },
      { role: 'tool', tool_call_id: 'h1', content: '等待宿主工具' }
    ];
    const childrenResponse = {
      type: 'userInput',
      params: {},
      entryNodeIds: [HOST_NODE_ID]
    };
    await runToolCall(
      buildProps({}, [{ text: { content: JSON.stringify({ hostToolResult: '文本' }) } }])
    );
    const res = await agentCaptured.handleInteractiveTool({
      childrenResponse,
      toolParams: { toolCallId: 'h1', memoryRequestMessages: memory }
    });
    expect(workflowCaptured.length).toBe(1);
    expect(workflowCaptured[0].lastInteractive).toEqual(childrenResponse);
    expect(res.interactive).toBeUndefined();
  });
});
