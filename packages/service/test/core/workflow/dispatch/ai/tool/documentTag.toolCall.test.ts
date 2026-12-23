import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const db = vi.hoisted(() => ({
  getDocument: vi.fn(),
  getFullDocument: vi.fn(),
  createDocument: vi.fn(),
  editDocument: vi.fn(),
  dryRunDocumentEdit: vi.fn()
}));
vi.mock('../../../../../../core/chat/document/controller', () => db);

const h = vi.hoisted(() => ({ chunks: [] as string[] }));
let agentCaptured: any;
vi.mock('@fastgpt/service/core/ai/llm/agentCall', () => ({
  runAgentCall: vi.fn(async (props: any) => {
    agentCaptured = props;
    for (const chunk of h.chunks) props.onStreaming({ text: chunk });
    const full = h.chunks.join('');
    return {
      requestIds: [],
      completeMessages: [
        ...(Array.isArray(props.messages) ? props.messages : []),
        { role: 'assistant', content: full }
      ],
      assistantMessages: [{ role: 'assistant', content: full }],
      inputTokens: 0,
      outputTokens: 0,
      llmTotalPoints: 0,
      compressInputTokens: 0,
      compressOutputTokens: 0,
      childrenUsages: [],
      finish_reason: 'stop'
    };
  })
}));
vi.mock('@fastgpt/service/core/ai/sandbox/toolCall', () => ({ callSandboxTool: vi.fn() }));

import { runToolCall } from '@fastgpt/service/core/workflow/dispatch/ai/tool/toolCall';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';

const emit = vi.fn();
const baseProps = (over: any = {}) =>
  ({
    messages: [{ role: 'user', content: '写报告' }],
    toolNodes: [],
    toolModel: { model: 'm', name: 'm', maxContext: 100000, toolChoice: true },
    runtimeNodes: [],
    runtimeNodesMap: new Map(),
    variableState: { toRuntimeRecord: () => ({}) },
    runtimeEdges: [],
    params: { isResponseAnswerText: true },
    checkIsStopping: () => false,
    requestOrigin: '',
    stream: true,
    externalProvider: {},
    workflowStreamResponse: emit,
    usagePush: vi.fn(),
    runningAppInfo: { id: 'app', teamId: 'team', tmbId: 'm', name: 'app' },
    uid: 'user',
    chatId: 'chat',
    responseChatItemId: 'turn1',
    histories: [],
    documentContext: { enabled: true },
    documentNode: { nodeId: 'doc1', name: '文档编辑', flowNodeType: 'documentEdit' },
    ...over
  }) as any;

const run = (chunks: string[], over?: any) => {
  h.chunks = chunks;
  return runToolCall(baseProps(over));
};

const events = (type: string) => emit.mock.calls.map((c) => c[0]).filter((e) => e.event === type);
const answerText = () =>
  events(SseResponseEventEnum.answer)
    .map((e) => e.data?.choices?.[0]?.delta?.content ?? '')
    .join('');

const fullDoc = () => ({
  docId: 'A',
  title: '报告',
  version: 2,
  blocks: [
    { blockId: 3, type: 'paragraph', markdown: '旧' },
    { blockId: 5, type: 'paragraph', markdown: '第二段' }
  ],
  blockSeq: 5
});

beforeEach(() => {
  vi.clearAllMocks();
  db.getDocument.mockResolvedValue({
    docId: 'A',
    title: '报告',
    version: 2,
    blocks: [{ blockId: 3, type: 'p', markdown: '旧' }]
  });
  db.getFullDocument.mockResolvedValue(fullDoc());
  db.dryRunDocumentEdit.mockImplementation(async (_scope: any, opts: any) => {
    const { applyDocBlockOps } = await import('@fastgpt/global/common/string/markdownBlocks');
    const base = opts.baselineDoc;
    if (base.version !== opts.expectedVersion)
      throw new Error('文档版本冲突，请重新读取文档后再编辑');
    const result = applyDocBlockOps(base, opts.ops);
    return { docId: opts.docId, title: base.title, version: base.version, ...result };
  });
  db.createDocument.mockResolvedValue({
    docId: 'A',
    title: '新报告',
    version: 1,
    baseVersion: 0,
    changes: []
  });
  db.editDocument.mockResolvedValue({
    docId: 'A',
    title: '报告',
    version: 3,
    baseVersion: 2,
    changes: [{ action: 'replace', block: { blockId: 3, type: 'p', markdown: '新' } }]
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('document tag stream', () => {
  it('新建：正文不进气泡，预览按增量发出，保存后转正并输出回执，历史不含正文', async () => {
    const res = await run([
      '好的，开始撰写。\n<doc op="create" title="新报告">',
      '第一段正文',
      '。\n第二段',
      '</doc>\n以上是初稿。'
    ]);
    // 预览：首片带 title，seq 连续，仅含标签体
    const drafts = events(SseResponseEventEnum.documentDraft);
    expect(drafts[0].data).toMatchObject({
      seq: 1,
      action: 'create',
      title: '新报告',
      text: '第一段正文'
    });
    expect(drafts.map((d) => d.data.text).join('')).toBe('第一段正文。\n第二段');
    // 转正：create 在建议模式下仍直接创建并发 documentUpdate，不发建议
    expect(events(SseResponseEventEnum.documentProposal)).toHaveLength(0);
    expect(events(SseResponseEventEnum.documentUpdate)[0].data).toMatchObject({
      docId: 'A',
      version: 1
    });
    expect(db.createDocument).toHaveBeenCalled();
    // 气泡：不含正文，含回执与前后说明
    const text = answerText();
    expect(text).toContain('好的，开始撰写。');
    expect(text).not.toContain('第一段正文');
    expect(text).toContain('已新建报告');
    // 历史：标签替换为回执与注释
    const history = JSON.stringify(res.completeMessages);
    expect(history).not.toContain('第一段正文');
    expect(history).toContain('已新建报告');
    expect(history).toContain('<!-- doc:');
    // 用户可见的助手正文只留回执，不含内部定位注释
    const visible = JSON.stringify(res.assistantResponses);
    expect(visible).toContain('已新建报告');
    expect(visible).not.toContain('<!-- doc:');
  });

  it('整段替换（DOCUMENT_TAG_REVIEW=on 建议模式）：只发修订建议，不写库不发更新；块不存在则失败且不发建议', async () => {
    vi.stubEnv('DOCUMENT_TAG_REVIEW', 'on');
    const ctx = { documentContext: { enabled: true, docId: 'A', version: 2 } };
    await run(['<doc op="replace" block="3" version="2">新段落</doc>'], ctx);
    const drafts = events(SseResponseEventEnum.documentDraft);
    expect(drafts[0].data).toMatchObject({
      action: 'replace',
      docId: 'A',
      baseVersion: 2,
      blockId: 3,
      text: '新段落'
    });
    const proposals = events(SseResponseEventEnum.documentProposal);
    expect(proposals).toHaveLength(1);
    expect(proposals[0].data).toMatchObject({
      proposalSetId: 'turn1:A:2',
      proposalId: 'turn1:doc:0',
      draftId: 'turn1:doc:0',
      docId: 'A',
      title: '报告',
      baseVersion: 2,
      order: 0,
      action: 'replace',
      ops: [{ action: 'replace', blockId: 3, markdown: '新段落' }],
      before: [{ blockId: 3, type: 'paragraph', markdown: '旧' }],
      after: [{ type: 'paragraph', markdown: '新段落' }],
      selection: null
    });
    expect(db.editDocument).not.toHaveBeenCalled();
    expect(db.createDocument).not.toHaveBeenCalled();
    expect(events(SseResponseEventEnum.documentUpdate)).toHaveLength(0);
    expect(answerText()).toContain('修订建议');
    expect(answerText()).toContain('待用户接受');

    emit.mockClear();
    db.dryRunDocumentEdit.mockClear();
    await run(['<doc op="replace" block="99">不存在</doc>'], ctx);
    expect(db.editDocument).not.toHaveBeenCalled();
    expect(db.dryRunDocumentEdit).not.toHaveBeenCalled();
    expect(events(SseResponseEventEnum.documentProposal)).toHaveLength(0);
    expect(events(SseResponseEventEnum.documentUpdate)).toHaveLength(0);
    expect(answerText()).toContain('文档写入失败');
  });

  it('默认（review off）：闭合直写并发送 documentUpdate', async () => {
    const ctx = { documentContext: { enabled: true, docId: 'A', version: 2 } };
    await run(['<doc op="replace" block="3" version="2">新段落</doc>'], ctx);
    expect(events(SseResponseEventEnum.documentProposal)).toHaveLength(0);
    expect(events(SseResponseEventEnum.documentUpdate)[0].data).toMatchObject({ version: 3 });
    expect(db.editDocument).toHaveBeenCalled();
    expect(db.dryRunDocumentEdit).toHaveBeenCalledTimes(1);

    emit.mockClear();
    db.editDocument.mockClear();
    await run(['<doc op="replace" block="99">不存在</doc>'], ctx);
    expect(db.editDocument).not.toHaveBeenCalled();
    expect(events(SseResponseEventEnum.documentUpdate)).toHaveLength(0);
    expect(answerText()).toContain('文档写入失败');
  });

  it('多标签批量：共享 proposalSetId/baseVersion 且 order 递增，不写库，历史不含建议正文', async () => {
    vi.stubEnv('DOCUMENT_TAG_REVIEW', 'on');
    const ctx = { documentContext: { enabled: true, docId: 'A', version: 2 } };
    const res = await run(
      [
        '<doc op="replace" block="3">改写旧段</doc>\n',
        '<doc op="insert" after="3">插入段</doc>\n',
        '<doc op="delete" block="5"></doc>'
      ],
      ctx
    );
    const proposals = events(SseResponseEventEnum.documentProposal).map((e) => e.data);
    expect(proposals).toHaveLength(3);
    expect(proposals.map((p) => p.proposalSetId)).toEqual(['turn1:A:2', 'turn1:A:2', 'turn1:A:2']);
    expect(proposals.map((p) => p.baseVersion)).toEqual([2, 2, 2]);
    expect(proposals.map((p) => p.order)).toEqual([0, 1, 2]);
    expect(proposals.map((p) => p.proposalId)).toEqual([
      'turn1:doc:0',
      'turn1:doc:1',
      'turn1:doc:2'
    ]);
    expect(proposals.map((p) => p.action)).toEqual(['replace', 'insert', 'delete']);
    expect(proposals[0]).toMatchObject({
      ops: [{ action: 'replace', blockId: 3, markdown: '改写旧段' }],
      before: [{ blockId: 3, type: 'paragraph', markdown: '旧' }],
      after: [{ type: 'paragraph', markdown: '改写旧段' }],
      selection: null
    });
    expect(proposals[1]).toMatchObject({
      ops: [{ action: 'insert', blockId: 3, markdown: '插入段' }],
      before: [],
      after: [{ type: 'paragraph', markdown: '插入段' }],
      selection: null
    });
    expect(proposals[2]).toMatchObject({
      ops: [{ action: 'delete', blockId: 5 }],
      before: [{ blockId: 5, type: 'paragraph', markdown: '第二段' }],
      after: [],
      selection: null
    });
    expect(db.editDocument).not.toHaveBeenCalled();
    expect(events(SseResponseEventEnum.documentUpdate)).toHaveLength(0);
    // 组合 dry-run 使用共同基线与累计 ops
    expect(db.dryRunDocumentEdit).toHaveBeenCalledTimes(3);
    expect(db.dryRunDocumentEdit.mock.calls[2][1]).toMatchObject({
      docId: 'A',
      expectedVersion: 2,
      ops: [
        { action: 'replace', blockId: 3, markdown: '改写旧段' },
        { action: 'insert', blockId: 3, markdown: '插入段' },
        { action: 'delete', blockId: 5 }
      ]
    });
    // 回执含修订建议；定位注释进入历史；历史不含建议正文
    const text = answerText();
    expect(text.match(/修订建议/g)?.length).toBe(3);
    expect(text).not.toContain('改写旧段');
    const history = JSON.stringify(res.completeMessages);
    expect(history).not.toContain('改写旧段');
    expect(history).not.toContain('插入段');
    expect(history).toContain('修订建议');
    expect(history).toContain('<!-- doc:proposal op=replace doc=A block=3 baseVersion=2 -->');
    expect(history).toContain('<!-- doc:proposal op=insert doc=A block= baseVersion=2 -->');
    expect(history).toContain('<!-- doc:proposal op=delete doc=A block=5 baseVersion=2 -->');
  });

  it('insert after=end 多段插入：after 取最后一块（空文档为 0），before 为空', async () => {
    vi.stubEnv('DOCUMENT_TAG_REVIEW', 'on');
    const ctx = { documentContext: { enabled: true, docId: 'A', version: 2 } };
    await run(['<doc op="insert" after="end">新增一\n\n新增二</doc>'], ctx);
    let proposal = events(SseResponseEventEnum.documentProposal)[0].data;
    expect(proposal).toMatchObject({
      action: 'insert',
      ops: [{ action: 'insert', blockId: 5, markdown: '新增一\n\n新增二' }],
      before: [],
      after: [
        { type: 'paragraph', markdown: '新增一' },
        { type: 'paragraph', markdown: '新增二' }
      ]
    });

    emit.mockClear();
    db.getFullDocument.mockResolvedValue({ ...fullDoc(), blocks: [], blockSeq: 0 });
    await run(['<doc op="insert" after="end">首段</doc>'], ctx);
    proposal = events(SseResponseEventEnum.documentProposal)[0].data;
    expect(proposal.ops).toEqual([{ action: 'insert', blockId: 0, markdown: '首段' }]);
    expect(proposal.before).toEqual([]);
    expect(proposal.after).toEqual([{ type: 'paragraph', markdown: '首段' }]);
  });

  it('rewrite_selection 跨段选区：一条建议多 ops，before/after 覆盖多段并携带 selection', async () => {
    vi.stubEnv('DOCUMENT_TAG_REVIEW', 'on');
    const selection = {
      startBlockId: 3,
      endBlockId: 4,
      startOffset: 0,
      endOffset: 3,
      text: '第一段\n\n第二段'
    };
    db.getFullDocument.mockResolvedValue({
      docId: 'A',
      title: '报告',
      version: 2,
      blocks: [
        { blockId: 3, type: 'paragraph', markdown: '第一段' },
        { blockId: 4, type: 'paragraph', markdown: '第二段' }
      ],
      blockSeq: 4
    });
    await run(['<doc op="rewrite_selection">改写一\n\n改写二</doc>'], {
      documentContext: { enabled: true, docId: 'A', version: 2, selection }
    });
    const proposals = events(SseResponseEventEnum.documentProposal);
    expect(proposals).toHaveLength(1);
    expect(proposals[0].data).toMatchObject({
      docId: 'A',
      baseVersion: 2,
      action: 'rewrite_selection',
      ops: [
        { action: 'replace', blockId: 3, markdown: '改写一\n\n改写二' },
        { action: 'delete', blockId: 4 }
      ],
      before: [
        { blockId: 3, type: 'paragraph', markdown: '第一段' },
        { blockId: 4, type: 'paragraph', markdown: '第二段' }
      ],
      after: [
        { type: 'paragraph', markdown: '改写一' },
        { type: 'paragraph', markdown: '改写二' }
      ],
      selection
    });
    expect(db.editDocument).not.toHaveBeenCalled();
    expect(events(SseResponseEventEnum.documentUpdate)).toHaveLength(0);
  });

  it('同块冲突：第二条失败但第一条建议保留', async () => {
    vi.stubEnv('DOCUMENT_TAG_REVIEW', 'on');
    const ctx = { documentContext: { enabled: true, docId: 'A', version: 2 } };
    await run(
      ['<doc op="replace" block="3">第一改</doc>\n', '<doc op="replace" block="3">第二改</doc>'],
      ctx
    );
    const proposals = events(SseResponseEventEnum.documentProposal);
    expect(proposals).toHaveLength(1);
    expect(proposals[0].data.ops).toEqual([{ action: 'replace', blockId: 3, markdown: '第一改' }]);
    expect(db.dryRunDocumentEdit).toHaveBeenCalledTimes(1);
    expect(answerText()).toContain('修订建议');
    expect(answerText()).toContain('文档写入失败');
    expect(answerText()).toContain('同一段落本轮已有修订建议');
  });

  it('attrs.version 与基线不一致：失败且不发建议', async () => {
    vi.stubEnv('DOCUMENT_TAG_REVIEW', 'on');
    await run(['<doc op="replace" block="3" version="1">新段落</doc>'], {
      documentContext: { enabled: true, docId: 'A', version: 2 }
    });
    expect(events(SseResponseEventEnum.documentProposal)).toHaveLength(0);
    expect(db.dryRunDocumentEdit).not.toHaveBeenCalled();
    expect(db.editDocument).not.toHaveBeenCalled();
    expect(answerText()).toContain('版本冲突');
  });

  it('create 后同轮修改默认以新建报告为目标', async () => {
    vi.stubEnv('DOCUMENT_TAG_REVIEW', 'on');
    db.createDocument.mockResolvedValue({
      docId: 'NEW',
      title: '新报告',
      version: 1,
      baseVersion: 0,
      changes: []
    });
    db.getFullDocument.mockResolvedValue({
      docId: 'NEW',
      title: '新报告',
      version: 1,
      blocks: [{ blockId: 1, type: 'paragraph', markdown: '首段' }],
      blockSeq: 1
    });
    await run([
      '<doc op="create" title="新报告">首段</doc>\n',
      '<doc op="replace" block="1">改首段</doc>'
    ]);
    expect(events(SseResponseEventEnum.documentUpdate)[0].data).toMatchObject({
      docId: 'NEW',
      version: 1
    });
    const proposal = events(SseResponseEventEnum.documentProposal)[0].data;
    expect(proposal).toMatchObject({
      proposalSetId: 'turn1:NEW:1',
      docId: 'NEW',
      baseVersion: 1,
      action: 'replace',
      ops: [{ action: 'replace', blockId: 1, markdown: '改首段' }]
    });
  });

  it('默认直写（review off）：同轮多标签合并为一次写入，版本只 +1 且预览共享草稿', async () => {
    let version = 2;
    const edits: any[] = [];
    db.getFullDocument.mockImplementation(async () => ({
      docId: 'A',
      title: '报告',
      version,
      blocks: [
        { blockId: 3, type: 'paragraph', markdown: '旧' },
        { blockId: 5, type: 'paragraph', markdown: '第二段' }
      ],
      blockSeq: 5
    }));
    db.editDocument.mockImplementation(async (_scope: any, opts: any) => {
      const baseVersion = version;
      edits.push(opts);
      version += 1;
      return { docId: opts.docId, title: '报告', version, baseVersion, changes: [] };
    });
    const ctx = { documentContext: { enabled: true, docId: 'A', version: 2 } };
    await run(
      [
        '<doc op="replace" block="3">新段落</doc>\n',
        '<doc op="insert" after="3">插入段</doc>\n',
        '<doc op="delete" block="5"></doc>'
      ],
      ctx
    );
    expect(events(SseResponseEventEnum.documentProposal)).toHaveLength(0);
    expect(db.dryRunDocumentEdit).toHaveBeenCalledTimes(3);
    const updates = events(SseResponseEventEnum.documentUpdate).map((e) => e.data);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      docId: 'A',
      version: 3,
      baseVersion: 2,
      draftId: 'turn1:doc:A'
    });
    expect(db.editDocument).toHaveBeenCalledTimes(1);
    expect(edits[0].expectedVersion).toBe(2);
    expect(edits[0].ops).toEqual([
      { action: 'replace', blockId: 3, markdown: '新段落' },
      { action: 'insert', blockId: 3, markdown: '插入段' },
      { action: 'delete', blockId: 5 }
    ]);
    // 流式预览共享同一草稿：opIndex 递增，后续标签在同一 baseVersion 上预览
    const drafts = events(SseResponseEventEnum.documentDraft).map((e) => e.data);
    expect(new Set(drafts.map((d) => d.draftId))).toEqual(new Set(['turn1:doc:A']));
    expect([...new Set(drafts.map((d) => d.opIndex))]).toEqual([0, 1]);
    expect(drafts.every((d) => d.baseVersion === 2)).toBe(true);
    expect(drafts.find((d) => d.opIndex === 1)).toMatchObject({ insertBlockId: 6 });
    expect(answerText()).toContain('已替换第 3 段（v3）');
    expect(answerText()).toContain('已在第 3 段后插入（v3）');
    expect(answerText()).toContain('已删除第 5 段（v3）');
  });

  it('默认直写：rewrite_selection 直接写入选区并发送 documentUpdate', async () => {
    const selection = { startBlockId: 3, endBlockId: 3, startOffset: 0, endOffset: 1, text: '旧' };
    db.getFullDocument.mockResolvedValue({
      docId: 'A',
      title: '报告',
      version: 2,
      blocks: [{ blockId: 3, type: 'paragraph', markdown: '旧' }],
      blockSeq: 3
    });
    db.editDocument.mockImplementation(async (_scope: any, opts: any) => ({
      docId: opts.docId,
      title: '报告',
      version: opts.expectedVersion + 1,
      baseVersion: opts.expectedVersion,
      changes: []
    }));
    await run(['<doc op="rewrite_selection">新</doc>'], {
      documentContext: { enabled: true, docId: 'A', version: 2, selection }
    });
    expect(events(SseResponseEventEnum.documentProposal)).toHaveLength(0);
    expect(events(SseResponseEventEnum.documentUpdate)[0].data).toMatchObject({ version: 3 });
    expect(db.editDocument).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        docId: 'A',
        expectedVersion: 2,
        ops: [{ action: 'replace', blockId: 3, markdown: '新' }]
      })
    );
  });

  it('未闭合标签：丢弃正文并提示未保存；无标签时文本原样透传', async () => {
    await run(['<doc op="create" title="未完成">写到一半']);
    expect(db.createDocument).not.toHaveBeenCalled();
    expect(answerText()).toContain('未保存');

    emit.mockClear();
    await run(['普通回复 <docx 不是标签> 结束']);
    expect(answerText()).toBe('普通回复 <docx 不是标签> 结束');
    expect(events(SseResponseEventEnum.documentDraft)).toHaveLength(0);
  });

  describe('批注模式门控', () => {
    const annotations = [
      { id: 'a1', blockId: 5, anchorText: '第二段', note: '补充数据依据', order: 1 }
    ];
    const ctx = {
      documentContext: { enabled: true, docId: 'A', version: 2, annotations }
    };
    const editOk = () =>
      db.editDocument.mockImplementation(async (_scope: any, opts: any) => ({
        docId: opts.docId,
        title: '报告',
        version: opts.expectedVersion + 1,
        baseVersion: opts.expectedVersion,
        changes: []
      }));

    it('允许修改批注块，以及在批注块前后/文末插入', async () => {
      db.getFullDocument.mockResolvedValue(fullDoc());
      editOk();
      for (const tags of [
        ['<doc op="replace" block="5">改批注段</doc>'],
        ['<doc op="delete" block="5"></doc>'],
        ['<doc op="insert" after="5">段后插入</doc>'],
        ['<doc op="insert" after="3">段前插入</doc>'],
        ['<doc op="insert" after="end">文末插入</doc>'],
        ['<doc op="replace" block="3">改未批注段</doc>'],
        ['<doc op="delete" block="3"></doc>'],
        ['<doc op="insert" after="0">开头插入</doc>']
      ]) {
        emit.mockClear();
        db.editDocument.mockClear();
        await run(tags, ctx);
        expect(events(SseResponseEventEnum.documentProposal)).toHaveLength(0);
        expect(events(SseResponseEventEnum.documentUpdate)).toHaveLength(1);
        expect(db.editDocument).toHaveBeenCalledTimes(1);
      }
    });

    it('仍拒绝 rewrite_selection 与其他文档，且不发预览', async () => {
      db.getFullDocument.mockResolvedValue(fullDoc());
      const cases: [string, string][] = [
        ['<doc op="rewrite_selection">改写</doc>', '按批注修改时不支持选区改写'],
        ['<doc op="replace" block="5" doc="B">改</doc>', '按批注修改时只能修改当前报告']
      ];
      for (const [tag, error] of cases) {
        emit.mockClear();
        db.editDocument.mockClear();
        db.createDocument.mockClear();
        await run([tag], ctx);
        expect(events(SseResponseEventEnum.documentDraft)).toHaveLength(0);
        expect(events(SseResponseEventEnum.documentUpdate)).toHaveLength(0);
        expect(db.editDocument).not.toHaveBeenCalled();
        expect(db.createDocument).not.toHaveBeenCalled();
        expect(answerText()).toContain(error);
      }
      // 批注同时要求文末追加：最后一块未被批注也允许连续 append，整轮合并为一次写入
      emit.mockClear();
      db.editDocument.mockClear();
      editOk();
      db.getFullDocument.mockResolvedValue({
        ...fullDoc(),
        blocks: [
          { blockId: 3, type: 'paragraph', markdown: '旧' },
          { blockId: 5, type: 'paragraph', markdown: '第二段' },
          { blockId: 9, type: 'paragraph', markdown: '尾段' }
        ],
        blockSeq: 9
      });
      await run(
        ['<doc op="insert" after="end">追加一</doc>', '<doc op="insert" after="end">追加二</doc>'],
        ctx
      );
      expect(events(SseResponseEventEnum.documentUpdate)).toHaveLength(1);
      expect(db.editDocument).toHaveBeenCalledTimes(1);
      expect(db.editDocument.mock.calls[0][1].ops).toEqual([
        { action: 'insert', blockId: 9, markdown: '追加一' },
        { action: 'insert', blockId: 10, markdown: '追加二' }
      ]);
      // 连续同类操作合并为一条回执，不重复刷屏
      expect(answerText().match(/已追加到文末/g)).toHaveLength(1);
      expect(answerText()).toContain('已追加到文末 2 段（v3）');
      expect(answerText()).not.toContain('仅允许在批注段落附近插入');
    });

    it('批注块为第一块时允许 after=0 段前插入', async () => {
      db.getFullDocument.mockResolvedValue({
        ...fullDoc(),
        blocks: [
          { blockId: 3, type: 'paragraph', markdown: '旧' },
          { blockId: 5, type: 'paragraph', markdown: '第二段' }
        ]
      });
      editOk();
      await run(['<doc op="insert" after="0">开头插入</doc>'], {
        documentContext: {
          enabled: true,
          docId: 'A',
          version: 2,
          annotations: [{ id: 'a1', blockId: 3, anchorText: '旧', note: '补充', order: 1 }]
        }
      });
      expect(events(SseResponseEventEnum.documentUpdate)).toHaveLength(1);
      expect(db.editDocument).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ ops: [{ action: 'insert', blockId: 0, markdown: '开头插入' }] })
      );
    });

    it('批注模式允许按用户要求 create 新建报告并发出预览', async () => {
      db.createDocument.mockResolvedValue({
        docId: 'NEW',
        title: '新报告',
        version: 1,
        baseVersion: 0,
        changes: []
      });
      await run(['<doc op="create" title="新报告">正文</doc>'], ctx);
      expect(events(SseResponseEventEnum.documentUpdate)[0].data).toMatchObject({
        docId: 'NEW',
        version: 1
      });
      expect(db.createDocument).toHaveBeenCalled();
      expect(events(SseResponseEventEnum.documentDraft)[0].data).toMatchObject({
        action: 'create',
        title: '新报告',
        text: '正文'
      });
      expect(answerText()).not.toContain('按批注修改时不能新建报告');
    });

    it('模型直接输出定位注释而不是 <doc> 标签时：不写库并提示未修改，可见正文无注释', async () => {
      db.getFullDocument.mockResolvedValue(fullDoc());
      const res = await run(
        [
          '<!-- doc:replace doc=A block=3 -->\n改后的段落\n\n',
          '<!-- doc:replace doc=A block=5 -->\n另一段'
        ],
        ctx
      );
      expect(db.editDocument).not.toHaveBeenCalled();
      expect(events(SseResponseEventEnum.documentUpdate)).toHaveLength(0);
      expect(answerText()).toContain('文档写入未执行');
      const visible = JSON.stringify(res.assistantResponses);
      expect(visible).not.toContain('<!-- doc:');
      expect(visible).toContain('改后的段落');
      expect(visible).toContain('文档写入未执行');
    });

    it('模型历史中的旧定位注释不会进入本轮请求上下文', async () => {
      const res = await run(['<doc op="replace" block="5">改批注段</doc>'], {
        ...ctx,
        messages: [
          {
            role: 'assistant',
            content: '已替换第 3 段（v2）\n\n<!-- doc:replace doc=A block=3 version=2 -->'
          },
          { role: 'user', content: '再改一次' }
        ]
      });
      expect(res.toolDispatchFlowResponses).toBeDefined();
      const history = JSON.stringify(agentCaptured.body?.messages || agentCaptured.messages || []);
      expect(history).not.toContain('<!-- doc:');
      expect(history).toContain('已替换第 3 段');
    });

    it('review=on 时批注门控同样生效但走修订建议', async () => {
      vi.stubEnv('DOCUMENT_TAG_REVIEW', 'on');
      db.getFullDocument.mockResolvedValue(fullDoc());
      db.dryRunDocumentEdit.mockImplementation(async (_scope: any, opts: any) => ({
        docId: opts.docId,
        title: '报告',
        version: opts.expectedVersion,
        changes: [{ action: 'replace', block: { blockId: 5, type: 'paragraph', markdown: '新' } }]
      }));
      await run(['<doc op="rewrite_selection">改写</doc>'], ctx);
      expect(events(SseResponseEventEnum.documentProposal)).toHaveLength(0);
      expect(answerText()).toContain('按批注修改时不支持选区改写');
      emit.mockClear();
      await run(['<doc op="replace" block="3">改未批注段</doc>'], ctx);
      expect(events(SseResponseEventEnum.documentProposal)).toHaveLength(1);
      emit.mockClear();
      await run(['<doc op="replace" block="5">改批注段</doc>'], ctx);
      expect(events(SseResponseEventEnum.documentProposal)).toHaveLength(1);
    });
  });
});
