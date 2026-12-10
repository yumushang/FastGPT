import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockMongoAppFindOne = vi.fn();
const mockMongoAppFind = vi.fn(() => ({ lean: vi.fn().mockResolvedValue([]) }));
vi.mock('@fastgpt/service/core/app/schema', () => ({
  MongoApp: {
    findOne: (...args: any[]) => mockMongoAppFindOne(...args),
    find: (...args: any[]) => mockMongoAppFind(...args)
  }
}));
const mockGetMCPChildren = vi.fn();
vi.mock('@fastgpt/service/core/app/mcp', () => ({
  getMCPChildren: (...args: any[]) => mockGetMCPChildren(...args)
}));
const mockGetHTTPToolList = vi.fn();
vi.mock('@fastgpt/service/core/app/http', () => ({
  getHTTPToolList: (...args: any[]) => mockGetHTTPToolList(...args)
}));
vi.mock('@fastgpt/service/core/workflow/utils', () => ({
  getSystemToolRunTimeNodeFromSystemToolset: vi.fn()
}));
vi.mock('@fastgpt/service/core/chat/utils', () => ({
  presignVariablesFileUrls: vi.fn()
}));
vi.mock('@fastgpt/service/common/s3/sources/chat', () => ({
  createChatFilePreviewUrlGetter: () => vi.fn()
}));

import { rewriteRuntimeWorkFlow } from '@fastgpt/service/core/workflow/dispatch/utils';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type { RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';

const makeToolSetNode = (nodeId: string, toolConfig: any, pluginId: string) =>
  ({
    nodeId,
    flowNodeType: FlowNodeTypeEnum.toolSet,
    name: '工具集',
    avatar: 'avatar.png',
    pluginId,
    inputs: [],
    outputs: [],
    toolConfig
  }) as any as RuntimeNodeItemType;

const makeEdge = (source: string, target: string): RuntimeEdgeItemType =>
  ({
    source,
    target,
    sourceHandle: 'out',
    targetHandle: 'selectedTools',
    status: 'waiting'
  }) as any;

const inputSchema = {
  type: 'object' as const,
  properties: { id: { type: 'string', description: 'id' } },
  required: ['id']
};
const outputSchema = { type: 'object' as const, properties: {}, required: [] };

beforeEach(() => {
  vi.clearAllMocks();
  mockMongoAppFindOne.mockReturnValue({ lean: vi.fn().mockResolvedValue({ _id: 'app' }) });
});

describe('rewriteRuntimeWorkFlow 工具集展开 - MCP modelName', () => {
  it('未配置 modelName 时子节点 id 与历史逐字节一致', async () => {
    const nodes = [makeToolSetNode('ts1', { mcpToolSet: { toolList: [] } }, 'plugin1')];
    const edges = [makeEdge('parent', 'ts1')];
    mockGetMCPChildren.mockResolvedValue([
      { name: '查询订单', description: 'd', inputSchema },
      { name: '创建订单', description: 'd', inputSchema }
    ]);

    await rewriteRuntimeWorkFlow({ teamId: 'team1', nodes, edges });

    expect(nodes.map((n) => n.nodeId)).toEqual(['ts10', 'ts11']);
    expect(edges.map((e) => e.target)).toEqual(['ts10', 'ts11']);
  });

  it('配置 modelName 时使用可读 id，路由 toolId 不变', async () => {
    const nodes = [makeToolSetNode('ts1', { mcpToolSet: { toolList: [] } }, 'plugin1')];
    const edges = [makeEdge('parent', 'ts1')];
    mockGetMCPChildren.mockResolvedValue([
      { name: '查询订单', description: 'd', inputSchema, modelName: 'query_order' }
    ]);

    await rewriteRuntimeWorkFlow({ teamId: 'team1', nodes, edges });

    expect(nodes[0]!.nodeId).toBe('mcp-ts1-query_order');
    expect(nodes[0]!.toolConfig).toEqual({ mcpTool: { toolId: 'mcp-plugin1/查询订单' } });
    expect(edges[0]!.target).toBe('mcp-ts1-query_order');
  });

  it('modelName 重复时后者回落历史 id', async () => {
    const nodes = [makeToolSetNode('ts1', { mcpToolSet: { toolList: [] } }, 'plugin1')];
    const edges: RuntimeEdgeItemType[] = [];
    mockGetMCPChildren.mockResolvedValue([
      { name: 'a', description: 'd', inputSchema, modelName: 'same_name' },
      { name: 'b', description: 'd', inputSchema, modelName: 'same_name' }
    ]);

    await rewriteRuntimeWorkFlow({ teamId: 'team1', nodes, edges });

    expect(nodes.map((n) => n.nodeId)).toEqual(['mcp-ts1-same_name', 'ts11']);
  });
});

describe('rewriteRuntimeWorkFlow 工具集展开 - HTTP modelName', () => {
  const httpTool = (name: string, modelName?: string) => ({
    name,
    description: name,
    path: '/x',
    method: 'get',
    inputSchema,
    outputSchema,
    ...(modelName && { modelName })
  });

  it('未配置 modelName 时子节点 id 与历史逐字节一致', async () => {
    const nodes = [makeToolSetNode('ts2', { httpToolSet: { toolList: [] } }, 'plugin2')];
    const edges = [makeEdge('parent', 'ts2')];
    mockGetHTTPToolList.mockResolvedValue([httpTool('api1'), httpTool('api2')]);

    await rewriteRuntimeWorkFlow({ teamId: 'team1', nodes, edges });

    expect(nodes.map((n) => n.nodeId)).toEqual(['ts20', 'ts21']);
    expect(edges.map((e) => e.target)).toEqual(['ts20', 'ts21']);
  });

  it('配置 modelName 时使用可读 id，路由 toolId 不变', async () => {
    const nodes = [makeToolSetNode('ts2', { httpToolSet: { toolList: [] } }, 'plugin2')];
    const edges = [makeEdge('parent', 'ts2')];
    mockGetHTTPToolList.mockResolvedValue([httpTool('api1', 'query_order')]);

    await rewriteRuntimeWorkFlow({ teamId: 'team1', nodes, edges });

    expect(nodes[0]!.nodeId).toBe('http-ts2-query_order');
    expect(nodes[0]!.toolConfig).toEqual({ httpTool: { toolId: 'http-plugin2/api1' } });
    expect(edges[0]!.target).toBe('http-ts2-query_order');
  });

  it('拼接后超过 64 位时回落历史 id', async () => {
    const longNodeId = 'n'.repeat(30);
    const nodes = [makeToolSetNode(longNodeId, { httpToolSet: { toolList: [] } }, 'plugin2')];
    const edges: RuntimeEdgeItemType[] = [];
    mockGetHTTPToolList.mockResolvedValue([httpTool('api1', 'x'.repeat(35))]);

    await rewriteRuntimeWorkFlow({ teamId: 'team1', nodes, edges });

    expect(nodes[0]!.nodeId).toBe(`${longNodeId}0`);
  });
});
