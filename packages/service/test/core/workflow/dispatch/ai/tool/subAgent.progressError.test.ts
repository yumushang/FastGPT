import { describe, expect, it, vi, beforeEach } from 'vitest';

let scripted: any = {};

vi.mock('@fastgpt/service/core/workflow/dispatch/ai/tool/toolCall', () => ({
  runToolCall: vi.fn(async () => ({
    requestIds: [],
    toolDispatchFlowResponses: [],
    toolCallInputTokens: 0,
    toolCallOutputTokens: 0,
    toolCallTotalPoints: 0,
    completeMessages: [],
    assistantResponses: [{ text: { content: '子终答' } }],
    finish_reason: 'stop',
    ...scripted
  }))
}));
vi.mock('@fastgpt/service/core/ai/model', () => ({
  getLLMModel: vi.fn((m?: string) => ({
    model: m || 'system-default',
    name: m || 'system-default',
    maxContext: 100000,
    toolChoice: true
  }))
}));
vi.mock('@fastgpt/service/core/workflow/dispatch/utils', () => ({
  filterToolNodeIdByEdges: ({ nodeId, edges }: any) =>
    edges
      .filter((e: any) => e.source === nodeId && e.targetHandle === 'selectedTools')
      .map((e: any) => e.target),
  getNodeErrResponse: ({ error }: any) => ({
    toolResponses: { error: String(error) },
    error: String(error)
  }),
  getHistories: (n: number, h: any[]) => (n <= 0 ? [] : h.slice(-n))
}));
vi.mock('@fastgpt/service/core/workflow/dispatch/tools/readFiles', () => ({
  getFileContentFromLinks: vi.fn(async () => ({ text: '' })),
  getHistoryFileLinks: vi.fn(() => [])
}));
vi.mock('@fastgpt/service/core/chat/postTextCensor', () => ({ postTextCensor: vi.fn() }));
vi.mock('@fastgpt/web/i18n/utils', () => ({ i18nT: vi.fn((key: string) => key) }));

import { dispatchRunTools } from '@fastgpt/service/core/workflow/dispatch/ai/tool/index';
import { runToolCall } from '@fastgpt/service/core/workflow/dispatch/ai/tool/toolCall';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';

const rtTool = (nodeId: string, name: string) => ({
  nodeId,
  name,
  flowNodeType: FlowNodeTypeEnum.skill,
  avatar: '',
  intro: `${name}简介`,
  inputs: [
    {
      key: NodeInputKeyEnum.textareaInput,
      renderTypeList: ['textarea'],
      valueType: 'string',
      required: true,
      value: '正文'
    }
  ],
  outputs: []
});

const toolEdge = (source: string, target: string) => ({
  source,
  target,
  sourceHandle: 'selectedTools',
  targetHandle: 'selectedTools',
  status: 'active'
});

const subProps = (over: any = {}) =>
  ({
    node: {
      nodeId: 'sub1',
      name: '财务子代理',
      flowNodeType: FlowNodeTypeEnum.subAgent,
      inputs: [],
      isEntry: true
    },
    runtimeNodes: [rtTool('kb', '搜索')],
    runtimeEdges: [toolEdge('sub1', 'kb')],
    histories: [],
    query: [],
    chatConfig: {},
    runningAppInfo: { id: 'app1', teamId: 't1', tmbId: 'm1', name: 'app' },
    runningUserInfo: {
      username: 'u',
      teamName: 't',
      memberName: 'm',
      contact: '',
      teamId: 't1',
      tmbId: 'm1'
    },
    uid: 'u1',
    chatId: 'c1',
    variableState: { toRuntimeRecord: () => ({}), toStoreRecord: () => ({}) },
    workflowStreamResponse: vi.fn(),
    toolProgressParentId: 'P',
    toolProgressSink: { consume: vi.fn() },
    usagePush: vi.fn(),
    params: {
      useReadSkill: false,
      useUserConfirm: false,
      model: 'm',
      systemPrompt: '',
      userChatInput: '任务',
      history: 0
    },
    ...over
  }) as any;

const progressOf = (props: any) =>
  props.workflowStreamResponse.mock.calls
    .map(([e]: any) => e)
    .filter((e: any) => e.event === 'toolProgress')
    .map((e: any) => e.data.toolProgress);

beforeEach(() => {
  scripted = {};
  vi.mocked(runToolCall).mockClear();
});

describe('子代理错误终态进度', () => {
  it('无可用工具：发 kind=error 且文案可读', async () => {
    const props = subProps({ runtimeNodes: [], runtimeEdges: [] });
    const res = await dispatchRunTools(props);
    expect(res.error).toBeTruthy();
    const progress = progressOf(props);
    expect(progress).toHaveLength(1);
    expect(progress[0]).toMatchObject({ parentId: 'P', kind: 'error' });
    expect(progress[0].text).toContain('子代理没有可用工具');
    expect(props.toolProgressSink.consume).toHaveBeenCalledWith(progress[0]);
  });

  it('循环返回 error：发 kind=error', async () => {
    scripted = { error: '模型调用失败' };
    const props = subProps();
    const res = await dispatchRunTools(props);
    expect(res.error).toBe('模型调用失败');
    expect(progressOf(props)).toEqual([{ parentId: 'P', kind: 'error', text: '模型调用失败' }]);
  });

  it('运行抛错（catch 分支）：发 kind=error', async () => {
    vi.mocked(runToolCall).mockRejectedValueOnce(new Error('沙箱炸了'));
    const props = subProps();
    const res = await dispatchRunTools(props);
    expect(res.error).toBeTruthy();
    expect(progressOf(props)).toEqual([{ parentId: 'P', kind: 'error', text: '沙箱炸了' }]);
  });

  it('成功路径不发 error 进度', async () => {
    const props = subProps();
    await dispatchRunTools(props);
    expect(progressOf(props)).toHaveLength(0);
  });

  it('无 parentId（主节点路径）：错误也不发 toolProgress', async () => {
    const props = subProps({ runtimeNodes: [], runtimeEdges: [] });
    delete props.toolProgressParentId;
    delete props.toolProgressSink;
    await dispatchRunTools(props);
    expect(progressOf(props)).toHaveLength(0);
  });
});
