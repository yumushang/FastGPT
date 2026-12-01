import { describe, expect, it, beforeEach, vi } from 'vitest';
import handler from '@/pages/api/v2/chat/completions';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoChatItem } from '@fastgpt/service/core/chat/chatItemSchema';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { getUser } from '@test/datas/users';
import { getNanoid } from '@fastgpt/global/common/string/tools';

const llmQueue: any[] = [];
const llmTool = (name: string) => {
  const call = { id: `c-${name}`, type: 'function', function: { name, arguments: '{}' } };
  return {
    requestId: 'r',
    answerText: '',
    toolCalls: [call],
    usage: { inputTokens: 1, outputTokens: 1 },
    assistantMessage: { role: 'assistant', content: '', tool_calls: [call] },
    finish_reason: 'tool_calls'
  };
};
const llmText = (text: string) => ({
  requestId: 'r',
  answerText: text,
  toolCalls: [],
  usage: { inputTokens: 1, outputTokens: 1 },
  assistantMessage: { role: 'assistant', content: text },
  finish_reason: 'stop'
});

vi.mock('@fastgpt/service/core/ai/llm/request', async (importOriginal) => ({
  ...((await importOriginal()) as any),
  createLLMResponse: vi.fn(async () => {
    const next = llmQueue.shift();
    return next || llmText('默认回答');
  })
}));
vi.mock('@fastgpt/service/core/ai/llm/compress', async (importOriginal) => ({
  ...((await importOriginal()) as any),
  compressRequestMessages: vi.fn(async ({ messages }: any) => ({ messages })),
  compressToolResponse: vi.fn(async ({ response }: any) => ({ compressed: response }))
}));
vi.mock('@fastgpt/service/core/ai/llm/utils', async (importOriginal) => ({
  ...((await importOriginal()) as any),
  filterGPTMessageByMaxContext: vi.fn(async ({ messages }: any) => messages)
}));
vi.mock('@fastgpt/service/common/string/tiktoken/index', () => ({
  countGptMessagesTokens: vi.fn(async () => 0)
}));
vi.mock('@fastgpt/service/support/wallet/usage/utils', async (importOriginal) => ({
  ...((await importOriginal()) as any),
  formatModelChars2Points: vi.fn(() => ({ totalPoints: 0 }))
}));

const makeMockRes = () => {
  let jsonBody: any;
  const res: any = {
    setHeader: () => {},
    status: () => res,
    end: () => {},
    json: (body: any) => {
      jsonBody = body;
    },
    get jsonBody() {
      return jsonBody;
    },
    writableFinished: false
  };
  return res;
};

const startNode = {
  nodeId: 'start',
  flowNodeType: FlowNodeTypeEnum.workflowStart,
  name: '流程开始',
  intro: '',
  inputs: [
    {
      key: NodeInputKeyEnum.userChatInput,
      renderTypeList: [FlowNodeInputTypeEnum.textarea],
      valueType: 'string',
      value: ''
    }
  ],
  outputs: [
    {
      id: 'userChatInput',
      key: NodeOutputKeyEnum.userChatInput,
      valueType: 'string',
      type: 'static'
    }
  ]
};

const hostNode = {
  nodeId: 'host1',
  flowNodeType: FlowNodeTypeEnum.hostTool,
  name: '获取当前页面信访件信息',
  intro: '调用宿主页面桥接工具',
  inputs: [
    {
      key: NodeInputKeyEnum.hostToolName,
      renderTypeList: [FlowNodeInputTypeEnum.input],
      valueType: 'string',
      value: 'getCurrentXfjInfoForKhzb'
    },
    {
      key: NodeInputKeyEnum.hostToolArgs,
      renderTypeList: [FlowNodeInputTypeEnum.JSONEditor],
      valueType: 'object',
      value: {}
    }
  ],
  outputs: [
    {
      id: NodeOutputKeyEnum.hostToolResult,
      key: NodeOutputKeyEnum.hostToolResult,
      valueType: 'any',
      type: 'static'
    }
  ]
};

const formNode = {
  nodeId: 'form1',
  flowNodeType: FlowNodeTypeEnum.formInput,
  name: '旧交互取数',
  intro: '',
  inputs: [
    {
      key: NodeInputKeyEnum.description,
      renderTypeList: [FlowNodeInputTypeEnum.textarea],
      valueType: 'string',
      value: '{"tool":"getCurrentXfjInfoForKhzb","args":{}}'
    },
    {
      key: NodeInputKeyEnum.userInputForms,
      renderTypeList: [FlowNodeInputTypeEnum.custom],
      valueType: 'any',
      value: [
        {
          key: 'xfjInfo',
          label: '信访件信息',
          type: FlowNodeInputTypeEnum.textarea,
          value: '',
          valueType: 'string',
          required: true
        }
      ]
    }
  ],
  outputs: [
    {
      id: NodeOutputKeyEnum.formInputResult,
      key: NodeOutputKeyEnum.formInputResult,
      valueType: 'object',
      type: 'static'
    }
  ]
};

const edge = (source: string, target: string) => ({
  source,
  target,
  sourceHandle: `${source}-source-right`,
  targetHandle: `${target}-target-left`
});

const toolEdge = (source: string, target: string) => ({
  source,
  target,
  sourceHandle: `${source}-selectedTools`,
  targetHandle: NodeOutputKeyEnum.selectedTools
});

const agentNode = (nodeId: string, type: FlowNodeTypeEnum) => ({
  nodeId,
  flowNodeType: type,
  name: nodeId === 'tools1' ? '信访助理' : '子代理',
  intro: '委派执行',
  inputs: [
    {
      key: NodeInputKeyEnum.aiChatModel,
      renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel],
      valueType: 'string',
      value: 'gpt-5'
    }
  ],
  outputs: [
    {
      id: NodeOutputKeyEnum.selectedTools,
      key: NodeOutputKeyEnum.selectedTools,
      valueType: 'any',
      type: 'static'
    }
  ]
});

describe('hostTool API E2E', () => {
  let user: Awaited<ReturnType<typeof getUser>>;
  beforeEach(async () => {
    user = await getUser(`hosttool-e2e-${getNanoid(6)}`);
    const model = (global as any).llmModelMap.get('gpt-5');
    model.toolChoice = true;
    model.functionCall = true;
    llmQueue.length = 0;
  });

  const createApp = async (nodes: any[], edges: any[]) => {
    const app = await MongoApp.create({
      name: 'hostTool E2E',
      type: AppTypeEnum.advanced,
      teamId: user.teamId,
      tmbId: user.tmbId,
      version: 'v2',
      modules: nodes,
      edges,
      chatConfig: {}
    });
    return String(app._id);
  };

  const send = async (appId: string, chatId: string, content: string) => {
    const res = makeMockRes();
    const req: any = {
      method: 'POST',
      headers: {},
      cookies: {},
      query: {},
      auth: { ...user, appId },
      body: {
        appId,
        chatId,
        stream: false,
        detail: true,
        messages: [{ dataId: getNanoid(24), role: 'user', content }]
      }
    };
    await handler(req, res);
    return res.jsonBody;
  };

  const getInteractive = async (chatId: string) => {
    const items = await MongoChatItem.find({ chatId, obj: 'AI' }).lean();
    for (const item of items) {
      for (const val of (item as any).value || []) {
        let interactive = val.interactive;
        while (interactive?.params?.childrenResponse) {
          interactive = interactive.params.childrenResponse;
        }
        if (interactive) return interactive;
      }
    }
    return undefined;
  };

  it('plain workflow suspends with transport shell and resumes with unwrapped value', async () => {
    const appId = await createApp([startNode, hostNode], [edge('start', 'host1')]);
    const chatId = getNanoid(24);

    await send(appId, chatId, '取信访件信息');
    const interactive = await getInteractive(chatId);
    expect(interactive?.type).toBe('userInput');
    expect(JSON.parse(interactive.params.description)).toEqual({
      tool: 'getCurrentXfjInfoForKhzb',
      args: {}
    });
    expect(interactive.params.inputForm.map((f: any) => f.key)).toEqual([
      NodeOutputKeyEnum.hostToolResult
    ]);
    expect(interactive.entryNodeIds).toEqual(['host1']);

    const body = await send(appId, chatId, JSON.stringify({ hostToolResult: { xfjInfo: '信息' } }));
    const nodeRes = body?.responseData?.find((r: any) => r.nodeId === 'host1');
    expect(nodeRes?.hostToolResult).toEqual({ xfjInfo: '信息' });
    const submitted = await getInteractive(chatId);
    expect(submitted?.params?.submitted).toBe(true);
  });

  it('legacy formInput description path still suspends and resumes alongside hostTool', async () => {
    const appId = await createApp([startNode, formNode], [edge('start', 'form1')]);
    const chatId = getNanoid(24);

    await send(appId, chatId, '旧路径取数');
    const interactive = await getInteractive(chatId);
    expect(interactive?.type).toBe('userInput');
    expect(JSON.parse(interactive.params.description).tool).toBe('getCurrentXfjInfoForKhzb');

    const body = await send(appId, chatId, JSON.stringify({ xfjInfo: '旧路径信息' }));
    const nodeRes = body?.responseData?.find((r: any) => r.nodeId === 'form1');
    expect(nodeRes?.formInputResult).toEqual({ xfjInfo: '旧路径信息' });
  });

  it('toolCall edge suspends with host shell and resume reflows bridge value', async () => {
    llmQueue.push(llmTool('host1'), llmText('汇总完成'));
    const appId = await createApp(
      [startNode, agentNode('tools1', FlowNodeTypeEnum.toolCall), hostNode],
      [edge('start', 'tools1'), toolEdge('tools1', 'host1')]
    );
    const chatId = getNanoid(24);

    await send(appId, chatId, '取信访件信息');
    const interactive = await getInteractive(chatId);
    expect(interactive?.type).toBe('userInput');
    expect(JSON.parse(interactive.params.description).tool).toBe('getCurrentXfjInfoForKhzb');

    const body = await send(
      appId,
      chatId,
      JSON.stringify({ hostToolResult: { xfjInfo: '信息E2E' } })
    );
    expect(JSON.stringify(body?.responseData || [])).toContain('信息E2E');
    expect(body?.content || JSON.stringify(body)).toContain('汇总完成');
  });

  it('nested subAgent suspends and resumes through toolChildrenInteractive shells', async () => {
    llmQueue.push(llmTool('sub1'), llmTool('host1'), llmText('内层完成'), llmText('外层完成'));
    const appId = await createApp(
      [
        startNode,
        agentNode('tools1', FlowNodeTypeEnum.toolCall),
        agentNode('sub1', FlowNodeTypeEnum.subAgent),
        hostNode
      ],
      [edge('start', 'tools1'), toolEdge('tools1', 'sub1'), toolEdge('sub1', 'host1')]
    );
    const chatId = getNanoid(24);

    await send(appId, chatId, '嵌套取数');
    const interactive = await getInteractive(chatId);
    expect(interactive?.type).toBe('userInput');
    expect(JSON.parse(interactive.params.description).tool).toBe('getCurrentXfjInfoForKhzb');

    const body = await send(appId, chatId, JSON.stringify({ hostToolResult: '嵌套值' }));
    expect(JSON.stringify(body?.responseData || [])).toContain('嵌套值');
  });
});
