import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createDocumentDrafts } from '../../../../../../core/workflow/dispatch/ai/tool/documentDraft';
import { getWorkflowResponseWrite } from '../../../../../../core/workflow/dispatch/utils/index';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { ChatDispatchProps } from '@fastgpt/global/core/workflow/runtime/type';

const db = vi.hoisted(() => ({
  resolveScope: vi.fn(),
  getDocument: vi.fn(),
  createDocument: vi.fn(),
  editDocument: vi.fn()
}));
vi.mock('../../../../../../core/chat/document/controller', () => db);

const emit = vi.fn();
const doc = {
  docId: 'A',
  title: '报告',
  version: 3,
  blocks: [{ blockId: 0 }, { blockId: 3 }, { blockId: 9 }]
};
const props = {
  documentContext: { enabled: true },
  stream: true,
  chatId: 'chat',
  uid: 'user',
  responseChatItemId: 'turn1',
  runningAppInfo: { teamId: 'team', id: 'app' },
  workflowStreamResponse: emit
} as unknown as ChatDispatchProps;
const drafts = () => createDocumentDrafts(props)!;
const feed = (text: string, size = 1) => {
  const d = drafts();
  d.start('call1', 'doc_create', text.slice(0, 1));
  for (let i = 1; i < text.length; i += size) d.append('call1', text.slice(i, i + size));
  return d.finish('call1', 'doc_create');
};

describe('document draft', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    db.resolveScope.mockResolvedValue({});
    db.getDocument.mockResolvedValue(doc);
  });
  afterEach(() => vi.useRealTimers());

  it('选区草稿按授权版本流式发送片段，不允许模型指定其他目标', async () => {
    const selection = { startBlockId: 3, endBlockId: 3, startOffset: 1, endOffset: 2, text: '乙' };
    const documentContext = { enabled: true as const, docId: 'A', version: 3, selection };
    const d = createDocumentDrafts({ ...props, documentContext })!;
    db.getDocument.mockResolvedValue({ ...doc, blocks: [{ blockId: 3, markdown: '甲乙' }] });
    const name = 'doc_rewrite_selection';
    d.start('a', name, '{"markdown":"新');
    await vi.advanceTimersByTimeAsync(51);
    expect(emit).toHaveBeenCalledWith({
      event: 'documentDraft',
      data: {
        action: 'rewrite_selection',
        draftId: JSON.stringify(['turn1', 'a']),
        seq: 1,
        phase: 'delta',
        text: '新',
        docId: 'A',
        baseVersion: 3,
        blockId: 3,
        opIndex: 0
      }
    });
    d.append('a', '稿"}');
    const handle = await d.finish('a', name);
    expect(emit.mock.calls[1][0].data.text).toBe('稿');
    handle?.fail();
    expect(emit.mock.calls[2][0].data.phase).toBe('failed');
    d.start('b', 'doc_create', '{"markdown":"X"}');
    d.start('c', name, '{"docId":"B","markdown":"X"}');
    db.getDocument.mockResolvedValue({ ...doc, blocks: [{ blockId: 3, markdown: '甲丙' }] });
    d.start('d', name, '{"markdown":"X"}');
    await vi.advanceTimersByTimeAsync(51);
    expect(emit).toHaveBeenCalledTimes(3);
    expect(db.editDocument).not.toHaveBeenCalled();
    d.close();
  });

  it('sends the first create chunk and only new text, ordered from seq 1', async () => {
    const text = JSON.stringify({ title: 'T', markdown: '# 标题\n正文😀"\\' });
    const done = feed(text, 7);
    await vi.advanceTimersByTimeAsync(50);
    expect(db.resolveScope).toHaveBeenCalledWith({
      teamId: 'team',
      appId: 'app',
      uid: 'user',
      chatId: 'chat'
    });
    await done;
    const deltas = emit.mock.calls.map((c) => c[0].data);
    expect(deltas.map((d) => d.seq)).toEqual(deltas.map((_, i) => i + 1));
    expect(deltas[0]).toMatchObject({ phase: 'delta', action: 'create', opIndex: 0 });
    expect(deltas[0].text.length).toBeGreaterThan(0);
    deltas.forEach((d) => expect(d).not.toHaveProperty('docId'));
    expect(deltas.map((d) => d.text).join('')).toBe('# 标题\n正文😀"\\');
    expect(deltas.at(-1).title).toBe('T');
    deltas.forEach((d) => expect(d.draftId).toBe(JSON.stringify(['turn1', 'call1'])));
  });

  it('decodes ops field by field and validates against the real document before sending', async () => {
    const d = drafts();
    const text = JSON.stringify({
      expectedVersion: 3,
      docId: 'A',
      ops: [
        { markdown: '新段', action: 'insert', blockId: 0 },
        { action: 'replace_text', blockId: 3, oldContent: '旧', newContent: '新' },
        { action: 'delete', blockId: 9 },
        { action: 'replace', blockId: 404, markdown: 'x' },
        { action: 'delete', blockId: 9 }
      ]
    });
    d.start('call1', 'doc_edit', text.slice(0, 1));
    for (let i = 1; i < text.length; i += 5) d.append('call1', text.slice(i, i + 5));
    const done = d.finish('call1', 'doc_edit');
    await vi.advanceTimersByTimeAsync(50);
    await done;
    const deltas = emit.mock.calls.map((c) => c[0].data);
    expect(deltas.map((d) => [d.action, d.opIndex, d.text])).toEqual([
      ['insert', 0, '新段'],
      ['replace_text', 1, '新'],
      ['delete', 2, ''],
      // opIndex keeps the second delete distinguishable; the formal write rejects it
      ['delete', 4, '']
    ]);
    deltas.forEach((d) => expect(d).toMatchObject({ docId: 'A', baseVersion: 3, phase: 'delta' }));
    expect(deltas[0].blockId).toBe(0);
    expect(deltas[2].blockId).toBe(9);
  });

  it('sends nothing when the base version is stale or the chat is invalid', async () => {
    db.getDocument.mockResolvedValue({ ...doc, version: 4 });
    {
      const d = drafts();
      const text = JSON.stringify({
        docId: 'A',
        expectedVersion: 3,
        ops: [{ action: 'delete', blockId: 9 }]
      });
      d.start('c', 'doc_edit', text[0]);
      for (let i = 1; i < text.length; i++) d.append('c', text[i]);
      await d.finish('c', 'doc_edit');
    }
    expect(emit).not.toHaveBeenCalled();
    db.getDocument.mockResolvedValue(doc);
    db.resolveScope.mockRejectedValue(new Error('no chat'));
    await feed('{"title":"T","markdown":"a"}');
    expect(emit).not.toHaveBeenCalled();
  });

  it('is disabled without stream, context, stream response or a real chat', () => {
    const off = { ...props, stream: false } as ChatDispatchProps;
    expect(createDocumentDrafts(off)).toBeUndefined();
    expect(
      createDocumentDrafts({ ...props, documentContext: undefined } as ChatDispatchProps)
    ).toBeUndefined();
    expect(
      createDocumentDrafts({ ...props, chatId: undefined } as unknown as ChatDispatchProps)
    ).toBeUndefined();
    expect(drafts()).toBeDefined();
  });

  it('reports failed with draftId and seq after a broken draft', async () => {
    const d = drafts();
    d.start('call1', 'doc_create', '{"title":"T","markdown":"abc');
    await vi.advanceTimersByTimeAsync(50);
    d.append('call1', '"x"}');
    const done = d.finish('call1', 'doc_edit');
    expect(emit.mock.calls.at(-1)?.[0].data).toMatchObject({
      phase: 'failed',
      draftId: JSON.stringify(['turn1', 'call1'])
    });
    expect(emit.mock.calls.at(-1)?.[0].data.seq).toBeGreaterThan(1);
    await done;
  });

  it('keeps parallel calls isolated', async () => {
    const d = drafts();
    const a = '{"title":"甲","markdown":"AAA"}';
    const b = JSON.stringify({
      docId: 'A',
      expectedVersion: 3,
      ops: [{ action: 'insert', blockId: 0, markdown: 'B' }]
    });
    d.start('a', 'doc_create', a[0]);
    d.start('b', 'doc_edit', b[0]);
    for (let i = 1; i < Math.max(a.length, b.length); i++) {
      if (i < a.length) d.append('a', a[i]);
      if (i < b.length) d.append('b', b[i]);
    }
    await vi.advanceTimersByTimeAsync(50);
    await Promise.all([d.finish('a', 'doc_create'), d.finish('b', 'doc_edit')]);
    const ids = emit.mock.calls.map((c) => c[0].data.draftId);
    expect(new Set(ids).size).toBe(2);
    emit.mock.calls.forEach((c) => {
      const { draftId, text } = c[0].data;
      expect(text).toBe(draftId.includes('"a"') ? 'AAA' : 'B');
    });
  });

  it('stops buffering when the target is unknown and releases the timer', async () => {
    const d = drafts();
    d.start('c', 'doc_edit', '{"ops":[{"action":"insert","blockId":0,"markdown":"');
    d.append('c', 'x'.repeat(70000));
    expect(emit).not.toHaveBeenCalled();
    await d.finish('c', 'doc_edit');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not skip Redis for formal updates', () => {
    const enqueueRaw = vi.fn();
    const write = getWorkflowResponseWrite({
      detail: true,
      streamResponse: true,
      streamResumeMirror: { enqueueRaw }
    });
    write({
      event: SseResponseEventEnum.documentDraft,
      data: { draftId: 'd', seq: 1, phase: 'failed' }
    });
    expect(enqueueRaw).not.toHaveBeenCalled();
    write({
      event: SseResponseEventEnum.documentProposal,
      data: { proposalSetId: 's', proposalId: 'p' }
    });
    expect(enqueueRaw).not.toHaveBeenCalled();
    write({ event: SseResponseEventEnum.documentUpdate, data: { docId: 'A' } });
    expect(enqueueRaw).toHaveBeenCalledTimes(1);
  });
});
