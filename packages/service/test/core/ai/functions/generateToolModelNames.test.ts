import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockCreateLLMResponse = vi.fn();
vi.mock('@fastgpt/service/core/ai/llm/request', () => ({
  createLLMResponse: (...args: any[]) => mockCreateLLMResponse(...args)
}));

import { generateToolModelNames } from '@fastgpt/service/core/ai/functions/generateToolModelNames';

const answer = (data: any) => ({
  answerText: typeof data === 'string' ? data : JSON.stringify(data),
  usage: { inputTokens: 10, outputTokens: 20 }
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('generateToolModelNames', () => {
  it('空工具列表直接返回，不调用模型', async () => {
    const res = await generateToolModelNames({ tools: [], model: 'm' });

    expect(res).toEqual({ modelNames: [], inputTokens: 0, outputTokens: 0 });
    expect(mockCreateLLMResponse).not.toHaveBeenCalled();
  });

  it('采用模型返回的名字并规范化为 snake_case', async () => {
    mockCreateLLMResponse.mockResolvedValue(answer(['Query Order', '创建-订单']));

    const res = await generateToolModelNames({
      tools: [{ name: '查询订单' }, { name: '创建订单' }],
      model: 'm'
    });

    expect(res.modelNames).toEqual(['query_order', 'mcp_tool_2']);
    expect(res.inputTokens).toBe(10);
    expect(res.outputTokens).toBe(20);
  });

  it('非法或缺失项回落默认前缀 mcp_tool', async () => {
    mockCreateLLMResponse.mockResolvedValue(answer(['ok_name', '非法名字', undefined]));

    const res = await generateToolModelNames({
      tools: [{ name: 'a' }, { name: 'b' }, { name: 'c' }],
      model: 'm'
    });

    expect(res.modelNames).toEqual(['ok_name', 'mcp_tool_2', 'mcp_tool_3']);
  });

  it('fallbackPrefix 可指定为 http_tool', async () => {
    mockCreateLLMResponse.mockResolvedValue(answer('not a json array'));

    const res = await generateToolModelNames({
      tools: [{ name: 'a' }, { name: 'b' }],
      model: 'm',
      fallbackPrefix: 'http_tool'
    });

    expect(res.modelNames).toEqual(['http_tool_1', 'http_tool_2']);
  });

  it('重名自动加序号且不超过 35 位', async () => {
    mockCreateLLMResponse.mockResolvedValue(answer(['same_name', 'same_name']));

    const res = await generateToolModelNames({
      tools: [{ name: 'a' }, { name: 'b' }],
      model: 'm'
    });

    expect(res.modelNames[0]).toBe('same_name');
    expect(res.modelNames[1]).toBe('same_name_2');
    res.modelNames.forEach((name) => expect(name.length).toBeLessThanOrEqual(35));
  });

  it('超长名字被截断到 35 位', async () => {
    mockCreateLLMResponse.mockResolvedValue(answer(['x'.repeat(60)]));

    const res = await generateToolModelNames({ tools: [{ name: 'a' }], model: 'm' });

    expect(res.modelNames[0]).toBe('x'.repeat(35));
  });
});
