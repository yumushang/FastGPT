import { describe, expect, it } from 'vitest';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { moduleTemplatesFlat } from '@fastgpt/global/core/workflow/template/constants';
import { RunAppNode } from '@fastgpt/global/core/workflow/template/system/runApp';
import { Input_Template_ProcessInCard } from '@fastgpt/global/core/workflow/template/input';

describe('RunAppNode template', () => {
  it('declares processInCard switch without toolDescription/canEdit', () => {
    const switchInput = RunAppNode.inputs.find(
      (item) => item.key === NodeInputKeyEnum.processInCard
    );
    expect(switchInput).toBeDefined();
    expect(switchInput?.value).toBe(false);
    expect(switchInput?.renderTypeList).toContain('switch');
    expect(switchInput?.toolDescription).toBeUndefined();
    expect(switchInput?.canEdit).toBeUndefined();
    expect(Input_Template_ProcessInCard.key).toBe(NodeInputKeyEnum.processInCard);
  });

  it('keeps processInCard after existing hook switches (不重排已有 input)', () => {
    expect(RunAppNode.inputs.map((item) => item.key)).toEqual([
      NodeInputKeyEnum.directOutput,
      NodeInputKeyEnum.visibleToMain,
      NodeInputKeyEnum.processInCard
    ]);
  });

  it('is the appModule template in moduleTemplatesFlat (storeNode2FlowNode 可注入存量草稿)', () => {
    const template = moduleTemplatesFlat.find(
      (item) => item.flowNodeType === FlowNodeTypeEnum.appModule
    );
    expect(template).toBeDefined();
    expect(template?.inputs.some((item) => item.key === NodeInputKeyEnum.processInCard)).toBe(true);
  });
});
