import { describe, expect, it } from 'vitest';
import { patchConfirmResumeHistories } from '@fastgpt/service/core/workflow/dispatch/utils/confirmResume';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import {
  CONFIRM_EMPTY_RESPONSE,
  CONFIRM_SKIP_RESPONSE,
  getConfirmToolResponseText
} from '@fastgpt/global/core/workflow/node/agent/confirmTools';
import { chats2GPTMessages } from '@fastgpt/global/core/chat/adapt';

const confirmShell = (toolCallId = 'call_1', confirmCard = true): any => ({
  type: 'toolChildrenInteractive',
  params: {
    childrenResponse: {
      type: 'userInput',
      params: {
        description: '',
        ...(confirmCard ? { confirmCard: true } : {}),
        submitted: false,
        inputForm: [
          {
            key: 'q0',
            type: 'radio',
            label: '口径',
            value: undefined,
            valueType: WorkflowIOValueTypeEnum.string,
            required: true
          }
        ]
      },
      entryNodeIds: ['user_confirm'],
      memoryEdges: [],
      nodeOutputs: []
    },
    toolParams: { memoryRequestMessages: [], toolCallId }
  },
  entryNodeIds: ['toolCallNode'],
  memoryEdges: [],
  nodeOutputs: []
});

const tool = (id: string, response = '等待用户确认：请选择口径。') => ({
  id,
  toolName: '人工确认',
  toolAvatar: 'x',
  params: '{}',
  response,
  functionName: 'user_confirm'
});

const aiItem = (tools: any[]): any => ({ obj: ChatRoleEnum.AI, value: [{ tools }] });
const query = (content: string) => [{ text: { content } }];
const answers = { q0: '业务口径' };

const findTool = (histories: any[], id: string) =>
  histories
    .filter((i) => i.obj === ChatRoleEnum.AI)
    .flatMap((i) => i.value)
    .flatMap((v) => [...(v.tools ?? []), ...(v.tool ? [v.tool] : [])])
    .find((t) => t.id === id);

describe('patchConfirmResumeHistories', () => {
  it('writes the confirm answer into the matching tool response', () => {
    const histories = [aiItem([tool('call_1')])];
    patchConfirmResumeHistories({
      histories,
      lastInteractive: confirmShell('call_1'),
      query: query(JSON.stringify(answers))
    });
    expect(findTool(histories, 'call_1')?.response).toBe(getConfirmToolResponseText(answers));
    expect(findTool(histories, 'call_1')?.response).not.toContain('等待用户确认');
  });

  it('history rebuild after patch carries the answer (child inheritance)', () => {
    const histories = [aiItem([tool('call_1')])];
    patchConfirmResumeHistories({
      histories,
      lastInteractive: confirmShell('call_1'),
      query: query(JSON.stringify(answers))
    });
    const messages = chats2GPTMessages({
      messages: histories,
      reserveId: false,
      reserveTool: true
    });
    const toolMsg = messages.find(
      (m) => m.role === 'tool' && (m as { tool_call_id?: string }).tool_call_id === 'call_1'
    );
    expect(toolMsg?.content).toBe(getConfirmToolResponseText(answers));
  });

  it('skip signal writes the skip notice', () => {
    const histories = [aiItem([tool('call_1')])];
    patchConfirmResumeHistories({
      histories,
      lastInteractive: confirmShell('call_1'),
      query: query(JSON.stringify({ skip: true }))
    });
    expect(findTool(histories, 'call_1')?.response).toBe(CONFIRM_SKIP_RESPONSE);
  });

  it('empty or invalid JSON writes the empty notice', () => {
    const h1 = [aiItem([tool('call_1')])];
    patchConfirmResumeHistories({
      histories: h1,
      lastInteractive: confirmShell('call_1'),
      query: query('{}')
    });
    expect(findTool(h1, 'call_1')?.response).toBe(CONFIRM_EMPTY_RESPONSE);

    const h2 = [aiItem([tool('call_1')])];
    patchConfirmResumeHistories({
      histories: h2,
      lastInteractive: confirmShell('call_1'),
      query: query('not-json')
    });
    expect(findTool(h2, 'call_1')?.response).toBe(CONFIRM_EMPTY_RESPONSE);
  });

  it('does nothing without confirmCard flag', () => {
    const histories = [aiItem([tool('call_1')])];
    patchConfirmResumeHistories({
      histories,
      lastInteractive: confirmShell('call_1', false),
      query: query(JSON.stringify(answers))
    });
    expect(findTool(histories, 'call_1')?.response).toBe('等待用户确认：请选择口径。');
  });

  it('does nothing without lastInteractive', () => {
    const histories = [aiItem([tool('call_1')])];
    patchConfirmResumeHistories({ histories, lastInteractive: undefined, query: query('{}') });
    expect(findTool(histories, 'call_1')?.response).toBe('等待用户确认：请选择口径。');
  });

  it('nested shell patches only the deepest toolCallId', () => {
    const nested: any = {
      type: 'childrenInteractive',
      params: { childrenResponse: confirmShell('call_inner') },
      entryNodeIds: ['subNode'],
      memoryEdges: [],
      nodeOutputs: []
    };
    const histories = [aiItem([tool('call_outer', 'sub-wait'), tool('call_inner')])];
    patchConfirmResumeHistories({
      histories,
      lastInteractive: nested,
      query: query(JSON.stringify(answers))
    });
    expect(findTool(histories, 'call_inner')?.response).toBe(getConfirmToolResponseText(answers));
    expect(findTool(histories, 'call_outer')?.response).toBe('sub-wait');
  });

  it('no matching tool id leaves histories untouched', () => {
    const histories = [aiItem([tool('other')])];
    patchConfirmResumeHistories({
      histories,
      lastInteractive: confirmShell('call_1'),
      query: query(JSON.stringify(answers))
    });
    expect(findTool(histories, 'other')?.response).toBe('等待用户确认：请选择口径。');
  });

  it('supports deprecated singular value.tool and null tools', () => {
    const histories: any[] = [
      { obj: ChatRoleEnum.AI, value: [{ tools: null }, { tool: tool('call_1') }] }
    ];
    patchConfirmResumeHistories({
      histories,
      lastInteractive: confirmShell('call_1'),
      query: query(JSON.stringify(answers))
    });
    expect(findTool(histories, 'call_1')?.response).toBe(getConfirmToolResponseText(answers));
  });

  it('ignores non-AI items', () => {
    const histories = [
      { obj: ChatRoleEnum.Human, value: [{ text: { content: 'q' } }] },
      aiItem([tool('call_1')])
    ];
    patchConfirmResumeHistories({
      histories,
      lastInteractive: confirmShell('call_1'),
      query: query(JSON.stringify(answers))
    });
    expect(histories[0].value[0].text.content).toBe('q');
    expect(findTool(histories, 'call_1')?.response).toBe(getConfirmToolResponseText(answers));
  });
});
