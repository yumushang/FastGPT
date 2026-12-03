import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';

/** 过程锚点：工具/技能非空，或 reasoning-only（有思考无正文）。{reasoning,text} 合并值不算锚点。 */
const isAnchor = (v: AIChatItemValueItemType) => {
  const hasTool = (v.tools && v.tools.length > 0) || (v.skills && v.skills.length > 0) || !!v.tool;
  const reasoningOnly = !!v.reasoning?.content && !v.text?.content;
  return hasTool || reasoningOnly;
};

/** 专属形态/分步/交互：交既有机制，不参与过程折叠。 */
const hasGuard = (v: AIChatItemValueItemType) =>
  !!(v.interactive || v.plan || v.planStatus || v.stepTitle || v.stepId);

/**
 * 过程/正文切分（hybrid：显式 isFinal 尾段优先，否则位置推断）。
 * 返回 processLen（过程前缀长度）；0 表示不折叠，完全走原渲染路径。
 * 切分最小单位为 value 整体，不构造子对象。
 */
export const splitProcessAndAnswer = (values: AIChatItemValueItemType[]): number => {
  if (!values.length) return 0;
  if (values.some(hasGuard)) return 0;

  let bodyStart: number;
  if (values[values.length - 1]?.text?.isFinal === true) {
    let i = values.length - 1;
    while (i >= 0 && values[i].text?.isFinal === true) i--;
    bodyStart = i + 1;
  } else {
    let lastAnchor = -1;
    values.forEach((v, i) => {
      if (isAnchor(v)) lastAnchor = i;
    });
    if (lastAnchor < 0) return 0;
    bodyStart = lastAnchor + 1;
  }

  if (bodyStart <= 0) return 0;
  return bodyStart;
};

/** 过程区工具调用计数（含流式单 tool 与历史 tools 数组）。 */
export const countProcessTools = (values: AIChatItemValueItemType[], processLen: number) => {
  let count = 0;
  for (let i = 0; i < processLen; i++) {
    const v = values[i];
    if (v.tools?.length) count += v.tools.length;
    else if (v.tool) count += 1;
  }
  return count;
};

/** 正文区是否有可见内容（无正文时折叠区保持展开，避免藏掉过程/等待态）。 */
export const hasVisibleAnswer = (values: AIChatItemValueItemType[], processLen: number) => {
  for (let i = processLen; i < values.length; i++) {
    if (values[i].text?.content?.trim()) return true;
  }
  return false;
};

const CONFIRM_NAMES = ['user_confirm', 'UserConfirm', '人工确认'];
const CONFIRM_PENDING_PREFIX = '等待用户确认';

/** 过程区是否含待作答的人工确认工具（等待态保持展开，口径对齐工具卡状态行）。 */
export const hasPendingConfirm = (values: AIChatItemValueItemType[], processLen: number) => {
  for (let i = 0; i < processLen; i++) {
    const tools = values[i].tools ?? (values[i].tool ? [values[i].tool!] : []);
    for (const tool of tools) {
      const name = String(tool?.toolName ?? '').trim();
      if (!CONFIRM_NAMES.includes(name)) continue;
      const res = tool?.response;
      const text = typeof res === 'string' ? res : JSON.stringify(res ?? '');
      if (!text || text.startsWith(CONFIRM_PENDING_PREFIX)) return true;
    }
  }
  return false;
};
