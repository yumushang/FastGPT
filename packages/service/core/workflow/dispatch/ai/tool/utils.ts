import { sliceStrStartEnd } from '@fastgpt/global/common/string/tools';
import { type AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import { type FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import { type RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import { type RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  splitCombineToolId,
  getToolRawId,
  getSystemToolModelName
} from '@fastgpt/global/core/app/tool/utils';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { MongoApp } from '../../../../app/schema';

/**
 * 团队应用/插件工具节点的应用级模型名。
 * 工具集子节点的名字来自 toolList，不走这里。
 */
export const getAppToolModelNames = async (nodes: RuntimeNodeItemType[]) => {
  const appIds = nodes
    .filter(
      (node) =>
        (node.flowNodeType === FlowNodeTypeEnum.appModule ||
          node.flowNodeType === FlowNodeTypeEnum.pluginModule) &&
        !!node.pluginId
    )
    .map((node) => {
      // 画布上可能残留非法/历史格式的 pluginId，取名失败不能中断整个工具调用
      try {
        const { source, pluginId } = splitCombineToolId(node.pluginId!);
        return source === AppToolSourceEnum.personal ? getToolRawId(pluginId) : '';
      } catch {
        return '';
      }
    })
    .filter((id) => ObjectIdSchema.safeParse(id).success);

  if (appIds.length === 0) return new Map<string, string>();

  const apps = await MongoApp.find({ _id: { $in: appIds } }, 'modelName').lean();

  return new Map(
    apps.filter((app) => !!app.modelName).map((app) => [String(app._id), app.modelName!])
  );
};

export const getAppToolModelName = (modelNames: Map<string, string>, pluginId?: string) => {
  if (!pluginId) return undefined;
  try {
    return modelNames.get(getToolRawId(pluginId));
  } catch {
    return undefined;
  }
};

/** 模型侧函数名取值优先级：节点别名 > 应用级模型名 > 系统工具 toolId > 回落 nodeId */
export const resolveToolAlias = (node: RuntimeNodeItemType, appModelNames: Map<string, string>) => {
  return (
    node.toolAlias ||
    getAppToolModelName(appModelNames, node.pluginId) ||
    getSystemToolModelName(node.toolConfig?.systemTool?.toolId)
  );
};

export const updateToolInputValue = ({
  params,
  inputs
}: {
  params: Record<string, any>;
  inputs: FlowNodeInputItemType[];
}) => {
  return inputs.map((input) => ({
    ...input,
    value: params[input.key] ?? input.value
  }));
};

export const filterToolResponseToPreview = (response: AIChatItemValueItemType[]) => {
  return response.map((item) => {
    if (item.tools) {
      const formatTools = item.tools?.map((tool) => {
        return {
          ...tool,
          response: tool.hideInUI ? tool.response : sliceStrStartEnd(tool.response, 500, 500)
        };
      });
      return {
        ...item,
        tools: formatTools
      };
    }

    return item;
  });
};

export const formatToolResponse = (toolResponses: any) => {
  if (typeof toolResponses === 'object') {
    return JSON.stringify(toolResponses, null, 2);
  }

  return toolResponses ? String(toolResponses) : 'none';
};

// 在原参上改变值，不修改原对象，tool workflow 中，使用的还是原对象
export const initToolCallEdges = (edges: RuntimeEdgeItemType[], entryNodeIds: string[]) => {
  edges.forEach((edge) => {
    if (entryNodeIds.includes(edge.target)) {
      edge.status = 'active';
    }
  });
};

export const initToolNodes = (
  nodes: RuntimeNodeItemType[],
  entryNodeIds: string[],
  startParams?: Record<string, any>
) => {
  nodes.forEach((node) => {
    if (entryNodeIds.includes(node.nodeId)) {
      node.isEntry = true;
      if (startParams) {
        node.inputs = updateToolInputValue({ params: startParams, inputs: node.inputs });
      }
    }
  });
};
