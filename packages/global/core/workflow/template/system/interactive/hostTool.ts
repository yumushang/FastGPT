import { i18nT } from '../../../../../../web/i18n/utils';
import {
  FlowNodeTemplateTypeEnum,
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  WorkflowIOValueTypeEnum
} from '../../../constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '../../../node/constant';
import { type FlowNodeTemplateType } from '../../../type/node';
import { Input_Template_VisibleToMain } from '../../input';

export const HostToolNode: FlowNodeTemplateType = {
  id: FlowNodeTypeEnum.hostTool,
  templateType: FlowNodeTemplateTypeEnum.interactive,
  flowNodeType: FlowNodeTypeEnum.hostTool,
  showSourceHandle: true,
  showTargetHandle: true,
  avatar: 'core/workflow/template/hostTool',
  avatarLinear: 'core/workflow/template/hostToolLinear',
  colorSchema: 'violetDeep',
  name: i18nT('app:workflow.host_tool'),
  intro: i18nT('app:workflow.host_tool_tip'),
  isTool: true,
  inputs: [
    {
      key: NodeInputKeyEnum.hostToolName,
      renderTypeList: [FlowNodeInputTypeEnum.input],
      valueType: WorkflowIOValueTypeEnum.string,
      required: true,
      label: i18nT('app:workflow.host_tool_name'),
      placeholder: i18nT('app:workflow.host_tool_name_placeholder')
    },
    {
      key: NodeInputKeyEnum.hostToolArgs,
      renderTypeList: [FlowNodeInputTypeEnum.JSONEditor],
      valueType: WorkflowIOValueTypeEnum.object,
      label: i18nT('app:workflow.host_tool_args'),
      description: i18nT('app:workflow.host_tool_args_tip'),
      value: {}
    },
    Input_Template_VisibleToMain
  ],
  outputs: [
    {
      id: NodeOutputKeyEnum.hostToolResult,
      key: NodeOutputKeyEnum.hostToolResult,
      required: true,
      label: i18nT('workflow:host_tool_result'),
      description: i18nT('workflow:host_tool_result_tip'),
      valueType: WorkflowIOValueTypeEnum.any,
      type: FlowNodeOutputTypeEnum.static
    }
  ]
};

/** 挂起壳：复用 userInput 交互协议，ch-ai 自动填充按 description 调宿主 bridge 工具。 */
export const getHostToolInteractive = ({
  tool,
  args,
  label
}: {
  tool: string;
  args: Record<string, any>;
  label?: string;
}) => ({
  type: 'userInput' as const,
  params: {
    hostToolShell: true,
    description: JSON.stringify({ tool, args }),
    inputForm: [
      {
        key: NodeOutputKeyEnum.hostToolResult,
        label: label || i18nT('workflow:host_tool_result'),
        type: FlowNodeInputTypeEnum.textarea,
        value: '',
        valueType: WorkflowIOValueTypeEnum.string,
        required: false
      }
    ]
  }
});
