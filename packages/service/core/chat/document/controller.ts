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
const conflict = () => new Error('文档版本冲突，请重新读取文档后再编辑');

// 绑定真实记录，避免删除后复用同一 chatId 时读到旧文档。
export async function resolveScope({ teamId, appId, chatId, uid }: DocumentScope) {
  if (![teamId, appId, chatId, uid].every((id) => typeof id === 'string' && id.trim())) {
    throw new Error('会话身份无效');
  }
  const chat = await MongoChat.findOne(
    { teamId, appId, chatId, deleteTime: null },
    'tmbId outLinkUid'
  ).lean();
  if (!chat || !uid || String(chat.outLinkUid ?? chat.tmbId) !== uid) {
    throw new Error('会话不存在或无权访问');
  }
  return { teamId, appId, chatId, uid, chatRecordId: String(chat._id) };
}

function checkSize(record: object) {
  if (connectionMongo.mongo.BSON.calculateObjectSize(record) > maxBytes) {
    throw new Error('文档超过 MongoDB 大小限制');
  }
}

export async function listDocuments(scope: DocumentScope): Promise<DocumentSummary[]> {
  return MongoChatDocument.find(
    await resolveScope(scope),
    'docId title version updateTime -_id'
  )
    .sort({ updateTime: -1, _id: -1 })
    .lean();
}

export async function getDocument(scope: DocumentScope, docId: string): Promise<DocumentSnapshot> {
  if (typeof docId !== 'string' || !docId) throw new Error('文档不存在');
  const doc = await MongoChatDocument.findOne(
    { ...(await resolveScope(scope)), docId },
    'docId title version blocks -_id'
  ).lean();
  if (!doc) throw new Error('文档不存在');
  return doc;
}

/** 读取完整 Mongo 文档（含真实 blockSeq / requestIds 等），供 dry-run 与修订建议基线使用 */
export async function getFullDocument(scope: DocumentScope, docId: string): Promise<ChatDocument> {
  if (typeof docId !== 'string' || !docId) throw new Error('文档不存在');
  const doc = await MongoChatDocument.findOne({ ...(await resolveScope(scope)), docId }).lean();
  if (!doc) throw new Error('文档不存在');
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
  if (typeof docId !== 'string' || !docId) throw new Error('文档不存在');
  const match = { ...(await resolveScope(scope)), docId };
  if (
    !Array.isArray(ops) ||
    !ops.length ||
    ops.length > 100 ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 1
  ) {
    throw new Error('文档编辑参数无效');
  }
  const doc =
    baselineDoc && baselineDoc.docId === docId
      ? baselineDoc
      : await MongoChatDocument.findOne(match).lean();
  if (!doc) throw new Error('文档不存在');
  if (doc.version !== expectedVersion) throw conflict();
  checkSize({ ops });
  const { applyDocBlockOps } = await loadMarkdownBlocks();
  const { blocks, blockSeq, changes } = applyDocBlockOps(doc, ops);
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
    throw new Error('缺少文档创建参数');
  const lookup = () =>
    MongoChatDocument.findOne({ ...match, 'requestIds.0': requestId }, 'docId title').lean();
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
    throw error;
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
  if (typeof docId !== 'string' || !docId) throw new Error('文档不存在');
  const match = { ...(await resolveScope(scope)), docId };
  if (
    !requestId?.trim() ||
    !ops?.length ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 1
  ) {
    throw new Error('文档编辑参数无效');
  }
  const doc = await MongoChatDocument.findOne(match).lean();
  if (!doc) throw new Error('文档不存在');
  const version = expectedVersion + 1;
  const result = { docId, title: doc.title, version, baseVersion: expectedVersion };
  // 只保留最近一次增量。更早的请求不能重放到新版，必须重新读取。
  if (doc.version === version && doc.requestIds[expectedVersion] === requestId) {
    return { ...result, changes: doc.lastChanges };
  }
  if (doc.version !== expectedVersion || doc.requestIds.includes(requestId)) throw conflict();
  checkSize({ ops });
  const { applyDocBlockOps } = await loadMarkdownBlocks();
  const { blocks, blockSeq, changes } = applyDocBlockOps(doc, ops);
  const update = { blocks, blockSeq, version, lastChanges: changes, updateTime: new Date() };
  checkSize({ ...doc, ...update, requestIds: [...doc.requestIds, requestId] });
  const written = await MongoChatDocument.updateOne(
    { ...match, version: expectedVersion, requestIds: { $ne: requestId } },
    { $set: update, $push: { requestIds: requestId } }
  );
  if (!written.matchedCount) {
    const winner = await MongoChatDocument.findOne(
      { ...match, version, [`requestIds.${expectedVersion}`]: requestId },
      'lastChanges'
    ).lean();
    if (!winner) throw conflict();
    return { ...result, changes: winner.lastChanges };
  }
  return { ...result, changes };
}
