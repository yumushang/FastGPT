import type {
  AIChatItemValueItemType,
  ChatHistoryItemResType,
  ToolRunResponseItemType
} from '@fastgpt/global/core/chat/type';
import type {
  DispatchNodeResponseKeyEnum,
  SseResponseEventEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type {
  InteractiveNodeResponseType,
  WorkflowInteractiveResponseType
} from '@fastgpt/global/core/workflow/template/system/interactive/type';
import { type RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import type { DocOp } from '@fastgpt/global/common/string/markdownBlocks';
import type { DocumentSelection } from '@fastgpt/global/core/chat/document';
import z from 'zod';

export type WorkflowDebugResponse = {
  memoryEdges: RuntimeEdgeItemType[];
  memoryNodes: RuntimeNodeItemType[];
  entryNodeIds: string[]; // Next step entry nodes
  nodeResponses: Record<
    string,
    {
      nodeId: string;
      type: 'skip' | 'run';
      response?: ChatHistoryItemResType;
      interactiveResponse?: InteractiveNodeResponseType;
    }
  >;
  skipNodeQueue?: { id: string; skippedNodeIdList: string[] }[]; // Cache
};
export type DispatchFlowResponse = {
  flowResponses: ChatHistoryItemResType[];
  flowUsages: ChatNodeUsageType[];
  debugResponse: WorkflowDebugResponse;
  workflowInteractiveResponse?: WorkflowInteractiveResponseType;
  [DispatchNodeResponseKeyEnum.toolResponses]: ToolRunResponseItemType;
  [DispatchNodeResponseKeyEnum.assistantResponses]: AIChatItemValueItemType[];
  [DispatchNodeResponseKeyEnum.runTimes]: number;
  [DispatchNodeResponseKeyEnum.memories]?: Record<string, any>;
  [DispatchNodeResponseKeyEnum.customFeedbacks]?: string[];
  [DispatchNodeResponseKeyEnum.newVariables]: Record<string, any>;
  childVariables?: Record<string, Record<string, unknown>>;
  durationSeconds: number;
};

export type DocumentDraftPayload = { draftId: string; seq: number } & (
  | { phase: 'failed' }
  | {
      phase: 'delta';
      action: 'rewrite_selection' | 'create' | 'insert' | 'replace' | 'replace_text' | 'delete';
      text: string;
      title?: string;
      docId?: string;
      baseVersion?: number;
      blockId?: number;
      opIndex: number;
    }
);

export type DocumentProposalPayload = {
  proposalSetId: string;
  proposalId: string;
  draftId: string;
  docId: string;
  title: string;
  baseVersion: number;
  order: number;
  action: string;
  ops: DocOp[];
  before: { blockId: number; type: string; markdown: string }[];
  after: { type: string; markdown: string }[];
  selection: DocumentSelection | null;
};

export type DocumentUpdatePayload = {
  draftId?: string;
  docId: string;
  title: string;
  version: number;
  baseVersion: number;
  changes: ReturnType<
    typeof import('@fastgpt/global/common/string/markdownBlocks').applyDocBlockOps
  >['changes'];
};

const WorkflowResponseItemSchema = z.object({
  id: z.string().optional(),
  stepId: z.string().optional(),
  event: z.custom<SseResponseEventEnum>().optional(),
  data: z.union([z.string(), z.looseObject({})])
});
export type WorkflowResponseItemType = z.infer<typeof WorkflowResponseItemSchema>;
export const WorkflowResponseFnSchema = z.function({
  input: z.tuple([WorkflowResponseItemSchema]),
  output: z.void()
});

export type WorkflowResponseType = z.infer<typeof WorkflowResponseFnSchema>;
