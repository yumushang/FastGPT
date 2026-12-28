import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';

// landscape 为 true 表示该内容块排在横向页上；未设置即纵向
export type DocBlock = { blockId: number; type: string; markdown: string; landscape?: boolean };
export type DocOp = {
  action: 'insert' | 'replace' | 'delete' | 'replace_text' | 'landscape';
  blockId: number;
  markdown?: string;
  oldContent?: string;
  newContent?: string;
  // action=landscape 时必填；insert/replace 可选，表示新内容是否排在横向页
  landscape?: boolean;
};

type DocState = { blocks: DocBlock[]; blockSeq: number };
type DocChange =
  | { action: 'insert'; afterId: number; block: DocBlock }
  | { action: 'replace'; block: DocBlock }
  | { action: 'delete'; blockId: number }
  | { action: 'landscape'; blockId: number; landscape: boolean };

type DocPart = { type: string; markdown: string; landscape?: true };

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath).freeze();

function splitMarkdown(markdown: string) {
  markdown = markdown.replace(/^\uFEFF/, '');
  return parser.parse(markdown).children.map(({ type, position }) => {
    if (!position) throw new Error('Missing Markdown position');
    const start = position.start.offset;
    const end = position.end.offset;
    if (start === undefined || end === undefined) throw new Error('Missing Markdown offsets');
    // 保留首行缩进，尤其是缩进代码块；只规范化块之间的分隔符。
    return { type, markdown: markdown.slice(start - position.start.column + 1, end) };
  });
}

// 横向页标记：正文里各占一行的 <!-- landscape --> 与 <!-- /landscape -->。
// 两个标记之间的内容块标为横向页；标记本身不保存。
const LANDSCAPE_MARKER_RE = /^<!--\s*(\/)?\s*landscape\s*-->$/i;

/**
 * 切分正文并处理横向页标记：去掉标记，给标记范围内的内容块带上 landscape。
 * 只写开始标记时标到正文末尾；只出现结束标记时忽略。marked 表示正文里是否出现过标记。
 */
function splitDocParts(markdown: string): { parts: DocPart[]; marked: boolean } {
  const parts: DocPart[] = [];
  let landscape = false;
  let marked = false;
  for (const part of splitMarkdown(markdown)) {
    const marker = part.type === 'html' ? LANDSCAPE_MARKER_RE.exec(part.markdown.trim()) : null;
    if (marker) {
      landscape = !marker[1];
      marked = true;
      continue;
    }
    parts.push(landscape ? { ...part, landscape: true } : part);
  }
  return { parts, marked };
}

export function createDocBlocks(markdown: string): DocState {
  const { parts } = splitDocParts(markdown);
  const blocks = parts.map((part, index) => ({ blockId: index + 1, ...part }));
  return { blocks, blockSeq: blocks.length };
}

export function joinDocBlocks(blocks: DocBlock[]) {
  return blocks.map((block) => block.markdown).join('\n\n');
}

// HTML 块（如合并单元格表格）的大纲预览去标签取纯文本，避免向模型展示源码。
function htmlPreviewText(markdown: string) {
  return markdown
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(tr|p|div|h[1-6]|li)>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'");
}

export function getDocOutline(blocks: DocBlock[]) {
  return blocks.map(({ blockId, type, markdown, landscape }) => {
    const node = type === 'heading' ? parser.parse(markdown).children[0] : undefined;
    const text = type === 'html' ? htmlPreviewText(markdown) : markdown;
    return {
      blockId,
      type,
      level: node?.type === 'heading' ? node.depth : 0,
      preview: text.trim().replace(/\s+/g, ' ').slice(0, 80),
      ...(landscape ? { landscape: true } : {})
    };
  });
}

function uniqueIndex(text: string, target: string) {
  const index = text.indexOf(target);
  if (index !== -1 && text.indexOf(target, index + 1) !== -1) {
    throw new Error('Ambiguous text match');
  }
  return index;
}

// 仅容许长片段内部一处错字、漏字或多字，首尾各两字符必须一致。
function fuzzyRange(text: string, target: string) {
  const n = target.length;
  if (n < 10 || n > 512) return;
  let match: [number, number] | undefined;
  const prefix = target.slice(0, 2);
  for (let i = text.indexOf(prefix); i !== -1; i = text.indexOf(prefix, i + 1)) {
    let left = 2;
    while (left < n && text[i + left] === target[left]) left++;
    for (const size of [n - 1, n, n + 1]) {
      const end = i + size;
      if (end > text.length) continue;
      let right = 0;
      while (right < size && right < n && text[end - right - 1] === target[n - right - 1]) {
        right++;
      }
      if (right < 2 || left + right < Math.max(size, n) - 1) continue;
      if (match) throw new Error('Ambiguous text match');
      match = [i, end];
    }
  }
  return match;
}

export function replaceInBlockText(markdown: string, oldContent: string, newContent: string) {
  if (!oldContent.trim() || typeof newContent !== 'string') throw new Error('Invalid text edit');
  const exact = uniqueIndex(markdown, oldContent);
  if (exact !== -1) {
    return markdown.slice(0, exact) + newContent + markdown.slice(exact + oldContent.length);
  }

  // 将归一化位置映射回原文，避免改写匹配范围外的缩进、换行等。
  const offsets: number[] = [];
  const text = markdown.replace(/\s+|\S/g, (value, index) => {
    offsets.push(index);
    return value.length > 1 || /\s/.test(value) ? ' ' : value;
  });
  offsets.push(markdown.length);
  const target = oldContent.replace(/\s+/g, ' ');
  const index = uniqueIndex(text, target);
  const range = index === -1 ? fuzzyRange(text, target) : [index, index + target.length];
  if (!range) throw new Error('Text not found in block');
  return markdown.slice(0, offsets[range[0]]) + newContent + markdown.slice(offsets[range[1]]);
}

export function applyDocBlockOps(state: DocState, ops: DocOp[]) {
  const blocks = state.blocks.slice();
  let blockSeq = state.blockSeq;
  const changes: DocChange[] = [];
  const ids = new Set(blocks.map(({ blockId }) => blockId));
  if (
    !Number.isSafeInteger(blockSeq) ||
    blockSeq < 0 ||
    ids.size !== blocks.length ||
    blocks.some(
      ({ blockId }) => !Number.isSafeInteger(blockId) || blockId < 1 || blockId > blockSeq
    )
  )
    throw new Error('Invalid document block IDs');

  for (const op of ops) {
    const { action, blockId } = op;
    const index = blocks.findIndex((block) => block.blockId === blockId);
    if (index === -1 && !(action === 'insert' && blockId === 0)) {
      throw new Error(`Unknown block ID: ${blockId}`);
    }
    if (action === 'delete') {
      blocks.splice(index, 1);
      changes.push({ action, blockId });
      continue;
    }
    // 只切换横向页标记，不改正文；内容块编号不变
    if (action === 'landscape') {
      if (typeof op.landscape !== 'boolean') throw new Error('Missing landscape flag');
      const next: DocBlock = { ...blocks[index] };
      if (op.landscape) next.landscape = true;
      else delete next.landscape;
      blocks[index] = next;
      changes.push({ action, blockId, landscape: op.landscape });
      continue;
    }

    let markdown = op.markdown;
    if (action === 'replace_text') {
      if (typeof op.oldContent !== 'string' || typeof op.newContent !== 'string') {
        throw new Error('Missing text edit fields');
      }
      markdown = replaceInBlockText(blocks[index].markdown, op.oldContent, op.newContent);
    } else if (action !== 'insert' && action !== 'replace') {
      throw new Error('Invalid document operation');
    }
    if (typeof markdown !== 'string') throw new Error('Missing Markdown');
    const { parts, marked } = splitDocParts(markdown);
    if (!parts.length || (action === 'replace_text' && parts.length !== 1)) {
      throw new Error('Invalid Markdown block count');
    }

    // 横向页：正文里有标记时以标记为准。没有标记时，替换的内容继承原内容块的标记，
    // 插入的内容默认纵向；操作里显式指定 landscape=true 的新内容全部为横向页。
    const unmarkedLandscape =
      !marked &&
      (op.landscape === true || (action !== 'insert' && blocks[index].landscape === true));
    const toBlock = (id: number, part: DocPart, landscape = part.landscape === true): DocBlock => {
      const { landscape: _marker, ...content } = part;
      return landscape ? { blockId: id, ...content, landscape: true } : { blockId: id, ...content };
    };

    let afterId = blockId;
    let cursor = index + 1;
    if (action !== 'insert') {
      const block = toBlock(blockId, parts[0], parts[0].landscape === true || unmarkedLandscape);
      blocks[index] = block;
      changes.push({ action: 'replace', block });
    }
    for (const part of parts.slice(action === 'insert' ? 0 : 1)) {
      if (!Number.isSafeInteger(++blockSeq)) throw new Error('Block ID overflow');
      const block = toBlock(
        blockSeq,
        part,
        part.landscape === true || (unmarkedLandscape && part === parts[0])
      );
      blocks.splice(cursor++, 0, block);
      changes.push({ action: 'insert', afterId, block });
      afterId = block.blockId;
    }
  }

  // 相邻列表可能合并，未闭合围栏可能吞掉后文。整批重解析一次，失败不发布任何变化。
  const parsed = splitMarkdown(joinDocBlocks(blocks));
  if (
    parsed.length !== blocks.length ||
    parsed.some((part, i) => part.type !== blocks[i].type || part.markdown !== blocks[i].markdown)
  )
    throw new Error('Document block boundaries changed');
  return { blocks, blockSeq, changes };
}
