import { NextAPI } from '@/service/middleware/entry';
import { authChatDocument } from '@/service/support/permission/auth/document';
import { listDocuments } from '@fastgpt/service/core/chat/document/controller';
import type { ApiRequestProps } from '@fastgpt/service/type/next';

export async function handler(req: ApiRequestProps) {
  return listDocuments(await authChatDocument(req));
}

export default NextAPI(handler);
