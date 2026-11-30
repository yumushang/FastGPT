import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  NodeInputKeyEnum,
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { WorkflowVariableState } from '../../../../../core/workflow/dispatch/utils/variables';

const runWorkflowMock = vi.fn();
const authAppByTmbIdMock = vi.fn();
const getUserChatInfoMock = vi.fn();
const getRunningUserInfoByTmbIdMock = vi.fn();
const getAppVersionByIdMock = vi.fn();
const getChatChildVariablesMock = vi.fn();

vi.mock('../../../../../core/workflow/dispatch/index', () => ({
  runWorkflow: (args: any) => runWorkflowMock(args)
}));
vi.mock('../../../../../support/permission/app/auth', () => ({
  authAppByTmbId: (...args: any[]) => authAppByTmbIdMock(...args)
}));
vi.mock('../../../../../support/user/team/utils', () => ({
  getUserChatInfo: (...args: any[]) => getUserChatInfoMock(...args),
  getRunningUserInfoByTmbId: (...args: any[]) => getRunningUserInfoByTmbIdMock(...args)
}));
vi.mock('../../../../../core/app/version/controller', () => ({
  getAppVersionById: (...args: any[]) => getAppVersionByIdMock(...args)
}));
vi.mock('../../../../../core/chat/controller', () => ({
  getChatChildVariables: (...args: any[]) => getChatChildVariablesMock(...args)
}));

import { dispatchRunAppNode } from '../../../../../core/workflow/dispatch/child/runApp';

const TOOL_NODE_ID = 'toolNode';
const CHILD_APP_ID = 'child-app';

const createParentState = (variables: Record<string, unknown> = {}) =>
  WorkflowVariableState.create({
    timezone: 'Asia/Shanghai',
    runningAppInfo: { id: 'parent-app', teamId: 'team', tmbId: 'parent-tmb', name: 'parent' },
    uid: 'uid',
    chatId: 'chat',
    variablesConfig: Object.keys(variables).map((key) => ({
      key,
      type: VariableInputEnum.input,
      valueType: WorkflowIOValueTypeEnum.string
    })) as any,
    inputVariables: variables
  });

const childVariablesConfig = [
  {
    key: 'currentCity',
    type: VariableInputEnum.internal,
    valueType: WorkflowIOValueTypeEnum.string
  },
  {
    key: 'region',
    type: VariableInputEnum.input,
    valueType: WorkflowIOValueTypeEnum.string,
    defaultValue: '默认市'
  }
] as any;

const setupChildApp = () => {
  authAppByTmbIdMock.mockResolvedValue({
    app: {
      _id: CHILD_APP_ID,
      name: 'child',
      avatar: '',
      teamId: 'team',
      tmbId: 'child-tmb',
      permission: { hasWritePer: false }
    }
  });
  getAppVersionByIdMock.mockResolvedValue({
    nodes: [],
    edges: [],
    chatConfig: { variables: childVariablesConfig }
  });
  getUserChatInfoMock.mockResolvedValue({ externalProvider: { externalWorkflowVariables: {} } });
  getRunningUserInfoByTmbIdMock.mockResolvedValue({});
  getChatChildVariablesMock.mockResolvedValue({});
};

const runChild = async ({
  parentState,
  params = {},
  asTool = true,
  inPool = true,
  childUpdate
}: {
  parentState: Awaited<ReturnType<typeof createParentState>>;
  params?: Record<string, unknown>;
  asTool?: boolean;
  inPool?: boolean;
  childUpdate?: (state: any) => Promise<void>;
}) => {
  runWorkflowMock.mockImplementation(async (args: any) => {
    if (childUpdate) await childUpdate(args.variableState);
    return {
      flowResponses: [],
      flowUsages: [],
      assistantResponses: [],
      runTimes: 1,
      system_memories: [],
      customFeedbacks: []
    };
  });

  return dispatchRunAppNode({
    runningAppInfo: { id: 'parent-app', teamId: 'team', tmbId: 'parent-tmb', name: 'parent' },
    runningUserInfo: {},
    workflowStreamResponse: vi.fn(),
    histories: [],
    query: [],
    variableState: parentState,
    node: { nodeId: TOOL_NODE_ID, pluginId: CHILD_APP_ID },
    params: { [NodeInputKeyEnum.userChatInput]: 'hello', ...params },
    timezone: 'Asia/Shanghai',
    uid: 'uid',
    chatId: 'chat',
    responseChatItemId: 'response',
    chatConfig: { variables: [] },
    stream: false,
    usagePush: vi.fn(),
    isToolCall: asTool ? true : undefined,
    parentToolNodes: inPool ? [{ nodeId: TOOL_NODE_ID }] : [{ nodeId: 'otherNode' }]
  } as any);
};

beforeEach(() => {
  vi.clearAllMocks();
  setupChildApp();
});

describe('dispatchRunAppNode tool-called variable inheritance', () => {
  it('inherits parent value for internal variable with no node input', async () => {
    const parentState = await createParentState({ currentCity: '连云港市' });
    await runChild({ parentState });
    const childState = runWorkflowMock.mock.calls[0][0].variableState;
    expect(childState.get('currentCity')).toBe('连云港市');
  });

  it('session-retained value overrides parent', async () => {
    getChatChildVariablesMock.mockResolvedValue({ currentCity: '保留市' });
    const parentState = await createParentState({ currentCity: '连云港市' });
    await runChild({ parentState });
    expect(runWorkflowMock.mock.calls[0][0].variableState.get('currentCity')).toBe('保留市');
  });

  it('explicit node value overrides retained and parent', async () => {
    getChatChildVariablesMock.mockResolvedValue({ currentCity: '保留市' });
    const parentState = await createParentState({ currentCity: '连云港市' });
    await runChild({ parentState, params: { currentCity: '显式市' } });
    expect(runWorkflowMock.mock.calls[0][0].variableState.get('currentCity')).toBe('显式市');
  });

  it('node value equal to child defaultValue does not block inheritance or retention', async () => {
    const parentState = await createParentState({ region: '父市' });
    await runChild({ parentState, params: { region: '默认市' } });
    expect(runWorkflowMock.mock.calls[0][0].variableState.get('region')).toBe('父市');

    vi.clearAllMocks();
    setupChildApp();
    getChatChildVariablesMock.mockResolvedValue({ region: '保留市' });
    await runChild({ parentState, params: { region: '默认市' } });
    expect(runWorkflowMock.mock.calls[0][0].variableState.get('region')).toBe('保留市');
  });

  it('returns delta containing only changed keys', async () => {
    const parentState = await createParentState({ currentCity: '连云港市', region: '父市' });
    const result = await runChild({
      parentState,
      childUpdate: async (state) => {
        await state.set('currentCity', '新市');
      }
    });
    const nodeResponse = (result as any)[DispatchNodeResponseKeyEnum.nodeResponse];
    expect(nodeResponse.childVariables).toEqual({ [CHILD_APP_ID]: { currentCity: '新市' } });
  });

  it('keeps original behavior when not tool-called or node not in tool pool', async () => {
    const parentState = await createParentState({ currentCity: '连云港市' });
    const result = await runChild({ parentState, asTool: false });
    expect(runWorkflowMock.mock.calls[0][0].variableState.get('currentCity')).toBeUndefined();
    expect(
      (result as any)[DispatchNodeResponseKeyEnum.nodeResponse].childVariables
    ).toBeUndefined();
    expect(getChatChildVariablesMock).not.toHaveBeenCalled();

    vi.clearAllMocks();
    setupChildApp();
    const result2 = await runChild({ parentState, inPool: false });
    expect(runWorkflowMock.mock.calls[0][0].variableState.get('currentCity')).toBeUndefined();
    expect(
      (result2 as any)[DispatchNodeResponseKeyEnum.nodeResponse].childVariables
    ).toBeUndefined();
  });

  it('child updates do not mutate parent state', async () => {
    const parentState = await createParentState({ currentCity: '连云港市' });
    await runChild({
      parentState,
      childUpdate: async (state) => {
        await state.set('currentCity', '子改市');
      }
    });
    expect(parentState.get('currentCity')).toBe('连云港市');
  });
});
