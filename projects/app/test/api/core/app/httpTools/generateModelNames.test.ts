import * as generateApi from '@/pages/api/core/app/httpTools/generateModelNames';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockGenerateToolModelNames = vi.fn();
vi.mock('@fastgpt/service/core/ai/functions/generateToolModelNames', () => ({
  generateToolModelNames: (...args: any[]) => mockGenerateToolModelNames(...args)
}));
vi.mock('@fastgpt/service/core/ai/model', () => ({
  getDefaultLLMModel: () => ({ model: 'test-model', name: 'Test Model' })
}));
vi.mock('@fastgpt/service/support/wallet/usage/utils', () => ({
  formatModelChars2Points: () => ({ totalPoints: 0, modelName: 'Test Model' })
}));
const mockCreateUsage = vi.fn();
vi.mock('@fastgpt/service/support/wallet/usage/controller', () => ({
  createUsage: (...args: any[]) => mockCreateUsage(...args)
}));

describe('httpTools generateModelNames api', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGenerateToolModelNames.mockResolvedValue({
      modelNames: ['query_order'],
      inputTokens: 10,
      outputTokens: 20
    });
  });

  it('返回模型名并按 http_tool 兜底前缀调用 service', async () => {
    const users = await getFakeUsers(1);
    const res = await Call(generateApi.default, {
      auth: users.members[0],
      body: { tools: [{ name: '查询订单', description: '查询订单' }] }
    });

    expect(res.error).toBeUndefined();
    expect(res.data).toEqual({ modelNames: ['query_order'] });
    expect(mockGenerateToolModelNames).toHaveBeenCalledWith({
      tools: [{ name: '查询订单', description: '查询订单' }],
      model: 'test-model',
      fallbackPrefix: 'http_tool'
    });
  });

  it('计费来源为 http', async () => {
    const users = await getFakeUsers(1);
    await Call(generateApi.default, {
      auth: users.members[0],
      body: { tools: [{ name: 'a' }] }
    });

    expect(mockCreateUsage).toHaveBeenCalledTimes(1);
    const usage = mockCreateUsage.mock.calls[0]![0];
    expect(usage.source).toBe(UsageSourceEnum.http);
    expect(usage.appName).toBe('HTTP tools model name');
  });

  it('超过 100 个工具时拒绝', async () => {
    const users = await getFakeUsers(1);
    const res = await Call(generateApi.default, {
      auth: users.members[0],
      body: { tools: Array.from({ length: 101 }, (_, i) => ({ name: `tool${i}` })) }
    });

    expect(res.error).toBeTruthy();
    expect(mockGenerateToolModelNames).not.toHaveBeenCalled();
  });
});
