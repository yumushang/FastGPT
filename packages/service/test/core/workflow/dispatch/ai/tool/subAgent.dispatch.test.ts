import { describe, expect, it, vi, beforeEach } from 'vitest';

const captured: any[] = [];
let scripted: any = {};

vi.mock('@fastgpt/service/core/workflow/dispatch/ai/tool/toolCall', () => ({
  runToolCall: vi.fn(async (props: any) => {
    captured.push(props);
    return {
      requestIds: [],
      toolDispatchFlowResponses: [],
      toolCallInputTokens: 0,
      toolCallOutputTokens: 0,
      toolCallTotalPoints: 0,
      completeMessages: [],
      assistantResponses: [{ text: { content: '子终答' } }],
      finish_reason: 'stop',
      ...scripted
    };
  })
}));
vi.mock('@fastgpt/service/core/ai/model', () => ({
  getLLMModel: vi.fn((m?: string) => ({
    model: m || 'system-default',
    name: m || 'system-default',
    maxContext: 100000,
    toolChoice: true
  }))
}));
vi.mock('@fastgpt/service/core/workflow/dispatch/utils', () => ({
  filterToolNodeIdByEdges: ({ nodeId, edges }: any) =>
    edges
      .filter((e: any) => e.source === nodeId && e.targetHandle === 'selectedTools')
      .map((e: any) => e.target),
  getNodeErrResponse: ({ error }: any) => ({
    toolResponses: { error: String(error) },
    error: String(error)
  }),
  getHistories: (n: number, h: any[]) => (n <= 0 ? [] : h.slice(-n))
}));
vi.mock('@fastgpt/service/core/workflow/dispatch/tools/readFiles', () => ({
  getFileContentFromLinks: vi.fn(async () => ({ text: '' })),
  getHistoryFileLinks: vi.fn(() => [])
}));
vi.mock('@fastgpt/service/core/chat/postTextCensor', () => ({
  postTextCensor: vi.fn()
}));
vi.mock('@fastgpt/web/i18n/utils', () => ({
  i18nT: vi.fn((key: string) => key)
}));
vi.mock('@fastgpt/service/core/chat/document/controller', () => ({
  getDocument: vi.fn(async () => ({
    docId: 'doc1',
    title: '季报',
    version: 2,
    blocks: [
      { blockId: 2, type: 'paragraph', markdown: '甲'.repeat(600) },
      { blockId: 3, type: 'paragraph', markdown: '前缀工作建议后缀' },
      { blockId: 4, type: 'paragraph', markdown: '乙'.repeat(600) }
    ]
  }))
}));

import {
  buildAnnotationsPromptText,
  dispatchRunTools,
  documentTagSystemPrompt
} from '@fastgpt/service/core/workflow/dispatch/ai/tool/index';
import { SubAgentNode } from '@fastgpt/global/core/workflow/template/system/subAgent';
import { getToolConfigStatus } from '@fastgpt/global/core/app/formEdit/utils';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';

const rtTool = (nodeId: string, name: string, flowNodeType = FlowNodeTypeEnum.skill) => ({
  nodeId,
  name,
  flowNodeType,
  avatar: '',
  intro: `${name}简介`,
  inputs: [
    {
      key: NodeInputKeyEnum.textareaInput,
      renderTypeList: ['textarea'],
      valueType: 'string',
      required: true,
      value: '正文'
    }
  ],
  outputs: []
});

const toolEdge = (source: string, target: string) => ({
  source,
  target,
  sourceHandle: 'selectedTools',
  targetHandle: 'selectedTools',
  status: 'active'
});

const baseProps = (over: any = {}) => ({
  node: {
    nodeId: 'node1',
    name: '节点',
    flowNodeType: FlowNodeTypeEnum.toolCall,
    inputs: [],
    isEntry: true
  },
  runtimeNodes: [],
  runtimeEdges: [],
  histories: [],
  query: [],
  chatConfig: {},
  runningAppInfo: { id: 'app1', teamId: 't1', tmbId: 'm1', name: 'app' },
  runningUserInfo: {
    username: 'u',
    teamName: 't',
    memberName: 'm',
    contact: '',
    teamId: 't1',
    tmbId: 'm1'
  },
  uid: 'u1',
  chatId: 'c1',
  variableState: { toRuntimeRecord: () => ({}), toStoreRecord: () => ({}) },
  workflowStreamResponse: vi.fn(),
  usagePush: vi.fn(),
  params: {
    useReadSkill: false,
    model: 'main-model',
    systemPrompt: '静态人设',
    userChatInput: '任务',
    history: 6
  },
  ...over
});

const systemContent = (props: any) => {
  const sys = props.messages.find((m: any) => m.role === 'system');
  return typeof sys?.content === 'string' ? sys.content : JSON.stringify(sys?.content);
};

beforeEach(() => {
  captured.length = 0;
  scripted = {};
  vi.unstubAllEnvs();
});

describe('文档能力只来自本节点的工具连线', () => {
  it.each([
    ['node1', true, true],
    ['other', true, false],
    ['node1', false, false]
  ] as const)('source=%s enabled=%s', async (source, enabled, expected) => {
    const docs = ['d1', 'd2'].map((id) => rtTool(id, '文档', FlowNodeTypeEnum.documentEdit));
    await dispatchRunTools(
      baseProps({
        documentContext: enabled ? { enabled: true } : undefined,
        runtimeNodes: docs,
        runtimeEdges: docs.map((doc) => toolEdge(source, doc.nodeId))
      }) as any
    );
    expect(captured[0].documentNode?.nodeId).toBe(expected ? 'd1' : undefined);
    expect(captured[0].toolNodes).toEqual([]);
    expect(captured[0].childToolPool).toEqual([]);
  });
  it('标签模式：系统提示含 <doc op= 协议，选区提示附带只读上下文', async () => {
    const docs = [rtTool('d1', '文档', FlowNodeTypeEnum.documentEdit)];
    const selection = {
      startBlockId: 3,
      endBlockId: 3,
      startOffset: 2,
      endOffset: 6,
      text: '工作建议'
    };
    await dispatchRunTools(
      baseProps({
        documentContext: { enabled: true, docId: 'doc1', version: 2, selection },
        runtimeNodes: docs,
        runtimeEdges: docs.map((doc) => toolEdge('node1', doc.nodeId))
      }) as any
    );
    const content = systemContent(captured[0]);
    expect(content).toContain('<doc op="create"');
    expect(content).toContain('rewrite_selection');
    expect(content).toContain('只读数据');
    const before = content.split('【选区前】')[1].split('\n【选区】')[0];
    expect(before).toHaveLength(500);
    expect(before.endsWith('前缀')).toBe(true);
    expect(before.startsWith('甲')).toBe(true);
    expect(content).toContain('【选区】工作建议');
    const afterLines = content.split('【选区后】')[1].split('\n');
    const after = afterLines[0] + '\n\n' + afterLines[2];
    expect(after).toHaveLength(500);
    expect(after.startsWith('后缀')).toBe(true);
    expect(after.endsWith('乙')).toBe(true);
    expect(content).not.toContain('甲'.repeat(501));
    expect(content).not.toContain('乙'.repeat(501));
    expect(captured[0].docWriteMode).toBe('tag');
  });

  it('标签模式：选区上下文读取失败时仅附选区原文', async () => {
    const docs = [rtTool('d1', '文档', FlowNodeTypeEnum.documentEdit)];
    const controller = await import('@fastgpt/service/core/chat/document/controller');
    vi.mocked(controller.getDocument).mockRejectedValueOnce(new Error('db down'));
    await dispatchRunTools(
      baseProps({
        documentContext: {
          enabled: true,
          docId: 'doc1',
          version: 2,
          selection: {
            startBlockId: 3,
            endBlockId: 3,
            startOffset: 2,
            endOffset: 6,
            text: '工作建议'
          }
        },
        runtimeNodes: docs,
        runtimeEdges: docs.map((doc) => toolEdge('node1', doc.nodeId))
      }) as any
    );
    const content = systemContent(captured[0]);
    expect(content).toContain('【选区】工作建议');
    expect(content).not.toContain('【选区前】');
  });

  it('文档上下文未启用时不注入标签协议', async () => {
    await dispatchRunTools(baseProps() as any);
    expect(systemContent(captured[0])).not.toContain('<doc op="');
  });

  it('带选区时系统提示注入选区约束与原文', async () => {
    const docs = [rtTool('d1', '文档', FlowNodeTypeEnum.documentEdit)];
    const selection = {
      startBlockId: 3,
      endBlockId: 3,
      startOffset: 2,
      endOffset: 6,
      text: '工作建议'
    };
    vi.stubEnv('DOCUMENT_WRITE_MODE', 'json');
    try {
      await dispatchRunTools(
        baseProps({
          documentContext: { enabled: true, docId: 'doc1', version: 2, selection },
          runtimeNodes: docs,
          runtimeEdges: docs.map((doc) => toolEdge('node1', doc.nodeId))
        }) as any
      );
    } finally {
      vi.unstubAllEnvs();
    }
    const content = systemContent(captured[0]);
    expect(content).not.toContain('<doc op="');
    expect(content).toContain('本轮选区约束');
    expect(content).toContain('工作建议');
    expect(content).toContain('doc_rewrite_selection');
  });
});

describe('SubAgentNode template', () => {
  it('is a tool with isolated context, silent streaming and LLM-facing params', () => {
    expect(SubAgentNode.isTool).toBe(true);
    const byKey = Object.fromEntries(SubAgentNode.inputs.map((i) => [i.key, i]));
    expect(byKey[NodeInputKeyEnum.history].value).toBe(0);
    expect(byKey[NodeInputKeyEnum.aiChatIsResponseText].value).toBe(false);
    expect(byKey[NodeInputKeyEnum.inheritCallerModel].value).toBe(true);
    expect(byKey[NodeInputKeyEnum.aiSystemPrompt].toolDescription).toBeTruthy();
    expect(byKey[NodeInputKeyEnum.userChatInput].toolDescription).toBeTruthy();
    expect(byKey[NodeInputKeyEnum.toolWhitelist]).toBeUndefined();
    expect(byKey[NodeInputKeyEnum.directOutput].toolDescription).toBeTruthy();
    expect(getToolConfigStatus({ tool: SubAgentNode }).status).toBe('configured');
  });
});

describe('dispatchRunTools subAgent branch', () => {
  const subNode = rtTool('sub1', '财务子代理', FlowNodeTypeEnum.subAgent);
  const own = rtTool('own1', '财务:域内工具');
  const poolA = {
    nodeId: 'idA',
    name: '财务:报销',
    flowNodeType: FlowNodeTypeEnum.skill,
    intro: '报销',
    toolParams: []
  };
  const poolB = {
    nodeId: 'idB',
    name: '人事:请假',
    flowNodeType: FlowNodeTypeEnum.skill,
    intro: '请假',
    toolParams: []
  };

  const subProps = (over: any = {}) =>
    baseProps({
      node: { ...subNode, isEntry: true },
      runtimeNodes: [subNode, own],
      runtimeEdges: [toolEdge('sub1', 'own1')],
      parentToolNodes: [poolA, poolB],
      parentToolModel: 'caller-model',
      params: {
        useReadSkill: false,
        model: 'main-model',
        systemPrompt: '静态人设',
        userChatInput: '任务',
        history: 0
      },
      ...over
    });

  it('sub uses only own-edge tools; caller pool ignored; inherits caller model', async () => {
    await dispatchRunTools(subProps() as any);
    const p = captured[0];
    expect(p.toolNodes.map((t: any) => t.nodeId)).toEqual(['own1']);
    expect(p.childToolPool.map((t: any) => t.nodeId)).toEqual(['own1']);
    expect(p.toolModel.model).toBe('caller-model');
  });

  it('errors with connect-tools hint when no tools at all', async () => {
    const res: any = await dispatchRunTools(
      baseProps({
        node: { ...subNode, isEntry: true },
        runtimeNodes: [subNode],
        runtimeEdges: [],
        parentToolNodes: [poolA],
        params: {
          useReadSkill: false,
          model: 'm',
          systemPrompt: '',
          userChatInput: '任务',
          history: 0,
          useUserConfirm: false
        }
      }) as any
    );
    expect(res.toolResponses.error).toContain('请为子代理连接工具');
    expect(captured.length).toBe(0);
  });

  it('bare subAgent still runs when confirm tool enabled (default)', async () => {
    const res: any = await dispatchRunTools(
      baseProps({
        node: { ...subNode, isEntry: true },
        runtimeNodes: [subNode],
        runtimeEdges: [],
        parentToolNodes: [poolA],
        params: {
          useReadSkill: false,
          model: 'm',
          systemPrompt: '',
          userChatInput: '任务',
          history: 0
        }
      }) as any
    );
    expect(res.toolResponses?.error).toBeUndefined();
    expect(captured.length).toBe(1);
    expect(captured[0].toolNodes).toEqual([]);
  });

  it('overrides system prompt and keeps context isolated (history=0)', async () => {
    await dispatchRunTools(
      subProps({
        histories: [{ obj: 'Human', value: [{ text: { content: '旧对话' } }] }],
        params: {
          useReadSkill: false,
          model: 'm',
          systemPrompt: '动态人设',
          userChatInput: '任务',
          history: 0
        }
      }) as any
    );
    const p = captured[0];
    expect(systemContent(p)).toContain('动态人设');
    expect(p.messages.length).toBe(2);
    expect(JSON.stringify(p.messages)).not.toContain('旧对话');
  });

  it('inheritCallerModel=false uses own model', async () => {
    await dispatchRunTools(
      subProps({
        params: {
          useReadSkill: false,
          model: 'own-model',
          systemPrompt: '',
          userChatInput: '任务',
          history: 0,
          inheritCallerModel: false
        }
      }) as any
    );
    expect(captured[0].toolModel.model).toBe('own-model');
  });

  it('returns answerText as toolResponses (nested tool result fix)', async () => {
    const res: any = await dispatchRunTools(subProps() as any);
    expect(res.toolResponses).toBe('子终答');
    expect(res.data.answerText).toBe('子终答');
  });

  it('terminalResponse promotes answerText; history keeps preview; no push at this layer', async () => {
    scripted = { terminalResponse: '成品原文' };
    const props = subProps();
    const res: any = await dispatchRunTools(props as any);
    expect(res.data.answerText).toBe('成品原文');
    expect(res.toolResponses).toBe('成品原文');
    expect(res.assistantResponses).toEqual([{ text: { content: '子终答' } }]);
    const fastCalls = props.workflowStreamResponse.mock.calls.filter(
      ([e]: any) => e.event === 'fastAnswer'
    );
    expect(fastCalls).toHaveLength(0);
  });

  it('no terminalResponse: no fastAnswer push', async () => {
    const props = subProps();
    await dispatchRunTools(props as any);
    const fastCalls = props.workflowStreamResponse.mock.calls.filter(
      ([e]: any) => e.event === 'fastAnswer'
    );
    expect(fastCalls).toHaveLength(0);
  });

  it('silent sub (isResponseAnswerText=false): assistantResponses undefined gate kept', async () => {
    scripted = { terminalResponse: '成品原文' };
    const props = subProps({
      params: {
        model: 'm',
        systemPrompt: '',
        userChatInput: '任务',
        history: 0,
        isResponseAnswerText: false
      }
    });
    const res: any = await dispatchRunTools(props as any);
    expect(res.data.answerText).toBe('成品原文');
    expect(res.assistantResponses).toBeUndefined();
  });
});

describe('dispatchRunTools poolMode (main node)', () => {
  const sub = rtTool('sub1', '财务子代理', FlowNodeTypeEnum.subAgent);
  const t1 = rtTool('idA', '财务:报销');
  const t2 = rtTool('idB', '人事:请假');
  const mainProps = (poolMode: boolean) =>
    baseProps({
      runtimeNodes: [sub, t1, t2],
      runtimeEdges: [toolEdge('node1', 'sub1'), toolEdge('node1', 'idA'), toolEdge('node1', 'idB')],
      params: {
        useReadSkill: false,
        model: 'm',
        systemPrompt: '主提示词',
        userChatInput: '问题',
        history: 6,
        toolPoolMode: poolMode
      }
    });

  it('poolMode exposes only sub-agents and injects catalog', async () => {
    await dispatchRunTools(mainProps(true) as any);
    const p = captured[0];
    expect(p.toolNodes.map((t: any) => t.nodeId)).toEqual(['sub1']);
    expect(p.childToolPool.map((t: any) => t.nodeId)).toEqual(['sub1', 'idA', 'idB']);
    const sys = systemContent(p);
    expect(sys).toContain('工具池目录');
    expect(sys).toContain('名称: 财务:报销 | id: idA');
    expect(sys).toContain('directOutput');
  });

  it('poolMode off keeps all tools (zero impact)', async () => {
    await dispatchRunTools(mainProps(false) as any);
    const p = captured[0];
    expect(p.toolNodes.length).toBe(3);
    expect(systemContent(p)).not.toContain('工具池目录');
  });

  it('poolMode without sub-agent degrades to all tools', async () => {
    const props = baseProps({
      runtimeNodes: [t1, t2],
      runtimeEdges: [toolEdge('node1', 'idA'), toolEdge('node1', 'idB')],
      params: {
        useReadSkill: false,
        model: 'm',
        systemPrompt: '',
        userChatInput: '问题',
        history: 6,
        toolPoolMode: true
      }
    });
    await dispatchRunTools(props as any);
    expect(captured[0].toolNodes.length).toBe(2);
  });

  it('visibleToMain finished tool stays in main tools and out of catalog', async () => {
    const finished = {
      ...rtTool('idC', '成品报告'),
      inputs: [
        ...rtTool('idC', '成品报告').inputs,
        { key: 'visibleToMain', renderTypeList: ['switch'], valueType: 'boolean', value: true },
        { key: 'directOutput', renderTypeList: ['switch'], valueType: 'boolean', value: true }
      ]
    };
    const props = baseProps({
      runtimeNodes: [sub, t1, finished],
      runtimeEdges: [toolEdge('node1', 'sub1'), toolEdge('node1', 'idA'), toolEdge('node1', 'idC')],
      params: {
        useReadSkill: false,
        model: 'm',
        systemPrompt: '主提示词',
        userChatInput: '问题',
        history: 6,
        toolPoolMode: true
      }
    });
    await dispatchRunTools(props as any);
    const p = captured[0];
    expect(p.toolNodes.map((t: any) => t.nodeId)).toEqual(['sub1', 'idC']);
    const sys = systemContent(p);
    expect(sys).toContain('名称: 财务:报销 | id: idA');
    expect(sys).not.toContain('成品报告');
  });
});

describe('dispatchRunTools read_skill catalog mode', () => {
  const sk = rtTool('sk1', '池技能', FlowNodeTypeEnum.skill);
  const mainWithSkill = (over: any = {}) =>
    baseProps({
      runtimeNodes: [sk],
      runtimeEdges: [toolEdge('node1', 'sk1')],
      params: { model: 'm', systemPrompt: '主提示词', userChatInput: 'q', history: 6 },
      ...over
    });

  it('mode on: skills excluded from llm tools but kept in pool and skillNodes', async () => {
    await dispatchRunTools(mainWithSkill() as any);
    expect(captured[0].toolNodes.map((t: any) => t.nodeId)).toEqual([]);
    expect(captured[0].skillNodes.map((t: any) => t.nodeId)).toEqual(['sk1']);
    expect(captured[0].childToolPool.map((t: any) => t.nodeId)).toEqual(['sk1']);
  });

  it('mode on + poolMode: system catalog does not advertise skills', async () => {
    const sub = rtTool('sub1', '财务子代理', FlowNodeTypeEnum.subAgent);
    await dispatchRunTools(
      mainWithSkill({
        runtimeNodes: [sub, sk],
        runtimeEdges: [toolEdge('node1', 'sub1'), toolEdge('node1', 'sk1')],
        params: {
          model: 'm',
          systemPrompt: '主提示词',
          userChatInput: 'q',
          history: 6,
          toolPoolMode: true
        }
      }) as any
    );
    expect(systemContent(captured[0])).not.toContain('池技能');
    expect(captured[0].skillNodes.map((t: any) => t.nodeId)).toEqual(['sk1']);
  });

  it('mode off: v1 per-skill tools', async () => {
    await dispatchRunTools(
      mainWithSkill({
        params: {
          model: 'm',
          systemPrompt: '主提示词',
          userChatInput: 'q',
          history: 6,
          useReadSkill: false
        }
      }) as any
    );
    expect(captured[0].toolNodes.map((t: any) => t.nodeId)).toEqual(['sk1']);
    expect(captured[0].skillNodes).toEqual([]);
  });

  it('subAgent own-edge skills enter its read_skill catalog', async () => {
    const sub = rtTool('sub1', '财务子代理', FlowNodeTypeEnum.subAgent);
    await dispatchRunTools(
      baseProps({
        node: { ...sub, isEntry: true },
        runtimeNodes: [sub, sk],
        runtimeEdges: [toolEdge('sub1', 'sk1')],
        parentToolNodes: [],
        params: {
          model: 'm',
          systemPrompt: '',
          userChatInput: '任务',
          history: 0
        }
      }) as any
    );
    expect(captured[0].skillNodes.map((t: any) => t.nodeId)).toEqual(['sk1']);
    expect(captured[0].toolNodes).toEqual([]);
  });
});

describe('documentTagSystemPrompt', () => {
  const annotationsText =
    '[1] blockId=25\n原文：原始段落\n意见：补充数据依据\n\n[2] blockId=30\n原文：另一段\n意见：精简表述';

  it('review 关闭（默认）：提示直接写入报告，不含修订建议文案', () => {
    vi.unstubAllEnvs();
    const prompt = documentTagSystemPrompt();
    expect(prompt).toContain('直接写入报告');
    expect(prompt).not.toContain('生成建议');
    expect(prompt).not.toContain('待用户接受');
    expect(prompt).not.toContain('应用');
  });

  it('review 开启：保留修订建议文案', () => {
    vi.stubEnv('DOCUMENT_TAG_REVIEW', 'on');
    try {
      const prompt = documentTagSystemPrompt();
      expect(prompt).toContain('修订建议');
      expect(prompt).toContain('需用户逐条接受');
      expect(prompt).toContain('生成修订建议');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('批注模式：含批注序号/原文/意见与仅批注意规则，且优先于选区文案', () => {
    vi.unstubAllEnvs();
    const prompt = documentTagSystemPrompt({
      annotationsText,
      selectionContextText: '选区内容'
    });
    expect(prompt).toContain('[1] blockId=25');
    expect(prompt).toContain('[2] blockId=30');
    expect(prompt).toContain('原文：原始段落');
    expect(prompt).toContain('意见：补充数据依据');
    expect(prompt).toContain('先按 order 逐条处理批注');
    expect(prompt).toContain('按 order 逐条处理批注');
    expect(prompt).toContain('未提及的段落不要改动');
    expect(prompt).toContain('用户要求时可用 create');
    expect(prompt).toContain('不使用 rewrite_selection');
    expect(prompt).toContain('标签可省略 version');
    expect(prompt).not.toContain('【选区上下文】');
    expect(prompt).not.toContain('选区内容');
    expect(prompt).not.toContain('生成建议');
    expect(prompt).not.toContain('待用户接受');
  });

  it('review 开启时批注模式仍保留修订建议文案且附批注上下文', () => {
    vi.stubEnv('DOCUMENT_TAG_REVIEW', 'on');
    try {
      const prompt = documentTagSystemPrompt({ annotationsText });
      expect(prompt).toContain('修订建议');
      expect(prompt).toContain('需用户逐条接受');
      expect(prompt).toContain('[1] blockId=25');
      expect(prompt).toContain('不使用 rewrite_selection');
      expect(prompt).not.toContain('<doc op="rewrite_selection">');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('跨块同一条意见合并为一个编号，覆盖段落逐个列出', () => {
    const text = buildAnnotationsPromptText([
      {
        id: 'a2',
        order: 1,
        blockId: 3,
        anchorText: '第三段原文',
        selectedText: '第三段片段',
        note: '精简这两段',
        groupId: 'g1'
      },
      {
        id: 'a1',
        order: 1,
        blockId: 2,
        anchorText: '第二段原文',
        selectedText: '第二段片段',
        note: '精简这两段',
        groupId: 'g1'
      },
      {
        id: 'a3',
        order: 2,
        blockId: 5,
        anchorText: '第五段原文',
        note: '补充依据'
      }
    ]);
    expect(text).toContain('[1] blockId=2、blockId=3');
    expect(text).toContain('原文：第二段原文');
    expect(text).toContain('原文：第三段原文');
    expect(text).toContain('选中片段（blockId=2）：第二段片段');
    expect(text).toContain('选中片段（blockId=3）：第三段片段');
    expect(text.match(/意见：精简这两段/g)).toHaveLength(1);
    expect(text).toContain('[2] blockId=5');
    expect(text).toContain('意见：补充依据');
    const prompt = documentTagSystemPrompt({ annotationsText: text });
    expect(prompt).toContain('需要对其中每个 blockId 各输出一个标签');
  });
});
