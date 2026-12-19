import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  getDocumentTools,
  parseDocumentArguments,
  runDocumentTool,
  summarizeDocumentArgs,
  executeDocumentTag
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

describe('选区改写参数容错', () => {
  it('content/text 别名可作为替换正文', async () => {
    const props2 = {
      ...props,
      documentContext: {
        enabled: true,
        docId: 'A',
        version: 2,
        selection: { startBlockId: 1, endBlockId: 1, startOffset: 0, endOffset: 2, text: '旧' }
      }
    } as any;
    const { selectionOps } = await import('../../../../../core/chat/document/selection');
    vi.doMock('../../../../../core/chat/document/selection', () => ({
      selectionOps: vi.fn().mockResolvedValue([{ action: 'replace', blockId: 1, markdown: '新' }])
    }));
    db.getDocument.mockResolvedValue({
      docId: 'A',
      title: 't',
      version: 2,
      blocks: [{ blockId: 1, type: 'p', markdown: '旧' }]
    });
    db.editDocument.mockResolvedValue({
      docId: 'A',
      title: 't',
      version: 3,
      baseVersion: 2,
      changes: []
    });
    const res = await runDocumentTool({
      workflowProps: props2,
      name: 'doc_rewrite_selection',
      args: { content: '新正文' },
      callId: 'c'
    });
    expect(res).toContain('saved');
    expect(db.editDocument).toHaveBeenCalled();
  });
  it('缺少正文时返回明确指引', async () => {
    const props2 = {
      ...props,
      documentContext: {
        enabled: true,
        docId: 'A',
        version: 2,
        selection: { startBlockId: 1, endBlockId: 1, startOffset: 0, endOffset: 2, text: '旧' }
      }
    } as any;
    const res = await runDocumentTool({
      workflowProps: props2,
      name: 'doc_rewrite_selection',
      args: {},
      callId: 'c'
    });
    expect(res).toContain('缺少正文');
  });
});

describe('executeDocumentTag：标签写入执行器', () => {
  const run = (
    attrs: Record<string, unknown>,
    markdown = '正文',
    workflowProps = props,
    extra = {}
  ) =>
    executeDocumentTag({
      workflowProps,
      attrs: attrs as any,
      markdown,
      requestId: '["turn1","doc:0"]',
      defaultDocId: 'A',
      ...extra
    });
  const update = (version: number) => ({ ...meta, version, baseVersion: version - 1, changes: [] });
  const selection = { startBlockId: 3, endBlockId: 3, startOffset: 0, endOffset: 2, text: '新版' };
  const selectedProps = {
    ...props,
    documentContext: { enabled: true, ...meta, selection }
  } as unknown as ChatDispatchProps;

  beforeEach(() => vi.resetAllMocks());

  it('create 新建报告并返回回执与定位注释', async () => {
    db.createDocument.mockResolvedValue({ ...meta, version: 1, baseVersion: 0, changes: [] });
    const res = await run({ op: 'create', title: '信访分析' }, '# 正文');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.receipt).toBe('已新建报告《报告》（v1）');
    expect(res.comment).toBe('<!-- doc:create doc=A block= version=1 -->');
    expect(db.createDocument).toHaveBeenCalledWith(
      { appId: 'app', teamId: 'team', uid: 'user', chatId: 'chat' },
      { title: '信访分析', markdown: '# 正文', requestId: '["turn1","doc:0"]' }
    );
  });

  it('replace/delete 读取最新版本并写入单条 op', async () => {
    db.getDocument.mockResolvedValue({ ...meta, blocks: [block] });
    db.editDocument.mockResolvedValue({ ...update(3), changes: [{ action: 'replace', block }] });
    const res = await run({ op: 'replace', block: 3 }, '新内容');
    expect(res).toEqual(
      expect.objectContaining({
        ok: true,
        receipt: '已替换第 3 段（v3）',
        comment: '<!-- doc:replace doc=A block=3 version=3 -->'
      })
    );
    expect(db.editDocument).toHaveBeenCalledWith(
      expect.objectContaining({ uid: 'user' }),
      expect.objectContaining({
        docId: 'A',
        expectedVersion: 2,
        ops: [{ action: 'replace', blockId: 3, markdown: '新内容' }]
      })
    );

    db.editDocument.mockResolvedValue({
      ...update(4),
      changes: [{ action: 'delete', blockId: 3 }]
    });
    const del = await run({ op: 'delete', block: 3, version: 3, doc: 'A' }, '');
    expect(del).toEqual(
      expect.objectContaining({
        ok: true,
        receipt: '已删除第 3 段（v4）',
        comment: '<!-- doc:delete doc=A block=3 version=4 -->'
      })
    );
    expect(db.editDocument).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ expectedVersion: 3, ops: [{ action: 'delete', blockId: 3 }] })
    );
  });

  it('insert：after=end 取最后一块，空文档为 0，回执区分文末与段后', async () => {
    const inserted = { action: 'insert', afterId: 5, block: { ...block, blockId: 6 } };
    db.getDocument.mockResolvedValue({
      ...meta,
      blocks: [{ blockId: 5, markdown: 'x', type: 'paragraph' }]
    });
    db.editDocument.mockResolvedValue({ ...update(3), changes: [inserted] });
    const end = await run({ op: 'insert', after: 'end' }, '追加');
    expect(end).toEqual(
      expect.objectContaining({
        ok: true,
        receipt: '已追加到文末（v3）',
        comment: '<!-- doc:insert doc=A block=6 version=3 -->'
      })
    );
    expect(db.editDocument).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ ops: [{ action: 'insert', blockId: 5, markdown: '追加' }] })
    );

    db.getDocument.mockResolvedValue({ ...meta, blocks: [] });
    db.editDocument.mockResolvedValue({ ...update(4), changes: [{ ...inserted, afterId: 0 }] });
    const start = await run({ op: 'insert', after: 0 }, '开头');
    expect(start).toEqual(
      expect.objectContaining({ ok: true, receipt: '已在第 0 段后插入（v4）' })
    );
    expect(db.editDocument).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ ops: [{ action: 'insert', blockId: 0, markdown: '开头' }] })
    );
    const empty = await run({ op: 'insert', after: 'end' }, '首段');
    expect(db.editDocument).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ ops: [{ action: 'insert', blockId: 0, markdown: '首段' }] })
    );
    expect(empty).toEqual(expect.objectContaining({ ok: true }));
  });

  it('rewrite_selection 复用 selectionOps 只改写选区', async () => {
    const { selectionOps } = await import('../../../../../core/chat/document/selection');
    vi.doMock('../../../../../core/chat/document/selection', () => ({
      selectionOps: vi
        .fn()
        .mockResolvedValue([{ action: 'replace', blockId: 3, markdown: '新文稿版' }])
    }));
    db.editDocument.mockResolvedValue({ ...update(3), changes: [] });
    const res = await run({ op: 'rewrite_selection' }, '新文稿', selectedProps);
    expect(res).toEqual(
      expect.objectContaining({
        ok: true,
        receipt: '已改写选中段落（v3）',
        comment: '<!-- doc:rewrite_selection doc=A block= version=3 -->'
      })
    );
    expect(db.editDocument).toHaveBeenCalledWith(
      expect.objectContaining({ uid: 'user' }),
      expect.objectContaining({
        docId: 'A',
        expectedVersion: 2,
        ops: [{ action: 'replace', blockId: 3, markdown: '新文稿版' }]
      })
    );
    expect(db.createDocument).not.toHaveBeenCalled();
    void selectionOps;
  });

  it('缺目标报告、选区模式禁止 create/replace、停止后不写', async () => {
    expect(
      await run(
        { op: 'replace', block: 3 },
        'x',
        { ...props, documentContext: { enabled: true } } as any,
        { defaultDocId: undefined }
      )
    ).toEqual({
      ok: false,
      error: '未指定目标报告，请先用 doc_outline 查看文档'
    });
    expect((await run({ op: 'create', title: 'T' }, 'x', selectedProps)).error).toBe(
      '选区模式下仅允许改写选区'
    );
    expect((await run({ op: 'replace', block: 3 }, 'x', selectedProps)).error).toBe(
      '选区模式下仅允许改写选区'
    );
    expect(db.createDocument).not.toHaveBeenCalled();
    expect((await run({ op: 'rewrite_selection' }, 'x')).error).toBe('缺少有效选区');

    vi.doMock('../../../../../core/chat/document/selection', () => ({
      selectionOps: vi.fn().mockResolvedValue([{ action: 'replace', blockId: 3, markdown: 'y' }])
    }));
    db.getDocument.mockResolvedValue({ ...meta, blocks: [block] });
    expect(
      (
        await run({ op: 'rewrite_selection' }, 'x', {
          ...selectedProps,
          checkIsStopping: () => true
        } as any)
      ).error
    ).toBe('已停止改写');
    expect(db.editDocument).not.toHaveBeenCalled();
  });

  it('defaultDocId 可作为兜底目标，attrs.doc 优先', async () => {
    db.getDocument.mockResolvedValue({ ...meta, blocks: [block] });
    db.editDocument.mockResolvedValue({ ...update(3), changes: [] });
    const noCtx = { ...props, documentContext: { enabled: true } } as any;
    expect((await run({ op: 'delete', block: 3 }, '', noCtx, { defaultDocId: 'A' })).ok).toBe(true);
    expect(db.editDocument).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ docId: 'A' })
    );
    expect(
      (await run({ op: 'delete', block: 3, doc: 'A' }, '', noCtx, { defaultDocId: 'B' })).ok
    ).toBe(true);
    expect(db.editDocument).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ docId: 'A' })
    );
  });

  it('写入异常转为简短中文说明', async () => {
    db.getDocument.mockResolvedValue({ ...meta, blocks: [block] });
    db.editDocument.mockRejectedValue(new Error('版本冲突'));
    const res = await run({ op: 'replace', block: 3 }, 'x');
    expect(res).toEqual({ ok: false, error: '版本冲突，请重新读取大纲后再改' });
  });
});

describe('getDocumentTools 标签模式', () => {
  it('tag 模式仅暴露读取工具并提示用 <doc> 标签写入', () => {
    const tools = getDocumentTools(meta, 'tag');
    expect(tools.map((t) => t.function.name)).toEqual(['doc_outline', 'doc_read']);
    expect(tools[0].function.description).toContain('<doc>');
    expect(tools[0].function.description).toContain('不要调用写入工具');
    const json = getDocumentTools(meta);
    expect(json.map((t) => t.function.name)).toContain('doc_edit');
    expect(json[1].function.description).not.toContain('<doc>');
  });
});
