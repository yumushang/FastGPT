import type { DocBlock, applyDocBlockOps } from '@fastgpt/global/common/string/markdownBlocks';

export type DocumentScope = { teamId: string; appId: string; chatId: string; uid: string };
export type DocumentSummary = {
  docId: string;
  title: string;
  version: number;
  updateTime?: string;
};
export type DocumentSnapshot = DocumentSummary & { blocks: DocBlock[] };
export type DocumentUpdate = DocumentSummary & {
  baseVersion: number;
  changes: ReturnType<typeof applyDocBlockOps>['changes'];
};
export type ChatDocument = DocumentScope &
  DocumentSnapshot & {
    chatRecordId: string;
    blockSeq: number;
    requestIds: string[];
    lastChanges: DocumentUpdate['changes'];
    createTime: Date;
    updateTime: Date;
  };
