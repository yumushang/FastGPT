import { describe, expect, it } from 'vitest';
import {
  describeDocCard,
  describeDocTag,
  parseWenshuFields,
  pendingWenshuPrefixLength,
  splitDocSegments,
  splitFlowSegments,
  splitWenshuSegments,
  stripDocTags,
  stripFieldTags,
  stripFlowTags,
  stripWenshuTags
} from '@/components/core/chat/utils/flowTags';

const createWenshuTag = (body: string) =>
  `<wenshu op="create" template="a1b2" name="信访处理意见书">\n${body}\n</wenshu>`;

describe('doc tag', () => {
  it('正文里没有写入标签时返回 null，原文不动', () => {
    expect(splitDocSegments('普通回复')).toBeNull();
    expect(splitDocSegments('')).toBeNull();
    // 提示文字里的 "<doc>" 没有操作类型，不算标签
    expect(
      splitDocSegments('[文档写入未执行：回复中没有有效的 <doc> 标签，报告未修改]')
    ).toBeNull();
    expect(stripDocTags('普通回复\n第二行')).toBe('普通回复\n第二行');
  });

  it('把正文拆成普通文字和标签，标签前后与中间的文字都保留', () => {
    const segments = splitDocSegments(
      '按批注修改。\n\n<doc op="replace" block="8">新表头</doc>\n\n<doc op="delete" block="17"></doc>\n\n完成。'
    )!;
    expect(segments.map((segment) => segment.type)).toEqual(['text', 'doc', 'text', 'doc', 'text']);
    expect(segments[0]).toEqual({ type: 'text', content: '按批注修改。\n\n' });
    const doc = segments[1];
    if (doc.type !== 'doc') throw new Error('expected doc segment');
    expect(doc.attrs).toEqual({
      op: 'replace',
      title: undefined,
      block: '8',
      after: undefined,
      version: undefined,
      landscape: undefined
    });
    expect(doc.body).toBe('新表头');
    expect(doc.isComplete).toBe(true);
    expect(doc.raw).toBe('<doc op="replace" block="8">新表头</doc>');
    const deleteDoc = segments[3];
    if (deleteDoc.type !== 'doc') throw new Error('expected doc segment');
    expect(deleteDoc.attrs.op).toBe('delete');
    expect(deleteDoc.body).toBe('');
  });

  it('兼容自闭合标签、无引号属性、单引号属性和大小写', () => {
    const segments = splitDocSegments(
      '<DOC op=delete block=3 />\n<doc op=\'insert\' after="end">新增</doc>'
    )!;
    expect(segments.length).toBe(3);
    const first = segments[0];
    if (first.type !== 'doc') throw new Error('expected doc segment');
    expect(first.attrs.op).toBe('delete');
    expect(first.attrs.block).toBe('3');
    expect(first.isComplete).toBe(true);
    const last = segments[2];
    if (last.type !== 'doc') throw new Error('expected doc segment');
    expect(last.attrs.op).toBe('insert');
    expect(last.attrs.after).toBe('end');
    expect(last.body).toBe('新增');
  });

  it('标题里的引号、尖括号和实体都能解析', () => {
    const segments = splitDocSegments(
      '<doc op="create" title="2026 年 &quot;信访&quot; 分析 > 报告">正文</doc>'
    )!;
    const doc = segments[0];
    if (doc.type !== 'doc') throw new Error('expected doc segment');
    expect(doc.attrs.title).toBe('2026 年 "信访" 分析 > 报告');
  });

  it('流式输出中未闭合的标签按未完成处理', () => {
    const segments = splitDocSegments('说明\n<doc op="replace" block="8"><table>\n<tr>')!;
    expect(segments.map((segment) => segment.type)).toEqual(['text', 'doc']);
    const doc = segments[1];
    if (doc.type !== 'doc') throw new Error('expected doc segment');
    expect(doc.isComplete).toBe(false);
    expect(doc.body).toBe('<table>\n<tr>');
  });

  it('stripDocTags 去掉标签并把多余空行合并', () => {
    expect(
      stripDocTags(
        '按批注修改。\n\n<doc op="replace" block="8">新表头</doc>\n\n已替换第 8 段（v9）'
      )
    ).toBe('按批注修改。\n\n已替换第 8 段（v9）');
    expect(stripDocTags('说明\n<doc op="replace" block="8">未写完的正文')).toBe('说明');
  });

  it('describeDocTag / describeDocCard 按操作类型给出摘要', () => {
    expect(describeDocTag({ op: 'create', title: '信访分析' })).toBe('新建报告「信访分析」');
    expect(describeDocTag({ op: 'create' })).toBe('新建报告');
    expect(describeDocTag({ op: 'replace', block: '8' })).toBe('替换第 8 段');
    expect(describeDocTag({ op: 'insert', after: '24' })).toBe('在第 24 段后插入新段落');
    expect(describeDocTag({ op: 'insert', after: 'end' })).toBe('追加到文末');
    expect(describeDocTag({ op: 'insert', after: '0' })).toBe('在报告开头插入新段落');
    expect(describeDocTag({ op: 'delete', block: '30' })).toBe('删除第 30 段');
    expect(describeDocTag({ op: 'page', block: '8', landscape: 'true' })).toBe(
      '将第 8 段设为横向页'
    );
    expect(describeDocTag({ op: 'page', block: '8', landscape: 'false' })).toBe(
      '将第 8 段设为纵向页'
    );
    expect(describeDocCard({ op: 'replace', block: '8', landscape: 'true' })).toBe(
      '替换第 8 段（横向页）'
    );
    expect(describeDocCard({ op: 'page', block: '8', landscape: 'true' })).toBe(
      '将第 8 段设为横向页'
    );
  });
});

describe('wenshu tag', () => {
  it('正文里没有文书标签时返回 null，去标签后原文不动', () => {
    expect(splitWenshuSegments('普通回复')).toBeNull();
    expect(splitWenshuSegments('')).toBeNull();
    // <wenshux 不是文书标签
    expect(splitWenshuSegments('说明 <wenshux> 标签')).toBeNull();
    expect(stripWenshuTags('普通回复\n第二行')).toBe('普通回复\n第二行');
  });

  it('把正文拆成普通文字和标签，标签前后与中间的文字都保留', () => {
    const segments = splitWenshuSegments(
      '说明：\n' +
        createWenshuTag(
          '<field name="信访人姓名">林琪</field>：你于<field name="信访日期">2025年6月29日</field>来访。'
        ) +
        '\n收尾。'
    )!;
    expect(segments.map((segment) => segment.type)).toEqual(['text', 'wenshu', 'text']);
    expect(segments[0]).toEqual({ type: 'text', content: '说明：\n' });
    const wenshu = segments[1];
    if (wenshu.type !== 'wenshu') throw new Error('expected wenshu segment');
    expect(wenshu.wenshu.op).toBe('create');
    expect(wenshu.wenshu.template).toBe('a1b2');
    expect(wenshu.wenshu.name).toBe('信访处理意见书');
    expect(wenshu.wenshu.isComplete).toBe(true);
    expect(wenshu.wenshu.raw.startsWith('<wenshu op="create"')).toBe(true);
    expect(segments[2]).toEqual({ type: 'text', content: '\n收尾。' });
  });

  it('尾部未闭合的标签按未完成处理，其后的文字不再拆分', () => {
    const segments = splitWenshuSegments(
      '说明\n<wenshu op="create" template="a1b2" name="n">\n<field name="a">1</field>\n<field name="b">未完'
    )!;
    expect(segments.length).toBe(2);
    const wenshu = segments[1];
    if (wenshu.type !== 'wenshu') throw new Error('expected wenshu segment');
    expect(wenshu.wenshu.isComplete).toBe(false);
  });

  it('兼容单引号、无引号属性和自闭合标签', () => {
    const segments = splitWenshuSegments(
      "<wenshu op='update' template='a1b2' name='n'></wenshu><wenshu op=update template=a1b2 name=n />"
    )!;
    expect(segments.length).toBe(2);
    const [first, second] = segments;
    if (first.type !== 'wenshu' || second.type !== 'wenshu') throw new Error('expected wenshu');
    expect(first.wenshu.op).toBe('update');
    expect(first.wenshu.template).toBe('a1b2');
    expect(first.wenshu.body).toBe('');
    expect(second.wenshu.isComplete).toBe(true);
    expect(second.wenshu.name).toBe('n');
  });

  it('属性值里的 > 不截断标签头', () => {
    const segments = splitWenshuSegments(
      '<wenshu  op = "create"  template = "a1b2"  name = "a>b">\n<field name="a">1</field>\n</wenshu>'
    )!;
    const wenshu = segments[0];
    if (wenshu.type !== 'wenshu') throw new Error('expected wenshu');
    expect(wenshu.wenshu.name).toBe('a>b');
    expect(wenshu.wenshu.op).toBe('create');
  });

  it('标签包在代码块里时围栏行并入标签段，不出现在普通文字里', () => {
    const fenced =
      '前\n```xml\n' +
      '<wenshu op="update" template="a1b2" name="n"><field name="a">1</field></wenshu>\n' +
      '```\n后';
    const segments = splitWenshuSegments(fenced)!;
    expect(segments.map((segment) => segment.type)).toEqual(['text', 'wenshu', 'text']);
    expect(segments[0]).toEqual({ type: 'text', content: '前\n' });
    expect(segments[2]).toEqual({ type: 'text', content: '\n后' });
    const inline = splitWenshuSegments(
      '说明 ```<wenshu op="update" template="a1b2" name="n"></wenshu>``` 尾'
    )!;
    expect(inline.map((segment) => segment.type)).toEqual(['text', 'wenshu', 'text']);
    expect(inline[0]).toEqual({ type: 'text', content: '说明 ' });
    expect(inline[2]).toEqual({ type: 'text', content: ' 尾' });
  });

  it('实体转义的标签还原后照常拆分', () => {
    const escaped =
      '说明\n&lt;wenshu op=&quot;update&quot; template=&quot;a1b2&quot; name=&quot;n&quot;&gt;\n' +
      '&lt;field name=&quot;a&quot;&gt;1&lt;/field&gt;\n&lt;/wenshu&gt;\n收尾';
    const segments = splitWenshuSegments(escaped)!;
    expect(segments.map((segment) => segment.type)).toEqual(['text', 'wenshu', 'text']);
    const wenshu = segments[1];
    if (wenshu.type !== 'wenshu') throw new Error('expected wenshu');
    expect(wenshu.wenshu.op).toBe('update');
    expect(parseWenshuFields(wenshu.wenshu.body)).toEqual([{ name: 'a', value: '1' }]);
  });

  it('提取字段：按出现顺序，多段值保留换行，去首尾空白', () => {
    const body =
      '\n<field name="信访人姓名"> 林琪 </field>：你于<field name="信访日期">2025年6月29日</field>来访。\n' +
      '<field name="调查情况">第一段。\n\n第二段。</field>\n' +
      '<field name="信访日期">2025年6月29日</field>';
    expect(parseWenshuFields(body)).toEqual([
      { name: '信访人姓名', value: '林琪' },
      { name: '信访日期', value: '2025年6月29日' },
      { name: '调查情况', value: '第一段。\n\n第二段。' },
      { name: '信访日期', value: '2025年6月29日' }
    ]);
  });

  it('提取字段：尾部未闭合的字段忽略，自闭合与无 name 的字段不计', () => {
    expect(parseWenshuFields('<field name="a">1</field><field name="b">未闭合')).toEqual([
      { name: 'a', value: '1' }
    ]);
    expect(parseWenshuFields('<field name="a" /><field>无名字</field>')).toEqual([
      { name: 'a', value: '' }
    ]);
    expect(parseWenshuFields('')).toEqual([]);
  });

  it('尾部前缀暂扣：只暂扣 <wenshu 的真前缀', () => {
    expect(pendingWenshuPrefixLength('你好<wens')).toBe(5);
    expect(pendingWenshuPrefixLength('你好<')).toBe(1);
    expect(pendingWenshuPrefixLength('你好<wenshux')).toBe(0);
    expect(pendingWenshuPrefixLength('你好')).toBe(0);
    expect(pendingWenshuPrefixLength('')).toBe(0);
  });

  it('stripFieldTags：已闭合的替换为值，自闭合的去掉，属性值含 > 不截断', () => {
    expect(stripFieldTags('你于<field name="日期">2025年6月29日</field>来访')).toBe(
      '你于2025年6月29日来访'
    );
    expect(stripFieldTags('<field name="a" />后')).toBe('后');
    expect(stripFieldTags('<field name="a>b">值</field>后')).toBe('值后');
    expect(stripFieldTags('前<field name="a">1</field>中<field name="b">2</field>后')).toBe(
      '前1中2后'
    );
    expect(stripFieldTags('前<field name="a">未闭合')).toBe('前<field name="a">未闭合');
    expect(stripFieldTags('前<field name="a">1</field>后', { keepValue: false })).toBe('前后');
  });
});

describe('flow segments', () => {
  it('splitFlowSegments 同时拆 <wenshu> 与 <doc>，文字段合并保留', () => {
    const segments = splitFlowSegments(
      '说明\n' +
        createWenshuTag('<field name="a">1</field>') +
        '\n<doc op="replace" block="8">新表头</doc>\n收尾'
    )!;
    expect(segments.map((segment) => segment.type)).toEqual([
      'text',
      'wenshu',
      'text',
      'doc',
      'text'
    ]);
    expect(splitFlowSegments('普通回复')).toBeNull();
    expect(splitFlowSegments('')).toBeNull();
  });

  it('stripFlowTags 同时去掉 <doc> 与 <wenshu> 标签', () => {
    expect(
      stripFlowTags(
        '说明\n<wenshu op="create" template="a" name="n"><field name="a">1</field></wenshu>\n' +
          '<doc op="replace" block="8">新表头</doc>\n收尾'
      )
    ).toBe('说明\n\n收尾');
    expect(stripFlowTags('普通回复')).toBe('普通回复');
    expect(stripFlowTags('')).toBe('');
  });
});
