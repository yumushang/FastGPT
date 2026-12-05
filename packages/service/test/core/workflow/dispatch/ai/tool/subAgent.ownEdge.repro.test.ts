import { describe, expect, it, vi, beforeEach } from 'vitest';

const captured: any[] = [];

vi.mock('@fastgpt/service/core/workflow/dispatch/ai/tool/toolCall', () => ({
  runToolCall: vi.fn(async (props: any) => {
    captured.push(props);
    return {
      requestIds: [],
      toolDispatchFlowResponses: [],
      toolCallInputTokens: 0,
      toolCallOutputTokens: 0,
      toolCallTotalPoints: 0,
      completeMessages: [],
      assistantResponses: [{ text: { content: '子终答' } }],
      finish_reason: 'stop'
    };
  })
}));
vi.mock('@fastgpt/service/core/ai/model', () => ({
  getLLMModel: vi.fn((m?: string) => ({
    model: m || 'system-default',
    name: m || 'system-default',
    maxContext: 100000,
    toolChoice: true
  }))
}));
vi.mock('@fastgpt/service/core/workflow/dispatch/tools/readFiles', () => ({
  getFileContentFromLinks: vi.fn(async () => ({ text: '' })),
  getHistoryFileLinks: vi.fn(() => [])
}));
vi.mock('@fastgpt/service/core/chat/postTextCensor', () => ({
  postTextCensor: vi.fn()
}));
vi.mock('@fastgpt/web/i18n/utils', () => ({
  i18nT: vi.fn((key: string) => key)
}));

import { dispatchRunTools } from '@fastgpt/service/core/workflow/dispatch/ai/tool/index';
import { rewriteRuntimeWorkFlow } from '@fastgpt/service/core/workflow/dispatch/utils';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { SubAgentNode } from '@fastgpt/global/core/workflow/template/system/subAgent';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { Types } from 'mongoose';

const teamId = new Types.ObjectId();
const tmbId = new Types.ObjectId();

const inputSchema = {
  type: 'object',
  properties: { bh: { type: 'string', description: '编号' } },
  required: ['bh']
};
const tool = { name: '查询详情', description: '按编号查询详情', inputSchema };

const subNode = () => ({
  ...SubAgentNode,
  nodeId: 'sub1',
  inputs: SubAgentNode.inputs.map((i) => ({ ...i })),
  isEntry: true
});
const toolSetNode = (pluginId: string) => ({
  nodeId: 'ts1',
  name: '信访系统',
  flowNodeType: FlowNodeTypeEnum.toolSet,
  avatar: '',
  intro: '',
  version: '',
  pluginId,
  inputs: [
    { key: 'directOutput', value: false, renderTypeList: ['switch'], valueType: 'boolean' },
    { key: 'visibleToMain', value: false, renderTypeList: ['switch'], valueType: 'boolean' }
  ],
  outputs: [],
  toolConfig: { mcpToolSet: { url: '', toolList: [tool] } }
});
const toolEdge = (source: string, target: string) => ({
  source,
  target,
  sourceHandle: 'selectedTools',
  targetHandle: 'selectedTools',
  status: 'active'
});

const baseProps = (nodes: any[], edges: any[]) => ({
  node: nodes.find((n) => n.nodeId === 'sub1'),
  runtimeNodes: nodes,
  runtimeEdges: edges,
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
  usagePush: vi.fn(),
  parentToolNodes: [],
  parentToolModel: 'm',
  params: {
    useReadSkill: false,
    model: 'm',
    systemPrompt: '',
    userChatInput: '任务',
    history: 0
  }
});

beforeEach(() => {
  captured.length = 0;
});

describe('subAgent own-edge toolset expansion', () => {
  it('new-format mcp toolset on sub edge reaches sub LLM tools', async () => {
    const plugin = await MongoApp.create({
      name: '信访系统',
      type: AppTypeEnum.toolSet,
      teamId,
      tmbId,
      modules: [
        {
          nodeId: 'p0',
          flowNodeType: FlowNodeTypeEnum.toolSet,
          name: '信访系统',
          inputs: [],
          outputs: [],
          toolConfig: { mcpToolSet: { url: 'http://x/sse', toolList: [tool] } }
        }
      ]
    });
    const nodes = [subNode(), toolSetNode(String(plugin._id))];
    const edges = [toolEdge('sub1', 'ts1')];
    await rewriteRuntimeWorkFlow({ teamId: String(teamId), nodes, edges, lang: 'zh-CN' });
    expect(nodes.map((n) => n.nodeId)).toContain('ts10');
    expect(edges.some((e) => e.source === 'sub1' && e.target === 'ts10')).toBe(true);

    await dispatchRunTools(baseProps(nodes, edges) as any);
    expect(captured.length).toBe(1);
    expect(captured[0].toolNodes.map((t: any) => t.name)).toContain('信访系统/查询详情');
  });

  it('old-format mcp toolset (child apps) on sub edge reaches sub LLM tools', async () => {
    const plugin = await MongoApp.create({
      name: '信访系统旧',
      type: AppTypeEnum.toolSet,
      teamId,
      tmbId,
      modules: [
        {
          nodeId: 'p0',
          flowNodeType: FlowNodeTypeEnum.toolSet,
          name: '信访系统旧',
          inputs: [{ key: 'mcp', value: { url: 'http://x/sse' } }],
          outputs: []
        }
      ]
    });
    await MongoApp.create({
      name: '查询详情',
      type: AppTypeEnum.tool,
      teamId,
      tmbId,
      parentId: plugin._id,
      modules: [
        {
          nodeId: 'c0',
          flowNodeType: FlowNodeTypeEnum.tool,
          name: '查询详情',
          inputs: [{ key: 'toolData', value: { ...tool } }],
          outputs: []
        }
      ]
    });
    const nodes = [subNode(), toolSetNode(String(plugin._id))];
    const edges = [toolEdge('sub1', 'ts1')];
    await rewriteRuntimeWorkFlow({ teamId: String(teamId), nodes, edges, lang: 'zh-CN' });
    expect(nodes.map((n) => n.nodeId)).toContain('ts10');

    await dispatchRunTools(baseProps(nodes, edges) as any);
    expect(captured.length).toBe(1);
    expect(captured[0].toolNodes.map((t: any) => t.name)).toContain('信访系统/查询详情');
  });
});
