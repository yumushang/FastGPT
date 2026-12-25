import { randomUUID } from 'node:crypto';
import type { DocBlock, DocOp } from '@fastgpt/global/common/string/markdownBlocks';

// remark 系依赖为 ESM-only，懒加载避免拖入启动 chunk
const loadMarkdownBlocks = () => import('@fastgpt/global/common/string/markdownBlocks');
import { connectionMongo } from '../../../common/mongo';
import { MongoChat } from '../chatSchema';
import { MongoChatDocument } from './schema';
import type {
  ChatDocument,
  DocumentScope,
  DocumentSnapshot,
  DocumentSummary,
  DocumentUpdate
} from './type';

export type { DocumentScope } from './type';

const maxBytes = 16 * 1024 * 1024;
export type DocumentErrorCode =
  | 'DOC_VERSION_CONFLICT'
  | 'DOC_NOT_FOUND'
  | 'DOC_INVALID_ARGS'
  | 'DOC_FORBIDDEN'
  | 'DOC_TOO_LARGE'
  | 'DOC_STORAGE_ERROR';
export type DocumentControllerError = Error & { code: DocumentErrorCode; type: 'document' };
const docError = (message: string, code: DocumentErrorCode): DocumentControllerError =>
  Object.assign(new Error(message), { code, type: 'document' as const });
const notFound = () => docError('文档不存在', 'DOC_NOT_FOUND');
const invalidArgs = (message: string) => docError(message, 'DOC_INVALID_ARGS');
const forbidden = () => docError('会话不存在或无权访问', 'DOC_FORBIDDEN');
const tooLarge = () => docError('文档超过 MongoDB 大小限制', 'DOC_TOO_LARGE');
const conflict = () => docError('文档版本冲突，请重新读取文档后再编辑', 'DOC_VERSION_CONFLICT');
const validationErrorNames = new Set([
  'ValidationError',
  'CastError',
  'BSONTypeError',
  'DocumentInvalidError'
]);
const asDocumentError = (error: unknown): DocumentControllerError => {
  const existing = error as Partial<DocumentControllerError> & { name?: string } | null;
  if (existing && typeof existing.code === 'string' && existing.code.startsWith('DOC_')) {
    return existing as DocumentControllerError;
  }
  const message = error instanceof Error ? error.message : String(error);
  // L-4/L-10：Mongoose/BSON 校验类错误归为参数错误；BSONError 仅连接/网络类归存储，其余序列化错误归参数
  if (existing?.name && validationErrorNames.has(existing.name)) {
    return docError(`文档内容校验失败：${message}`, 'DOC_INVALID_ARGS');
  }
  if (
    existing?.name === 'BSONError' &&
    !/connect|network|timeout|closed|topology|socket/i.test(message)
  ) {
    return docError(`文档内容校验失败：${message}`, 'DOC_INVALID_ARGS');
  }
  return Object.assign(new Error(message), {
    code: 'DOC_STORAGE_ERROR' as const,
    type: 'document' as const,
    cause: error
  });
};
const runApplyOps = (
  applyDocBlockOps: (
    doc: Pick<ChatDocument, 'docId' | 'title' | 'version' | 'blocks' | 'blockSeq'>,
    ops: DocOp[]
  ) => ReturnType<
    typeof import('@fastgpt/global/common/string/markdownBlocks').applyDocBlockOps
  >,
  doc: Pick<ChatDocument, 'docId' | 'title' | 'version' | 'blocks' | 'blockSeq'>,
  ops: DocOp[]
) => {
  try {
    return applyDocBlockOps(doc, ops);
  } catch (error) {
    const message = error instanceof Error ? error.message : '文档编辑参数无效';
    throw invalidArgs(message);
  }
};
const withStorage = async <T>(run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    throw asDocumentError(error);
  }
};

// 绑定真实记录，避免删除后复用同一 chatId 时读到旧文档。
export async function resolveScope({ teamId, appId, chatId, uid }: DocumentScope) {
  if (![teamId, appId, chatId, uid].every((id) => typeof id === 'string' && id.trim())) {
    throw invalidArgs('会话身份无效');
  }
  const chat = await withStorage(() =>
    MongoChat.findOne({ teamId, appId, chatId, deleteTime: null }, 'tmbId outLinkUid').lean()
  );
  if (!chat || !uid || String(chat.outLinkUid ?? chat.tmbId) !== uid) {
    throw forbidden();
  }
  return { teamId, appId, chatId, uid, chatRecordId: String(chat._id) };
}

function checkSize(record: object) {
  if (connectionMongo.mongo.BSON.calculateObjectSize(record) > maxBytes) {
    throw tooLarge();
  }
}

export async function listDocuments(scope: DocumentScope): Promise<DocumentSummary[]> {
  const match = await resolveScope(scope);
  return withStorage(() =>
    MongoChatDocument.find(match, 'docId title version updateTime -_id')
      .sort({ updateTime: -1, _id: -1 })
      .lean()
  );
}

export async function getDocument(scope: DocumentScope, docId: string): Promise<DocumentSnapshot> {
  if (typeof docId !== 'string' || !docId) throw notFound();
  const match = { ...(await resolveScope(scope)), docId };
  const doc = await withStorage(() =>
    MongoChatDocument.findOne(match, 'docId title version blocks -_id').lean()
  );
  if (!doc) throw notFound();
  return doc;
}

/** 读取完整 Mongo 文档（含真实 blockSeq / requestIds 等），供 dry-run 与修订建议基线使用 */
export async function getFullDocument(scope: DocumentScope, docId: string): Promise<ChatDocument> {
  if (typeof docId !== 'string' || !docId) throw notFound();
  const match = { ...(await resolveScope(scope)), docId };
  const doc = await withStorage(() => MongoChatDocument.findOne(match).lean());
  if (!doc) throw notFound();
  return doc;
}

export type DryRunDocumentResult = {
  docId: string;
  title: string;
  version: number;
  blocks: DocBlock[];
  blockSeq: number;
  changes: ReturnType<
    typeof import('@fastgpt/global/common/string/markdownBlocks').applyDocBlockOps
  >['changes'];
};

/**
 * 试运行文档编辑：鉴权、版本校验、applyDocBlockOps 与大小校验，绝不写库。
 * 传入 baselineDoc（同一基线快照）时跳过再次读库，供同轮多条建议组合校验。
 */
export async function dryRunDocumentEdit(
  scope: DocumentScope,
  {
    docId,
    expectedVersion,
    ops,
    baselineDoc
  }: {
    docId: string;
    expectedVersion: number;
    ops: DocOp[];
    baselineDoc?: Pick<ChatDocument, 'docId' | 'title' | 'version' | 'blocks' | 'blockSeq'>;
  }
): Promise<DryRunDocumentResult> {
  if (typeof docId !== 'string' || !docId) throw notFound();
  const match = { ...(await resolveScope(scope)), docId };
  if (
    !Array.isArray(ops) ||
    !ops.length ||
    ops.length > 100 ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 1
  ) {
    throw invalidArgs('文档编辑参数无效');
  }
  const doc =
    baselineDoc && baselineDoc.docId === docId
      ? baselineDoc
      : await withStorage(() => MongoChatDocument.findOne(match).lean());
  if (!doc) throw notFound();
  if (doc.version !== expectedVersion) throw conflict();
  checkSize({ ops });
  const { applyDocBlockOps } = await loadMarkdownBlocks();
  const { blocks, blockSeq, changes } = runApplyOps(applyDocBlockOps, doc, ops);
  const version = doc.version + 1;
  checkSize({ ...doc, blocks, blockSeq, version });
  return { docId, title: doc.title, version: doc.version, blocks, blockSeq, changes };
}

export async function createDocument(
  scope: DocumentScope,
  { title, markdown, requestId }: { title: string; markdown: string; requestId: string }
): Promise<DocumentUpdate> {
  const match = await resolveScope(scope);
  if (!requestId?.trim() || !title?.trim() || !markdown?.trim())
    throw invalidArgs('缺少文档创建参数');
  const lookup = () =>
    withStorage(() =>
      MongoChatDocument.findOne({ ...match, 'requestIds.0': requestId }, 'docId title').lean()
    );
  const result = (doc: { docId: string; title: string }) => ({
    docId: doc.docId,
    title: doc.title,
    version: 1,
    baseVersion: 0,
    changes: []
  });
  const previous = await lookup();
  if (previous) return result(previous);
  checkSize({ title, markdown });
  const { createDocBlocks } = await loadMarkdownBlocks();
  const doc = new MongoChatDocument({
    ...match,
    docId: randomUUID(),
    title: title.trim(),
    version: 1,
    requestIds: [requestId],
    ...createDocBlocks(markdown)
  });
  checkSize(doc.toObject());
  try {
    await doc.save();
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      const winner = await lookup();
      if (winner) return result(winner);
    }
    throw asDocumentError(error);
  }
  return result(doc);
}

export async function editDocument(
  scope: DocumentScope,
  {
    docId,
    expectedVersion,
    ops,
    requestId
  }: {
    docId: string;
    expectedVersion: number;
    ops: DocOp[];
    requestId: string;
  }
): Promise<DocumentUpdate> {
  if (typeof docId !== 'string' || !docId) throw notFound();
  const match = { ...(await resolveScope(scope)), docId };
  if (
    !requestId?.trim() ||
    !ops?.length ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 1
  ) {
    throw invalidArgs('文档编辑参数无效');
  }
  const doc = await withStorage(() => MongoChatDocument.findOne(match).lean());
  if (!doc) throw notFound();
  const version = expectedVersion + 1;
  const result = { docId, title: doc.title, version, baseVersion: expectedVersion };
  // 只保留最近一次增量。更早的请求不能重放到新版，必须重新读取。
  if (doc.version === version && doc.requestIds[expectedVersion] === requestId) {
    return { ...result, changes: doc.lastChanges };
  }
  if (doc.version !== expectedVersion || doc.requestIds.includes(requestId)) throw conflict();
  checkSize({ ops });
  const { applyDocBlockOps } = await loadMarkdownBlocks();
  const { blocks, blockSeq, changes } = runApplyOps(applyDocBlockOps, doc, ops);
  const update = { blocks, blockSeq, version, lastChanges: changes, updateTime: new Date() };
  checkSize({ ...doc, ...update, requestIds: [...doc.requestIds, requestId] });
  const written = await withStorage(() =>
    MongoChatDocument.updateOne(
      { ...match, version: expectedVersion, requestIds: { $ne: requestId } },
      { $set: update, $push: { requestIds: requestId } }
    )
  );
  if (!written.matchedCount) {
    const winner = await withStorage(() =>
      MongoChatDocument.findOne(
        { ...match, version, [`requestIds.${expectedVersion}`]: requestId },
        'lastChanges'
      ).lean()
    );
    if (!winner) throw conflict();
    return { ...result, changes: winner.lastChanges };
  }
  return { ...result, changes };
}
