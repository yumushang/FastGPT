import * as createApi from '@/pages/api/core/app/create';
import * as updateApi from '@/pages/api/core/app/update';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoResourcePermission } from '@fastgpt/service/support/permission/schema';
import { TeamAppCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, expect, it } from 'vitest';

// 用例间会清库，每个用例独立建用户与应用
const setupWorkflowTool = async () => {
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
    body: { name: '工作流工具', type: AppTypeEnum.workflowTool, modules: [] }
  });
  expect(res.code, JSON.stringify(res.error)).toBe(200);

  return { auth, appId: res.data as unknown as string };
};

const update = (auth: any, appId: string, body: Record<string, any>) =>
  Call(updateApi.default, { auth, query: { appId }, body });

const readModelName = async (appId: string) => {
  const app = await MongoApp.findById(appId).lean();
  return app?.modelName;
};

describe('app update api - 工作流工具应用级 modelName', () => {
  it('合法模型名落库', async () => {
    const { auth, appId } = await setupWorkflowTool();

    const res = await update(auth, appId, { modelName: 'calculator' });
    expect(res.error).toBeUndefined();
    expect(await readModelName(appId)).toBe('calculator');
  });

  it('非法模型名被拒绝且不落库', async () => {
    const { auth, appId } = await setupWorkflowTool();

    const res = await update(auth, appId, { modelName: '四则运算' });
    expect(res.error).toBeTruthy();
    expect(await readModelName(appId)).toBeUndefined();
  });

  it('空串清空模型名', async () => {
    const { auth, appId } = await setupWorkflowTool();
    await update(auth, appId, { modelName: 'calculator' });

    const res = await update(auth, appId, { modelName: '  ' });
    expect(res.error).toBeUndefined();
    expect(await readModelName(appId)).toBe('');
  });

  it('不传模型名时保留原值', async () => {
    const { auth, appId } = await setupWorkflowTool();
    await update(auth, appId, { modelName: 'calculator' });

    const res = await update(auth, appId, { intro: '新简介' });
    expect(res.error).toBeUndefined();
    expect(await readModelName(appId)).toBe('calculator');
  });
});
