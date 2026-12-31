import { z } from 'zod';

const blockId = z.number().int().positive();
const offset = z.number().int().nonnegative();
export const documentIdSchema = z.string().regex(/^[\w-]{1,128}$/);
export const documentSelectionSchema = z.strictObject({
  startBlockId: blockId,
  endBlockId: blockId,
  startOffset: offset,
  endOffset: offset,
  text: z.string().refine((text) => !!text.trim())
});
export type DocumentSelection = z.infer<typeof documentSelectionSchema>;

export const documentAnnotationSchema = z.strictObject({
  id: z.string().min(1).max(64),
  blockId: z.number().int().positive(),
  anchorText: z.string().min(1),
  // 用户实际选中的片段（可为块内局部，如表格某列表头）；缺省表示整块。
  selectedText: z.string().trim().min(1).max(20000).optional(),
  note: z.string().trim().min(1).max(2000),
  order: z.number().int().positive(),
  // 跨块的一条意见拆成多行时共用 groupId：同组 order 必须一致，展示与计数按组合并。
  groupId: z.string().min(1).max(64).optional()
});
export type DocumentAnnotation = z.infer<typeof documentAnnotationSchema>;

export const ANNOTATION_MAX_COUNT = 50;
export const ANNOTATION_NOTE_MAX_TOTAL = 20000;
export const ANNOTATION_ANCHOR_MAX_TOTAL = 100000;

/** 批注数组：条数/长度上限，id 不可重复，order 按意见组（groupId）唯一；同一块允许多条批注 */
export const documentAnnotationsSchema = z
  .array(documentAnnotationSchema)
  .min(1)
  .max(ANNOTATION_MAX_COUNT)
  .superRefine((list, ctx) => {
    const ids = new Set<string>();
    const orderGroups = new Map<number, string>();
    const groupOrders = new Map<string, number>();
    const noteGroups = new Set<string>();
    let noteLength = 0;
    let anchorLength = 0;
    list.forEach((annotation, index) => {
      if (ids.has(annotation.id))
        ctx.addIssue({ code: 'custom', path: [index, 'id'], message: '批注 id 重复' });
      ids.add(annotation.id);
      const group = annotation.groupId ?? `row:${annotation.id}`;
      const groupOrder = groupOrders.get(group);
      if (groupOrder !== undefined && groupOrder !== annotation.order)
        ctx.addIssue({
          code: 'custom',
          path: [index, 'order'],
          message: '同组批注 order 必须一致'
        });
      groupOrders.set(group, annotation.order);
      const orderGroup = orderGroups.get(annotation.order);
      if (orderGroup !== undefined && orderGroup !== group)
        ctx.addIssue({ code: 'custom', path: [index, 'order'], message: '批注 order 重复' });
      orderGroups.set(annotation.order, group);
      if (!noteGroups.has(group)) {
        noteGroups.add(group);
        noteLength += annotation.note.length;
      }
      anchorLength += annotation.anchorText.length;
    });
    if (noteLength > ANNOTATION_NOTE_MAX_TOTAL)
      ctx.addIssue({
        code: 'custom',
        message: `批注意见合计不能超过 ${ANNOTATION_NOTE_MAX_TOTAL} 字`
      });
    if (anchorLength > ANNOTATION_ANCHOR_MAX_TOTAL)
      ctx.addIssue({
        code: 'custom',
        message: `批注原文合计不能超过 ${ANNOTATION_ANCHOR_MAX_TOTAL} 字`
      });
  });

/** metadata.document 的文档目标分支：选区与批注互斥 */
export const documentTargetSchema = z
  .strictObject({
    enabled: z.literal(true),
    docId: documentIdSchema,
    version: z.number().int().positive(),
    selection: documentSelectionSchema.optional(),
    annotations: documentAnnotationsSchema.optional()
  })
  .superRefine((doc, ctx) => {
    if (doc.selection && doc.annotations) {
      ctx.addIssue({
        code: 'custom',
        path: ['annotations'],
        message: '选区与批注不能同时提供'
      });
    }
  });

const markdown = z.string().min(1);
const landscape = z.boolean().optional();
export const documentEditSchema = z.strictObject({
  docId: documentIdSchema,
  expectedVersion: z.number().int().positive(),
  ops: z
    .array(
      z.discriminatedUnion('action', [
        z.strictObject({ action: z.literal('insert'), blockId: offset, markdown, landscape }),
        z.strictObject({ action: z.literal('replace'), blockId, markdown, landscape }),
        z.strictObject({ action: z.literal('delete'), blockId }),
        z.strictObject({
          action: z.literal('replace_text'),
          blockId,
          oldContent: z.string().min(1),
          newContent: z.string()
        }),
        // 只切换内容块的横向页标记，不改正文
        z.strictObject({ action: z.literal('landscape'), blockId, landscape: z.boolean() })
      ])
    )
    .min(1)
    .max(100)
});
