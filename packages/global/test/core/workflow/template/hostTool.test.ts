import { describe, expect, it } from 'vitest';
import {
  FlowNodeTypeEnum,
  INTERACTIVE_NODE_TYPES,
  isInteractiveNodeType
} from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  appSystemModuleTemplates,
  pluginSystemModuleTemplates
} from '@fastgpt/global/core/workflow/template/constants';
import { HostToolNode } from '@fastgpt/global/core/workflow/template/system/interactive/hostTool';

describe('HostToolNode template', () => {
  it('registers in app templates as a tool, not in plugin templates', () => {
    expect(appSystemModuleTemplates.some((item) => item.id === FlowNodeTypeEnum.hostTool)).toBe(
      true
    );
    expect(HostToolNode.isTool).toBe(true);
    expect(pluginSystemModuleTemplates.some((item) => item.id === FlowNodeTypeEnum.hostTool)).toBe(
      false
    );
  });

  it('declares preset zero-LLM-param inputs and a single any output', () => {
    const nameInput = HostToolNode.inputs.find(
      (item) => item.key === NodeInputKeyEnum.hostToolName
    );
    expect(nameInput?.required).toBe(true);
    expect(HostToolNode.inputs.some((item) => item.key === NodeInputKeyEnum.hostToolArgs)).toBe(
      true
    );
    const visibleInput = HostToolNode.inputs.find(
      (item) => item.key === NodeInputKeyEnum.visibleToMain
    );
    expect(visibleInput?.value).toBe(false);
    expect(visibleInput?.renderTypeList).toContain('switch');
    expect(HostToolNode.inputs.every((item) => !item.toolDescription)).toBe(true);
    expect(HostToolNode.outputs.map((item) => item.key)).toEqual([
      NodeOutputKeyEnum.hostToolResult
    ]);
  });

  it('is treated as an interactive node forbidden in parallelRun', () => {
    expect(INTERACTIVE_NODE_TYPES.has(FlowNodeTypeEnum.hostTool)).toBe(true);
    expect(isInteractiveNodeType(FlowNodeTypeEnum.hostTool)).toBe(true);
    expect(isInteractiveNodeType(FlowNodeTypeEnum.formInput)).toBe(true);
    expect(isInteractiveNodeType(FlowNodeTypeEnum.userSelect)).toBe(true);
  });

  it('filters unconfigured tool from agent tool list via waitingForConfig', async () => {
    const { getToolConfigStatus } = await import('@fastgpt/global/core/app/formEdit/utils');
    const empty = HostToolNode.inputs.map((item) =>
      item.key === NodeInputKeyEnum.hostToolName ? { ...item, value: '' } : item
    );
    expect(getToolConfigStatus({ tool: { inputs: empty } }).status).toBe('waitingForConfig');
    const preset = HostToolNode.inputs.map((item) =>
      item.key === NodeInputKeyEnum.hostToolName
        ? { ...item, value: 'getCurrentXfjInfoForKhzb' }
        : item
    );
    expect(getToolConfigStatus({ tool: { inputs: preset } }).status).toBe('configured');
  });

  it('registers dedicated icons in iconPaths', async () => {
    const { iconPaths } = await import('@fastgpt/web/components/common/Icon/constants');
    expect(iconPaths['core/workflow/template/hostTool']).toBeDefined();
    expect(iconPaths['core/workflow/template/hostToolLinear']).toBeDefined();
  });
});
