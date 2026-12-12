import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { OutLinkChatAuthSchema } from '@fastgpt/global/support/permission/chat';
import type { ApiRequestProps } from '@fastgpt/service/type/next';
import z from 'zod';
import { authChatCrud } from './chat';

const querySchema = OutLinkChatAuthSchema.extend({
  appId: ObjectIdSchema,
  chatId: z.string().min(1)
});

export async function authChatDocument(req: ApiRequestProps) {
  if (req.method !== 'GET') throw new Error('Method not allowed');
  const query = querySchema.parse(req.query);
  const { teamId, tmbId, uid, chat } = await authChatCrud({
    req,
    authToken: true,
    authApiKey: true,
    ...query
  });
  // 日志权限会使 authChatCrud 返回其他人的 uid，不能把它当成本次登录身份。
  const teamSpace = query.teamId && query.teamToken;
  const shared = query.shareId && query.outLinkUid;
  if (
    !chat ||
    (teamSpace || shared
      ? chat.outLinkUid !== uid || chat.shareId !== (teamSpace ? undefined : query.shareId)
      : chat.outLinkUid != null || String(chat.tmbId) !== String(tmbId))
  ) {
    throw new Error('会话不存在或无权访问');
  }
  return { teamId: String(teamId), appId: query.appId, chatId: query.chatId, uid: String(uid) };
}
