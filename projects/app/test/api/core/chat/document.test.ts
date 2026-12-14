import edit from '@/pages/api/core/chat/document/edit';
import list from '@/pages/api/core/chat/document/list';
import get from '@/pages/api/core/chat/document/get';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
import { createDocument } from '@fastgpt/service/core/chat/document/controller';
import { getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { expect, it } from 'vitest';

it('GET 返回摘要数组和单篇快照，不允许伪造 uid 或通过日志权限读取其他用户文档', async () => {
  const auth = await getUser('doc-owner');
  const { teamId, tmbId } = auth;
  const app = await MongoApp.create({
    teamId,
    tmbId,
    name: '文档',
    type: AppTypeEnum.simple,
    modules: []
  });
  const appId = String(app._id);
  const chatId = 'document-test';
  const chat = await MongoChat.create({
    appId,
    teamId,
    tmbId,
    chatId,
    source: ChatSourceEnum.test
  });
  const { docId } = await createDocument(
    { teamId: String(teamId), uid: String(tmbId), appId, chatId },
    { title: '报告', markdown: '正文', requestId: 'create' }
  );
  const query = { appId, chatId, docId };
  const req = { method: 'GET', auth, query };
  const summary = { title: '报告', version: 1, docId };
  expect((await Call(list, req)).data).toEqual([summary]);
  expect((await Call(get, req)).data).toEqual({
    ...summary,
    editorVersion: 1,
    blocks: [{ blockId: 1, type: 'paragraph', markdown: '正文' }]
  });
  expect((await Call(get, { ...req, query: { ...query, docId: 'missing' } })).code).not.toBe(200);
  expect((await Call(list, { ...req, query: { ...query, chatId: 'missing' } })).code).not.toBe(200);
  expect((await Call(get, { ...req, method: 'POST' })).code).not.toBe(200);
  const body = {
    ...query,
    expectedVersion: 1,
    requestId: 'create',
    ops: [{ action: 'replace', blockId: 1, markdown: '已改' }]
  };
  const post = { method: 'POST', auth, body };
  expect((await Call(edit, { ...post, method: 'GET' })).code).not.toBe(200);
  for (const invalid of [
    { uid: appId },
    { ops: [] },
    { requestId: ' ' },
    { docId: 'missing' },
    { expectedVersion: 2 }
  ]) {
    expect((await Call(edit, { ...post, body: { ...body, ...invalid } })).code).not.toBe(200);
  }
  const saved = await Call(edit, post);
  expect(saved.data).toEqual({
    ...summary,
    version: 2,
    baseVersion: 1,
    changes: [{ action: 'replace', block: { blockId: 1, type: 'paragraph', markdown: '已改' } }]
  });
  expect((await Call(edit, post)).data).toEqual(saved.data);
  expect((await Call(edit, { ...post, body: { ...body, requestId: 'stale' } })).code).not.toBe(200);
  await MongoChat.updateOne({ _id: chat._id }, { $set: { deleteTime: new Date() } });
  expect((await Call(edit, post)).code).not.toBe(200);
  expect((await Call(get, req)).code).not.toBe(200);
  await MongoChat.updateOne({ _id: chat._id }, { $set: { deleteTime: null, tmbId: appId } });
  expect((await Call(edit, post)).code).not.toBe(200);
  expect((await Call(list, { ...req, query: { ...query, uid: appId } })).code).not.toBe(200);
});
