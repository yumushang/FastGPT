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

const llmCall = (name: string, args: Record<string, any>) => {
  const call = {
    id: `c-${name}-${getNanoid(4)}`,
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

/** 从本轮请求消息里的 plan 工具响应解析真实 stepId（set_plan 响应含 `- {id}: {title}`）。 */
const stepIdOf = (props: any, title: string) => {
  const raw = JSON.stringify(props);
  const match = new RegExp(`- ([A-Za-z0-9_-]+): ${title}`).exec(raw);
  if (!match) throw new Error(`step id not found for ${title}`);
  return match[1];
};

vi.mock('@fastgpt/service/core/ai/llm/request', async (importOriginal) => ({
  ...((await importOriginal()) as any),
  createLLMResponse: vi.fn(async (props: any) => {
    const next = llmQueue.shift();
    return typeof next === 'function' ? next(props) : next || llmText('默认回答');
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

const agentNode = {
  nodeId: 'tools1',
  flowNodeType: FlowNodeTypeEnum.toolCall,
  name: '报告助理',
  intro: '',
  inputs: [
    {
      key: NodeInputKeyEnum.aiChatModel,
      renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel],
      valueType: 'string',
      value: 'gpt-5'
    },
    {
      key: NodeInputKeyEnum.useAgentPlan,
      renderTypeList: [FlowNodeInputTypeEnum.switch],
      valueType: 'boolean',
      value: true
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
};

const edge = (source: string, target: string) => ({
  source,
  target,
  sourceHandle: `${source}-source-right`,
  targetHandle: `${target}-target-left`
});

describe('plan 收尾 API E2E', () => {
  let user: Awaited<ReturnType<typeof getUser>>;
  beforeEach(async () => {
    user = await getUser(`plan-fin-e2e-${getNanoid(6)}`);
    const model = (global as any).llmModelMap.get('gpt-5');
    model.toolChoice = true;
    model.functionCall = true;
    llmQueue.length = 0;
  });

  const createApp = async () => {
    const app = await MongoApp.create({
      name: 'planFinalize E2E',
      type: AppTypeEnum.advanced,
      teamId: user.teamId,
      tmbId: user.tmbId,
      version: 'v2',
      modules: [startNode, agentNode],
      edges: [edge('start', 'tools1')],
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

  const aiValues = async (chatId: string) => {
    const items = await MongoChatItem.find({ chatId, obj: 'AI' }).sort({ _id: 1 }).lean();
    return items.map((i: any) => i.value || []);
  };

  it('自然收尾把残留 in_progress 置 done，落库单卡全 done', async () => {
    const appId = await createApp();
    const chatId = getNanoid(24);
    llmQueue.push(
      llmCall('set_plan', { name: '态势报告', steps: ['取数', '撰写'] }),
      (props: any) =>
        llmCall('update_plan', {
          updates: [
            { id: stepIdOf(props, '取数'), status: 'in_progress' },
            { id: stepIdOf(props, '撰写'), status: 'done' }
          ]
        }),
      llmText('报告正文')
    );
    const body = await send(appId, chatId, '写报告');
    expect(body.error).toBeUndefined();

    const values = await aiValues(chatId);
    expect(values.length).toBe(1);
    const plans = values[0].filter((v: any) => v.plan);
    expect(plans.length).toBe(1);
    expect(plans[0].plan.steps.map((s: any) => s.status)).toEqual(['done', 'done']);
    expect(values[0].some((v: any) => v.text?.content === '报告正文')).toBe(true);
  });

  it('收尾完成后同会话下一轮不再激活旧 plan', async () => {
    const appId = await createApp();
    const chatId = getNanoid(24);
    llmQueue.push(
      llmCall('set_plan', { name: '态势报告', steps: ['取数', '撰写'] }),
      (props: any) =>
        llmCall('update_plan', {
          updates: [
            { id: stepIdOf(props, '取数'), status: 'in_progress' },
            { id: stepIdOf(props, '撰写'), status: 'done' }
          ]
        }),
      llmText('报告正文')
    );
    await send(appId, chatId, '写报告');

    llmQueue.length = 0;
    llmQueue.push(llmText('第二轮答复'));
    await send(appId, chatId, '继续');

    const values = await aiValues(chatId);
    expect(values.length).toBe(2);
    expect(values[1].filter((v: any) => v.plan).length).toBe(0);
  });

  it('仍含 pending 时收尾只关 in_progress，下一轮仍继承该 plan', async () => {
    const appId = await createApp();
    const chatId = getNanoid(24);
    llmQueue.push(
      llmCall('set_plan', { name: '态势报告', steps: ['取数', '撰写'] }),
      (props: any) =>
        llmCall('update_plan', {
          updates: [{ id: stepIdOf(props, '取数'), status: 'in_progress' }]
        }),
      llmText('报告正文')
    );
    await send(appId, chatId, '写报告');

    const values = await aiValues(chatId);
    const plans = values[0].filter((v: any) => v.plan);
    expect(plans.length).toBe(1);
    expect(plans[0].plan.steps.map((s: any) => s.status)).toEqual(['done', 'pending']);

    llmQueue.length = 0;
    llmQueue.push(llmText('第二轮答复'));
    await send(appId, chatId, '继续');

    const after = await aiValues(chatId);
    const secondPlans = after[1].filter((v: any) => v.plan);
    expect(secondPlans.length).toBe(1);
    expect(secondPlans[0].plan.steps.map((s: any) => s.status)).toEqual(['done', 'pending']);
  });
});
