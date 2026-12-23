import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
  CompletionFinishReason
} from '@fastgpt/global/core/ai/llm/type';
import {
  SseResponseEventEnum,
  DispatchNodeResponseKeyEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import {
  textAdaptGptResponse,
  replaceEditorVariable
} from '@fastgpt/global/core/workflow/runtime/utils';
import { runWorkflow } from '../../index';
import type { DocumentProposalPayload, WorkflowResponseType } from '../../type';
import type { DocOp } from '@fastgpt/global/common/string/markdownBlocks';
import type { ChildResponseItemType, DispatchToolModuleProps, ToolNodeItemType } from './type';
import {
  chats2GPTMessages,
  GPTMessages2Chats,
  chatValue2RuntimePrompt
} from '@fastgpt/global/core/chat/adapt';
import type {
  AIChatItemValueItemType,
  ToolModuleResponseItemType,
  ToolProgressType
} from '@fastgpt/global/core/chat/type';
import { sealFinalAnswerText } from '@fastgpt/global/core/chat/utils';
import { applyToolProgress, compactChildProcess } from '@fastgpt/global/core/chat/toolProgress';
import { formatToolResponse, initToolCallEdges, initToolNodes } from './utils';
import { parseJsonArgs } from '../../../../ai/utils';
import { sliceStrStartEnd } from '@fastgpt/global/common/string/tools';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import {
  toolValueTypeList,
  valueTypeJsonSchemaMap,
  WorkflowIOValueTypeEnum,
  NodeInputKeyEnum
} from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { WorkflowInteractiveResponseType } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import {
  CONFIRM_TOOL,
  CONFIRM_TOOL_NAME,
  CONFIRM_EMPTY_RESPONSE,
  CONFIRM_SKIP_RESPONSE,
  ConfirmToolSchema,
  getConfirmToolResponseText,
  normalizeConfirm
} from '@fastgpt/global/core/workflow/node/agent/confirmTools';
import {
  READ_SKILL_NAME,
  ReadSkillToolSchema,
  buildReadSkillTool
} from '@fastgpt/global/core/workflow/node/agent/readSkillTools';
import { dispatchSkill } from '../../tools/skill';
import { createDocumentDrafts } from './documentDraft';
import {
  getDocumentTools,
  isDocumentToolName,
  parseDocumentArguments,
  runDocumentTool,
  summarizeDocumentArgs,
  executeDocumentTag,
  planDocumentTag,
  prepareDocumentTagProposal,
  proposalConsumedBlockIds,
  annotationGateError,
  type DocumentTagProposalBaseline
} from '../../tools/documentEdit';
import {
  compactDocumentText,
  createDocumentTagParser,
  describeDocumentError,
  isDocumentTagEnabled,
  isDocumentTagReviewEnabled,
  UNCLOSED_DOCUMENT_NOTICE,
  type DocTagAttrs
} from './documentStream';
import { runAgentCall } from '../../../../ai/llm/agentCall';
import type { ToolCallChildrenInteractive } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import type { JsonSchemaPropertiesItemType } from '@fastgpt/global/core/app/jsonschema';
import {
  SANDBOX_SYSTEM_PROMPT,
  SANDBOX_ICON,
  SANDBOX_TOOL_NAME,
  SANDBOX_GET_FILE_URL_TOOL_NAME,
  SANDBOX_TOOLS
} from '@fastgpt/global/core/ai/sandbox/constants';
import {
  getSandboxToolWorkflowResponse,
  getPlanToolWorkflowResponse,
  getConfirmToolWorkflowResponse,
  getReadSkillToolWorkflowResponse
} from './constants';
import { callSandboxTool } from '../../../../ai/sandbox/toolCall';
import { systemSubInfo } from '@fastgpt/global/core/workflow/node/agent/constants';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import {
  applySetPlan,
  applyPlanUpdate,
  createPlanAgentTools,
  finalizePlanOnFinish,
  PLAN_SYSTEM_PROMPT,
  setPlanToolName,
  updatePlanToolName
} from './plan';
import { compactToolCallPlanResponses } from './plan/assistantResponses';
import { readDirectOutput, restoreToolStartParams } from './subAgentUtils';

type ResponseType = {
  requestIds: string[];
  error?: string;
  toolDispatchFlowResponses: ChildResponseItemType[];
  toolCallInputTokens: number;
  toolCallOutputTokens: number;
  toolCallTotalPoints: number; // 每次 LLM 调用单独计价后的累计价格（用于梯度计费）
  completeMessages: ChatCompletionMessageParam[];
  assistantResponses: AIChatItemValueItemType[];
  finish_reason: CompletionFinishReason;
  toolWorkflowInteractiveResponse?: ToolCallChildrenInteractive;
  terminalResponse?: string;
};

/**
 * 子代理过程落库：按 call.id 把收集到的 childProcess 挂到工具项。
 * resume 轮 assistantMessages 只含本轮工具消息（agentCall 只 push toolAssistantMessages），
 * GPTMessages2Chats 产不出同 id 工具项 → 合成追加，由前端按 id 跨 value 合并去重。
 */
const attachChildProcess = (
  values: AIChatItemValueItemType[],
  entries: ToolModuleResponseItemType[]
): AIChatItemValueItemType[] => {
  if (!entries.length) return values;
  const attached = new Set<string>();
  const result = values.map((item) => {
    const list = item.tools ?? (item.tool ? [item.tool] : []);
    if (!list.length) return item;
    let changed = false;
    const next = list.map((tool) => {
      const entry = tool?.id ? entries.find((item) => item.id === tool.id) : undefined;
      if (!entry) return tool;
      changed = true;
      attached.add(entry.id);
      return { ...tool, childProcess: compactChildProcess(entry.childProcess) };
    });
    if (!changed) return item;
    return item.tools ? { ...item, tools: next } : { ...item, tool: next[0] };
  });

  const missing = entries.filter((entry) => !attached.has(entry.id));
  if (!missing.length) return result;
  return [
    ...result,
    ...missing.map((entry) => ({
      tools: [{ ...entry, childProcess: compactChildProcess(entry.childProcess) }]
    }))
  ];
};

/**
 * 落库兜底：子应用本轮没有产生任何卡片事件（如关闭流式）时，
 * 把它返回的 assistantResponses 重放成进度事件，保证卡片不为空。
 */
const replayAssistantResponsesToProgress = (
  values: AIChatItemValueItemType[] | null | undefined,
  emit: (progress: Omit<ToolProgressType, 'parentId'>) => void
) => {
  (values ?? []).forEach((item) => {
    if (item?.reasoning?.content) emit({ kind: 'reasoning', reasoning: item.reasoning.content });
    if (item?.text?.content) emit({ kind: 'text', text: item.text.content });

    const tools = item?.tools ?? (item?.tool ? [item.tool] : []);
    tools.forEach((tool) => {
      if (!tool?.id) return;
      emit({
        kind: 'toolCall',
        id: tool.id,
        tool: {
          id: tool.id,
          toolName: tool.toolName ?? '',
          toolAvatar: tool.toolAvatar ?? '',
          functionName: tool.functionName ?? '',
          params: tool.params ?? '',
          ...(tool.hideInUI ? { hideInUI: true } : {}),
          ...(tool.childProcess ? { childProcess: tool.childProcess } : {})
        }
      });
      if (tool.response != null) {
        emit({ kind: 'toolResponse', id: tool.id, tool: { id: tool.id, response: tool.response } });
      }
    });
  });
};

// 只处理本次执行过的文档调用，避免误改旧流程中同名的普通工具。
type DocumentTagReplacement = { receipt: string; comment?: string } | { error: string };
const DOC_COMMENT_RE = /<!--\s*doc:[\s\S]*?-->\s*/g;
const stripDocComments = (content: string) => content.replace(DOC_COMMENT_RE, '');
const stripHistoryDocComments = (
  messages: ChatCompletionMessageParam[]
): ChatCompletionMessageParam[] =>
  messages.map((message) =>
    message.role === 'assistant' &&
    typeof message.content === 'string' &&
    /<!--\s*doc:/.test(message.content)
      ? { ...message, content: stripDocComments(message.content) }
      : message
  );

const compactDocumentMessages = (
  messages: ChatCompletionMessageParam[],
  summaries: Map<string, string>,
  tagReplacements: DocumentTagReplacement[] = [],
  options: { includeComments?: boolean } = {}
): ChatCompletionMessageParam[] => {
  if (!summaries.size && !tagReplacements.length) return messages;
  return messages.map((message) => {
    if (message.role === 'tool' && summaries.has(message.tool_call_id)) {
      return { ...message, content: summaries.get(message.tool_call_id)! };
    }
    // 标记流写入：落库前把 <doc> 标签替换为回执与定位注释，正文不进历史。
    if (
      message.role === 'assistant' &&
      typeof message.content === 'string' &&
      message.content.includes('<doc')
    ) {
      return {
        ...message,
        content: compactDocumentText(message.content, tagReplacements, options)
      };
    }
    if (message.role !== 'assistant' || !message.tool_calls) return message;
    return {
      ...message,
      tool_calls: message.tool_calls.map((call) => {
        if (!summaries.has(call.id) || !isDocumentToolName(call.function.name)) return call;
        // 历史只留紧凑引用（docId/版本/动作/块ID/长度），正文不落库；模型可按需 doc_read。
        try {
          return {
            ...call,
            function: {
              ...call.function,
              arguments: summarizeDocumentArgs(
                call.function.name,
                parseDocumentArguments(call.function.arguments)
              )
            }
          };
        } catch {
          return { ...call, function: { ...call.function, arguments: '{}' } };
        }
      })
    };
  });
};

export const runToolCall = async (
  props: DispatchToolModuleProps & { documentNode?: ToolNodeItemType }
): Promise<ResponseType> => {
  const {
    messages,
    toolNodes,
    toolModel,
    childrenInteractiveParams,
    childToolPool,
    skillNodes,
    documentNode,
    ...workflowProps
  } = props;
  const {
    checkIsStopping,
    requestOrigin,
    runtimeNodes,
    runtimeEdges,
    stream,
    retainDatasetCite = true,
    externalProvider,
    workflowStreamResponse,
    toolProgressParentId,
    toolProgressSink,
    usagePush,
    params: {
      temperature,
      maxToken,
      aiChatVision,
      aiChatTopP,
      aiChatStopSign,
      aiChatResponseFormat,
      aiChatJsonSchema,
      aiChatExtraBody,
      aiChatReasoning,
      isResponseAnswerText = true,
      useAgentSandbox,
      useAgentPlan,
      useUserConfirm
    }
  } = workflowProps;

  /* 应用工具「过程收进卡片」开关快照。
     必须早于任何 initToolNodes：initToolNodes 会用模型入参覆写节点 input
     （utils.ts updateToolInputValue），模型可伪造同名 key 翻转开关。 */
  const appCardSwitchMap = new Map<string, boolean>(
    (runtimeNodes ?? [])
      .filter((node) => node.flowNodeType === FlowNodeTypeEnum.appModule)
      .map((node) => [
        node.nodeId,
        node.inputs?.find((input) => input.key === NodeInputKeyEnum.processInCard)?.value === true
      ])
  );
  const isAppCardTool = (nodeId?: string, flowNodeType?: string) =>
    flowNodeType === FlowNodeTypeEnum.appModule &&
    !!nodeId &&
    appCardSwitchMap.get(nodeId) === true;

  // 构建 tools 参数
  const toolNodesMap = new Map<string, ToolNodeItemType>();
  const toolFnNameMap = new Map<string, string>();
  const nodeIdSet = new Set(toolNodes.map((item) => item.nodeId));
  const documentTools =
    documentNode && workflowProps.documentContext?.enabled
      ? getDocumentTools(
          workflowProps.documentContext,
          (workflowProps as { docWriteMode?: 'json' | 'tag' }).docWriteMode ??
            (isDocumentTagEnabled() ? 'tag' : 'json')
        )
      : [];
  const isDocumentCall = (name?: string) =>
    documentTools.some((tool) => tool.function.name === name);
  const drafts = documentTools.length && stream ? createDocumentDrafts(workflowProps) : undefined;
  const documentSummaries = new Map<string, string>();
  // 标记文本流写入：模型在回复正文中输出 <doc op=...>正文</doc>，这里解析、预览并执行。
  const tagStream =
    documentNode && workflowProps.documentContext?.enabled && isDocumentTagEnabled()
      ? createDocumentTagParser()
      : undefined;
  type TagResult = { receipt?: string; comment?: string; error?: string; pending?: boolean };
  const tagResults: TagResult[] = [];
  const draftSeq = new Map<string, number>();
  const tagDraftIds = new Map<number, string>();
  const tagBuffer = new Map<number, string[]>();
  const tagPrepared = new Map<
    number,
    | {
        docId: string;
        baseVersion: number;
        blockId?: number;
        insertBlockId?: number;
        draftId?: string;
        opIndex?: number;
      }
    | { error: string }
  >();
  const tagIndexByDraft = new Map<string, number>();
  // 修订建议模式：同一轮、同一文档共享首次读取的基线与提案集
  const reviewMode = isDocumentTagEnabled() && isDocumentTagReviewEnabled();
  type ProposalSet = {
    docId: string;
    title: string;
    baseVersion: number;
    baseDoc: DocumentTagProposalBaseline;
    ops: DocOp[];
    consumedBlocks: Set<number>;
    setId: string;
  };
  const proposalSets = new Map<string, ProposalSet>();
  // 直写模式：同一轮对同一文档的所有标签先在内存按顺序试算，整轮结束只写一次、版本只 +1
  type DirectBatchEntry = {
    index: number;
    attrs: DocTagAttrs;
    action: DocTagAttrs['op'];
    blockId?: number;
    changes: { action: string; block?: { blockId: number } }[];
  };
  type DirectBatch = {
    docId: string;
    title: string;
    baseVersion: number;
    baseDoc: DocumentTagProposalBaseline;
    working: { blocks: DocumentTagProposalBaseline['blocks']; blockSeq: number };
    ops: DocOp[];
    draftId: string;
    tags: DirectBatchEntry[];
  };
  const directBatches = new Map<string, DirectBatch>();
  let tagQueue: Promise<void> = Promise.resolve();
  let pendingTagCount = 0;
  let lastWrittenDocId: string | undefined;
  let deferredText = '';
  const tagDraftId = (index: number) => `${workflowProps.responseChatItemId}:doc:${index}`;
  const emitTagText = (text: string) => {
    if (!text || !isResponseAnswerText) return;
    workflowStreamResponse?.({
      event: SseResponseEventEnum.answer,
      data: textAdaptGptResponse({ text })
    });
    if (workflowStreamResponse && workflowProps.streamTracker) workflowProps.streamTracker.count++;
  };
  const emitTagDraft = (
    index: number,
    action: string,
    text: string,
    extra: Record<string, unknown> = {},
    draftId = tagDraftId(index),
    opIndex = 0
  ) => {
    const seq = (draftSeq.get(draftId) ?? 0) + 1;
    draftSeq.set(draftId, seq);
    tagDraftIds.set(index, draftId);
    workflowStreamResponse?.({
      event: SseResponseEventEnum.documentDraft,
      data: {
        draftId,
        seq,
        phase: 'delta',
        action,
        text,
        opIndex,
        ...extra
      }
    });
  };
  const emitDraftFailed = (draftId: string) => {
    const seq = draftSeq.get(draftId);
    if (!seq) return;
    workflowStreamResponse?.({
      event: SseResponseEventEnum.documentDraft,
      data: { draftId, seq: seq + 1, phase: 'failed' }
    });
    draftSeq.set(draftId, seq + 1);
  };
  const emitTagFailed = (index: number) => {
    const draftId = tagDraftIds.get(index);
    if (draftId) emitDraftFailed(draftId);
  };
  const flushTagBuffer = (index: number, action: string) => {
    const prepared = tagPrepared.get(index);
    const chunks = tagBuffer.get(index) ?? [];
    tagBuffer.set(index, []);
    if (!prepared || 'error' in prepared) return;
    chunks.forEach((text) =>
      emitTagDraft(
        index,
        action,
        text,
        {
          docId: prepared.docId,
          baseVersion: prepared.baseVersion,
          ...(prepared.blockId !== undefined && { blockId: prepared.blockId }),
          ...(prepared.insertBlockId !== undefined && {
            insertBlockId: prepared.insertBlockId
          })
        },
        prepared.draftId,
        prepared.opIndex ?? 0
      )
    );
  };
  // 打开标签：解析目标文档/版本/块，校验失败则不预览，闭合时按失败处理。
  const openTag = async (index: number, attrs: DocTagAttrs) => {
    const ctx = workflowProps.documentContext!;
    const annotations = ctx.annotations ?? [];
    if (attrs.op === 'create') {
      const gateError = annotationGateError({
        annotations,
        contextDocId: ctx.docId,
        attrs
      });
      if (gateError) {
        tagPrepared.set(index, { error: gateError });
        return;
      }
      tagPrepared.set(index, { docId: '', baseVersion: 0 });
      return;
    }
    if (attrs.op === 'rewrite_selection') {
      const gateError = annotationGateError({
        annotations,
        contextDocId: ctx.docId,
        attrs
      });
      if (gateError) {
        tagPrepared.set(index, { error: gateError });
        return;
      }
    }
    if (annotations.length && attrs.doc !== undefined && attrs.doc !== ctx.docId) {
      tagPrepared.set(index, { error: '按批注修改时只能修改当前报告' });
      return;
    }
    const docId = annotations.length ? ctx.docId : attrs.doc ?? lastWrittenDocId ?? ctx.docId;
    if (!docId) {
      tagPrepared.set(index, { error: '未指定目标报告，请先用 doc_outline 查看文档' });
      return;
    }
    try {
      const scope = {
        teamId: workflowProps.runningAppInfo.teamId,
        appId: workflowProps.runningAppInfo.id,
        chatId: workflowProps.chatId,
        uid: workflowProps.uid
      };
      const existing = reviewMode ? proposalSets.get(docId) : undefined;
      const batch = reviewMode ? undefined : directBatches.get(docId);
      let doc: DocumentTagProposalBaseline;
      if (existing) {
        doc = existing.baseDoc;
      } else if (batch) {
        doc = {
          ...batch.baseDoc,
          version: batch.baseVersion,
          blocks: batch.working.blocks,
          blockSeq: batch.working.blockSeq
        };
      } else if (reviewMode) {
        const { getFullDocument } = await import('../../../../chat/document/controller');
        doc = await getFullDocument(scope, docId);
      } else {
        const { getFullDocument } = await import('../../../../chat/document/controller');
        const full = await getFullDocument(scope, docId);
        doc = {
          ...full,
          blockSeq:
            full.blockSeq ?? full.blocks.reduce((max, block) => Math.max(max, block.blockId), 0)
        };
      }
      // 同一轮多个标签共享轮初版本；填写 version 时必须等于本轮基线版本
      if (
        attrs.version !== undefined &&
        attrs.version !== (existing?.baseVersion ?? batch?.baseVersion ?? doc.version)
      ) {
        tagPrepared.set(index, { error: '版本冲突，请重新读取大纲后再改' });
        return;
      }
      const snapshot = {
        docId,
        title: doc.title ?? '',
        version: batch ? batch.baseVersion : doc.version,
        blocks: doc.blocks
      };
      const gateError = annotationGateError({
        annotations,
        contextDocId: ctx.docId,
        attrs,
        snapshot
      });
      if (gateError) {
        tagPrepared.set(index, { error: gateError });
        return;
      }
      const baseVersion = existing?.baseVersion ?? batch?.baseVersion ?? doc.version;
      if (reviewMode) {
        if (!existing) {
          proposalSets.set(docId, {
            docId,
            title: doc.title ?? '',
            baseVersion,
            baseDoc: doc as DocumentTagProposalBaseline,
            ops: [],
            consumedBlocks: new Set(),
            setId: `${workflowProps.responseChatItemId}:${docId}:${baseVersion}`
          });
        }
      }
      let blockId = attrs.block;
      if (attrs.op === 'insert')
        blockId =
          attrs.after === 'end' ? doc.blocks[doc.blocks.length - 1]?.blockId ?? 0 : attrs.after;
      if (attrs.op === 'rewrite_selection') blockId = ctx.selection?.startBlockId;
      if (
        blockId !== undefined &&
        !(attrs.op === 'insert' && blockId === 0) &&
        !doc.blocks.some((b) => b.blockId === blockId)
      ) {
        tagPrepared.set(index, { error: '目标段落不存在，请重新读取大纲' });
        return;
      }
      if (!reviewMode) {
        let currentBatch = batch;
        if (!currentBatch) {
          currentBatch = {
            docId,
            title: doc.title ?? '',
            baseVersion,
            baseDoc: doc as DocumentTagProposalBaseline,
            working: { blocks: doc.blocks, blockSeq: doc.blockSeq ?? 0 },
            ops: [],
            draftId: `${workflowProps.responseChatItemId}:doc:${docId}`,
            tags: []
          };
          directBatches.set(docId, currentBatch);
        }
        tagPrepared.set(index, {
          docId,
          baseVersion,
          ...(blockId !== undefined && { blockId }),
          ...(attrs.op === 'insert' && {
            insertBlockId: currentBatch.working.blockSeq + 1
          }),
          draftId: currentBatch.draftId,
          opIndex: index
        });
        return;
      }
      tagPrepared.set(index, {
        docId,
        baseVersion,
        ...(blockId !== undefined && { blockId })
      });
    } catch (error) {
      tagPrepared.set(index, { error: describeDocumentError(error) });
    }
  };
  // 闭合标签：修订建议模式直接产出建议；直写模式先按序试算并累计，流结束时统一提交。
  const closeTag = (index: number) => {
    pendingTagCount++;
    tagQueue = tagQueue.then(async () => {
      try {
        const tag = tagStream!.tags[index];
        const prepared = tagPrepared.get(index);
        const preError = prepared && 'error' in prepared ? prepared.error : undefined;
        const stopped = checkIsStopping();
        const result: TagResult = preError
          ? { error: `[文档写入失败：${preError}]` }
          : stopped
            ? { error: '[文档写入失败：生成已停止，正文未保存]' }
            : await (async () => {
                const attrs = tag.attrs;
                if (reviewMode && attrs.op !== 'create') {
                  const preparedTag =
                    prepared && !('error' in prepared)
                      ? (prepared as { docId: string; baseVersion: number })
                      : undefined;
                  const set = preparedTag ? proposalSets.get(preparedTag.docId) : undefined;
                  if (!preparedTag || !set)
                    return { error: '[文档写入失败：缺少修订建议基线，请重新读取大纲]' };
                  const res = await prepareDocumentTagProposal({
                    workflowProps,
                    attrs,
                    markdown: tag.body,
                    requestId: JSON.stringify([workflowProps.responseChatItemId, `doc:${index}`]),
                    defaultDocId: lastWrittenDocId,
                    docId: preparedTag.docId,
                    baseline: set.baseDoc
                  });
                  if (!res.ok) return { error: `[文档写入失败：${res.error}]` };
                  const { proposal } = res;
                  if (proposal.baseVersion !== set.baseVersion)
                    return { error: '[文档写入失败：版本冲突，请重新读取大纲后再改]' };
                  const consumed = proposalConsumedBlockIds(proposal.ops);
                  if (consumed.some((id) => set.consumedBlocks.has(id)))
                    return {
                      error: '[文档写入失败：同一段落本轮已有修订建议，请勿重复修改]'
                    };
                  try {
                    const { dryRunDocumentEdit } = await import(
                      '../../../../chat/document/controller'
                    );
                    await dryRunDocumentEdit(
                      {
                        teamId: workflowProps.runningAppInfo.teamId,
                        appId: workflowProps.runningAppInfo.id,
                        chatId: workflowProps.chatId!,
                        uid: workflowProps.uid!
                      },
                      {
                        docId: set.docId,
                        expectedVersion: set.baseVersion,
                        ops: [...set.ops, ...proposal.ops],
                        baselineDoc: set.baseDoc
                      }
                    );
                  } catch (error) {
                    return { error: `[文档写入失败：${describeDocumentError(error)}]` };
                  }
                  set.ops.push(...proposal.ops);
                  consumed.forEach((id) => set.consumedBlocks.add(id));
                  const draftId = tagDraftId(index);
                  const payload: DocumentProposalPayload = {
                    proposalSetId: set.setId,
                    proposalId: draftId,
                    draftId,
                    docId: set.docId,
                    title: set.title,
                    baseVersion: set.baseVersion,
                    order: index,
                    action: attrs.op,
                    ops: proposal.ops,
                    before: proposal.before.map(({ blockId, type, markdown: text }) => ({
                      blockId,
                      type,
                      markdown: text
                    })),
                    after: proposal.after,
                    selection: proposal.selection
                  };
                  workflowStreamResponse?.({
                    event: SseResponseEventEnum.documentProposal,
                    data: payload
                  });
                  return { receipt: res.receipt, comment: res.comment };
                }
                // 直写：非 create 标签进入按轮聚合，不在此处落库
                if (
                  attrs.op !== 'create' &&
                  prepared &&
                  !('error' in prepared) &&
                  prepared.draftId
                ) {
                  const batch = directBatches.get(prepared.docId);
                  if (!batch) return { error: '[文档写入失败：文档写入批次缺失，请重新读取大纲]' };
                  if (attrs.version !== undefined && attrs.version !== batch.baseVersion)
                    return { error: '[文档写入失败：版本冲突，请重新读取大纲后再改]' };
                  const plan = await planDocumentTag({
                    workflowProps,
                    attrs,
                    markdown: tag.body,
                    docId: prepared.docId,
                    snapshot: {
                      docId: batch.docId,
                      title: batch.title,
                      version: batch.baseVersion,
                      blocks: batch.working.blocks
                    }
                  });
                  if (!plan.ok) return { error: `[文档写入失败：${plan.error}]` };
                  const { dryRunDocumentEdit } = await import(
                    '../../../../chat/document/controller'
                  );
                  const scope = {
                    teamId: workflowProps.runningAppInfo.teamId,
                    appId: workflowProps.runningAppInfo.id,
                    chatId: workflowProps.chatId!,
                    uid: workflowProps.uid!
                  };
                  const baseline = {
                    ...batch.baseDoc,
                    version: batch.baseVersion,
                    blocks: batch.working.blocks,
                    blockSeq: batch.working.blockSeq
                  };
                  const dry = await dryRunDocumentEdit(scope, {
                    docId: batch.docId,
                    expectedVersion: batch.baseVersion,
                    ops: plan.ops,
                    baselineDoc: baseline
                  });
                  batch.working = { blocks: dry.blocks, blockSeq: dry.blockSeq };
                  batch.ops.push(...plan.ops);
                  batch.tags.push({
                    index,
                    attrs,
                    action: attrs.op,
                    blockId: plan.blockId,
                    changes: dry.changes as DirectBatchEntry['changes']
                  });
                  tagResults[index] = { receipt: '', comment: '' };
                  return { pending: true };
                }
                const res = await executeDocumentTag({
                  workflowProps,
                  attrs: tag.attrs,
                  markdown: tag.body,
                  requestId: JSON.stringify([workflowProps.responseChatItemId, `doc:${index}`]),
                  defaultDocId: lastWrittenDocId
                });
                if (!res.ok) return { error: `[文档写入失败：${res.error}]` };
                lastWrittenDocId = res.update.docId;
                workflowStreamResponse?.({
                  event: SseResponseEventEnum.documentUpdate,
                  data: { draftId: tagDraftId(index), ...res.update }
                });
                return { receipt: res.receipt, comment: res.comment };
              })();
        if (!result.pending) {
          tagResults[index] = result;
          if (result.error) {
            emitTagFailed(index);
            emitTagText(`\n\n${result.error}`);
          } else if (result.receipt) {
            emitTagText(`\n\n${result.receipt}`);
          }
        }
      } finally {
        pendingTagCount--;
        if (!pendingTagCount && deferredText) {
          const text = deferredText;
          deferredText = '';
          emitTagText(text);
        }
      }
    });
  };
  const pushTagStream = (text: string) => {
    if (!tagStream) return text;
    const events = tagStream.push(text);
    let visible = '';
    for (const event of events) {
      if (event.type === 'text' || event.type === 'invalid') {
        const chunk = event.text;
        // 有标签在写入时暂缓其后的正文，保证回执先出现；避免用户看到乱序。
        if (pendingTagCount) deferredText += chunk;
        else visible += chunk;
      } else if (event.type === 'open') {
        // 与写入共用串行队列：保证同轮多标签按顺序试算/看到前序结果。
        tagQueue = tagQueue
          .then(() => openTag(event.index, event.attrs))
          .then(() => flushTagBuffer(event.index, event.attrs.op));
      } else if (event.type === 'body') {
        const attrs = tagStream.tags[event.index]?.attrs;
        if (attrs?.op === 'create') {
          // 批注模式禁止新建报告，且预检失败时不发预览
          const prepared = tagPrepared.get(event.index);
          if (prepared && 'error' in prepared) continue;
          emitTagDraft(
            event.index,
            'create',
            event.text,
            draftSeq.get(tagDraftId(event.index)) ? {} : { title: attrs.title }
          );
          continue;
        }
        tagBuffer.set(event.index, [...(tagBuffer.get(event.index) ?? []), event.text]);
        if (tagPrepared.has(event.index)) flushTagBuffer(event.index, attrs?.op ?? '');
      } else if (event.type === 'close') {
        closeTag(event.index);
      }
    }
    return visible;
  };
  const documentTagReplacements = (): DocumentTagReplacement[] =>
    tagResults.map((r) =>
      r?.error ? { error: r.error } : { receipt: r?.receipt ?? '', comment: r?.comment }
    );
  // 汇总直写批次：每个文档整轮只提交一次，版本 +1，发送唯一的正式 documentUpdate。
  const commitDirectBatches = async () => {
    if (!directBatches.size) return;
    const { editDocument } = await import('../../../../chat/document/controller');
    const scope = {
      teamId: workflowProps.runningAppInfo.teamId,
      appId: workflowProps.runningAppInfo.id,
      chatId: workflowProps.chatId!,
      uid: workflowProps.uid!
    };
    for (const batch of directBatches.values()) {
      if (!batch.ops.length) continue;
      try {
        const update = await editDocument(scope, {
          docId: batch.docId,
          expectedVersion: batch.baseVersion,
          ops: batch.ops,
          requestId: JSON.stringify([workflowProps.responseChatItemId, `doc:${batch.docId}`])
        });
        workflowStreamResponse?.({
          event: SseResponseEventEnum.documentUpdate,
          data: { draftId: batch.draftId, ...update }
        });
        const version = update.version;
        const groupKey = (entry: DirectBatchEntry) => {
          if (entry.action === 'insert')
            return entry.attrs.after === 'end' ? 'append-end' : `insert:${entry.attrs.after}`;
          if (entry.action === 'replace') return 'replace';
          if (entry.action === 'delete') return 'delete';
          return 'rewrite';
        };
        // 同类操作合并为一条回执，避免连续追加/替换产生大段重复“已追加到文末（vN）”
        const groups: { key: string; entries: DirectBatchEntry[] }[] = [];
        for (const entry of batch.tags) {
          const key = groupKey(entry);
          const last = groups[groups.length - 1];
          if (last && last.key === key) last.entries.push(entry);
          else groups.push({ key, entries: [entry] });
        }
        for (const group of groups) {
          const entries = group.entries;
          const ids = entries
            .map((entry) => entry.blockId)
            .filter((id): id is number => id !== undefined);
          const count = entries.length;
          let receipt: string;
          if (group.key === 'append-end') {
            receipt =
              count > 1 ? `已追加到文末 ${count} 段（v${version}）` : `已追加到文末（v${version}）`;
          } else if (group.key.startsWith('insert:')) {
            const after = entries[0].attrs.after;
            receipt =
              count > 1
                ? `已在第 ${after} 段后插入 ${count} 段（v${version}）`
                : `已在第 ${after} 段后插入（v${version}）`;
          } else if (group.key === 'replace') {
            receipt =
              ids.length > 1
                ? `已替换第 ${ids.join('、')} 段（v${version}）`
                : `已替换第 ${ids[0]} 段（v${version}）`;
          } else if (group.key === 'delete') {
            receipt =
              ids.length > 1
                ? `已删除第 ${ids.join('、')} 段（v${version}）`
                : `已删除第 ${ids[0]} 段（v${version}）`;
          } else {
            receipt =
              count > 1
                ? `已改写选中段落 ${count} 处（v${version}）`
                : `已改写选中段落（v${version}）`;
          }
          emitTagText(`\n\n${receipt}`);
          entries.forEach((entry, i) => {
            const newBlockId =
              entry.action === 'insert'
                ? entry.changes.find((c) => c.action === 'insert')?.block?.blockId
                : undefined;
            const commentBlock =
              entry.action === 'rewrite_selection'
                ? ''
                : entry.action === 'insert'
                  ? newBlockId ?? ''
                  : entry.blockId ?? '';
            tagResults[entry.index] = {
              receipt: i === 0 ? receipt : '',
              comment: `<!-- doc:${entry.action} doc=${batch.docId} block=${commentBlock} version=${version} -->`
            };
          });
        }
        lastWrittenDocId = batch.docId;
      } catch (error) {
        const message = `[文档写入失败：${describeDocumentError(error)}]`;
        emitDraftFailed(batch.draftId);
        for (const entry of batch.tags) {
          tagResults[entry.index] = { error: message };
          emitTagText(`\n\n${message}`);
        }
      }
    }
  };
  const finishDocumentStream = async () => {
    if (!tagStream) return;
    const events = tagStream.end();
    let tail = '';
    for (const event of events) {
      if (event.type === 'text' || event.type === 'invalid') tail += event.text;
      else if (event.type === 'unclosed') {
        const emitted = tagDraftIds.has(event.index);
        tagResults[event.index] = { error: UNCLOSED_DOCUMENT_NOTICE };
        if (emitted) emitTagFailed(event.index);
        tail += `\n\n${UNCLOSED_DOCUMENT_NOTICE}`;
      }
    }
    await tagQueue;
    await commitDirectBatches();
    emitTagText(tail + deferredText);
    deferredText = '';
  };
  const usedAlias = new Set(documentTools.map((tool) => tool.function.name));
  for (const nodeId of nodeIdSet) {
    if (isDocumentCall(nodeId)) throw new Error(`工具节点 ID 与文档工具名称冲突：${nodeId}`);
  }
  const tools: ChatCompletionTool[] = toolNodes.map((item) => {
    toolNodesMap.set(item.nodeId, item);

    // 别名冲突时回落 nodeId，保证历史 nodeId 名仍可解析
    const alias = item.toolAlias;
    const fnName = alias && !nodeIdSet.has(alias) && !usedAlias.has(alias) ? alias : item.nodeId;
    if (fnName !== item.nodeId) {
      usedAlias.add(alias!);
      toolNodesMap.set(alias!, item);
    }
    toolFnNameMap.set(item.nodeId, fnName);

    if (item.jsonSchema) {
      return {
        type: 'function',
        function: {
          name: fnName,
          description: `${item.name}: ${item.toolDescription || item.intro}`,
          parameters: item.jsonSchema
        }
      };
    }

    const properties: Record<string, JsonSchemaPropertiesItemType> = {};
    item.toolParams.forEach((item) => {
      const jsonSchema = item.valueType
        ? valueTypeJsonSchemaMap[item.valueType] || toolValueTypeList[0].jsonSchema
        : toolValueTypeList[0].jsonSchema;

      properties[item.key] = {
        ...jsonSchema,
        description: item.toolDescription || '',
        enum: item.enum?.split('\n').filter(Boolean) || undefined
      };
    });

    return {
      type: 'function',
      function: {
        name: fnName,
        description: `${item.name}: ${item.toolDescription || item.intro}`,
        parameters: {
          type: 'object',
          properties,
          required: item.toolParams.filter((item) => item.required).map((item) => item.key)
        }
      }
    };
  });

  // 注入 sandbox_shell 工具和提示词
  let finalMessages = stripHistoryDocComments(messages);
  if (useAgentSandbox && global.feConfigs?.show_agent_sandbox) {
    // 注入 sandbox_shell 工具
    tools.push(...SANDBOX_TOOLS);

    // 追加提示词
    const systemMessage = messages.find((m) => m.role === 'system');
    if (systemMessage) {
      finalMessages = messages.map((m) =>
        m.role === 'system' ? { ...m, content: `${m.content}\n\n${SANDBOX_SYSTEM_PROMPT}` } : m
      );
    } else {
      finalMessages = [{ role: 'system', content: SANDBOX_SYSTEM_PROMPT }, ...messages];
    }
  }

  // 注入 plan 控制工具与维护协议（卡片实时可见，状态必须随步骤推进）
  if (useAgentPlan) {
    tools.push(...createPlanAgentTools());
    const planSystemMessage = finalMessages.find((m) => m.role === 'system');
    if (planSystemMessage) {
      finalMessages = finalMessages.map((m) =>
        m.role === 'system' ? { ...m, content: `${m.content}\n\n${PLAN_SYSTEM_PROMPT}` } : m
      );
    } else {
      finalMessages = [{ role: 'system', content: PLAN_SYSTEM_PROMPT }, ...finalMessages];
    }
  }
  // 注入内置人工确认工具（默认开，存量节点无该 key 时视为开）
  if (useUserConfirm !== false) {
    tools.push(CONFIRM_TOOL);
  }
  // 注入技能目录读取工具（目录在工具 metadata 内，不注入系统提示词）
  if (skillNodes?.length) {
    tools.push(buildReadSkillTool(skillNodes));
  }
  tools.push(...documentTools);
  const planValueId = getNanoid();
  let activePlan = props.activePlan;
  let pendingInteractive = false;
  const isPlanToolName = (name?: string) =>
    !!useAgentPlan && (name === setPlanToolName || name === updatePlanToolName);

  const getToolInfo = (name: string) => {
    if (documentNode && isDocumentCall(name)) {
      return { name: documentNode.name, avatar: documentNode.avatar ?? '' };
    }
    const systemTool = systemSubInfo[name];
    if (systemTool) {
      return {
        name: parseI18nString(systemTool.name, workflowProps.lang),
        avatar: systemTool.avatar
      };
    }

    const toolNode = toolNodesMap.get(name);
    return {
      name: toolNode?.name || '',
      avatar: toolNode?.avatar || '',
      rawData: toolNode
    };
  };

  // 工具响应原始值
  const toolRunResponses: ChildResponseItemType[] = [];

  /* 子代理进度：仅子代理自身循环发射。收集器只在最外层建——内层 assistantResponses
     经 chats2GPTMessages 往返只保留 id/type/function，挂在内层的 childProcess 会丢。 */
  const isSubAgentLoop =
    !!toolProgressParentId && props.node?.flowNodeType === FlowNodeTypeEnum.subAgent;
  // 本层卡片不可见时不挂进度，否则占位项会凭空造卡
  const canShowCard = isResponseAnswerText || !!toolProgressParentId;
  let progressEntries: ToolModuleResponseItemType[] = [];
  const ownSink =
    toolProgressParentId || !canShowCard
      ? undefined
      : {
          consume: (progress: ToolProgressType) => {
            const next = applyToolProgress([{ tools: progressEntries }], progress);
            progressEntries = next.flatMap((item) => item.tools ?? (item.tool ? [item.tool] : []));
          }
        };
  const activeSink = ownSink ?? toolProgressSink;
  const emitProgressTo = (
    parentId: string | undefined,
    progress: Omit<ToolProgressType, 'parentId'>
  ) => {
    if (!parentId) return;
    const payload: ToolProgressType = { ...progress, parentId };
    activeSink?.consume(payload);
    workflowStreamResponse?.({
      event: SseResponseEventEnum.toolProgress,
      data: { toolProgress: payload }
    });
  };
  const emitProgress = (progress: Omit<ToolProgressType, 'parentId'>) =>
    emitProgressTo(toolProgressParentId, progress);
  const getProgressParentId = (
    flowNodeType: string | undefined,
    callId: string,
    nodeId?: string
  ) => {
    if (!canShowCard) return undefined;
    if (flowNodeType === FlowNodeTypeEnum.subAgent) return callId;
    return isAppCardTool(nodeId, flowNodeType) ? callId : undefined;
  };
  // 卡片内时间线的准入依据（消费端只认 childProcess 字段存在）
  const shouldMarkChildProcess = (raw?: ToolNodeItemType) =>
    raw?.flowNodeType === FlowNodeTypeEnum.subAgent ||
    isAppCardTool(raw?.nodeId, raw?.flowNodeType);
  // 内层不覆写 sink，沿用 props 里最外层传下来的那个
  const childProgressProps = (parentId?: string) =>
    parentId
      ? { toolProgressParentId: parentId, ...(ownSink ? { toolProgressSink: ownSink } : {}) }
      : {};
  const registerProgressEntry = (
    callId: string,
    info: { name: string; avatar?: string },
    functionName: string,
    params: string
  ) => {
    if (!ownSink || progressEntries.some((item) => item.id === callId)) return;
    progressEntries.push({
      id: callId,
      toolName: info.name,
      toolAvatar: info.avatar ?? '',
      functionName,
      params,
      childProcess: []
    });
  };
  // resume 轮 assistantMessages 产不出同 id 工具项，合成时需要本轮结果
  const setProgressEntryResponse = (callId: string, response: string) => {
    progressEntries = progressEntries.map((item) =>
      item.id === callId ? { ...item, response } : item
    );
  };

  /**
   * 应用工具「过程收进卡片」：把子应用工作流的 SSE 事件翻译成挂到该工具项的进度事件。
   * 正文/思考/工具调用全部改道，不再写主会话顶层；plan 系事件抑制，其余原样透传。
   */
  const createChildCardWriter = (parentId: string) => {
    let sawCardEvent = false;
    let seenContent = false;

    const emit = (progress: Omit<ToolProgressType, 'parentId'>) => {
      sawCardEvent = true;
      emitProgressTo(parentId, progress);
    };

    const writer: WorkflowResponseType = (e) => {
      const { event, data } = e;

      if (typeof data === 'string') {
        if (event === SseResponseEventEnum.answer || event === SseResponseEventEnum.fastAnswer) {
          return;
        }
        workflowStreamResponse?.(e);
        return;
      }

      switch (event) {
        case SseResponseEventEnum.answer:
        case SseResponseEventEnum.fastAnswer: {
          const delta = (data as any)?.choices?.[0]?.delta;
          const reasoning =
            typeof delta?.reasoning_content === 'string' ? delta.reasoning_content : '';
          const content = typeof delta?.content === 'string' ? delta.content : '';
          // 心跳与空增量丢弃：applyToolProgress 会为空调量新建空 text 项，破坏阶段判断
          if (!reasoning && !content) return;
          if (reasoning) emit({ kind: 'reasoning', reasoning });
          if (content) {
            // 子应用开头向主 answer 塞的 '\n' 属于主答复分隔符，不进卡片
            if (!seenContent && !content.trim()) return;
            seenContent = true;
            emit({ kind: 'text', text: content });
          }
          return;
        }
        case SseResponseEventEnum.toolCall: {
          const tool = (data as any)?.tool;
          if (!tool?.id) return;
          emit({ kind: 'toolCall', id: tool.id, tool });
          return;
        }
        case SseResponseEventEnum.toolParams: {
          const tool = (data as any)?.tool;
          if (!tool?.id || !tool.params) return;
          emit({ kind: 'toolParams', id: tool.id, tool: { id: tool.id, params: tool.params } });
          return;
        }
        case SseResponseEventEnum.toolResponse: {
          const tool = (data as any)?.tool;
          if (!tool?.id) return;
          emit({
            kind: 'toolResponse',
            id: tool.id,
            tool: { id: tool.id, response: tool.response }
          });
          return;
        }
        case SseResponseEventEnum.toolProgress: {
          // 内层 emitProgress / emitProgressError 已消费过 sink，这里只转发 SSE，避免步骤翻倍
          sawCardEvent = true;
          workflowStreamResponse?.(e);
          return;
        }
        case SseResponseEventEnum.plan:
        case SseResponseEventEnum.planStatus:
        case SseResponseEventEnum.stepTitle:
          // 子应用计划不外发，避免污染主消息计划卡
          return;
        default:
          workflowStreamResponse?.(e);
      }
    };

    return { writer, sawCardEvent: () => sawCardEvent };
  };

  const {
    inputTokens,
    outputTokens,
    llmTotalPoints,
    completeMessages,
    assistantMessages,
    interactiveResponse,
    finish_reason,
    error,
    requestIds,
    terminalResponse
  } = await runAgentCall({
    maxRunAgentTimes: 50,
    compactToolCall: documentTools.length
      ? (call) =>
          isDocumentCall(call.function.name)
            ? { ...call, function: { ...call.function, arguments: '{}' } }
            : call
      : undefined,
    body: {
      messages: finalMessages,
      tools,
      model: toolModel.model,
      max_tokens: maxToken,
      stream,
      temperature,
      top_p: aiChatTopP,
      stop: aiChatStopSign,
      response_format: {
        type: aiChatResponseFormat,
        json_schema: aiChatJsonSchema
      },
      requestOrigin,
      retainDatasetCite,
      useVision: aiChatVision,
      extraBody: aiChatExtraBody
    },
    childrenInteractiveParams,
    controlToolNames: useAgentPlan ? [setPlanToolName, updatePlanToolName] : undefined,
    userKey: externalProvider.openaiAccount,
    isAborted: checkIsStopping,
    usagePush,
    onReasoning({ text }) {
      if (!aiChatReasoning) return;
      if (isSubAgentLoop) {
        emitProgress({ kind: 'reasoning', reasoning: text });
        return;
      }
      workflowStreamResponse?.({
        event: SseResponseEventEnum.answer,
        data: textAdaptGptResponse({
          reasoning_content: text
        })
      });
    },
    onStreaming({ text }) {
      if (tagStream) text = pushTagStream(text);
      // 子代理正文归卡片，不计 streamTracker（保住父层 directOutput 补推去重）
      if (isSubAgentLoop) {
        if (text) emitProgress({ kind: 'text', text });
        return;
      }
      if (!isResponseAnswerText || !text) return;
      workflowStreamResponse?.({
        event: SseResponseEventEnum.answer,
        data: textAdaptGptResponse({
          text
        })
      });
      if (workflowStreamResponse && workflowProps.streamTracker)
        workflowProps.streamTracker.count++;
    },
    onToolCall({ call }) {
      if (isDocumentCall(call.function.name))
        drafts?.start(call.id, call.function.name, call.function.arguments);
      if (isPlanToolName(call.function.name)) {
        // 子代理计划不外发，避免污染主消息计划卡
        if (isSubAgentLoop) return;
        workflowStreamResponse?.({
          id: planValueId,
          event: SseResponseEventEnum.planStatus,
          data: {
            planStatus: {
              status: call.function.name === setPlanToolName ? 'generating' : 'updating'
            }
          }
        });
        return;
      }
      if (isSubAgentLoop) {
        const info = getToolInfo(call.function.name);
        emitProgress({
          kind: 'toolCall',
          id: call.id,
          tool: {
            id: call.id,
            toolName: info?.name ?? '',
            toolAvatar: info?.avatar ?? '',
            functionName: call.function.name,
            params: isDocumentCall(call.function.name) ? '{}' : call.function.arguments ?? '',
            ...(shouldMarkChildProcess(info?.rawData) ? { childProcess: [] } : {})
          }
        });
        return;
      }
      if (!isResponseAnswerText) return;
      const toolNode = getToolInfo(call.function.name);
      if (toolNode) {
        workflowStreamResponse?.({
          id: call.id,
          event: SseResponseEventEnum.toolCall,
          data: {
            tool: {
              id: call.id,
              toolName: toolNode.name,
              toolAvatar: toolNode.avatar,
              functionName: call.function.name,
              params: isDocumentCall(call.function.name) ? '{}' : call.function.arguments ?? '',
              // 卡片内时间线的准入依据
              ...(shouldMarkChildProcess(toolNode.rawData) ? { childProcess: [] } : {})
            }
          }
        });
      }
    },
    onToolParam({ tool, params }) {
      drafts?.append(tool.id, params);
      if (isPlanToolName(tool.function.name) || isDocumentCall(tool.function.name)) return;
      if (isSubAgentLoop) {
        emitProgress({ kind: 'toolParams', id: tool.id, tool: { id: tool.id, params } });
        return;
      }
      if (!isResponseAnswerText) return;
      workflowStreamResponse?.({
        id: tool.id,
        event: SseResponseEventEnum.toolParams,
        data: {
          tool: {
            id: tool.id,
            toolName: '',
            toolAvatar: '',
            params
          }
        }
      });
    },
    handleToolResponse: async ({ call, messages }) => {
      const tool = getToolInfo(call.function?.name);

      const {
        response,
        flowResponse,
        assistantMessages = [],
        usages = [],
        interactive,
        stop,
        terminalResponse
      } = await (async () => {
        if (isDocumentCall(call.function.name)) {
          const { name } = call.function;
          // 写操作不补全截断的 JSON，但容忍字符串内裸控制字符（弱模型常见）。
          let args;
          try {
            args = parseDocumentArguments(call.function.arguments);
          } catch {
            args = undefined;
          }
          const draft = await drafts?.finish(call.id, name);
          // 日志卡片显示参数摘要（标题/动作/块ID/长度），不写入整篇正文。
          if (args && typeof args === 'object' && !Array.isArray(args))
            workflowProps.workflowStreamResponse?.({
              id: call.id,
              event: SseResponseEventEnum.toolParams,
              data: {
                tool: {
                  id: call.id,
                  toolName: '',
                  toolAvatar: '',
                  params: summarizeDocumentArgs(name, args)
                }
              }
            });
          const response =
            args && typeof args === 'object' && !Array.isArray(args)
              ? await runDocumentTool({
                  workflowProps,
                  name,
                  args,
                  callId: call.id,
                  draftId: draft?.id,
                  onSaved: draft?.saved
                })
              : '文档工具参数必须是完整的 JSON 对象。';
          draft?.fail();
          // 写入返回保存回执；读取和大纲含正文，仅在本轮模型上下文中保留原值。
          const summary =
            name === 'doc_read' || name === 'doc_outline'
              ? `${name} 已调用，最新内容请重新读取。`
              : response;
          documentSummaries.set(call.id, summary);
          return { response };
        }
        // 拦截 plan 控制工具调用
        if (isPlanToolName(call.function?.name)) {
          const args = parseJsonArgs(call.function.arguments);
          const result =
            call.function.name === setPlanToolName
              ? applySetPlan({ input: args })
              : applyPlanUpdate({ plan: activePlan, update: args });

          if (result.success) {
            activePlan = result.plan;
          }
          toolRunResponses.push(
            getPlanToolWorkflowResponse({
              callId: call.id,
              operation: call.function.name as 'set_plan' | 'update_plan',
              message: result.message
            })
          );
          if (result.success && !isSubAgentLoop) {
            workflowStreamResponse?.({
              id: planValueId,
              event: SseResponseEventEnum.plan,
              data: { plan: result.plan }
            });
          }
          return { response: result.message };
        }
        // 拦截 sandbox 工具调用
        if (
          call.function?.name === SANDBOX_TOOL_NAME ||
          call.function?.name === SANDBOX_GET_FILE_URL_TOOL_NAME
        ) {
          const { input, response, durationSeconds } = await callSandboxTool({
            toolName: call.function.name,
            rawArgs: call.function.arguments ?? '',
            appId: String(workflowProps.runningAppInfo.id),
            userId: String(workflowProps.uid),
            chatId: workflowProps.chatId
          });

          const flowResponse = getSandboxToolWorkflowResponse({
            name: tool.name,
            logo: SANDBOX_ICON,
            toolId: call.function.name,
            input,
            response,
            durationSeconds
          });

          return { response, flowResponse };
        }
        // 拦截内置技能目录读取工具：按名取正文，纯读不跑画布
        if (call.function?.name === READ_SKILL_NAME && skillNodes?.length) {
          const catalog = skillNodes.map((s) => s.name).join('、');
          const parsed = ReadSkillToolSchema.safeParse(
            parseJsonArgs(call.function.arguments) ?? {}
          );
          if (!parsed.success) {
            return {
              response: `read_skill 参数无效：需提供 skill。可用技能：${catalog}`
            };
          }
          const { skill, focus } = parsed.data;
          const matched =
            skillNodes.find((s) => s.nodeId === skill) ??
            skillNodes.find((s) => s.name.trim() === skill.trim());
          if (!matched) {
            return { response: `未找到技能「${skill}」。可用技能：${catalog}` };
          }
          const rtNode = runtimeNodes.find((n) => n.nodeId === matched.nodeId);
          const raw =
            rtNode?.inputs.find((i) => i.key === NodeInputKeyEnum.textareaInput)?.value ?? '';
          const text = replaceEditorVariable({
            text: raw,
            nodesMap: workflowProps.runtimeNodesMap ?? {},
            variables: workflowProps.variableState.toRuntimeRecord()
          });
          const result = dispatchSkill({
            node: rtNode ?? matched,
            variableState: workflowProps.variableState,
            params: { [NodeInputKeyEnum.textareaInput]: text }
          });
          let response = String(result[DispatchNodeResponseKeyEnum.toolResponses] ?? '');
          if (focus?.trim()) {
            response += `\n\n【调用方关注】\n${focus.trim()}`;
          }
          return {
            response,
            usages: [],
            flowResponse: getReadSkillToolWorkflowResponse({
              name: matched.name,
              toolId: READ_SKILL_NAME,
              input: { skill, focus },
              response
            })
          };
        }
        // 拦截内置人工确认工具：合成 userInput 交互挂起循环
        if (call.function?.name === CONFIRM_TOOL_NAME) {
          if (pendingInteractive) {
            return {
              response: '本轮已有待处理交互，请等待用户完成后再发起确认。'
            };
          }
          const parsed = ConfirmToolSchema.safeParse(parseJsonArgs(call.function.arguments));
          if (!parsed.success) {
            return {
              response: `确认工具参数无效：${parsed.error.message}。请提供 questions（1-5 问，每问含 question 与可选 options）。`
            };
          }
          const questions = normalizeConfirm(parsed.data.questions);
          if (!questions.length) {
            return { response: '确认工具参数无效：questions 不能为空。' };
          }
          const interactive: WorkflowInteractiveResponseType = {
            type: 'userInput',
            params: {
              description: questions.map((q) => q.question).join('\n'),
              confirmCard: true,
              inputForm: questions.map((q, i) => ({
                key: `q${i}`,
                label: q.question,
                ...(q.detail ? { description: q.detail } : {}),
                type: q.options.length
                  ? q.multiple
                    ? FlowNodeInputTypeEnum.checkbox
                    : FlowNodeInputTypeEnum.radio
                  : FlowNodeInputTypeEnum.input,
                list: q.options.map((o) => ({
                  label: o.label,
                  value: o.label,
                  ...(o.description ? { description: o.description } : {})
                })),
                value: q.multiple ? [] : '',
                valueType: q.multiple
                  ? WorkflowIOValueTypeEnum.arrayString
                  : WorkflowIOValueTypeEnum.string,
                required: true,
                allowCustom: true
              }))
            },
            entryNodeIds: [CONFIRM_TOOL_NAME],
            memoryEdges: [],
            nodeOutputs: [],
            usageId: workflowProps.usageId
          };
          return {
            response: `等待用户确认：${questions.map((q) => q.question).join('；')}`,
            interactive,
            flowResponse: getConfirmToolWorkflowResponse({
              name: tool.name,
              toolId: CONFIRM_TOOL_NAME,
              input: { questions },
              response: '等待用户确认'
            }),
            usages: []
          };
        } else {
          const toolNode = tool?.rawData;

          if (!toolNode) {
            return {
              response: 'Call tool not found'
            };
          }

          // Init tool params and run
          const startParams = parseJsonArgs(call.function.arguments);
          initToolNodes(runtimeNodes, [toolNode.nodeId], startParams);
          initToolCallEdges(runtimeEdges, [toolNode.nodeId]);

          const progressParentId = getProgressParentId(
            toolNode.flowNodeType,
            call.id,
            toolNode.nodeId
          );
          // 应用工具开启「过程收进卡片」：正文与过程都进卡片，直出钩子整体失效
          const collapseToCard =
            !!progressParentId && isAppCardTool(toolNode.nodeId, toolNode.flowNodeType);
          // 直出命中判定在运行前；子运行保持流式，靠 streamTracker 增量去重父级补推
          const directOutput = collapseToCard
            ? false
            : readDirectOutput(
                runtimeNodes.find((n) => n.nodeId === toolNode.nodeId),
                startParams
              );
          const streamCountBefore = workflowProps.streamTracker?.count ?? 0;
          if (progressParentId) {
            registerProgressEntry(
              call.id,
              toolNode,
              call.function.name,
              call.function.arguments ?? ''
            );
          }
          const cardWriter =
            collapseToCard && progressParentId
              ? createChildCardWriter(progressParentId)
              : undefined;
          const toolRunResponse = await (async () => {
            try {
              return await runWorkflow({
                ...workflowProps,
                runtimeNodes,
                parentToolNodes: childToolPool ?? toolNodes,
                parentToolModel: toolModel.model,
                isToolCall: true,
                ...childProgressProps(progressParentId),
                ...(cardWriter ? { workflowStreamResponse: cardWriter.writer } : {})
              });
            } catch (error) {
              // 子应用抛错时本层 emitProgressError 用的是 props 级 parentId，卡片内拿不到错误态
              if (cardWriter) {
                emitProgressTo(progressParentId, {
                  kind: 'error',
                  text: error instanceof Error ? error.message : String(error)
                });
              }
              throw error;
            }
          })();
          const childStreamed = (workflowProps.streamTracker?.count ?? 0) > streamCountBefore;

          // 兜底：子应用本轮没有产生任何卡片事件（如关闭流式）时，重放其 assistantResponses
          if (cardWriter && !cardWriter.sawCardEvent()) {
            replayAssistantResponsesToProgress(toolRunResponse.assistantResponses, (progress) =>
              emitProgressTo(progressParentId, progress)
            );
          }

          // Format tool response
          const stringToolResponse = formatToolResponse(toolRunResponse.toolResponses);

          // 直接输出钩子：调用时读取覆写后的参数，成品答复终止循环并原样提升
          const isTerminal = directOutput && !toolRunResponse.workflowInteractiveResponse;

          // 直出段：子未流式时本层立即补推（顺序正确；不受 isResponseAnswerText 门控）
          if (isTerminal && !childStreamed) {
            workflowStreamResponse?.({
              event: SseResponseEventEnum.fastAnswer,
              data: textAdaptGptResponse({ text: stringToolResponse, isFinal: true })
            });
            if (workflowStreamResponse && workflowProps.streamTracker)
              workflowProps.streamTracker.count++;
          }
          // 收进卡片时子应用正文不再进主消息与历史，只把工具响应回给模型
          const childAssistantMessages = collapseToCard
            ? []
            : chats2GPTMessages({
                messages: [
                  {
                    obj: ChatRoleEnum.AI,
                    value: toolRunResponse.assistantResponses
                  }
                ],
                reserveId: false
              });
          // forbidStream 子应用历史无段落：注入一条 assistant 正文保证历史=live
          if (
            isTerminal &&
            !childAssistantMessages.some((m) => m.role === 'assistant' && m.content)
          ) {
            childAssistantMessages.push({ role: 'assistant', content: stringToolResponse });
          }

          return {
            response: stringToolResponse,
            flowResponse: toolRunResponse,
            assistantMessages: childAssistantMessages,
            usages: toolRunResponse.flowUsages,
            interactive: toolRunResponse.workflowInteractiveResponse,
            stop: toolRunResponse.flowResponses?.some((item) => item.toolStop),
            terminalResponse: isTerminal ? stringToolResponse : undefined
          };
        }
      })();

      if (interactive) {
        pendingInteractive = true;
      }
      const visibleResponse = documentSummaries.get(call.id) ?? response;
      if (isSubAgentLoop && !isPlanToolName(call.function?.name)) {
        emitProgress({
          kind: 'toolResponse',
          id: call.id,
          tool: { id: call.id, response: sliceStrStartEnd(visibleResponse, 50000, 50000) }
        });
      } else if (isResponseAnswerText && !isPlanToolName(call.function?.name)) {
        workflowStreamResponse?.({
          id: call.id,
          event: SseResponseEventEnum.toolResponse,
          data: {
            tool: {
              id: call.id,
              toolName: '',
              toolAvatar: '',
              params: '',
              response: sliceStrStartEnd(visibleResponse, 50000, 50000)
            }
          }
        });
      }

      if (flowResponse) {
        toolRunResponses.push(flowResponse);
      }

      return {
        response,
        assistantMessages,
        usages,
        interactive,
        stop,
        terminalResponse
      };
    },
    handleInteractiveTool: async ({ childrenResponse, toolParams }) => {
      // 内置人工确认工具 resume：无画布节点，直接解析用户答案回流
      const confirmCall = toolParams.memoryRequestMessages
        .filter((m) => m.role === 'assistant' && m.tool_calls)
        .flatMap((m) => (m.role === 'assistant' ? m.tool_calls : undefined) ?? [])
        .find((tc) => tc.id === toolParams.toolCallId);
      if (confirmCall?.function.name === CONFIRM_TOOL_NAME) {
        const { text } = chatValue2RuntimePrompt(workflowProps.query);
        const answers = (() => {
          try {
            return JSON.parse(text);
          } catch {
            return {};
          }
        })();
        const response = getConfirmToolResponseText(answers);
        const showConfirmResponse =
          response !== CONFIRM_SKIP_RESPONSE && response !== CONFIRM_EMPTY_RESPONSE;
        if (isSubAgentLoop && showConfirmResponse) {
          emitProgress({
            kind: 'toolResponse',
            id: toolParams.toolCallId,
            tool: { id: toolParams.toolCallId, response }
          });
        } else if (isResponseAnswerText && showConfirmResponse) {
          workflowStreamResponse?.({
            id: toolParams.toolCallId,
            event: SseResponseEventEnum.toolResponse,
            data: {
              tool: {
                id: toolParams.toolCallId,
                toolName: '',
                toolAvatar: '',
                params: '',
                response
              }
            }
          });
        }
        return { response, assistantMessages: [], usages: [] };
      }
      // 还原上一轮 LLM 注入的参数（systemPrompt/任务/白名单/输出钩子），避免 resume 丢参
      // 入口节点可能配置了模型别名，历史 tool_calls 里存的是别名而非 nodeId
      const startParams = restoreToolStartParams(
        toolParams.memoryRequestMessages,
        toolParams.toolCallId,
        [
          ...childrenResponse.entryNodeIds,
          ...childrenResponse.entryNodeIds
            .map((id: string) => toolFnNameMap.get(id))
            .filter((name: string | undefined): name is string => !!name)
        ]
      );
      initToolNodes(runtimeNodes, childrenResponse.entryNodeIds, startParams);
      initToolCallEdges(runtimeEdges, childrenResponse.entryNodeIds);

      const resumeEntryNode = runtimeNodes.find((n) =>
        childrenResponse.entryNodeIds.includes(n.nodeId)
      );
      const progressParentId = getProgressParentId(
        resumeEntryNode?.flowNodeType,
        toolParams.toolCallId,
        resumeEntryNode?.nodeId
      );
      const collapseToCard =
        !!progressParentId && isAppCardTool(resumeEntryNode?.nodeId, resumeEntryNode?.flowNodeType);
      // 直出命中：resume 子运行同样保持流式，靠 tracker 增量去重
      const directOutput = collapseToCard
        ? false
        : childrenResponse.entryNodeIds.some((id: string) =>
            readDirectOutput(
              runtimeNodes.find((n) => n.nodeId === id),
              startParams
            )
          );
      const streamCountBefore = workflowProps.streamTracker?.count ?? 0;
      if (progressParentId) {
        const functionName = confirmCall?.function.name ?? resumeEntryNode?.nodeId ?? '';
        registerProgressEntry(
          toolParams.toolCallId,
          getToolInfo(functionName),
          functionName,
          confirmCall?.function.arguments ?? ''
        );
      }
      const cardWriter =
        collapseToCard && progressParentId ? createChildCardWriter(progressParentId) : undefined;
      const toolRunResponse = await (async () => {
        try {
          return await runWorkflow({
            ...workflowProps,
            lastInteractive: childrenResponse,
            runtimeNodes,
            runtimeEdges,
            parentToolNodes: childToolPool ?? toolNodes,
            parentToolModel: toolModel.model,
            isToolCall: true,
            ...childProgressProps(progressParentId),
            ...(cardWriter ? { workflowStreamResponse: cardWriter.writer } : {})
          });
        } catch (error) {
          if (cardWriter) {
            emitProgressTo(progressParentId, {
              kind: 'error',
              text: error instanceof Error ? error.message : String(error)
            });
          }
          throw error;
        }
      })();
      if (cardWriter && !cardWriter.sawCardEvent()) {
        replayAssistantResponsesToProgress(toolRunResponse.assistantResponses, (progress) =>
          emitProgressTo(progressParentId, progress)
        );
      }
      const childStreamed = (workflowProps.streamTracker?.count ?? 0) > streamCountBefore;
      // console.dir(runtimeEdges, { depth: null });
      const stringToolResponse = formatToolResponse(toolRunResponse.toolResponses);
      const isTerminal = directOutput && !toolRunResponse.workflowInteractiveResponse;

      // 直出段：子未流式时本层立即补推（顺序正确；不受 isResponseAnswerText 门控）
      if (isTerminal && !childStreamed) {
        workflowStreamResponse?.({
          event: SseResponseEventEnum.fastAnswer,
          data: textAdaptGptResponse({ text: stringToolResponse, isFinal: true })
        });
        if (workflowStreamResponse && workflowProps.streamTracker)
          workflowProps.streamTracker.count++;
      }

      if (isSubAgentLoop) {
        emitProgress({
          kind: 'toolResponse',
          id: toolParams.toolCallId,
          tool: {
            id: toolParams.toolCallId,
            response: sliceStrStartEnd(stringToolResponse, 50000, 50000)
          }
        });
      } else if (isResponseAnswerText) {
        workflowStreamResponse?.({
          id: toolParams.toolCallId,
          event: SseResponseEventEnum.toolResponse,
          data: {
            tool: {
              id: toolParams.toolCallId,
              toolName: '',
              toolAvatar: '',
              params: '',
              response: sliceStrStartEnd(stringToolResponse, 50000, 50000)
            }
          }
        });
      }
      if (progressParentId) {
        setProgressEntryResponse(toolParams.toolCallId, stringToolResponse);
      }

      toolRunResponses.push(toolRunResponse);
      const assistantMessages = collapseToCard
        ? []
        : chats2GPTMessages({
            messages: [
              {
                obj: ChatRoleEnum.AI,
                value: toolRunResponse.assistantResponses
              }
            ],
            reserveId: false
          });

      // forbidStream 子应用历史无段落：注入一条 assistant 正文保证历史=live
      if (isTerminal && !assistantMessages.some((m) => m.role === 'assistant' && m.content)) {
        assistantMessages.push({ role: 'assistant', content: stringToolResponse });
      }

      return {
        response: stringToolResponse,
        assistantMessages,
        usages: toolRunResponse.flowUsages,
        interactive: toolRunResponse.workflowInteractiveResponse,
        stop: toolRunResponse.flowResponses?.some((item) => item.toolStop),
        terminalResponse: isTerminal ? stringToolResponse : undefined
      };
    }
  }).finally(() => drafts?.close());
  // 标签流收尾：处理未闭合标签、等待写入队列，并把回执/失败说明落入本轮文本。
  await finishDocumentStream();

  // 模型可能模仿历史里的定位注释直接输出 <!-- doc:... --> 而未写 <doc> 标签；
  // 这种情况解析器不会执行任何写入，需明确提示未修改，并清理可见正文里的注释。
  const lastAssistantMessage = [...assistantMessages]
    .reverse()
    .find((m) => m.role === 'assistant' && typeof m.content === 'string');
  if (
    lastAssistantMessage &&
    typeof lastAssistantMessage.content === 'string' &&
    /<!--\s*doc:(?:create|replace|insert|delete|rewrite_selection)\b/.test(
      lastAssistantMessage.content
    ) &&
    (!tagStream || tagStream.tags.length === 0)
  ) {
    const notice = '\n\n[文档写入未执行：回复中没有有效的 <doc> 标签，报告未修改]';
    lastAssistantMessage.content += notice;
    emitTagText(notice);
  }
  const visibleAssistantMessages = assistantMessages.map((message) =>
    message.role === 'assistant' &&
    typeof message.content === 'string' &&
    /<!--\s*doc:/.test(message.content)
      ? { ...message, content: stripDocComments(message.content) }
      : message
  );

  // 等模型循环结束再压缩读取结果；交互续跑快照也是持久化通道。
  const tagReplacements = documentTagReplacements();
  if (interactiveResponse && (documentSummaries.size || tagReplacements.length)) {
    const { toolParams } = interactiveResponse.params;
    toolParams.memoryRequestMessages = compactDocumentMessages(
      toolParams.memoryRequestMessages,
      documentSummaries,
      tagReplacements
    );
  }
  const assistantResponses = GPTMessages2Chats({
    // 用户可见/落库的助手正文不带定位注释；注释仅保留给后续模型上下文
    messages: compactDocumentMessages(
      visibleAssistantMessages,
      documentSummaries,
      tagReplacements,
      { includeComments: false }
    ),
    reserveTool: true,
    reserveReason: aiChatReasoning,
    getToolInfo
  })
    .map((item) => item.value as AIChatItemValueItemType[])
    .flat();

  // 干净结束（含直出成品答复）才收尾残留 in_progress；中断/挂起/出错/toolStop 保持原状
  const cleanFinish =
    !error &&
    !interactiveResponse &&
    !checkIsStopping() &&
    (finish_reason === 'stop' || terminalResponse !== undefined);
  const finalizedPlan = cleanFinish ? finalizePlanOnFinish(activePlan) : activePlan;
  if (finalizedPlan && finalizedPlan !== activePlan && !isSubAgentLoop) {
    workflowStreamResponse?.({
      id: planValueId,
      event: SseResponseEventEnum.plan,
      data: { plan: finalizedPlan }
    });
  }

  const finalAssistantResponses = useAgentPlan
    ? compactToolCallPlanResponses({ assistantResponses, finalPlan: finalizedPlan })
    : assistantResponses;

  const withChildProcess = attachChildProcess(finalAssistantResponses, progressEntries);

  // 事后封缄：循环结束后标记最终答复尾段（GPTMessages2Chats 之外，避免影响历史重建）
  const sealedAssistantResponses = sealFinalAnswerText(withChildProcess, {
    clean: !error && !interactiveResponse && finish_reason === 'stop'
  });

  return {
    requestIds,
    error,
    toolDispatchFlowResponses: toolRunResponses,
    toolCallInputTokens: inputTokens,
    toolCallOutputTokens: outputTokens,
    toolCallTotalPoints: llmTotalPoints,
    completeMessages: compactDocumentMessages(completeMessages, documentSummaries, tagReplacements),
    assistantResponses: sealedAssistantResponses,
    finish_reason,
    toolWorkflowInteractiveResponse: interactiveResponse,
    terminalResponse
  };
};
