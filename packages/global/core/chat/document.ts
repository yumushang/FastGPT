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
