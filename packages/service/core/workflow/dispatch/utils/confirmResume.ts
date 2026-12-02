import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatItemMiniType, UserChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import { chatValue2RuntimePrompt } from '@fastgpt/global/core/chat/adapt';
import { extractDeepestInteractive } from '@fastgpt/global/core/workflow/runtime/utils';
import { getConfirmToolResponseText } from '@fastgpt/global/core/workflow/node/agent/confirmTools';
import type { WorkflowInteractiveResponseType } from '@fastgpt/global/core/workflow/template/system/interactive/type';

// resume 同轮把确认答案写回共享 histories，使子应用/内层节点继承时不再读到挂起占位。
// 判定与文本与 saveChat.updateInteractiveChat 的 DB 写回保持同源，避免双重写分叉。
export const patchConfirmResumeHistories = ({
  histories,
  lastInteractive,
  query
}: {
  histories: ChatItemMiniType[];
  lastInteractive?: WorkflowInteractiveResponseType;
  query: UserChatItemValueItemType[];
}): void => {
  if (!lastInteractive) return;
  const deepest = extractDeepestInteractive(lastInteractive);
  if (deepest.type !== 'userInput' || deepest.params?.confirmCard !== true) return;

  let toolCallId: string | undefined;
  let current: any = lastInteractive;
  let depth = 0;
  while (current && depth < 10) {
    const id = current?.params?.toolParams?.toolCallId;
    if (typeof id === 'string' && id) toolCallId = id;
    current = current?.params?.childrenResponse;
    depth++;
  }
  if (!toolCallId) return;

  const { text } = chatValue2RuntimePrompt(query);
  const answers = (() => {
    try {
      return JSON.parse(text);
    } catch {
      return {};
    }
  })();
  const responseText = getConfirmToolResponseText(answers);

  for (const item of histories) {
    if (item.obj !== ChatRoleEnum.AI) continue;
    for (const val of item.value) {
      const tool =
        val.tools?.find((t) => t.id === toolCallId) ??
        (val.tool?.id === toolCallId ? val.tool : undefined);
      if (tool) {
        tool.response = responseText;
        return;
      }
    }
  }
};
