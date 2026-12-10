import * as createApi from '@/pages/api/core/app/httpTools/create';
import * as updateApi from '@/pages/api/core/app/httpTools/update';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoResourcePermission } from '@fastgpt/service/support/permission/schema';
import { TeamAppCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { HttpToolTypeEnum } from '@fastgpt/global/core/app/tool/httpTool/constants';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, expect, it } from 'vitest';

const tool = (name: string, modelName?: string) => ({
  name,
  description: name,
  path: '/x',
  method: 'get',
  inputSchema: { type: 'object', properties: {}, required: [] },
  outputSchema: { type: 'object', properties: {}, required: [] },
  ...(modelName && { modelName })
});

// 用例间会清库，每个用例独立建用户与工具集
const setupToolset = async (createType: HttpToolTypeEnum) => {
  const users = await getFakeUsers(1);
  const auth = users.members[0];
  await MongoResourcePermission.findOneAndUpdate(
    {
      resourceType: 'team',
      teamId: auth.teamId,
      resourceId: null,
      tmbId: auth.tmbId
    },
    { permission: TeamAppCreatePermissionVal },
    { upsert: true }
  );

  const res = await Call(createApi.default, {
    auth,
    body: { name: 'http toolset', createType }
  });
  expect(res.code, JSON.stringify(res.error)).toBe(200);

  return { auth, appId: res.data as unknown as string };
};

const readToolSet = async (appId: string) => {
  const app = await MongoApp.findById(appId).lean();
  return app!.modules[0].toolConfig!.httpToolSet!;
};

describe('httpTools update api - modelName 与 set 级配置', () => {
  it('拒绝重复的 modelName', async () => {
    const { auth, appId } = await setupToolset(HttpToolTypeEnum.manual);

    const res = await Call(updateApi.default, {
      auth,
      body: {
        appId,
        toolList: [tool('a', 'same_name'), tool('b', 'same_name')]
      }
    });

    expect(res.error).toBeTruthy();
  });

  it('拒绝非法 modelName', async () => {
    const { auth, appId } = await setupToolset(HttpToolTypeEnum.manual);

    const res = await Call(updateApi.default, {
      auth,
      body: { appId, toolList: [tool('a', '查询订单')] }
    });

    expect(res.error).toBeTruthy();
  });

  it('批量集透传四字段后配置与密文鉴权保持不变', async () => {
    const { auth, appId } = await setupToolset(HttpToolTypeEnum.batch);

    // 先写入一份带密文的鉴权配置
    await Call(updateApi.default, {
      auth,
      body: {
        appId,
        toolList: [tool('a')],
        baseUrl: 'https://api.example.com',
        apiSchemaStr: '{"openapi":"3.0.0"}',
        customHeaders: '{"X-Env":"prod"}',
        headerSecret: { Authorization: { value: 'token', secret: '' } }
      }
    });
    const before = await readToolSet(appId);
    expect(before.headerSecret?.Authorization?.secret).toBeTruthy();

    // 新入口的保存形状：toolList + 原样透传四字段
    const res = await Call(updateApi.default, {
      auth,
      body: {
        appId,
        toolList: [tool('a', 'query_order')],
        baseUrl: before.baseUrl,
        apiSchemaStr: before.apiSchemaStr,
        customHeaders: before.customHeaders,
        headerSecret: before.headerSecret
      }
    });
    expect(res.error).toBeUndefined();

    const after = await readToolSet(appId);
    expect(after.toolList[0]!.modelName).toBe('query_order');
    expect(after.baseUrl).toBe(before.baseUrl);
    expect(after.apiSchemaStr).toBe(before.apiSchemaStr);
    expect(after.customHeaders).toBe(before.customHeaders);
    expect(after.headerSecret).toEqual(before.headerSecret);
  });

  it('手动集不传 set 级字段时不会被升级成批量集', async () => {
    const { auth, appId } = await setupToolset(HttpToolTypeEnum.manual);

    const res = await Call(updateApi.default, {
      auth,
      body: { appId, toolList: [tool('a', 'query_order')] }
    });
    expect(res.error).toBeUndefined();

    const after = await readToolSet(appId);
    expect(after.toolList[0]!.modelName).toBe('query_order');
    expect(after.apiSchemaStr).toBeUndefined();
    expect(after.baseUrl).toBeUndefined();
    expect(after.customHeaders).toBeUndefined();
  });

  it('锁定既有行为：只传 toolList 会清空批量配置', async () => {
    const { auth, appId } = await setupToolset(HttpToolTypeEnum.batch);
    await Call(updateApi.default, {
      auth,
      body: {
        appId,
        toolList: [tool('a')],
        baseUrl: 'https://api.example.com',
        apiSchemaStr: '{"openapi":"3.0.0"}',
        customHeaders: '{"X-Env":"prod"}'
      }
    });

    await Call(updateApi.default, { auth, body: { appId, toolList: [tool('a')] } });

    const after = await readToolSet(appId);
    expect(after.baseUrl).toBeUndefined();
    expect(after.apiSchemaStr).toBeUndefined();
    expect(after.customHeaders).toBeUndefined();
  });
});
