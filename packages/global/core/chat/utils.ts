import { type DispatchNodeResponseType } from '../workflow/runtime/type';
import { FlowNodeTypeEnum } from '../workflow/node/constant';
import { ChatRoleEnum, ChatSourceEnum } from './constants';
import {
  type AIChatItemValueItemType,
  type ChatHistoryItemResType,
  type ChatItemMiniType,
  type UserChatItemValueItemType
} from './type';
import { sliceStrStartEnd } from '../../common/string/tools';
import { CHILD_PROCESS_MAX_DEPTH } from './toolProgress';
import { PublishChannelEnum } from '../../support/outLink/constant';
import { removeDatasetCiteText } from '../ai/llm/utils';
import type { WorkflowInteractiveResponseType } from '../workflow/template/system/interactive/type';
import { ConfirmPlanAgentText } from '../workflow/runtime/constants';
import type { AgentPlanType, AgentPlanStatusType } from '../ai/agent/type';

export type PlanAskInfo = {
  question: string;
  answer: string;
};

export const mergePlanSSEValue = (
  values: AIChatItemValueItemType[],
  e: {
    plan?: AgentPlanType;
    planStatus?: AgentPlanStatusType;
    responseValueId?: string;
    stepId?: string;
  }
): AIChatItemValueItemType[] => {
  // failed 终止态：移除骨架值，不新增（骨架与 plan 共用同 id，此时该值仅含 planStatus）
  if (e.planStatus?.status === 'failed') {
    return values.filter(
      (v) => !(v.planStatus && (!e.responseValueId || v.id === e.responseValueId))
    );
  }
  const patch: Partial<AIChatItemValueItemType> = e.plan
    ? { plan: e.plan, planStatus: undefined }
    : { planStatus: e.planStatus };
  const index = e.responseValueId ? values.findIndex((v) => v.id === e.responseValueId) : -1;

  if (index >= 0) {
    return [...values.slice(0, index), { ...values[index], ...patch }, ...values.slice(index + 1)];
  }
  return [...values, { id: e.responseValueId, stepId: e.stepId, ...patch }];
};

export const getPlanCallResponseText = ({
  plan,
  assistantResponses
}: {
  plan: AgentPlanType;
  assistantResponses: AIChatItemValueItemType[];
}): string => {
  // 1. 获取 ask 信息
  const askText = (() => {
    const asks = assistantResponses
      .map((item) => {
        const interactive = item.interactive;
        if (!interactive) return;
        if (interactive.type === 'agentPlanAskQuery') {
          const question = interactive.params?.content?.trim();
          if (!question) return;
          const answer = interactive.params?.answer?.trim() || undefined;
          return JSON.stringify({ question, answer });
        }

        if (interactive.type === 'agentPlanAskUserForm') {
          const question = interactive.params?.description?.trim();
          const answer =
            interactive.params?.inputForm
              ?.map((item) => {
                if (!item?.label) return '';
                const val =
                  typeof item.value === 'object' ? JSON.stringify(item.value) : String(item.value);
                return `${item.label}: ${val}`;
              })
              .filter(Boolean)
              .join('; ') || undefined;

          if (!question && !answer) return;
          return JSON.stringify({ question, answer });
        }
        return undefined;
      })
      .filter(Boolean) as string[];

    return asks.join('\n');
  })();

  // 2. 获取 step 信息; 如果是中途暂停，则需要提示用户暂停
  const { stepText, isPause } = (() => {
    const stepValues = assistantResponses.filter((item) => item.stepId);
    let isPause = false;
    const stepResults = plan.steps.map((step, index) => {
      const result = stepValues
        .filter((item) => item.stepId === step.id)
        .map((item) => item.text?.content?.trim() || '')
        .filter(Boolean)
        .join('\n');

      const executed = !!result;

      if (!executed) {
        isPause = true;
      }

      return `(${index + 1}) [${executed ? `executed` : `pending`}] id=${step.id}; title=${step.title || ''}; description=${step.description || ''}${result ? `; result: ${result}` : ''}`;
    });

    return {
      stepText: stepResults.join('\n'),
      isPause
    };
  })();

  return `${isPause ? 'PLAN_PAUSE_HANDOFF' : ''}
COLLECTED INFO:
${askText}
STEPS: 
${stepText}`;
};

// Concat 2 -> 1, and sort by role
export const concatHistories = (histories1: ChatItemMiniType[], histories2: ChatItemMiniType[]) => {
  const newHistories = [...histories1, ...histories2];
  return newHistories.sort((a) => {
    if (a.obj === ChatRoleEnum.System) {
      return -1;
    }
    return 1;
  });
};

export const getChatTitleFromChatMessage = (
  message?: ChatItemMiniType,
  defaultValue = '新对话'
) => {
  const textMsg = message?.value.find((item) => 'text' in item && item.text);

  if (textMsg?.text?.content) {
    return textMsg.text.content.slice(0, 20);
  }

  return defaultValue;
};

// Keep the first n and last n characters
export const getHistoryPreview = (
  completeMessages: ChatItemMiniType[],
  size = 100,
  useVision = false
): {
  obj: ChatRoleEnum;
  value: string;
}[] => {
  return completeMessages.map((item, i) => {
    const n =
      (item.obj === ChatRoleEnum.System && i === 0) || i >= completeMessages.length - 2 ? size : 50;

    // Get message text content
    const rawText = (() => {
      if (item.obj === ChatRoleEnum.System) {
        return item.value?.map((item) => item.text?.content).join('') || '';
      } else if (item.obj === ChatRoleEnum.Human) {
        return (
          item.value
            ?.map((item) => {
              if (item?.text?.content) return item?.text?.content;
              if (item.file?.type === 'image' && useVision)
                return `![Input an image](${item.file.url.slice(0, 100)}...)`;
              return '';
            })
            .join('\n') || ''
        );
      } else if (item.obj === ChatRoleEnum.AI) {
        return (
          item.value
            ?.map((item) => {
              return (
                item.text?.content || item?.tools?.map((item) => item.toolName).join(',') || ''
              );
            })
            .join('')
            .trim() || ''
        );
      }
      return '';
    })();

    return {
      obj: item.obj,
      value: sliceStrStartEnd(rawText, n, n)
    };
  });
};

// Filter workflow public response
export const filterPublicNodeResponseData = ({
  nodeRespones = [],
  responseDetail = false
}: {
  nodeRespones?: ChatHistoryItemResType[];
  responseDetail?: boolean;
}) => {
  const publicNodeMap: Record<string, any> = {
    [FlowNodeTypeEnum.appModule]: true,
    [FlowNodeTypeEnum.pluginModule]: true,
    [FlowNodeTypeEnum.datasetSearchNode]: true,
    [FlowNodeTypeEnum.agent]: true,
    [FlowNodeTypeEnum.pluginOutput]: true,
    [FlowNodeTypeEnum.runApp]: true,
    [FlowNodeTypeEnum.toolCall]: true,
    [FlowNodeTypeEnum.tool]: true
  };

  const commonFields = {
    moduleType: true,
    pluginOutput: true,
    runningTime: true,
    toolId: true
  };
  const filedMap: Record<string, boolean> = responseDetail
    ? {
        quoteList: true,
        ...commonFields
      }
    : commonFields;

  return nodeRespones
    .filter((item) => publicNodeMap[item.moduleType])
    .map((item) => {
      const obj: DispatchNodeResponseType = {};
      for (const key in item) {
        if (key === 'toolDetail' || key === 'pluginDetail') {
          obj[key] = filterPublicNodeResponseData({ nodeRespones: item[key], responseDetail });
        } else if (filedMap[key]) {
          // @ts-expect-error Dynamic public field copy is constrained by filedMap.
          obj[key] = item[key];
        }
      }
      return obj as ChatHistoryItemResType;
    });
};

// Remove dataset cite in ai response
export const removeAIResponseCite = <T extends AIChatItemValueItemType[] | string>(
  value: T,
  retainCite: boolean,
  depth = 0
): T => {
  if (retainCite) return value;

  if (typeof value === 'string') {
    return removeDatasetCiteText(value, false) as T;
  }

  return value.map<AIChatItemValueItemType>((item) => {
    const next: AIChatItemValueItemType = {
      ...item,
      ...(item.text?.content
        ? {
            text: {
              ...item.text,
              content: removeDatasetCiteText(item.text.content, false)
            }
          }
        : {}),
      ...(item.reasoning?.content
        ? {
            reasoning: {
              ...item.reasoning,
              content: removeDatasetCiteText(item.reasoning.content, false)
            }
          }
        : {})
    };
    // 子代理过程内的正文/思考同样受 showCite 约束；无 childProcess 时逐字不变
    if (depth < CHILD_PROCESS_MAX_DEPTH) {
      if (item.tools?.some((tool) => tool?.childProcess?.length)) {
        next.tools = item.tools.map((tool) =>
          tool?.childProcess?.length
            ? { ...tool, childProcess: removeAIResponseCite(tool.childProcess, false, depth + 1) }
            : tool
        );
      }
      if (item.tool?.childProcess?.length) {
        next.tool = {
          ...item.tool,
          childProcess: removeAIResponseCite(item.tool.childProcess, false, depth + 1)
        };
      }
    }
    return next;
  }) as T;
};

export const removeEmptyUserInput = (input?: UserChatItemValueItemType[]) => {
  return (
    input?.filter((item) => {
      // 有文本内容，保留
      if (item.text?.content?.trim()) {
        return true;
      }
      // 有文件且文件有 key 或 url，保留
      if (item.file && (item.file.key || item.file.url)) {
        return true;
      }
      // 其他情况过滤掉
      return false;
    }) || []
  );
};

export const getPluginOutputsFromChatResponses = (responses: ChatHistoryItemResType[]) => {
  const outputs =
    responses.find((item) => item.moduleType === FlowNodeTypeEnum.pluginOutput)?.pluginOutput ?? {};
  return outputs;
};

/**
 * 标记最终答复（服务端封缄与读时补标共用）。
 * 先幂等清除旧标，再给「最后一个过程锚点之后的连续 text 尾段」打 text.isFinal=true。
 * 过程锚点 = tools/skills/tool 非空，或 reasoning-only（有 reasoning 无 text）；
 * {reasoning,text} 合并值不算锚点（同轮思考+正文，属最终轮）。
 * clean=false（出错/交互挂起/中断/撞轮次上限）或含 plan/planStatus/stepTitle/interactive/stepId
 * 的记录不标（专属形态/分步交既有 folded 机制）。
 */
export const sealFinalAnswerText = (
  values: AIChatItemValueItemType[],
  { clean }: { clean: boolean }
): AIChatItemValueItemType[] => {
  const cleared = values.map((item) => {
    if (!item.text || item.text.isFinal === undefined) return item;
    return { ...item, text: { content: item.text.content } };
  });

  if (!clean) return cleared;
  if (cleared.some((v) => v.plan || v.planStatus || v.stepTitle || v.interactive || v.stepId)) {
    return cleared;
  }

  const isAnchor = (v: AIChatItemValueItemType) => {
    const hasTool =
      (v.tools && v.tools.length > 0) || (v.skills && v.skills.length > 0) || !!v.tool;
    const reasoningOnly = !!v.reasoning?.content && !v.text?.content;
    return hasTool || reasoningOnly;
  };

  let lastAnchor = -1;
  cleared.forEach((v, i) => {
    if (isAnchor(v)) lastAnchor = i;
  });

  const result = [...cleared];
  for (let i = lastAnchor + 1; i < result.length; i++) {
    const v = result[i];
    if (!v.text?.content) break;
    result[i] = { ...v, text: { ...v.text, isFinal: true } };
  }
  return result;
};

export const getChatSourceByPublishChannel = (publishChannel: PublishChannelEnum) => {
  switch (publishChannel) {
    case PublishChannelEnum.share:
      return ChatSourceEnum.share;
    case PublishChannelEnum.iframe:
      return ChatSourceEnum.share;
    case PublishChannelEnum.apikey:
      return ChatSourceEnum.api;
    case PublishChannelEnum.feishu:
      return ChatSourceEnum.feishu;
    case PublishChannelEnum.wecom:
      return ChatSourceEnum.wecom;
    case PublishChannelEnum.wechat:
      return ChatSourceEnum.wechat;
    case PublishChannelEnum.officialAccount:
      return ChatSourceEnum.official_account;
    default:
      return ChatSourceEnum.online;
  }
};

// 扁平化响应
export const getFlatAppResponses = (res: ChatHistoryItemResType[]): ChatHistoryItemResType[] => {
  return res
    .map((item) => {
      return [
        item,
        ...getFlatAppResponses(item.pluginDetail || []),
        ...getFlatAppResponses(item.toolDetail || []),
        ...getFlatAppResponses(item.loopDetail || []),
        ...getFlatAppResponses(item.childrenResponses || [])
      ];
    })
    .flat();
};

/* 
  对于交互模式下，有两种响应：
  1. 提交交互结果，此时不会新增一条 user 消息
  2. 发送 user 消息，此时对话会新增一条 user 消息
*/
export const checkInteractiveResponseStatus = ({
  interactive,
  input
}: {
  interactive: { type: WorkflowInteractiveResponseType['type'] };
  input: string;
}): 'submit' | 'query' => {
  if (interactive.type === 'agentPlanAskQuery') {
    return 'query';
  }
  if (interactive.type === 'agentPlanAskUserForm') {
    try {
      // 如果是表单提交，会是一个对象，如果解析失败，则认为是非表单提交。
      JSON.parse(input);
    } catch {
      return 'query';
    }
  } else if (interactive.type === 'agentPlanCheck' && input !== ConfirmPlanAgentText) {
    return 'query';
  }
  return 'submit';
};

/*
  Merge chat responseData
  1. Same tool mergeSignId (Interactive tool node)
  2. Recursively merge plugin details with same mergeSignId
*/
export const mergeChatResponseData = (
  responseDataList: ChatHistoryItemResType[]
): ChatHistoryItemResType[] => {
  const result: ChatHistoryItemResType[] = [];
  const mergeMap = new Map<string, number>(); // mergeSignId -> result index

  for (const item of responseDataList) {
    if (item.mergeSignId && mergeMap.has(item.mergeSignId)) {
      // Merge with existing item
      const existingIndex = mergeMap.get(item.mergeSignId)!;
      const existing = result[existingIndex];

      result[existingIndex] = {
        ...item,
        runningTime: +((existing.runningTime || 0) + (item.runningTime || 0)).toFixed(2),
        totalPoints: (existing.totalPoints || 0) + (item.totalPoints || 0),
        childTotalPoints: (existing.childTotalPoints || 0) + (item.childTotalPoints || 0),
        toolDetail: mergeChatResponseData([
          ...(existing.toolDetail || []),
          ...(item.toolDetail || [])
        ]),
        loopDetail: mergeChatResponseData([
          ...(existing.loopDetail || []),
          ...(item.loopDetail || [])
        ]),
        pluginDetail: mergeChatResponseData([
          ...(existing.pluginDetail || []),
          ...(item.pluginDetail || [])
        ])
      };
    } else {
      // Add new item
      result.push(item);
      if (item.mergeSignId) {
        mergeMap.set(item.mergeSignId, result.length - 1);
      }
    }
  }

  return result;
};
