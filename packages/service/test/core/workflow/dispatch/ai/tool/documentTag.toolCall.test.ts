import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({
  getDocument: vi.fn(),
  createDocument: vi.fn(),
  editDocument: vi.fn()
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

beforeEach(() => {
  vi.clearAllMocks();
  db.getDocument.mockResolvedValue({
    docId: 'A',
    title: '报告',
    version: 2,
    blocks: [{ blockId: 3, type: 'p', markdown: '旧' }]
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
    // 转正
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
  });

  it('整段替换：预览带目标与基线版本，成功发更新；块不存在则失败且不写入', async () => {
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
    expect(events(SseResponseEventEnum.documentUpdate)[0].data).toMatchObject({ version: 3 });
    expect(db.editDocument).toHaveBeenCalled();

    emit.mockClear();
    db.editDocument.mockClear();
    await run(['<doc op="replace" block="99">不存在</doc>'], ctx);
    expect(db.editDocument).not.toHaveBeenCalled();
    expect(events(SseResponseEventEnum.documentUpdate)).toHaveLength(0);
    expect(answerText()).toContain('文档写入失败');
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
});
