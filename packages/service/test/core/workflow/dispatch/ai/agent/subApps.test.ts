import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockGetAgentRuntimeTools = vi.fn();
vi.mock('@fastgpt/service/core/workflow/dispatch/ai/agent/sub/tool/utils', () => ({
  getAgentRuntimeTools: (...args: any[]) => mockGetAgentRuntimeTools(...args)
}));

import { getSubapps } from '@fastgpt/service/core/workflow/dispatch/ai/agent/utils';

const buildTool = (id: string, fnName: string) => ({
  type: 'workflow',
  id,
  name: `工具${id}`,
  avatar: 'avatar',
  version: '',
  toolConfig: undefined,
  params: {},
  requestSchema: {
    type: 'function' as const,
    function: { name: fnName, description: 'd', parameters: { type: 'object', properties: {} } }
  }
});

const run = () =>
  getSubapps({
    tools: [],
    tmbId: 'tmbId',
    hasFiles: false
  });

beforeEach(() => {
  vi.clearAllMocks();
});

describe('getSubapps 函数名与别名解析', () => {
  it('未配模型名时只按 id 注册', async () => {
    mockGetAgentRuntimeTools.mockResolvedValue([buildTool('appid1', 'appid1')]);

    const { completionTools, subAppsMap } = await run();

    expect(completionTools.map((t) => t.function.name)).toEqual(['appid1']);
    expect(subAppsMap.get('appid1')?.id).toBe('appid1');
    expect(subAppsMap.size).toBe(1);
  });

  it('配了模型名时别名也能解析回同一个工具', async () => {
    mockGetAgentRuntimeTools.mockResolvedValue([buildTool('appid1', 'calculator')]);

    const { completionTools, subAppsMap } = await run();

    expect(completionTools.map((t) => t.function.name)).toEqual(['calculator']);
    expect(subAppsMap.get('calculator')?.id).toBe('appid1');
    expect(subAppsMap.get('appid1')?.id).toBe('appid1');
  });

  it('两个工具同名时后者回落 id', async () => {
    mockGetAgentRuntimeTools.mockResolvedValue([
      buildTool('appid1', 'calculator'),
      buildTool('appid2', 'calculator')
    ]);

    const { completionTools, subAppsMap } = await run();

    expect(completionTools.map((t) => t.function.name)).toEqual(['calculator', 'appid2']);
    expect(subAppsMap.get('calculator')?.id).toBe('appid1');
    expect(subAppsMap.get('appid2')?.id).toBe('appid2');
  });

  it('与系统工具重名时回落 id', async () => {
    mockGetAgentRuntimeTools.mockResolvedValue([buildTool('appid1', 'file_read')]);

    const { completionTools, subAppsMap } = await getSubapps({
      tools: [],
      tmbId: 'tmbId',
      hasFiles: true
    });

    expect(completionTools.map((t) => t.function.name)).toEqual(['file_read', 'appid1']);
    expect(subAppsMap.get('file_read')).toBeUndefined();
  });
});
