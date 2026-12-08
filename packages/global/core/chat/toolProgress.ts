import { sliceStrStartEnd } from '../../common/string/tools';
import type { AIChatItemValueItemType, ToolModuleResponseItemType, ToolProgressType } from './type';

/** 嵌套子代理递归上限，防异常数据无限下钻 */
export const CHILD_PROCESS_MAX_DEPTH = 5;
/** 落库步骤上限（保留尾部，确保最终答复不被截掉） */
export const CHILD_PROCESS_MAX_STEPS = 50;
const TEXT_KEEP = 1000;
const RESPONSE_KEEP = 500;

const toolsOf = (item: AIChatItemValueItemType): ToolModuleResponseItemType[] =>
  item.tools ?? (item.tool ? [item.tool] : []);

const withTools = (
  item: AIChatItemValueItemType,
  tools: ToolModuleResponseItemType[]
): AIChatItemValueItemType => (item.tools ? { ...item, tools } : { ...item, tool: tools[0] });

/** 递归定位工具项（含 childProcess 下钻），返回引用仅供读取 */
export const findToolById = (
  values: AIChatItemValueItemType[] | null | undefined,
  id: string,
  depth = 0
): ToolModuleResponseItemType | undefined => {
  if (!values || !id || depth > CHILD_PROCESS_MAX_DEPTH) return undefined;
  for (const item of values) {
    for (const tool of toolsOf(item)) {
      if (!tool) continue;
      if (tool.id === id) return tool;
      const nested = findToolById(tool.childProcess, id, depth + 1);
      if (nested) return nested;
    }
  }
  return undefined;
};

/** 追加正文/思考增量：末项同字段则拼接，否则新建（与主消息流式口径一致） */
const appendContent = (
  process: AIChatItemValueItemType[],
  field: 'text' | 'reasoning',
  delta: string
): AIChatItemValueItemType[] => {
  const last = process[process.length - 1];
  const prev = last?.[field];
  if (prev) {
    return [
      ...process.slice(0, -1),
      { ...last, [field]: { ...prev, content: prev.content + delta } }
    ];
  }
  return [...process, { [field]: { content: delta } }];
};

const updateTool = (
  process: AIChatItemValueItemType[],
  toolId: string,
  updater: (tool: ToolModuleResponseItemType) => ToolModuleResponseItemType
): AIChatItemValueItemType[] => {
  let changed = false;
  const next = process.map((item) => {
    const list = toolsOf(item);
    if (!list.some((tool) => tool?.id === toolId)) return item;
    changed = true;
    return withTools(
      item,
      list.map((tool) => (tool?.id === toolId ? updater(tool) : tool))
    );
  });
  return changed ? next : process;
};

/** 把一条 progress delta 合并进目标工具自己的 childProcess */
const mergeDelta = (
  process: AIChatItemValueItemType[],
  progress: ToolProgressType
): AIChatItemValueItemType[] => {
  switch (progress.kind) {
    case 'reasoning':
      return progress.reasoning ? appendContent(process, 'reasoning', progress.reasoning) : process;
    case 'text':
    case 'error':
      return progress.text ? appendContent(process, 'text', progress.text) : process;
    case 'toolCall': {
      const incoming = progress.tool;
      if (!incoming?.id) return process;
      if (findToolById(process, incoming.id)) return process;
      const tool: ToolModuleResponseItemType = {
        id: incoming.id,
        toolName: incoming.toolName ?? '',
        toolAvatar: incoming.toolAvatar ?? '',
        functionName: incoming.functionName ?? '',
        params: incoming.params ?? '',
        response: undefined,
        ...(incoming.hideInUI ? { hideInUI: true } : {}),
        ...(incoming.childProcess ? { childProcess: incoming.childProcess } : {})
      };
      const last = process[process.length - 1];
      if (last?.tools) {
        return [...process.slice(0, -1), { ...last, tools: [...last.tools, tool] }];
      }
      return [...process, { id: progress.id ?? incoming.id, tools: [tool] }];
    }
    case 'toolParams': {
      const delta = progress.tool?.params;
      if (!progress.tool?.id || !delta) return process;
      return updateTool(process, progress.tool.id, (tool) => ({
        ...tool,
        params: (tool.params ?? '') + delta
      }));
    }
    case 'toolResponse': {
      if (!progress.tool?.id) return process;
      return updateTool(process, progress.tool.id, (tool) => ({
        ...tool,
        response: progress.tool?.response ?? ''
      }));
    }
    default:
      return process;
  }
};

type MapResult = { values: AIChatItemValueItemType[]; found: boolean; changed: boolean };

const mapValues = (
  values: AIChatItemValueItemType[],
  progress: ToolProgressType,
  depth: number
): MapResult => {
  let found = false;
  let changed = false;
  const next = values.map((item) => {
    const list = toolsOf(item);
    if (!list.length) return item;
    let itemFound = false;
    let itemChanged = false;
    const nextList = list.map((tool) => {
      if (!tool) return tool;
      if (tool.id === progress.parentId) {
        itemFound = true;
        const original = tool.childProcess ?? [];
        const merged = mergeDelta(original, progress);
        if (merged === original) return tool;
        itemChanged = true;
        return { ...tool, childProcess: merged };
      }
      if (depth >= CHILD_PROCESS_MAX_DEPTH || !tool.childProcess?.length) return tool;
      const nested = mapValues(tool.childProcess, progress, depth + 1);
      if (!nested.found) return tool;
      itemFound = true;
      if (!nested.changed) return tool;
      itemChanged = true;
      return { ...tool, childProcess: nested.values };
    });
    if (!itemFound) return item;
    found = true;
    if (!itemChanged) return item;
    changed = true;
    return withTools(item, nextList);
  });
  return { values: changed ? next : values, found, changed };
};

/**
 * 把一条子代理进度合并进 value 数组（不可变）。
 * 后端收集器与前端共用：定位 parentId 对应工具（含嵌套），写入其 childProcess。
 */
export const applyToolProgress = (
  values: AIChatItemValueItemType[],
  progress: ToolProgressType
): AIChatItemValueItemType[] => {
  const source = values ?? [];
  if (!progress?.parentId) return source;
  const result = mapValues(source, progress, 0);
  if (result.found) return result.values;
  // parentId 未命中：建占位项兜住乱序（正常路径不应触发）
  const placeholder: ToolModuleResponseItemType = {
    id: progress.parentId,
    toolName: '',
    toolAvatar: '',
    functionName: '',
    params: '',
    childProcess: mergeDelta([], progress)
  };
  return [...source, { tools: [placeholder] }];
};

/** 落库前递归压缩：限步、限长、工具结果截断 */
export const compactChildProcess = (
  process: AIChatItemValueItemType[] | null | undefined,
  depth = 0
): AIChatItemValueItemType[] => {
  if (!process?.length || depth > CHILD_PROCESS_MAX_DEPTH) return [];
  return process.slice(-CHILD_PROCESS_MAX_STEPS).map((item) => {
    const next: AIChatItemValueItemType = { ...item };
    if (item.text?.content) {
      next.text = {
        ...item.text,
        content: sliceStrStartEnd(item.text.content, TEXT_KEEP, TEXT_KEEP)
      };
    }
    if (item.reasoning?.content) {
      next.reasoning = {
        ...item.reasoning,
        content: sliceStrStartEnd(item.reasoning.content, TEXT_KEEP, TEXT_KEEP)
      };
    }
    const list = toolsOf(item);
    if (!list.length) return next;
    return withTools(
      next,
      list.map((tool) => {
        if (!tool) return tool;
        const compacted: ToolModuleResponseItemType = { ...tool };
        if (tool.response != null && !tool.hideInUI) {
          compacted.response = sliceStrStartEnd(tool.response, RESPONSE_KEEP, RESPONSE_KEEP);
        }
        if (tool.childProcess?.length) {
          compacted.childProcess = compactChildProcess(tool.childProcess, depth + 1);
        }
        return compacted;
      })
    );
  });
};

export type ChildProcessSummary = {
  stage: 'preparing' | 'tool' | 'text' | 'reasoning' | 'running';
  toolName: string;
  done: number;
  total: number;
};

/** 行内摘要素材（文案由消费端组装，保持本包 i18n 中立） */
export const summarizeChildProcess = (
  process: AIChatItemValueItemType[] | null | undefined
): ChildProcessSummary => {
  const list = process ?? [];
  const tools = list.flatMap(toolsOf).filter(Boolean);
  const done = tools.filter((tool) => !!tool.response).length;
  const total = tools.length;
  if (!list.length) return { stage: 'preparing', toolName: '', done, total };

  const lastTool = tools[tools.length - 1];
  if (lastTool && !lastTool.response) {
    return { stage: 'tool', toolName: lastTool.toolName || '', done, total };
  }
  const last = list[list.length - 1];
  if (last?.text) return { stage: 'text', toolName: '', done, total };
  if (last?.reasoning) return { stage: 'reasoning', toolName: '', done, total };
  return { stage: 'running', toolName: '', done, total };
};

/** 合并同一子代理调用的两轮状态：后轮非空字段覆盖，childProcess 递归合并 */
const mergeToolState = (
  base: ToolModuleResponseItemType,
  incoming: ToolModuleResponseItemType,
  depth = 0
): ToolModuleResponseItemType => ({
  ...base,
  toolName: incoming.toolName || base.toolName,
  toolAvatar: incoming.toolAvatar || base.toolAvatar,
  functionName: incoming.functionName || base.functionName,
  params: incoming.params || base.params,
  response: incoming.response || base.response,
  childProcess:
    depth >= CHILD_PROCESS_MAX_DEPTH
      ? incoming.childProcess ?? base.childProcess
      : mergeProcess(base.childProcess, incoming.childProcess, depth + 1)
});

/** 过程数组合并：工具步骤按 id 去重取最新态（保留首现位置），其余按序追加 */
const mergeProcess = (
  base: AIChatItemValueItemType[] | null | undefined,
  extra: AIChatItemValueItemType[] | null | undefined,
  depth = 0
): AIChatItemValueItemType[] => {
  const left = base ?? [];
  const right = extra ?? [];
  if (!right.length) return left;
  if (!left.length) return right;

  const latest = new Map<string, ToolModuleResponseItemType>();
  right.forEach((item) =>
    toolsOf(item).forEach((tool) => {
      if (tool?.id) latest.set(tool.id, tool);
    })
  );

  const replaced = left.map((item) => {
    const list = toolsOf(item);
    if (!list.length) return item;
    let changed = false;
    const next = list.map((tool) => {
      const incoming = tool?.id ? latest.get(tool.id) : undefined;
      if (!incoming) return tool;
      changed = true;
      latest.delete(tool.id);
      return mergeToolState(tool, incoming, depth);
    });
    return changed ? withTools(item, next) : item;
  });

  const tail: AIChatItemValueItemType[] = [];
  right.forEach((item) => {
    const list = toolsOf(item);
    if (!list.length) {
      tail.push(item);
      return;
    }
    const remaining = list.filter((tool) => tool?.id && latest.has(tool.id));
    remaining.forEach((tool) => latest.delete(tool.id));
    if (remaining.length) tail.push(withTools(item, remaining));
  });

  return [...replaced, ...tail];
};

/**
 * resume 双轮去重：仅合并带 childProcess 的工具（子代理），按 id 保留首现位置。
 * 不跨 AI 记录调用；保留 value 顺序与 type 等判别字段。
 */
export const mergeSubAgentToolItems = (
  values: AIChatItemValueItemType[]
): AIChatItemValueItemType[] => {
  const source = values ?? [];
  if (!source.length) return source;

  const occurrences = new Map<string, ToolModuleResponseItemType[]>();
  source.forEach((item) =>
    toolsOf(item).forEach((tool) => {
      if (!tool?.childProcess || !tool.id) return;
      const list = occurrences.get(tool.id) ?? [];
      list.push(tool);
      occurrences.set(tool.id, list);
    })
  );

  const duplicated = [...occurrences.entries()].filter(([, list]) => list.length > 1);
  if (!duplicated.length) return source;

  const mergedById = new Map<string, ToolModuleResponseItemType>();
  duplicated.forEach(([id, list]) => {
    mergedById.set(
      id,
      list.reduce((acc, cur) => mergeToolState(acc, cur))
    );
  });

  const seen = new Set<string>();
  const result: AIChatItemValueItemType[] = [];
  source.forEach((item) => {
    const list = toolsOf(item);
    if (!list.length) {
      result.push(item);
      return;
    }
    const kept: ToolModuleResponseItemType[] = [];
    list.forEach((tool) => {
      if (!tool?.childProcess || !tool.id || !mergedById.has(tool.id)) {
        kept.push(tool);
        return;
      }
      if (seen.has(tool.id)) return;
      seen.add(tool.id);
      kept.push(mergedById.get(tool.id)!);
    });
    if (kept.length) result.push(withTools(item, kept));
  });
  return result;
};
