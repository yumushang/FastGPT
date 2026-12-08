import { describe, expect, it } from 'vitest';
import {
  applyToolProgress,
  compactChildProcess,
  findToolById,
  mergeSubAgentToolItems,
  summarizeChildProcess,
  CHILD_PROCESS_MAX_DEPTH,
  CHILD_PROCESS_MAX_STEPS
} from '@fastgpt/global/core/chat/toolProgress';
import type { AIChatItemValueItemType, ToolProgressType } from '@fastgpt/global/core/chat/type';

const card = (
  id: string,
  childProcess: AIChatItemValueItemType[] = []
): AIChatItemValueItemType => ({
  id,
  tools: [
    {
      id,
      toolName: '财务子代理',
      toolAvatar: '',
      functionName: 'nodeSub',
      params: '{}',
      childProcess
    }
  ]
});

const progress = (p: Partial<ToolProgressType> & { parentId: string }): ToolProgressType => ({
  kind: 'text',
  ...p
});

const toolOf = (values: AIChatItemValueItemType[], id: string) => findToolById(values, id)!;

describe('applyToolProgress 增量合并', () => {
  it('reasoning 连续增量拼接进同一项', () => {
    let values = [card('p1')];
    values = applyToolProgress(
      values,
      progress({ parentId: 'p1', kind: 'reasoning', reasoning: '甲' })
    );
    values = applyToolProgress(
      values,
      progress({ parentId: 'p1', kind: 'reasoning', reasoning: '乙' })
    );
    expect(toolOf(values, 'p1').childProcess).toEqual([{ reasoning: { content: '甲乙' } }]);
  });

  it('text 连续增量拼接；reasoning 与 text 交替分项', () => {
    let values = [card('p1')];
    values = applyToolProgress(
      values,
      progress({ parentId: 'p1', kind: 'reasoning', reasoning: '想' })
    );
    values = applyToolProgress(values, progress({ parentId: 'p1', kind: 'text', text: '答' }));
    values = applyToolProgress(values, progress({ parentId: 'p1', kind: 'text', text: '案' }));
    values = applyToolProgress(
      values,
      progress({ parentId: 'p1', kind: 'reasoning', reasoning: '再想' })
    );
    expect(toolOf(values, 'p1').childProcess).toEqual([
      { reasoning: { content: '想' } },
      { text: { content: '答案' } },
      { reasoning: { content: '再想' } }
    ]);
  });

  it('空增量不改变数组', () => {
    const values = [card('p1', [{ text: { content: 'x' } }])];
    expect(applyToolProgress(values, progress({ parentId: 'p1', kind: 'text', text: '' }))).toBe(
      values
    );
    expect(
      applyToolProgress(values, progress({ parentId: 'p1', kind: 'reasoning', reasoning: '' }))
    ).toBe(values);
  });

  it('toolCall 建项，连续调用合并进同一 tools 数组', () => {
    let values = [card('p1')];
    values = applyToolProgress(
      values,
      progress({
        parentId: 'p1',
        kind: 'toolCall',
        id: 'c1',
        tool: {
          id: 'c1',
          toolName: '知识库搜索',
          toolAvatar: 'a',
          functionName: 'n1',
          params: '{"q":'
        }
      })
    );
    values = applyToolProgress(
      values,
      progress({
        parentId: 'p1',
        kind: 'toolCall',
        id: 'c2',
        tool: {
          id: 'c2',
          toolName: '知识库搜索',
          toolAvatar: 'a',
          functionName: 'n1',
          params: '{}'
        }
      })
    );
    const child = toolOf(values, 'p1').childProcess!;
    expect(child).toHaveLength(1);
    expect(child[0].tools).toHaveLength(2);
    expect(child[0].tools![0].response).toBeUndefined();
  });

  it('toolCall 同 id 幂等，不重复建项', () => {
    const p = progress({
      parentId: 'p1',
      kind: 'toolCall',
      id: 'c1',
      tool: { id: 'c1', toolName: 'T', params: '' }
    });
    let values = applyToolProgress([card('p1')], p);
    const once = toolOf(values, 'p1').childProcess;
    values = applyToolProgress(values, p);
    expect(toolOf(values, 'p1').childProcess).toEqual(once);
  });

  it('toolParams 拼接参数、toolResponse 回填结果', () => {
    let values = applyToolProgress(
      [card('p1')],
      progress({
        parentId: 'p1',
        kind: 'toolCall',
        id: 'c1',
        tool: { id: 'c1', toolName: 'T', params: '{"q":' }
      })
    );
    values = applyToolProgress(
      values,
      progress({ parentId: 'p1', kind: 'toolParams', id: 'c1', tool: { id: 'c1', params: '"x"}' } })
    );
    expect(toolOf(values, 'c1').params).toBe('{"q":"x"}');
    values = applyToolProgress(
      values,
      progress({
        parentId: 'p1',
        kind: 'toolResponse',
        id: 'c1',
        tool: { id: 'c1', response: '结果' }
      })
    );
    expect(toolOf(values, 'c1').response).toBe('结果');
  });

  it('error 追加错误文案行', () => {
    const values = applyToolProgress(
      [card('p1')],
      progress({ parentId: 'p1', kind: 'error', id: 'e1', text: '子代理没有可用工具' })
    );
    expect(toolOf(values, 'p1').childProcess).toEqual([
      { text: { content: '子代理没有可用工具' } }
    ]);
  });

  it('parentId 未命中时建占位项兜住乱序', () => {
    const values = applyToolProgress(
      [],
      progress({ parentId: 'ghost', kind: 'reasoning', reasoning: 'x' })
    );
    expect(values).toHaveLength(1);
    expect(values[0].tools![0].id).toBe('ghost');
    expect(values[0].tools![0].childProcess).toEqual([{ reasoning: { content: 'x' } }]);
  });

  it('两个子代理交错事件互不串卡', () => {
    let values = [card('p1'), card('p2')];
    values = applyToolProgress(values, progress({ parentId: 'p1', kind: 'text', text: '一' }));
    values = applyToolProgress(values, progress({ parentId: 'p2', kind: 'text', text: '二' }));
    values = applyToolProgress(values, progress({ parentId: 'p1', kind: 'text', text: '三' }));
    expect(toolOf(values, 'p1').childProcess).toEqual([{ text: { content: '一三' } }]);
    expect(toolOf(values, 'p2').childProcess).toEqual([{ text: { content: '二' } }]);
  });

  it('嵌套子代理：parentId 指向内层卡片时归内层', () => {
    const inner = card('c1');
    let values = [card('p1', [{ id: 'c1', tools: inner.tools }])];
    values = applyToolProgress(values, progress({ parentId: 'c1', kind: 'text', text: '内层' }));
    expect(toolOf(values, 'p1').childProcess![0].tools![0].childProcess).toEqual([
      { text: { content: '内层' } }
    ]);
    expect(toolOf(values, 'p1').childProcess![0].tools![0].toolName).toBe('财务子代理');
  });

  it('不可变：入参不被修改', () => {
    const values = [card('p1', [{ text: { content: '原' } }])];
    const snapshot = JSON.stringify(values);
    const next = applyToolProgress(values, progress({ parentId: 'p1', kind: 'text', text: '新' }));
    expect(JSON.stringify(values)).toBe(snapshot);
    expect(next).not.toBe(values);
    expect(toolOf(next, 'p1').childProcess![0].text!.content).toBe('原新');
  });

  it('超过深度上限不再下钻，落占位项', () => {
    const deepId = `L${CHILD_PROCESS_MAX_DEPTH + 1}`;
    let nested: AIChatItemValueItemType[] = [];
    for (let i = CHILD_PROCESS_MAX_DEPTH + 1; i >= 0; i--) {
      nested = [card(`L${i}`, nested)];
    }
    const next = applyToolProgress(nested, progress({ parentId: deepId, kind: 'text', text: 'x' }));
    expect(next).toHaveLength(2);
    expect(next[1].tools![0].id).toBe(deepId);
    expect(next[1].tools![0].childProcess).toEqual([{ text: { content: 'x' } }]);
    expect(next[0]).toEqual(nested[0]);
  });
});

describe('compactChildProcess 落库压缩', () => {
  it('空输入返回空数组', () => {
    expect(compactChildProcess(undefined)).toEqual([]);
    expect(compactChildProcess([])).toEqual([]);
  });

  it('步骤超上限保留尾部（最终答复不被截掉）', () => {
    const process = Array.from({ length: CHILD_PROCESS_MAX_STEPS + 10 }, (_, i) => ({
      text: { content: `t${i}` }
    }));
    const compacted = compactChildProcess(process);
    expect(compacted).toHaveLength(CHILD_PROCESS_MAX_STEPS);
    expect(compacted[compacted.length - 1].text!.content).toBe(`t${process.length - 1}`);
  });

  it('text/reasoning 超 2000 字符首尾截断', () => {
    const long = 'a'.repeat(3000);
    const [item] = compactChildProcess([{ text: { content: long }, reasoning: { content: long } }]);
    expect(item.text!.content.length).toBeLessThan(3000);
    expect(item.text!.content.startsWith('a'.repeat(1000))).toBe(true);
    expect(item.text!.content.endsWith('a'.repeat(1000))).toBe(true);
    expect(item.reasoning!.content).toBe(item.text!.content);
  });

  it('工具结果按 500/500 截断，hideInUI 保留全文', () => {
    const long = 'b'.repeat(2000);
    const [item] = compactChildProcess([
      {
        tools: [
          { id: 't1', toolName: 'T', toolAvatar: '', functionName: '', params: '', response: long },
          {
            id: 't2',
            toolName: 'T',
            toolAvatar: '',
            functionName: '',
            params: '',
            response: long,
            hideInUI: true
          }
        ]
      }
    ]);
    expect(item.tools![0].response!.length).toBeLessThan(2000);
    expect(item.tools![1].response).toBe(long);
  });

  it('未完成工具的 response 保持 undefined（不被压成空串）', () => {
    const [item] = compactChildProcess([
      { tools: [{ id: 't1', toolName: 'T', toolAvatar: '', functionName: '', params: '' }] }
    ]);
    expect(item.tools![0].response).toBeUndefined();
  });

  it('递归压缩嵌套 childProcess', () => {
    const long = 'c'.repeat(3000);
    const [item] = compactChildProcess([
      {
        tools: [
          {
            id: 'p2',
            toolName: 'T',
            toolAvatar: '',
            functionName: '',
            params: '',
            childProcess: [{ text: { content: long } }]
          }
        ]
      }
    ]);
    expect(item.tools![0].childProcess![0].text!.content.length).toBeLessThan(3000);
  });
});

describe('summarizeChildProcess 行内摘要', () => {
  it('空过程返回 preparing', () => {
    expect(summarizeChildProcess([])).toEqual({
      stage: 'preparing',
      toolName: '',
      done: 0,
      total: 0
    });
    expect(summarizeChildProcess(undefined).stage).toBe('preparing');
  });

  it('存在未完成工具时取该工具名', () => {
    const summary = summarizeChildProcess([
      {
        tools: [
          {
            id: 'a',
            toolName: '搜索',
            toolAvatar: '',
            functionName: '',
            params: '',
            response: 'ok'
          },
          { id: 'b', toolName: '计算', toolAvatar: '', functionName: '', params: '' }
        ]
      }
    ]);
    expect(summary).toEqual({ stage: 'tool', toolName: '计算', done: 1, total: 2 });
  });

  it('工具全完成后按末项形态给 stage', () => {
    const tools = [
      { id: 'a', toolName: '搜索', toolAvatar: '', functionName: '', params: '', response: 'ok' }
    ];
    expect(summarizeChildProcess([{ tools }, { text: { content: 'x' } }]).stage).toBe('text');
    expect(summarizeChildProcess([{ tools }, { reasoning: { content: 'x' } }]).stage).toBe(
      'reasoning'
    );
    expect(summarizeChildProcess([{ tools }]).stage).toBe('running');
  });
});

describe('mergeSubAgentToolItems resume 双轮去重', () => {
  const round = (id: string, childProcess: AIChatItemValueItemType[], response?: string) => ({
    type: 'tool',
    tools: [
      {
        id,
        toolName: '财务子代理',
        toolAvatar: '',
        functionName: 'nodeSub',
        params: '{"task":"x"}',
        ...(response !== undefined ? { response } : {}),
        childProcess
      }
    ]
  });

  it('无重复时原样返回', () => {
    const values = [round('p1', [{ text: { content: 'a' } }])];
    expect(mergeSubAgentToolItems(values)).toBe(values);
  });

  it('同 id 两轮合并为首现位置的一项', () => {
    const values = [
      round('p1', [{ text: { content: '一轮' } }], '等待用户确认'),
      { type: 'text', text: { content: '中间正文' } },
      round('p1', [{ text: { content: '二轮' } }], '最终结果')
    ];
    const merged = mergeSubAgentToolItems(values as AIChatItemValueItemType[]);
    expect(merged).toHaveLength(2);
    expect(merged[1]).toEqual({ type: 'text', text: { content: '中间正文' } });
    const tool = merged[0].tools![0];
    expect(tool.response).toBe('最终结果');
    expect(tool.childProcess).toEqual([
      { text: { content: '一轮' } },
      { text: { content: '二轮' } }
    ]);
  });

  it('确认步骤 pending 与 answered 并存时只留最新态', () => {
    const confirm = (response?: string) => ({
      id: 'cf',
      toolName: '人工确认',
      toolAvatar: '',
      functionName: 'user_confirm',
      params: '{}',
      ...(response !== undefined ? { response } : {})
    });
    const values = [
      round('p1', [{ tools: [confirm('等待用户确认：是否提交')] }]),
      round('p1', [{ tools: [confirm('用户已确认')] }], 'done')
    ];
    const merged = mergeSubAgentToolItems(values as AIChatItemValueItemType[]);
    const child = merged[0].tools![0].childProcess!;
    expect(child).toHaveLength(1);
    expect(child[0].tools).toHaveLength(1);
    expect(child[0].tools![0].response).toBe('用户已确认');
  });

  it('不带 childProcess 的同名工具不参与合并', () => {
    const plain = {
      type: 'tool',
      tools: [
        {
          id: 'x',
          toolName: '普通工具',
          toolAvatar: '',
          functionName: '',
          params: '',
          response: '1'
        }
      ]
    };
    const values = [plain, plain];
    expect(mergeSubAgentToolItems(values as AIChatItemValueItemType[])).toBe(values);
  });

  it('保留 type 判别字段与 value 顺序，整值去重后丢弃', () => {
    const values = [
      { type: 'text', text: { content: '前' } },
      round('p1', [{ text: { content: 'a' } }]),
      round('p1', [{ text: { content: 'b' } }])
    ];
    const merged = mergeSubAgentToolItems(values as AIChatItemValueItemType[]);
    expect(merged.map((v) => v.type ?? 'text')).toEqual(['text', 'tool']);
    expect(merged[0].text!.content).toBe('前');
  });
});

describe('findToolById', () => {
  it('命中单数 tool 与复数 tools', () => {
    const single: AIChatItemValueItemType[] = [
      { tool: { id: 's', toolName: '', toolAvatar: '', functionName: '', params: '' } }
    ];
    expect(findToolById(single, 's')?.id).toBe('s');
    expect(findToolById([card('p1')], 'p1')?.toolName).toBe('财务子代理');
  });

  it('未命中返回 undefined，空 id 不下钻', () => {
    expect(findToolById([card('p1')], 'nope')).toBeUndefined();
    expect(findToolById([card('p1')], '')).toBeUndefined();
    expect(findToolById(undefined, 'p1')).toBeUndefined();
  });
});
