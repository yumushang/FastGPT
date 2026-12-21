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
  order: z.number().int().positive()
});
export type DocumentAnnotation = z.infer<typeof documentAnnotationSchema>;

export const ANNOTATION_MAX_COUNT = 50;
export const ANNOTATION_NOTE_MAX_TOTAL = 20000;
export const ANNOTATION_ANCHOR_MAX_TOTAL = 100000;

/** 批注数组：条数/长度上限，id、order、blockId 不可重复 */
export const documentAnnotationsSchema = z
  .array(documentAnnotationSchema)
  .min(1)
  .max(ANNOTATION_MAX_COUNT)
  .superRefine((list, ctx) => {
    const ids = new Set<string>();
    const orders = new Set<number>();
    const blockIds = new Set<number>();
    let noteLength = 0;
    let anchorLength = 0;
    list.forEach((annotation, index) => {
      if (ids.has(annotation.id))
        ctx.addIssue({ code: 'custom', path: [index, 'id'], message: '批注 id 重复' });
      ids.add(annotation.id);
      if (orders.has(annotation.order))
        ctx.addIssue({ code: 'custom', path: [index, 'order'], message: '批注 order 重复' });
      orders.add(annotation.order);
      if (blockIds.has(annotation.blockId))
        ctx.addIssue({
          code: 'custom',
          path: [index, 'blockId'],
          message: '批注 blockId 重复'
        });
      blockIds.add(annotation.blockId);
      noteLength += annotation.note.length;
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
export const documentEditSchema = z.strictObject({
  docId: documentIdSchema,
  expectedVersion: z.number().int().positive(),
  ops: z
    .array(
      z.discriminatedUnion('action', [
        z.strictObject({ action: z.literal('insert'), blockId: offset, markdown }),
        z.strictObject({ action: z.literal('replace'), blockId, markdown }),
        z.strictObject({ action: z.literal('delete'), blockId }),
        z.strictObject({
          action: z.literal('replace_text'),
          blockId,
          oldContent: z.string().min(1),
          newContent: z.string()
        })
      ])
    )
    .min(1)
    .max(100)
});
