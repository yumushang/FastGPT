import type { localeType } from '@fastgpt/global/common/i18n/type';
import type { SkillToolType } from '@fastgpt/global/core/ai/skill/type';
import type { SubAppRuntimeType } from './type';
import { getAgentRuntimeTools } from './sub/tool/utils';
import type { ChatCompletionTool } from '@fastgpt/global/core/ai/llm/type';
import { readFileTool } from './sub/file/utils';
import { PlanAgentTool } from './sub/plan/constants';
import { datasetSearchTool } from './sub/dataset/utils';
import { SANDBOX_TOOLS } from '@fastgpt/global/core/ai/sandbox/constants';

export const getSubapps = async ({
  tmbId,
  tools,
  lang,
  getPlanTool,
  hasDataset,
  hasFiles,
  useAgentSandbox,
  extraTools
}: {
  tmbId: string;
  tools: SkillToolType[];
  lang?: localeType;
  getPlanTool?: Boolean;
  hasDataset?: boolean;
  hasFiles: boolean;
  useAgentSandbox?: boolean;
  extraTools?: ChatCompletionTool[];
}): Promise<{
  completionTools: ChatCompletionTool[];
  subAppsMap: Map<string, SubAppRuntimeType>;
}> => {
  const subAppsMap = new Map<string, SubAppRuntimeType>();
  const completionTools: ChatCompletionTool[] = [];

  /* Plan */
  if (getPlanTool) {
    completionTools.push(PlanAgentTool);
  }
  /* File */
  if (hasFiles) {
    completionTools.push(readFileTool);
  }

  /* Dataset Search */
  if (hasDataset) {
    completionTools.push(datasetSearchTool);
  }

  /* Sandbox Shell */
  if (useAgentSandbox && global.feConfigs?.show_agent_sandbox) {
    completionTools.push(...SANDBOX_TOOLS);
  }

  /* Capability extra tools (e.g. sandbox skills) */
  if (extraTools && extraTools.length > 0) {
    completionTools.push(...extraTools);
  }

  /* System tool */
  const formatTools = await getAgentRuntimeTools({
    tools,
    tmbId,
    lang
  });
  const usedNames = new Set(completionTools.map((tool) => tool.function.name));
  formatTools.forEach((tool) => {
    const subApp = {
      type: tool.type,
      id: tool.id,
      name: tool.name,
      avatar: tool.avatar,
      version: tool.version,
      toolConfig: tool.toolConfig,
      params: tool.params
    };
    subAppsMap.set(tool.id, subApp);

    // 函数名与系统工具或其他工具重名时回落 id，避免模型侧出现同名工具
    const fnName = tool.requestSchema.function.name;
    if (fnName !== tool.id && usedNames.has(fnName)) {
      tool.requestSchema.function.name = tool.id;
    }
    const finalName = tool.requestSchema.function.name;
    usedNames.add(finalName);
    completionTools.push(tool.requestSchema);

    // 模型按函数名回调，别名也要能解析回同一个工具
    if (finalName !== tool.id) {
      subAppsMap.set(finalName, subApp);
    }
  });

  return {
    completionTools,
    subAppsMap
  };
};
