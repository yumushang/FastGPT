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
import { patchConfirmResumeHistories } from '@fastgpt/service/core/workflow/dispatch/utils/confirmResume';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import { getConfirmToolResponseText } from '@fastgpt/global/core/workflow/node/agent/confirmTools';
import { chats2GPTMessages } from '@fastgpt/global/core/chat/adapt';

const answers = { q0: '业务口径' };

const confirmShell = (toolCallId = 'c1'): any => ({
  type: 'toolChildrenInteractive',
  params: {
    childrenResponse: {
      type: 'userInput',
      params: {
        description: '',
        confirmCard: true,
        submitted: false,
        inputForm: [
          {
            key: 'q0',
            type: 'radio',
            label: '口径',
            value: undefined,
            valueType: WorkflowIOValueTypeEnum.string,
            required: true
          }
        ]
      },
      entryNodeIds: ['user_confirm'],
      memoryEdges: [],
      nodeOutputs: []
    },
    toolParams: { memoryRequestMessages: [], toolCallId }
  },
  entryNodeIds: ['toolCallNode'],
  memoryEdges: [],
  nodeOutputs: []
});

const placeholderHistories = (): any[] => [
  { obj: ChatRoleEnum.Human, value: [{ text: { content: '我单位今年信访量' } }] },
  {
    obj: ChatRoleEnum.AI,
    value: [
      {
        tools: [
          {
            id: 'c1',
            toolName: '人工确认',
            toolAvatar: 'x',
            params: '{}',
            response: '等待用户确认：请选择该问题的查询口径。',
            functionName: 'user_confirm'
          }
        ]
      }
    ]
  }
];

const patch = (histories: any[]) =>
  patchConfirmResumeHistories({
    histories,
    lastInteractive: confirmShell('c1'),
    query: [{ text: { content: JSON.stringify(answers) } }]
  });

// 模拟内层 toolCall 的消息组装（tool/index.ts:86 getHistories + :271 chats2GPTMessages）
const innerMessages = (histories: any[]) =>
  chats2GPTMessages({ messages: histories, reserveId: false, reserveTool: true });

const buildProps = (histories: any[]) =>
  ({
    messages: innerMessages(histories),
    toolNodes: [
      {
        nodeId: 'tool1',
        name: '工具1',
        flowNodeType: FlowNodeTypeEnum.skill,
        intro: '简介',
        toolParams: []
      }
    ],
    toolModel: { model: 'm', name: 'm', maxContext: 100000, toolChoice: true },
    runtimeNodes: [
      {
        nodeId: 'tool1',
        name: '工具1',
        flowNodeType: FlowNodeTypeEnum.skill,
        isEntry: false,
        inputs: [],
        outputs: []
      }
    ],
    runtimeEdges: [],
    query: [{ text: { content: '我单位今年信访量' } }],
    params: { isResponseAnswerText: false },
    checkIsStopping: () => false,
    requestOrigin: '',
    stream: false,
    externalProvider: {},
    workflowStreamResponse: vi.fn(),
    usagePush: vi.fn(),
    runningAppInfo: { id: 'a1', teamId: 't', tmbId: 'm', name: 'app' },
    uid: 'u',
    chatId: 'c',
    histories
  }) as any;

beforeEach(() => {
  workflowCaptured.length = 0;
  agentCaptured = {};
});

describe('user_confirm resume same-round inheritance', () => {
  it('inner toolCall reads the patched answer from inherited histories', async () => {
    const histories = placeholderHistories();
    patch(histories); // 模拟根 runWorkflow 已 patch 共享 histories

    await runToolCall(buildProps(histories));
    const toolMsg = agentCaptured.body.messages.find(
      (m: any) => m.role === 'tool' && m.tool_call_id === 'c1'
    );
    expect(toolMsg.content).toBe(getConfirmToolResponseText(answers));
    expect(toolMsg.content).not.toContain('等待用户确认');
  });

  it('child runWorkflow inherits the same patched histories reference', async () => {
    const histories = placeholderHistories();
    patch(histories);

    await runToolCall(buildProps(histories));
    // 画布节点 resume 路径会 runWorkflow({...workflowProps})，histories 按引用下传
    await agentCaptured.handleInteractiveTool({
      childrenResponse: { type: 'userSelect', params: {}, entryNodeIds: ['tool1'] },
      toolParams: {
        toolCallId: 'c9',
        memoryRequestMessages: [
          {
            role: 'assistant',
            tool_calls: [
              { id: 'c9', type: 'function', function: { name: 'tool1', arguments: '{}' } }
            ]
          }
        ]
      }
    });

    expect(workflowCaptured.length).toBe(1);
    expect(workflowCaptured[0].histories).toBe(histories);
    const childTool = workflowCaptured[0].histories
      .find((i: any) => i.obj === ChatRoleEnum.AI)
      .value[0].tools.find((t: any) => t.id === 'c1');
    expect(childTool.response).toBe(getConfirmToolResponseText(answers));
  });

  it('without patch the inner toolCall still sees the placeholder (regression baseline)', async () => {
    const histories = placeholderHistories();
    await runToolCall(buildProps(histories));
    const toolMsg = agentCaptured.body.messages.find(
      (m: any) => m.role === 'tool' && m.tool_call_id === 'c1'
    );
    expect(toolMsg.content).toContain('等待用户确认');
  });

  it('history rebuild of patched histories carries the answer', () => {
    const histories = placeholderHistories();
    patch(histories);
    const messages = chats2GPTMessages({
      messages: histories,
      reserveId: false,
      reserveTool: true
    });
    const toolMsg = messages.find(
      (m) => m.role === 'tool' && (m as { tool_call_id?: string }).tool_call_id === 'c1'
    );
    expect(toolMsg?.content).toBe(getConfirmToolResponseText(answers));
  });
});
