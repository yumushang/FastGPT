import { describe, it, expect, afterEach } from 'vitest';
import { z } from 'zod';
import {
  createDocumentTagParser,
  parseDocOpenTag,
  compactDocumentText,
  describeDocumentError,
  isDocumentTagEnabled,
  isDocumentTagReviewEnabled,
  UNCLOSED_DOCUMENT_NOTICE,
  DEFAULT_DOCUMENT_FAILED_NOTICE,
  type DocStreamEvent
} from '../../../../../../core/workflow/dispatch/ai/tool/documentStream';

const visible = (events: DocStreamEvent[]) =>
  events
    .filter((e) => e.type === 'text' || e.type === 'invalid')
    .map((e) => (e as { text: string }).text)
    .join('');

const bodies = (events: DocStreamEvent[]) =>
  events
    .filter((e) => e.type === 'body')
    .map((e) => (e as { text: string }).text)
    .join('');

const feedAll = (chunks: string[]) => {
  const p = createDocumentTagParser();
  const events: DocStreamEvent[] = [];
  for (const c of chunks) events.push(...p.push(c));
  events.push(...p.end());
  return { events, tags: p.tags };
};

/** 确定性伪随机，保证可复现 */
const rng = (seed: number) => () => {
  seed = (seed * 9301 + 49297) % 233280;
  return seed / 233280;
};
const randomSplit = (s: string, seed: number) => {
  const r = rng(seed);
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    const len = 1 + Math.floor(r() * 6);
    out.push(s.slice(i, i + len));
    i += len;
  }
  return out;
};

const sample = `前文说明
<doc op="create" title="季度报告"># 第一节
正文里有 <docx 不是标签，也有 <b>html</b>，还有 1<2。
</doc>
中间文本
<doc op="replace" block="3" version="2">替换后的内容</doc >
结尾`;

describe('createDocumentTagParser', () => {
  it('整体一次输入', () => {
    const { events, tags } = feedAll([sample]);
    expect(visible(events)).toBe('前文说明\n\n中间文本\n\n结尾');
    expect(tags).toHaveLength(2);
    expect(tags[0].attrs).toEqual({ op: 'create', title: '季度报告' });
    expect(tags[0].body).toBe('# 第一节\n正文里有 <docx 不是标签，也有 <b>html</b>，还有 1<2。\n');
    expect(tags[1].attrs).toEqual({ op: 'replace', block: 3, version: 2 });
    expect(tags[1].body).toBe('替换后的内容');
    expect(
      events.filter((e) => e.type === 'open').map((e) => (e as { index: number }).index)
    ).toEqual([0, 1]);
    expect(events.filter((e) => e.type === 'close')).toHaveLength(2);
  });

  it('逐字符分包与随机切分结果一致', () => {
    const whole = feedAll([sample]);
    const perChar = feedAll(sample.split(''));
    expect(visible(perChar.events)).toBe(visible(whole.events));
    expect(perChar.tags).toEqual(whole.tags);
    expect(bodies(perChar.events)).toBe(bodies(whole.events));

    for (let seed = 1; seed <= 30; seed++) {
      const r = feedAll(randomSplit(sample, seed));
      expect(visible(r.events)).toBe(visible(whole.events));
      expect(r.tags).toEqual(whole.tags);
    }
  });

  it('body 事件为增量且拼起来等于完整正文', () => {
    const p = createDocumentTagParser();
    const ev = [
      ...p.push('<doc op="create" title="t">第一段'),
      ...p.push('第二段'),
      ...p.push('</doc>')
    ];
    const bodyEv = ev.filter((e) => e.type === 'body');
    expect(bodyEv.map((e) => (e as { text: string }).text)).toEqual(['第一段', '第二段']);
    expect(ev.filter((e) => e.type === 'text')).toHaveLength(0);
  });

  it('<docx、裸 <、TEXT 态的 </doc> 原样回放', () => {
    const { events, tags } = feedAll(['a<docx b<c</doc>d<docu']);
    expect(visible(events)).toBe('a<docx b<c</doc>d<docu');
    expect(tags).toHaveLength(0);
    expect(events.some((e) => e.type === 'invalid')).toBe(false);
  });

  it('属性引号内允许 >，支持单引号', () => {
    const { events, tags } = feedAll([`<doc op='create' title='a>b"c'>x</doc>`]);
    expect(tags).toHaveLength(1);
    expect(tags[0].attrs.title).toBe('a>b"c');
    expect(tags[0].body).toBe('x');
    expect(visible(events)).toBe('');
  });

  it('跨包的 <doc / </doc / </doc > 能正确闭合', () => {
    const { events, tags } = feedAll(['<do', 'c op="delete" block="2"', '></do', 'c', ' >尾']);
    expect(tags).toHaveLength(1);
    expect(tags[0].attrs).toEqual({ op: 'delete', block: 2 });
    expect(visible(events)).toBe('尾');
  });

  it('流结束回放待定尾部', () => {
    const { events } = feedAll(['文本</do']);
    expect(visible(events)).toBe('文本</do');
  });

  it('未闭合标签在 end 时产出 unclosed', () => {
    const p = createDocumentTagParser();
    p.push('<doc op="create" title="t">已输出的正文');
    const ev = p.end();
    expect(ev).toEqual([{ type: 'unclosed', index: 0 }]);
    expect(p.tags[0].body).toBe('已输出的正文');
    // end 后回到 TEXT 态
    expect(p.push('<doc op="delete" block="1"></doc>')).toEqual([
      { type: 'open', index: 1, attrs: { op: 'delete', block: 1 } },
      { type: 'close', index: 1 }
    ]);
  });

  it('未闭合的标签头在 end 时按文本回放', () => {
    const { events, tags } = feedAll(['<doc op="create" title="t']);
    expect(tags).toHaveLength(0);
    expect(visible(events)).toBe('<doc op="create" title="t');
  });

  it('非法属性产出 invalid 并回放原文，后续标签不受影响', () => {
    const { events, tags } = feedAll([
      '<doc op="create">x</doc>A<doc op="insert" after="end">y</doc>'
    ]);
    expect(tags).toHaveLength(1);
    expect(tags[0].attrs).toEqual({ op: 'insert', after: 'end' });
    const inv = events.find((e) => e.type === 'invalid');
    expect(inv).toEqual({ type: 'invalid', text: '<doc op="create">' });
    expect(visible(events)).toBe('<doc op="create">x</doc>A');
  });

  it('标签头超过 1KB 按文本回放', () => {
    const long = '<doc op="create" title="' + 'x'.repeat(1100) + '">body</doc>';
    const { events, tags } = feedAll(randomSplit(long, 3));
    expect(tags).toHaveLength(0);
    expect(events.some((e) => e.type === 'invalid')).toBe(true);
    expect(visible(events)).toBe(long);
  });

  it('空输入安全', () => {
    const p = createDocumentTagParser();
    expect(p.push('')).toEqual([]);
    expect(p.end()).toEqual([]);
  });
});

describe('parseDocOpenTag', () => {
  it('create 需要非空 title，并截断 200 字', () => {
    expect(parseDocOpenTag(' op="create" title="  " ')).toEqual({ error: 'create 需要非空 title' });
    const r = parseDocOpenTag(' op="create" title="' + '标'.repeat(250) + '"');
    expect('attrs' in r && Array.from(r.attrs.title!).length).toBe(200);
  });

  it('replace/delete 需要正整数 block', () => {
    expect(parseDocOpenTag(' op="replace"')).toHaveProperty('error');
    expect(parseDocOpenTag(' op="replace" block="0"')).toHaveProperty('error');
    expect(parseDocOpenTag(' op="replace" block="-1"')).toHaveProperty('error');
    expect(parseDocOpenTag(' op="replace" block="1.5"')).toHaveProperty('error');
    expect(parseDocOpenTag(' op="delete" block="7" doc="d"')).toEqual({
      attrs: { op: 'delete', block: 7, doc: 'd' }
    });
  });

  it('insert 需要 after 为非负整数或 end', () => {
    expect(parseDocOpenTag(' op="insert"')).toHaveProperty('error');
    expect(parseDocOpenTag(' op="insert" after="-1"')).toHaveProperty('error');
    expect(parseDocOpenTag(' op="insert" after="0"')).toEqual({
      attrs: { op: 'insert', after: 0 }
    });
    expect(parseDocOpenTag(" op='insert' after='end'")).toEqual({
      attrs: { op: 'insert', after: 'end' }
    });
  });

  it('rewrite_selection 不得带 block/after/title', () => {
    expect(parseDocOpenTag(' op="rewrite_selection"')).toEqual({
      attrs: { op: 'rewrite_selection' }
    });
    expect(parseDocOpenTag(' op="rewrite_selection" block="1"')).toHaveProperty('error');
    expect(parseDocOpenTag(' op="rewrite_selection" title="t"')).toHaveProperty('error');
  });

  it('version 若有为正整数，未知属性忽略，op 非法报错', () => {
    expect(parseDocOpenTag(' op="delete" block="1" version="0"')).toHaveProperty('error');
    expect(parseDocOpenTag(' op="delete" block="1" version="3" foo="bar"')).toEqual({
      attrs: { op: 'delete', block: 1, version: 3 }
    });
    expect(parseDocOpenTag(' op="foo"')).toHaveProperty('error');
    expect(parseDocOpenTag('')).toHaveProperty('error');
  });
});

describe('compactDocumentText', () => {
  it('无标签原样返回', () => {
    const s = '普通文本 <docx 不是标签 </doc> 也不是';
    expect(compactDocumentText(s)).toBe(s);
  });

  it('按顺序替换为回执 / 回执+注释 / 错误，缺省用失败文案', () => {
    const s =
      'A<doc op="create" title="t">1</doc>B<doc op="delete" block="1"></doc>C<doc op="delete" block="2"></doc>D<doc op="delete" block="3"></doc>E';
    expect(
      compactDocumentText(s, [
        { receipt: '已创建报告（v1）', comment: ' <!--doc:a-->' },
        { receipt: '已删除' },
        { error: '写入失败：目标段落不存在' }
      ])
    ).toBe(
      'A已创建报告（v1）\n\n<!--doc:a-->B已删除C写入失败：目标段落不存在D' +
        DEFAULT_DOCUMENT_FAILED_NOTICE +
        'E'
    );
  });

  it('未闭合的尾部标签整体替换为中断提示', () => {
    expect(compactDocumentText('前<doc op="create" title="t">正文没写完')).toBe(
      '前' + UNCLOSED_DOCUMENT_NOTICE
    );
    expect(compactDocumentText('前<doc op="create" title="t"')).toBe(
      '前' + UNCLOSED_DOCUMENT_NOTICE
    );
    expect(compactDocumentText('前<doc op="create" title="t">x</doc')).toBe(
      '前' + UNCLOSED_DOCUMENT_NOTICE
    );
  });

  it('非法属性的标签按普通文本保留，不占替换位', () => {
    const s = '<doc op="create">x</doc>|<doc op="create" title="t">y</doc>';
    expect(compactDocumentText(s, [{ receipt: 'R' }])).toBe('<doc op="create">x</doc>|R');
  });
});

describe('describeDocumentError', () => {
  it('各类错误映射', () => {
    expect(describeDocumentError(new Error('文档版本冲突，请重新读取文档后再编辑'))).toBe(
      '版本冲突，请重新读取大纲后再改'
    );
    expect(describeDocumentError(new Error('目标段落不存在'))).toBe(
      '目标段落不存在，请重新读取大纲'
    );
    expect(describeDocumentError(new Error('选区原文不匹配'))).toBe(
      '缺少选区或选区已失效，请重新选择文字'
    );
    expect(describeDocumentError(new Error('会话不存在或无权访问'))).toBe('没有该文档的写入权限');
    expect(describeDocumentError(new Error('boom'))).toBe('写入失败，请重试');
    expect(describeDocumentError(undefined)).toBe('写入失败，请重试');
  });

  it('ZodError 返回字段列表', () => {
    const schema = z.object({ block: z.number(), docId: z.string() });
    const r = schema.safeParse({ block: 'x', docId: 1 });
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(describeDocumentError(r.error)).toBe('文档写入参数错误：block、docId');
    }
  });
});

describe('isDocumentTagEnabled', () => {
  const old = process.env.DOCUMENT_WRITE_MODE;
  afterEach(() => {
    if (old === undefined) delete process.env.DOCUMENT_WRITE_MODE;
    else process.env.DOCUMENT_WRITE_MODE = old;
  });

  it('默认启用，json 回滚', () => {
    delete process.env.DOCUMENT_WRITE_MODE;
    expect(isDocumentTagEnabled()).toBe(true);
    process.env.DOCUMENT_WRITE_MODE = 'tag';
    expect(isDocumentTagEnabled()).toBe(true);
    process.env.DOCUMENT_WRITE_MODE = 'json';
    expect(isDocumentTagEnabled()).toBe(false);
  });
});

describe('isDocumentTagReviewEnabled', () => {
  afterEach(() => {
    delete process.env.DOCUMENT_TAG_REVIEW;
  });

  it('默认关闭直写，仅 on 启用修订建议', () => {
    delete process.env.DOCUMENT_TAG_REVIEW;
    expect(isDocumentTagReviewEnabled()).toBe(false);
    process.env.DOCUMENT_TAG_REVIEW = 'off';
    expect(isDocumentTagReviewEnabled()).toBe(false);
    process.env.DOCUMENT_TAG_REVIEW = 'on';
    expect(isDocumentTagReviewEnabled()).toBe(true);
  });
});

describe('兼容模型偶发不规范的 <doc> 标签', () => {
  it('支持中文弯引号属性、双尖括号 <<doc ...>> 与 </doc>>', () => {
    const p = createDocumentTagParser();
    const events: DocStreamEvent[] = [
      ...p.push('前文\n<<doc op=“create” title=“标题”>>\n正文内容\n</doc>>\n后文'),
      ...p.end()
    ];
    const opens = events.filter((e) => e.type === 'open');
    expect(opens).toHaveLength(1);
    expect((opens[0] as { attrs: { op: string; title: string } }).attrs).toMatchObject({
      op: 'create',
      title: '标题'
    });
    expect(bodies(events)).toBe('\n正文内容\n');
    expect(visible(events)).toBe('前文\n\n后文');
    expect(events.some((e) => e.type === 'close')).toBe(true);
  });

  it('parseDocOpenTag 与 compactDocumentText 同样兼容弯引号和双尖括号', () => {
    expect(parseDocOpenTag(' op=“replace” block=“3” ')).toEqual({
      attrs: { op: 'replace', block: 3 }
    });
    const out = compactDocumentText('说明\n<<doc op=“replace” block=“3”>>新正文</doc>>结束', [
      { receipt: '已替换第 3 段（v2）', comment: '<!-- doc:replace doc=A block=3 version=2 -->' }
    ]);
    expect(out).toContain('已替换第 3 段（v2）');
    expect(out).not.toContain('<doc');
    expect(out).toContain('说明');
    expect(out).toContain('结束');
  });
});

describe('模型失误容错补充', () => {
  it('解析无引号属性、大小写、#编号、v版本、中文 end 与自闭合 delete', () => {
    expect(parseDocOpenTag(' OP=replace BLOCK=#5 version=V2 doc = A ')).toEqual({
      attrs: { op: 'replace', block: 5, version: 2, doc: 'A' }
    });
    expect(parseDocOpenTag(' op=insert after=文末 ')).toEqual({
      attrs: { op: 'insert', after: 'end' }
    });
    expect(parseDocOpenTag(' op=delete block= 3 / ')).toEqual({
      attrs: { op: 'delete', block: 3 }
    });
  });

  it('流式解析自闭合 <doc op="delete" block="3"/> 直接开闭且不吞后文', () => {
    const p = createDocumentTagParser();
    const events = [...p.push('前文<doc op="delete" block="3"/>后文'), ...p.end()];
    expect(events.map((e) => e.type)).toEqual(['text', 'open', 'close', 'text']);
    expect(visible(events)).toBe('前文后文');
  });

  it('compactDocumentText 支持自闭合与无引号 replace', () => {
    const out = compactDocumentText('A<doc op=delete block=3/>B<doc op=replace block=5>新</doc>C', [
      { receipt: '已删除第 3 段（v2）' },
      { receipt: '已替换第 5 段（v2）' }
    ]);
    expect(out).toBe('A已删除第 3 段（v2）B已替换第 5 段（v2）C');
  });
});

describe('HTML 注释包装的 doc 标签容错', () => {
  it('兼容 <!-- doc:replace block="54">正文</doc> --> 与 <!-- <doc ...>正文</doc> -->', () => {
    for (const [input, attrs] of [
      ['A<!-- doc:replace block="54">新正文</doc> -->B', { op: 'replace', block: 54 }],
      ['A<!-- <doc op="insert" after="end">追加</doc> -->B', { op: 'insert', after: 'end' }]
    ] as const) {
      const p = createDocumentTagParser();
      const events = [...p.push(input), ...p.end()];
      const opens = events.filter((e) => e.type === 'open');
      expect(opens).toHaveLength(1);
      expect((opens[0] as { attrs: Record<string, unknown> }).attrs).toMatchObject(attrs);
      expect(visible(events)).toBe('AB');
      expect(events.some((e) => e.type === 'close')).toBe(true);
    }
  });

  it('空注释 <!-- doc:replace block="54" --> 不会被当成写入', () => {
    const p = createDocumentTagParser();
    const events = [...p.push('A<!-- doc:replace block="54" -->B'), ...p.end()];
    expect(events.some((e) => e.type === 'open')).toBe(false);
    expect(events.some((e) => e.type === 'close')).toBe(false);
  });

  it('compactDocumentText 兼容注释包装并替换为回执', () => {
    const out = compactDocumentText('A<!-- doc:replace block="54">新正文</doc> -->B', [
      { receipt: '已替换第 54 段（v7）' }
    ]);
    expect(out).toBe('A已替换第 54 段（v7）B');
    const out2 = compactDocumentText('A<!-- <doc op="delete" block="3"/> -->B', [
      { receipt: '已删除第 3 段（v7）' }
    ]);
    expect(out2).toBe('A已删除第 3 段（v7）B');
  });
});

describe('再补充：全角赋值符与注释包装空白', () => {
  it('支持全角冒号/等号赋值与 doc: 后空白', () => {
    expect(parseDocOpenTag(' op：replace block＝“5” ')).toEqual({
      attrs: { op: 'replace', block: 5 }
    });
    const p = createDocumentTagParser();
    const events = [...p.push('A<!-- doc: replace block="5">正文</doc> -->B'), ...p.end()];
    expect(events.some((e) => e.type === 'open')).toBe(true);
    expect(bodies(events)).toBe('正文');
    expect(visible(events)).toBe('AB');
    expect(
      compactDocumentText('A<!-- doc: replace block="5">正文</doc> -->B', [
        { receipt: '已替换第 5 段（v2）' }
      ])
    ).toBe('A已替换第 5 段（v2）B');
  });

  it('空注释包装不外显变形标签', () => {
    const p = createDocumentTagParser();
    const events = [...p.push('A<!-- doc:replace block="5" -->B'), ...p.end()];
    expect(visible(events)).toBe('AB');
  });
});

describe('属性实体解码与带空格自闭合', () => {
  it('解析 title 中的 XML 实体与带空格自闭合标签', () => {
    expect(parseDocOpenTag(' op=create title="A &lt;B&gt; &amp; C"')).toEqual({
      attrs: { op: 'create', title: 'A <B> & C' }
    });
    expect(parseDocOpenTag(' op=delete block=3 / ')).toEqual({
      attrs: { op: 'delete', block: 3 }
    });
    const p = createDocumentTagParser();
    const events = [...p.push('<doc op="delete" block="3" />tail'), ...p.end()];
    expect(events.map((e) => e.type)).toEqual(['open', 'close', 'text']);
    expect(visible(events)).toBe('tail');
    const out = compactDocumentText('<doc op="delete" block="3" />tail', [
      { receipt: '已删除第 3 段（v2）' }
    ]);
    expect(out).toBe('已删除第 3 段（v2）tail');
  });
});
