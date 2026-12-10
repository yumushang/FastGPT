import {
  SANDBOX_GET_FILE_URL_TOOL,
  SANDBOX_ICON,
  SANDBOX_NAME,
  SANDBOX_READ_FILE_TOOL_NAME,
  SANDBOX_SHELL_TOOL
} from '../../../ai/sandbox/constants';
import type { I18nStringType } from '../../../../common/i18n/type';
import { setPlanToolName, updatePlanToolName } from '../../../ai/agent/constants';
import { skillToolsMap } from './skillTools';
import { confirmToolsMap } from './confirmTools';
import { readSkillToolsMap } from './readSkillTools';

export enum SubAppIds {
  plan = 'plan_agent',
  ask = 'ask_agent',
  model = 'model_agent',
  fileRead = 'file_read',
  datasetSearch = 'dataset_search',
  sandboxTool = 'sandbox_shell',
  sandboxGetFileUrl = 'sandbox_get_file_url',
  confirm = 'user_confirm',
  readSkill = 'read_skill'
}

export const systemSubInfo: Record<
  string,
  { name: I18nStringType; avatar: string; toolDescription: string }
> = {
  [SubAppIds.sandboxTool]: {
    name: SANDBOX_NAME,
    avatar: SANDBOX_ICON,
    toolDescription: SANDBOX_SHELL_TOOL.function.description!
  },
  [SubAppIds.sandboxGetFileUrl]: {
    name: SANDBOX_READ_FILE_TOOL_NAME,
    avatar: SANDBOX_ICON,
    toolDescription: SANDBOX_GET_FILE_URL_TOOL.function.description!
  },
  [SubAppIds.plan]: {
    name: {
      'zh-CN': '规划Agent',
      'zh-Hant': '規劃Agent',
      en: 'PlanAgent'
    },
    avatar: 'common/detail',
    toolDescription: '将任务拆解成多个步骤执行，适合处理复杂任务。'
  },
  [SubAppIds.fileRead]: {
    name: {
      'zh-CN': '文件解析',
      'zh-Hant': '文件解析',
      en: 'FileParsing'
    },
    avatar: 'core/workflow/template/readFiles',
    toolDescription: '读取文件内容，并返回文件内容。'
  },
  [SubAppIds.datasetSearch]: {
    name: {
      'zh-CN': '知识库检索',
      'zh-Hant': '知識庫檢索',
      en: 'DatasetSearch'
    },
    avatar: 'core/workflow/template/datasetSearch',
    toolDescription:
      '搜索知识库获取相关信息，当有相关知识库信息的时候可以使用此工具来对知识库进行检索'
  },
  [SubAppIds.ask]: {
    name: {
      'zh-CN': '询问Agent',
      'zh-Hant': '詢問Agent',
      en: 'AskAgent'
    },
    avatar: 'core/workflow/template/agent',
    toolDescription: '询问用户问题，并返回用户回答。'
  },
  [SubAppIds.model]: {
    name: {
      'zh-CN': '模型Agent',
      'zh-Hant': '模型Agent',
      en: 'ModelAgent'
    },
    avatar: 'core/workflow/template/agent',
    toolDescription: '调用 LLM 模型完成一些通用任务。'
  },
  [setPlanToolName]: {
    name: {
      'zh-CN': '设置计划',
      'zh-Hant': '設定計畫',
      en: 'Set plan'
    },
    avatar: 'core/app/agent/child/plan',
    toolDescription: 'Create the active plan for a complex task.'
  },
  [updatePlanToolName]: {
    name: {
      'zh-CN': '更新计划',
      'zh-Hant': '更新計畫',
      en: 'Update plan'
    },
    avatar: 'core/app/agent/child/plan',
    toolDescription: 'Maintain an existing active plan.'
  },
  ...skillToolsMap,
  ...confirmToolsMap,
  ...readSkillToolsMap
};

/** 画布工具节点别名（模型侧函数名）约束 */
export const TOOL_ALIAS_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

/** 系统内置工具占用的函数名，画布工具别名不得使用 */
export const reservedToolNames = new Set<string>(Object.keys(systemSubInfo));
