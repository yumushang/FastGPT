import { FlowNodeTemplateTypeEnum } from '../../constants';
import { FlowNodeTypeEnum } from '../../node/constant';
import type { FlowNodeTemplateType } from '../../type/node';
import { i18nT } from '../../../../../web/i18n/utils';

export const DocumentEditNode: FlowNodeTemplateType = {
  id: FlowNodeTypeEnum.documentEdit,
  templateType: FlowNodeTemplateTypeEnum.tools,
  flowNodeType: FlowNodeTypeEnum.documentEdit,
  isTool: true,
  showSourceHandle: false,
  showTargetHandle: false,
  avatar: 'core/workflow/template/textConcat',
  avatarLinear: 'core/workflow/template/textConcatLinear',
  colorSchema: 'purple',
  name: i18nT('workflow:document_edit_node'),
  intro: i18nT('workflow:intro_document_edit_node'),
  inputs: [],
  outputs: []
};
