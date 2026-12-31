import { describe, expect, it } from 'vitest';
import {
  documentAnnotationsSchema,
  documentTargetSchema,
  type DocumentAnnotation
} from '@fastgpt/global/core/chat/document';
import { resolveAnnotations } from '../../../core/chat/document/selection';
import type { DocumentSnapshot } from '../../../core/chat/document/type';

const annotation = (over: Partial<DocumentAnnotation> = {}): DocumentAnnotation => ({
  id: 'a1',
  blockId: 1,
  anchorText: '原文',
  note: '补充依据',
  order: 1,
  ...over
});

const target = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  docId: 'D',
  version: 1,
  ...over
});

describe('documentAnnotationsSchema', () => {
  it('接受合法批注并拒绝多余字段', () => {
    expect(documentAnnotationsSchema.safeParse([annotation()]).success).toBe(true);
    expect(documentAnnotationsSchema.safeParse([{ ...annotation(), extra: 1 }]).success).toBe(
      false
    );
    expect(documentAnnotationsSchema.safeParse([annotation({ note: '   ' })]).success).toBe(false);
    expect(
      documentAnnotationsSchema.safeParse([annotation({ note: '字'.repeat(2001) })]).success
    ).toBe(false);
  });

  it('拒绝重复的 id/order，允许同块多条批注', () => {
    expect(
      documentAnnotationsSchema.safeParse([
        annotation({ id: 'a1', order: 1, blockId: 1 }),
        annotation({ id: 'a1', order: 2, blockId: 2 })
      ]).success
    ).toBe(false);
    expect(
      documentAnnotationsSchema.safeParse([
        annotation({ id: 'a1', order: 1, blockId: 1 }),
        annotation({ id: 'a2', order: 1, blockId: 2 })
      ]).success
    ).toBe(false);
    expect(
      documentAnnotationsSchema.safeParse([
        annotation({ id: 'a1', order: 1, blockId: 1 }),
        annotation({ id: 'a2', order: 2, blockId: 1 })
      ]).success
    ).toBe(true);
  });

  it('跨块同一条意见：同 groupId 共用 order 通过，组内 order 不一致拒绝', () => {
    expect(
      documentAnnotationsSchema.safeParse([
        annotation({ id: 'a1', order: 1, blockId: 1, groupId: 'g1' }),
        annotation({ id: 'a2', order: 1, blockId: 2, groupId: 'g1' })
      ]).success
    ).toBe(true);
    expect(
      documentAnnotationsSchema.safeParse([
        annotation({ id: 'a1', order: 1, blockId: 1, groupId: 'g1' }),
        annotation({ id: 'a2', order: 2, blockId: 2, groupId: 'g1' })
      ]).success
    ).toBe(false);
    // 不同组不能共用 order
    expect(
      documentAnnotationsSchema.safeParse([
        annotation({ id: 'a1', order: 1, blockId: 1, groupId: 'g1' }),
        annotation({ id: 'a2', order: 1, blockId: 2, groupId: 'g2' })
      ]).success
    ).toBe(false);
  });

  it('意见长度按组只计一次', () => {
    const long = '字'.repeat(2000);
    // 同一条意见拆成 11 行：按组只计一次（2000 字）应通过
    const grouped = Array.from({ length: 11 }, (_, i) =>
      annotation({ id: `g${i}`, order: 1, blockId: i + 1, note: long, groupId: 'g1' })
    );
    expect(documentAnnotationsSchema.safeParse(grouped).success).toBe(true);
    // 11 条独立意见：合计 22000 字超限应拒绝
    const ungrouped = Array.from({ length: 11 }, (_, i) =>
      annotation({ id: `u${i}`, order: i + 1, blockId: i + 1, note: long })
    );
    expect(documentAnnotationsSchema.safeParse(ungrouped).success).toBe(false);
  });

  it('限制条数、意见合计与原文合计上限', () => {
    expect(documentAnnotationsSchema.safeParse([]).success).toBe(false);
    const many = Array.from({ length: 51 }, (_, i) =>
      annotation({ id: `a${i}`, blockId: i + 1, order: i + 1 })
    );
    expect(documentAnnotationsSchema.safeParse(many).success).toBe(false);
    const longNotes = Array.from({ length: 11 }, (_, i) =>
      annotation({
        id: `a${i}`,
        blockId: i + 1,
        order: i + 1,
        note: '见'.repeat(2000)
      })
    );
    expect(documentAnnotationsSchema.safeParse(longNotes).success).toBe(false);
    const longAnchors = Array.from({ length: 4 }, (_, i) =>
      annotation({
        id: `a${i}`,
        blockId: i + 1,
        order: i + 1,
        anchorText: '文'.repeat(30000)
      })
    );
    expect(documentAnnotationsSchema.safeParse(longAnchors).success).toBe(false);
  });

  it('metadata.document 目标分支：选区与批注互斥', () => {
    const selection = {
      startBlockId: 1,
      endBlockId: 1,
      startOffset: 0,
      endOffset: 2,
      text: '原文'
    };
    expect(documentTargetSchema.safeParse(target({ annotations: [annotation()] })).success).toBe(
      true
    );
    expect(documentTargetSchema.safeParse(target({ selection })).success).toBe(true);
    expect(
      documentTargetSchema.safeParse(target({ selection, annotations: [annotation()] })).success
    ).toBe(false);
    expect(
      documentTargetSchema.safeParse(target({ annotations: [{ ...annotation(), extra: 1 }] }))
        .success
    ).toBe(false);
  });
});

describe('resolveAnnotations', () => {
  const doc: DocumentSnapshot = {
    docId: 'D',
    title: '报告',
    version: 2,
    blocks: [
      { blockId: 1, type: 'paragraph', markdown: '第一段' },
      { blockId: 2, type: 'paragraph', markdown: '第二段' }
    ]
  };

  it('通过版本、块存在与原文全等校验', () => {
    const list = [annotation({ blockId: 2, anchorText: '第二段' })];
    expect(resolveAnnotations(doc, { docId: 'D', version: 2, annotations: list })).toEqual(list);
  });

  it('selectedText 可选项：位于批注块原文内才通过，否则拒绝', () => {
    const list = [annotation({ blockId: 2, anchorText: '第二段', selectedText: '二' })];
    expect(resolveAnnotations(doc, { docId: 'D', version: 2, annotations: list })).toEqual(list);
    expect(() =>
      resolveAnnotations(doc, {
        docId: 'D',
        version: 2,
        annotations: [annotation({ blockId: 2, anchorText: '第二段', selectedText: '不存在' })]
      })
    ).toThrow('批注选中片段不匹配');
  });

  it('拒绝空批注、版本/文档不一致、块不存在与原文不匹配', () => {
    const ok = annotation({ blockId: 2, anchorText: '第二段' });
    expect(() => resolveAnnotations(doc, { docId: 'D', version: 2 })).toThrow('缺少批注');
    expect(() => resolveAnnotations(doc, { docId: 'D', version: 1, annotations: [ok] })).toThrow(
      '版本不匹配'
    );
    expect(() => resolveAnnotations(doc, { docId: 'X', version: 2, annotations: [ok] })).toThrow(
      '版本不匹配'
    );
    expect(() =>
      resolveAnnotations(doc, {
        docId: 'D',
        version: 2,
        annotations: [annotation({ blockId: 9, anchorText: '第二段' })]
      })
    ).toThrow('段落不存在');
    expect(() =>
      resolveAnnotations(doc, {
        docId: 'D',
        version: 2,
        annotations: [annotation({ blockId: 2, anchorText: '第二' })]
      })
    ).toThrow('批注原文不匹配');
  });
});
