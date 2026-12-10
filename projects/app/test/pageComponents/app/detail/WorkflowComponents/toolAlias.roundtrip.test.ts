import { describe, expect, it, vi } from 'vitest';
import { uiWorkflow2StoreWorkflow } from '@/pageComponents/app/detail/WorkflowComponents/utils';
import { storeNode2FlowNode } from '@/web/core/workflow/utils';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';

vi.mock('@/web/core/workflow/utils', async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return { ...actual, getNodeAllSource: vi.fn().mockReturnValue([]) };
});

const t = ((key: any) => key) as any;

describe('工具别名保存/加载往返', () => {
  it('uiWorkflow2StoreWorkflow 保留 toolAlias', () => {
    const nodes = [
      {
        data: {
          nodeId: 'tool1',
          name: '工具1',
          flowNodeType: FlowNodeTypeEnum.appModule,
          toolAlias: 'query_order',
          inputs: [],
          outputs: []
        },
        position: { x: 0, y: 0 }
      }
    ] as any;

    const { nodes: stored } = uiWorkflow2StoreWorkflow({ nodes, edges: [] });

    expect(stored[0]!.toolAlias).toBe('query_order');
  });

  it('storeNode2FlowNode 读回 toolAlias', () => {
    const flowNode = storeNode2FlowNode({
      item: {
        nodeId: 'tool1',
        name: '工具1',
        flowNodeType: FlowNodeTypeEnum.appModule,
        toolAlias: 'query_order',
        inputs: [],
        outputs: []
      } as any,
      t
    });

    expect(flowNode.data.toolAlias).toBe('query_order');
  });
});
