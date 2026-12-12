import { NextAPI } from '@/service/middleware/entry';
import { authChatDocument } from '@/service/support/permission/auth/document';
import { getDocument } from '@fastgpt/service/core/chat/document/controller';
import type { ApiRequestProps } from '@fastgpt/service/type/next';
import z from 'zod';

export async function handler(req: ApiRequestProps) {
  const docId = z.string().min(1).parse(req.query.docId);
  return getDocument(await authChatDocument(req), docId);
}

export default NextAPI(handler);
