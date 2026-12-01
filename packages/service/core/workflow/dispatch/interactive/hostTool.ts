import { chatValue2RuntimePrompt } from '@fastgpt/global/core/chat/adapt';
import type { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type {
  DispatchNodeResultType,
  ModuleDispatchProps
} from '@fastgpt/global/core/workflow/runtime/type';
import { getHostToolInteractive } from '@fastgpt/global/core/workflow/template/system/interactive/hostTool';
import { getLogger, LogCategories } from '../../../../common/logger';
import { getNodeErrResponse } from '../utils';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.INTERACTIVE);

type Props = ModuleDispatchProps<{
  [NodeInputKeyEnum.hostToolName]: string;
  [NodeInputKeyEnum.hostToolArgs]: Record<string, any> | string | undefined;
}>;
type HostToolResponse = DispatchNodeResultType<{
  [NodeOutputKeyEnum.hostToolResult]?: any;
}>;

const normalizeArgs = (raw: unknown): Record<string, any> => {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, any>;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (error) {
      logger.warn('Failed to parse host tool args JSON', { error });
    }
  }
  return {};
};

// ch-ai 提交语义：对象原样 JSON、字符串包单传输键、多 key 裸串（chat-util.js buildInteractiveSubmitContent）
const parseSubmitValue = (text: string): any => {
  if (!text.trim()) return '';
  try {
    const parsed = JSON.parse(text);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Object.keys(parsed).length === 1 &&
      NodeOutputKeyEnum.hostToolResult in parsed
    ) {
      return parsed[NodeOutputKeyEnum.hostToolResult];
    }
    return parsed;
  } catch {
    return text;
  }
};

export const dispatchHostTool = async (props: Props): Promise<HostToolResponse> => {
  const {
    histories,
    node,
    params: { hostToolName, hostToolArgs },
    query,
    lastInteractive
  } = props;

  if (!node.isEntry || lastInteractive?.type !== 'userInput') {
    const tool = hostToolName?.trim();
    if (!tool) {
      return getNodeErrResponse({ error: '宿主工具节点未配置工具名' });
    }
    return {
      [DispatchNodeResponseKeyEnum.interactive]: getHostToolInteractive({
        tool,
        args: normalizeArgs(hostToolArgs)
      })
    };
  }

  node.isEntry = false;

  const { text } = chatValue2RuntimePrompt(query);
  const value = parseSubmitValue(text);

  return {
    data: {
      [NodeOutputKeyEnum.hostToolResult]: value
    },
    [DispatchNodeResponseKeyEnum.rewriteHistories]: histories.slice(0, -2),
    [DispatchNodeResponseKeyEnum.toolResponses]: value,
    [DispatchNodeResponseKeyEnum.nodeResponse]: {
      hostToolResult: value
    }
  };
};
