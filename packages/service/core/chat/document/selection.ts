import type { DocumentAnnotation, DocumentSelection } from '@fastgpt/global/core/chat/document';
import type { DocOp } from '@fastgpt/global/common/string/markdownBlocks';
import type { DocumentSnapshot } from './type';

type Target = { docId?: string; version?: number; selection?: DocumentSelection };

function validOffset(text: string, offset: number) {
  return Number.isSafeInteger(offset) && offset >= 0 && offset <= text.length &&
    !/[\uD800-\uDBFF]/.test(text.charAt(offset - 1)) && !/[\uDC00-\uDFFF]/.test(text.charAt(offset));
}

export function resolveSelection(doc: DocumentSnapshot, target: Target) {
  const { selection } = target;
  if (!selection || doc.docId !== target.docId || doc.version !== target.version) {
    throw new Error('选区文档或版本不匹配');
  }
  const { startBlockId, endBlockId, startOffset, endOffset, text } = selection;
  const start = doc.blocks.findIndex((block) => block.blockId === startBlockId);
  const end = doc.blocks.findIndex((block) => block.blockId === endBlockId);
  if (start < 0 || end < start || (start === end && startOffset >= endOffset) ||
      !validOffset(doc.blocks[start].markdown, startOffset) ||
      !validOffset(doc.blocks[end].markdown, endOffset)) throw new Error('选区边界无效');
  const blocks = doc.blocks.slice(start, end + 1);
  const prefix = doc.blocks[start].markdown.slice(0, startOffset);
  const suffix = doc.blocks[end].markdown.slice(endOffset);
  const source = blocks.map((block) => block.markdown).join('\n\n');
  if (!text.trim() || source.slice(startOffset, source.length - suffix.length) !== text) {
    throw new Error('选区原文不匹配');
  }
  return { blocks, prefix, suffix };
}

// 批注校验：版本一致、批注非空、每个段落存在且原文全等（不模糊匹配）。
export function resolveAnnotations(
  doc: DocumentSnapshot,
  target: { docId?: string; version?: number; annotations?: DocumentAnnotation[] }
): DocumentAnnotation[] {
  const { annotations } = target;
  if (!annotations?.length) throw new Error('缺少批注');
  if (doc.docId !== target.docId || doc.version !== target.version) {
    throw new Error('批注文档或版本不匹配');
  }
  for (const annotation of annotations) {
    const block = doc.blocks.find((item) => item.blockId === annotation.blockId);
    if (!block) throw new Error(`批注段落不存在（blockId=${annotation.blockId}）`);
    if (block.markdown !== annotation.anchorText) {
      throw new Error(`批注原文不匹配（blockId=${annotation.blockId}）`);
    }
    if (annotation.selectedText !== undefined &&
        !block.markdown.includes(annotation.selectedText)) {
      throw new Error(`批注选中片段不匹配（blockId=${annotation.blockId}）`);
    }
  }
  return annotations;
}

export async function selectionOps(doc: DocumentSnapshot, target: Target, markdown: string): Promise<DocOp[]> {
  const { blocks, prefix, suffix } = resolveSelection(doc, target);
  if (!markdown.trim() || /[\uD800-\uDFFF]/u.test(markdown)) throw new Error('改写内容无效');
  const [first, ...rest] = blocks;
  const combined = prefix + markdown + suffix;
  const { createDocBlocks, joinDocBlocks } = await import('@fastgpt/global/common/string/markdownBlocks');
  const parsed = createDocBlocks(combined).blocks;
  if (joinDocBlocks(parsed) !== combined ||
    (prefix && parsed[0].type !== first.type) ||
    (suffix && parsed[parsed.length - 1].type !== blocks[blocks.length - 1].type)) {
    throw new Error('改写导致选区边界变化');
  }
  return [
    { action: 'replace', blockId: first.blockId, markdown: combined },
    ...rest.map(({ blockId }) => ({ action: 'delete' as const, blockId }))
  ];
}

// 判断某个顶层块是否被选区完整覆盖（前端选区总是向上对齐到整块；部分选区仅覆盖首/尾块的一部分）。
export function selectionCoversBlock(
  doc: DocumentSnapshot,
  selection: DocumentSelection,
  blockId: number
): boolean {
  const { startBlockId, endBlockId, startOffset, endOffset } = selection;
  const start = doc.blocks.findIndex((block) => block.blockId === startBlockId);
  const end = doc.blocks.findIndex((block) => block.blockId === endBlockId);
  const idx = doc.blocks.findIndex((block) => block.blockId === blockId);
  if (start < 0 || end < start || idx < start || idx > end) return false;
  const head = idx > start || startOffset === 0;
  const tail = idx < end || endOffset === doc.blocks[idx].markdown.length;
  return head && tail;
}

// 选区所在上下文：在拼接全文上定位选区起止字符，截取前后各 radius 字符（不越界、不改原文）。
// 无法定位时退回目标块内的选区前后文本。
export function selectionContext(
  doc: DocumentSnapshot,
  target: { docId: string; version: number; selection: DocumentSelection },
  radius = 500
): { before: string; selected: string; after: string } {
  const { selection } = target;
  const { startBlockId, endBlockId, startOffset, endOffset, text } = selection;
  const index = (blockId: number) => doc.blocks.findIndex((block) => block.blockId === blockId);
  const startIdx = index(startBlockId);
  const endIdx = index(endBlockId);
  const locate = (blockIdx: number) =>
    doc.blocks.slice(0, blockIdx).reduce((sum, b) => sum + b.markdown.length + 2, 0);
  const start = startIdx >= 0 ? locate(startIdx) + startOffset : -1;
  const end = endIdx >= 0 ? locate(endIdx) + endOffset : -1;
  const full = doc.blocks.map((b) => b.markdown).join('\n\n');
  if (
    start >= 0 &&
    end >= start &&
    end <= full.length &&
    full.slice(start, end) === text
  ) {
    return {
      before: full.slice(Math.max(0, start - radius), start),
      selected: text,
      after: full.slice(end, Math.min(full.length, end + radius))
    };
  }
  const blockText = (i: number) => (i >= 0 ? doc.blocks[i].markdown : '');
  return {
    before: blockText(startIdx).slice(Math.max(0, startOffset - radius), startOffset),
    selected: text,
    after: blockText(endIdx).slice(endOffset, endOffset + radius)
  };
}
