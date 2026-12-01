import { describe, expect, it } from 'vitest';
import { NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { dispatchHostTool } from '@fastgpt/service/core/workflow/dispatch/interactive/hostTool';

const TRANSPORT_KEY = NodeOutputKeyEnum.hostToolResult;

const suspendProps = (params: Record<string, any> = {}) =>
  ({
    histories: [],
    node: { isEntry: false },
    params: {
      [NodeInputKeyEnum.hostToolName]: 'getCurrentXfjInfoForKhzb',
      [NodeInputKeyEnum.hostToolArgs]: undefined,
      ...params
    },
    query: [],
    lastInteractive: undefined,
    lang: 'zh-CN'
  }) as any;

const resumeProps = (content: string, lastInteractiveType = 'userInput') =>
  ({
    histories: [
      { obj: 'Human', value: [] },
      { obj: 'AI', value: [] }
    ],
    node: { isEntry: true },
    params: {
      [NodeInputKeyEnum.hostToolName]: 'getCurrentXfjInfoForKhzb',
      [NodeInputKeyEnum.hostToolArgs]: undefined
    },
    query: [{ text: { content } }],
    lastInteractive: { type: lastInteractiveType }
  }) as any;

describe('dispatchHostTool suspend', () => {
  it('returns userInput interactive shell with single transport key', async () => {
    const result = await dispatchHostTool(suspendProps());
    const interactive = result[DispatchNodeResponseKeyEnum.interactive];
    expect(interactive.type).toBe('userInput');
    expect(JSON.parse(interactive.params.description)).toEqual({
      tool: 'getCurrentXfjInfoForKhzb',
      args: {}
    });
    expect(interactive.params.inputForm).toHaveLength(1);
    expect(interactive.params.inputForm[0].key).toBe(TRANSPORT_KEY);
    expect(interactive.params.inputForm[0].required).toBe(false);
    expect(interactive.params.inputForm[0].label).toBe('工具返回结果');
    expect(interactive.params.hostToolShell).toBe(true);
    expect(interactive.params.confirmCard).toBeUndefined();
  });

  it('normalizes args across object / JSON string / invalid / undefined', async () => {
    const object = await dispatchHostTool(
      suspendProps({ [NodeInputKeyEnum.hostToolArgs]: { a: 1 } })
    );
    expect(
      JSON.parse(object[DispatchNodeResponseKeyEnum.interactive].params.description).args
    ).toEqual({ a: 1 });
    const jsonString = await dispatchHostTool(
      suspendProps({ [NodeInputKeyEnum.hostToolArgs]: '{"a":1}' })
    );
    expect(
      JSON.parse(jsonString[DispatchNodeResponseKeyEnum.interactive].params.description).args
    ).toEqual({ a: 1 });
    const invalid = await dispatchHostTool(
      suspendProps({ [NodeInputKeyEnum.hostToolArgs]: '{bad json' })
    );
    expect(
      JSON.parse(invalid[DispatchNodeResponseKeyEnum.interactive].params.description).args
    ).toEqual({});
    const array = await dispatchHostTool(suspendProps({ [NodeInputKeyEnum.hostToolArgs]: [1, 2] }));
    expect(
      JSON.parse(array[DispatchNodeResponseKeyEnum.interactive].params.description).args
    ).toEqual({});
  });

  it('returns error without suspending when tool name is blank', async () => {
    const result = await dispatchHostTool(suspendProps({ [NodeInputKeyEnum.hostToolName]: '   ' }));
    expect(result[DispatchNodeResponseKeyEnum.interactive]).toBeUndefined();
    expect(result.error).toBeDefined();
  });

  it('still suspends when entry but lastInteractive is not userInput', async () => {
    const props = resumeProps('{}', 'userSelect');
    const result = await dispatchHostTool(props);
    expect(result[DispatchNodeResponseKeyEnum.interactive].type).toBe('userInput');
  });
});

describe('dispatchHostTool resume', () => {
  it('unwraps single transport key and resets entry', async () => {
    const props = resumeProps(JSON.stringify({ [TRANSPORT_KEY]: '文本' }));
    const result = await dispatchHostTool(props);
    expect(result.data?.[TRANSPORT_KEY]).toBe('文本');
    expect(result[DispatchNodeResponseKeyEnum.toolResponses]).toBe('文本');
    expect(props.node.isEntry).toBe(false);
    expect(result[DispatchNodeResponseKeyEnum.rewriteHistories]).toEqual([]);
  });

  it('passes multi-key bridge object through untouched', async () => {
    const bridge = { xfjInfo: '信息', other: 1 };
    const result = await dispatchHostTool(resumeProps(JSON.stringify(bridge)));
    expect(result[DispatchNodeResponseKeyEnum.toolResponses]).toEqual(bridge);
  });

  it('does not unwrap single key that is not the transport key', async () => {
    const result = await dispatchHostTool(resumeProps(JSON.stringify({ xfjInfo: '信息' })));
    expect(result[DispatchNodeResponseKeyEnum.toolResponses]).toEqual({ xfjInfo: '信息' });
  });

  it('passes arrays and JSON primitives through', async () => {
    const array = await dispatchHostTool(resumeProps(JSON.stringify([1, 'a'])));
    expect(array[DispatchNodeResponseKeyEnum.toolResponses]).toEqual([1, 'a']);
    const string = await dispatchHostTool(resumeProps('"abc"'));
    expect(string[DispatchNodeResponseKeyEnum.toolResponses]).toBe('abc');
    const number = await dispatchHostTool(resumeProps('123'));
    expect(number[DispatchNodeResponseKeyEnum.toolResponses]).toBe(123);
  });

  it('falls back to raw text for non-JSON and empty string for blank', async () => {
    const raw = await dispatchHostTool(resumeProps('<html>页面</html>'));
    expect(raw[DispatchNodeResponseKeyEnum.toolResponses]).toBe('<html>页面</html>');
    const blank = await dispatchHostTool(resumeProps('   '));
    expect(blank[DispatchNodeResponseKeyEnum.toolResponses]).toBe('');
  });

  it('keeps placeholder submit value so workflow continues', async () => {
    const result = await dispatchHostTool(
      resumeProps(JSON.stringify({ [TRANSPORT_KEY]: '无法获取对应内容' }))
    );
    expect(result[DispatchNodeResponseKeyEnum.toolResponses]).toBe('无法获取对应内容');
  });
});
