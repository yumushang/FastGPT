import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';

export type DocBlock = { blockId: number; type: string; markdown: string };
export type DocOp = {
  action: 'insert' | 'replace' | 'delete' | 'replace_text';
  blockId: number;
  markdown?: string;
  oldContent?: string;
  newContent?: string;
};

type DocState = { blocks: DocBlock[]; blockSeq: number };
type DocChange =
  | { action: 'insert'; afterId: number; block: DocBlock }
  | { action: 'replace'; block: DocBlock }
  | { action: 'delete'; blockId: number };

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

export function createDocBlocks(markdown: string): DocState {
  const blocks = splitMarkdown(markdown).map((part, index) => ({ blockId: index + 1, ...part }));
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
  return blocks.map(({ blockId, type, markdown }) => {
    const node = type === 'heading' ? parser.parse(markdown).children[0] : undefined;
    const text = type === 'html' ? htmlPreviewText(markdown) : markdown;
    return {
      blockId,
      type,
      level: node?.type === 'heading' ? node.depth : 0,
      preview: text.trim().replace(/\s+/g, ' ').slice(0, 80)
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
    const parts = splitMarkdown(markdown);
    if (!parts.length || (action === 'replace_text' && parts.length !== 1)) {
      throw new Error('Invalid Markdown block count');
    }

    let afterId = blockId;
    let cursor = index + 1;
    if (action !== 'insert') {
      const block = { blockId, ...parts[0] };
      blocks[index] = block;
      changes.push({ action: 'replace', block });
    }
    for (const part of parts.slice(action === 'insert' ? 0 : 1)) {
      if (!Number.isSafeInteger(++blockSeq)) throw new Error('Block ID overflow');
      const block = { blockId: blockSeq, ...part };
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
