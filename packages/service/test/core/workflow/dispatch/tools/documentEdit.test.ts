import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  getDocumentTools,
  parseDocumentArguments,
  runDocumentTool,
  summarizeDocumentArgs,
  executeDocumentTag,
  prepareDocumentTagProposal,
  summarizeDocumentToolResponse,
  buildDocumentSnapshotPrompt
} from '../../../../../core/workflow/dispatch/tools/documentEdit';
import type { ChatDispatchProps } from '@fastgpt/global/core/workflow/runtime/type';

const db = vi.hoisted(() => ({
  createDocument: vi.fn(),
  editDocument: vi.fn(),
  getDocument: vi.fn(),
  getFullDocument: vi.fn(),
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

describe('doc_read 的 docId 缺省', () => {
  beforeEach(() => vi.resetAllMocks());
  it('未传 docId 时读取当前选中的报告', async () => {
    db.getDocument.mockResolvedValue({ ...meta, blocks: [block] });
    const current = { ...props, documentContext: { enabled: true, ...meta } } as typeof props;
    const res = JSON.parse(await call('doc_read', { blockId: 3 }, current));
    expect(res.docId).toBe('A');
    expect(res.blocks).toEqual([block]);
    expect(db.getDocument).toHaveBeenCalledWith(expect.anything(), 'A');
  });
  it('没有选中报告时提示先查看报告列表', async () => {
    expect(await call('doc_read', { blockId: 3 })).toContain('未指定目标报告');
    expect(db.getDocument).not.toHaveBeenCalled();
  });
  it('选区模式下省略 docId 读取当前报告，传入其他文档仍被拒绝', async () => {
    db.getDocument.mockResolvedValue({ ...meta, blocks: [block] });
    const selected = {
      ...props,
      documentContext: { enabled: true as const, ...meta, selection: { text: '内容' } }
    } as unknown as typeof props;
    expect(JSON.parse(await call('doc_read', { blockId: 3 }, selected)).docId).toBe('A');
    expect(await call('doc_read', { docId: 'B' }, selected)).toContain('当前选区');
  });
  it('工具描述说明 docId 可省略，schema 不再要求必填', () => {
    const tools = getDocumentTools(meta);
    const read = tools.find((t) => t.function.name === 'doc_read')!;
    expect(read.function.description).toContain('docId 可省略');
    expect(read.function.description).toContain('docId=A');
    expect(read.function.parameters?.required ?? []).not.toContain('docId');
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

  it('create 去掉正文开头字面量转义换行，不落成普通文本块', async () => {
    db.createDocument.mockResolvedValue({ ...meta, version: 1, baseVersion: 0, changes: [] });
    const res = await run({ op: 'create', title: '季度测试说明' }, '\\n# 季度测试说明\n\n正文');
    expect(res.ok).toBe(true);
    expect(db.createDocument).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ markdown: '# 季度测试说明\n\n正文' })
    );
    // 正常开头换行与缩进保持不变
    db.createDocument.mockClear();
    await run({ op: 'create', title: 'T' }, '\n- 一\n- 二');
    expect(db.createDocument).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ markdown: '\n- 一\n- 二' })
    );
    // 正文中间的字面量转义换行还原为真实换行；代码块与行内代码里的字面量保留
    db.createDocument.mockClear();
    const escaped = '# 标题\\n\\n正文\\n\\n| A | B |\\n| --- | --- |\\n| 1 | 2 |';
    await run({ op: 'create', title: 'T' }, escaped);
    expect(db.createDocument).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        markdown: '# 标题\n\n正文\n\n| A | B |\n| --- | --- |\n| 1 | 2 |'
      })
    );
    db.createDocument.mockClear();
    await run({ op: 'create', title: 'T' }, '说明 `\\n`\n\n```\na\\nb\n```');
    expect(db.createDocument).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ markdown: '说明 `\\n`\n\n```\na\\nb\n```' })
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
    // 版本权威在服务端：模型填写旧 version 被忽略，以最新读取版本为 expectedVersion
    expect(db.editDocument).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ expectedVersion: 2, ops: [{ action: 'delete', blockId: 3 }] })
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
    const actualSelection = await vi.importActual<
      typeof import('../../../../../core/chat/document/selection')
    >('../../../../../core/chat/document/selection');
    vi.doMock('../../../../../core/chat/document/selection', () => ({
      ...actualSelection,
      selectionOps: vi.fn()
    }));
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
      '选区模式下不能新建报告'
    );
    db.getDocument.mockResolvedValue({ ...meta, blocks: [block] });
    // 选区已对齐覆盖块 3：允许 delete/replace；范围外的块拒绝。
    expect((await run({ op: 'replace', block: 2 }, 'x', selectedProps)).error).toContain(
      '仅允许修改选中范围'
    );
    db.editDocument.mockResolvedValue({
      ...update(3),
      changes: [{ action: 'delete', blockId: 3 }]
    });
    // 部分选区（仅覆盖块 3 的前 2 字）不允许整块删除；完整覆盖才允许。
    expect((await run({ op: 'delete', block: 3 }, '', selectedProps)).ok).toBe(false);
    const fullProps = {
      ...selectedProps,
      documentContext: {
        ...(selectedProps as any).documentContext,
        selection: {
          startBlockId: 3,
          endBlockId: 3,
          startOffset: 0,
          endOffset: block.markdown.length,
          text: block.markdown
        }
      }
    } as any;
    expect((await run({ op: 'delete', block: 3 }, '', fullProps)).ok).toBe(true);
    db.editDocument.mockClear();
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

describe('prepareDocumentTagProposal：修订建议构造（dry-run）', () => {
  const baseline = {
    docId: 'A',
    title: '报告',
    version: 2,
    blocks: [
      { blockId: 3, type: 'paragraph', markdown: '原文一' },
      { blockId: 5, type: 'paragraph', markdown: '原文二' }
    ],
    blockSeq: 5
  };
  const prepare = (
    attrs: Record<string, unknown>,
    markdown = '正文',
    extra: Record<string, unknown> = {}
  ) =>
    prepareDocumentTagProposal({
      workflowProps: props,
      attrs: attrs as any,
      markdown,
      requestId: '["turn1","doc:0"]',
      defaultDocId: 'A',
      baseline,
      ...extra
    });
  const selection = {
    startBlockId: 3,
    endBlockId: 5,
    startOffset: 0,
    endOffset: 3,
    text: '原文一\n\n原文二'
  };
  const selectedProps = {
    ...props,
    documentContext: { enabled: true, ...meta, selection }
  } as unknown as ChatDispatchProps;

  beforeEach(async () => {
    vi.resetAllMocks();
    // 还原真实 selectionOps（本文件前序用例用过 vi.doMock）
    const actualSelection = await vi.importActual<
      typeof import('../../../../../core/chat/document/selection')
    >('../../../../../core/chat/document/selection');
    vi.doMock('../../../../../core/chat/document/selection', () => actualSelection);
  });

  it('replace：单 op，before 为原块，after 为试算新块（支持多段），不写库', async () => {
    const res = await prepare({ op: 'replace', block: 3, version: 2 }, '新内容');
    expect(res).toEqual({
      ok: true,
      proposal: {
        docId: 'A',
        title: '报告',
        baseVersion: 2,
        action: 'replace',
        ops: [{ action: 'replace', blockId: 3, markdown: '新内容' }],
        before: [{ blockId: 3, type: 'paragraph', markdown: '原文一' }],
        after: [{ type: 'paragraph', markdown: '新内容' }],
        selection: null
      },
      receipt: '已生成替换第 3 段的修订建议（基于 v2，待用户接受）',
      comment: '<!-- doc:proposal op=replace doc=A block=3 baseVersion=2 -->'
    });
    expect(db.getFullDocument).not.toHaveBeenCalled();
    expect(db.editDocument).not.toHaveBeenCalled();

    const multi = await prepare({ op: 'replace', block: 5 }, '新一\n\n新二');
    expect(multi.ok && multi.proposal.after).toEqual([
      { type: 'paragraph', markdown: '新一' },
      { type: 'paragraph', markdown: '新二' }
    ]);
    expect(multi.ok && multi.proposal.ops).toEqual([
      { action: 'replace', blockId: 5, markdown: '新一\n\n新二' }
    ]);
  });

  it('delete：单 delete op，after 为空', async () => {
    const res = await prepare({ op: 'delete', block: 5, doc: 'A' }, '');
    expect(res).toEqual({
      ok: true,
      proposal: {
        docId: 'A',
        title: '报告',
        baseVersion: 2,
        action: 'delete',
        ops: [{ action: 'delete', blockId: 5 }],
        before: [{ blockId: 5, type: 'paragraph', markdown: '原文二' }],
        after: [],
        selection: null
      },
      receipt: '已生成删除第 5 段的修订建议（基于 v2，待用户接受）',
      comment: '<!-- doc:proposal op=delete doc=A block=5 baseVersion=2 -->'
    });
  });

  it('insert：after=end 解析最后块/0，after 为新增块，before 为空', async () => {
    const end = await prepare({ op: 'insert', after: 'end' }, '追加');
    expect(end).toMatchObject({
      ok: true,
      proposal: {
        ops: [{ action: 'insert', blockId: 5, markdown: '追加' }],
        before: [],
        after: [{ type: 'paragraph', markdown: '追加' }],
        selection: null
      },
      receipt: '已生成追加到文末的修订建议（基于 v2，待用户接受）',
      comment: '<!-- doc:proposal op=insert doc=A block= baseVersion=2 -->'
    });

    const start = await prepare({ op: 'insert', after: 0 }, '开头');
    expect(start).toMatchObject({
      ok: true,
      proposal: {
        ops: [{ action: 'insert', blockId: 0, markdown: '开头' }],
        before: [],
        after: [{ type: 'paragraph', markdown: '开头' }]
      },
      receipt: '已生成在第 0 段后插入的修订建议（基于 v2，待用户接受）'
    });

    const afterBlock = await prepare({ op: 'insert', after: 3 }, '两段一\n\n两段二');
    expect(afterBlock).toMatchObject({
      ok: true,
      proposal: {
        ops: [{ action: 'insert', blockId: 3, markdown: '两段一\n\n两段二' }],
        after: [
          { type: 'paragraph', markdown: '两段一' },
          { type: 'paragraph', markdown: '两段二' }
        ]
      }
    });

    const empty = await prepare({ op: 'insert', after: 0 }, '空文档', {
      baseline: { ...baseline, blocks: [], blockSeq: 0 }
    });
    expect(empty.ok && empty.proposal.ops).toEqual([
      { action: 'insert', blockId: 0, markdown: '空文档' }
    ]);
  });

  it('rewrite_selection：跨段选区生成 replace+delete 多 ops 并携带 selection', async () => {
    const res = await prepareDocumentTagProposal({
      workflowProps: selectedProps,
      attrs: { op: 'rewrite_selection' },
      markdown: '改写一\n\n改写二',
      requestId: '["turn1","doc:0"]',
      defaultDocId: 'A',
      baseline
    });
    expect(res).toEqual({
      ok: true,
      proposal: {
        docId: 'A',
        title: '报告',
        baseVersion: 2,
        action: 'rewrite_selection',
        ops: [
          { action: 'replace', blockId: 3, markdown: '改写一\n\n改写二' },
          { action: 'delete', blockId: 5 }
        ],
        before: [
          { blockId: 3, type: 'paragraph', markdown: '原文一' },
          { blockId: 5, type: 'paragraph', markdown: '原文二' }
        ],
        after: [
          { type: 'paragraph', markdown: '改写一' },
          { type: 'paragraph', markdown: '改写二' }
        ],
        selection
      },
      receipt: '已生成改写选中段落的修订建议（基于 v2，待用户接受）',
      comment: '<!-- doc:proposal op=rewrite_selection doc=A block=3 baseVersion=2 -->'
    });
    expect(db.getFullDocument).not.toHaveBeenCalled();
    expect(db.editDocument).not.toHaveBeenCalled();
  });

  it('未传 baseline 时读取完整文档，失败复用中文错误文案', async () => {
    db.getFullDocument.mockResolvedValue(baseline);
    const res = await prepare({ op: 'replace', block: 3 }, '新内容', { baseline: undefined });
    expect(res.ok).toBe(true);
    expect(db.getFullDocument).toHaveBeenCalledWith(
      { teamId: 'team', appId: 'app', chatId: 'chat', uid: 'user' },
      'A'
    );

    db.getFullDocument.mockRejectedValue(new Error('会话不存在或无权访问'));
    expect((await prepare({ op: 'delete', block: 3 }, '', { baseline: undefined })).error).toBe(
      '没有该文档的写入权限'
    );
    expect((await prepare({ op: 'delete', block: 99 }, '')).error).toBe(
      '目标段落不存在，请重新读取大纲'
    );
    // 模型带旧 version 不再被拒绝，基线固定取当前读取版本
    const stale = await prepare({ op: 'delete', block: 3, version: 1 }, '');
    expect(stale.ok).toBe(true);
    expect(stale.ok && stale.proposal.baseVersion).toBe(2);
    expect((await prepare({ op: 'replace', block: 3 }, '   ')).error).toBe('替换内容为空');
    expect(
      (await prepare({ op: 'replace', block: 3 }, 'x', { defaultDocId: undefined })).error
    ).toBe('未指定目标报告，请先用 doc_outline 查看文档');
    expect((await prepare({ op: 'create', title: 'T' }, 'x')).error).toBe('新建报告不支持修订建议');
    expect(
      (
        await prepare({ op: 'replace', block: 3 }, 'x', {
          workflowProps: { ...props, checkIsStopping: () => true }
        })
      ).error
    ).toBe('已停止写入');
  });

  it('选区门控复用 selectionCoversBlock：仅允许选区内完整段落', async () => {
    const partial = {
      startBlockId: 3,
      endBlockId: 3,
      startOffset: 0,
      endOffset: 2,
      text: '原文'
    };
    const partialProps = {
      ...props,
      documentContext: { enabled: true, ...meta, selection: partial }
    } as unknown as ChatDispatchProps;
    expect(
      (
        await prepareDocumentTagProposal({
          workflowProps: partialProps,
          attrs: { op: 'replace', block: 3 },
          markdown: '新',
          requestId: 'r',
          defaultDocId: 'A',
          baseline
        })
      ).error
    ).toContain('仅允许修改选中范围');
    expect(
      (
        await prepareDocumentTagProposal({
          workflowProps: partialProps,
          attrs: { op: 'replace', block: 5 },
          markdown: '新',
          requestId: 'r',
          defaultDocId: 'A',
          baseline
        })
      ).error
    ).toContain('仅允许修改选中范围');
    // 选区覆盖完整块 3 时可替换
    const full = await prepareDocumentTagProposal({
      workflowProps: selectedProps,
      attrs: { op: 'replace', block: 3 },
      markdown: '新',
      requestId: 'r',
      defaultDocId: 'A',
      baseline
    });
    expect(full.ok).toBe(true);
    // 缺少选区时 rewrite_selection 失败
    const noSelection = await prepareDocumentTagProposal({
      workflowProps: props,
      attrs: { op: 'rewrite_selection' },
      markdown: '新',
      requestId: 'r',
      defaultDocId: 'A',
      baseline
    });
    expect(noSelection.error).toBe('缺少有效选区');
  });
});

describe('批注门控（executeDocumentTag / prepareDocumentTagProposal 共用）', () => {
  const annotations = [{ id: 'a1', blockId: 5, anchorText: '原文二', note: '补充数据', order: 1 }];
  const annotationProps = {
    ...props,
    documentContext: { enabled: true, docId: 'A', version: 2, annotations }
  } as unknown as ChatDispatchProps;
  const baseline = {
    docId: 'A',
    title: '报告',
    version: 2,
    blocks: [
      { blockId: 3, type: 'paragraph', markdown: '原文一' },
      { blockId: 8, type: 'paragraph', markdown: '原文八' },
      { blockId: 5, type: 'paragraph', markdown: '原文二' }
    ],
    blockSeq: 8
  };
  const exec = (
    attrs: Record<string, unknown>,
    markdown = '正文',
    workflowProps = annotationProps
  ) =>
    executeDocumentTag({
      workflowProps,
      attrs: attrs as any,
      markdown,
      requestId: '["turn1","doc:0"]',
      defaultDocId: 'A'
    });
  const prepare = (attrs: Record<string, unknown>, markdown = '正文') =>
    prepareDocumentTagProposal({
      workflowProps: annotationProps,
      attrs: attrs as any,
      markdown,
      requestId: '["turn1","doc:0"]',
      defaultDocId: 'A',
      baseline
    });

  beforeEach(() => vi.resetAllMocks());

  it('executeDocumentTag：批注模式允许 create 与其他段落修改，仍禁 rewrite/其他文档', async () => {
    db.getDocument.mockResolvedValue(baseline);
    db.createDocument.mockResolvedValue({
      ...meta,
      docId: 'NEW',
      title: '新报告',
      version: 1,
      baseVersion: 0,
      changes: []
    });
    expect((await exec({ op: 'create', title: '新报告' }, '# 正文')).ok).toBe(true);
    expect((await exec({ op: 'rewrite_selection' }, 'x')).error).toBe('按批注修改时不支持选区改写');
    expect((await exec({ op: 'replace', block: 5, doc: 'B' }, 'x')).error).toBe(
      '按批注修改时只能修改当前报告'
    );
    expect(db.createDocument).toHaveBeenCalledTimes(1);
    expect(db.editDocument).not.toHaveBeenCalled();

    db.editDocument.mockResolvedValue({ ...meta, version: 3, baseVersion: 2, changes: [] });
    // 用户可在批注之外要求删除/改写其他章节或在任意位置插入
    expect((await exec({ op: 'replace', block: 5 }, '新内容')).ok).toBe(true);
    expect((await exec({ op: 'replace', block: 3 }, '未批注段改写')).ok).toBe(true);
    expect((await exec({ op: 'delete', block: 3 }, '')).ok).toBe(true);
    expect((await exec({ op: 'insert', after: 8 }, '段前')).ok).toBe(true);
    expect((await exec({ op: 'insert', after: 5 }, '段后')).ok).toBe(true);
    expect((await exec({ op: 'insert', after: 0 }, '开头')).ok).toBe(true);
    expect(db.editDocument).toHaveBeenCalledTimes(6);

    // 文末追加不修改既有段落：最后一块未批注也允许 insert after=end（含连续追加）
    db.editDocument.mockClear();
    db.getDocument.mockResolvedValue({
      ...baseline,
      blocks: [
        { blockId: 3, type: 'paragraph', markdown: '原文一' },
        { blockId: 5, type: 'paragraph', markdown: '原文二' },
        { blockId: 9, type: 'paragraph', markdown: '尾段' }
      ]
    });
    expect((await exec({ op: 'insert', after: 'end' }, '追加一')).ok).toBe(true);
    expect((await exec({ op: 'insert', after: 'end' }, '追加二')).ok).toBe(true);
    expect(db.editDocument).toHaveBeenCalledTimes(2);
  });

  it('prepareDocumentTagProposal：同一套批注门控，允许未批注段落与任意位置插入', async () => {
    expect((await prepare({ op: 'create', title: 'T' }, 'x')).error).toBe('新建报告不支持修订建议');
    expect((await prepare({ op: 'rewrite_selection' }, 'x')).error).toBe(
      '按批注修改时不支持选区改写'
    );
    expect((await prepare({ op: 'replace', block: 5, doc: 'B' }, 'x')).error).toBe(
      '按批注修改时只能修改当前报告'
    );
    expect((await prepare({ op: 'replace', block: 5 }, '新内容')).ok).toBe(true);
    expect((await prepare({ op: 'replace', block: 3 }, '未批注改写')).ok).toBe(true);
    expect((await prepare({ op: 'insert', after: 3 }, '任意位置插入')).ok).toBe(true);
    expect(db.editDocument).not.toHaveBeenCalled();
  });
});

describe('读取摘要、快照与同轮写后读', () => {
  it('summarizeDocumentToolResponse 保留版本/块ID/短预览，去除长正文与占位句', () => {
    const long = '很长的正文'.repeat(50);
    const outline = summarizeDocumentToolResponse(
      'doc_outline',
      JSON.stringify({
        docId: 'A',
        title: '报告',
        version: 4,
        total: 2,
        blocks: [
          { blockId: 3, type: 'heading', level: 2, preview: '标题' },
          { blockId: 5, type: 'paragraph', preview: '摘要' }
        ]
      })
    );
    const parsed = JSON.parse(outline);
    expect(parsed).toMatchObject({ docId: 'A', version: 4, total: 2 });
    expect(parsed.blocks[0]).toMatchObject({ blockId: 3, type: 'heading', level: 2 });
    expect(outline).not.toContain('请重新读取');

    const read = JSON.parse(
      summarizeDocumentToolResponse(
        'doc_read',
        JSON.stringify({
          docId: 'A',
          title: '报告',
          version: 4,
          total: 1,
          pendingCommit: true,
          blocks: [{ blockId: 7, type: 'paragraph', markdown: long }]
        })
      )
    );
    expect(read.pendingCommit).toBe(true);
    expect(read.blocks[0].blockId).toBe(7);
    expect(read.blocks[0].preview.length).toBe(80);
    expect(JSON.stringify(read)).not.toContain(long);

    const list = JSON.parse(
      summarizeDocumentToolResponse(
        'doc_outline',
        JSON.stringify({ total: 1, documents: [{ docId: 'A', title: '报告', version: 4 }] })
      )
    );
    expect(list.documents[0]).toEqual({ docId: 'A', title: '报告', version: 4 });
  });

  it('buildDocumentSnapshotPrompt 注入权威版本、段落 ID 与短摘要', async () => {
    const prompt = await buildDocumentSnapshotPrompt({
      docId: 'A',
      title: '报告',
      version: 5,
      blocks: [
        { blockId: 3, type: 'heading', markdown: '## 标题内容' },
        { blockId: 5, type: 'paragraph', markdown: '第一段正文'.repeat(30) }
      ]
    });
    expect(prompt).toContain('version=5');
    expect(prompt).toContain('total=2');
    expect(prompt).toContain('#3 heading H2: ## 标题内容');
    expect(prompt).toContain('#5 paragraph:');
    expect(prompt).toContain('version 可省略');
  });

  it('runDocumentTool 同轮写后读优先返回批次工作副本与待提交版本', async () => {
    vi.resetAllMocks();
    const workingBlocks = [
      { blockId: 3, type: 'paragraph', markdown: '旧' },
      { blockId: 6, type: 'paragraph', markdown: '本轮新增' }
    ];
    const getWorkingDocument = vi.fn(() => ({
      title: '报告',
      version: 3,
      blocks: workingBlocks,
      pendingCommit: true
    }));
    const res = await runDocumentTool({
      workflowProps: props,
      name: 'doc_read',
      args: { docId: 'A' },
      callId: 'c1',
      getWorkingDocument
    });
    expect(db.getDocument).not.toHaveBeenCalled();
    const data = JSON.parse(res);
    expect(data.version).toBe(3);
    expect(data.pendingCommit).toBe(true);
    expect(data.blocks.map((b: any) => b.blockId)).toEqual([3, 6]);
    expect(data.blocks[1].markdown).toBe('本轮新增');
  });
});

describe('M6 文档快照上限', () => {
  it('块数超限时截断并提示用 doc_outline 分页，总长度受控', async () => {
    const blocks = Array.from({ length: 90 }, (_, i) => ({
      blockId: i + 1,
      type: 'paragraph',
      markdown: `内容${i + 1}-${'长'.repeat(70)}`
    }));
    const prompt = await buildDocumentSnapshotPrompt({
      docId: 'A',
      title: '长报告',
      version: 9,
      blocks
    });
    expect(prompt).toContain('version=9');
    expect(prompt).toContain('total=90');
    expect(prompt).toContain('已省略');
    expect(prompt).toContain('doc_outline 分页');
    const blockLines = prompt.split('\n').filter((line) => /^#\d+ /.test(line));
    expect(blockLines.length).toBeGreaterThan(0);
    expect(blockLines.length).toBeLessThanOrEqual(50);
    expect(prompt.length).toBeLessThanOrEqual(4500);
  });

  it('块数较少但字符数超限时同样按字符上限截断', async () => {
    const blocks = Array.from({ length: 60 }, (_, i) => ({
      blockId: i + 1,
      type: 'heading',
      markdown: `## 标题${i + 1} ${'题'.repeat(90)}`
    }));
    const prompt = await buildDocumentSnapshotPrompt({
      docId: 'A',
      title: '长报告',
      version: 3,
      blocks
    });
    expect(prompt.length).toBeLessThanOrEqual(4500);
    expect(prompt).toContain('doc_outline 分页');
  });
});

describe('横向页：page 操作与快照标注', () => {
  beforeEach(() => vi.resetAllMocks());

  it('page 标签只切换横向页标记，正文不变', async () => {
    db.getDocument.mockResolvedValue({
      docId: 'A',
      title: '报告',
      version: 2,
      blocks: [{ blockId: 3, type: 'paragraph', markdown: '旧' }],
      blockSeq: 3
    });
    db.editDocument.mockResolvedValue({
      docId: 'A',
      title: '报告',
      version: 3,
      baseVersion: 2,
      changes: [{ action: 'landscape', blockId: 3, landscape: true }]
    });
    const res = await executeDocumentTag({
      workflowProps: props,
      attrs: { op: 'page', block: 3, landscape: true },
      markdown: '',
      requestId: 'req',
      defaultDocId: 'A'
    });
    expect(res.ok).toBe(true);
    expect(db.editDocument.mock.calls[0][1]).toMatchObject({
      docId: 'A',
      expectedVersion: 2,
      ops: [{ action: 'landscape', blockId: 3, landscape: true }]
    });
    expect(res.receipt).toBe('已将第 3 段设为横向页（v3）');
    const back = await executeDocumentTag({
      workflowProps: props,
      attrs: { op: 'page', block: 3, landscape: false },
      markdown: '',
      requestId: 'req',
      defaultDocId: 'A'
    });
    expect(back.ok).toBe(true);
    expect(back.receipt).toBe('已将第 3 段设为纵向页（v3）');
    expect(db.editDocument.mock.calls[1][1].ops).toEqual([
      { action: 'landscape', blockId: 3, landscape: false }
    ]);
  });

  it('page 标签的目标段落不存在时不执行', async () => {
    db.getDocument.mockResolvedValue({
      docId: 'A',
      title: '报告',
      version: 2,
      blocks: [{ blockId: 3, type: 'paragraph', markdown: '旧' }]
    });
    const res = await executeDocumentTag({
      workflowProps: props,
      attrs: { op: 'page', block: 9, landscape: true },
      markdown: '',
      requestId: 'req',
      defaultDocId: 'A'
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('目标段落不存在');
    expect(db.editDocument).not.toHaveBeenCalled();
  });

  it('文档快照对横向页内容块标注 [横向]', async () => {
    const prompt = await buildDocumentSnapshotPrompt({
      docId: 'A',
      title: '报告',
      version: 2,
      blocks: [
        { blockId: 1, type: 'paragraph', markdown: '正文' },
        {
          blockId: 2,
          type: 'table',
          markdown: '| a | b |\n| --- | --- |\n| 1 | 2 |',
          landscape: true
        }
      ]
    });
    expect(prompt).toContain('#1 paragraph: 正文');
    expect(prompt).toContain('#2 table [横向]:');
  });

  it('修订建议模式不支持调整横向页', async () => {
    const res = await prepareDocumentTagProposal({
      workflowProps: props,
      attrs: { op: 'page', block: 3, landscape: true },
      markdown: '',
      requestId: 'req'
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('修订建议模式不支持调整横向页');
  });
});
