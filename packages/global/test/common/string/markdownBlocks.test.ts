import { describe, expect, it } from 'vitest';
import {
  applyDocBlockOps,
  createDocBlocks,
  getDocOutline,
  joinDocBlocks,
  replaceInBlockText,
  type DocOp
} from '@fastgpt/global/common/string/markdownBlocks';

describe('Markdown 文档块', () => {
  it('按根节点原文切分，保留嵌套结构、引用定义和缩进', () => {
    const parts = [
      '# 报告',
      '[参考][ref] 和 $x$',
      '- [x] 第一项\n  - 子项\n- 第二项',
      '| A | B |\n| --- | --- |\n| 1 | 2 |',
      '> 引用\n>\n> 第二段',
      '```ts\n# not heading\n\nconst a = 1;\n```',
      '$$\na+b\n\nc\n$$',
      '    indented code',
      '[ref]: https://example.org'
    ];
    const markdown = parts.join('\n\n');
    const { blocks, blockSeq } = createDocBlocks(markdown);
    expect(blockSeq).toBe(parts.length);
    expect(blocks.map((b) => b.type)).toEqual([
      'heading',
      'paragraph',
      'list',
      'table',
      'blockquote',
      'code',
      'math',
      'code',
      'definition'
    ]);
    expect(blocks.map((b) => b.markdown)).toEqual(parts);
    expect(joinDocBlocks(blocks)).toBe(markdown);
    const edited = applyDocBlockOps({ blocks, blockSeq }, [
      { action: 'replace_text', blockId: 2, oldContent: '参考', newContent: '出处' }
    ]);
    expect(joinDocBlocks(edited.blocks)).toBe(markdown.replace('参考', '出处'));
  });

  it('兼容空文档和连续标题，预览有长度上限', () => {
    expect(createDocBlocks(' \n')).toEqual({ blocks: [], blockSeq: 0 });
    expect(getDocOutline([])).toEqual([]);
    const { blocks } = createDocBlocks('\uFEFF### 首节\r\n次节\r\n---\r\n\r\n' + '文'.repeat(100));
    expect(getDocOutline(blocks)).toEqual([
      { blockId: 1, type: 'heading', level: 3, preview: '### 首节' },
      { blockId: 2, type: 'heading', level: 2, preview: '次节 ---' },
      { blockId: 3, type: 'paragraph', level: 0, preview: '文'.repeat(80) }
    ]);
  });

  it('按顺序提供可回放的锚点，替换保留首 ID，重复段落只改目标块', () => {
    const state = createDocBlocks('原文\n\n原文\n\n结尾');
    const result = applyDocBlockOps(state, [
      { action: 'insert', blockId: 0, markdown: '# 标题\n\n前言' },
      { action: 'replace', blockId: 2, markdown: '第二段\n\n补充' },
      { action: 'delete', blockId: 3 },
      { action: 'insert', blockId: 6, markdown: '尾声' },
      { action: 'replace_text', blockId: 7, oldContent: '尾声', newContent: '结论' }
    ]);
    expect(result.blockSeq).toBe(7);
    expect(result.blocks.map((b) => b.blockId)).toEqual([4, 5, 1, 2, 6, 7]);
    expect(result.blocks[2]).toBe(state.blocks[0]);
    expect(joinDocBlocks(result.blocks)).toBe('# 标题\n\n前言\n\n原文\n\n第二段\n\n补充\n\n结论');
    expect(result.changes).toEqual([
      { action: 'insert', afterId: 0, block: result.blocks[0] },
      { action: 'insert', afterId: 4, block: result.blocks[1] },
      { action: 'replace', block: result.blocks[3] },
      { action: 'insert', afterId: 2, block: result.blocks[4] },
      { action: 'delete', blockId: 3 },
      { action: 'insert', afterId: 6, block: { blockId: 7, type: 'paragraph', markdown: '尾声' } },
      { action: 'replace', block: result.blocks[5] }
    ]);
  });

  it('清空后继续递增', () => {
    const empty = applyDocBlockOps(createDocBlocks('段落'), [{ action: 'delete', blockId: 1 }]);
    expect(
      applyDocBlockOps(empty, [{ action: 'insert', blockId: 0, markdown: '新段落' }]).blockSeq
    ).toBe(2);
  });

  const invalid: DocOp[] = [
    { action: 'delete', blockId: 0 },
    { action: 'insert', blockId: 99, markdown: '未知' },
    { action: 'replace', blockId: 1, markdown: '  ' },
    { action: 'insert', blockId: 1, markdown: '```\n未闭合' },
    { action: 'insert', blockId: 2, markdown: '- 相邻列表' },
    { action: 'replace_text', blockId: 1, oldContent: '原文', newContent: '跨\n\n块' },
    { action: 'replace_text', blockId: 1, oldContent: '原文' }
  ];
  it.each(invalid)('非法操作整批回滚：%j', (op) => {
    const state = createDocBlocks('原文\n\n- 列表');
    expect(() =>
      applyDocBlockOps(state, [{ action: 'insert', blockId: 0, markdown: '新增' }, op])
    ).toThrow();
    expect(state).toEqual(createDocBlocks('原文\n\n- 列表'));
  });
  it('表格替换为图片，以及先插图后删表两条路径均保持图片段落且无表格残留', () => {
    const markdown = '| A | B |\n| --- | --- |\n| 1 | 2 |\n\n尾段';
    const image = '![图](https://example.com/a.png)';
    const state = createDocBlocks(markdown);
    expect(state.blocks.map((b) => b.type)).toEqual(['table', 'paragraph']);

    const replaced = applyDocBlockOps(state, [{ action: 'replace', blockId: 1, markdown: image }]);
    expect(replaced.blocks.map((b) => b.type)).toEqual(['paragraph', 'paragraph']);
    expect(replaced.blocks[0].markdown).toBe(image);
    expect(joinDocBlocks(replaced.blocks)).toContain(image);
    expect(replaced.blocks.some((b) => b.type === 'table')).toBe(false);
    // 前端以 paragraph 块内的 Markdown 图片语法渲染
    expect(getDocOutline(replaced.blocks)[0]).toMatchObject({
      blockId: 1,
      type: 'paragraph',
      preview: image
    });

    const insertedThenDeleted = applyDocBlockOps(state, [
      { action: 'insert', blockId: 1, markdown: image },
      { action: 'delete', blockId: 1 }
    ]);
    expect(insertedThenDeleted.blocks.map((b) => b.blockId)).toEqual([3, 2]);
    expect(insertedThenDeleted.blocks[0]).toMatchObject({
      type: 'paragraph',
      markdown: image
    });
    expect(insertedThenDeleted.blocks.some((b) => b.type === 'table')).toBe(false);
    expect(joinDocBlocks(insertedThenDeleted.blocks)).toBe(`${image}\n\n尾段`);
  });
});

describe('块内文本替换', () => {
  it('优先精确匹配并按字面量插入', () => {
    expect(replaceInBlockText('a b / a  b', 'a b', '$&')).toBe('$& / a  b');
    expect(replaceInBlockText('前\t  a\r\n  b  后', 'a b', '')).toBe('前\t    后');
  });
  it.each(['年度工作总及下一步安排', '年度工作总总结及下一步安排', '年度工作总洁及下一步安排'])(
    '唯一近似匹配：%s',
    (text) => {
      expect(replaceInBlockText(`前${text}后`, '年度工作总结及下一步安排', '计划')).toBe(
        '前计划后'
      );
    }
  );
  it.each([
    ['aaa', 'aa'],
    ['a  b a\nb', 'a b'],
    ['内容', ' '],
    ['内容', '内客'],
    ['年度工作总洁及下一步安排，年度工作总接及下一步安排', '年度工作总结及下一步安排']
  ])('拒绝歧义、空白或低置信匹配：%s', (text, target) => {
    expect(() => replaceInBlockText(text, target, '新')).toThrow();
  });
});

describe('HTML 合并表格块', () => {
  const compactTable =
    '<table><thead><tr><th colspan="2">项目</th><th>金额</th></tr></thead><tbody><tr><td rowspan="2">收入</td><td>工资</td><td>100</td></tr><tr><td>奖金</td><td>20</td></tr></tbody></table>';

  it('无空行 HTML 表格是单个 html 块，与相邻段落共存且原样往返', () => {
    const markdown = `前文\n\n${compactTable}\n\n后文`;
    const state = createDocBlocks(markdown);
    expect(state.blocks.map((b) => b.type)).toEqual(['paragraph', 'html', 'paragraph']);
    expect(state.blocks[1].markdown).toBe(compactTable);
    expect(joinDocBlocks(state.blocks)).toBe(markdown);
    const edited = applyDocBlockOps(state, [
      { action: 'replace_text', blockId: 2, oldContent: '工资', newContent: '基本工资' }
    ]);
    expect(edited.blocks[1].markdown).toBe(compactTable.replace('工资', '基本工资'));
    expect(edited.blocks[1].type).toBe('html');
  });

  it('表格内含空行被拆成多块：replace_text 单块约束拦截，replace 会静默拆块（提示词须禁止空行）', () => {
    const loose = compactTable.replace('</thead>', '</thead>\n\n');
    // 含空行表格入库即被切成两个 html 块
    const looseState = createDocBlocks(`前文\n\n${loose}\n\n后文`);
    expect(looseState.blocks.filter((b) => b.type === 'html').length).toBe(2);
    // replace_text 跨块被单块约束拦截并整批回滚
    const state = createDocBlocks(`前文\n\n${compactTable}\n\n后文`);
    expect(() =>
      applyDocBlockOps(state, [
        { action: 'replace_text', blockId: 2, oldContent: '工资', newContent: 'x\n\ny' }
      ])
    ).toThrow();
    expect(state).toEqual(createDocBlocks(`前文\n\n${compactTable}\n\n后文`));
    // replace 含空行表格不报错但拆成两块——模型输出必须无空行，否则块结构被破坏
    const split = applyDocBlockOps(state, [{ action: 'replace', blockId: 2, markdown: loose }]);
    expect(split.blocks.filter((b) => b.type === 'html').length).toBe(2);
  });

  it('replace 整块替换为另一紧凑 HTML 表格保持单块', () => {
    const state = createDocBlocks(`前文\n\n${compactTable}\n\n后文`);
    const next = '<table><tr><td>新</td></tr></table>';
    const edited = applyDocBlockOps(state, [{ action: 'replace', blockId: 2, markdown: next }]);
    expect(edited.blocks.map((b) => b.type)).toEqual(['paragraph', 'html', 'paragraph']);
    expect(edited.blocks[1].markdown).toBe(next);
  });

  it('大纲预览对 html 表格去标签取纯文本', () => {
    const state = createDocBlocks(compactTable);
    expect(getDocOutline(state.blocks)).toEqual([
      { blockId: 1, type: 'html', level: 0, preview: '项目金额 收入工资100 奖金20' }
    ]);
  });
});

describe('横向页标记', () => {
  const table = '| A | B |\n| --- | --- |\n| 1 | 2 |';

  it('新建时去掉标记，两个标记之间的内容块标为横向页', () => {
    const { blocks } = createDocBlocks(
      ['第一段', '<!-- landscape -->', table, '<!-- /landscape -->', '最后一段'].join('\n\n')
    );
    expect(blocks.map((b) => [b.type, b.landscape === true])).toEqual([
      ['paragraph', false],
      ['table', true],
      ['paragraph', false]
    ]);
    expect(joinDocBlocks(blocks)).not.toContain('landscape');
  });

  it('只写开始标记时标到正文末尾；只出现结束标记时忽略；标记前后没有空行也各自独立', () => {
    const openOnly = createDocBlocks(`第一段\n<!-- landscape -->\n${table}\n\n最后一段`);
    expect(openOnly.blocks.map((b) => b.landscape === true)).toEqual([false, true, true]);
    const closeOnly = createDocBlocks(`第一段\n<!-- /landscape -->\n${table}`);
    expect(closeOnly.blocks.map((b) => b.landscape === true)).toEqual([false, false]);
    expect(closeOnly.blocks.map((b) => b.type)).toEqual(['paragraph', 'table']);
    // 代码块里同样写法的文字是正文，不当成标记
    const fenced = createDocBlocks('```\n<!-- landscape -->\n```');
    expect(fenced.blocks[0].type).toBe('code');
    expect(fenced.blocks[0].landscape).toBeUndefined();
  });

  it('landscape 操作只切换标记，正文和块编号不变，并产生一条变更记录', () => {
    const state = createDocBlocks(['第一段', table].join('\n\n'));
    const edited = applyDocBlockOps(state, [{ action: 'landscape', blockId: 2, landscape: true }]);
    expect(edited.blocks[1]).toEqual({
      blockId: 2,
      type: 'table',
      markdown: table,
      landscape: true
    });
    expect(edited.changes).toEqual([{ action: 'landscape', blockId: 2, landscape: true }]);
    const back = applyDocBlockOps(edited, [{ action: 'landscape', blockId: 2, landscape: false }]);
    expect(back.blocks[1].landscape).toBeUndefined();
    expect(back.blocks.map((b) => b.markdown)).toEqual(state.blocks.map((b) => b.markdown));
    expect(() =>
      applyDocBlockOps(state, [{ action: 'landscape', blockId: 9, landscape: true }])
    ).toThrow('Unknown block ID');
  });

  it('替换时没有标记则继承原标记，有标记则以标记为准；插入默认纵向', () => {
    const state = createDocBlocks(
      ['第一段', '<!-- landscape -->', table, '<!-- /landscape -->', '最后一段'].join('\n\n')
    );
    // 横向页上的表格被整表替换，模型没有写标记：仍然是横向页
    const inherit = applyDocBlockOps(state, [
      { action: 'replace', blockId: 2, markdown: '| C | D |\n| --- | --- |\n| 3 | 4 |' }
    ]);
    expect(inherit.blocks[1].landscape).toBe(true);
    // 模型写了标记把表格改回纵向页内容：以标记为准
    const marked = applyDocBlockOps(state, [
      { action: 'replace', blockId: 2, markdown: `<!-- /landscape -->\n${table}` }
    ]);
    expect(marked.blocks[1].landscape).toBeUndefined();
    // 纵向页上的段落被替换：仍为纵向
    const plain = applyDocBlockOps(state, [{ action: 'replace', blockId: 1, markdown: '新段落' }]);
    expect(plain.blocks[0].landscape).toBeUndefined();
    // 替换输出多个内容块时，第一块继承原标记，其余按标记（默认纵向）
    const multi = applyDocBlockOps(state, [
      { action: 'replace', blockId: 2, markdown: `${table}\n\n表格说明` }
    ]);
    expect(multi.blocks.map((b) => b.landscape === true)).toEqual([false, true, false, false]);
    // 插入：默认纵向；正文带标记或操作指定 landscape=true 时为横向页。
    // 三次都插在第 3 段之后，后插入的排在前面
    const insert = applyDocBlockOps(state, [
      { action: 'insert', blockId: 3, markdown: table },
      { action: 'insert', blockId: 3, markdown: `<!-- landscape -->\n${table}` },
      { action: 'insert', blockId: 3, markdown: table, landscape: true }
    ]);
    expect(insert.blocks.slice(3).map((b) => b.landscape === true)).toEqual([true, true, false]);
  });

  it('块内文字替换保留横向页标记；大纲对横向页内容块返回 landscape', () => {
    const state = createDocBlocks(['<!-- landscape -->', '横向页上的段落', table].join('\n\n'));
    const edited = applyDocBlockOps(state, [
      { action: 'replace_text', blockId: 1, oldContent: '横向页', newContent: '横版' }
    ]);
    expect(edited.blocks[0]).toMatchObject({ markdown: '横版上的段落', landscape: true });
    const outline = getDocOutline(edited.blocks);
    expect(outline.map((item) => item.landscape)).toEqual([true, true]);
    expect(getDocOutline(createDocBlocks('普通段落').blocks)[0]).not.toHaveProperty('landscape');
  });
});
