import { beforeEach, describe, expect, it, vi } from 'vitest';
import handler from '@/pages/api/v2/chat/completions';
import { Call } from '@test/utils/request';
import { sseErrRes } from '@fastgpt/service/common/response';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';

const auth = vi.hoisted(() => ({
  cert: vi.fn(),
  app: vi.fn()
}));
vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  authCert: auth.cert,
  clearCookie: vi.fn()
}));
vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authApp: auth.app
}));
vi.mock('@fastgpt/service/support/permission/auth/outLink', () => ({
  authOutLinkChatStart: vi.fn()
}));
vi.mock('@/service/support/permission/auth/team', () => ({
  authTeamSpaceToken: vi.fn()
}));
const app = {
  _id: '507f1f77bcf86cd799439011',
  name: '测试应用',
  teamId: 'team',
  tmbId: 'tmb',
  type: 'simple'
};
vi.mock('@fastgpt/service/core/chat/chatSchema', () => ({
  MongoChat: { findOne: vi.fn(() => ({ lean: async () => null })) }
}));
vi.mock('@fastgpt/service/core/app/schema', async () => {
  const actual = await vi.importActual<any>('@fastgpt/service/core/app/schema');
  return {
    ...actual,
    MongoApp: {
      ...actual.MongoApp,
      findOne: vi.fn(async () => ({
        _id: '507f1f77bcf86cd799439011',
        name: '测试应用',
        teamId: 'team',
        tmbId: 'tmb',
        type: 'simple'
      }))
    }
  };
});
vi.mock('@fastgpt/service/common/api/frequencyLimit', async () => {
  const actual = await vi.importActual<any>('@fastgpt/service/common/api/frequencyLimit');
  return { ...actual, teamFrequencyLimit: vi.fn(async () => true) };
});
vi.mock('@fastgpt/service/common/middle/tracks/utils', () => ({
  pushTrack: { teamChatQPM: vi.fn() }
}));
const documentController = vi.hoisted(() => ({ getDocument: vi.fn() }));
vi.mock('@fastgpt/service/core/chat/document/controller', () => documentController);

const annotation = {
  id: 'a1',
  blockId: 2,
  anchorText: '第二段',
  note: '补充依据',
  order: 1
};
const selection = {
  startBlockId: 2,
  endBlockId: 2,
  startOffset: 0,
  endOffset: 3,
  text: '第二段'
};
const body = (document: Record<string, unknown>) =>
  ({
    appId: app._id,
    chatId: 'chat1',
    stream: true,
    detail: true,
    messages: [{ role: 'user', content: '按批注修改' }],
    metadata: { document }
  }) as any;

beforeEach(() => {
  vi.clearAllMocks();
  auth.cert.mockResolvedValue({
    teamId: 'team',
    tmbId: 'tmb',
    authType: AuthUserTypeEnum.token,
    sourceName: '',
    apikey: ''
  });
  auth.app.mockResolvedValue({ app });
  documentController.getDocument.mockResolvedValue({
    docId: 'D',
    title: '报告',
    version: 2,
    blocks: [{ blockId: 2, type: 'paragraph', markdown: '第二段' }]
  });
});

describe('v2 completions 批注校验', () => {
  it('metadata.document：选区与批注互斥、拒绝多余字段', async () => {
    const both = await Call(handler, {
      method: 'POST',
      body: body({ enabled: true, docId: 'D', version: 2, annotations: [annotation], selection })
    });
    expect(both.code).not.toBe(200);
    expect(both.error?.message).toContain('选区与批注不能同时提供');
    const extra = await Call(handler, {
      method: 'POST',
      body: body({
        enabled: true,
        docId: 'D',
        version: 2,
        annotations: [{ ...annotation, extra: 1 }]
      })
    });
    expect(extra.code).not.toBe(200);
    expect(extra.error?.message).toContain('Unrecognized key');
  });

  it('非本人 token 登录拒绝批注', async () => {
    auth.cert.mockResolvedValue({
      teamId: 'team',
      tmbId: 'tmb',
      authType: AuthUserTypeEnum.apikey,
      sourceName: '',
      apikey: 'key'
    });
    await Call(handler, {
      method: 'POST',
      body: body({ enabled: true, docId: 'D', version: 2, annotations: [annotation] })
    });
    expect(sseErrRes).toHaveBeenCalled();
    const message = (sseErrRes as any).mock.calls.at(-1)?.[1]?.message;
    expect(message).toBe('批注需要本人登录会话');
    expect(documentController.getDocument).not.toHaveBeenCalled();
  });

  it('版本/段落/原文不一致被拒绝（resolveAnnotations）', async () => {
    const mismatch = await Call(handler, {
      method: 'POST',
      body: body({ enabled: true, docId: 'D', version: 1, annotations: [annotation] })
    });
    expect((sseErrRes as any).mock.calls.at(-1)?.[1]?.message).toBe('批注文档或版本不匹配');

    const wrongAnchor = await Call(handler, {
      method: 'POST',
      body: body({
        enabled: true,
        docId: 'D',
        version: 2,
        annotations: [{ ...annotation, anchorText: '第二' }]
      })
    });
    expect((sseErrRes as any).mock.calls.at(-1)?.[1]?.message).toContain('批注原文不匹配');

    documentController.getDocument.mockResolvedValue({
      docId: 'D',
      title: '报告',
      version: 2,
      blocks: [{ blockId: 1, type: 'paragraph', markdown: '第二段' }]
    });
    const missingBlock = await Call(handler, {
      method: 'POST',
      body: body({ enabled: true, docId: 'D', version: 2, annotations: [annotation] })
    });
    expect((sseErrRes as any).mock.calls.at(-1)?.[1]?.message).toContain('段落不存在');
    expect(documentController.getDocument).toHaveBeenCalledWith(
      { teamId: 'team', appId: String(app._id), chatId: 'chat1', uid: 'tmb' },
      'D'
    );
  });
});
