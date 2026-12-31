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
  ChatHistoryItemResType,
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
  summarizeDocumentToolResponse,
  buildDocumentSnapshotPrompt,
  limitDocumentOutline,
  normalizeTagMarkdown,
  type DocumentTagProposalBaseline,
  type DocumentWriteResult,
  type DocumentFailedOpResult
} from '../../tools/documentEdit';
import {
  compactDocumentText,
  createDocumentTagParser,
  createReceiptClaimFilter,
  describeDocumentError,
  hasReceiptClaim,
  isDocumentTagEnabled,
  isDocumentTagReviewEnabled,
  isDocumentTagInlineEnabled,
  isDocumentHistoryTrimEnabled,
  inlineDocumentText,
  stripReceiptClaims,
  stripReceiptClaimsOutsideTags,
  trimDocumentHistoryMessages,
  UNCLOSED_DOCUMENT_NOTICE,
  type DocTagAttrs
} from './documentStream';
import { runAgentCall } from '../../../../ai/llm/agentCall';
import { buildLLMRequestResponseNode } from '../../../../ai/llm/agentCall/responseNode';
import { stripDSMLToolCalls } from '../../../../ai/llm/dsmlCall';
import { i18nT } from '../../../../../../web/i18n/utils';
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
import { getLogger, LogCategories } from '../../../../../common/logger';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH);

type ResponseType = {
  requestIds: string[];
  error?: string;
  toolDispatchFlowResponses: ChildResponseItemType[];
  // 调用链子节点（按时间顺序：上下文压缩、每次 LLM 请求、工具调用），供完整响应展开
  toolDetailResponses?: ChatHistoryItemResType[];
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
  options: {
    includeComments?: boolean;
    keepTags?: boolean;
    omitTextFor?: WeakSet<object>;
    filterClaimsFor?: WeakSet<object>;
    stripTagNoiseFor?: WeakMap<object, boolean>;
  } = {}
): ChatCompletionMessageParam[] => {
  if (
    !summaries.size &&
    !tagReplacements.length &&
    !options.omitTextFor &&
    !options.filterClaimsFor &&
    !options.stripTagNoiseFor
  )
    return messages;
  return messages
    .map((message) => {
      if (message.role === 'tool' && summaries.has(message.tool_call_id)) {
        return { ...message, content: summaries.get(message.tool_call_id)! };
      }
      if (
        message.role === 'assistant' &&
        typeof message.content === 'string' &&
        options.stripTagNoiseFor?.has(message)
      ) {
        const cleaned = stripContinuationTagNoise(
          message.content,
          !!options.stripTagNoiseFor.get(message)
        );
        message = cleaned === message.content ? message : { ...message, content: cleaned };
      }
      if (
        message.role === 'assistant' &&
        typeof message.content === 'string' &&
        options.filterClaimsFor?.has(message)
      ) {
        const filtered = stripReceiptClaimsOutsideTags(message.content);
        message = filtered === message.content ? message : { ...message, content: filtered };
      }
      // 标记流写入：落库前把 <doc> 标签替换为回执与定位注释，正文不进历史。
      if (
        message.role === 'assistant' &&
        typeof message.content === 'string' &&
        message.content.includes('<doc')
      ) {
        const omitText = !!options.omitTextFor?.has(message);
        return {
          ...message,
          content: compactDocumentText(message.content, tagReplacements, {
            ...options,
            omitText
          })
        };
      }
      // 写入轮主轮正文不进历史（避免保留模型成功声明），仅保留标签替换后的服务端回执
      if (
        message.role === 'assistant' &&
        typeof message.content === 'string' &&
        options.omitTextFor?.has(message)
      ) {
        return message.content ? { ...message, content: '' } : message;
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
    })
    .filter(
      (message, index) =>
        !(
          options.stripTagNoiseFor?.has(messages[index]) &&
          message.role === 'assistant' &&
          typeof message.content === 'string' &&
          !message.content.trim() &&
          !('tool_calls' in message && message.tool_calls?.length)
        )
    );
};

type TagFailureInfo = {
  index: number;
  docId?: string;
  action?: string;
  blockId?: number;
  code: DocumentFailedOpResult['code'];
  message: string;
};

const classifyDocumentFailure = (message: string): DocumentFailedOpResult['code'] => {
  if (/版本冲突|version conflict/i.test(message)) return 'version_conflict';
  if (/段落不存在|块不存在|block not found|目标段落|文档不存在/i.test(message)) return 'not_found';
  if (/无权访问|权限|身份无效/.test(message)) return 'forbidden';
  if (/超过.*限制|MongoDB|存储|写入超时|timeout|ECONN|ENOTFOUND/i.test(message)) return 'storage';
  if (/已被修改|未执行/.test(message)) return 'conflict';
  if (/已停止/.test(message)) return 'stopped';
  if (/未完成|截断|中断/.test(message)) return 'unclosed';
  if (/参数|无效|缺少|为空|选区|批注|不存在|不支持/.test(message)) return 'invalid';
  return 'unknown';
};

const classifyDocumentError = (error: unknown): DocumentFailedOpResult['code'] => {
  const code = (error as { code?: string } | null)?.code;
  switch (code) {
    case 'DOC_VERSION_CONFLICT':
      return 'version_conflict';
    case 'DOC_NOT_FOUND':
      return 'not_found';
    case 'DOC_INVALID_ARGS':
      return 'invalid';
    case 'DOC_FORBIDDEN':
      return 'forbidden';
    case 'DOC_TOO_LARGE':
    case 'DOC_STORAGE_ERROR':
      return 'storage';
  }
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return classifyDocumentFailure(message);
};

const isVersionConflictError = (error: unknown) =>
  classifyDocumentError(error) === 'version_conflict';

const describeTagTarget = (attrs: DocTagAttrs) => {
  if (attrs.op === 'create') return `新建报告《${attrs.title ?? ''}》`;
  if (attrs.op === 'rewrite_selection') return '选中段落';
  if (attrs.op === 'insert') {
    if (attrs.after === 'end') return '文末追加';
    return attrs.after === 0 ? '开头插入' : `第 ${attrs.after} 段后插入`;
  }
  return attrs.op === 'delete'
    ? `删除第 ${attrs.block} 段`
    : attrs.op === 'page'
      ? `第 ${attrs.block} 段的横向页设置`
      : `替换第 ${attrs.block} 段`;
};

// 写入结果续轮只允许组织最终答复，不允许再产生写入标签；剥离残留 <doc> 标签避免误映射回执
const stripFinalizeDocTags = (text: string) =>
  text.replace(/<doc\b[\s\S]*?<\/doc\s*>/gi, '').replace(/<doc\b[^>]*>[\s\S]*$/i, '');

// Q-1/Q-5：按“待续标签”状态逐段清洗续写轮 assistant 文本：
// - 起始若在标签体内（startedInsideTag=true），先剥到首个 </doc>；随后逐段处理同消息内后续 <doc> 标签
// - 任何未闭合 <doc …> 至消息末尾均按标签体剥除，仅保留真正标签外说明
const findContinuationTagHeadEnd = (text: string, from: number) => {
  let quote: string | null = null;
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '“') quote = '”';
    else if (ch === '‘') quote = '’';
    else if (ch === '>') return i;
  }
  return -1;
};
const scanContinuationTagNoise = (text: string, startedInsideTag: boolean) => {
  let out = '';
  let pos = 0;
  let inTag = startedInsideTag;
  while (pos < text.length) {
    if (inTag) {
      const closeMatch = /<\/doc\s*>/i.exec(text.slice(pos));
      if (!closeMatch) {
        pos = text.length;
        break;
      }
      pos += closeMatch.index + closeMatch[0].length;
      inTag = false;
      continue;
    }
    const rest = text.slice(pos);
    const openMatch = /<doc(?=[\s>])/i.exec(rest);
    if (!openMatch) {
      out += rest;
      break;
    }
    out += rest.slice(0, openMatch.index);
    const openStart = pos + openMatch.index;
    const headEnd = findContinuationTagHeadEnd(text, openStart + 4);
    if (headEnd === -1) {
      pos = text.length;
      break;
    }
    const head = text.slice(openStart + 4, headEnd);
    const selfClosing = /\/\s*$/.test(head.trimEnd());
    pos = headEnd + 1;
    inTag = !selfClosing;
  }
  return {
    text: out.replace(/<\/?doc\b[^>]*>/gi, '').trim(),
    inTag
  };
};
const stripContinuationTagNoise = (text: string, startedInsideTag: boolean) =>
  scanContinuationTagNoise(text, startedInsideTag).text;

/** 续写去重指纹：操作 + 目标（doc/block/after/title）+ 规范化正文 */
const buildTagFingerprint = (attrs: DocTagAttrs, body: string) => {
  const target =
    attrs.op === 'replace' || attrs.op === 'delete'
      ? `block:${attrs.block}`
      : attrs.op === 'page'
        ? `block:${attrs.block}:${attrs.landscape === true}`
        : attrs.op === 'insert'
          ? `after:${attrs.after}`
          : attrs.op === 'create'
            ? `title:${attrs.title ?? ''}`
            : 'selection';
  return `${attrs.op}|${attrs.doc ?? ''}|${target}|${normalizeTagMarkdown(body).trim()}`;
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
  // 正文内联标签：标签原文随回答流输出并保留在落库正文里，回执与失败提示统一放到标签之后
  const inlineTags = !!tagStream && isDocumentTagInlineEnabled();
  const inlineServerTexts: string[] = [];
  let inlineCollecting = inlineTags;
  type TagResult = {
    receipt?: string;
    comment?: string;
    error?: string;
    pending?: boolean;
  };
  const tagResults: TagResult[] = [];
  const tagFailures: TagFailureInfo[] = [];
  const successfulTagIndices = new Set<number>();
  type TagSkipInfo = {
    index: number;
    docId?: string;
    action?: string;
    blockId?: number;
    message: string;
  };
  const tagSkips: TagSkipInfo[] = [];
  const seenTagFingerprints = new Map<string, number>();
  const continuationAssistantMessages = new WeakMap<object, boolean>();
  let continuationRoundActive = false;
  const writeResults: DocumentWriteResult[] = [];
  const finalReplyMessages = new WeakSet<object>();
  const tagTextFilter = tagStream ? createReceiptClaimFilter() : undefined;
  const recordTagFailure = (failure: TagFailureInfo) => {
    if (reviewMode) return;
    tagFailures.push(failure);
  };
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
    markdown: string;
    ops: DocOp[];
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
  let tagOpened = false;
  const tagDraftId = (index: number) => `${workflowProps.responseChatItemId}:doc:${index}`;
  const emitTagText = (text: string) => {
    if (!text || !isResponseAnswerText) return;
    // 内联标签模式：写入期间的回执与失败提示先收集，流结束时统一追加到标签之后
    if (inlineCollecting) {
      inlineServerTexts.push(text.replace(/^\n+/, ''));
      return;
    }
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
  const failedDraftIds = new Set<string>();
  const emitDraftFailed = (draftId: string) => {
    // L-A：同一记录/批次共享 draftId 时只发一次 failed
    if (failedDraftIds.has(draftId)) return;
    const seq = draftSeq.get(draftId);
    if (!seq) return;
    failedDraftIds.add(draftId);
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
      // 版本权威在服务端：忽略模型填写的 version，同一轮多个标签共享本轮基线版本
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
    const closingTag = tagStream!.tags[index];
    const closingFingerprint = buildTagFingerprint(closingTag.attrs, closingTag.body);
    const duplicate = continuationRoundActive && seenTagFingerprints.has(closingFingerprint);
    if (!duplicate) seenTagFingerprints.set(closingFingerprint, index);
    pendingTagCount++;
    tagQueue = tagQueue
      .then(async () => {
        try {
          const tag = tagStream!.tags[index];
          const attrs = tag.attrs;
          const prepared = tagPrepared.get(index);
          const preError = prepared && 'error' in prepared ? prepared.error : undefined;
          const stopped = checkIsStopping();
          const fallbackDocId = attrs.doc ?? workflowProps.documentContext?.docId;
          const targetBlockId =
            attrs.op === 'replace' || attrs.op === 'delete' || attrs.op === 'page'
              ? Number(attrs.block)
              : attrs.op === 'insert' && attrs.after !== 'end'
                ? Number(attrs.after)
                : undefined;
          if (duplicate) {
            tagResults[index] = {
              receipt: '重复标签已跳过（未重复执行）',
              comment: ''
            };
            tagSkips.push({
              index,
              docId: fallbackDocId,
              action: attrs.op,
              blockId: targetBlockId,
              message: '与已执行标签重复，已跳过'
            });
            emitTagText(`\n\n${tagResults[index].receipt}`);
            return;
          }
          const failWith = (
            message: string,
            docId?: string,
            code?: DocumentFailedOpResult['code']
          ) => {
            recordTagFailure({
              index,
              docId: docId ?? fallbackDocId,
              action: attrs.op,
              blockId: targetBlockId,
              code: code ?? classifyDocumentFailure(message),
              message
            });
            return { error: `[文档写入失败：${message}]` };
          };
          const result: TagResult = preError
            ? failWith(preError)
            : stopped
              ? failWith('生成已停止，正文未保存', undefined, 'stopped')
              : await (async () => {
                  if (reviewMode && attrs.op !== 'create') {
                    const preparedTag =
                      prepared && !('error' in prepared)
                        ? (prepared as { docId: string; baseVersion: number })
                        : undefined;
                    const set = preparedTag ? proposalSets.get(preparedTag.docId) : undefined;
                    if (!preparedTag || !set)
                      return failWith('缺少修订建议基线，请重新读取大纲', preparedTag?.docId);
                    const res = await prepareDocumentTagProposal({
                      workflowProps,
                      attrs,
                      markdown: tag.body,
                      requestId: JSON.stringify([workflowProps.responseChatItemId, `doc:${index}`]),
                      defaultDocId: lastWrittenDocId,
                      docId: preparedTag.docId,
                      baseline: set.baseDoc
                    });
                    if (!res.ok) return failWith(res.error, preparedTag.docId);
                    const { proposal } = res;
                    const consumed = proposalConsumedBlockIds(proposal.ops);
                    if (consumed.some((id) => set.consumedBlocks.has(id)))
                      return failWith('同一段落本轮已有修订建议，请勿重复修改', preparedTag.docId);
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
                      return failWith(
                        describeDocumentError(error),
                        preparedTag.docId,
                        classifyDocumentError(error)
                      );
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
                    successfulTagIndices.add(index);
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
                    if (!batch)
                      return failWith(
                        '文档写入批次缺失，请重新读取大纲',
                        prepared.docId,
                        'conflict'
                      );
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
                    if (!plan.ok) return failWith(plan.error, prepared.docId);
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
                    try {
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
                        markdown: normalizeTagMarkdown(tag.body),
                        ops: plan.ops,
                        changes: dry.changes as DirectBatchEntry['changes']
                      });
                      successfulTagIndices.add(index);
                    } catch (error) {
                      return failWith(
                        describeDocumentError(error),
                        prepared.docId,
                        classifyDocumentError(error)
                      );
                    }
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
                  if (!res.ok) return failWith(res.error);
                  successfulTagIndices.add(index);
                  lastWrittenDocId = res.update.docId;
                  workflowStreamResponse?.({
                    event: SseResponseEventEnum.documentUpdate,
                    data: { draftId: tagDraftId(index), ...res.update }
                  });
                  const newBlockId = res.update.changes.find((c) => c.action === 'insert')?.block
                    ?.blockId;
                  writeResults.push({
                    status: 'applied',
                    docId: res.update.docId,
                    versionBefore: res.update.baseVersion,
                    versionAfter: res.update.version,
                    appliedOps: [
                      {
                        action: attrs.op,
                        ...(attrs.block !== undefined && { blockId: Number(attrs.block) }),
                        ...(newBlockId !== undefined && { newBlockId }),
                        tagIndex: index
                      }
                    ],
                    failedOps: []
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
        } catch (error) {
          const message = describeDocumentError(error);
          const tag = tagStream!.tags[index];
          recordTagFailure({
            index,
            docId: tag?.attrs?.doc ?? workflowProps.documentContext?.docId,
            action: tag?.attrs?.op,
            code: classifyDocumentError(error),
            message
          });
          tagResults[index] = { error: `[文档写入失败：${message}]` };
          emitTagFailed(index);
          emitTagText(`\n\n[文档写入失败：${message}]`);
        } finally {
          pendingTagCount--;
        }
      })
      .catch((error) => {
        const message = describeDocumentError(error);
        const tag = tagStream!.tags[index];
        recordTagFailure({
          index,
          docId: tag?.attrs?.doc ?? workflowProps.documentContext?.docId,
          action: tag?.attrs?.op,
          code: classifyDocumentError(error),
          message
        });
        tagResults[index] = { error: `[文档写入失败：${message}]` };
        emitTagFailed(index);
        emitTagText(`\n\n[文档写入失败：${message}]`);
      });
  };
  const pushTagStream = (text: string) => {
    if (!tagStream) return text;
    const events = tagStream.push(text);
    let visible = '';
    for (const event of events) {
      if (event.type === 'text' || event.type === 'invalid') {
        const chunk = tagTextFilter ? tagTextFilter.push(event.text) : event.text;
        if (!chunk) continue;
        // L-2：首个标签之后的正文统一暂存，待 commit 回执发出后按序 flush，保证流式与落库顺序一致
        if (pendingTagCount || tagOpened) deferredText += chunk;
        else visible += chunk;
      } else if (event.type === 'open') {
        tagOpened = true;
        // 内联标签：标签头原文随回答流输出
        if (inlineTags && event.raw) visible += event.raw;
        // 与写入共用串行队列：保证同轮多标签按顺序试算/看到前序结果。
        const openIndex = event.index;
        tagQueue = tagQueue
          .then(() => openTag(openIndex, event.attrs))
          .then(() => flushTagBuffer(openIndex, event.attrs.op))
          .catch((error) => {
            const message = describeDocumentError(error);
            recordTagFailure({
              index: openIndex,
              docId: event.attrs.doc ?? workflowProps.documentContext?.docId,
              action: event.attrs.op,
              code: classifyDocumentError(error),
              message
            });
            tagResults[openIndex] = { error: `[文档写入失败：${message}]` };
            emitTagFailed(openIndex);
            emitTagText(`\n\n[文档写入失败：${message}]`);
          });
      } else if (event.type === 'body') {
        // 内联标签：标签正文随回答流输出
        if (inlineTags && event.text) visible += event.text;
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
        if (inlineTags && event.raw) visible += event.raw;
        closeTag(event.index);
      }
    }
    return visible;
  };
  const documentTagReplacements = (): DocumentTagReplacement[] =>
    tagResults.map((r) =>
      r?.error ? { error: r.error } : { receipt: r?.receipt ?? '', comment: r?.comment }
    );
  type AppliedBatchEntry = {
    entry: DirectBatchEntry;
    ops: DocOp[];
    changes: DirectBatchEntry['changes'];
  };
  type RebaseFailure = {
    entry: DirectBatchEntry;
    code: DocumentFailedOpResult['code'];
    message: string;
  };
  // 回执只能由服务端按实际 applied 条目生成
  const emitBatchReceipts = (
    batch: DirectBatch,
    applied: AppliedBatchEntry[],
    version: number
  ): DocumentWriteResult['appliedOps'] => {
    const groupKey = (entry: DirectBatchEntry) => {
      if (entry.action === 'insert')
        return entry.attrs.after === 'end' ? 'append-end' : `insert:${entry.attrs.after}`;
      if (entry.action === 'replace') return 'replace';
      if (entry.action === 'delete') return 'delete';
      // 同一内容块的横向页设置合并为一条回执；设为横向和设为纵向分开
      if (entry.action === 'page')
        return `page:${entry.attrs.landscape === true}:${entry.blockId ?? ''}`;
      return 'rewrite';
    };
    // 同类操作合并为一条回执，避免连续追加/替换产生大段重复“已追加到文末（vN）”
    const groups: { key: string; items: AppliedBatchEntry[] }[] = [];
    for (const item of applied) {
      const key = groupKey(item.entry);
      const last = groups[groups.length - 1];
      if (last && last.key === key) last.items.push(item);
      else groups.push({ key, items: [item] });
    }
    for (const group of groups) {
      const items = group.items;
      const entries = items.map((item) => item.entry);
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
      } else if (group.key.startsWith('page:')) {
        const orientation = group.key.startsWith('page:true') ? '横向' : '纵向';
        const target = ids.length ? `第 ${ids.join('、')} 段` : '选中段落';
        receipt = `已将${target}设为${orientation}页（v${version}）`;
      } else {
        receipt =
          count > 1 ? `已改写选中段落 ${count} 处（v${version}）` : `已改写选中段落（v${version}）`;
      }
      emitTagText(`\n\n${receipt}`);
      items.forEach((item, i) => {
        const { entry, changes } = item;
        const newBlockId =
          entry.action === 'insert'
            ? changes.find((c) => c.action === 'insert')?.block?.blockId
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
    return applied.flatMap((item) =>
      item.ops.map((op) => ({
        action: op.action,
        blockId: op.blockId,
        ...(op.action === 'insert' && {
          newBlockId: item.changes.find((c) => c.action === 'insert')?.block?.blockId ?? undefined
        }),
        tagIndex: item.entry.index
      }))
    );
  };

  const computeLatestOutline = async (blocks: NonNullable<DirectBatch['baseDoc']['blocks']>) => {
    const { getDocOutline } = await import('@fastgpt/global/common/string/markdownBlocks');
    const { outline, note } = limitDocumentOutline(getDocOutline(blocks));
    return { outline, note };
  };

  // 版本冲突时按原始基线做安全 rebase：目标块未被并发修改的标签继续应用，冲突标签逐条失败
  const rebaseBatchEntries = async (
    batch: DirectBatch,
    latest: DocumentTagProposalBaseline
  ): Promise<{
    ops: DocOp[];
    applied: AppliedBatchEntry[];
    failed: RebaseFailure[];
    latestOutline?: DocumentWriteResult['latestOutline'];
    latestOutlineNote?: string;
  }> => {
    const { applyDocBlockOps } = await import('@fastgpt/global/common/string/markdownBlocks');
    const baseBlocks = new Map(batch.baseDoc.blocks.map((block) => [block.blockId, block]));
    const latestBlocks = new Map(latest.blocks.map((block) => [block.blockId, block]));
    const unchangedInLatest = (id: number) => {
      const base = baseBlocks.get(id);
      const now = latestBlocks.get(id);
      return !!base && !!now && base.markdown === now.markdown && base.type === now.type;
    };
    let working = {
      blocks: latest.blocks.slice(),
      blockSeq:
        latest.blockSeq ?? latest.blocks.reduce((max, block) => Math.max(max, block.blockId), 0)
    };
    const touched = new Set<number>();
    const created = new Set<number>();
    const applied: AppliedBatchEntry[] = [];
    const failed: RebaseFailure[] = [];
    const ops: DocOp[] = [];
    for (const entry of batch.tags) {
      const attrs = entry.attrs;
      let planned: DocOp[] | undefined;
      let conflict: string | undefined;
      if (attrs.op === 'rewrite_selection' && entry.ops.length) {
        for (const op of entry.ops) {
          if (op.action === 'insert') continue;
          const id = op.blockId;
          if (!working.blocks.some((b) => b.blockId === id)) {
            conflict = `第 ${id} 段已被修改，未执行`;
            break;
          }
          if (!touched.has(id) && !created.has(id) && !unchangedInLatest(id)) {
            conflict = `第 ${id} 段已被修改，未执行`;
            break;
          }
        }
        if (!conflict) planned = entry.ops;
      } else if (attrs.op === 'insert') {
        let after: number;
        if (attrs.after === 'end')
          after = working.blocks.length ? working.blocks[working.blocks.length - 1].blockId : 0;
        else after = Number(attrs.after);
        if (!Number.isSafeInteger(after) || after < 0) {
          failed.push({ entry, code: 'invalid', message: '插入位置无效，未执行' });
          continue;
        }
        if (after !== 0) {
          const anchor = working.blocks.some((b) => b.blockId === after);
          if (!anchor) conflict = `第 ${after} 段已被修改，未执行`;
          else if (!touched.has(after) && !created.has(after) && !unchangedInLatest(after))
            conflict = `第 ${after} 段已被修改，未执行`;
        }
        if (!conflict) planned = [{ action: 'insert', blockId: after, markdown: entry.markdown }];
      } else {
        const id = Number(attrs.block);
        if (!Number.isSafeInteger(id) || id < 1) {
          failed.push({ entry, code: 'invalid', message: '缺少有效的目标段落 block，未执行' });
          continue;
        }
        if (!working.blocks.some((b) => b.blockId === id)) {
          conflict = `第 ${id} 段已被修改，未执行`;
        } else if (!touched.has(id) && !created.has(id) && !unchangedInLatest(id)) {
          conflict = `第 ${id} 段已被修改，未执行`;
        }
        if (!conflict) {
          // page 只切换横向页标记：内容块仍存在即可执行，不受并发修改影响
          if (attrs.op === 'page')
            planned = [{ action: 'landscape', blockId: id, landscape: attrs.landscape === true }];
          else
            planned =
              attrs.op === 'delete'
                ? [{ action: 'delete', blockId: id }]
                : [{ action: 'replace', blockId: id, markdown: entry.markdown }];
        }
      }
      if (conflict || !planned) {
        failed.push({
          entry,
          code: 'conflict',
          message: conflict ?? '目标段落已被修改，未执行'
        });
        continue;
      }
      try {
        const next = applyDocBlockOps(working, planned);
        for (const op of planned) {
          if (op.action !== 'insert') touched.add(op.blockId);
        }
        for (const change of next.changes) {
          if (change.action === 'insert') created.add(change.block.blockId);
          else if (change.action === 'replace') touched.add(change.block.blockId);
        }
        working = { blocks: next.blocks, blockSeq: next.blockSeq };
        ops.push(...planned);
        applied.push({
          entry,
          ops: planned,
          changes: next.changes as DirectBatchEntry['changes']
        });
      } catch (error) {
        failed.push({ entry, code: 'apply_failed', message: describeDocumentError(error) });
      }
    }
    // L-F：组合校验逐条渐进验证，仅剔除导致边界异常的单条并保留其余定位结果，不回退全量 failed
    if (applied.length) {
      const latestState = {
        blocks: latest.blocks.slice(),
        blockSeq:
          latest.blockSeq ?? latest.blocks.reduce((max, block) => Math.max(max, block.blockId), 0)
      };
      const validatedApplied: AppliedBatchEntry[] = [];
      const validatedOps: DocOp[] = [];
      for (const item of applied) {
        const candidate = [...validatedOps, ...item.ops];
        try {
          applyDocBlockOps(latestState, candidate);
          validatedApplied.push(item);
          validatedOps.push(...item.ops);
        } catch (error) {
          failed.push({
            entry: item.entry,
            code: 'apply_failed',
            message: describeDocumentError(error)
          });
        }
      }
      applied.length = 0;
      applied.push(...validatedApplied);
      ops.length = 0;
      ops.push(...validatedOps);
    }
    const latestOutlineResult = failed.length
      ? await computeLatestOutline(latest.blocks)
      : undefined;
    return {
      ops,
      applied,
      failed,
      latestOutline: latestOutlineResult?.outline,
      latestOutlineNote: latestOutlineResult?.note
    };
  };

  // 汇总直写批次：每个文档整轮只提交一次，版本 +1，发送唯一的正式 documentUpdate。
  const commitDirectBatches = async () => {
    const { editDocument, getFullDocument } = await import('../../../../chat/document/controller');
    const scope = {
      teamId: workflowProps.runningAppInfo.teamId,
      appId: workflowProps.runningAppInfo.id,
      chatId: workflowProps.chatId!,
      uid: workflowProps.uid!
    };
    const includedFailures = new Set<TagFailureInfo>();
    const failuresFor = (docId: string) =>
      tagFailures.filter((failure) => !includedFailures.has(failure) && failure.docId === docId);
    const toFailedOps = (failures: TagFailureInfo[]): DocumentFailedOpResult[] => {
      failures.forEach((failure) => includedFailures.add(failure));
      return failures.map((failure) => ({
        action: failure.action,
        blockId: failure.blockId,
        code: failure.code,
        message: failure.message,
        tagIndex: failure.index
      }));
    };
    const toLatestBaseline = (full: any): DocumentTagProposalBaseline => ({
      ...full,
      blockSeq:
        full.blockSeq ??
        full.blocks.reduce((max: number, block: any) => Math.max(max, block.blockId), 0)
    });
    const recordAppliedSuccess = (
      batch: DirectBatch,
      applied: AppliedBatchEntry[],
      update: {
        docId: string;
        title: string;
        version: number;
        baseVersion: number;
        changes: unknown[];
      },
      failedOps: DocumentFailedOpResult[],
      versionBefore: number,
      latestOutline?: DocumentWriteResult['latestOutline'],
      latestOutlineNote?: string
    ) => {
      workflowStreamResponse?.({
        event: SseResponseEventEnum.documentUpdate,
        data: { draftId: batch.draftId, ...update }
      });
      const appliedOps = emitBatchReceipts(batch, applied, update.version);
      const status: DocumentWriteResult['status'] = appliedOps.length
        ? failedOps.length
          ? 'partial'
          : 'applied'
        : 'failed';
      writeResults.push({
        status,
        docId: batch.docId,
        versionBefore,
        versionAfter: update.version,
        appliedOps,
        failedOps,
        ...(latestOutline && { latestOutline }),
        ...(latestOutlineNote && { latestOutlineNote })
      });
      lastWrittenDocId = batch.docId;
    };
    for (const batch of directBatches.values()) {
      const priorFailureInfos = failuresFor(batch.docId);
      const priorFailed = toFailedOps(priorFailureInfos);
      if (!batch.ops.length) {
        if (!priorFailed.length) continue;
        writeResults.push({
          status: 'failed',
          docId: batch.docId,
          versionBefore: batch.baseVersion,
          versionAfter: batch.baseVersion,
          appliedOps: [],
          failedOps: priorFailed
        });
        continue;
      }
      const requestId = JSON.stringify([workflowProps.responseChatItemId, `doc:${batch.docId}`]);
      const appliedAll: AppliedBatchEntry[] = batch.tags.map((entry) => ({
        entry,
        ops: entry.ops,
        changes: entry.changes
      }));
      try {
        const update = await editDocument(scope, {
          docId: batch.docId,
          expectedVersion: batch.baseVersion,
          ops: batch.ops,
          requestId
        });
        recordAppliedSuccess(batch, appliedAll, update as any, priorFailed, batch.baseVersion);
        continue;
      } catch (error) {
        // 先重读最新文档：若首次提交实际已成功但响应丢失，按幂等结果复用，避免重复应用
        let fullDoc: any | undefined;
        try {
          fullDoc = await getFullDocument(scope, batch.docId);
        } catch {
          fullDoc = undefined;
        }
        if (
          fullDoc &&
          fullDoc.version === batch.baseVersion + 1 &&
          Array.isArray(fullDoc.requestIds) &&
          fullDoc.requestIds[batch.baseVersion] === requestId
        ) {
          recordAppliedSuccess(
            batch,
            appliedAll,
            {
              docId: batch.docId,
              title: fullDoc.title,
              version: fullDoc.version,
              baseVersion: batch.baseVersion,
              changes: fullDoc.lastChanges ?? []
            },
            priorFailed,
            batch.baseVersion
          );
          continue;
        }
        if (!isVersionConflictError(error)) {
          // 非版本冲突（存储/参数/权限等）：不做 rebase，明确整批失败并保留错误码归因
          const message = describeDocumentError(error);
          const code = classifyDocumentError(error);
          const text = `[文档写入失败：${message}]`;
          emitDraftFailed(batch.draftId);
          emitTagText(`\n\n${text}`);
          for (const entry of batch.tags) tagResults[entry.index] = { error: text };
          writeResults.push({
            status: 'failed',
            docId: batch.docId,
            versionBefore: batch.baseVersion,
            versionAfter: batch.baseVersion,
            appliedOps: [],
            failedOps: [
              ...priorFailed,
              ...batch.tags.map((entry) => ({
                action: entry.action,
                blockId: entry.blockId,
                code,
                message,
                tagIndex: entry.index
              }))
            ]
          });
          continue;
        }
        // 版本冲突：按最新文档做一次安全 rebase
        const latest = fullDoc ? toLatestBaseline(fullDoc) : undefined;
        let rebased: Awaited<ReturnType<typeof rebaseBatchEntries>> | undefined;
        if (latest) {
          try {
            rebased = await rebaseBatchEntries(batch, latest);
          } catch {
            rebased = undefined;
          }
        }
        if (latest && rebased?.applied.length) {
          try {
            const update = await editDocument(scope, {
              docId: batch.docId,
              expectedVersion: latest.version,
              ops: rebased.ops,
              requestId
            });
            const rebasedFailures: TagFailureInfo[] = rebased.failed.map((item) => ({
              index: item.entry.index,
              docId: batch.docId,
              action: item.entry.action,
              blockId: item.entry.blockId,
              code: item.code,
              message: `${item.message}（最新版本 v${latest.version}，共 ${latest.blocks.length} 段）`
            }));
            const failedOps: DocumentFailedOpResult[] = [
              ...priorFailed,
              ...rebasedFailures.map((failure) => ({
                action: failure.action,
                blockId: failure.blockId,
                code: failure.code,
                message: failure.message,
                tagIndex: failure.index
              }))
            ];
            rebasedFailures.forEach((failure) => {
              const text = `[文档写入失败：${failure.message}]`;
              tagResults[failure.index] = { error: text };
              emitTagFailed(failure.index);
              emitTagText(`\n\n${text}`);
            });
            recordAppliedSuccess(
              batch,
              rebased.applied,
              update as any,
              failedOps,
              latest.version,
              rebased.latestOutline,
              rebased.latestOutlineNote
            );
            continue;
          } catch (retryError) {
            const message = describeDocumentError(retryError);
            const code = classifyDocumentError(retryError);
            const text = `[文档写入失败：${message}]`;
            emitDraftFailed(batch.draftId);
            emitTagText(`\n\n${text}`);
            for (const entry of batch.tags) tagResults[entry.index] = { error: text };
            writeResults.push({
              status: 'failed',
              docId: batch.docId,
              versionBefore: latest.version,
              versionAfter: latest.version,
              appliedOps: [],
              failedOps: [
                ...priorFailed,
                ...batch.tags.map((entry) => ({
                  action: entry.action,
                  blockId: entry.blockId,
                  code,
                  message,
                  tagIndex: entry.index
                }))
              ],
              ...(rebased.latestOutline && { latestOutline: rebased.latestOutline }),
              ...(rebased.latestOutlineNote && { latestOutlineNote: rebased.latestOutlineNote })
            });
            continue;
          }
        }
        // 无可用 rebase（全部冲突/重读失败）：逐条返回失败，不整批归零已应用内容
        const message = describeDocumentError(error);
        if (latest && rebased) {
          const failedOps: DocumentFailedOpResult[] = [
            ...priorFailed,
            ...rebased.failed.map((item) => {
              const fullMessage = `${item.message}（最新版本 v${latest.version}，共 ${latest.blocks.length} 段）`;
              tagResults[item.entry.index] = { error: `[文档写入失败：${fullMessage}]` };
              emitTagFailed(item.entry.index);
              emitTagText(`\n\n[文档写入失败：${fullMessage}]`);
              return {
                action: item.entry.action,
                blockId: item.entry.blockId,
                code: item.code,
                message: fullMessage,
                tagIndex: item.entry.index
              };
            })
          ];
          if (rebased.failed.length) emitDraftFailed(batch.draftId);
          writeResults.push({
            status: 'failed',
            docId: batch.docId,
            versionBefore: latest.version,
            versionAfter: latest.version,
            appliedOps: [],
            failedOps,
            ...(rebased.latestOutline && { latestOutline: rebased.latestOutline }),
            ...(rebased.latestOutlineNote && { latestOutlineNote: rebased.latestOutlineNote })
          });
        } else {
          const text = `[文档写入失败：${message}]`;
          const code = classifyDocumentError(error);
          emitDraftFailed(batch.draftId);
          emitTagText(`\n\n${text}`);
          for (const entry of batch.tags) tagResults[entry.index] = { error: text };
          writeResults.push({
            status: 'failed',
            docId: batch.docId,
            versionBefore: batch.baseVersion,
            versionAfter: batch.baseVersion,
            appliedOps: [],
            failedOps: [
              ...priorFailed,
              ...batch.tags.map((entry) => ({
                action: entry.action,
                blockId: entry.blockId,
                code,
                message,
                tagIndex: entry.index
              }))
            ]
          });
        }
      }
    }
    // 未进入任何批次结果的失败标签（如目标块不存在、create 失败）统一按契约返回
    const remaining = tagFailures.filter((failure) => !includedFailures.has(failure));
    for (const failure of remaining) {
      const docId = failure.docId ?? '';
      const existing = writeResults.find((result) => result.docId === docId);
      const failedOp: DocumentFailedOpResult = {
        action: failure.action,
        blockId: failure.blockId,
        code: failure.code,
        message: failure.message,
        tagIndex: failure.index
      };
      if (existing) {
        existing.failedOps.push(failedOp);
        existing.status = existing.appliedOps.length ? 'partial' : 'failed';
      } else {
        writeResults.push({
          status: 'failed',
          docId,
          versionBefore: workflowProps.documentContext?.version ?? 0,
          versionAfter: workflowProps.documentContext?.version ?? 0,
          appliedOps: [],
          failedOps: [failedOp]
        });
      }
      includedFailures.add(failure);
    }
    // 续写重复标签跳过项计入结构化结果
    for (const skip of tagSkips) {
      const docId = skip.docId ?? '';
      const skippedOp = {
        action: skip.action,
        blockId: skip.blockId,
        message: skip.message,
        tagIndex: skip.index
      };
      const existing = writeResults.find((result) => result.docId === docId);
      if (existing) {
        existing.skippedOps = [...(existing.skippedOps ?? []), skippedOp];
      }
      // L-1：无既有 doc 结果时不单独生成 applied(空 appliedOps)/failed(空 failedOps) 的矛盾项；
      // 跳过以可见提示与续轮结果消息为主，有对应 doc 结果时合并其 skippedOps。
    }
  };
  // 开启正文保留标签时，成功的回执与卡片标题重复，合并为一行版本确认；没有写入成功时保留原有说明
  const inlineServerSummary = (texts: string[]) => {
    if (reviewMode) return texts;
    const notices = texts.filter((text) => text.startsWith('['));
    const applied = writeResults.reduce((sum, result) => sum + result.appliedOps.length, 0);
    const last = writeResults[writeResults.length - 1];
    if (!applied || !last) return texts;
    return [...notices, `文档已更新到 v${last.versionAfter}`];
  };
  const finishDocumentStream = async () => {
    if (!tagStream) return;
    const events = tagStream.end();
    let tail = '';
    let serverTail = '';
    for (const event of events) {
      if (event.type === 'text' || event.type === 'invalid') {
        tail += tagTextFilter ? tagTextFilter.push(event.text) : event.text;
      } else if (event.type === 'unclosed') {
        const emitted = tagDraftIds.has(event.index);
        const attrs = tagStream.tags[event.index]?.attrs;
        const target = attrs ? describeTagTarget(attrs) : '';
        const notice = target
          ? `${UNCLOSED_DOCUMENT_NOTICE}（${target}未执行）`
          : UNCLOSED_DOCUMENT_NOTICE;
        tagResults[event.index] = { error: notice };
        recordTagFailure({
          index: event.index,
          docId: attrs?.doc ?? workflowProps.documentContext?.docId,
          action: attrs?.op,
          blockId:
            attrs?.op === 'replace' || attrs?.op === 'delete'
              ? Number(attrs.block)
              : attrs?.op === 'insert' && attrs.after !== 'end'
                ? Number(attrs.after)
                : undefined,
          code: 'unclosed',
          message: target ? `输出截断，${target}未生成完整标签，未执行` : UNCLOSED_DOCUMENT_NOTICE
        });
        if (emitted) emitTagFailed(event.index);
        if (inlineTags) emitTagText(`\n\n${notice}`);
        else serverTail += `\n\n${notice}`;
      }
    }
    const flushed = tagTextFilter?.flush();
    if (flushed) tail += flushed;
    await tagQueue.catch(() => undefined);
    await commitDirectBatches();
    if (inlineTags) {
      // 正文保留标签时，卡片标题已经说明每项操作：成功时只保留一行版本确认，失败提示逐条保留
      inlineCollecting = false;
      inlineServerTexts.splice(
        0,
        inlineServerTexts.length,
        ...inlineServerSummary(inlineServerTexts)
      );
      serverTail = inlineServerTexts.length ? `\n\n${inlineServerTexts.join('\n\n')}` : '';
    }
    if (serverTail) emitTagText(serverTail);
    const trailing = deferredText + tail;
    if (trailing) emitTagText(trailing);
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
  // 文档标签模式：发给模型前裁剪历史，助手消息里不保留服务端回执，只保留最近几轮的 <doc> 标签
  let finalMessages =
    tagStream && isDocumentHistoryTrimEnabled()
      ? trimDocumentHistoryMessages(messages)
      : stripHistoryDocComments(messages);
  if (useAgentSandbox && global.feConfigs?.show_agent_sandbox) {
    // 注入 sandbox_shell 工具
    tools.push(...SANDBOX_TOOLS);

    // 追加提示词（基于裁剪后的历史，避免覆盖历史裁剪的结果）
    const systemMessage = finalMessages.find((m) => m.role === 'system');
    if (systemMessage) {
      finalMessages = finalMessages.map((m) =>
        m.role === 'system' ? { ...m, content: `${m.content}\n\n${SANDBOX_SYSTEM_PROMPT}` } : m
      );
    } else {
      finalMessages = [{ role: 'system', content: SANDBOX_SYSTEM_PROMPT }, ...finalMessages];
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
  // P0-1：仅文档读写场景（存在文档工具）每轮请求开始注入服务端权威文档快照；只追加到第一条 system 消息
  {
    const ctx = workflowProps.documentContext;
    if (
      documentTools.length > 0 &&
      ctx?.enabled &&
      ctx.docId &&
      workflowProps.chatId &&
      workflowProps.uid &&
      workflowProps.runningAppInfo?.teamId
    ) {
      try {
        const { getDocument } = await import('../../../../chat/document/controller');
        const doc = await getDocument(
          {
            teamId: workflowProps.runningAppInfo.teamId,
            appId: workflowProps.runningAppInfo.id,
            chatId: workflowProps.chatId,
            uid: workflowProps.uid
          },
          ctx.docId
        );
        const snapshotPrompt = await buildDocumentSnapshotPrompt(doc);
        // L-E：选第一条 content 为 string 的 system 消息，跳过多模态数组等非字符串 system
        const systemIndex = finalMessages.findIndex(
          (m) => m.role === 'system' && typeof m.content === 'string'
        );
        if (systemIndex >= 0) {
          finalMessages = finalMessages.map((m, index) =>
            index === systemIndex && typeof m.content === 'string'
              ? { ...m, content: `${m.content}\n\n${snapshotPrompt}` }
              : m
          );
        } else {
          finalMessages = [{ role: 'system', content: snapshotPrompt }, ...finalMessages];
        }
      } catch {
        // 文档不存在/读取失败不阻断本轮，读取工具会返回具体错误
      }
    }
  }
  const planValueId = getNanoid();
  let activePlan = props.activePlan;
  let planStatusEmitted = false;
  let pendingInteractive = false;
  const isPlanToolName = (name?: string) =>
    !!useAgentPlan && (name === setPlanToolName || name === updatePlanToolName);

  const getToolInfo = (name: string) => {
    if (documentNode && isDocumentCall(name)) {
      // 读取调用与写入调用共用同一个文档节点，界面卡片按用途区分名称
      if (name === 'doc_outline' || name === 'doc_read') {
        return { name: '文档读取', avatar: documentNode.avatar ?? '' };
      }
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
  // 调用链子节点（按时间顺序收集：每次 LLM 请求、工具调用、上下文压缩）
  const callChainResponses: ChatHistoryItemResType[] = [];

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

  let finalizeRawText = '';
  const emitContinuationText = (text: string) => {
    if (!text) return;
    if (isSubAgentLoop) {
      emitProgress({ kind: 'text', text });
      return;
    }
    if (!isResponseAnswerText) return;
    workflowStreamResponse?.({
      event: SseResponseEventEnum.answer,
      data: textAdaptGptResponse({ text })
    });
    if (workflowStreamResponse && workflowProps.streamTracker) workflowProps.streamTracker.count++;
  };
  const callAgent = async (
    agentMessages: ChatCompletionMessageParam[],
    phase: 'main' | 'continue' | 'finalize'
  ) =>
    runAgentCall({
      maxRunAgentTimes: phase === 'finalize' ? 1 : 50,
      compactToolCall: documentTools.length
        ? (call) =>
            isDocumentCall(call.function.name)
              ? { ...call, function: { ...call.function, arguments: '{}' } }
              : call
        : undefined,
      body: {
        messages: agentMessages,
        // 最终答复续轮禁用全部工具，避免产生任何工具副作用或非法调用
        tools: phase === 'finalize' ? [] : tools,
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
      childrenInteractiveParams: phase === 'finalize' ? undefined : childrenInteractiveParams,
      controlToolNames: useAgentPlan ? [setPlanToolName, updatePlanToolName] : undefined,
      userKey: externalProvider.openaiAccount,
      isAborted: checkIsStopping,
      usagePush,
      // 每次 LLM 请求记为调用链子节点（完整响应里可展开）
      onLLMResponse: (record) => {
        callChainResponses.push(buildLLMRequestResponseNode(record));
      },
      // 上下文压缩同样进入调用链
      onCompressContext: ({ modelName, inputTokens, outputTokens, totalPoints, seconds }) => {
        callChainResponses.push({
          nodeId: getNanoid(6),
          id: getNanoid(6),
          moduleType: FlowNodeTypeEnum.emptyNode,
          moduleName: i18nT('chat:compress_llm_messages'),
          moduleLogo: 'core/app/agent/child/contextCompress',
          model: modelName,
          inputTokens,
          outputTokens,
          totalPoints,
          runningTime: seconds
        });
      },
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
        // 最终答复续轮整段缓冲，结束后统一过滤/输出，避免 <doc> 标签跨 chunk 泄露与落库不一致
        if (phase === 'finalize') {
          finalizeRawText += text;
          return;
        }
        if (tagStream) {
          text = pushTagStream(text);
        }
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
        if (phase === 'finalize') return;
        if (isDocumentCall(call.function.name))
          drafts?.start(call.id, call.function.name, call.function.arguments);
        if (isPlanToolName(call.function.name)) {
          // 子代理计划不外发，避免污染主消息计划卡
          if (isSubAgentLoop) return;
          // update_plan 无 activePlan 必失败且不会产出 plan 卡片，推骨架只会永驻
          if (call.function.name === updatePlanToolName && !activePlan) return;
          planStatusEmitted = true;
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
        if (phase === 'finalize') return;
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
        if (phase === 'finalize') {
          return {
            response: '最终答复阶段不允许调用工具，请直接输出文字答复。',
            assistantMessages: [],
            usages: []
          };
        }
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
            const docToolStartTime = Date.now();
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
            // 同轮写后读：等标签写入队列落定到批次工作副本后再读取
            if ((name === 'doc_read' || name === 'doc_outline') && tagStream) {
              await tagQueue.catch(() => undefined);
            }
            const response =
              args && typeof args === 'object' && !Array.isArray(args)
                ? await runDocumentTool({
                    workflowProps,
                    name,
                    args,
                    callId: call.id,
                    draftId: draft?.id,
                    onSaved: draft?.saved,
                    getWorkingDocument: (docId) => {
                      const batch = directBatches.get(docId);
                      if (!batch || !batch.ops.length) return undefined;
                      return {
                        title: batch.title,
                        version: batch.baseVersion + 1,
                        blocks: batch.working.blocks,
                        pendingCommit: true
                      };
                    }
                  })
                : '文档工具参数必须是完整的 JSON 对象。';
            draft?.fail();
            // 读取/大纲在历史中保留结构化摘要（版本、块 ID 与短预览），不再替换为“请重新读取”
            const summary = summarizeDocumentToolResponse(name, response);
            documentSummaries.set(call.id, summary);
            // 文档工具调用也进入完整响应的调用链
            callChainResponses.push({
              nodeId: call.id,
              id: call.id,
              moduleType: FlowNodeTypeEnum.tool,
              moduleName: tool?.name || documentNode?.name || name,
              moduleLogo: tool?.avatar || documentNode?.avatar || '',
              toolInput:
                args && typeof args === 'object' && !Array.isArray(args)
                  ? { summary: summarizeDocumentArgs(name, args) }
                  : { args: call.function.arguments ?? '' },
              toolRes: summary,
              totalPoints: 0,
              runningTime: +((Date.now() - docToolStartTime) / 1000).toFixed(2)
            });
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
            const planFlowResponse = getPlanToolWorkflowResponse({
              callId: call.id,
              operation: call.function.name as 'set_plan' | 'update_plan',
              message: result.message
            });
            toolRunResponses.push(planFlowResponse);
            callChainResponses.push(...(planFlowResponse.flowResponses || []));
            if (!isSubAgentLoop) {
              if (result.success) {
                workflowStreamResponse?.({
                  id: planValueId,
                  event: SseResponseEventEnum.plan,
                  data: { plan: result.plan }
                });
              } else if (activePlan) {
                // 失败（参数非法/步骤 id 不存在）：补推当前真实 plan，收掉骨架并恢复卡片
                workflowStreamResponse?.({
                  id: planValueId,
                  event: SseResponseEventEnum.plan,
                  data: { plan: activePlan }
                });
              } else if (planStatusEmitted) {
                // set_plan 失败且无 activePlan：推终止态收掉 generating 骨架
                workflowStreamResponse?.({
                  id: planValueId,
                  event: SseResponseEventEnum.planStatus,
                  data: { planStatus: { status: 'failed' } }
                });
              }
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
          callChainResponses.push(...(flowResponse.flowResponses || []));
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
        if (phase === 'finalize') {
          return {
            response: '最终答复阶段不允许调用工具。',
            assistantMessages: [],
            usages: []
          };
        }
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
          !!progressParentId &&
          isAppCardTool(resumeEntryNode?.nodeId, resumeEntryNode?.flowNodeType);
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
        callChainResponses.push(...(toolRunResponse.flowResponses || []));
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
    });
  type AgentCallResult = Awaited<ReturnType<typeof callAgent>>;
  const isMeaningfulMessage = (message: ChatCompletionMessageParam) =>
    message.role === 'assistant'
      ? (typeof message.content === 'string' && message.content.trim().length > 0) ||
        ('tool_calls' in message && !!message.tool_calls?.length)
      : true;
  const mergeAgentResult = (
    prev: AgentCallResult,
    next: AgentCallResult,
    tailMessages: ChatCompletionMessageParam[]
  ): AgentCallResult => ({
    ...prev,
    requestIds: [...prev.requestIds, ...next.requestIds],
    inputTokens: prev.inputTokens + next.inputTokens,
    outputTokens: prev.outputTokens + next.outputTokens,
    llmTotalPoints: prev.llmTotalPoints + next.llmTotalPoints,
    completeMessages: [...prev.completeMessages, ...tailMessages],
    assistantMessages: [
      ...prev.assistantMessages,
      ...next.assistantMessages.filter(isMeaningfulMessage)
    ],
    interactiveResponse: next.interactiveResponse ?? prev.interactiveResponse,
    finish_reason: next.finish_reason ?? prev.finish_reason,
    error: next.error ?? prev.error,
    terminalResponse: next.terminalResponse ?? prev.terminalResponse
  });
  const TRUNCATION_MARKER = '【文档续写】';
  const DOC_WRITE_RESULT_MARKER = '【文档写入结果】';
  const writeContinuationInstruction =
    '以上为本轮服务端实际写入结果（唯一权威）。主轮已输出的说明文字会保留在用户可见回复中，请只补充/纠正执行结果，不要重复主轮已说过的叙述：成功项一句简短确认；failedOps 中的失败项必须按 message 明确说明未执行及原因，不得声称失败项已成功；skippedOps 为重复标签跳过项，可简述已跳过重复操作；不得输出“已替换/已追加/已删除（vN）”这类版本回执或无版本号的成功声明，不得输出 <doc> 标签，不要重复报告正文。本轮不提供工具，不要调用任何工具（包括 update_plan），也不要输出工具调用标记。';
  let tagReplacements: DocumentTagReplacement[] = [];
  let turnMainAssistantMessages: WeakSet<object> | undefined;
  const agentResult = await (async () => {
    let result: AgentCallResult = await callAgent(finalMessages, 'main');
    // P0-3：输出截断或尾部未闭合标签时自动续写（最多 2 次），合并后仍只提交一次
    let truncationRounds = 0;
    while (
      tagStream &&
      truncationRounds < 2 &&
      !checkIsStopping() &&
      !result.error &&
      (result.finish_reason === 'length' || tagStream.isOpen())
    ) {
      truncationRounds++;
      const continueMessages: ChatCompletionMessageParam[] = [
        ...result.completeMessages,
        {
          role: 'user',
          content: `${TRUNCATION_MARKER}上一条回复因输出长度限制中断。请仅从断开处继续输出剩余内容（包括尚未闭合的 <doc> 标签正文和后续标签），不要重复已完成/已闭合的块和标签，不要重复已输出的说明文字。`
        }
      ];
      let next: AgentCallResult;
      let continuationTagState = tagStream.isOpen();
      continuationRoundActive = true;
      try {
        next = await callAgent(continueMessages, 'continue');
      } finally {
        continuationRoundActive = false;
      }
      // Q-5：按消息顺序推进“是否仍处于标签体内”状态，闭合后的后续纯说明消息不再误清空
      for (const message of next.assistantMessages) {
        if (message.role !== 'assistant') continue;
        continuationAssistantMessages.set(message, continuationTagState);
        const content = typeof message.content === 'string' ? message.content : '';
        continuationTagState = scanContinuationTagNoise(content, continuationTagState).inTag;
      }
      const markerIdx = next.completeMessages.findIndex(
        (message) =>
          message.role === 'user' &&
          typeof message.content === 'string' &&
          message.content.includes(TRUNCATION_MARKER)
      );
      const tail =
        markerIdx >= 0
          ? next.completeMessages.slice(markerIdx + 1)
          : next.assistantMessages.filter(isMeaningfulMessage);
      result = mergeAgentResult(result, next, tail);
    }
    // 标签流收尾：处理未闭合标签、等待写入队列，并把回执/失败说明落入本轮文本。
    await finishDocumentStream();
    tagReplacements = documentTagReplacements();
    const willContinueWithResults = !!(
      tagStream &&
      !reviewMode &&
      writeResults.length &&
      !checkIsStopping() &&
      !result.error &&
      !result.interactiveResponse
    );
    if (willContinueWithResults) {
      // H-2：保留主轮非回执说明（已流式输出），仅剥离主轮自写回执；结果续轮只补充/纠正执行结果
      turnMainAssistantMessages = new WeakSet<object>(
        result.assistantMessages.filter((message) => message.role === 'assistant')
      );
      const compacted = compactDocumentMessages(
        result.completeMessages,
        documentSummaries,
        tagReplacements,
        {
          includeComments: false,
          filterClaimsFor: turnMainAssistantMessages,
          stripTagNoiseFor: continuationAssistantMessages
        }
      );
      const resultTextMessage: ChatCompletionMessageParam = {
        role: 'user',
        content: `${DOC_WRITE_RESULT_MARKER}${JSON.stringify({ results: writeResults })}\n${writeContinuationInstruction}`
      };
      finalizeRawText = '';
      // finalize 阶段：工具已禁用（tools=[] 且回调显式拒绝），且以普通 user 消息传递结果，
      // 不合成未声明的 doc_apply tool_calls/tool 消息，避免严格网关拒绝或模型模仿。
      const next = await callAgent([...compacted, resultTextMessage], 'finalize');
      // 本轮不提供工具，模型仍可能按系统提示词写出工具调用标记（如 DSML），只保留正文
      const cleanedText = stripFinalizeDocTags(
        stripReceiptClaims(stripDSMLToolCalls(finalizeRawText, tools))
      );
      if (cleanedText) emitContinuationText(cleanedText);
      const resultIdx = next.completeMessages.findIndex(
        (message) =>
          message.role === 'user' &&
          typeof message.content === 'string' &&
          message.content.startsWith(DOC_WRITE_RESULT_MARKER)
      );
      const rawTail = resultIdx >= 0 ? next.completeMessages.slice(resultIdx + 1) : [];
      // L-C：finalize 幻觉出的 tool_calls / tool 消息不进入持久化与下一轮上下文，只保留纯文本
      const finalizeToolCallIds = new Set<string>();
      for (const message of [...next.assistantMessages, ...rawTail]) {
        if (message.role === 'assistant' && 'tool_calls' in message && message.tool_calls) {
          for (const toolCall of message.tool_calls) finalizeToolCallIds.add(toolCall.id);
        }
      }
      const sanitizeFinalizeMessage = (
        message: ChatCompletionMessageParam
      ): ChatCompletionMessageParam | undefined => {
        if (message.role === 'tool' && finalizeToolCallIds.has(message.tool_call_id)) {
          return undefined;
        }
        if (message.role !== 'assistant') return message;
        const hadToolCalls = 'tool_calls' in message && !!message.tool_calls?.length;
        const content =
          typeof message.content === 'string'
            ? stripReceiptClaimsOutsideTags(
                stripFinalizeDocTags(stripDSMLToolCalls(message.content, tools))
              )
            : '';
        if (hadToolCalls) {
          if (!content.trim()) return undefined;
          const { tool_calls: _toolCalls, ...rest } = message as Record<string, unknown>;
          return { ...(rest as ChatCompletionMessageParam), content } as ChatCompletionMessageParam;
        }
        return content === message.content ? message : { ...message, content };
      };
      next.assistantMessages = next.assistantMessages
        .map(sanitizeFinalizeMessage)
        .filter((message): message is ChatCompletionMessageParam => !!message);
      const sanitizedTail = rawTail
        .map(sanitizeFinalizeMessage)
        .filter((message): message is ChatCompletionMessageParam => !!message);
      const finalizeAssistants = next.assistantMessages.filter(
        (message) => message.role === 'assistant' && typeof message.content === 'string'
      );
      // 清理后为空（如只输出了工具调用标记）时同样以清理结果为准，空消息随后会被过滤掉
      if (finalizeAssistants.length === 1) {
        (finalizeAssistants[0] as { content: string }).content = cleanedText;
      }
      const meaningfulFinalize = next.assistantMessages.filter(isMeaningfulMessage);
      for (const message of meaningfulFinalize) finalReplyMessages.add(message);
      const tail: ChatCompletionMessageParam[] = [
        resultTextMessage,
        ...(rawTail.length || resultIdx >= 0 ? sanitizedTail : meaningfulFinalize)
      ];
      result = mergeAgentResult(result, next, tail);
    }
    return result;
  })().finally(() => drafts?.close());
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
  } = agentResult;

  // 模型可能模仿历史里的定位注释或直接声称“已替换第 X 段（vN）”而未写有效 <doc> 标签；
  // 这种情况解析器不会执行任何写入，需明确提示未修改，并清理可见正文里的伪回执与注释。
  // G-3：回执剥离仅在标签写入模式启用；JSON doc_edit 路径不剥离、不误判文档场景
  const isClaimFilterEnabled = !!tagStream;
  const lastAssistantMessage = [...assistantMessages]
    .reverse()
    .find((m) => m.role === 'assistant' && typeof m.content === 'string');
  const hasValidTags = successfulTagIndices.size > 0;
  // 异常收尾时标签流可能没有走到统一输出，这里补发已收集的回执与失败提示
  if (inlineCollecting) {
    inlineCollecting = false;
    if (inlineServerTexts.length) emitTagText(`\n\n${inlineServerTexts.join('\n\n')}`);
  }
  const hasClaimOrCommentWithoutTags =
    !!tagStream &&
    !hasValidTags &&
    assistantMessages.some(
      (m) =>
        m.role === 'assistant' &&
        typeof m.content === 'string' &&
        (/<!--\s*doc:(?:create|replace|insert|delete|rewrite_selection)\b/.test(m.content) ||
          hasReceiptClaim(m.content))
    );
  if (
    hasClaimOrCommentWithoutTags &&
    lastAssistantMessage &&
    typeof lastAssistantMessage.content === 'string'
  ) {
    const notice = '\n\n[文档写入未执行：回复中没有有效的 <doc> 标签，报告未修改]';
    lastAssistantMessage.content += notice;
    emitTagText(notice);
  }
  // 一次成功率统计：带写入意图的轮次里，模型是否一次就输出了有效标签
  if (tagStream) {
    logger.info('Document tag turn summary', {
      annotations:
        (workflowProps.documentContext as { annotations?: unknown[] } | undefined)?.annotations
          ?.length ?? 0,
      tags: tagStream.tags.length,
      applied: successfulTagIndices.size,
      claimWithoutTags: hasClaimOrCommentWithoutTags && !hasValidTags,
      readCalls: documentSummaries.size,
      inline: inlineTags,
      finish_reason
    });
  }
  const currentTurnMainAssistantMessages = new WeakSet<object>(
    assistantMessages.filter(
      (message) => message.role === 'assistant' && !finalReplyMessages.has(message)
    )
  );
  // H-2：保留主轮非回执说明文字，只移除模型自写的成功回执；服务端回执由标签替换生成
  const visibleAssistantMessages = assistantMessages
    .map((message) => {
      if (message.role !== 'assistant' || typeof message.content !== 'string') return message;
      let content = message.content;
      if (continuationAssistantMessages.has(message)) {
        content = stripContinuationTagNoise(content, !!continuationAssistantMessages.get(message));
      }
      if (/<!--\s*doc:/.test(content)) content = stripDocComments(content);
      if (isClaimFilterEnabled) content = stripReceiptClaimsOutsideTags(content);
      return content === message.content ? message : { ...message, content };
    })
    .filter(
      (message) =>
        !(
          message.role === 'assistant' &&
          typeof message.content === 'string' &&
          !message.content.trim() &&
          !('tool_calls' in message && message.tool_calls?.length)
        )
    );

  // 等模型循环结束再压缩读取结果；交互续跑快照也是持久化通道。
  if (interactiveResponse && (documentSummaries.size || tagReplacements.length)) {
    const { toolParams } = interactiveResponse.params;
    toolParams.memoryRequestMessages = compactDocumentMessages(
      toolParams.memoryRequestMessages,
      documentSummaries,
      tagReplacements,
      { filterClaimsFor: isClaimFilterEnabled ? currentTurnMainAssistantMessages : undefined }
    );
  }
  const storedValues: AIChatItemValueItemType[] = GPTMessages2Chats({
    // 用户可见/落库的助手正文不带定位注释；注释仅保留给后续模型上下文
    messages: compactDocumentMessages(
      visibleAssistantMessages,
      documentSummaries,
      tagReplacements,
      // 正文保留标签时标签原文先不动，合并后的正文才包含续写轮补全的完整标签
      { includeComments: false, keepTags: inlineTags }
    ),
    reserveTool: true,
    reserveReason: aiChatReasoning,
    getToolInfo
  })
    .map((item) => item.value as AIChatItemValueItemType[])
    .flat();
  if (inlineTags && inlineServerTexts.length) {
    // 回执与失败提示放在合并后正文的最后一个标签之后，与回答流的顺序一致
    for (const value of storedValues) {
      if (value?.text?.content?.includes('<doc')) {
        value.text.content = inlineDocumentText(value.text.content, inlineServerTexts);
      }
    }
  }
  const assistantResponses = storedValues;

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
    toolDetailResponses: callChainResponses,
    toolCallInputTokens: inputTokens,
    toolCallOutputTokens: outputTokens,
    toolCallTotalPoints: llmTotalPoints,
    completeMessages: compactDocumentMessages(
      completeMessages,
      documentSummaries,
      tagReplacements,
      {
        filterClaimsFor: isClaimFilterEnabled ? currentTurnMainAssistantMessages : undefined,
        stripTagNoiseFor: continuationAssistantMessages
      }
    ),
    assistantResponses: sealedAssistantResponses,
    finish_reason,
    toolWorkflowInteractiveResponse: interactiveResponse,
    terminalResponse
  };
};
