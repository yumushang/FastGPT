import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { connectionMongo } from '../../../common/mongo';
import { MongoChat } from '../../../core/chat/chatSchema';
import { MongoChatDocument } from '../../../core/chat/document/schema';
import {
  createDocument,
  dryRunDocumentEdit,
  editDocument,
  getDocument,
  getFullDocument,
  listDocuments,
  type DocumentScope
} from '../../../core/chat/document/controller';
import { selectionContext } from '../../../core/chat/document/selection';

const id = () => String(new connectionMongo.Types.ObjectId());
const draft = { title: '报告', markdown: '正文', requestId: 'response:create' };
const edit = (docId: string, requestId = 'response:edit') => ({
  docId,
  requestId,
  expectedVersion: 1,
  ops: [{ action: 'replace' as const, blockId: 1, markdown: '修改后' }]
});

describe('会话文档', () => {
  let scope: DocumentScope;
  beforeEach(async () => {
    scope = { appId: id(), teamId: id(), uid: id(), chatId: id() };
    await MongoChatDocument.init();
    await MongoChat.create({ ...scope, tmbId: scope.uid, source: ChatSourceEnum.test });
  });

  it('并发重试只创建和编辑一次，返回同一增量', async () => {
    const [a, b] = await Promise.all([createDocument(scope, draft), createDocument(scope, draft)]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ baseVersion: 0, version: 1, changes: [] });
    const [x, y] = await Promise.all([
      editDocument(scope, edit(a.docId)),
      editDocument(scope, edit(a.docId))
    ]);
    expect(x).toEqual(y);
    expect(x.changes.length).toBeGreaterThan(0);
    const list = await listDocuments(scope);
    expect(list).toMatchObject([{ docId: a.docId, title: draft.title, version: 2 }]);
    expect(list[0].updateTime).toBeTruthy();
    expect(await createDocument(scope, draft)).toEqual(a);
    await expect(editDocument(scope, { ...edit(a.docId), expectedVersion: 2 })).rejects.toThrow();
  });

  it('同一版本只有一个并发编辑成功，失败和超限不改变快照', async () => {
    const { docId } = await createDocument(scope, draft);
    const results = await Promise.allSettled(
      ['a', 'b'].map((key) => editDocument(scope, edit(docId, key)))
    );
    expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    const before = await getDocument(scope, docId);
    expect(before.version).toBe(2);
    const next = { ...edit(docId), expectedVersion: 2 };
    await expect(
      editDocument(scope, { ...next, ops: [...next.ops, { action: 'delete', blockId: 999 }] })
    ).rejects.toThrow();
    await expect(
      editDocument(scope, { ...next, ops: [{ ...next.ops[0], markdown: '大'.repeat(5600000) }] })
    ).rejects.toThrow(/大小/);
    expect(await getDocument(scope, docId)).toEqual(before);
  });

  it('隔离团队、应用、会话和用户，软删后不可读写', async () => {
    const { docId } = await createDocument(scope, draft);
    for (const field of ['teamId', 'appId', 'uid', 'chatId']) {
      const other = { ...scope, [field]: id() };
      await expect(getDocument(other, docId)).rejects.toThrow();
      await expect(createDocument(other, draft)).rejects.toThrow();
      await expect(editDocument(other, edit(docId))).rejects.toThrow();
    }
    const other = { ...scope, appId: id() };
    await MongoChat.create({ ...other, tmbId: scope.uid, source: ChatSourceEnum.test });
    expect(await listDocuments(other)).toEqual([]);
    await expect(getDocument(other, docId)).rejects.toThrow();
    await MongoChat.updateOne({ appId: scope.appId }, { $set: { deleteTime: new Date() } });
    await expect(listDocuments(scope)).rejects.toThrow();
    await expect(editDocument(scope, edit(docId))).rejects.toThrow();
  });

  it('按 UTF-16 精确改写重复句和跨块半句，重复调用不二次替换', async () => {
    const { runDocumentTool } = await import('../../../core/workflow/dispatch/tools/documentEdit');
    const { docId } = await createDocument(scope, {
      ...draft,
      markdown: '开头\n\n重复重复\n\n**格式**末尾\n\n结尾'
    });
    const selection = {
      startBlockId: 2,
      endBlockId: 3,
      startOffset: 2,
      endOffset: 6,
      text: '重复\n\n**格式**'
    };
    const rewrite = (callId: string, markdown: string, change = {}) =>
      runDocumentTool({
        name: 'doc_rewrite_selection',
        callId,
        args: { markdown },
        workflowProps: {
          ...scope,
          runningAppInfo: { teamId: scope.teamId, id: scope.appId },
          responseChatItemId: 'r',
          documentContext: {
            enabled: true,
            docId,
            version: 1,
            selection: { ...selection, ...change }
          }
        } as unknown as import('@fastgpt/global/core/workflow/runtime/type').ChatDispatchProps
      });
    for (const change of [
      { startOffset: -1 },
      { endOffset: 100 },
      { endBlockId: 1 },
      { text: '重复\n**格式**' },
      { startBlockId: 9 }
    ]) {
      expect(await rewrite('bad', '错误', change)).toContain('失败');
    }
    const result = await Promise.all(['a', 'b'].map((id) => rewrite(id, '短\n\n新')));
    expect(result.filter((r) => r.includes('saved'))).toHaveLength(1);
    expect(await rewrite('c', '错误')).toContain('失败');
    const snapshot = await getDocument(scope, docId);
    expect(snapshot.version).toBe(2);
    expect(snapshot.blocks.map((b) => [b.blockId, b.markdown])).toEqual([
      [1, '开头'],
      [2, '重复短'],
      [5, '新末尾'],
      [4, '结尾']
    ]);
  });

  it('按 UTF-16 定位第二处重复文本，拒绝切开代理对和越界字段', async () => {
    const { documentSelectionSchema } = await import('@fastgpt/global/core/chat/document');
    const { selectionOps } = await import('../../../core/chat/document/selection');
    const { docId } = await createDocument(scope, { ...draft, markdown: '**词词**\u{1F600}尾' });
    const doc = await getDocument(scope, docId);
    const selection = { startBlockId: 1, endBlockId: 1, startOffset: 3, endOffset: 4, text: '词' };
    const target = { docId, version: 1, selection };
    expect(documentSelectionSchema.safeParse({ ...selection, docId }).success).toBe(false);
    expect(await selectionOps(doc, target, '新')).toEqual([
      { action: 'replace', blockId: 1, markdown: '**词新**\u{1F600}尾' }
    ]);
    const split = { ...selection, startOffset: 6, endOffset: 7, text: '\uD83D' };
    await expect(selectionOps(doc, { ...target, selection: split }, '新')).rejects.toThrow();
    await expect(selectionOps(doc, { ...target, version: 2 }, '新')).rejects.toThrow();
  });

  it('外链会话不能使用应用成员身份代替实际用户', async () => {
    await MongoChat.updateOne({ appId: scope.appId }, { $set: { outLinkUid: 'external' } });
    await expect(createDocument(scope, draft)).rejects.toThrow();
    await createDocument({ ...scope, uid: 'external' }, draft);
  });

  it('dryRunDocumentEdit 只试运行：用真实 blockSeq 返回变化，不改变 version/updateTime/requestIds', async () => {
    const { docId } = await createDocument(scope, { ...draft, markdown: '开头\n\n第二段\n\n结尾' });
    const beforeRaw = await MongoChatDocument.findOne({ docId }).lean();
    const result = await dryRunDocumentEdit(scope, {
      docId,
      expectedVersion: 1,
      ops: [{ action: 'replace', blockId: 2, markdown: '改写一\n\n改写二' }]
    });
    expect(result).toMatchObject({ docId, title: draft.title, version: 1, blockSeq: 4 });
    expect(result.blocks.map((b) => [b.blockId, b.markdown])).toEqual([
      [1, '开头'],
      [2, '改写一'],
      [4, '改写二'],
      [3, '结尾']
    ]);
    expect(result.changes).toHaveLength(2);
    const afterRaw = await MongoChatDocument.findOne({ docId }).lean();
    expect(afterRaw).toEqual(beforeRaw);
    expect(afterRaw?.version).toBe(1);
    expect(afterRaw?.requestIds).toEqual(['response:create']);
    expect(afterRaw?.updateTime).toEqual(beforeRaw?.updateTime);

    // 传入同一基线可跳过再次读库做组合校验
    const full = await getFullDocument(scope, docId);
    expect(full.blockSeq).toBe(3);
    const combo = await dryRunDocumentEdit(scope, {
      docId,
      expectedVersion: 1,
      ops: [
        { action: 'replace', blockId: 2, markdown: '改写' },
        { action: 'insert', blockId: 2, markdown: '新增' }
      ],
      baselineDoc: full
    });
    expect(combo.blocks.map((b) => b.markdown)).toEqual(['开头', '改写', '新增', '结尾']);
    expect(combo.blockSeq).toBe(4);
    // 版本不符、非法 block、越权 scope 均抛错且不写库
    await expect(
      dryRunDocumentEdit(scope, {
        docId,
        expectedVersion: 2,
        ops: [{ action: 'delete', blockId: 1 }]
      })
    ).rejects.toThrow(/版本冲突/);
    await expect(
      dryRunDocumentEdit(scope, {
        docId,
        expectedVersion: 1,
        ops: [{ action: 'delete', blockId: 99 }]
      })
    ).rejects.toThrow();
    await expect(
      dryRunDocumentEdit(
        { ...scope, uid: id() },
        { docId, expectedVersion: 1, ops: [{ action: 'delete', blockId: 1 }] }
      )
    ).rejects.toThrow();
    expect(await MongoChatDocument.findOne({ docId }).lean()).toEqual(beforeRaw);
  });
});

describe('selectionContext 选区上下文', () => {
  const doc = {
    docId: 'D',
    title: 't',
    version: 1,
    blocks: [
      { blockId: 1, type: 'paragraph', markdown: '一二三' },
      { blockId: 2, type: 'paragraph', markdown: '甲乙丙丁' },
      { blockId: 3, type: 'paragraph', markdown: '戊己' }
    ]
  } as any;
  it('跨块选区在全文上定位并截取前后 radius 字符（不越界）', () => {
    const target = {
      docId: 'D',
      version: 1,
      selection: {
        startBlockId: 1,
        endBlockId: 2,
        startOffset: 1,
        endOffset: 2,
        text: '二三\n\n甲乙'
      }
    };
    expect(selectionContext(doc, target, 500)).toEqual({
      before: '一',
      selected: '二三\n\n甲乙',
      after: '丙丁\n\n戊己'
    });
    expect(selectionContext(doc, target, 1)).toEqual({
      before: '一',
      selected: '二三\n\n甲乙',
      after: '丙'
    });
  });
  it('选区无法定位时退回目标块内文本', () => {
    const target = {
      docId: 'D',
      version: 1,
      selection: { startBlockId: 2, endBlockId: 2, startOffset: 1, endOffset: 3, text: '不一致' }
    };
    expect(selectionContext(doc, target, 500)).toEqual({
      before: '甲',
      selected: '不一致',
      after: '丁'
    });
  });
});

describe('M-4 文档存储异常结构化错误码', () => {
  it('Mongo 写入异常包装为 DOC_STORAGE_ERROR，业务错误码与消息保持不变', async () => {
    const scope: DocumentScope = { appId: id(), teamId: id(), uid: id(), chatId: id() };
    await MongoChatDocument.init();
    await MongoChat.create({ ...scope, tmbId: scope.uid, source: ChatSourceEnum.test });
    const created = await createDocument(scope, { ...draft, requestId: 'storage:create' });
    const spy = vi
      .spyOn(MongoChatDocument, 'updateOne')
      .mockRejectedValueOnce(new Error('MongoNetworkError: connection reset'));
    try {
      const error = await editDocument(scope, edit(created.docId, 'storage:edit')).catch((e) => e);
      expect(error).toMatchObject({ code: 'DOC_STORAGE_ERROR', type: 'document' });
    } finally {
      spy.mockRestore();
    }
    // 业务校验错误仍保持各自错误码，不被误包装为存储错误
    const conflictErr = await editDocument(scope, {
      ...edit(created.docId, 'storage:edit-2'),
      expectedVersion: 9
    }).catch((e) => e);
    expect(conflictErr).toMatchObject({ code: 'DOC_VERSION_CONFLICT', type: 'document' });
  });
});

describe('L-4 校验/非法操作错误码归类', () => {
  it('createDocument 的 Mongoose 校验错误归为 DOC_INVALID_ARGS，非法 ops 归为 DOC_INVALID_ARGS', async () => {
    const scope: DocumentScope = { appId: id(), teamId: id(), uid: id(), chatId: id() };
    await MongoChatDocument.init();
    await MongoChat.create({ ...scope, tmbId: scope.uid, source: ChatSourceEnum.test });
    const saveSpy = vi
      .spyOn(MongoChatDocument.prototype, 'save')
      .mockRejectedValueOnce(
        Object.assign(new Error('title is required'), { name: 'ValidationError' })
      );
    try {
      const err = await createDocument(scope, { ...draft, requestId: 'val:create' }).catch(
        (e) => e
      );
      expect(err).toMatchObject({ code: 'DOC_INVALID_ARGS', type: 'document' });
    } finally {
      saveSpy.mockRestore();
    }
    const created = await createDocument(scope, { ...draft, requestId: 'val:create-2' });
    const badOpsErr = await editDocument(scope, {
      ...edit(created.docId, 'val:edit'),
      ops: [{ action: 'delete', blockId: 999 }]
    }).catch((e) => e);
    expect(badOpsErr).toMatchObject({ code: 'DOC_INVALID_ARGS', type: 'document' });
  });
});

describe('P-5 BSONError 错误码分流', () => {
  it('序列化类 BSONError 归 DOC_INVALID_ARGS，connection closed 归 DOC_STORAGE_ERROR', async () => {
    const scope: DocumentScope = { appId: id(), teamId: id(), uid: id(), chatId: id() };
    await MongoChatDocument.init();
    await MongoChat.create({ ...scope, tmbId: scope.uid, source: ChatSourceEnum.test });
    const created = await createDocument(scope, { ...draft, requestId: 'bson:create' });
    const spy = vi.spyOn(MongoChatDocument, 'updateOne');
    spy.mockRejectedValueOnce(
      Object.assign(new Error('Invalid BSON serialization field'), { name: 'BSONError' })
    );
    spy.mockRejectedValueOnce(Object.assign(new Error('connection closed'), { name: 'BSONError' }));
    try {
      const serializationErr = await editDocument(scope, edit(created.docId, 'bson:edit-1')).catch(
        (e) => e
      );
      expect(serializationErr).toMatchObject({ code: 'DOC_INVALID_ARGS', type: 'document' });
      const connectionErr = await editDocument(scope, {
        ...edit(created.docId, 'bson:edit-2'),
        expectedVersion: 1
      }).catch((e) => e);
      expect(connectionErr).toMatchObject({ code: 'DOC_STORAGE_ERROR', type: 'document' });
    } finally {
      spy.mockRestore();
    }
  });
});
