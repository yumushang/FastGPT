import { describe, it, expect, vi, beforeEach } from 'vitest';

const getChildAppPreviewNode = vi.fn();
const authAppByTmbId = vi.fn();
const appFindOneLean = vi.fn();
const getSystemToolChildren = vi.fn();
vi.mock('@fastgpt/service/core/workflow/utils', () => ({
  getSystemToolRunTimeNodeFromSystemToolset: (...args: any[]) => getSystemToolChildren(...args)
}));
const getMCPChildren = vi.fn();

vi.mock('@fastgpt/service/core/app/tool/controller', () => ({
  getChildAppPreviewNode: (...args: any[]) => getChildAppPreviewNode(...args),
  getSystemToolByIdAndVersionId: vi.fn(),
  getSystemTools: vi.fn()
}));
vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authAppByTmbId: (...args: any[]) => authAppByTmbId(...args)
}));
vi.mock('@fastgpt/service/core/app/schema', () => ({
  MongoApp: {
    findOne: () => ({ lean: () => appFindOneLean() })
  }
}));
vi.mock('@fastgpt/service/core/app/mcp', () => ({
  getMCPChildren: (...args: any[]) => getMCPChildren(...args)
}));

import { getAgentRuntimeTools } from '@fastgpt/service/core/workflow/dispatch/ai/agent/sub/tool/utils';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';

const inputSchema = {
  type: 'object' as const,
  properties: { id: { type: 'string', description: 'id' } },
  required: ['id']
};
const outputSchema = { type: 'object' as const, properties: {}, required: [] };

const buildToolSetNode = (toolConfig: any, pluginId: string) => ({
  nodeId: 'toolsetNode',
  flowNodeType: FlowNodeTypeEnum.toolSet,
  name: '工具集',
  avatar: 'avatar',
  intro: '工具集简介',
  pluginId,
  inputs: [],
  outputs: [],
  toolConfig
});

const runTools = async (appId: string) =>
  getAgentRuntimeTools({
    tools: [{ id: appId, config: {} } as any],
    tmbId: 'tmbId'
  });

beforeEach(() => {
  vi.clearAllMocks();
  authAppByTmbId.mockResolvedValue({});
  appFindOneLean.mockResolvedValue({ _id: 'app' });
});

describe('getAgentRuntimeTools - MCP 工具集子节点命名', () => {
  const APP_ID = 'a'.repeat(24);

  it('未配置 modelName 时，nodeId 与函数名与历史逐字节一致', async () => {
    getChildAppPreviewNode.mockResolvedValue(
      buildToolSetNode({ mcpToolSet: { url: 'http://mcp', toolList: [] } }, APP_ID)
    );
    getMCPChildren.mockResolvedValue([
      { name: '查询订单', description: '查询订单', inputSchema },
      { name: '创建订单', description: '创建订单', inputSchema }
    ]);

    const res = await runTools(APP_ID);

    expect(res.map((item) => item.id)).toEqual([`${APP_ID}0`, `${APP_ID}1`]);
    expect(res.map((item) => item.requestSchema.function.name)).toEqual([
      `${APP_ID}0`,
      `${APP_ID}1`
    ]);
    expect(res[0]!.toolConfig).toEqual({
      mcpTool: { toolId: `mcp-${APP_ID}/查询订单` }
    });
  });

  it('配置合法 modelName 时使用可读函数名，且路由 toolId 不变', async () => {
    getChildAppPreviewNode.mockResolvedValue(
      buildToolSetNode({ mcpToolSet: { url: 'http://mcp', toolList: [] } }, APP_ID)
    );
    getMCPChildren.mockResolvedValue([
      { name: '查询订单', description: '查询订单', inputSchema, modelName: 'query_order' },
      { name: '创建订单', description: '创建订单', inputSchema }
    ]);

    const res = await runTools(APP_ID);

    expect(res.map((item) => item.id)).toEqual([`mcp-${APP_ID}-query_order`, `${APP_ID}1`]);
    expect(res.map((item) => item.requestSchema.function.name)).toEqual([
      `mcp-${APP_ID}-query_order`,
      `${APP_ID}1`
    ]);
    // 路由仍走 toolConfig.mcpTool.toolId，与 nodeId 无关
    expect(res[0]!.toolConfig).toEqual({
      mcpTool: { toolId: `mcp-${APP_ID}/查询订单` }
    });
  });

  it('modelName 重复时后者回落历史 nodeId', async () => {
    getChildAppPreviewNode.mockResolvedValue(
      buildToolSetNode({ mcpToolSet: { url: 'http://mcp', toolList: [] } }, APP_ID)
    );
    getMCPChildren.mockResolvedValue([
      { name: 'a', description: 'a', inputSchema, modelName: 'same_name' },
      { name: 'b', description: 'b', inputSchema, modelName: 'same_name' }
    ]);

    const res = await runTools(APP_ID);

    expect(res.map((item) => item.id)).toEqual([`mcp-${APP_ID}-same_name`, `${APP_ID}1`]);
  });

  it('拼接后超过 64 位时回落历史 nodeId', async () => {
    const longAppId = 'b'.repeat(30);
    getChildAppPreviewNode.mockResolvedValue(
      buildToolSetNode({ mcpToolSet: { url: 'http://mcp', toolList: [] } }, longAppId)
    );
    getMCPChildren.mockResolvedValue([
      { name: 'a', description: 'a', inputSchema, modelName: 'x'.repeat(35) }
    ]);

    const res = await runTools(longAppId);

    expect(res.map((item) => item.id)).toEqual([`${longAppId}0`]);
  });

  it('工具集 id 以数字开头时，未配 modelName 仍保留 t 前缀', async () => {
    const digitAppId = '6'.repeat(24);
    getChildAppPreviewNode.mockResolvedValue(
      buildToolSetNode({ mcpToolSet: { url: 'http://mcp', toolList: [] } }, digitAppId)
    );
    getMCPChildren.mockResolvedValue([{ name: 'a', description: 'a', inputSchema }]);

    const res = await runTools(digitAppId);

    expect(res[0]!.id).toBe(`${digitAppId}0`);
    expect(res[0]!.requestSchema.function.name).toBe(`t${digitAppId}0`);
  });
});

describe('getAgentRuntimeTools - HTTP 工具集子节点命名', () => {
  const APP_ID = 'c'.repeat(24);

  const httpTool = (name: string, modelName?: string) => ({
    name,
    description: name,
    path: '/x',
    method: 'get',
    inputSchema,
    outputSchema,
    ...(modelName && { modelName })
  });

  it('未配置 modelName 时与历史一致', async () => {
    getChildAppPreviewNode.mockResolvedValue(
      buildToolSetNode({ httpToolSet: { toolList: [httpTool('查询'), httpTool('创建')] } }, APP_ID)
    );

    const res = await runTools(APP_ID);

    expect(res.map((item) => item.id)).toEqual([`${APP_ID}0`, `${APP_ID}1`]);
    expect(res[0]!.toolConfig).toEqual({ httpTool: { toolId: `http-${APP_ID}/查询` } });
  });

  it('配置 modelName 时使用可读函数名，路由 toolId 不变', async () => {
    getChildAppPreviewNode.mockResolvedValue(
      buildToolSetNode(
        { httpToolSet: { toolList: [httpTool('查询', 'query_order'), httpTool('创建')] } },
        APP_ID
      )
    );

    const res = await runTools(APP_ID);

    expect(res.map((item) => item.id)).toEqual([`http-${APP_ID}-query_order`, `${APP_ID}1`]);
    expect(res.map((item) => item.requestSchema.function.name)).toEqual([
      `http-${APP_ID}-query_order`,
      `${APP_ID}1`
    ]);
    expect(res[0]!.toolConfig).toEqual({ httpTool: { toolId: `http-${APP_ID}/查询` } });
  });

  it('modelName 重复时后者回落历史 nodeId', async () => {
    getChildAppPreviewNode.mockResolvedValue(
      buildToolSetNode(
        {
          httpToolSet: {
            toolList: [httpTool('a', 'same_name'), httpTool('b', 'same_name')]
          }
        },
        APP_ID
      )
    );

    const res = await runTools(APP_ID);

    expect(res.map((item) => item.id)).toEqual([`http-${APP_ID}-same_name`, `${APP_ID}1`]);
  });

  it('拼接后超过 64 位时回落历史 nodeId', async () => {
    getChildAppPreviewNode.mockResolvedValue(
      buildToolSetNode({ httpToolSet: { toolList: [httpTool('a', 'x'.repeat(35))] } }, APP_ID)
    );

    const res = await runTools(APP_ID);

    expect(res.map((item) => item.id)).toEqual([`${APP_ID}0`]);
  });
});

describe('getAgentRuntimeTools - 工作流工具应用级 modelName', () => {
  const APP_ID = 'd'.repeat(24);

  const buildAppToolNode = (modelName?: string) => ({
    nodeId: APP_ID,
    flowNodeType: FlowNodeTypeEnum.appModule,
    name: '四则运算计算器',
    avatar: 'avatar',
    intro: '工具简介',
    inputs: [],
    outputs: [],
    ...(modelName && { modelName })
  });

  it('未配置 modelName 时函数名仍为插件 id', async () => {
    getChildAppPreviewNode.mockResolvedValue(buildAppToolNode());

    const res = await runTools(APP_ID);

    expect(res[0]!.id).toBe(APP_ID);
    expect(res[0]!.requestSchema.function.name).toBe(APP_ID);
  });

  it('配置 modelName 后函数名可读，id 仍是插件 id（路由不变）', async () => {
    getChildAppPreviewNode.mockResolvedValue(buildAppToolNode('calculator'));

    const res = await runTools(APP_ID);

    expect(res[0]!.id).toBe(APP_ID);
    expect(res[0]!.requestSchema.function.name).toBe('calculator');
  });
});

describe('getAgentRuntimeTools - 系统工具集子节点命名', () => {
  const TOOLSET_ID = 'systemTool-demoSet';

  const buildSystemToolSetNode = () => ({
    nodeId: 'sysSetNode',
    flowNodeType: FlowNodeTypeEnum.toolSet,
    name: '系统工具集',
    avatar: 'avatar',
    inputs: [],
    outputs: [],
    toolConfig: { systemToolSet: { toolId: TOOLSET_ID, toolList: [] } }
  });

  it('用系统工具自身 toolId 作函数名，id 仍是子节点 id', async () => {
    getChildAppPreviewNode.mockResolvedValue(buildSystemToolSetNode());
    getSystemToolChildren.mockResolvedValue([
      {
        nodeId: `${TOOLSET_ID}0`,
        flowNodeType: FlowNodeTypeEnum.tool,
        name: '获取当前时间',
        inputs: [],
        toolConfig: { systemTool: { toolId: 'systemTool-getCurrentTime' } }
      }
    ]);

    const res = await runTools(TOOLSET_ID);

    expect(res[0]!.id).toBe(`${TOOLSET_ID}0`);
    expect(res[0]!.requestSchema.function.name).toBe('systemTool-getCurrentTime');
    expect(res[0]!.toolConfig).toEqual({ systemTool: { toolId: 'systemTool-getCurrentTime' } });
  });

  it('toolId 不可用时回落子节点 id', async () => {
    getChildAppPreviewNode.mockResolvedValue(buildSystemToolSetNode());
    getSystemToolChildren.mockResolvedValue([
      {
        nodeId: `${TOOLSET_ID}0`,
        flowNodeType: FlowNodeTypeEnum.tool,
        name: '某工具',
        inputs: [],
        toolConfig: { systemTool: { toolId: '获取时间' } }
      }
    ]);

    const res = await runTools(TOOLSET_ID);

    expect(res[0]!.requestSchema.function.name).toBe(`${TOOLSET_ID}0`);
  });
});
