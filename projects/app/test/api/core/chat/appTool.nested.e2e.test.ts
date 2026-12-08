import { describe, expect, it, beforeEach, vi } from 'vitest';
import handler from '@/pages/api/v2/chat/completions';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoChatItem } from '@fastgpt/service/core/chat/chatItemSchema';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  FlowNodeTypeEnum,
  FlowNodeInputTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { getUser } from '@test/datas/users';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { createLLMResponse } from '@fastgpt/service/core/ai/llm/request';

const llmQueue: any[] = [];
const llmCaptured: any[] = [];
const llmTool = (name: string, args: Record<string, any> = {}) => {
  const call = {
    id: `c-${name}-${llmCaptured.length}`,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) }
  };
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
  createLLMResponse: vi.fn(async (props: any) => {
    llmCaptured.push(
      JSON.parse(JSON.stringify({ tools: props.body?.tools, messages: props.body?.messages }))
    );
    const next = llmQueue.shift();
    for (const call of next?.toolCalls ?? []) {
      props.onToolCall?.({ call });
      props.onToolParam?.({ tool: call, params: call.function.arguments });
    }
    if (next?.answerText) props.onStreaming?.({ text: next.answerText });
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

const edge = (source: string, target: string) => ({
  source,
  target,
  sourceHandle: `${source}-source-right`,
  targetHandle: `${target}-target-left`
});
const toolEdge = (source: string, target: string) => ({
  source,
  target,
  sourceHandle: 'selectedTools',
  targetHandle: NodeOutputKeyEnum.selectedTools
});

const agentNode = (nodeId: string, type: FlowNodeTypeEnum, name: string) => ({
  nodeId,
  flowNodeType: type,
  name,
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
      id: 'selectedTools',
      key: NodeOutputKeyEnum.selectedTools,
      valueType: 'any',
      type: 'static'
    }
  ]
});

const appToolNode = (childAppId: string, processInCard: boolean) => ({
  nodeId: 'app1',
  flowNodeType: FlowNodeTypeEnum.appModule,
  name: '子应用',
  intro: '子应用工具',
  pluginId: childAppId,
  version: '',
  inputs: [
    {
      key: NodeInputKeyEnum.userChatInput,
      renderTypeList: [FlowNodeInputTypeEnum.textarea],
      valueType: 'string',
      value: '',
      toolDescription: '用户问题'
    },
    {
      key: NodeInputKeyEnum.directOutput,
      renderTypeList: [FlowNodeInputTypeEnum.switch],
      valueType: 'boolean',
      value: false
    },
    {
      key: NodeInputKeyEnum.visibleToMain,
      renderTypeList: [FlowNodeInputTypeEnum.switch],
      valueType: 'boolean',
      value: false
    },
    {
      key: NodeInputKeyEnum.processInCard,
      renderTypeList: [FlowNodeInputTypeEnum.switch],
      valueType: 'boolean',
      value: processInCard
    }
  ],
  outputs: []
});

describe('appModule 工具「过程收进卡片」e2e', () => {
  let user: Awaited<ReturnType<typeof getUser>>;
  beforeEach(async () => {
    user = await getUser(`apptool-e2e-${getNanoid(6)}`);
    const model = (global as any).llmModelMap.get('gpt-5');
    model.toolChoice = true;
    model.functionCall = true;
    llmQueue.length = 0;
    llmCaptured.length = 0;
  });

  const createChildApp = async () => {
    const child = await MongoApp.create({
      name: '子应用',
      type: AppTypeEnum.advanced,
      teamId: user.teamId,
      tmbId: user.tmbId,
      version: 'v2',
      modules: [startNode, agentNode('child1', FlowNodeTypeEnum.toolCall, '子应用助理')],
      edges: [edge('start', 'child1')],
      chatConfig: {}
    });
    return String(child._id);
  };

  const createMainApp = async (childAppId: string, processInCard: boolean) => {
    const app = await MongoApp.create({
      name: 'appTool E2E',
      type: AppTypeEnum.advanced,
      teamId: user.teamId,
      tmbId: user.tmbId,
      version: 'v2',
      modules: [
        startNode,
        agentNode('tools1', FlowNodeTypeEnum.toolCall, '主助理'),
        appToolNode(childAppId, processInCard)
      ],
      edges: [edge('start', 'tools1'), toolEdge('tools1', 'app1')],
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

  const getValues = async (chatId: string) => {
    const items = await MongoChatItem.find({ chatId, obj: 'AI' }).lean();
    return items.flatMap((item: any) => item.value ?? []);
  };

  const getAppTools = (values: any[]) =>
    values
      .flatMap((v: any) => v.tools ?? (v.tool ? [v.tool] : []))
      .filter((t: any) => t.functionName === 'app1');

  const mainRequests = () =>
    llmCaptured.filter((c: any) => c.tools?.some((t: any) => t.function?.name === 'app1'));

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

  it('开关关闭：子应用正文进主消息顶层，工具项无 childProcess（现状不变）', async () => {
    llmQueue.push(
      llmTool('app1', { userChatInput: '子任务' }),
      llmText('子应用答复'),
      llmText('汇总完成')
    );
    const childAppId = await createChildApp();
    const appId = await createMainApp(childAppId, false);
    const chatId = getNanoid(24);
    await send(appId, chatId, '问一句');

    const values = await getValues(chatId);
    const topTexts = values.filter((v: any) => v.text?.content).map((v: any) => v.text.content);
    expect(topTexts.some((text: string) => text.includes('子应用答复'))).toBe(true);
    expect(topTexts.some((text: string) => text.includes('汇总完成'))).toBe(true);

    const appTools = getAppTools(values);
    expect(appTools).toHaveLength(1);
    expect(appTools[0].childProcess).toBeUndefined();
  });

  it('开关开启：过程与正文收进工具卡片，主消息顶层不再出现子应用正文', async () => {
    llmQueue.push(
      llmTool('app1', { userChatInput: '子任务' }),
      llmText('子应用答复'),
      llmText('汇总完成')
    );
    const childAppId = await createChildApp();
    const appId = await createMainApp(childAppId, true);
    const chatId = getNanoid(24);
    await send(appId, chatId, '问一句');

    const values = await getValues(chatId);
    const topTexts = values.filter((v: any) => v.text?.content).map((v: any) => v.text.content);
    expect(topTexts.some((text: string) => text.includes('子应用答复'))).toBe(false);
    expect(topTexts.some((text: string) => text.includes('汇总完成'))).toBe(true);

    const appTools = getAppTools(values);
    expect(appTools).toHaveLength(1);
    expect(Array.isArray(appTools[0].childProcess)).toBe(true);
    expect(appTools[0].childProcess.some((v: any) => v.text?.content?.includes('子应用答复'))).toBe(
      true
    );

    // 上下文收窄：主节点后续请求不再携带子应用正文段落
    const mainReqs = mainRequests();
    expect(mainReqs.length).toBeGreaterThan(1);
    const lastMain = mainReqs[mainReqs.length - 1];
    const assistantContents = (lastMain.messages ?? [])
      .filter((m: any) => m.role === 'assistant')
      .map((m: any) => (typeof m.content === 'string' ? m.content : ''));
    expect(assistantContents.some((c: string) => c.includes('子应用答复'))).toBe(false);
  });

  it('子应用内人工确认挂起→续跑：两轮同 id 落库，供前端按 id 合并', async () => {
    llmQueue.push(
      llmTool('app1', { userChatInput: '子任务' }),
      llmTool('user_confirm', { questions: [{ question: '是否提交？', options: [] }] }),
      llmText('子应用答复'),
      llmText('汇总完成')
    );
    const childAppId = await createChildApp();
    const appId = await createMainApp(childAppId, true);
    const chatId = getNanoid(24);
    await send(appId, chatId, '问一句');

    const interactive = await getInteractive(chatId);
    expect(interactive?.type).toBe('userInput');

    await send(appId, chatId, JSON.stringify({ q0: '是' }));

    const values = await getValues(chatId);
    const appTools = getAppTools(values);
    expect(appTools.length).toBeGreaterThanOrEqual(2);
    expect(appTools[0].id).toBe(appTools[1].id);
    expect(appTools.every((t: any) => Array.isArray(t.childProcess))).toBe(true);
    expect(appTools[appTools.length - 1].response).toBeTruthy();

    const topTexts = values.filter((v: any) => v.text?.content).map((v: any) => v.text.content);
    expect(topTexts.some((text: string) => text.includes('子应用答复'))).toBe(false);
  });
});
