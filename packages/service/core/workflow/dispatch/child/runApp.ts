import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import type { ModuleDispatchProps } from '@fastgpt/global/core/workflow/runtime/type';
import { runWorkflow } from '../index';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import {
  getWorkflowEntryNodeIds,
  storeEdges2RuntimeEdges,
  rewriteNodeOutputByHistories,
  storeNodes2RuntimeNodes,
  textAdaptGptResponse
} from '@fastgpt/global/core/workflow/runtime/utils';
import type { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { getNodeErrResponse, getHistories } from '../utils';
import { WorkflowVariableState } from '../utils/variables';
import { chatValue2RuntimePrompt, runtimePrompt2ChatsValue } from '@fastgpt/global/core/chat/adapt';
import { type DispatchNodeResultType } from '@fastgpt/global/core/workflow/runtime/type';
import { authAppByTmbId } from '../../../../support/permission/app/auth';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { getAppVersionById } from '../../../app/version/controller';
import { parseUrlToFileType } from '../../utils/context';
import { getUserChatInfo } from '../../../../support/user/team/utils';
import { getRunningUserInfoByTmbId } from '../../../../support/user/team/utils';
import { getChatChildVariables } from '../../../chat/controller';

type Props = ModuleDispatchProps<{
  [NodeInputKeyEnum.userChatInput]: string;
  [NodeInputKeyEnum.history]?: ChatItemMiniType[] | number;
  [NodeInputKeyEnum.fileUrlList]?: string[];
  [NodeInputKeyEnum.forbidStream]?: boolean;
  [NodeInputKeyEnum.fileUrlList]?: string[];
}>;
type Response = DispatchNodeResultType<{
  [NodeOutputKeyEnum.answerText]: string;
  [NodeOutputKeyEnum.history]: ChatItemMiniType[];
}>;

export const dispatchRunAppNode = async (props: Props): Promise<Response> => {
  const {
    runningAppInfo,
    histories,
    query,
    lastInteractive,
    node: { pluginId: appId, version },
    workflowStreamResponse,
    params,
    variableState
  } = props;

  const {
    system_forbid_stream = false,
    userChatInput,
    history,
    fileUrlList,
    ...childrenAppVariables
  } = params;
  const { files } = chatValue2RuntimePrompt(query);

  const userInputFiles = (() => {
    if (fileUrlList) {
      return fileUrlList
        .map((url) => parseUrlToFileType(url))
        .filter((file): file is NonNullable<typeof file> => Boolean(file));
    }
    // Adapt version 4.8.13 upgrade
    return files;
  })();

  if (!userChatInput && !userInputFiles) {
    return getNodeErrResponse({ error: 'Input is empty' });
  }
  if (!appId) {
    return getNodeErrResponse({ error: 'pluginId is empty' });
  }

  try {
    // Auth the app by tmbId(Not the user, but the workflow user)
    const { app: appData } = await authAppByTmbId({
      appId: appId,
      tmbId: runningAppInfo.tmbId,
      per: ReadPermissionVal
    });
    const { nodes, edges, chatConfig } = await getAppVersionById({
      appId,
      versionId: version,
      app: appData
    });

    const childStreamResponse = system_forbid_stream ? false : props.stream;
    // Auto line
    if (childStreamResponse) {
      workflowStreamResponse?.({
        event: SseResponseEventEnum.answer,
        data: textAdaptGptResponse({
          text: '\n'
        })
      });
    }

    const chatHistories = getHistories(history, histories);

    // Rewrite children app variables
    const { externalProvider } = await getUserChatInfo(appData.tmbId);
    const childRunningAppInfo = {
      id: String(appData._id),
      teamId: appData.teamId,
      tmbId: appData.tmbId,
      name: appData.name,
      isChildApp: true
    };
    // 仅「本次被工具调用命中的子应用节点」启用父变量兜底与会话保留，其余路径保持原行为
    const asTool =
      props.isToolCall === true &&
      props.parentToolNodes?.some((t) => t.nodeId === props.node.nodeId);
    let inputVariables: Record<string, unknown> = childrenAppVariables;
    if (asTool) {
      const priorChild = await getChatChildVariables({
        appId: runningAppInfo.id,
        chatId: props.chatId,
        childAppId: appId
      });
      const defaultMap = new Map((chatConfig.variables ?? []).map((v) => [v.key, v.defaultValue]));
      inputVariables = { ...variableState.toStoreRecord(), ...priorChild };
      for (const [key, value] of Object.entries(childrenAppVariables)) {
        // 节点输入被 appData2FlowNodeIO 预置为 defaultValue，等于默认值视为未显式配置
        const isExplicit =
          value !== undefined &&
          value !== '' &&
          JSON.stringify(value) !== JSON.stringify(defaultMap.get(key));
        if (isExplicit) inputVariables[key] = value;
      }
    }
    const childrenVariableState = await WorkflowVariableState.create({
      timezone: props.timezone,
      runningAppInfo: childRunningAppInfo,
      chatId: props.chatId,
      responseChatItemId: props.responseChatItemId,
      histories: chatHistories,
      uid: props.uid,
      variablesConfig: chatConfig.variables,
      inputVariables,
      externalVariables: externalProvider?.externalWorkflowVariables,
      sourceVariableState: variableState
    });
    const initialRuntime = asTool ? childrenVariableState.toRuntimeRecord() : undefined;

    const childrenInteractive =
      lastInteractive?.type === 'childrenInteractive'
        ? lastInteractive.params.childrenResponse
        : undefined;
    const runtimeNodes = rewriteNodeOutputByHistories(
      storeNodes2RuntimeNodes(
        nodes,
        getWorkflowEntryNodeIds(nodes, childrenInteractive || undefined)
      ),
      childrenInteractive
    );

    const runtimeEdges = storeEdges2RuntimeEdges(edges, childrenInteractive);
    const theQuery = childrenInteractive
      ? query
      : runtimePrompt2ChatsValue({ files: userInputFiles, text: userChatInput });

    const {
      flowResponses,
      flowUsages,
      assistantResponses,
      runTimes,
      workflowInteractiveResponse,
      system_memories,
      customFeedbacks,
      childVariables: innerChildVariables
    } = await runWorkflow({
      ...props,
      lastInteractive: childrenInteractive,
      // Rewrite stream mode
      ...(system_forbid_stream
        ? {
            stream: false,
            workflowStreamResponse: undefined
          }
        : {}),
      runningAppInfo: {
        id: String(appData._id),
        name: appData.name,
        teamId: String(appData.teamId),
        tmbId: String(appData.tmbId),
        isChildApp: true
      },
      runningUserInfo: await getRunningUserInfoByTmbId(appData.tmbId),
      runtimeNodes,
      runtimeEdges,
      histories: chatHistories,
      variableState: childrenVariableState,
      query: theQuery,
      chatConfig
    });

    // 会话级保留：仅回传子应用本次真正改动的变量（runtime 值比较，避免 file/password 存储态误判）
    const childVariables = (() => {
      if (!asTool || !initialRuntime) return innerChildVariables;
      const finalRuntime = childrenVariableState.toRuntimeRecord();
      const store = childrenVariableState.toStoreRecord();
      const delta: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(finalRuntime)) {
        if (!(key in store)) continue;
        if (JSON.stringify(value) !== JSON.stringify(initialRuntime[key])) {
          delta[key] = store[key];
        }
      }
      const merged = {
        ...innerChildVariables,
        ...(Object.keys(delta).length ? { [appId]: delta } : {})
      };
      return Object.keys(merged).length ? merged : undefined;
    })();

    const completeMessages = chatHistories.concat([
      {
        obj: ChatRoleEnum.Human,
        value: query
      },
      {
        obj: ChatRoleEnum.AI,
        value: assistantResponses
      }
    ]);

    const { text } = chatValue2RuntimePrompt(assistantResponses);

    const usagePoints = flowUsages.reduce((sum, item) => sum + (item.totalPoints || 0), 0);
    props.usagePush([
      {
        moduleName: appData.name,
        totalPoints: usagePoints
      }
    ]);

    return {
      data: {
        [NodeOutputKeyEnum.answerText]: text,
        [NodeOutputKeyEnum.history]: completeMessages
      },
      [DispatchNodeResponseKeyEnum.answerText]: text,
      system_memories,
      [DispatchNodeResponseKeyEnum.interactive]: workflowInteractiveResponse
        ? {
            type: 'childrenInteractive',
            params: {
              childrenResponse: workflowInteractiveResponse
            }
          }
        : undefined,
      assistantResponses: system_forbid_stream ? [] : assistantResponses,
      [DispatchNodeResponseKeyEnum.runTimes]: runTimes,
      [DispatchNodeResponseKeyEnum.nodeResponse]: {
        moduleLogo: appData.avatar,
        totalPoints: usagePoints,
        query: userChatInput,
        textOutput: text,
        pluginDetail: appData.permission.hasWritePer ? flowResponses : undefined,
        mergeSignId: props.node.nodeId,
        childVariables
      },
      [DispatchNodeResponseKeyEnum.toolResponses]: text,
      [DispatchNodeResponseKeyEnum.customFeedbacks]: customFeedbacks
    };
  } catch (error) {
    return getNodeErrResponse({ error });
  }
};
