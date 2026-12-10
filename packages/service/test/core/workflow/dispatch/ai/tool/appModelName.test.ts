import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockFind = vi.fn();
vi.mock('@fastgpt/service/core/app/schema', () => ({
  MongoApp: {
    find: (...args: any[]) => mockFind(...args)
  }
}));

import { getAppToolModelNames } from '@fastgpt/service/core/workflow/dispatch/ai/tool/utils';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';

const APP_ID = 'e'.repeat(24);
const OTHER_ID = 'f'.repeat(24);

const node = (nodeId: string, flowNodeType: string, pluginId?: string) =>
  ({ nodeId, flowNodeType, pluginId, inputs: [], outputs: [] }) as any;

beforeEach(() => {
  vi.clearAllMocks();
  mockFind.mockReturnValue({
    lean: vi.fn().mockResolvedValue([{ _id: APP_ID, modelName: 'calculator' }])
  });
});

describe('getAppToolModelNames', () => {
  it('没有应用工具节点时不查库', async () => {
    const res = await getAppToolModelNames([node('t1', FlowNodeTypeEnum.tool, APP_ID)]);

    expect(res.size).toBe(0);
    expect(mockFind).not.toHaveBeenCalled();
  });

  it('只取团队应用/插件节点的应用级模型名', async () => {
    const res = await getAppToolModelNames([
      node('n1', FlowNodeTypeEnum.appModule, APP_ID),
      node('n2', FlowNodeTypeEnum.pluginModule, OTHER_ID),
      node('t1', FlowNodeTypeEnum.tool, APP_ID),
      node('ts1', FlowNodeTypeEnum.toolSet, APP_ID)
    ]);

    const query = mockFind.mock.calls[0]![0];
    expect(query._id.$in).toEqual([APP_ID, OTHER_ID]);
    expect(res.get(APP_ID)).toBe('calculator');
    expect(res.get(OTHER_ID)).toBeUndefined();
  });

  it('系统工具与非法 id 不参与查询', async () => {
    const res = await getAppToolModelNames([
      node('n1', FlowNodeTypeEnum.appModule, 'systemTool-abc'),
      node('n2', FlowNodeTypeEnum.appModule, 'not-an-object-id')
    ]);

    expect(res.size).toBe(0);
    expect(mockFind).not.toHaveBeenCalled();
  });
});

describe('getAppToolModelName', () => {
  const map = new Map([[APP_ID, 'calculator']]);

  it('按 pluginId 取应用级模型名', async () => {
    const { getAppToolModelName } = await import(
      '@fastgpt/service/core/workflow/dispatch/ai/tool/utils'
    );

    expect(getAppToolModelName(map, APP_ID)).toBe('calculator');
    expect(getAppToolModelName(map, OTHER_ID)).toBeUndefined();
    expect(getAppToolModelName(map)).toBeUndefined();
  });

  it('非法 pluginId 不抛错', async () => {
    const { getAppToolModelName } = await import(
      '@fastgpt/service/core/workflow/dispatch/ai/tool/utils'
    );

    expect(getAppToolModelName(map, 'not-an-object-id')).toBeUndefined();
  });
});
