import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  getDocumentTools,
  parseDocumentArguments,
  runDocumentTool,
  summarizeDocumentArgs
} from '../../../../../core/workflow/dispatch/tools/documentEdit';
import type { ChatDispatchProps } from '@fastgpt/global/core/workflow/runtime/type';

const db = vi.hoisted(() => ({
  createDocument: vi.fn(),
  editDocument: vi.fn(),
  getDocument: vi.fn(),
  listDocuments: vi.fn()
}));
vi.mock('../../../../../core/chat/document/controller', () => db);
const emit = vi.fn();
const props = {
  documentContext: { enabled: true },
  chatId: 'chat',
  uid: 'user',
  runningAppInfo: { teamId: 'team', id: 'app', tmbId: 'owner' },
  responseChatItemId: 'turn1',
  workflowStreamResponse: emit
} as unknown as ChatDispatchProps;
const call = (name: string, args: unknown, workflowProps = props) =>
  runDocumentTool({ name, args, workflowProps, callId: 'call1' });
const meta = { docId: 'A', title: '报告', version: 2 };
const block = { blockId: 3, markdown: '新版内容', type: 'paragraph' };
const edit = {
  docId: 'A',
  expectedVersion: 1,
  ops: [{ action: 'replace', blockId: 3, markdown: block.markdown }]
};

describe('document tools', () => {
  beforeEach(() => vi.resetAllMocks());
  it('describes current selection without sending the report', () => {
    const tools = getDocumentTools(meta);
    expect(tools.map((t) => t.function.name)).toEqual([
      'doc_create',
      'doc_outline',
      'doc_read',
      'doc_edit'
    ]);
    expect(tools[1].function.description).toContain('docId=A');
    expect(tools[3].function.parameters?.required).toContain('expectedVersion');
  });
  it('sends the committed delta only and returns a short receipt', async () => {
    const patch = { ...meta, baseVersion: 1, changes: [{ action: 'replace', block }] };
    db.editDocument.mockResolvedValue({ ...patch, blocks: [block] });
    expect(JSON.parse(await call('doc_edit', edit))).toEqual({ ...meta, saved: true });
    expect(db.editDocument).toHaveBeenCalledWith(
      { appId: 'app', teamId: 'team', uid: 'user', chatId: 'chat' },
      { ...edit, requestId: JSON.stringify(['turn1', 'call1']) }
    );
    expect(emit).toHaveBeenCalledWith({ event: 'documentUpdate', data: patch });
  });
  it('does not push on missing capability, bad input or rejected write', async () => {
    await call('doc_edit', edit, { ...props, documentContext: undefined });
    await call('doc_edit', { ...edit, expectedVersion: -1 });
    expect(db.editDocument).not.toHaveBeenCalled();
    db.editDocument.mockRejectedValue(new Error('conflict'));
    expect(await call('doc_edit', edit)).toContain('失败');
    expect(emit).not.toHaveBeenCalled();
  });
  it('creates then lists and reads scoped data without further updates', async () => {
    db.createDocument.mockResolvedValue({ ...meta, baseVersion: 0, changes: [] });
    await call('doc_create', { title: meta.title, markdown: '首稿' });
    db.listDocuments.mockResolvedValue([meta]);
    db.getDocument.mockResolvedValue({ ...meta, blocks: [block] });
    expect(JSON.parse(await call('doc_outline', {})).documents).toEqual([meta]);
    expect(JSON.parse(await call('doc_outline', { docId: 'A' })).blocks[0].blockId).toBe(3);
    expect(JSON.parse(await call('doc_read', { docId: 'A', blockId: 3 })).blocks).toEqual([block]);
    expect(emit).toHaveBeenCalledTimes(1);
  });
  it('tags the formal update with draftId and only marks the draft saved on success', async () => {
    const update = { docId: 'A', title: 'T', version: 4, baseVersion: 3, changes: [] };
    const onSaved = vi.fn();
    db.editDocument.mockResolvedValue(update);
    await runDocumentTool({
      workflowProps: props,
      name: 'doc_edit',
      args: edit,
      callId: 'call1',
      draftId: 'D',
      onSaved
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls.at(-1)?.[0]).toMatchObject({
      event: 'documentUpdate',
      data: { ...update, draftId: 'D' }
    });
    expect(emit.mock.calls.at(-1)?.[0].data).not.toHaveProperty('phase');
  });
  it('does not mark the draft saved when the write fails', async () => {
    const onSaved = vi.fn();
    db.editDocument.mockRejectedValue(new Error('conflict'));
    await runDocumentTool({
      workflowProps: props,
      name: 'doc_edit',
      args: edit,
      callId: 'call1',
      draftId: 'D',
      onSaved
    });
    expect(onSaved).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });
});

it('选区模式只允许读取目标和改写片段，拒绝额外参数与停止后的写入', async () => {
  vi.resetAllMocks();
  const selection = { startBlockId: 3, endBlockId: 3, startOffset: 2, endOffset: 4, text: '内容' };
  const documentContext = { enabled: true as const, ...meta, selection };
  const selected = { ...props, documentContext };
  const tools = getDocumentTools(documentContext);
  expect(tools.map((t) => t.function.name)).toEqual([
    'doc_outline',
    'doc_read',
    'doc_rewrite_selection'
  ]);
  expect(tools[2].function.description).toContain('内容');
  const name = 'doc_rewrite_selection';
  db.getDocument.mockResolvedValue({ ...meta, blocks: [block] });
  await call('doc_edit', edit, selected);
  await call('doc_create', { title: 'T', markdown: 'X' }, selected);
  await call('doc_read', { docId: 'B' }, selected);
  await call(name, { markdown: 'X' });
  await call(name, { markdown: 'X', docId: 'B' }, selected);
  expect(db.getDocument).not.toHaveBeenCalled();
  await call(name, { markdown: 'X' }, { ...selected, checkIsStopping: () => true });
  await call(name, { markdown: '  ' }, selected);
  expect(db.createDocument).not.toHaveBeenCalled();
  expect(db.editDocument).not.toHaveBeenCalled();
  db.editDocument.mockResolvedValue({ ...meta, version: 3, baseVersion: 2, changes: [] });
  await call(name, { markdown: '文稿' }, selected);
  expect(db.editDocument).toHaveBeenCalledWith(
    expect.objectContaining({ uid: 'user' }),
    expect.objectContaining({
      docId: 'A',
      expectedVersion: 2,
      ops: [{ action: 'replace', blockId: 3, markdown: '新版文稿' }]
    })
  );
  expect(emit).toHaveBeenCalledTimes(1);
});

describe('parseDocumentArguments 容错', () => {
  it('字符串内裸换行/制表符可解析', () => {
    const raw = '{"title":"报告","markdown":"# 甲\n\n乙\t丙"}';
    expect(parseDocumentArguments(raw)).toEqual({
      title: '报告',
      markdown: '# 甲\n\n乙\t丙'
    });
  });
  it('合法 JSON 与转义换行保持原样', () => {
    expect(parseDocumentArguments('{"markdown":"a\\nb"}')).toEqual({
      markdown: 'a\nb'
    });
  });
  it('截断结构仍拒绝', () => {
    expect(() => parseDocumentArguments('{"markdown":"甲')).toThrow();
  });
});

describe('模型侧 schema 与日志摘要', () => {
  it('doc_edit 对模型暴露扁平 ops，不含 anyOf', () => {
    const tool = getDocumentTools({}).find((t) => t.function.name === 'doc_edit');
    const json = JSON.stringify(tool?.function.parameters);
    expect(json).not.toContain('anyOf');
    expect(json).toContain('"insert"');
    expect(json).toContain('blockId');
  });
  it('参数摘要不含整篇正文', () => {
    const s = summarizeDocumentArgs('doc_edit', {
      docId: 'd',
      expectedVersion: 2,
      ops: [{ action: 'replace', blockId: 3, markdown: '很长的正文'.repeat(100) }]
    });
    expect(s).toContain('"action":"replace"');
    expect(s).toContain('markdownLength');
    expect(s).not.toContain('很长的正文');
  });
});
