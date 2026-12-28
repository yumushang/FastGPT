import { describe, it, expect, afterEach, vi } from 'vitest';
import { z } from 'zod';
import {
  createDocumentTagParser,
  parseDocOpenTag,
  compactDocumentText,
  describeDocumentError,
  isDocumentTagEnabled,
  isDocumentTagReviewEnabled,
  isDocumentTagInlineEnabled,
  isDocumentHistoryTrimEnabled,
  UNCLOSED_DOCUMENT_NOTICE,
  DEFAULT_DOCUMENT_FAILED_NOTICE,
  createReceiptClaimFilter,
  stripReceiptClaims,
  hasReceiptClaim,
  trimDocumentHistoryText,
  trimDocumentHistoryMessages,
  inlineDocumentText,
  stripReceiptClaimsOutsideTags,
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
      {
        type: 'open',
        index: 1,
        attrs: { op: 'delete', block: 1 },
        raw: '<doc op="delete" block="1">'
      },
      { type: 'close', index: 1, raw: '</doc>' }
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

describe('B1 模型自写写入回执过滤（流式不重复）', () => {
  const runFilter = (chunks: string[]) => {
    const filter = createReceiptClaimFilter();
    const out = chunks.map((chunk) => filter.push(chunk)).join('') + filter.flush();
    return out;
  };

  it('B1 普通文本含“已”跨 chunk 不重复输出，不再平方级累积', () => {
    expect(runFilter(['好的，已为您', '整理说明。', '接下来说明', '第二点'])).toBe(
      '好的，已为您整理说明。接下来说明第二点'
    );
    expect(runFilter(['第一段。', '第二段。', '第三段。'])).toBe('第一段。第二段。第三段。');
  });

  it('B1 超长“已…”尾部会在超限时一次性吐出且不残留重复', () => {
    const long = `已${'甲'.repeat(70)}。`;
    const out = runFilter([long.slice(0, 30), long.slice(30), '尾巴']);
    expect(out).toBe(`${long}尾巴`);
    expect(out.split('已').length).toBe(2);
  });

  it('B1 回执跨 chunk 拆分、大小写/全角数字/无括号变体均被过滤', () => {
    expect(runFilter(['已替换第 3 ', '段（v2）', '\n说明'])).toBe('\n说明');
    expect(runFilter(['已替换第 ３ 段（Ｖ２）'])).toBe('');
    expect(runFilter(['已替换第 3 段 v2'])).toBe('');
    expect(runFilter(['已替换第 3 段', '，这是普通说明'])).toBe('这是普通说明');
    expect(runFilter(['已保存。说明'])).toBe('说明');
    expect(runFilter(['已修改完成，'])).toBe('');
  });

  it('L2 回执与普通文本同 chunk、正常说明不被误删、标签正文不被修改', () => {
    expect(stripReceiptClaims('已替换第 3 段（v2）\n这是说明')).toBe('\n这是说明');
    expect(stripReceiptClaims('已替换的内容如下：\n- 条目')).toBe('已替换的内容如下：\n- 条目');
    expect(stripReceiptClaims('已追加到文末（V3）。正常文本')).toBe('正常文本');
    expect(hasReceiptClaim('已保存')).toBe(true);
    expect(hasReceiptClaim('已替换第 5 段')).toBe(true);
    expect(hasReceiptClaim('已替换的内容如下')).toBe(false);
    expect(
      stripReceiptClaimsOutsideTags('<doc op="replace" block="3">正文含已保存</doc>已保存')
    ).toBe('<doc op="replace" block="3">正文含已保存</doc>');
  });

  it('omitText 仅保留服务端回执，不保留模型正文', () => {
    const out = compactDocumentText(
      '主轮说明\n<doc op="replace" block="3">新正文</doc>\n尾注',
      [{ receipt: '已替换第 3 段（v3）' }],
      { omitText: true, includeComments: false }
    );
    expect(out).toBe('已替换第 3 段（v3）');
  });
});

describe('F1/F2/H-1 回执过滤逐字符与边界', () => {
  const perChar = (text: string) => {
    const filter = createReceiptClaimFilter();
    return [...text].map((c) => filter.push(c)).join('') + filter.flush();
  };

  it('F1 逐字符/单标点/独立换行 chunk 原样保序输出，不丢标点或换行', () => {
    const sentence = '好的，已为您整理说明。接下来说明第二点';
    expect(perChar(sentence)).toBe(sentence);
    expect(perChar('Hello, world!')).toBe('Hello, world!');
    const filter = createReceiptClaimFilter();
    expect(['Hello', ',', ' world', '!'].map((c) => filter.push(c)).join('') + filter.flush()).toBe(
      'Hello, world!'
    );
    const filter2 = createReceiptClaimFilter();
    expect(
      ['第一段。', '\n', '第二段。'].map((c) => filter2.push(c)).join('') + filter2.flush()
    ).toBe('第一段。\n第二段。');
    const filter3 = createReceiptClaimFilter();
    expect(
      ['好的', '，', '已', '为', '您', '整', '理', '说', '明', '。', '接', '下', '来']
        .map((c) => filter3.push(c))
        .join('') + filter3.flush()
    ).toBe('好的，已为您整理说明。接下来');
  });

  it('H-1 回执在“段/保存/字母 v”后断包仍整体过滤，不残留 （v2）/ v2', () => {
    expect(perChar('已替换第 3 段（v2）\n说明')).toBe('\n说明');
    const filter = createReceiptClaimFilter();
    expect(['已替换第 3 段', '（v2）'].map((c) => filter.push(c)).join('') + filter.flush()).toBe(
      ''
    );
    const filter2 = createReceiptClaimFilter();
    expect(['已替换第 3 段 v', '2'].map((c) => filter2.push(c)).join('') + filter2.flush()).toBe(
      ''
    );
    const filter3 = createReceiptClaimFilter();
    expect(['内容已', '保存'].map((c) => filter3.push(c)).join('') + filter3.flush()).toBe('内容');
    expect(perChar('内容已保存')).toBe('内容');
    const filter4 = createReceiptClaimFilter();
    expect(
      ['已替换第 3 段', '（v2）', '。', '正常文本'].map((c) => filter4.push(c)).join('') +
        filter4.flush()
    ).toBe('正常文本');
  });

  it('F2 定语/名词性正常说明不被误删，裸成功声明可覆盖', () => {
    for (const prose of [
      '已保存的版本是 v2',
      '已保存的设置可以在历史记录中查看',
      '已追加到文末的内容',
      '已保存（v2）的配置说明',
      '已替换的内容如下：\n- 条目'
    ]) {
      expect(stripReceiptClaims(prose)).toBe(prose);
      expect(hasReceiptClaim(prose)).toBe(false);
      expect(perChar(prose)).toBe(prose);
    }
    expect(stripReceiptClaims('已替换第3段v12')).toBe('');
    expect(perChar('已替换第3段v12')).toBe('');
    for (const claim of [
      '已修改。',
      '已替换',
      '已删除，',
      '已更新。',
      '已完成修改。',
      '已写入报告。'
    ]) {
      expect(stripReceiptClaims(claim)).toBe('');
      expect(hasReceiptClaim(claim)).toBe(true);
    }
    expect(stripReceiptClaims('已替换第 3 段（v2）\n这是说明')).toBe('\n这是说明');
    expect(stripReceiptClaims('已保存（v2）')).toBe('');
  });

  it('M-1 裸成功声明与版本声明在同一判定中，正常叙述保留', () => {
    expect(stripReceiptClaims('已修改后的内容保持不变')).toBe('已修改后的内容保持不变');
    expect(stripReceiptClaims('已写入报告后请查看')).toBe('已写入报告后请查看');
    expect(stripReceiptClaims('已完成修改，这是后续说明')).toBe('这是后续说明');
    expect(hasReceiptClaim('已完成修改')).toBe(true);
    expect(hasReceiptClaim('已写入报告')).toBe(true);
  });

  it('M-4 describeDocumentError 优先输出结构化 code 的可操作原因', () => {
    const err = (code: string, message = 'x') =>
      Object.assign(new Error(message), { code, type: 'document' });
    expect(describeDocumentError(err('DOC_TOO_LARGE'))).toContain('大小限制');
    expect(describeDocumentError(err('DOC_INVALID_ARGS'))).toContain('参数无效');
    expect(describeDocumentError(err('DOC_STORAGE_ERROR'))).toContain('存储读写异常');
    expect(describeDocumentError(err('DOC_NOT_FOUND'))).toContain('文档不存在');
    expect(describeDocumentError(err('DOC_FORBIDDEN'))).toContain('写入权限');
    expect(describeDocumentError(new Error('文档超过 MongoDB 大小限制'))).toContain('大小限制');
  });
});

describe('G-1/G-2/L-6 成功声明变体与数量回执断包', () => {
  const perChar = (text: string) => {
    const filter = createReceiptClaimFilter();
    return [...text].map((c) => filter.push(c)).join('') + filter.flush();
  };
  const chunksRun = (chunks: string[]) => {
    const filter = createReceiptClaimFilter();
    return chunks.map((c) => filter.push(c)).join('') + filter.flush();
  };

  it('G-1 成功声明变体（已成功/已经/已完成/为您/本段）均被识别，疑问/定语/教程不误删', () => {
    const claims = [
      '已成功修改第 3 段',
      '已成功修改第 3 段（v3）',
      '已经修改',
      '已经成功修改第 3 段',
      '修改已完成',
      '修改已完成（v2）',
      '已完成第 3 段修改',
      '已完成修改',
      '已为您修改完毕',
      '已成功保存',
      '已经替换第 2 段'
    ];
    for (const claim of claims) {
      expect(stripReceiptClaims(claim).trim()).toBe('');
      expect(perChar(claim).trim()).toBe('');
      expect(hasReceiptClaim(claim)).toBe(true);
    }
    // 整句为回执时带主语整句删除
    expect(stripReceiptClaims('本段已修改。')).toBe('');
    expect(stripReceiptClaims('第 3 段已修改。')).toBe('');
    const prose = [
      '已保存的版本是 v2',
      '本段已修改的内容如下',
      '是否已修改第 3 段？',
      '是否会修改第 3 段？',
      '可以修改第 3 段的设置',
      '可以修改已完成的内容',
      '会修改已完成的内容',
      '已修改第 3 段吗？',
      '已修改第 3 段？',
      '已完成第 3 段修改的说明',
      '已修改第 3 段（v2）吗？'
    ];
    for (const text of prose) {
      expect(stripReceiptClaims(text)).toBe(text);
      expect(perChar(text)).toBe(text);
    }
  });

  it('G-2 数量/连接表达完整识别，逐字/断包与整句 strip 一致', () => {
    const claims = [
      '已追加到文末 2 段（v3）',
      '已插入 2 段（v2）',
      '已替换 2 段（v3）',
      '已删除 2 段（v2）',
      '已改写选中段落 2 处（v3）',
      '已修改第 3、4 段（v2）',
      '已修改第 3 段和 5 段（v2）',
      '已成功修改第 3、4 段'
    ];
    for (const claim of claims) {
      expect(stripReceiptClaims(claim)).toBe('');
      expect(perChar(claim)).toBe('');
    }
    const splitCases: string[][] = [
      ['已追加到文末 2', ' 段（v', '3）', '\n说明'],
      ['已插入 ', '2', ' 段', '（v', '2）'],
      ['已替换 2', ' 段', '（v3）'],
      ['已删除', ' 2 段', '（v2）'],
      ['已改写选中段落 2', ' 处（v3）'],
      ['已修改第 3', '、', '4 段（v2）'],
      ['已修改第 3 段和 ', '5', ' 段（v2）'],
      ['已追加到文末', ' ', '2', ' 段', '（v3）', '\n说明']
    ];
    for (const chunks of splitCases) {
      const joined = chunks.join('');
      expect(chunksRun(chunks)).toBe(stripReceiptClaims(joined));
    }
  });

  it('G-2 流式断包不遗留数量/版本尾（数字后、量词后、括号前、v 后）', () => {
    expect(chunksRun(['已追加到文末 2', ' 段（v3）'])).toBe('');
    expect(chunksRun(['已追加到文末 2 段', '（v3）'])).toBe('');
    expect(chunksRun(['已追加到文末 2 段（v', '3）'])).toBe('');
    expect(chunksRun(['已插入 2', '0 段（v2）'])).toBe('');
    expect(chunksRun(['已修改第 3 段和 5', ' 段（v2）'])).toBe('');
  });
});

describe('第五轮精修（N-1/N-2/N-3）', () => {
  const perChar = (text: string) => {
    const filter = createReceiptClaimFilter();
    return [...text].map((c) => filter.push(c)).join('') + filter.flush();
  };
  const tokenRun = (text: string) => {
    const filter = createReceiptClaimFilter();
    const tokens = text.split(/(\s+|[，。；;！!？?])/).filter(Boolean);
    return tokens.map((t) => filter.push(t)).join('') + filter.flush();
  };

  it('N-1 无问号疑问句与带问号疑问句均保持原样（流式逐字/token 与整句一致）', () => {
    const questions = [
      '是否已经修改第 3 段。',
      '是否已修改第 3 段。',
      '是否已保存',
      '是不是已完成修改',
      '有没有修改第 3 段。',
      '能否完成修改。',
      '是否已经修改第 3 段？',
      '是否已修改第 3 段？',
      '是否已保存？',
      '是不是已完成修改？',
      '有没有修改第 3 段？',
      '能否完成修改？'
    ];
    for (const q of questions) {
      expect(stripReceiptClaims(q)).toBe(q);
      expect(perChar(q)).toBe(q);
      expect(tokenRun(q)).toBe(q);
      expect(hasReceiptClaim(q)).toBe(false);
    }
    // 前后拼接正常文本仍保持
    const sentence = '请确认是否已经修改第 3 段。';
    expect(perChar(sentence)).toBe(sentence);
  });

  it('N-2 文法派生前缀：报告标题/标注等字符不遗漏，流式==整句 strip', () => {
    const claims = [
      '已写入报告',
      '已成功创建报告《测试》',
      '已创建报告《年度总结》',
      '已删除第 3 段【草稿】',
      '已替换第 3 段【草稿】（v2）'
    ];
    for (const claim of claims) {
      expect(stripReceiptClaims(claim)).toBe('');
      expect(perChar(claim)).toBe('');
      expect(tokenRun(claim)).toBe('');
    }
    const mixed = '已创建报告《2024 年度总结》\n请查收。';
    expect(stripReceiptClaims(mixed)).toBe('\n请查收。');
    expect(perChar(mixed)).toBe('\n请查收。');
  });

  it('N-3 并保存/改为/已完成对/处理/替您 等变体过滤，正常说明不误删', () => {
    const claims = [
      '已成功修改第 3 段并保存',
      '已修改第 3 段并提交',
      '已修改第 3 段并生效。',
      '已修改第 3 段为新内容',
      '已替换第 3 段为新内容。',
      '已将第 3 段修改为（v2）新内容',
      '已将第 3 段修改为（v2）新内容。',
      '已完成对第 3 段的修改',
      '已处理完成',
      '已替您处理'
    ];
    for (const claim of claims) {
      expect(stripReceiptClaims(claim)).toBe('');
      expect(perChar(claim)).toBe('');
    }
    const prose = [
      '已保存的版本是 v2',
      '已处理的内容保持不变',
      '已完成对第 3 段的修改的说明',
      '已按你的要求处理。',
      '已修改后的内容保持不变',
      '已保存（v2）的配置说明'
    ];
    for (const text of prose) {
      expect(stripReceiptClaims(text)).toBe(text);
      expect(perChar(text)).toBe(text);
    }
  });
});

describe('第六轮精修（P-2/P-3/P-4）', () => {
  const perChar = (text: string) => {
    const filter = createReceiptClaimFilter();
    const outs = [...text].map((c) => filter.push(c));
    outs.push(filter.flush());
    return outs;
  };
  const joined = (text: string) => perChar(text).join('');
  const tokenRun = (text: string) => {
    const filter = createReceiptClaimFilter();
    const tokens = text.split(/(\s+|[，。；;！!？?：:])/).filter(Boolean);
    return tokens.map((t) => filter.push(t)).join('') + filter.flush();
  };

  it('P-2 普通文本逐字即时输出（无句末滞留），不因任意起始字触发 hold', () => {
    for (const text of ['这是最终结论', '请查收以下内容：第 3 段的说明']) {
      const outs = perChar(text);
      expect(outs.slice(0, -1)).toEqual([...text].map((c) => c));
      expect(outs.at(-1)).toBe('');
      expect(joined(text)).toBe(text);
      expect(tokenRun(text)).toBe(text);
    }
    // 分块普通文本：每块立即完整输出，无延迟留存
    const filter = createReceiptClaimFilter();
    const chunks = ['这是', '最终', '结论'];
    const results = chunks.map((chunk) => filter.push(chunk));
    expect(results).toEqual(chunks);
    expect(filter.flush()).toBe('');
    // 含动词但非回执的普通说明也不滞留整句
    const filter2 = createReceiptClaimFilter();
    expect(filter2.push('修改方案见下页。')).toBe('修改方案见下页。');
  });

  it('P-2 真实回执仍完整过滤（逐字/token）', () => {
    const claims = [
      '已写入报告',
      '已成功创建报告《测试》',
      '已创建报告《年度总结》',
      '已删除第 3 段【草稿】',
      '已成功修改第 3 段并保存',
      '已将第 3 段修改为（v2）新内容',
      '已处理完成',
      '修改已完成'
    ];
    for (const claim of claims) {
      expect(stripReceiptClaims(claim)).toBe('');
      expect(joined(claim)).toBe('');
    }
  });

  it('P-3 非紧邻疑问词按当前分句判定，整句与逐字/token 一致', () => {
    const questions = [
      '是否在昨天这次操作里已经修改第 3 段。',
      '有无已经修改第 3 段。',
      '能不能已经修改第 3 段。',
      '可否已保存',
      '是否要修改第 3 段。',
      '请确认是否在昨天这次操作里已经修改第 3 段。'
    ];
    for (const q of questions) {
      expect(stripReceiptClaims(q)).toBe(q);
      expect(joined(q)).toBe(q);
      expect(tokenRun(q)).toBe(q);
    }
    // 同一文本后续句子的回执仍可剥离
    const mixed = '是否在昨天这次操作里已经修改第 3 段。已保存。';
    expect(stripReceiptClaims(mixed)).toBe('是否在昨天这次操作里已经修改第 3 段。');
    expect(joined(mixed)).toBe('是否在昨天这次操作里已经修改第 3 段。');
    expect(tokenRun(mixed)).toBe('是否在昨天这次操作里已经修改第 3 段。');
  });

  it('P-4 长标题/长标注不拆半回执，流式与整句 strip 一致', () => {
    const longTitle = `已创建报告《${'年度总结内容'.repeat(20)}》`;
    const longNote = `已替换第 3 段【${'批注说明内容'.repeat(20)}】`;
    const punctTitle = `已创建报告《年度总结。第二版；终稿》`;
    for (const claim of [longTitle, longNote, punctTitle]) {
      expect(stripReceiptClaims(claim)).toBe('');
      expect(joined(claim)).toBe('');
      expect(tokenRun(claim)).toBe('');
    }
    const mixed = `${longTitle}\n请查收。`;
    expect(stripReceiptClaims(mixed)).toBe('\n请查收。');
    expect(joined(mixed)).toBe('\n请查收。');
  });
});

describe('第七轮修复（Q-2/F-P2/Q-3/Q-4）', () => {
  const perCharOutputs = (text: string) => {
    const filter = createReceiptClaimFilter();
    const outs = [...text].map((c) => filter.push(c));
    outs.push(filter.flush());
    return outs;
  };
  const perChar = (text: string) => perCharOutputs(text).join('');
  const tokenRun = (text: string) => {
    const filter = createReceiptClaimFilter();
    const tokens = text.split(/(\s+|[，。；;！!？?：:])/).filter(Boolean);
    return tokens.map((t) => filter.push(t)).join('') + filter.flush();
  };

  it('Q-2/F-P2 普通说明句逐字推送提前释放，不再滞留到句末/整句', () => {
    const prose = [
      '已保存的版本是 v2。接下来是说明。',
      '已处理的内容保持不变。',
      '已追加到文末的内容。',
      '已保存（v2）的配置说明。',
      '已修改第 3 段吗？请确认。',
      '已为您整理说明',
      '已按你的要求处理'
    ];
    for (const text of prose) {
      expect(stripReceiptClaims(text)).toBe(text);
      const outs = perCharOutputs(text);
      expect(outs.join('')).toBe(text);
      expect(tokenRun(text)).toBe(text);
      const firstNonEmpty = outs.findIndex((o) => o.length > 0);
      // 必须在句末之前开始释放，且不应滞留到最后一个字符才输出整句
      expect(firstNonEmpty).toBeGreaterThanOrEqual(0);
      expect(firstNonEmpty).toBeLessThanOrEqual(9);
      expect(firstNonEmpty).toBeLessThan(text.length - 1);
      expect(outs.filter((o) => o.length > 0).length).toBeGreaterThanOrEqual(3);
    }
    // “已保存的”“已处理的”“已追加到文末的”“已保存（v2）的”在遇“的”即可判定并释放对应前缀
    const saved = perCharOutputs('已保存的版本是 v2。');
    expect(saved[3]).toBe('已保存的');
    const modifiedQuestion = perCharOutputs('已修改第 3 段吗？请确认。');
    expect(modifiedQuestion.slice(0, 9).join('')).toBe('已修改第 3 段吗');
  });

  it('Q-2 真实回执仍完整过滤（含版本/并保存/改为/数量/长括号）', () => {
    const claims = [
      '已保存（v2）',
      '已修改第 3 段（v2）',
      '已成功修改第 3 段并保存',
      '已追加到文末 2 段（v3）',
      '已将第 3 段修改为（v2）新内容',
      '已创建报告《' + '长'.repeat(700) + '》'
    ];
    for (const claim of claims) {
      expect(stripReceiptClaims(claim)).toBe('');
      expect(perChar(claim)).toBe('');
    }
  });

  it('Q-3 逗号分句疑问不误豁免后续回执；超 512 字句内疑问状态流式一致', () => {
    const mixed = '请确认是否满足条件，已修改第 3 段。';
    expect(stripReceiptClaims(mixed)).toBe('请确认是否满足条件，');
    expect(perChar(mixed)).toBe('请确认是否满足条件，');
    expect(tokenRun(mixed)).toBe('请确认是否满足条件，');

    const longQuestion = `是否${'甲'.repeat(600)}已经修改第 3 段。`;
    expect(stripReceiptClaims(longQuestion)).toBe(longQuestion);
    expect(perChar(longQuestion)).toBe(longQuestion);
    expect(tokenRun(longQuestion)).toBe(longQuestion);

    const longQuestionThenClaim = `是否${'甲'.repeat(600)}已经修改第 3 段。已保存。`;
    const expected = `是否${'甲'.repeat(600)}已经修改第 3 段。`;
    expect(stripReceiptClaims(longQuestionThenClaim)).toBe(expected);
    expect(perChar(longQuestionThenClaim)).toBe(expected);
    expect(tokenRun(longQuestionThenClaim)).toBe(expected);
  });

  it('Q-4 多余闭括号不触发括号内持有；超长标题按上限取舍一致', () => {
    const strayClose = '》已保存。普通说明';
    expect(stripReceiptClaims(strayClose)).toBe('》普通说明');
    expect(perChar(strayClose)).toBe('》普通说明');
    expect(tokenRun(strayClose)).toBe('》普通说明');
    // 2000 字以内长标题流式与整句一致
    const longTitle = `已创建报告《${'标题内容'.repeat(450)}》`;
    expect(stripReceiptClaims(longTitle)).toBe('');
    expect(perChar(longTitle)).toBe('');
  });
});

describe('模型历史裁剪与正文保留标签', () => {
  it('两个开关默认开启，可用环境变量关闭', () => {
    expect(isDocumentTagInlineEnabled()).toBe(true);
    expect(isDocumentHistoryTrimEnabled()).toBe(true);
    vi.stubEnv('DOCUMENT_TAG_INLINE', 'off');
    vi.stubEnv('DOCUMENT_HISTORY_TRIM', 'off');
    expect(isDocumentTagInlineEnabled()).toBe(false);
    expect(isDocumentHistoryTrimEnabled()).toBe(false);
    vi.unstubAllEnvs();
  });

  const tag = (block: number, body: string) => `<doc op="replace" block="${block}">${body}</doc>`;

  it('trimDocumentHistoryText 去掉服务端回执、版本确认与方括号形式的写入提示', () => {
    expect(
      trimDocumentHistoryText(
        '按批注修改。\n\n已替换第 3、5 段（v3）\n\n文档已更新到 v4\n\n[文档写入未执行：回复中没有有效的 <doc> 标签，报告未修改]\n\n完成。',
        { keepTags: false, maxTagBodyChars: 4000 }
      )
    ).toBe('按批注修改。\n\n完成。');
  });

  it('不保留标签时只留说明文字，保留标签时标签原文不动且回执被去掉', () => {
    const content = `改两段。\n\n${tag(3, '新三段')}\n${tag(5, '新五段')}\n\n已替换第 3、5 段（v3）`;
    expect(trimDocumentHistoryText(content, { keepTags: false, maxTagBodyChars: 4000 })).toBe(
      '改两段。'
    );
    expect(trimDocumentHistoryText(content, { keepTags: true, maxTagBodyChars: 4000 })).toBe(
      `改两段。\n\n${tag(3, '新三段')}\n\n${tag(5, '新五段')}`
    );
  });

  it('标签正文超过上限时截断在换行处', () => {
    const out = trimDocumentHistoryText(tag(3, '第一行\n第二行\n第三行'), {
      keepTags: true,
      maxTagBodyChars: 5
    });
    expect(out).toBe('<doc op="replace" block="3">第一行</doc>');
  });

  it('被注释包装的标签先还原再处理，剩余的定位注释被去掉', () => {
    const wrapped = `说明\n<!-- ${tag(3, '新三段')} -->\n<!-- doc:replace doc=A block=3 version=2 -->`;
    expect(trimDocumentHistoryText(wrapped, { keepTags: true, maxTagBodyChars: 4000 })).toBe(
      `说明\n\n${tag(3, '新三段')}`
    );
  });

  it('trimDocumentHistoryMessages 只保留最近两个写入轮次的标签', () => {
    const messages = [1, 2, 3, 4].flatMap((round) => [
      { role: 'user', content: `第 ${round} 次要求` },
      {
        role: 'assistant',
        content: `第 ${round} 次说明\n${tag(round + 2, `正文${round}`)}\n已替换第 ${round + 2} 段（v${round + 1}）`
      }
    ]);
    const out = trimDocumentHistoryMessages(messages as any);
    expect(out[1].content).toBe('第 1 次说明');
    expect(out[3].content).toBe('第 2 次说明');
    expect(out[5].content).toBe(`第 3 次说明\n\n${tag(5, '正文3')}`);
    expect(out[7].content).toBe(`第 4 次说明\n\n${tag(6, '正文4')}`);
  });

  it('trimDocumentHistoryMessages 只处理助手消息，工具调用保持不变', () => {
    const messages = [
      { role: 'system', content: '已替换第 3 段（v3）' },
      { role: 'user', content: '已替换第 3 段（v3）' },
      {
        role: 'assistant',
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'doc_read', arguments: '{}' } }
        ],
        content: '说明\n\n已替换第 3 段（v3）'
      }
    ];
    const out = trimDocumentHistoryMessages(messages as any);
    expect(out[0]).toBe(messages[0]);
    expect(out[1]).toBe(messages[1]);
    expect(out[2].content).toBe('说明');
    expect(out[2].tool_calls).toHaveLength(1);
  });

  it('inlineDocumentText 把服务端文本放在最后一个标签之后', () => {
    const content = `说明\n\n${tag(3, '新三段')}\n${tag(5, '新五段')}\n\n总结`;
    expect(inlineDocumentText(content, ['已替换第 3、5 段（v3）'])).toBe(
      `说明\n\n${tag(3, '新三段')}\n${tag(5, '新五段')}\n\n已替换第 3、5 段（v3）\n\n总结`
    );
    expect(inlineDocumentText(content, [])).toBe(content);
    expect(inlineDocumentText('没有标签', ['已替换第 3 段（v3）'])).toBe('没有标签');
  });
});

describe('page 操作的属性解析', () => {
  it('解析 block 与 landscape，landscape 缺失或取值非法时报错', () => {
    expect(parseDocOpenTag(' op="page" block="8" landscape="true"')).toEqual({
      attrs: { op: 'page', block: 8, landscape: true }
    });
    expect(parseDocOpenTag(" op='page' block='#8' landscape=false")).toEqual({
      attrs: { op: 'page', block: 8, landscape: false }
    });
    expect(parseDocOpenTag(' op="page" block="8"')).toEqual({
      error: 'page 需要 landscape 为 true 或 false'
    });
    expect(parseDocOpenTag(' op="page" block="8" landscape="maybe"')).toEqual({
      error: 'page 需要 landscape 为 true 或 false'
    });
    expect(parseDocOpenTag(' op="page" landscape="true"')).toEqual({
      error: 'page 需要正整数 block'
    });
    // 其他操作不接受 landscape 以外的含义：普通 replace 的属性不受影响
    expect(parseDocOpenTag(' op="replace" block="8"')).toEqual({
      attrs: { op: 'replace', block: 8 }
    });
  });
});
