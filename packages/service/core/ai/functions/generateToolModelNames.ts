import type { ChatCompletionMessageParam } from '@fastgpt/global/core/ai/llm/type';
import { TOOL_MODEL_NAME_REGEX } from '@fastgpt/global/core/app/tool/utils';
import json5 from 'json5';
import { createLLMResponse } from '../llm/request';
import { getLogger, LogCategories } from '../../../common/logger';

const logger = getLogger(LogCategories.MODULE.AI.FUNCTIONS);

const MAX_MODEL_NAME_LENGTH = 35;

const sanitizeModelName = (raw: unknown) =>
  String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, MAX_MODEL_NAME_LENGTH);

const getUniqueName = (base: string, used: Set<string>) => {
  if (!used.has(base)) return base;

  for (let i = 2; i <= 99; i++) {
    const suffix = `_${i}`;
    const candidate = `${base.slice(0, MAX_MODEL_NAME_LENGTH - suffix.length)}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }

  return base;
};

export async function generateToolModelNames({
  tools,
  model,
  fallbackPrefix = 'mcp_tool'
}: {
  tools: { name: string; description?: string }[];
  model: string;
  fallbackPrefix?: string;
}): Promise<{
  modelNames: string[];
  inputTokens: number;
  outputTokens: number;
}> {
  if (tools.length === 0) {
    return { modelNames: [], inputTokens: 0, outputTokens: 0 };
  }

  const messages: ChatCompletionMessageParam[] = [
    {
      role: 'user',
      content: `为下列工具生成模型侧函数名，要求：
1. 使用英文 snake_case，只含小写字母、数字和下划线，最长 ${MAX_MODEL_NAME_LENGTH} 位
2. 名字要能体现工具用途，同一组内不得重复
3. 只输出 JSON 数组，顺序与输入一致，不要任何解释

工具列表：
${tools
  .map(
    (tool, index) => `${index + 1}. ${tool.name}${tool.description ? `：${tool.description}` : ''}`
  )
  .join('\n')}`
    }
  ];

  const {
    answerText: answer,
    usage: { inputTokens, outputTokens }
  } = await createLLMResponse({
    body: {
      model,
      temperature: 0.1,
      max_tokens: 800,
      messages,
      stream: true
    }
  });

  let parsed: unknown[] = [];
  const start = answer.indexOf('[');
  const end = answer.lastIndexOf(']');
  if (start !== -1 && end !== -1) {
    try {
      const res = json5.parse(answer.substring(start, end + 1));
      if (Array.isArray(res)) parsed = res;
    } catch (error) {
      logger.warn('Failed to parse tool model names', { error, answer });
    }
  } else {
    logger.warn('Tool model names response missing JSON array', { answer });
  }

  const used = new Set<string>();
  const modelNames = tools.map((_, index) => {
    const sanitized = sanitizeModelName(parsed[index]);
    const base =
      sanitized && TOOL_MODEL_NAME_REGEX.test(sanitized)
        ? sanitized
        : `${fallbackPrefix}_${index + 1}`;

    const name = getUniqueName(base, used);
    used.add(name);
    return name;
  });

  return { modelNames, inputTokens, outputTokens };
}
