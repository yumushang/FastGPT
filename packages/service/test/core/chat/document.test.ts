import { beforeEach, describe, expect, it } from 'vitest';
import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { connectionMongo } from '../../../common/mongo';
import { MongoChat } from '../../../core/chat/chatSchema';
import { MongoChatDocument } from '../../../core/chat/document/schema';
import {
  createDocument,
  editDocument,
  getDocument,
  listDocuments,
  type DocumentScope
} from '../../../core/chat/document/controller';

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
    expect(await listDocuments(scope)).toEqual([
      { docId: a.docId, title: draft.title, version: 2 }
    ]);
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

  it('外链会话不能使用应用成员身份代替实际用户', async () => {
    await MongoChat.updateOne({ appId: scope.appId }, { $set: { outLinkUid: 'external' } });
    await expect(createDocument(scope, draft)).rejects.toThrow();
    await createDocument({ ...scope, uid: 'external' }, draft);
  });
});
