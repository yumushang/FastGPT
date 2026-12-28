import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const db = vi.hoisted(() => ({
  getDocument: vi.fn(),
  getFullDocument: vi.fn(),
  createDocument: vi.fn(),
  editDocument: vi.fn(),
  dryRunDocumentEdit: vi.fn(),
  listDocuments: vi.fn()
}));
vi.mock('../../../../../../core/chat/document/controller', () => db);

const h = vi.hoisted(() => ({
  chunks: [] as string[],
  runs: [] as { chunks?: string[]; finish_reason?: string }[],
  runIndex: 0,
  finalChunks: null as string[] | null,
  finalizeToolCall: null as null | { id: string; name: string; args?: string },
  finalizeHandleResult: null as any,
  finalizeError: null as Error | null,
  finalizeHallucinatedToolCallId: null as string | null,
  continuationFollowupExplanation: null as string | null,
  snapshots: [] as any[],
  custom: null as null | ((props: any) => Promise<any>)
}));
let agentCaptured: any;
vi.mock('@fastgpt/service/core/ai/llm/agentCall', () => ({
  runAgentCall: vi.fn(async (props: any) => {
    agentCaptured = props;
    h.snapshots.push(props);
    const inputMessages = props.body?.messages ?? props.messages ?? [];
    const isWriteContinuation = inputMessages.some(
      (m: any) =>
        m.role === 'user' &&
        typeof m.content === 'string' &&
        m.content.startsWith('【文档写入结果】')
    );
    const isTruncationContinuation = inputMessages.some(
      (m: any) =>
        m.role === 'user' && typeof m.content === 'string' && m.content.includes('【文档续写】')
    );
    if (isWriteContinuation) {
      // 写入结果续轮：默认空答复，可注入 finalChunks 模拟模型消费结果后的最终答复
      if (h.finalizeToolCall) {
        const call = {
          id: h.finalizeToolCall.id,
          type: 'function' as const,
          function: { name: h.finalizeToolCall.name, arguments: h.finalizeToolCall.args ?? '{}' }
        };
        props.onToolCall({ call });
        props.onToolParam({ tool: call, params: '{}' });
        h.finalizeHandleResult = await props.handleToolResponse({ call, messages: inputMessages });
      }
      const chunks = h.finalChunks ?? [];
      for (const chunk of chunks) props.onStreaming({ text: chunk });
      const full = chunks.join('');
      if (h.finalizeError) {
        return {
          requestIds: [],
          error: h.finalizeError,
          completeMessages: inputMessages,
          assistantMessages: [],
          inputTokens: 0,
          outputTokens: 0,
          llmTotalPoints: 0,
          compressInputTokens: 0,
          compressOutputTokens: 0,
          childrenUsages: [],
          finish_reason: 'stop'
        };
      }
      if (h.finalizeHallucinatedToolCallId) {
        const callId = h.finalizeHallucinatedToolCallId;
        const assistantMessage = {
          role: 'assistant' as const,
          content: full,
          tool_calls: [
            {
              id: callId,
              type: 'function' as const,
              function: { name: 'danger_tool', arguments: '{}' }
            }
          ]
        };
        const toolMessage = { role: 'tool' as const, tool_call_id: callId, content: 'boom' };
        return {
          requestIds: [],
          completeMessages: [...inputMessages, assistantMessage, toolMessage],
          assistantMessages: [assistantMessage, toolMessage],
          inputTokens: 0,
          outputTokens: 0,
          llmTotalPoints: 0,
          compressInputTokens: 0,
          compressOutputTokens: 0,
          childrenUsages: [],
          finish_reason: 'stop'
        };
      }
      const assistantMessage = { role: 'assistant' as const, content: full };
      return {
        requestIds: [],
        completeMessages: [...inputMessages, assistantMessage],
        assistantMessages: [assistantMessage],
        inputTokens: 0,
        outputTokens: 0,
        llmTotalPoints: 0,
        compressInputTokens: 0,
        compressOutputTokens: 0,
        childrenUsages: [],
        finish_reason: 'stop'
      };
    }
    if (h.custom && !isTruncationContinuation) return h.custom(props);
    let chunks = h.chunks;
    let finish_reason = 'stop';
    if (h.runs.length) {
      const run = h.runs[h.runIndex];
      h.runIndex++;
      chunks = run?.chunks ?? [];
      finish_reason = run?.finish_reason ?? 'stop';
    } else if (h.runIndex > 0) {
      chunks = [];
    }
    for (const chunk of chunks) props.onStreaming({ text: chunk });
    const full = chunks.join('');
    if (isTruncationContinuation && h.continuationFollowupExplanation) {
      const call = {
        id: 'cont-tool-1',
        type: 'function' as const,
        function: { name: 'doc_outline', arguments: '{"docId":"A"}' }
      };
      const assistantToolMessage = {
        role: 'assistant' as const,
        content: full,
        tool_calls: [call]
      };
      const handled = await props.handleToolResponse({
        call,
        messages: inputMessages
      });
      const toolMessage = {
        role: 'tool' as const,
        tool_call_id: call.id,
        content: handled.response
      };
      const explanation = h.continuationFollowupExplanation;
      props.onStreaming({ text: explanation });
      const followMessage = { role: 'assistant' as const, content: explanation };
      return {
        requestIds: [],
        completeMessages: [...inputMessages, assistantToolMessage, toolMessage, followMessage],
        assistantMessages: [assistantToolMessage, toolMessage, followMessage],
        inputTokens: 0,
        outputTokens: 0,
        llmTotalPoints: 0,
        compressInputTokens: 0,
        compressOutputTokens: 0,
        childrenUsages: [],
        finish_reason
      };
    }
    const assistantMessage = { role: 'assistant' as const, content: full };
    return {
      requestIds: [],
      completeMessages: [...inputMessages, assistantMessage],
      assistantMessages: [assistantMessage],
      inputTokens: 0,
      outputTokens: 0,
      llmTotalPoints: 0,
      compressInputTokens: 0,
      compressOutputTokens: 0,
      childrenUsages: [],
      finish_reason
    };
  })
}));
vi.mock('@fastgpt/service/core/ai/sandbox/toolCall', () => ({ callSandboxTool: vi.fn() }));

import { runToolCall } from '@fastgpt/service/core/workflow/dispatch/ai/tool/toolCall';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { chats2GPTMessages } from '@fastgpt/global/core/chat/adapt';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';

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
  h.runs = [];
  h.runIndex = 0;
  h.finalChunks = null;
  h.custom = null;
  h.snapshots = [];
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
  // 正文保留标签默认开启；原有用例验证的是不保留标签时的输出，这里显式关闭，
  // 开启后的行为在“正文保留标签与模型历史裁剪”中单独覆盖
  vi.stubEnv('DOCUMENT_TAG_INLINE', 'off');
  h.custom = null;
  h.runs = [];
  h.runIndex = 0;
  h.finalChunks = null;
  h.finalizeToolCall = null;
  h.finalizeHandleResult = null;
  h.finalizeError = null;
  h.finalizeHallucinatedToolCallId = null;
  h.continuationFollowupExplanation = null;
  h.snapshots = [];
  h.chunks = [];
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
    // 气泡：保留主轮非回执说明与服务端回执，不含正文
    const text = answerText();
    expect(text).toContain('好的，开始撰写。');
    expect(text).toContain('以上是初稿。');
    expect(text).not.toContain('第一段正文');
    expect(text).toContain('已新建报告');
    // L-2：流式顺序为 主轮前置说明 -> 服务端回执 -> 尾注，与落库顺序一致
    expect(text.indexOf('好的，开始撰写。')).toBeLessThan(text.indexOf('已新建报告'));
    expect(text.indexOf('已新建报告')).toBeLessThan(text.indexOf('以上是初稿。'));
    // 历史：标签替换为服务端回执与注释，正文不落库
    const history = JSON.stringify(res.completeMessages);
    expect(history).not.toContain('第一段正文');
    expect(history).toContain('已新建报告');
    expect(history).toContain('<!-- doc:');
    expect(history).toContain('好的，开始撰写。');
    // 用户可见的助手正文保留说明与回执，不含内部定位注释
    const visible = JSON.stringify(res.assistantResponses);
    expect(visible).toContain('已新建报告');
    expect(visible).toContain('好的，开始撰写。');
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

  it('attrs.version 为旧版本：忽略模型版本，仍按本轮基线生成建议', async () => {
    vi.stubEnv('DOCUMENT_TAG_REVIEW', 'on');
    await run(['<doc op="replace" block="3" version="1">新段落</doc>'], {
      documentContext: { enabled: true, docId: 'A', version: 2 }
    });
    const proposals = events(SseResponseEventEnum.documentProposal);
    expect(proposals).toHaveLength(1);
    expect(proposals[0].data).toMatchObject({ baseVersion: 2 });
    expect(db.dryRunDocumentEdit).toHaveBeenCalledTimes(1);
    expect(db.editDocument).not.toHaveBeenCalled();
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

    it('模型历史中的服务端回执与旧定位注释不会进入本轮请求上下文', async () => {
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
      expect(history).not.toContain('已替换第 3 段');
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

describe('文档写入可靠性（P0-0/P0-1/P0-2/P0-3/P1-1）', () => {
  const readToolResult = (snapshot: any) => {
    const messages = snapshot.body?.messages ?? [];
    const resultMessage = [...messages]
      .reverse()
      .find(
        (m: any) =>
          m.role === 'user' &&
          typeof m.content === 'string' &&
          m.content.startsWith('【文档写入结果】')
      );
    if (!resultMessage) return undefined;
    const line = resultMessage.content.split('\n')[0].replace('【文档写入结果】', '');
    return JSON.parse(line);
  };
  const directRun = async (over: any = {}) => {
    h.chunks = [];
    h.runIndex = 0;
    h.snapshots = [];
    return runToolCall(baseProps(over));
  };

  it('P0-1 每轮注入服务端文档快照：版本/块ID以服务端为准，不依赖历史记忆', async () => {
    const first = await run(['普通回复'], {
      documentContext: { enabled: true, docId: 'A', version: 99 }
    });
    const system = (h.snapshots[0].body.messages as any[]).find((m) => m.role === 'system');
    expect(system.content).toContain('【当前文档快照】');
    expect(system.content).toContain('version=2');
    expect(system.content).toContain('#3');
    expect(system.content).not.toContain('version=99');
    // 第二轮带上上一轮消息（含历史）仍重新注入真实快照
    await run(['继续'], {
      documentContext: { enabled: true, docId: 'A', version: 99 },
      messages: first.completeMessages
    });
    const secondSystem = (h.snapshots[0].body.messages as any[]).find((m) => m.role === 'system');
    expect(secondSystem.content).toContain('version=2');
    expect(secondSystem.content).toContain('#3');
  });

  it('P0-1 读取结果落库为结构化摘要：保留版本/块ID/预览，不再出现“请重新读取”', async () => {
    const call = {
      id: 'read1',
      type: 'function',
      function: { name: 'doc_outline', arguments: '{"docId":"A"}' }
    };
    let rawResponse = '';
    h.custom = async (props: any) => {
      const messages = props.body.messages;
      const handled = await props.handleToolResponse({ call, messages });
      rawResponse = handled.response;
      return {
        requestIds: [],
        completeMessages: [
          ...messages,
          { role: 'assistant', content: '先看大纲' },
          { role: 'tool', tool_call_id: 'read1', content: handled.response }
        ],
        assistantMessages: [
          { role: 'assistant', content: '先看大纲' },
          { role: 'tool', tool_call_id: 'read1', content: handled.response }
        ],
        inputTokens: 0,
        outputTokens: 0,
        llmTotalPoints: 0,
        childrenUsages: [],
        finish_reason: 'stop'
      };
    };
    const res = await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    expect(JSON.parse(rawResponse).version).toBe(2);
    const history = JSON.stringify(res.completeMessages);
    expect(history).not.toContain('请重新读取');
    const toolMessage = (res.completeMessages as any[]).find(
      (message) => message.role === 'tool' && message.tool_call_id === 'read1'
    );
    expect(JSON.parse(toolMessage.content)).toMatchObject({
      docId: 'A',
      version: 2,
      total: 1,
      blocks: [{ blockId: 3, type: 'p', preview: '旧' }]
    });
  });

  it('P0-1 同轮标签写后读：doc_read 看到工作副本新块号与待提交版本', async () => {
    let readResponse = '';
    const call = {
      id: 'read2',
      type: 'function',
      function: { name: 'doc_read', arguments: '{"docId":"A"}' }
    };
    h.custom = async (props: any) => {
      const messages = props.body.messages;
      props.onStreaming({ text: '<doc op="insert" after="3">插入段</doc>' });
      const handled = await props.handleToolResponse({ call, messages });
      readResponse = handled.response;
      return {
        requestIds: [],
        completeMessages: [
          ...messages,
          { role: 'assistant', content: '<doc op="insert" after="3">插入段</doc>' },
          { role: 'tool', tool_call_id: 'read2', content: handled.response }
        ],
        assistantMessages: [
          { role: 'assistant', content: '<doc op="insert" after="3">插入段</doc>' },
          { role: 'tool', tool_call_id: 'read2', content: handled.response }
        ],
        inputTokens: 0,
        outputTokens: 0,
        llmTotalPoints: 0,
        childrenUsages: [],
        finish_reason: 'stop'
      };
    };
    await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    const data = JSON.parse(readResponse);
    expect(data.version).toBe(3);
    expect(data.pendingCommit).toBe(true);
    expect(data.blocks.map((b: any) => b.blockId)).toContain(6);
    expect(data.blocks.find((b: any) => b.blockId === 6).markdown).toBe('插入段');
    expect(db.editDocument).toHaveBeenCalledTimes(1);
  });

  it('P0-2 模型旧 version 不再拒绝：服务端以本轮基线提交', async () => {
    await run(['<doc op="replace" block="3" version="1">新段落</doc>'], {
      documentContext: { enabled: true, docId: 'A', version: 2 }
    });
    expect(db.editDocument).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ docId: 'A', expectedVersion: 2 })
    );
    expect(answerText()).toContain('已替换第 3 段（v3）');
    expect(answerText()).not.toContain('版本冲突');
  });

  it('P0-2 提交冲突安全 rebase：未冲突标签继续落库，冲突标签单条失败', async () => {
    let version = 2;
    db.getFullDocument.mockImplementation(async () => ({
      docId: 'A',
      title: '报告',
      version,
      blocks:
        version === 2
          ? [
              { blockId: 3, type: 'paragraph', markdown: '旧' },
              { blockId: 5, type: 'paragraph', markdown: '第二段' }
            ]
          : [
              { blockId: 3, type: 'paragraph', markdown: '旧' },
              { blockId: 5, type: 'paragraph', markdown: '用户手改后的第二段' }
            ],
      blockSeq: 5
    }));
    db.editDocument.mockImplementation(async (_scope: any, opts: any) => {
      if (opts.expectedVersion === 2) {
        version = 3; // 模拟用户中途手动保存
        throw new Error('文档版本冲突，请重新读取文档后再编辑');
      }
      return {
        docId: opts.docId,
        title: '报告',
        version: opts.expectedVersion + 1,
        baseVersion: opts.expectedVersion,
        changes: []
      };
    });
    await run(
      ['<doc op="replace" block="3">改3</doc>\n', '<doc op="replace" block="5">改5</doc>'],
      { documentContext: { enabled: true, docId: 'A', version: 2 } }
    );
    expect(db.editDocument).toHaveBeenCalledTimes(2);
    const second = db.editDocument.mock.calls[1][1];
    expect(second.expectedVersion).toBe(3);
    expect(second.ops).toEqual([{ action: 'replace', blockId: 3, markdown: '改3' }]);
    const updates = events(SseResponseEventEnum.documentUpdate);
    expect(updates).toHaveLength(1);
    expect(updates[0].data).toMatchObject({ version: 4, baseVersion: 3 });
    expect(answerText()).toContain('已替换第 3 段（v4）');
    expect(answerText()).not.toContain('已替换第 5 段');
    expect(answerText()).toContain('第 5 段已被修改，未执行');
    const result = readToolResult(h.snapshots.at(-1)).results[0];
    expect(result.status).toBe('partial');
    expect(result.versionBefore).toBe(3);
    expect(result.versionAfter).toBe(4);
    expect(result.appliedOps).toHaveLength(1);
    expect(result.failedOps[0]).toMatchObject({ blockId: 5, code: 'conflict' });
    expect(result.latestOutline).toHaveLength(2);
  });

  it('P0-3 单标签块不存在：其余标签仍落库并各自得到回执', async () => {
    await run(
      ['<doc op="replace" block="99">坏标签</doc>\n', '<doc op="replace" block="3">好标签</doc>'],
      { documentContext: { enabled: true, docId: 'A', version: 2 } }
    );
    expect(db.editDocument).toHaveBeenCalledTimes(1);
    expect(db.editDocument.mock.calls[0][1].ops).toEqual([
      { action: 'replace', blockId: 3, markdown: '好标签' }
    ]);
    expect(answerText()).toContain('目标段落不存在');
    expect(answerText()).toContain('已替换第 3 段（v3）');
    const result = readToolResult(h.snapshots.at(-1)).results[0];
    expect(result.status).toBe('partial');
    expect(result.appliedOps).toHaveLength(1);
    expect(result.failedOps).toHaveLength(1);
    expect(result.failedOps[0].blockId).toBe(99);
  });

  it('P0-3 28 标签输出截断：自动续写并在合并后只提交一次、版本只 +1', async () => {
    const blocks = Array.from({ length: 28 }, (_, i) => ({
      blockId: i + 1,
      type: 'paragraph',
      markdown: `原段落${i + 1}`
    }));
    db.getFullDocument.mockResolvedValue({
      docId: 'A',
      title: '长报告',
      version: 2,
      blocks,
      blockSeq: 28
    });
    const complete = Array.from(
      { length: 27 },
      (_, i) => `<doc op="replace" block="${i + 1}">新${i + 1}</doc>\n`
    ).join('');
    h.runs = [
      { chunks: [`${complete}<doc op="replace" block="28">部分`], finish_reason: 'length' },
      { chunks: ['正文</doc>'], finish_reason: 'stop' }
    ];
    await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    // 主请求 + 截断续写 + 写入结果续轮
    expect(h.snapshots).toHaveLength(3);
    expect(h.snapshots[1].body.messages.at(-1).content).toContain('【文档续写】');
    expect(h.snapshots[2].body.messages.at(-1).content).toContain('【文档写入结果】');
    expect(db.editDocument).toHaveBeenCalledTimes(1);
    const edit = db.editDocument.mock.calls[0][1];
    expect(edit.expectedVersion).toBe(2);
    expect(edit.ops).toHaveLength(28);
    const updates = events(SseResponseEventEnum.documentUpdate);
    expect(updates).toHaveLength(1);
    expect(updates[0].data).toMatchObject({ version: 3, baseVersion: 2 });
    const continuation = h.snapshots[1].body.messages.at(-1);
    expect(continuation.role).toBe('user');
    expect(continuation.content).toContain('【文档续写】');
    expect(continuation.content).toContain('不要重复');
    expect(h.snapshots).toHaveLength(3);
    expect(h.snapshots[2].body.messages.at(-1).content).toContain('【文档写入结果】');
    const result = readToolResult(h.snapshots.at(-1)).results[0];
    expect(result.status).toBe('applied');
    expect(result.appliedOps).toHaveLength(28);
    expect(result.failedOps).toHaveLength(0);
  });

  it('P0-3 续写仍截断：提交完整标签为 partial，明确列出未执行块且无虚假回执', async () => {
    const blocks = [1, 2, 3].map((blockId) => ({
      blockId,
      type: 'paragraph',
      markdown: `原段落${blockId}`
    }));
    db.getFullDocument.mockResolvedValue({
      docId: 'A',
      title: '报告',
      version: 2,
      blocks,
      blockSeq: 3
    });
    h.runs = [
      {
        chunks: [
          '<doc op="replace" block="1">新1</doc>\n<doc op="replace" block="2">新2</doc>\n<doc op="replace" block="3">部分'
        ],
        finish_reason: 'length'
      },
      { chunks: [], finish_reason: 'stop' }
    ];
    h.finalChunks = ['已替换第 3 段（v3）'];
    await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    expect(db.editDocument).toHaveBeenCalledTimes(1);
    expect(db.editDocument.mock.calls[0][1].ops).toEqual([
      { action: 'replace', blockId: 1, markdown: '新1' },
      { action: 'replace', blockId: 2, markdown: '新2' }
    ]);
    expect(events(SseResponseEventEnum.documentUpdate)).toHaveLength(1);
    const text = answerText();
    expect(text).toContain('已替换第 1、2 段（v3）');
    expect(text).toContain('未保存');
    expect(text).toContain('替换第 3 段未执行');
    // 模型终轮自写的版本回执被过滤，不进入可见回复
    expect(text).not.toContain('已替换第 3 段（v3）');
    const result = readToolResult(h.snapshots.at(-1)).results[0];
    expect(result.status).toBe('partial');
    expect(result.appliedOps).toHaveLength(2);
    expect(result.failedOps[0]).toMatchObject({ blockId: 3, code: 'unclosed' });
  });

  it('P1-1 无有效标签但正文声称“已替换第 X 段（vN）”：提示未修改、版本不变、伪回执不进入可见回复', async () => {
    const res = await run(['已替换第 3 段（v2）\n这是说明文字'], {
      documentContext: { enabled: true, docId: 'A', version: 2 }
    });
    expect(db.editDocument).not.toHaveBeenCalled();
    expect(db.createDocument).not.toHaveBeenCalled();
    expect(events(SseResponseEventEnum.documentUpdate)).toHaveLength(0);
    const text = answerText();
    expect(text).toContain('文档写入未执行');
    expect(text).toContain('这是说明文字');
    expect(text).not.toContain('已替换第 3 段（v2）');
    const visible = JSON.stringify(res.assistantResponses);
    expect(visible).toContain('文档写入未执行');
    expect(visible).toContain('这是说明文字');
    expect(visible).not.toContain('已替换第 3 段（v2）');
  });
});

describe('评审缺陷回归（H1-H3/M1-M7/L1）', () => {
  const readToolResult = (snapshot: any) => {
    const messages = snapshot.body?.messages ?? [];
    const resultMessage = [...messages]
      .reverse()
      .find(
        (m: any) =>
          m.role === 'user' &&
          typeof m.content === 'string' &&
          m.content.startsWith('【文档写入结果】')
      );
    if (!resultMessage) return undefined;
    const line = resultMessage.content.split('\n')[0].replace('【文档写入结果】', '');
    return JSON.parse(line);
  };
  const directRun = async (over: any = {}) => {
    h.chunks = [];
    h.runIndex = 0;
    h.snapshots = [];
    return runToolCall(baseProps(over));
  };

  it('H2 写入轮保留主轮非回执说明；自写回执被过滤，结果续轮只补充执行结果', async () => {
    h.runs = [
      {
        chunks: [
          '好的，已替换第 3 段（v2）。\n已按你的要求处理。\n<doc op="replace" block="3">新段落</doc>\n以上是初稿。'
        ]
      }
    ];
    h.finalChunks = ['好的，已替换第 9 段（v3）。\n已保存。\n执行结果已核对，请查看说明。'];
    const res = await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    const text = answerText();
    expect(text).toContain('好的，');
    expect(text).toContain('已按你的要求处理。');
    expect(text).toContain('以上是初稿。');
    expect(text).toContain('已替换第 3 段（v3）');
    expect(text).toContain('执行结果已核对，请查看说明。');
    expect(text).not.toContain('已替换第 3 段（v2）');
    expect(text).not.toContain('已替换第 9 段（v3）');
    expect(text).not.toContain('已保存');
    const visible = JSON.stringify(res.assistantResponses);
    expect(visible).toContain('已按你的要求处理。');
    expect(visible).toContain('以上是初稿。');
    expect(visible).toContain('已替换第 3 段（v3）');
    expect(visible).toContain('执行结果已核对，请查看说明。');
    expect(visible).not.toContain('已替换第 3 段（v2）');
    expect(visible).not.toContain('已替换第 9 段');
    expect(visible.split('执行结果已核对，请查看说明。').length - 1).toBe(1);
    expect(text.split('执行结果已核对，请查看说明。').length - 1).toBe(1);
    // 续轮指令要求只补充/纠正，不重复主轮叙述
    const finalizeUser = (h.snapshots.at(-1).body.messages as any[]).at(-1);
    expect(finalizeUser.content).toContain('不要重复主轮已说过的叙述');
    // M-1：传给 finalize 的 compacted 中主轮 assistant 文本已剥离自写回执
    const finalizeMessages = h.snapshots.at(-1).body.messages as any[];
    const mainAssistant = finalizeMessages.find(
      (m) =>
        m.role === 'assistant' &&
        typeof m.content === 'string' &&
        m.content.includes('已按你的要求处理')
    );
    expect(mainAssistant).toBeTruthy();
    expect(mainAssistant.content).not.toContain('已替换第 3 段（v2）');
    expect(JSON.stringify(finalizeMessages)).not.toContain('已替换第 3 段（v2）');
  });

  it('H2 失败轮保留主轮非回执说明、剔除主轮成功声明，终轮明确失败原因', async () => {
    db.editDocument.mockRejectedValue(new Error('文档超过 MongoDB 大小限制'));
    h.runs = [
      {
        chunks: [
          '已替换第 3 段（v2）。\n请先保留第 3 段的原始结构。\n<doc op="replace" block="3">新段落</doc>'
        ]
      }
    ];
    h.finalChunks = ['写入失败，第 3 段未修改。'];
    await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    const text = answerText();
    expect(text).toContain('请先保留第 3 段的原始结构。');
    expect(text).toContain('写入失败');
    expect(text).toContain('写入失败，第 3 段未修改。');
    expect(text).not.toContain('已替换第 3 段（v2）');
    const result = readToolResult(h.snapshots.at(-1)).results[0];
    expect(result.status).toBe('failed');
    expect(result.failedOps[0].code).toBe('storage');
  });

  it('H-2 finalize 为空或报错时仍保留主轮说明与服务端回执', async () => {
    h.runs = [
      {
        chunks: ['已按你的要求处理。\n<doc op="replace" block="3">新段落</doc>']
      }
    ];
    h.finalChunks = null;
    const emptyRes = await directRun({
      documentContext: { enabled: true, docId: 'A', version: 2 }
    });
    expect(answerText()).toContain('已按你的要求处理。');
    expect(answerText()).toContain('已替换第 3 段（v3）');
    const emptyVisible = JSON.stringify(emptyRes.assistantResponses);
    expect(emptyVisible).toContain('已按你的要求处理。');
    expect(emptyVisible).toContain('已替换第 3 段（v3）');

    vi.clearAllMocks();
    db.getFullDocument.mockResolvedValue(fullDoc());
    db.dryRunDocumentEdit.mockImplementation(async (_scope: any, opts: any) => {
      const { applyDocBlockOps } = await import('@fastgpt/global/common/string/markdownBlocks');
      const base = opts.baselineDoc;
      const out = applyDocBlockOps(base, opts.ops);
      return { docId: opts.docId, title: base.title, version: base.version, ...out };
    });
    db.editDocument.mockResolvedValue({
      docId: 'A',
      title: '报告',
      version: 3,
      baseVersion: 2,
      changes: []
    });
    emit.mockClear();
    h.runs = [
      {
        chunks: ['继续说明。\n<doc op="replace" block="3">新段落</doc>']
      }
    ];
    h.snapshots = [];
    h.runIndex = 0;
    h.finalizeError = new Error('finalize failed');
    const errRes = await directRun({
      documentContext: { enabled: true, docId: 'A', version: 2 }
    });
    expect(answerText()).toContain('继续说明。');
    expect(answerText()).toContain('已替换第 3 段（v3）');
    expect(JSON.stringify(errRes.assistantResponses)).toContain('继续说明。');
  });

  it('M-1 finalize 裸成功声明同样被过滤，正常叙述保留', async () => {
    h.runs = [{ chunks: ['<doc op="replace" block="3">新段落</doc>'] }];
    h.finalChunks = ['已修改。\n已替换第 3 段。\n已完成修改。\n已写入报告。\n请稍后查看结果。'];
    const res = await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    const text = answerText();
    expect(text).toContain('请稍后查看结果。');
    expect(text).not.toContain('已修改。');
    expect(text).not.toContain('已替换第 3 段。');
    expect(text).not.toContain('已完成修改。');
    expect(text).not.toContain('已写入报告。');
    const visible = JSON.stringify(res.assistantResponses);
    expect(visible).toContain('请稍后查看结果。');
    expect(visible).not.toContain('已完成修改');
    expect(visible).not.toContain('已写入报告');
  });

  it('H3 finalize 阶段跨 chunk <doc> 不泄露正文；工具被禁用且回调显式拒绝', async () => {
    h.runs = [{ chunks: ['<doc op="replace" block="3">新段落</doc>'] }];
    h.finalChunks = ['前文<d', 'oc op="replace" block="4">泄露正文</d', 'oc>结尾'];
    h.finalizeToolCall = { id: 'final-call', name: 'danger_tool' };
    const res = await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    const text = answerText();
    expect(text).toContain('前文结尾');
    expect(text).not.toContain('<doc');
    expect(text).not.toContain('泄露正文');
    const visible = JSON.stringify(res.assistantResponses);
    expect(visible).not.toContain('<doc');
    expect(visible).not.toContain('泄露正文');
    const finalizeSnapshot = h.snapshots.at(-1);
    expect(finalizeSnapshot.body.tools).toEqual([]);
    expect(h.finalizeHandleResult.response).toContain('最终答复阶段不允许调用工具');
    expect(
      events(SseResponseEventEnum.toolCall).filter((e: any) => e.id === 'final-call')
    ).toHaveLength(0);
  });

  it('M1 写入结果续轮与持久化不留未声明 doc_apply tool_calls/tool 消息', async () => {
    h.runs = [{ chunks: ['<doc op="replace" block="3">新段落</doc>'] }];
    h.finalChunks = ['已完成修改。'];
    const res = await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    const history = JSON.stringify(res.completeMessages);
    expect(history).not.toContain('doc_apply');
    expect(history).not.toContain('"tool_call_id"');
    expect(history).toContain('【文档写入结果】');
    const finalizeMessages = h.snapshots.at(-1).body.messages as any[];
    expect(finalizeMessages.some((m) => m.role === 'assistant' && m.tool_calls?.length)).toBe(
      false
    );
    expect(
      finalizeMessages.some(
        (m) =>
          m.role === 'user' &&
          typeof m.content === 'string' &&
          m.content.startsWith('【文档写入结果】')
      )
    ).toBe(true);
    expect(JSON.stringify(res.assistantResponses)).not.toContain('doc_apply');
  });

  it('M2 首次提交已生效但响应丢失：按最新 requestIds 幂等复用，不二次插入/不重复 +1', async () => {
    let reads = 0;
    db.getFullDocument.mockImplementation(async () => {
      reads++;
      if (reads === 1) return fullDoc();
      return {
        ...fullDoc(),
        version: 3,
        requestIds: ['create-req', 'first-edit', '["turn1","doc:A"]'],
        lastChanges: [{ action: 'insert', afterId: 3, block: { blockId: 6 } }]
      };
    });
    db.editDocument.mockRejectedValue(new Error('网络响应丢失'));
    h.runs = [{ chunks: ['<doc op="insert" after="3">插入段</doc>'] }];
    await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    expect(db.editDocument).toHaveBeenCalledTimes(1);
    const updates = events(SseResponseEventEnum.documentUpdate);
    expect(updates).toHaveLength(1);
    expect(updates[0].data).toMatchObject({ version: 3, baseVersion: 2 });
    const result = readToolResult(h.snapshots.at(-1)).results[0];
    expect(result.status).toBe('applied');
    expect(result.versionAfter).toBe(3);
    expect(result.appliedOps).toHaveLength(1);
  });

  it('M3 仅版本冲突触发 rebase；结构化错误码优先归因，rebase 全成功状态为 applied', async () => {
    // 非冲突存储错误：不重试、不 rebase
    db.editDocument.mockRejectedValue(
      Object.assign(new Error('存储异常'), { code: 'DOC_STORAGE_ERROR' })
    );
    h.runs = [{ chunks: ['<doc op="replace" block="3">新段落</doc>'] }];
    await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    expect(db.editDocument).toHaveBeenCalledTimes(1);
    let result = readToolResult(h.snapshots.at(-1)).results[0];
    expect(result.status).toBe('failed');
    expect(result.failedOps[0].code).toBe('storage');

    // 结构化冲突码（无中文“版本冲突”文案）+ rebase 全部成功 → applied
    vi.clearAllMocks();
    db.getDocument.mockResolvedValue({
      docId: 'A',
      title: '报告',
      version: 2,
      blocks: [{ blockId: 3, type: 'p', markdown: '旧' }]
    });
    let reads = 0;
    db.getFullDocument.mockImplementation(async () => {
      reads++;
      return reads === 1
        ? fullDoc()
        : { ...fullDoc(), version: 3, requestIds: ['x', 'other'], lastChanges: [] };
    });
    db.dryRunDocumentEdit.mockImplementation(async (_scope: any, opts: any) => {
      const { applyDocBlockOps } = await import('@fastgpt/global/common/string/markdownBlocks');
      const base = opts.baselineDoc;
      if (base.version !== opts.expectedVersion)
        throw new Error('文档版本冲突，请重新读取文档后再编辑');
      const out = applyDocBlockOps(base, opts.ops);
      return { docId: opts.docId, title: base.title, version: base.version, ...out };
    });
    let attempts = 0;
    db.editDocument.mockImplementation(async (_scope: any, opts: any) => {
      attempts++;
      if (attempts === 1)
        throw Object.assign(new Error('stale version'), { code: 'DOC_VERSION_CONFLICT' });
      return {
        docId: opts.docId,
        title: '报告',
        version: opts.expectedVersion + 1,
        baseVersion: opts.expectedVersion,
        changes: []
      };
    });
    h.runs = [{ chunks: ['<doc op="replace" block="3">新段落</doc>'] }];
    await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    expect(db.editDocument).toHaveBeenCalledTimes(2);
    result = readToolResult(h.snapshots.at(-1)).results[0];
    expect(result.status).toBe('applied');
    expect(result.failedOps).toHaveLength(0);
    expect(result.versionBefore).toBe(3);
    expect(result.versionAfter).toBe(4);
  });

  it('H1 先前失败标签 + 冲突 rebase 成功：failedOps 保留先前失败，状态为 partial', async () => {
    let reads = 0;
    db.getFullDocument.mockImplementation(async () => {
      reads++;
      return reads === 1
        ? fullDoc()
        : { ...fullDoc(), version: 3, requestIds: ['x', 'other'], lastChanges: [] };
    });
    let attempts = 0;
    db.editDocument.mockImplementation(async (_scope: any, opts: any) => {
      attempts++;
      if (attempts === 1)
        throw Object.assign(new Error('文档版本冲突'), { code: 'DOC_VERSION_CONFLICT' });
      return {
        docId: opts.docId,
        title: '报告',
        version: opts.expectedVersion + 1,
        baseVersion: opts.expectedVersion,
        changes: []
      };
    });
    h.runs = [
      {
        chunks: ['<doc op="replace" block="99">坏</doc>\n<doc op="replace" block="3">改3</doc>']
      }
    ];
    await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    expect(db.editDocument).toHaveBeenCalledTimes(2);
    const result = readToolResult(h.snapshots.at(-1)).results[0];
    expect(result.status).toBe('partial');
    expect(result.appliedOps).toHaveLength(1);
    expect(result.failedOps.map((op: any) => op.blockId)).toContain(99);
    expect(result.failedOps.some((op: any) => op.blockId === 3)).toBe(false);
  });

  it('M4 部分 rebase 成功时，冲突失败条目的草稿收到 failed 状态', async () => {
    let reads = 0;
    db.getFullDocument.mockImplementation(async () => {
      reads++;
      if (reads === 1) return fullDoc();
      return {
        ...fullDoc(),
        version: 3,
        requestIds: ['x', 'other'],
        blocks: [
          { blockId: 3, type: 'paragraph', markdown: '旧' },
          { blockId: 5, type: 'paragraph', markdown: '用户手改' }
        ]
      };
    });
    let attempts = 0;
    db.editDocument.mockImplementation(async (_scope: any, opts: any) => {
      attempts++;
      if (attempts === 1)
        throw Object.assign(new Error('文档版本冲突'), { code: 'DOC_VERSION_CONFLICT' });
      return {
        docId: opts.docId,
        title: '报告',
        version: opts.expectedVersion + 1,
        baseVersion: opts.expectedVersion,
        changes: []
      };
    });
    h.runs = [
      {
        chunks: ['<doc op="replace" block="3">改3</doc>\n<doc op="replace" block="5">改5</doc>']
      }
    ];
    await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    const failedDrafts = events(SseResponseEventEnum.documentDraft).filter(
      (e: any) => e.data?.phase === 'failed'
    );
    // L-A：同一批次共享 draftId 只发一次 failed
    expect(failedDrafts).toHaveLength(1);
    expect(answerText()).toContain('第 5 段已被修改，未执行');
  });

  it('M5 截断续写重复已完成标签：跳过已执行并计入 skippedOps，不重复插入', async () => {
    const blocks = [1, 2, 3].map((blockId) => ({
      blockId,
      type: 'paragraph',
      markdown: `原段落${blockId}`
    }));
    db.getFullDocument.mockResolvedValue({
      docId: 'A',
      title: '报告',
      version: 2,
      blocks,
      blockSeq: 3
    });
    h.runs = [
      {
        chunks: ['<doc op="insert" after="3">新增</doc>\n<doc op="replace" block="1">部分'],
        finish_reason: 'length'
      },
      {
        chunks: [
          '正文</doc>\n<doc op="insert" after="3">新增</doc>\n<doc op="replace" block="1">部分正文</doc>'
        ],
        finish_reason: 'stop'
      }
    ];
    await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    expect(db.editDocument).toHaveBeenCalledTimes(1);
    const edit = db.editDocument.mock.calls[0][1];
    expect(edit.ops).toEqual([
      { action: 'insert', blockId: 3, markdown: '新增' },
      { action: 'replace', blockId: 1, markdown: '部分正文' }
    ]);
    expect(answerText()).toContain('重复标签已跳过');
    const result = readToolResult(h.snapshots.at(-1)).results[0];
    expect(result.status).toBe('applied');
    expect(result.appliedOps).toHaveLength(2);
    expect(result.failedOps).toHaveLength(0);
    expect(result.skippedOps).toHaveLength(2);
    // L-B：续轮指令要求汇报 skippedOps；结果中无 failed+failedOps:[] 的空失败项
    const resultUser = (h.snapshots.at(-1).body.messages as any[]).at(-1);
    expect(resultUser.content).toContain('skippedOps');
    expect(
      readToolResult(h.snapshots.at(-1)).results.some(
        (item: any) => item.status === 'failed' && item.failedOps.length === 0
      )
    ).toBe(false);
    // L-1：不存在 applied + 空 appliedOps 且版本未变化的矛盾项
    expect(
      readToolResult(h.snapshots.at(-1)).results.some(
        (item: any) =>
          item.status === 'applied' &&
          item.appliedOps.length === 0 &&
          item.versionBefore === item.versionAfter
      )
    ).toBe(false);
  });

  it('M5 同 block 多次 replace 不同内容仍按顺序执行（不被去重）', async () => {
    h.runs = [
      {
        chunks: [
          '<doc op="replace" block="3">第一次</doc>\n<doc op="replace" block="3">第二次</doc>'
        ]
      }
    ];
    await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    expect(db.editDocument).toHaveBeenCalledTimes(1);
    expect(db.editDocument.mock.calls[0][1].ops).toEqual([
      { action: 'replace', blockId: 3, markdown: '第一次' },
      { action: 'replace', blockId: 3, markdown: '第二次' }
    ]);
  });

  it('M7 空批次（标签试算全失败）时同轮读取不返回工作副本与 pendingCommit', async () => {
    let readResponse = '';
    const call = {
      id: 'read-empty',
      type: 'function',
      function: { name: 'doc_read', arguments: '{"docId":"A"}' }
    };
    h.custom = async (props: any) => {
      const messages = props.body.messages;
      props.onStreaming({ text: '<doc op="replace" block="99">坏标签</doc>' });
      const handled = await props.handleToolResponse({ call, messages });
      readResponse = handled.response;
      const assistantMessage = {
        role: 'assistant' as const,
        content: '<doc op="replace" block="99">坏标签</doc>'
      };
      const toolMessage = {
        role: 'tool' as const,
        tool_call_id: 'read-empty',
        content: handled.response
      };
      return {
        requestIds: [],
        completeMessages: [...messages, assistantMessage, toolMessage],
        assistantMessages: [assistantMessage, toolMessage],
        inputTokens: 0,
        outputTokens: 0,
        llmTotalPoints: 0,
        childrenUsages: [],
        finish_reason: 'stop'
      };
    };
    await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    const data = JSON.parse(readResponse);
    expect(data.version).toBe(2);
    expect(data.pendingCommit).toBeUndefined();
  });

  it('M6 快照只追加到第一条 system 消息；无文档工具场景不查库不注入', async () => {
    await run(['普通回复'], {
      messages: [
        { role: 'system', content: 'S1' },
        { role: 'system', content: 'S2' },
        { role: 'user', content: '写报告' }
      ],
      documentContext: { enabled: true, docId: 'A', version: 2 }
    });
    const systems = (h.snapshots[0].body.messages as any[]).filter((m) => m.role === 'system');
    expect(systems[0].content).toContain('【当前文档快照】');
    expect(systems[1].content).toBe('S2');

    emit.mockClear();
    db.getDocument.mockClear();
    const res = await run(['已保存，这是普通对话说明'], {
      documentNode: undefined,
      documentContext: undefined
    });
    expect(db.getDocument).not.toHaveBeenCalled();
    const plainSystems = (h.snapshots[0].body.messages as any[]).filter((m) => m.role === 'system');
    expect(JSON.stringify(plainSystems)).not.toContain('【当前文档快照】');
    // L2：非文档场景不过滤“已保存”，不触发文档未写入提示
    expect(answerText()).toContain('已保存，这是普通对话说明');
    expect(answerText()).not.toContain('文档写入未执行');
    expect(res.assistantResponses).toBeDefined();
  });

  it('L1 仅失败标签不算有效标签：正文伪成功仍提示未修改', async () => {
    h.runs = [
      {
        chunks: ['已替换第 3 段（v2）。\n<doc op="replace" block="99">坏标签</doc>']
      }
    ];
    const res = await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    const text = answerText();
    expect(text).toContain('目标段落不存在');
    expect(text).toContain('文档写入未执行');
    expect(text).not.toContain('已替换第 3 段（v2）');
    // F3：流式与落库一致，assistantResponses 同样包含失败原因与未写入提示，且无伪回执
    const visible = JSON.stringify(res.assistantResponses);
    expect(visible).toContain('目标段落不存在');
    expect(visible).toContain('文档写入未执行');
    expect(visible).not.toContain('已替换第 3 段（v2）');
    const history = JSON.stringify(res.completeMessages);
    expect(history).toContain('文档写入未执行');
  });

  it('多轮历史重建：经 GPTMessages2Chats -> chats2GPTMessages 后第二轮仍含真实版本与块ID', async () => {
    const call = {
      id: 'read-t1',
      type: 'function',
      function: { name: 'doc_outline', arguments: '{"docId":"A"}' }
    };
    let firstResponse = '';
    h.custom = async (props: any) => {
      const messages = props.body.messages;
      const handled = await props.handleToolResponse({ call, messages });
      firstResponse = handled.response;
      const assistantMessage = {
        role: 'assistant' as const,
        content: '',
        tool_calls: [{ id: 'read-t1', type: 'function' as const, function: call.function }]
      };
      const toolMessage = {
        role: 'tool' as const,
        tool_call_id: 'read-t1',
        content: handled.response
      };
      return {
        requestIds: [],
        completeMessages: [...messages, assistantMessage, toolMessage],
        assistantMessages: [assistantMessage, toolMessage],
        inputTokens: 0,
        outputTokens: 0,
        llmTotalPoints: 0,
        childrenUsages: [],
        finish_reason: 'stop'
      };
    };
    const turn1 = await directRun({
      documentContext: { enabled: true, docId: 'A', version: 2 }
    });
    expect(JSON.parse(firstResponse).version).toBe(2);
    const rebuilt = chats2GPTMessages({
      messages: [
        { obj: ChatRoleEnum.AI, value: turn1.assistantResponses },
        { obj: ChatRoleEnum.Human, value: [{ text: { content: '那么现在呢' } }] }
      ] as any,
      reserveId: false,
      reserveTool: true,
      reserveReason: false
    });
    h.snapshots = [];
    h.chunks = [];
    h.runIndex = 0;
    h.runs = [];
    h.finalChunks = null;
    h.custom = null;
    await runToolCall(
      baseProps({
        messages: rebuilt,
        documentContext: { enabled: true, docId: 'A', version: 2 }
      })
    );
    const turn2Messages = h.snapshots[0].body.messages as any[];
    const system = turn2Messages.find((m) => m.role === 'system');
    expect(system.content).toContain('version=2');
    expect(system.content).toContain('#3');
    const history = JSON.stringify(turn2Messages);
    expect(history).not.toContain('请重新读取');
    const toolMessage = turn2Messages.find(
      (m) => m.role === 'tool' && m.tool_call_id === 'read-t1'
    );
    expect(toolMessage).toBeTruthy();
    expect(JSON.parse(toolMessage.content)).toMatchObject({
      docId: 'A',
      version: 2,
      total: 1,
      blocks: [{ blockId: 3, type: 'p', preview: '旧' }]
    });
  });
});

describe('L3 tagQueue 异常兜底', () => {
  it('流式事件回调抛错不向外传播，转为文档写入失败结果（await tagQueue 安全）', async () => {
    let thrown = false;
    emit.mockImplementation((arg: any) => {
      if (arg?.event === SseResponseEventEnum.documentDraft && !thrown) {
        thrown = true;
        throw new Error('sse boom');
      }
      return undefined;
    });
    try {
      h.chunks = [];
      h.runs = [{ chunks: ['<doc op="replace" block="3">新段落</doc>'] }];
      h.runIndex = 0;
      h.snapshots = [];
      await expect(
        runToolCall(baseProps({ documentContext: { enabled: true, docId: 'A', version: 2 } }))
      ).resolves.toBeDefined();
      const result = (() => {
        const messages = h.snapshots.at(-1).body.messages as any[];
        const msg = [...messages]
          .reverse()
          .find(
            (m) =>
              m.role === 'user' &&
              typeof m.content === 'string' &&
              m.content.startsWith('【文档写入结果】')
          );
        return msg ? JSON.parse(msg.content.split('\n')[0].replace('【文档写入结果】', '')) : null;
      })();
      expect(answerText()).toContain('文档写入失败');
      expect(result?.results?.[0]?.failedOps?.length).toBeGreaterThanOrEqual(1);
    } finally {
      emit.mockImplementation(() => undefined);
    }
  });
});

describe('第三轮修复回归（H-2/M-2/M-3/L-B/L-C/L-E）', () => {
  const readToolResult = (snapshot: any) => {
    const messages = snapshot.body?.messages ?? [];
    const resultMessage = [...messages]
      .reverse()
      .find(
        (m: any) =>
          m.role === 'user' &&
          typeof m.content === 'string' &&
          m.content.startsWith('【文档写入结果】')
      );
    if (!resultMessage) return undefined;
    const line = resultMessage.content.split('\n')[0].replace('【文档写入结果】', '');
    return JSON.parse(line);
  };
  const directRun = async (over: any = {}) => {
    h.chunks = [];
    h.runIndex = 0;
    h.snapshots = [];
    return runToolCall(baseProps(over));
  };

  it('M-2 finalize 不携带 childrenInteractiveParams，resume 结果消息不丢失', async () => {
    const resumeParams = {
      childrenResponse: { entryNodeIds: ['n1'] },
      toolParams: { memoryRequestMessages: [], toolCallId: 'resume-call' }
    } as any;
    h.runs = [{ chunks: ['<doc op="replace" block="3">新段落</doc>'] }];
    h.finalChunks = ['已处理结果。'];
    await directRun({
      documentContext: { enabled: true, docId: 'A', version: 2 },
      childrenInteractiveParams: resumeParams
    });
    expect(h.snapshots[0].childrenInteractiveParams).toBe(resumeParams);
    const finalizeSnapshot = h.snapshots.at(-1);
    expect(finalizeSnapshot.childrenInteractiveParams).toBeUndefined();
    expect(finalizeSnapshot.body.messages.at(-1).content).toContain('【文档写入结果】');
    expect(answerText()).toContain('已处理结果。');
  });

  it('M-3 rebase 冲突 latestOutline 受 50 块/4000 字上限约束并提示 doc_outline 分页', async () => {
    const blocks = Array.from({ length: 160 }, (_, i) => ({
      blockId: i + 1,
      type: 'paragraph',
      markdown: `原段落${i + 1}-${'内容'.repeat(30)}`
    }));
    const baseDoc = {
      docId: 'A',
      title: '超长报告',
      version: 2,
      blocks,
      blockSeq: 160
    };
    let reads = 0;
    db.getFullDocument.mockImplementation(async () => {
      reads++;
      if (reads === 1) return baseDoc;
      return {
        ...baseDoc,
        version: 3,
        requestIds: ['x', 'other'],
        blocks: [...blocks.slice(0, 159), { ...blocks[159], markdown: '用户手改后的最后一段' }]
      };
    });
    db.editDocument.mockRejectedValue(
      Object.assign(new Error('文档版本冲突'), { code: 'DOC_VERSION_CONFLICT' })
    );
    h.runs = [{ chunks: ['<doc op="replace" block="160">新末段</doc>'] }];
    await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    const result = readToolResult(h.snapshots.at(-1)).results[0];
    expect(result.status).toBe('failed');
    expect(result.failedOps[0].code).toBe('conflict');
    expect(result.latestOutline.length).toBeLessThanOrEqual(50);
    expect(result.latestOutlineNote).toContain('doc_outline');
    expect(JSON.stringify(result).length).toBeLessThan(8000);
    const resultUser = (h.snapshots.at(-1).body.messages as any[]).at(-1);
    expect(resultUser.content.length).toBeLessThan(12000);
  });

  it('L-C finalize 幻觉 tool_calls/tool 消息不进入持久化与下一轮上下文，只保留纯文本', async () => {
    h.runs = [{ chunks: ['<doc op="replace" block="3">新段落</doc>'] }];
    h.finalChunks = ['已完成说明。'];
    h.finalizeHallucinatedToolCallId = 'hallucinated-1';
    const res = await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    expect(answerText()).toContain('已完成说明。');
    expect(answerText()).not.toContain('boom');
    const history = JSON.stringify(res.completeMessages);
    expect(history).toContain('已完成说明。');
    expect(history).not.toContain('hallucinated-1');
    expect(history).not.toContain('danger_tool');
    const visible = JSON.stringify(res.assistantResponses);
    expect(visible).toContain('已完成说明。');
    expect(visible).not.toContain('hallucinated-1');
    expect(visible).not.toContain('danger_tool');
  });

  it('L-E 快照选第一条 content 为 string 的 system 消息，跳过多模态非字符串 system', async () => {
    await run(['普通回复'], {
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'multi' }] },
        { role: 'system', content: 'S2' },
        { role: 'user', content: '写报告' }
      ],
      documentContext: { enabled: true, docId: 'A', version: 2 }
    });
    const messages = h.snapshots[0].body.messages as any[];
    expect(messages[0].content).toEqual([{ type: 'text', text: 'multi' }]);
    expect(messages[1].content).toContain('【当前文档快照】');
    expect(messages[1].content).toContain('S2');
  });

  it('H-2 普通问答（无标签）保持逐字流式输出且回执过滤不丢标点换行', async () => {
    h.runs = [
      {
        chunks: ['好的', '，', '这是', '普通', '问答', '。', '\n', '第二', '点', '!']
      }
    ];
    const res = await directRun({
      documentContext: { enabled: true, docId: 'A', version: 2 }
    });
    expect(answerText()).toBe('好的，这是普通问答。\n第二点!');
    // 逐字/分片流式输出（非攒到流末一次性发送）
    expect(events(SseResponseEventEnum.answer).length).toBeGreaterThan(1);
    expect(JSON.stringify(res.assistantResponses)).toContain('好的，这是普通问答。');
  });
});

describe('第四轮收尾回归（G-1/G-3/L-3）', () => {
  const readToolResult = (snapshot: any) => {
    const messages = snapshot.body?.messages ?? [];
    const resultMessage = [...messages]
      .reverse()
      .find(
        (m: any) =>
          m.role === 'user' &&
          typeof m.content === 'string' &&
          m.content.startsWith('【文档写入结果】')
      );
    if (!resultMessage) return undefined;
    const line = resultMessage.content.split('\n')[0].replace('【文档写入结果】', '');
    return JSON.parse(line);
  };
  const directRun = async (over: any = {}) => {
    h.chunks = [];
    h.runIndex = 0;
    h.snapshots = [];
    return runToolCall(baseProps(over));
  };

  it('G-1 失败轮常见成功声明变体不进入流式与 assistantResponses/completeMessages', async () => {
    db.editDocument.mockRejectedValue(new Error('文档超过 MongoDB 大小限制'));
    h.runs = [
      {
        chunks: [
          '已成功修改第 3 段。\n已经修改。\n已为您修改完毕。\n已成功修改第 3 段并保存。\n已修改第 3 段为新内容。\n已将第 3 段修改为（v2）新内容。\n已完成对第 3 段的修改。\n已处理完成。\n已替您处理。\n请保留原始依据。\n是否可以修改第 3 段？\n<doc op="replace" block="3">新段落</doc>'
        ]
      }
    ];
    h.finalChunks = [
      '修改已完成。\n已完成第 3 段修改。\n已成功修改第 3 段（v3）。\n已创建报告《年度总结》。\n已删除第 3 段【草稿】。\n请查看失败说明。'
    ];
    const res = await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    const text = answerText();
    expect(text).toContain('请保留原始依据。');
    expect(text).toContain('是否可以修改第 3 段？');
    expect(text).toContain('请查看失败说明。');
    const bad = [
      '已成功修改第 3 段',
      '已经修改',
      '已为您修改完毕',
      '修改已完成',
      '已完成第 3 段修改',
      '已成功修改第 3 段并保存',
      '已修改第 3 段为新内容',
      '已将第 3 段修改为（v2）新内容',
      '已完成对第 3 段的修改',
      '已处理完成',
      '已替您处理',
      '已创建报告《年度总结》',
      '已删除第 3 段【草稿】'
    ];
    for (const phrase of bad) {
      expect(text).not.toContain(phrase);
      expect(JSON.stringify(res.assistantResponses)).not.toContain(phrase);
      expect(JSON.stringify(res.completeMessages)).not.toContain(phrase);
    }
    const result = readToolResult(h.snapshots.at(-1)).results[0];
    expect(result.status).toBe('failed');
  });

  it('G-1 部分失败轮成功声明不残留，正常说明与冲突失败保留', async () => {
    let reads = 0;
    db.getFullDocument.mockImplementation(async () => {
      reads++;
      if (reads === 1) return fullDoc();
      return {
        ...fullDoc(),
        version: 3,
        requestIds: ['x', 'other'],
        blocks: [
          { blockId: 3, type: 'paragraph', markdown: '旧' },
          { blockId: 5, type: 'paragraph', markdown: '用户手改' }
        ]
      };
    });
    let attempts = 0;
    db.editDocument.mockImplementation(async (_scope: any, opts: any) => {
      attempts++;
      if (attempts === 1)
        throw Object.assign(new Error('文档版本冲突'), { code: 'DOC_VERSION_CONFLICT' });
      return {
        docId: opts.docId,
        title: '报告',
        version: opts.expectedVersion + 1,
        baseVersion: opts.expectedVersion,
        changes: []
      };
    });
    h.runs = [
      {
        chunks: [
          '已成功修改第 3 段，已替您处理。\n已成功修改第 3 段并保存。\n请保留第 5 段依据。\n<doc op="replace" block="3">改3</doc>\n<doc op="replace" block="5">改5</doc>'
        ]
      }
    ];
    h.finalChunks = ['已完成第 3 段修改，但第 5 段已被修改未执行。'];
    const res = await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    const text = answerText();
    expect(text).toContain('请保留第 5 段依据。');
    expect(text).toContain('已替换第 3 段（v4）');
    expect(text).toContain('第 5 段已被修改，未执行');
    expect(text).not.toContain('已成功修改第 3 段');
    expect(text).not.toContain('已完成第 3 段修改');
    expect(text).not.toContain('已替您处理');
    expect(text).not.toContain('并保存');
    expect(JSON.stringify(res.assistantResponses)).not.toContain('已成功修改第 3 段');
    const result = readToolResult(h.snapshots.at(-1)).results[0];
    expect(result.status).toBe('partial');
  });

  it('G-3 JSON 模式 doc_edit 成功回复保留“已修改第 3 段/已保存。”不被回执过滤误删', async () => {
    vi.stubEnv('DOCUMENT_WRITE_MODE', 'json');
    const editArgs = {
      docId: 'A',
      expectedVersion: 2,
      ops: [{ action: 'replace', blockId: 3, markdown: '新段落' }]
    };
    const docEditCall = {
      id: 'edit-json-1',
      type: 'function',
      function: { name: 'doc_edit', arguments: JSON.stringify(editArgs) }
    };
    h.custom = async (props: any) => {
      const messages = props.body.messages;
      const handled = await props.handleToolResponse({ call: docEditCall, messages });
      const assistantCall = {
        role: 'assistant' as const,
        content: '',
        tool_calls: [docEditCall]
      };
      const toolMessage = {
        role: 'tool' as const,
        tool_call_id: docEditCall.id,
        content: handled.response
      };
      const reply = { role: 'assistant' as const, content: '已修改第 3 段。\n已保存。' };
      props.onStreaming({ text: reply.content });
      return {
        requestIds: [],
        completeMessages: [...messages, assistantCall, toolMessage, reply],
        assistantMessages: [assistantCall, toolMessage, reply],
        inputTokens: 0,
        outputTokens: 0,
        llmTotalPoints: 0,
        childrenUsages: [],
        finish_reason: 'stop'
      };
    };
    const res = await directRun({
      documentContext: { enabled: true, docId: 'A', version: 2 },
      docWriteMode: 'json'
    });
    expect(db.editDocument).toHaveBeenCalledTimes(1);
    expect(answerText()).toContain('已修改第 3 段。');
    expect(answerText()).toContain('已保存。');
    const visible = JSON.stringify(res.assistantResponses);
    expect(visible).toContain('已修改第 3 段。');
    expect(visible).toContain('已保存。');
  });

  it('P-1 含句末标点/换行的续写标签体按结构状态剥离，不泄漏到气泡/历史/finalize', async () => {
    const blocks = [
      { blockId: 1, type: 'paragraph', markdown: '原一' },
      { blockId: 2, type: 'paragraph', markdown: '原二' }
    ];
    db.getFullDocument.mockResolvedValue({
      docId: 'A',
      title: '报告',
      version: 2,
      blocks,
      blockSeq: 2
    });
    h.runs = [
      { chunks: ['<doc op="replace" block="1">'], finish_reason: 'length' },
      {
        chunks: ['第一句。第二句。\n第三句。</doc>\n说明文字'],
        finish_reason: 'stop'
      }
    ];
    h.finalChunks = ['完成说明。'];
    const res = await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    expect(db.editDocument.mock.calls[0][1].ops).toEqual([
      { action: 'replace', blockId: 1, markdown: '第一句。第二句。\n第三句。' }
    ]);
    const finalizeText = JSON.stringify(h.snapshots.at(-1).body.messages);
    expect(finalizeText).toContain('说明文字');
    expect(finalizeText).not.toContain('第一句');
    expect(finalizeText).not.toContain('第二句');
    expect(finalizeText).not.toContain('第三句');
    expect(finalizeText).not.toContain('</doc>');
    const history = JSON.stringify(res.completeMessages);
    expect(history).not.toContain('第一句');
    expect(history).not.toContain('第二句');
    expect(history).not.toContain('</doc>');
    const visible = JSON.stringify(res.assistantResponses);
    expect(visible).not.toContain('第一句');
    expect(visible).not.toContain('第二句');
    expect(visible).not.toContain('</doc>');
    expect(visible).toContain('说明文字');
  });

  it('P-1 多标签续写：各标签体均不泄漏，仅保留 </doc> 之后说明', async () => {
    const blocks = [
      { blockId: 1, type: 'paragraph', markdown: '原一' },
      { blockId: 2, type: 'paragraph', markdown: '原二' }
    ];
    db.getFullDocument.mockResolvedValue({
      docId: 'A',
      title: '报告',
      version: 2,
      blocks,
      blockSeq: 2
    });
    h.runs = [
      { chunks: ['<doc op="replace" block="1">'], finish_reason: 'length' },
      {
        chunks: ['正文一</doc>\n<doc op="replace" block="2">正文二</doc>\n说明文字'],
        finish_reason: 'stop'
      }
    ];
    h.finalChunks = ['完成说明。'];
    const res = await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    expect(db.editDocument.mock.calls[0][1].ops).toEqual([
      { action: 'replace', blockId: 1, markdown: '正文一' },
      { action: 'replace', blockId: 2, markdown: '正文二' }
    ]);
    const finalizeText = JSON.stringify(h.snapshots.at(-1).body.messages);
    expect(finalizeText).toContain('说明文字');
    expect(finalizeText).not.toContain('正文一');
    expect(finalizeText).not.toContain('正文二');
    expect(finalizeText).not.toContain('</doc>');
    expect(JSON.stringify(res.assistantResponses)).not.toContain('正文一');
    expect(JSON.stringify(res.assistantResponses)).not.toContain('正文二');
  });

  it('P-1 纯说明续写（标签已闭合后另起文本）完整保留，不被误删', async () => {
    db.getFullDocument.mockResolvedValue({
      docId: 'A',
      title: '报告',
      version: 2,
      blocks: [{ blockId: 1, type: 'paragraph', markdown: '原一' }],
      blockSeq: 1
    });
    h.runs = [
      { chunks: ['<doc op="replace" block="1">正文</doc>'], finish_reason: 'length' },
      { chunks: ['补充说明文字'], finish_reason: 'stop' }
    ];
    h.finalChunks = ['完成说明。'];
    const res = await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    const finalizeText = JSON.stringify(h.snapshots.at(-1).body.messages);
    expect(finalizeText).toContain('补充说明文字');
    expect(finalizeText).not.toContain('</doc>');
    expect(JSON.stringify(res.assistantResponses)).toContain('补充说明文字');
    expect(answerText()).toContain('补充说明文字');
  });

  it('L-3 截断续写轮 assistant 文本的闭合残片/标签噪声不进入 finalize prompt 与 completeMessages', async () => {
    const blocks = [
      { blockId: 1, type: 'paragraph', markdown: '原一' },
      { blockId: 2, type: 'paragraph', markdown: '原二' }
    ];
    db.getFullDocument.mockResolvedValue({
      docId: 'A',
      title: '报告',
      version: 2,
      blocks,
      blockSeq: 2
    });
    h.runs = [
      {
        chunks: ['<doc op="replace" block="1">部分'],
        finish_reason: 'length'
      },
      {
        chunks: ['正文</doc>\n<doc op="replace" block="2">第二段</doc>\n说明文字'],
        finish_reason: 'stop'
      }
    ];
    h.finalChunks = ['完成说明。'];
    const res = await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    const finalizeSnapshot = h.snapshots.at(-1);
    const finalizeText = JSON.stringify(finalizeSnapshot.body.messages);
    expect(finalizeText).not.toContain('</doc>');
    expect(finalizeText).not.toContain('部分正文');
    expect(finalizeText).not.toContain('正文</doc>');
    expect(finalizeText).toContain('说明文字');
    expect(finalizeText).toContain('【文档写入结果】');
    const history = JSON.stringify(res.completeMessages);
    expect(history).not.toContain('</doc>');
    expect(history).not.toContain('部分正文');
    expect(answerText()).toContain('完成说明。');
  });
});

describe('第七轮修复回归（Q-1/Q-5）', () => {
  const directRun = async (over: any = {}) => {
    h.chunks = [];
    h.runIndex = 0;
    h.snapshots = [];
    return runToolCall(baseProps(over));
  };
  const baseBlocks = [
    { blockId: 1, type: 'paragraph', markdown: '原一' },
    { blockId: 2, type: 'paragraph', markdown: '原二' },
    { blockId: 3, type: 'paragraph', markdown: '原三' }
  ];

  it('Q-1 两次截断第二次落在新标签体内：不泄漏未闭合标签体正文', async () => {
    db.getFullDocument.mockResolvedValue({
      docId: 'A',
      title: '报告',
      version: 2,
      blocks: baseBlocks,
      blockSeq: 3
    });
    h.runs = [
      { chunks: ['<doc op="replace" block="1">'], finish_reason: 'length' },
      {
        chunks: ['正文一</doc>\n<doc op="replace" block="2">部分正文2'],
        finish_reason: 'length'
      },
      { chunks: ['续文二</doc>\n说明文字'], finish_reason: 'stop' }
    ];
    h.finalChunks = ['完成说明。'];
    const res = await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    expect(db.editDocument.mock.calls[0][1].ops).toEqual([
      { action: 'replace', blockId: 1, markdown: '正文一' },
      { action: 'replace', blockId: 2, markdown: '部分正文2续文二' }
    ]);
    const finalizeText = JSON.stringify(h.snapshots.at(-1).body.messages);
    expect(finalizeText).toContain('说明文字');
    for (const leaked of ['正文一', '部分正文2', '续文二', '</doc>']) {
      expect(finalizeText).not.toContain(leaked);
      expect(JSON.stringify(res.assistantResponses)).not.toContain(leaked);
      expect(JSON.stringify(res.completeMessages)).not.toContain(leaked);
    }
    expect(JSON.stringify(res.assistantResponses)).toContain('说明文字');
  });

  it('Q-1 续写外部文本含未闭合 <doc> 及其后说明：未闭合标签体全部剥离', async () => {
    db.getFullDocument.mockResolvedValue({
      docId: 'A',
      title: '报告',
      version: 2,
      blocks: baseBlocks,
      blockSeq: 3
    });
    h.runs = [
      { chunks: ['<doc op="replace" block="1">正文</doc>'], finish_reason: 'length' },
      {
        chunks: ['前说明\n<doc op="replace" block="2">未闭合正文\n后说明'],
        finish_reason: 'stop'
      }
    ];
    h.finalChunks = ['完成说明。'];
    const res = await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    const finalizeText = JSON.stringify(h.snapshots.at(-1).body.messages);
    expect(finalizeText).toContain('前说明');
    expect(finalizeText).not.toContain('未闭合正文');
    expect(finalizeText).not.toContain('后说明');
    expect(finalizeText).not.toContain('</doc>');
    for (const leaked of ['未闭合正文', '后说明']) {
      expect(JSON.stringify(res.assistantResponses)).not.toContain(leaked);
      expect(JSON.stringify(res.completeMessages)).not.toContain(leaked);
    }
    expect(JSON.stringify(res.assistantResponses)).toContain('前说明');
  });

  it('Q-1 同消息多标签混合闭合/未闭合：仅保留标签外说明', async () => {
    db.getFullDocument.mockResolvedValue({
      docId: 'A',
      title: '报告',
      version: 2,
      blocks: baseBlocks,
      blockSeq: 3
    });
    h.runs = [
      { chunks: ['<doc op="replace" block="1">'], finish_reason: 'length' },
      {
        chunks: [
          '正文一</doc>\n说明一\n<doc op="replace" block="2">正文二</doc>\n说明二\n<doc op="replace" block="3">未闭合正文'
        ],
        finish_reason: 'stop'
      }
    ];
    h.finalChunks = ['完成说明。'];
    const res = await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    expect(db.editDocument.mock.calls[0][1].ops).toEqual([
      { action: 'replace', blockId: 1, markdown: '正文一' },
      { action: 'replace', blockId: 2, markdown: '正文二' }
    ]);
    const finalizeText = JSON.stringify(h.snapshots.at(-1).body.messages);
    const visible = JSON.stringify(res.assistantResponses);
    expect(finalizeText).toContain('说明一');
    expect(finalizeText).toContain('说明二');
    expect(visible).toContain('说明一');
    expect(visible).toContain('说明二');
    for (const leaked of ['正文一', '正文二', '未闭合正文', '</doc>']) {
      expect(finalizeText).not.toContain(leaked);
      expect(visible).not.toContain(leaked);
      expect(JSON.stringify(res.completeMessages)).not.toContain(leaked);
    }
  });

  it('Q-1 完整闭合标签后说明保留（续写从标签外开始）', async () => {
    db.getFullDocument.mockResolvedValue({
      docId: 'A',
      title: '报告',
      version: 2,
      blocks: baseBlocks,
      blockSeq: 3
    });
    h.runs = [
      { chunks: ['<doc op="replace" block="1">正文</doc>'], finish_reason: 'length' },
      {
        chunks: ['<doc op="replace" block="2">正文二</doc>\n说明文字'],
        finish_reason: 'stop'
      }
    ];
    h.finalChunks = ['完成说明。'];
    const res = await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    const finalizeText = JSON.stringify(h.snapshots.at(-1).body.messages);
    expect(finalizeText).toContain('说明文字');
    expect(finalizeText).not.toContain('正文二');
    expect(finalizeText).not.toContain('</doc>');
    expect(JSON.stringify(res.assistantResponses)).toContain('说明文字');
    expect(JSON.stringify(res.assistantResponses)).not.toContain('正文二');
    expect(JSON.stringify(res.completeMessages)).not.toContain('正文二');
  });

  it('Q-5 续写轮含工具调用 + 后续纯说明：按消息顺序推进状态，后续说明不被清空', async () => {
    db.getFullDocument.mockResolvedValue({
      docId: 'A',
      title: '报告',
      version: 2,
      blocks: baseBlocks,
      blockSeq: 3
    });
    h.runs = [
      { chunks: ['<doc op="replace" block="1">'], finish_reason: 'length' },
      { chunks: ['正文</doc>'], finish_reason: 'stop' }
    ];
    h.continuationFollowupExplanation = '后续说明文字';
    h.finalChunks = ['完成说明。'];
    const res = await directRun({ documentContext: { enabled: true, docId: 'A', version: 2 } });
    expect(db.editDocument.mock.calls[0][1].ops).toEqual([
      { action: 'replace', blockId: 1, markdown: '正文' }
    ]);
    const finalizeText = JSON.stringify(h.snapshots.at(-1).body.messages);
    expect(finalizeText).toContain('后续说明文字');
    expect(finalizeText).not.toContain('</doc>');
    const visible = JSON.stringify(res.assistantResponses);
    expect(visible).toContain('后续说明文字');
    expect(visible).not.toContain('</doc>');
    expect(answerText()).toContain('后续说明文字');
  });
});

describe('正文保留标签与模型历史裁剪', () => {
  const tag = (body: string) => `<doc op="replace" block="3">${body}</doc>`;
  const documentContext = { enabled: true, docId: 'A', version: 2 };
  const storedText = (res: any) =>
    res.assistantResponses
      .filter((value: any) => value.text?.content)
      .map((value: any) => value.text.content)
      .join('\n');

  it('开关关闭时回答流与落库正文都不含标签，行为与改造前一致', async () => {
    const res = await run([`按批注修改。\n${tag('新内容')}\n完成。`], { documentContext });
    expect(answerText()).not.toContain('<doc op=');
    expect(storedText(res)).not.toContain('<doc op=');
    expect(storedText(res)).toContain('已替换第 3 段');
  });

  it('开关开启后标签原文进入回答流，成功时只输出一行版本确认，落库正文顺序一致', async () => {
    vi.stubEnv('DOCUMENT_TAG_INLINE', 'on');
    const res = await run([`按批注修改。\n${tag('新内容')}\n完成。`], { documentContext });
    const text = answerText();
    expect(text).toContain(tag('新内容'));
    expect(text.indexOf('按批注修改。')).toBeLessThan(text.indexOf('<doc op='));
    // 卡片标题已说明操作，成功回执合并为一行版本确认
    expect(text).not.toContain('已替换第 3 段');
    expect(text.indexOf('</doc>')).toBeLessThan(text.indexOf('文档已更新到 v3'));
    expect(text.indexOf('文档已更新到 v3')).toBeLessThan(text.indexOf('完成。'));
    const stored = storedText(res);
    expect(stored).toContain(tag('新内容'));
    expect(stored).not.toContain('已替换第 3 段');
    expect(stored.indexOf('</doc>')).toBeLessThan(stored.indexOf('文档已更新到 v3'));
    expect(stored.indexOf('文档已更新到 v3')).toBeLessThan(stored.indexOf('完成。'));
    // 编辑器的草稿预览不受影响
    expect(events(SseResponseEventEnum.documentDraft).length).toBeGreaterThan(0);
  });

  it('开关开启后标签写入失败时，失败提示同样放在标签之后', async () => {
    vi.stubEnv('DOCUMENT_TAG_INLINE', 'on');
    const res = await run(['改一段。\n<doc op="replace" block="99">新内容</doc>\n说明。'], {
      documentContext
    });
    const text = answerText();
    expect(text).toContain('[文档写入失败');
    expect(text.indexOf('</doc>')).toBeLessThan(text.indexOf('[文档写入失败'));
    const stored = storedText(res);
    expect(stored.indexOf('</doc>')).toBeLessThan(stored.indexOf('[文档写入失败'));
  });

  it('开关开启时修订建议模式同样保留标签，服务端说明放在标签之后', async () => {
    vi.stubEnv('DOCUMENT_TAG_REVIEW', 'on');
    vi.stubEnv('DOCUMENT_TAG_INLINE', 'on');
    const res = await run(['<doc op="replace" block="3">改写旧段</doc>\n'], { documentContext });
    expect(events(SseResponseEventEnum.documentProposal)).toHaveLength(1);
    const stored = storedText(res);
    expect(answerText().trimEnd().startsWith(tag('改写旧段'))).toBe(true);
    expect(stored.startsWith(tag('改写旧段'))).toBe(true);
  });

  it('发给模型的历史去掉服务端回执，只保留最近两个写入轮次的标签', async () => {
    const history = [1, 2, 3].flatMap((round) => [
      { role: 'user', content: `第 ${round} 次要求` },
      {
        role: 'assistant',
        content: `第 ${round} 次说明\n${tag(`正文${round}`)}\n已替换第 3 段（v${round + 1}）`
      }
    ]);
    await run([`按批注修改。\n${tag('新内容')}`], {
      messages: [...history, { role: 'user', content: '现在' }],
      documentContext
    });
    const sent = JSON.stringify(h.snapshots[0].body.messages);
    expect(sent).not.toContain('已替换第 3 段');
    expect(sent).toContain('正文3');
    expect(sent).toContain('正文2');
    expect(sent).not.toContain('正文1');
  });

  it('结果续轮里模型输出的工具调用标记不会显示给用户', async () => {
    // 结果续轮不提供工具，模型仍按系统提示词写出了“更新计划”的工具调用标记
    h.finalChunks = [
      '<! DSML | calls>\n<| DSML | invoke name="update_plan">',
      '<| DSML | parameter name="updates" string="false">[{"id":"a","status":"done"}]<| DSML | parameter>',
      '</ DSML | invoke>\n</ DSML | calls>'
    ];
    h.chunks = [`按批注修改。\n${tag('新内容')}`];
    h.runs = [];
    h.runIndex = 0;
    h.snapshots = [];
    const res = await runToolCall(baseProps({ documentContext }));
    expect(db.editDocument).toHaveBeenCalled();
    expect(answerText()).toContain('已替换第 3 段');
    expect(answerText()).not.toContain('DSML');
    expect(JSON.stringify(res.assistantResponses)).not.toContain('DSML');
  });

  it('page 操作把指定段落设为横向页，正文不变', async () => {
    const res = await run(['<doc op="page" block="5" landscape="true"></doc>'], {
      documentContext
    });
    expect(db.editDocument).toHaveBeenCalledTimes(1);
    expect(db.editDocument.mock.calls[0][1].ops).toEqual([
      { action: 'landscape', blockId: 5, landscape: true }
    ]);
    expect(answerText()).toContain('已将第 5 段设为横向页');
    expect(JSON.stringify(res.assistantResponses)).toContain('已将第 5 段设为横向页');
  });

  it('创建报告时正文里的横向页标记原样交给保存接口', async () => {
    const body =
      '第一段\n\n<!-- landscape -->\n| a | b |\n| --- | --- |\n| 1 | 2 |\n<!-- /landscape -->\n\n结束';
    await run([`<doc op="create" title="新报告">${body}</doc>`], { documentContext });
    expect(db.createDocument).toHaveBeenCalledTimes(1);
    expect(db.createDocument.mock.calls[0][1]).toMatchObject({
      title: '新报告',
      markdown: body
    });
  });

  it('DOCUMENT_HISTORY_TRIM=off 时历史不裁剪，只去掉定位注释', async () => {
    vi.stubEnv('DOCUMENT_HISTORY_TRIM', 'off');
    await run([`按批注修改。\n${tag('新内容')}`], {
      messages: [
        {
          role: 'assistant',
          content: '说明\n<!-- doc:replace doc=A block=3 -->\n已替换第 3 段（v3）'
        },
        { role: 'user', content: '现在' }
      ],
      documentContext
    });
    const sent = JSON.stringify(h.snapshots[0].body.messages);
    expect(sent).not.toContain('<!-- doc:');
    expect(sent).toContain('已替换第 3 段');
  });
});
