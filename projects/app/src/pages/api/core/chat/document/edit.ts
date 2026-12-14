import { NextAPI } from '@/service/middleware/entry';
import { authDocumentEdit } from '@/service/support/permission/auth/document';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { documentEditSchema } from '@fastgpt/global/core/chat/document';
import { editDocument } from '@fastgpt/service/core/chat/document/controller';
import type { ApiRequestProps } from '@fastgpt/service/type/next';
import z from 'zod';

const bodySchema = documentEditSchema.extend({
  appId: ObjectIdSchema,
  chatId: z.string().min(1),
  requestId: z.string().trim().min(1).max(128)
});

export async function handler(req: ApiRequestProps) {
  const { appId, chatId, requestId, ...edit } = bodySchema.parse(req.body);
  const scope = await authDocumentEdit(req, { appId, chatId });
  return editDocument(scope, { ...edit, requestId: `manual:${requestId}` });
}

export default NextAPI(handler);
export const config = { api: { bodyParser: { sizeLimit: '20mb' } } };
