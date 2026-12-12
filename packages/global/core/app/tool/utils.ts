import { AppToolSourceEnum } from '../tool/constants';

/**
  Tool id rule:
  - personal: ObjectId(旧版), personal-objectId(新版)
  - commercial: commercial-ObjectId
  - systemtool: systemTool-id
  - mcp toolset: appId
  - mcp tool pluginId: mcp-appId/toolname
  - http toolset: appId
  - http tool pluginId: http-appId/toolname
  (deprecated) community: community-id
*/
export function splitCombineToolId(id: string): {
  source: AppToolSourceEnum;
  pluginId: string;
  authAppId?: string;
} {
  const splitRes = id.split('-');
  if (splitRes.length === 1) {
    // app id
    return {
      source: AppToolSourceEnum.personal,
      pluginId: id,
      authAppId: id
    };
  }

  const [source, ...rest] = id.split('-') as [AppToolSourceEnum, string | undefined];
  const toolId = rest.join('-');
  if (!source || !toolId) throw new Error('toolId not found');

  // 兼容4.10.0 之前的插件
  if (source === 'community' || id === 'commercial-dalle3') {
    return {
      source: AppToolSourceEnum.systemTool,
      pluginId: toolId
    };
  }

  if (source === AppToolSourceEnum.systemTool) {
    return {
      source: AppToolSourceEnum.systemTool,
      pluginId: toolId
    };
  }
  if (source === AppToolSourceEnum.commercial) {
    return {
      source: AppToolSourceEnum.commercial,
      pluginId: toolId
    };
  }

  // mcp-appId, mcp-appId/toolname
  if (source === AppToolSourceEnum.mcp) {
    const [parentId, toolName] = toolId.split('/');
    return {
      source: AppToolSourceEnum.mcp,
      pluginId: toolId,
      authAppId: parentId
    };
  }
  if (source === AppToolSourceEnum.http) {
    const [parentId, toolName] = toolId.split('/');
    return {
      source: AppToolSourceEnum.http,
      pluginId: toolId,
      authAppId: parentId
    };
  }
  if (source === AppToolSourceEnum.personal) {
    return {
      source: AppToolSourceEnum.personal,
      pluginId: toolId,
      authAppId: toolId
    };
  }

  throw new Error('Invalid tool id');
}

export const getToolRawId = (id: string) => {
  const toolId = splitCombineToolId(id).pluginId;

  // 兼容 toolset
  return toolId.split('/')[0];
};

/**
 * 模型侧工具名约束：OpenAI 要求 function name 匹配 ^[a-zA-Z0-9_-]{1,64}$
 * 工具集子节点名形如 `${source}-${toolSetId}-${modelName}`，前缀占掉固定长度，剩余给 modelName
 */
export const TOOL_MODEL_NAME_REGEX = /^[a-zA-Z0-9_-]{1,35}$/;
export const MAX_MODEL_TOOL_NAME_LENGTH = 64;

export const getToolSetModelNodeId = ({
  source,
  toolSetId,
  modelName
}: {
  source: AppToolSourceEnum.mcp | AppToolSourceEnum.http;
  toolSetId: string;
  modelName: string;
}) => `${source}-${toolSetId}-${modelName}`;

/**
 * 计算工具集子节点的运行时 nodeId（即模型侧函数名）。
 * 未配置/非法/重名/超长时回落 `${toolSetId}${index}`，与历史行为逐字节一致。
 */
export const getToolSetChildNodeIds = ({
  source,
  toolSetId,
  toolList
}: {
  source: AppToolSourceEnum.mcp | AppToolSourceEnum.http;
  toolSetId: string;
  toolList: { modelName?: string }[];
}): string[] => {
  const used = new Set<string>();

  return toolList.map((tool, index) => {
    const fallback = `${toolSetId}${index}`;
    const modelName = tool.modelName;

    if (!modelName || !TOOL_MODEL_NAME_REGEX.test(modelName) || used.has(modelName)) {
      return fallback;
    }

    const nodeId = getToolSetModelNodeId({ source, toolSetId, modelName });
    if (nodeId.length > MAX_MODEL_TOOL_NAME_LENGTH) return fallback;

    used.add(modelName);
    return nodeId;
  });
};

/** 返回第一个重复的 modelName，空值不参与判重 */
export const findDuplicateModelName = (toolList: { modelName?: string }[]) => {
  const seen = new Set<string>();

  for (const tool of toolList) {
    const modelName = tool.modelName;
    if (!modelName) continue;
    if (seen.has(modelName)) return modelName;
    seen.add(modelName);
  }

  return undefined;
};

/**
 * 系统工具没有 app 记录，用其 toolId（形如 systemTool-getCurrentTime）派生模型侧函数名，
 * 替代随机画布 nodeId。非法字符归一，超长或清洗后为空时返回 undefined 走回落。
 */
export const getSystemToolModelName = (toolId?: string) => {
  if (!toolId) return undefined;

  const name = toolId
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, MAX_MODEL_TOOL_NAME_LENGTH);

  return name || undefined;
};
