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
    // 深拷贝：messages 数组会被循环后续 push/splice 原地改写
    llmCaptured.push(
      JSON.parse(JSON.stringify({ tools: props.body?.tools, messages: props.body?.messages }))
    );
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
      value: 'getPageInfo'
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
      id: NodeOutputKeyEnum.selectedTools,
      key: NodeOutputKeyEnum.selectedTools,
      valueType: 'any',
      type: 'static'
    }
  ]
});

const mcpTool = {
  name: '查询详情',
  description: '按编号查询详情',
  inputSchema: {
    type: 'object',
    properties: { bh: { type: 'string', description: '编号' } },
    required: ['bh']
  }
};

describe('subAgent own-edge tools after a prior tool round', () => {
  let user: Awaited<ReturnType<typeof getUser>>;
  beforeEach(async () => {
    user = await getUser(`subown-e2e-${getNanoid(6)}`);
    const model = (global as any).llmModelMap.get('gpt-5');
    model.toolChoice = true;
    model.functionCall = true;
    llmQueue.length = 0;
    llmCaptured.length = 0;
  });

  const createApp = async (withHost: boolean) => {
    const plugin = await MongoApp.create({
      name: '信访件信息查询',
      type: AppTypeEnum.toolSet,
      teamId: user.teamId,
      tmbId: user.tmbId,
      modules: [
        {
          nodeId: 'p0',
          flowNodeType: FlowNodeTypeEnum.toolSet,
          name: '信访件信息查询',
          inputs: [],
          outputs: [],
          toolConfig: { mcpToolSet: { url: 'http://x/sse', toolList: [mcpTool] } }
        }
      ]
    });
    const toolSetNode = {
      nodeId: 'ts1',
      flowNodeType: FlowNodeTypeEnum.toolSet,
      name: '信访件信息查询',
      intro: '',
      version: '',
      pluginId: String(plugin._id),
      inputs: [
        { key: 'directOutput', value: false, renderTypeList: ['switch'], valueType: 'boolean' },
        { key: 'visibleToMain', value: false, renderTypeList: ['switch'], valueType: 'boolean' }
      ],
      outputs: [],
      toolConfig: { mcpToolSet: { url: '', toolList: [mcpTool] } }
    };
    const nodes = [
      startNode,
      agentNode('tools1', FlowNodeTypeEnum.toolCall, '信访助理'),
      agentNode('sub1', FlowNodeTypeEnum.subAgent, '查询子代理'),
      toolSetNode,
      ...(withHost ? [hostNode] : [])
    ];
    const edges = [
      edge('start', 'tools1'),
      toolEdge('tools1', 'sub1'),
      toolEdge('sub1', 'ts1'),
      ...(withHost ? [toolEdge('tools1', 'host1')] : [])
    ];
    const app = await MongoApp.create({
      name: 'subOwn E2E',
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

  // 既有 LLM mock 不触发流式回调；需要观察子代理内部步骤时临时补上，用后恢复
  const withLLMCallbacks = async (fn: () => Promise<void>) => {
    const original = vi.mocked(createLLMResponse).getMockImplementation();
    vi.mocked(createLLMResponse).mockImplementation(async (props: any) => {
      llmCaptured.push(
        JSON.parse(JSON.stringify({ tools: props.body?.tools, messages: props.body?.messages }))
      );
      const next = llmQueue.shift() || llmText('默认回答');
      for (const call of next.toolCalls ?? []) {
        props.onToolCall?.({ call });
        props.onToolParam?.({ tool: call, params: call.function.arguments });
      }
      if (next.answerText) props.onStreaming?.({ text: next.answerText });
      return next;
    });
    try {
      await fn();
    } finally {
      vi.mocked(createLLMResponse).mockImplementation(original!);
    }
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

  // 子代理请求识别：含 user_confirm 且不含 sub1（主节点请求必含 sub1；子代理不能委派自身）
  const subRequest = () =>
    llmCaptured.find(
      (c) =>
        c.tools?.some((t: any) => t.function?.name === 'user_confirm') &&
        !c.tools?.some((t: any) => t.function?.name === 'sub1')
    );

  it('direct delegation: sub sees own-edge toolset children', async () => {
    llmQueue.push(
      llmTool('sub1', { userChatInput: '子任务标记 直接' }),
      llmText('子终答'),
      llmText('汇总完成')
    );
    const appId = await createApp(false);
    const chatId = getNanoid(24);
    await send(appId, chatId, '直接问');
    const req = subRequest();
    expect(req).toBeTruthy();
    expect((req.tools || []).map((t: any) => t.function.name)).toContain('ts10');
  });

  it('after hostTool round + resume: sub still sees own-edge toolset children', async () => {
    llmQueue.push(
      llmTool('host1'),
      llmTool('sub1', { userChatInput: '子任务标记 续跑' }),
      llmText('子终答'),
      llmText('汇总完成')
    );
    const appId = await createApp(true);
    const chatId = getNanoid(24);
    await send(appId, chatId, '先取页面信息再查');
    const interactive = await getInteractive(chatId);
    expect(interactive?.type).toBe('userInput');
    await send(appId, chatId, JSON.stringify({ hostToolResult: { bh: '2026120401466' } }));
    const req = subRequest();
    expect(req).toBeTruthy();
    expect((req.tools || []).map((t: any) => t.function.name)).toContain('ts10');
  });

  /* 子代理进度：挂一个无网络依赖的 skill 工具，验证真实引擎下 parentId 贯通与落库 */
  const skillNode = {
    nodeId: 'sk1',
    flowNodeType: FlowNodeTypeEnum.skill,
    name: '政策条文技能',
    intro: '返回政策正文',
    inputs: [
      {
        key: NodeInputKeyEnum.textareaInput,
        renderTypeList: [FlowNodeInputTypeEnum.textarea],
        valueType: 'string',
        value: '政策正文内容'
      }
    ],
    outputs: []
  };

  const createSkillApp = async () => {
    const sub = agentNode('sub1', FlowNodeTypeEnum.subAgent, '查询子代理');
    sub.inputs.push({
      key: NodeInputKeyEnum.useReadSkill,
      renderTypeList: [FlowNodeInputTypeEnum.switch],
      valueType: 'boolean',
      value: false
    } as any);
    sub.inputs.push({
      key: NodeInputKeyEnum.aiChatIsResponseText,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      valueType: 'boolean',
      value: false
    } as any);
    const app = await MongoApp.create({
      name: 'subProgress E2E',
      type: AppTypeEnum.advanced,
      teamId: user.teamId,
      tmbId: user.tmbId,
      version: 'v2',
      modules: [
        startNode,
        agentNode('tools1', FlowNodeTypeEnum.toolCall, '信访助理'),
        sub,
        skillNode
      ],
      edges: [edge('start', 'tools1'), toolEdge('tools1', 'sub1'), toolEdge('sub1', 'sk1')],
      chatConfig: {}
    });
    return String(app._id);
  };

  it('子代理内部工具步骤落库到 childProcess，正文不混入主消息', async () => {
    await withLLMCallbacks(async () => {
      llmQueue.push(
        llmTool('sub1', { userChatInput: '查政策' }),
        llmTool('sk1', {}),
        llmText('子终答'),
        llmText('汇总完成')
      );
      const appId = await createSkillApp();
      const chatId = getNanoid(24);
      await send(appId, chatId, '查政策');

      const items = await MongoChatItem.find({ chatId, obj: 'AI' }).lean();
      const values = items.flatMap((item: any) => item.value ?? []);
      const allTools = values.flatMap((v: any) => v.tools ?? (v.tool ? [v.tool] : []));
      const subTool = allTools.find((t: any) => t.functionName === 'sub1');

      expect(subTool).toBeTruthy();
      expect(Array.isArray(subTool.childProcess)).toBe(true);
      const childTools = subTool.childProcess.flatMap((v: any) => v.tools ?? []);
      expect(childTools.map((t: any) => t.functionName)).toContain('sk1');
      expect(childTools.find((t: any) => t.functionName === 'sk1').response).toBeTruthy();
      // 子代理正文归卡片，不出现在主消息顶层正文
      expect(subTool.childProcess.some((v: any) => v.text?.content?.includes('子终答'))).toBe(true);
      const topTexts = values.filter((v: any) => v.text?.content).map((v: any) => v.text.content);
      expect(topTexts.some((text: string) => text.includes('子终答'))).toBe(false);
      expect(topTexts.some((text: string) => text.includes('汇总完成'))).toBe(true);
    });
  });

  it('子代理人工确认挂起→续跑：两轮同 id 落库，供前端按 id 合并', async () => {
    await withLLMCallbacks(async () => {
      llmQueue.push(
        llmTool('sub1', { userChatInput: '查政策' }),
        llmTool('user_confirm', { questions: [{ question: '是否提交？', options: [] }] }),
        llmText('子终答'),
        llmText('汇总完成')
      );
      const appId = await createSkillApp();
      const chatId = getNanoid(24);
      await send(appId, chatId, '查政策');

      const interactive = await getInteractive(chatId);
      expect(interactive?.type).toBe('userInput');

      await send(appId, chatId, JSON.stringify({ q0: '是' }));

      const items = await MongoChatItem.find({ chatId, obj: 'AI' }).lean();
      const values = items.flatMap((item: any) => item.value ?? []);
      const subTools = values
        .flatMap((v: any) => v.tools ?? (v.tool ? [v.tool] : []))
        .filter((t: any) => t.functionName === 'sub1');

      // 挂起轮 + resume 合成轮：同 id 两条，前端 mergeSubAgentToolItems 合并为一张卡
      expect(subTools).toHaveLength(2);
      expect(subTools[0].id).toBe(subTools[1].id);
      expect(subTools.every((t: any) => Array.isArray(t.childProcess))).toBe(true);
      // 挂起轮已收集到确认步骤；续跑轮带本轮结果
      expect(subTools[0].childProcess.flatMap((v: any) => v.tools ?? []).length).toBeGreaterThan(0);
      expect(subTools[1].response).toBeTruthy();
    });
  });
});
