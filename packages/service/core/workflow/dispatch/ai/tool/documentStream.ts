import { ZodError } from 'zod';
import type { ChatCompletionMessageParam } from '@fastgpt/global/core/ai/llm/type';

export type DocTagAttrs = {
  op: 'create' | 'replace' | 'insert' | 'delete' | 'rewrite_selection' | 'page';
  title?: string;
  block?: number;
  after?: number | 'end';
  version?: number;
  doc?: string;
  // op=page：把内容块设为横向页（true）或纵向页（false），不改正文
  landscape?: boolean;
};

export type DocStreamEvent =
  | { type: 'text'; text: string } // 应外发给用户的可见文本
  | { type: 'open'; index: number; attrs: DocTagAttrs; raw: string } // raw 为标签头原文
  | { type: 'body'; index: number; text: string } // 标签体增量（不外发）
  | { type: 'close'; index: number; raw: string } // raw 为闭合标签原文，自闭合时为空
  | { type: 'invalid'; text: string } // 判定不是标签，按可见文本原样回放
  | { type: 'unclosed'; index: number };

const DOC_OPS: DocTagAttrs['op'][] = [
  'create',
  'replace',
  'insert',
  'delete',
  'rewrite_selection',
  'page'
];
const OPEN = '<doc';
const CLOSE = '</doc';
/** TEXT/BODY 态需保留待定的最长尾部（`</do` 等） */
const MAX_PENDING = CLOSE.length - 1;
const MAX_HEAD_LENGTH = 1024;

export const UNCLOSED_DOCUMENT_NOTICE = '[文档写入中断：输出未完成，正文未保存]';
export const DEFAULT_DOCUMENT_FAILED_NOTICE = '[文档写入失败：正文未保存]';

/** 模型自写的写入成功回执（含版本/无版本/数量/成功修饰变体）：只能由服务端按实际写入结果生成 */
const CLAIM_NUM = '[0-9０-９]+';
const CLAIM_VERB_WORDS = [
  '替换',
  '删除',
  '追加到文末',
  '追加',
  '插入',
  '新建',
  '创建',
  '修改',
  '改写',
  '更新',
  '保存',
  '写入报告',
  '处理'
];
const CLAIM_SUBJECT_WORDS = ['本段', '该段', '此段', '这一段', '本报告', '本文档'];
const CLAIM_LEAD_WORDS = [
  '已经成功',
  '经成功',
  '经',
  '成功',
  '顺利',
  '为您',
  '帮你',
  '给您的',
  '给您',
  '为用户',
  '替您',
  '替你',
  '替用户'
];
const CLAIM_VERB = CLAIM_VERB_WORDS.join('|');
const CLAIM_SEG_LIST = `第\\s*${CLAIM_NUM}(?:\\s*(?:[、,，和及]|至|到|~|-)\\s*(?:第\\s*)?${CLAIM_NUM})*\\s*段(?:\\s*(?:[、,，和及]|至|到|~|-)\\s*(?:第\\s*)?${CLAIM_NUM}\\s*段)*`;
const CLAIM_QUANTITY = `(?:\\s*${CLAIM_NUM}\\s*(?:个段落|段落|段|处|个|条))?`;
const CLAIM_ANNOTATION = '(?:\\s*【[^】\\n]*】)?';
const CLAIM_TARGET =
  `${CLAIM_SEG_LIST}` +
  '|选中段落' +
  '|到文末' +
  '|文末' +
  '|报告(?:《[^》\\n]*》)?' +
  '|文档(?:《[^》\\n]*》)?';
const CLAIM_SUBJECT = `(?:本段|该段|此段|这一段|本报告|本文档|第\\s*${CLAIM_NUM}\\s*段)?`;
const CLAIM_LEAD = `已(?:经成功|经|成功|顺利)?(?:为您|帮你|给您|为您|为用户|替您|替你|替用户)?`;
const CLAIM_JOIN_TAIL = '(?:\\s*(?:并|且|然后)\\s*(?:成功)?(?:保存|提交|生效)(?:完成|成功)?)?';
const CLAIM_ACTION_CORE = `(?:${CLAIM_VERB})(?:了)?(?:${CLAIM_TARGET})?${CLAIM_QUANTITY}${CLAIM_ANNOTATION}`;
const CLAIM_REPLACE_CONTENT = '[^\\n。；;！!？?，,]{1,50}';
const CLAIM_BODY_STRUCTURED =
  `(?:${CLAIM_SUBJECT}(?:` +
  `${CLAIM_LEAD}${CLAIM_ACTION_CORE}(?:完毕|完成|成功|好了)?${CLAIM_JOIN_TAIL}` +
  `|已完成(?:对)?(?:${CLAIM_TARGET})?的?(?:${CLAIM_VERB})(?:了)?${CLAIM_QUANTITY}${CLAIM_ANNOTATION}(?:完毕|完成|成功)?${CLAIM_JOIN_TAIL}` +
  `|${CLAIM_ACTION_CORE}(?:已完成|已成功|已完毕)${CLAIM_JOIN_TAIL}` +
  `))`;
const CLAIM_BODY =
  `(?:${CLAIM_BODY_STRUCTURED}` +
  `|已(?:经|成功)?(?:将|把)(?:${CLAIM_TARGET})(?:${CLAIM_VERB})(?:为|成)${CLAIM_REPLACE_CONTENT}` +
  `|已(?:经|成功)?(?:${CLAIM_VERB})(?:${CLAIM_TARGET})(?:为|成)${CLAIM_REPLACE_CONTENT}` +
  `)`;
const CLAIM_VERSION =
  '(?:\\s*[（(]\\s*(?:v|ｖ|version|版本)?\\s*[0-9０-９]+\\s*[）)]|\\s*(?:v|ｖ|version|版本)\\s*[0-9０-９]+)';
const CLAIM_INSERTED_AT = `已在第\\s*${CLAIM_NUM}\\s*段[后前]插入(?:\\s*${CLAIM_NUM}\\s*段)?`;
const CLAIM_NOT_ATTRIBUTIVE = '(?![的的吗呢吧？?])';
const VERSIONED_CLAIM_SOURCE = `(?:${CLAIM_BODY_STRUCTURED}${CLAIM_VERSION}${CLAIM_NOT_ATTRIBUTIVE}|${CLAIM_INSERTED_AT}${CLAIM_VERSION}${CLAIM_NOT_ATTRIBUTIVE})`;
const BARE_CLAIM_SOURCE = `(?:${CLAIM_BODY}(?![的0-9０-９a-zA-ZＡ-Ｚａ-ｚ吗呢吧？?])(?=[，,。；;！!\\s]|$)|${CLAIM_INSERTED_AT}(?![的的吗呢吧？?])(?=[，,。；;！!\\s]|$))`;
export const DOC_RECEIPT_CLAIM_RE = new RegExp(
  `(?:${VERSIONED_CLAIM_SOURCE}|${BARE_CLAIM_SOURCE})`,
  'gi'
);

// ---------- Q-2/Q-3/Q-4：回执候选精确前缀判定 + 分句疑问状态 ----------
const CLOSING_PUNCT_RE = /[\n。；;！!？?]/;
const CLAUSE_BOUNDARY_RE = /[，,。；;！!？?\n]/;
const QUESTION_CUE_RE = /是否|有没有|有无|是不是|能否|能不能|可否|是否要|是否已经|是否已/;
const allWordPrefixes = (words: string[]) =>
  Array.from(
    new Set(
      words.flatMap((word) => Array.from({ length: word.length }, (_, i) => word.slice(0, i + 1)))
    )
  )
    .sort((a, b) => b.length - a.length)
    .map((prefix) => prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
const CLAIM_TARGET_PREFIX =
  '(?:' +
  '第(?:\\s*[0-9０-９]*(?:\\s*(?:[、,，和及]|至|到|~\\-)\\s*(?:第\\s*)?[0-9０-９]*)*\\s*段?)?(?:\\s*(?:[、,，和及]|至|到|~\\-)\\s*(?:第\\s*)?[0-9０-９]*\\s*段?)*' +
  '|选(?:中(?:段(?:落)?)?)?' +
  '|到(?:文(?:末)?)?' +
  '|文末?' +
  '|报(?:告(?:《[^》\\n]*》?)?)?' +
  '|文(?:档(?:《[^》\\n]*》?)?)?' +
  ')';
const CLAIM_COMPLETION_PREFIX_ALT = allWordPrefixes([
  '完毕',
  '完成',
  '成功',
  '好了',
  '已完成',
  '已成功',
  '已完毕'
]);
const CLAIM_TAIL_PREFIX_RE = new RegExp(
  '^' +
    `(?:${CLAIM_TARGET_PREFIX})?` +
    '(?:\\s*[0-9０-９]+\\s*(?:个(?:段(?:落)?)?|段|处|个|条)?)?' +
    '(?:\\s*【[^】\\n]*】?)?' +
    `(?:${CLAIM_COMPLETION_PREFIX_ALT})?` +
    '(?:[并且]\\s*(?:成(?:功)?\\s*)?(?:保(?:存)?|提(?:交)?|生(?:效)?)?|然(?:后)?)?' +
    '(?:\\s*(?:[（(]\\s*(?:v|ｖ|version|版本)?\\s*[0-9０-９]*\\s*[）)]?|(?:v|ｖ|version|版本)\\s*[0-9０-９]*))?' +
    '$'
);
const CLAIM_TARGET_START_RE = new RegExp(`^${CLAIM_TARGET_PREFIX}`);
const longestWord = (text: string, words: string[]) =>
  words.filter((word) => text.startsWith(word)).sort((a, b) => b.length - a.length)[0];
const CLAIM_LEAD_WORDS_FOR_PREFIX = CLAIM_LEAD_WORDS;
const isPrefixOfAnyWord = (text: string, words: string[]) =>
  text.length > 0 && words.some((word) => word.startsWith(text));
const parseTailAfterVerb = (tail: string): boolean => {
  const targetMatch = CLAIM_TARGET_START_RE.exec(tail);
  if (targetMatch && targetMatch[0]) {
    const afterTarget = tail.slice(targetMatch[0].length);
    // 已修改第 3 段为/成…
    if (/^(?:为|成)/.test(afterTarget)) return true;
  }
  return CLAIM_TAIL_PREFIX_RE.test(tail);
};
const parseAfterOnceDone = (rest: string): boolean => {
  if (!rest) return true;
  if (rest.startsWith('对')) rest = rest.slice(1);
  else if ('对'.startsWith(rest)) return true;
  if (!rest) return true;
  const targetMatch = CLAIM_TARGET_START_RE.exec(rest);
  if (targetMatch && targetMatch[0]) rest = rest.slice(targetMatch[0].length);
  if (!rest) return true;
  if (rest.startsWith('的')) rest = rest.slice(1);
  else if ('的'.startsWith(rest)) return true;
  if (!rest) return true;
  const verb = longestWord(rest, CLAIM_VERB_WORDS);
  if (verb) return parseTailAfterVerb(rest.slice(verb.length));
  if (isPrefixOfAnyWord(rest, CLAIM_VERB_WORDS)) return true;
  return false;
};
const isPotentialClaimPrefix = (text: string): boolean => {
  if (!text) return false;
  if (text.startsWith('已')) {
    const rest = text.slice(1);
    if (!rest) return true;
    if (rest.startsWith('将') || rest.startsWith('把')) return true;
    if ('将'.startsWith(rest) || '把'.startsWith(rest)) return true;
    if (rest.startsWith('完成')) return parseAfterOnceDone(rest.slice(2));
    if ('完成'.startsWith(rest)) return true;
    if (
      CLAIM_LEAD_WORDS_FOR_PREFIX.some((word) => word.startsWith(rest) && word.length > rest.length)
    ) {
      return true;
    }
    let afterLead = rest;
    const lead = longestWord(rest, CLAIM_LEAD_WORDS_FOR_PREFIX);
    if (lead) afterLead = rest.slice(lead.length);
    else if (isPrefixOfAnyWord(rest, CLAIM_LEAD_WORDS_FOR_PREFIX)) return true;
    if (!afterLead) return true;
    const verb = longestWord(afterLead, CLAIM_VERB_WORDS);
    if (verb) return parseTailAfterVerb(afterLead.slice(verb.length));
    if (isPrefixOfAnyWord(afterLead, CLAIM_VERB_WORDS)) return true;
    return false;
  }
  const verb = longestWord(text, CLAIM_VERB_WORDS);
  if (verb) return parseTailAfterVerb(text.slice(verb.length));
  if (isPrefixOfAnyWord(text, CLAIM_VERB_WORDS)) return true;
  return false;
};

type ClauseState = { question: boolean; tail: string };
const createClauseState = (): ClauseState => ({ question: false, tail: '' });
const advanceClauseState = (state: ClauseState, text: string) => {
  for (const ch of text) {
    if (CLAUSE_BOUNDARY_RE.test(ch)) {
      state.question = false;
      state.tail = '';
      continue;
    }
    state.tail = (state.tail + ch).slice(-4);
    if (QUESTION_CUE_RE.test(state.tail)) state.question = true;
  }
};

export const hasReceiptClaim = (text: string) => {
  const state = createClauseState();
  DOC_RECEIPT_CLAIM_RE.lastIndex = 0;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = DOC_RECEIPT_CLAIM_RE.exec(text))) {
    advanceClauseState(state, text.slice(cursor, match.index));
    const end = match.index + match[0].length;
    if (!state.question) {
      DOC_RECEIPT_CLAIM_RE.lastIndex = 0;
      return true;
    }
    advanceClauseState(state, text.slice(match.index, end));
    cursor = end;
    DOC_RECEIPT_CLAIM_RE.lastIndex = end;
  }
  DOC_RECEIPT_CLAIM_RE.lastIndex = 0;
  return false;
};

const consumeTrailingPunctuation = (text: string, end: number) => {
  let i = end;
  while (i < text.length && /[，,。；;、]/.test(text[i])) i++;
  return i;
};
const CLAIM_CONTINUATION_START_RE = new RegExp(
  `^(?:\\s*(?:$|[（(]|《|【|(?:v|ｖ|version|版本)|[0-9０-９]|第|段|处|个|条|[、和及至到~\\-]|完毕|完成|成功|好了|的|[${Array.from(
    new Set([
      ...CLAIM_VERB_WORDS.map((word) => word[0]),
      '选',
      '到',
      '文',
      '报',
      '告',
      '对',
      '并',
      '且',
      '然'
    ])
  ).join('')}]|[，,]\\s*(?:第\\s*)?[0-9０-９]))`,
  'i'
);
const isExtendableClaimTail = (rest: string) => CLAIM_CONTINUATION_START_RE.test(rest);
const CLAIM_TARGET_START_CHARS = '已将把替删追插新创修改更保写处';
const CLAIM_PREFIX_CHAR_RE = /[^\n。；;！!？?]/;

/** 从原始文本中提取完整回执并剥离；按分句维护疑问状态（流式跨 chunk 一致），普通文本不缓冲不改写 */
const processClaimText = (
  raw: string,
  final: boolean,
  initialClauseState: ClauseState = createClauseState()
) => {
  const clauseState: ClauseState = { ...initialClauseState };
  DOC_RECEIPT_CLAIM_RE.lastIndex = 0;
  let out = '';
  let pos = 0;
  let cursor = 0;
  let holdFrom = raw.length;
  let match: RegExpExecArray | null;
  while ((match = DOC_RECEIPT_CLAIM_RE.exec(raw))) {
    const start = match.index;
    const end = start + match[0].length;
    advanceClauseState(clauseState, raw.slice(cursor, start));
    cursor = start;
    // Q-3：按当前分句（最近逗号/句末标点之后）的疑问状态判定，真实回执不被前段疑问误豁免
    if (clauseState.question) {
      advanceClauseState(clauseState, raw.slice(start, end));
      cursor = end;
      DOC_RECEIPT_CLAIM_RE.lastIndex = end;
      continue;
    }
    if (!final && isExtendableClaimTail(raw.slice(end))) {
      holdFrom = start;
      break;
    }
    const cutEnd = consumeTrailingPunctuation(raw, end);
    advanceClauseState(clauseState, raw.slice(start, cutEnd));
    cursor = cutEnd;
    out += raw.slice(pos, start);
    pos = cutEnd;
    DOC_RECEIPT_CLAIM_RE.lastIndex = cutEnd;
  }
  if (final || holdFrom < raw.length) {
    const emitEnd = final ? raw.length : holdFrom;
    out += raw.slice(pos, emitEnd);
    advanceClauseState(clauseState, raw.slice(cursor, emitEnd));
    return { out, rest: final ? '' : raw.slice(holdFrom), clauseState };
  }
  // 未命中完整回执：仅当尾部存在真实回执起始 token（且可能仍处于书名号/标注结构内）时延迟持有
  const suffix = raw.slice(pos);
  if (suffix.length <= 2100) {
    let runStart = raw.length;
    let bookDiff = 0;
    let noteDiff = 0;
    for (let k = pos; k < raw.length; k++) {
      const c = raw[k];
      if (c === '《') bookDiff++;
      else if (c === '》') bookDiff--;
      else if (c === '【') noteDiff++;
      else if (c === '】') noteDiff--;
    }
    while (runStart > pos && raw.length - runStart < 2000) {
      const ch = raw[runStart - 1];
      // 先将当前字符移出前缀再判断此前缀是否仍处于未配对的《》/【】结构内（Q-4 正向未闭合）
      if (ch === '《') bookDiff--;
      else if (ch === '》') bookDiff++;
      else if (ch === '【') noteDiff--;
      else if (ch === '】') noteDiff++;
      const inBracket = bookDiff > 0 || noteDiff > 0;
      if (!CLAIM_PREFIX_CHAR_RE.test(ch) && !inBracket) break;
      runStart--;
    }
    for (let i = runStart; i < raw.length; i++) {
      if (!CLAIM_TARGET_START_CHARS.includes(raw[i])) continue;
      if (isPotentialClaimPrefix(raw.slice(i))) {
        out += raw.slice(pos, i);
        advanceClauseState(clauseState, raw.slice(cursor, i));
        return { out, rest: raw.slice(i), clauseState };
      }
    }
  }
  out += raw.slice(pos);
  advanceClauseState(clauseState, raw.slice(cursor));
  return { out, rest: '', clauseState };
};

export const stripReceiptClaims = (text: string) => processClaimText(text, true).out;

export function createReceiptClaimFilter() {
  let pending = '';
  let clauseState = createClauseState();
  return {
    push: (text: string) => {
      pending += text;
      const res = processClaimText(pending, false, clauseState);
      pending = res.rest;
      clauseState = res.clauseState;
      return res.out;
    },
    flush: () => {
      const res = processClaimText(pending, true, clauseState);
      pending = '';
      clauseState = createClauseState();
      return res.out;
    }
  };
}

/** 过滤标签外文本里的模型自写回执，保留标签及其正文原样 */
export function stripReceiptClaimsOutsideTags(content: string): string {
  let out = '';
  let pos = 0;
  while (pos < content.length) {
    const start = findOpen(content, pos);
    if (start === -1) return out + stripReceiptClaims(content.slice(pos));
    const headEnd = findHeadEnd(content, start + OPEN.length);
    if (headEnd === -1) return out + stripReceiptClaims(content.slice(pos));
    const head = content.slice(start + OPEN.length, headEnd);
    const selfClosing = /\/\s*$/.test(head.trimEnd());
    if (selfClosing) {
      out += stripReceiptClaims(content.slice(pos, headEnd + 1));
      pos = headEnd + 1;
      continue;
    }
    const closeIdx = findClose(content, headEnd + 1);
    if (closeIdx === -1) return out + stripReceiptClaims(content.slice(pos));
    let end = closeIdx + CLOSE.length;
    while (isWhitespace(content[end])) end++;
    if (content[end] === '>') end++;
    out += stripReceiptClaims(content.slice(pos, start)) + content.slice(start, end);
    pos = end;
  }
  return out + stripReceiptClaims(content.slice(pos));
}

const isWhitespace = (c: string | undefined) =>
  c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\u00a0' || c === '\u3000';
const isDigits = (s: string) => /^\d+$/.test(s);
/** s 是否为 target 的真前缀（不完整） */
const isProperPrefix = (s: string, target: string) =>
  s.length > 0 && s.length < target.length && target.startsWith(s);

// 与 LobeChat 的 XML 属性解码思路一致：支持命名实体与数字实体，避免模型误转义属性值。
const unescapeXmlText = (value: string) =>
  value
    .replace(/&#x([\da-fA-F]+);/g, (_full, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_full, decimal: string) =>
      String.fromCodePoint(Number.parseInt(decimal, 10))
    )
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');

/**
 * 解析并校验起始标签头。head 为 `<doc` 与 `>` 之间的文本（不含两端）。
 */
export function parseDocOpenTag(head: string): { attrs: DocTagAttrs } | { error: string } {
  const raw: Record<string, string> = {};
  // 兼容多种模型失误：中文弯引号、无引号值、大小写属性名、首尾空白
  const attrRe =
    /(\w+)\s*(?:=|＝|:|：)\s*(?:"([^"]*)"|'([^']*)'|“([^”]*)”|‘([^’]*)’|([^\s"'“”‘’<>/=]+))/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(head))) {
    const key = m[1].toLowerCase();
    if (key in raw) return { error: `属性重复：${key}` };
    raw[key] = unescapeXmlText(m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? '').trim();
  }

  const op = (raw.op || '').toLowerCase() as DocTagAttrs['op'] | undefined;
  if (!op || !DOC_OPS.includes(op)) {
    return { error: `op 无效，应为 ${DOC_OPS.join('/')}` };
  }
  const attrs: DocTagAttrs = { op };

  if (raw.version !== undefined) {
    const versionText = raw.version.replace(/^v/i, '');
    const version = Number(versionText);
    if (!isDigits(versionText) || !Number.isSafeInteger(version) || version < 1) {
      return { error: 'version 必须是正整数' };
    }
    attrs.version = version;
  }
  if (raw.doc !== undefined) attrs.doc = raw.doc;

  switch (op) {
    case 'create': {
      const title = (raw.title ?? '').trim();
      if (!title) return { error: 'create 需要非空 title' };
      attrs.title = Array.from(title).slice(0, 200).join('');
      break;
    }
    case 'replace':
    case 'delete':
    case 'page': {
      const blockText = (raw.block ?? '').replace(/^#/, '');
      const block = Number(blockText);
      if (
        raw.block === undefined ||
        !isDigits(blockText) ||
        !Number.isSafeInteger(block) ||
        block < 1
      ) {
        return { error: `${op} 需要正整数 block` };
      }
      attrs.block = block;
      if (raw.title !== undefined) return { error: `${op} 不应带 title` };
      if (op === 'page') {
        const value = (raw.landscape ?? '').toLowerCase();
        if (['true', '1', 'yes', 'on'].includes(value)) attrs.landscape = true;
        else if (['false', '0', 'no', 'off'].includes(value)) attrs.landscape = false;
        else return { error: 'page 需要 landscape 为 true 或 false' };
      }
      break;
    }
    case 'insert': {
      const afterText = (raw.after ?? '').replace(/^#/, '');
      if (/^(end|last|文末|末尾)$/i.test(afterText)) {
        attrs.after = 'end';
      } else {
        const after = Number(afterText);
        if (raw.after === undefined || !isDigits(afterText) || !Number.isSafeInteger(after)) {
          return { error: "insert 需要 after 为非负整数或 'end'" };
        }
        attrs.after = after;
      }
      if (raw.title !== undefined) return { error: 'insert 不应带 title' };
      break;
    }
    case 'rewrite_selection': {
      if (raw.block !== undefined || raw.after !== undefined || raw.title !== undefined) {
        return { error: 'rewrite_selection 不应带 block/after/title' };
      }
      break;
    }
  }

  return { attrs };
}

/** 是否启用标签写入模式；DOCUMENT_WRITE_MODE=json 为回滚开关 */
export function isDocumentTagEnabled(): boolean {
  return process.env.DOCUMENT_WRITE_MODE !== 'json';
}

/** 是否启用标签修订建议模式（只生成建议不落库）；默认关闭=闭合直写，仅显式 DOCUMENT_TAG_REVIEW=on 启用 */
export function isDocumentTagReviewEnabled(): boolean {
  return process.env.DOCUMENT_TAG_REVIEW === 'on';
}

type Replacement = { receipt: string; comment?: string } | { error: string };

/** 从 from 起查找合法起始（`<doc` 后紧跟空白或 `>`）的下标 */
function findIndexCI(content: string, target: string, from: number): number {
  return content.toLowerCase().indexOf(target.toLowerCase(), from);
}

function findOpen(content: string, from: number): number {
  let i = from;
  while (true) {
    const idx = findIndexCI(content, OPEN, i);
    if (idx === -1) return -1;
    if (isWhitespace(content[idx + OPEN.length]) || content[idx + OPEN.length] === '>') {
      return idx;
    }
    i = idx + OPEN.length;
  }
}

/** 从 from 起查找标签头的 `>`（跳过引号内字符） */
function findHeadEnd(content: string, from: number): number {
  let quote: string | null = null;
  for (let i = from; i < content.length; i++) {
    const c = content[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '“') quote = '”';
    else if (c === '‘') quote = '’';
    else if (c === '>') return i;
  }
  return -1;
}

/** 从 from 起查找闭合 `</doc>`/`</doc >` 的 `<` 下标 */
function findClose(content: string, from: number): number {
  let i = from;
  while (true) {
    const idx = findIndexCI(content, CLOSE, i);
    if (idx === -1) return -1;
    let j = idx + CLOSE.length;
    while (isWhitespace(content[j])) j++;
    if (content[j] === '>') return idx;
    i = idx + CLOSE.length;
  }
}

// 兼容模型把标签包进 HTML 注释的写法：
// `<!-- doc:replace block="5">正文</doc> -->`、`<!-- <doc op="replace" block="5">正文</doc> -->`
function normalizeWrappedTagText(content: string): string {
  return content
    .replace(
      /<!--\s*doc:\s*(create|replace|insert|delete|rewrite_selection)\b([^>]*)>([\s\S]*?)<\/doc\s*>\s*-->/gi,
      (_full, op: string, attrs: string, body: string) =>
        `<doc op="${op.toLowerCase()}"${attrs}>${body}</doc>`
    )
    .replace(
      /<!--\s*<doc\b([\s\S]*?)<\/doc\s*>\s*-->/gi,
      (_full, inner: string) => `<doc${inner}</doc>`
    )
    .replace(
      /<!--\s*doc:\s*(create|replace|insert|delete|rewrite_selection)\b([^>]*?)\/\s*>\s*-->/gi,
      (_full, op: string, attrs: string) => `<doc op="${op.toLowerCase()}"${attrs}/>`
    )
    .replace(/<!--\s*<doc\b([^>]*?)\/\s*>\s*-->/gi, (_full, attrs: string) => `<doc${attrs}/>`);
}

/**
 * 把 content 中按顺序出现的完整 `<doc …>…</doc>` 替换为紧凑回执（或失败说明）；
 * 未闭合的尾部 `<doc…` 整体替换为中断提示；无标签原样返回。
 */
export function compactDocumentText(
  content: string,
  replacements: Replacement[] = [],
  options: { includeComments?: boolean; omitText?: boolean; keepTags?: boolean } = {}
): string {
  content = normalizeWrappedTagText(content);
  // 正文保留标签：只还原注释包装的写法，标签原文与正文都不替换
  if (options.keepTags) return content;
  let out = '';
  let pos = 0;
  let tagIndex = 0;
  const textOf = (text: string) => (options.omitText ? '' : text);

  const replacementOf = (index: number): string => {
    const r = replacements[index];
    if (!r) return DEFAULT_DOCUMENT_FAILED_NOTICE;
    if ('error' in r) return r.error;
    const comment = options.includeComments === false ? '' : r.comment?.trim();
    return comment ? `${r.receipt}\n\n${comment}` : r.receipt;
  };

  while (true) {
    const start = findOpen(content, pos);
    if (start === -1) return out + textOf(content.slice(pos));

    const headEnd = findHeadEnd(content, start + OPEN.length);
    if (headEnd === -1) {
      return out + textOf(content.slice(pos, start)) + UNCLOSED_DOCUMENT_NOTICE;
    }
    const head = content.slice(start + OPEN.length, headEnd);
    const parsed = parseDocOpenTag(head);
    if ('error' in parsed) {
      // 属性非法：不是有效标签，按普通文本保留，继续向后找
      out += textOf(content.slice(pos, headEnd + 1));
      pos = headEnd + 1;
      continue;
    }
    const selfClosing = /\/\s*$/.test(head.trimEnd());
    const closeIdx = selfClosing ? -1 : findClose(content, headEnd + 1);
    if (!selfClosing && closeIdx === -1) {
      return out + textOf(content.slice(pos, start)) + UNCLOSED_DOCUMENT_NOTICE;
    }
    const extraLt = start > pos && content[start - 1] === '<' ? 1 : 0;
    out += textOf(content.slice(pos, start - extraLt)) + replacementOf(tagIndex);
    tagIndex++;
    if (selfClosing) {
      pos = headEnd + 1;
    } else {
      // 跳到闭合 `>` 之后（容忍模型多写的 `>`）
      pos = closeIdx + CLOSE.length;
      while (isWhitespace(content[pos])) pos++;
      pos += 1;
    }
    while (content[pos] === '>') pos++;
  }
}

/** 正文内联标签（默认开启，DOCUMENT_TAG_INLINE=off 可关闭）：回答流与落库正文保留 <doc> 标签原文，由前端渲染为卡片 */
export function isDocumentTagInlineEnabled(): boolean {
  return process.env.DOCUMENT_TAG_INLINE !== 'off';
}

/** 发给模型前裁剪文档历史（去掉服务端回执，只保留最近几轮的标签）；DOCUMENT_HISTORY_TRIM=off 为回滚开关 */
export function isDocumentHistoryTrimEnabled(): boolean {
  return process.env.DOCUMENT_HISTORY_TRIM !== 'off';
}

export const DOCUMENT_HISTORY_RECENT_WRITE_ROUNDS = 2;
export const DOCUMENT_HISTORY_MAX_TAG_BODY_CHARS = 4000;

const DOC_HISTORY_COMMENT_RE = /<!--\s*doc:[\s\S]*?-->\s*/g;
const DOC_SERVER_NOTICE_RE = /\s*(?:\[文档写入[^\]\n]*\]|文档已更新到 v\d+)/g;
const DOC_TAG_PLACEHOLDER = '\u0000doc-tag\u0000';

type DocTagSpan = { start: number; end: number; bodyStart: number; bodyEnd: number };

/** 正文里有效 <doc> 标签的位置；未闭合的标签延伸到正文末尾 */
function findDocTagSpans(content: string): DocTagSpan[] {
  const spans: DocTagSpan[] = [];
  let pos = 0;
  while (pos < content.length) {
    const start = findOpen(content, pos);
    if (start === -1) break;
    const headEnd = findHeadEnd(content, start + OPEN.length);
    if (headEnd === -1) break;
    const head = content.slice(start + OPEN.length, headEnd);
    if ('error' in parseDocOpenTag(head)) {
      pos = headEnd + 1;
      continue;
    }
    const bodyStart = headEnd + 1;
    if (/\/\s*$/.test(head.trimEnd())) {
      spans.push({ start, end: bodyStart, bodyStart, bodyEnd: bodyStart });
      pos = bodyStart;
      continue;
    }
    const closeIdx = findClose(content, bodyStart);
    if (closeIdx === -1) {
      spans.push({ start, end: content.length, bodyStart, bodyEnd: content.length });
      break;
    }
    let end = closeIdx + CLOSE.length;
    while (isWhitespace(content[end])) end++;
    if (content[end] === '>') end++;
    spans.push({ start, end, bodyStart, bodyEnd: closeIdx });
    pos = end;
  }
  return spans;
}

/** 模型历史里的标签正文超过上限时截断，优先截在换行处 */
function limitDocTagBody(raw: string, span: DocTagSpan, maxChars: number): string {
  const bodyStart = span.bodyStart - span.start;
  const bodyEnd = span.bodyEnd - span.start;
  const body = raw.slice(bodyStart, bodyEnd);
  if (body.length <= maxChars) return raw;
  let cut = body.slice(0, maxChars).lastIndexOf('\n');
  if (cut < maxChars / 2) cut = maxChars;
  return raw.slice(0, bodyStart) + body.slice(0, cut).trimEnd() + raw.slice(bodyEnd);
}

/**
 * 裁剪一条助手历史：去掉服务端回执与方括号形式的写入提示；
 * keepTags 为 true 时保留 <doc> 标签原文（正文过长则截断），否则去掉标签只留标签外的文字。
 */
export function trimDocumentHistoryText(
  content: string,
  options: { keepTags: boolean; maxTagBodyChars: number }
): string {
  // 先还原被注释包装的标签，再去掉剩余的定位注释，避免把包装里的标签一并删掉
  let text = normalizeWrappedTagText(content).replace(DOC_HISTORY_COMMENT_RE, '');
  const spans = findDocTagSpans(text);
  if (!spans.length) {
    return stripReceiptClaims(text.replace(DOC_SERVER_NOTICE_RE, ''))
      .replace(/\n{3,}/g, '\n\n')
      .trimEnd();
  }
  const kept: string[] = [];
  let out = '';
  let cursor = 0;
  for (const span of spans) {
    out += text.slice(cursor, span.start);
    if (options.keepTags) {
      kept.push(limitDocTagBody(text.slice(span.start, span.end), span, options.maxTagBodyChars));
      out += DOC_TAG_PLACEHOLDER;
    }
    cursor = span.end;
  }
  out += text.slice(cursor);
  // 文本清理在标签正文之外进行，清理后再把保留的标签放回
  out = stripReceiptClaims(out.replace(DOC_SERVER_NOTICE_RE, '')).replace(/\n{3,}/g, '\n\n');
  let index = 0;
  out = out.replace(/\n*\u0000doc-tag\u0000\n*/g, () => {
    const tag = kept[index++];
    return tag ? `\n\n${tag}\n\n` : '\n\n';
  });
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 发给模型前裁剪文档历史：助手消息里不保留服务端回执；
 * 只有最近几个写入轮次（含 <doc> 标签的助手消息）保留标签原文，更早的写入轮次只留说明文字。
 */
export function trimDocumentHistoryMessages(
  messages: ChatCompletionMessageParam[],
  options: { recentWriteRounds?: number; maxTagBodyChars?: number } = {}
): ChatCompletionMessageParam[] {
  const recentWriteRounds = options.recentWriteRounds ?? DOCUMENT_HISTORY_RECENT_WRITE_ROUNDS;
  const maxTagBodyChars = options.maxTagBodyChars ?? DOCUMENT_HISTORY_MAX_TAG_BODY_CHARS;
  const isAssistantText = (message: ChatCompletionMessageParam) =>
    message.role === 'assistant' && typeof message.content === 'string';
  const writeRounds = messages.filter(
    (message) =>
      isAssistantText(message) &&
      findDocTagSpans(normalizeWrappedTagText(message.content as string)).length > 0
  );
  const keepTags = new Set(writeRounds.slice(-recentWriteRounds));
  return messages.map((message) => {
    if (!isAssistantText(message)) return message;
    const content = trimDocumentHistoryText(message.content as string, {
      keepTags: keepTags.has(message),
      maxTagBodyChars
    });
    return content === message.content ? message : { ...message, content };
  });
}

/** 正文保留标签：服务端回执与失败提示统一放在最后一个标签之后，与回答流的输出顺序一致 */
export function inlineDocumentText(content: string, serverTexts: string[] = []): string {
  const text = normalizeWrappedTagText(content);
  const spans = findDocTagSpans(text);
  if (!spans.length || !serverTexts.length) return text;
  const lastTagEnd = spans[spans.length - 1].end;
  return text.slice(0, lastTagEnd) + '\n\n' + serverTexts.join('\n\n') + text.slice(lastTagEnd);
}

/** 把写入异常转成给模型/用户看的简短中文说明 */
export function describeDocumentError(error: unknown): string {
  if (error instanceof ZodError || (error as { name?: string } | null)?.name === 'ZodError') {
    const issues: Array<{ path: PropertyKey[] }> = (error as ZodError).issues ?? [];
    const fields = Array.from(
      new Set(issues.map((i) => i.path.map(String).join('.')).filter(Boolean))
    );
    return fields.length ? `文档写入参数错误：${fields.join('、')}` : '文档写入参数错误';
  }

  const code = (error as { code?: string } | null)?.code;
  switch (code) {
    case 'DOC_VERSION_CONFLICT':
      return '版本冲突，请重新读取大纲后再改';
    case 'DOC_NOT_FOUND':
      return '文档不存在，请重新读取大纲';
    case 'DOC_INVALID_ARGS':
      return '文档操作参数无效，请检查后重试';
    case 'DOC_FORBIDDEN':
      return '没有该文档的写入权限';
    case 'DOC_TOO_LARGE':
      return '文档超过 MongoDB 大小限制，请拆分后重试';
    case 'DOC_STORAGE_ERROR':
      return '文档存储读写异常，请稍后重试';
  }

  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';

  if (/版本冲突|version conflict/i.test(message)) return '版本冲突，请重新读取大纲后再改';
  if (/段落不存在|块不存在|block not found|目标段落/i.test(message)) {
    return '目标段落不存在，请重新读取大纲';
  }
  if (/选区/.test(message)) return '缺少选区或选区已失效，请重新选择文字';
  if (/无权访问|权限|身份无效/.test(message)) return '没有该文档的写入权限';
  if (/超过.*(?:大小|大小限制)|MongoDB.*限制|too large/i.test(message)) {
    return '文档超过 MongoDB 大小限制，请拆分后重试';
  }
  if (/参数无效|无效参数/.test(message)) return '文档操作参数无效，请检查后重试';
  if (/ECONN|ETIMEDOUT|timeout|超时|MongoNetwork|MongoServerError/i.test(message)) {
    return '文档存储读写异常，请稍后重试';
  }

  return '写入失败，请重试';
}

enum State {
  Text = 'TEXT',
  TagHead = 'TAG_HEAD',
  Body = 'BODY'
}

/**
 * 文档标签流式解析器：单遍状态机 TEXT → TAG_HEAD → BODY →（close）→ TEXT
 * 纯函数、无副作用、不依赖 Mongo。`buf` 为尚未消费的输入。
 */
export function createDocumentTagParser() {
  let state: State = State.Text;
  let buf = '';

  // TAG_HEAD 态
  let headParts: string[] = [];
  let headQuote: string | null = null;

  // BODY 态
  let curIndex = -1;
  let bodyParts: string[] = [];
  // HTML 注释包装兼容
  let wrappedNextOpen = false;
  let currentWrapped = false;
  let commentSuffixPending = false;

  const tags: Array<{ index: number; attrs: DocTagAttrs; body: string }> = [];

  const pushText = (events: DocStreamEvent[], text: string) => {
    if (text) events.push({ type: 'text', text });
  };
  const emitBody = (events: DocStreamEvent[], text: string) => {
    if (!text) return;
    bodyParts.push(text);
    events.push({ type: 'body', index: curIndex, text });
  };

  /** 消费 TEXT 态；返回 true 表示状态已切换需继续，false 表示等待更多输入 */
  const stepText = (events: DocStreamEvent[]): boolean => {
    let i = 0;
    while (i < buf.length) {
      if (commentSuffixPending) {
        let j = 0;
        while (j < buf.length && isWhitespace(buf[j])) j++;
        if (j >= buf.length) return false;
        const restSuffix = buf.slice(j);
        if (restSuffix.startsWith('-->')) {
          buf = buf.slice(j + 3);
          commentSuffixPending = false;
          continue;
        }
        if (isProperPrefix(restSuffix, '-->')) return false;
        commentSuffixPending = false;
      }
      const lt = buf.indexOf('<', i);
      if (lt === -1) {
        pushText(events, buf.slice(i));
        buf = '';
        return false;
      }
      if (lt > i) pushText(events, buf.slice(i, lt));
      buf = buf.slice(lt);
      i = 0;

      if (isProperPrefix(buf, '<!--')) return false;
      if (buf.startsWith('<!--')) {
        let j = 4;
        while (j < buf.length && isWhitespace(buf[j])) j++;
        if (j >= buf.length) return false;
        const rest = buf.slice(j);
        const lower = rest.toLowerCase();
        if (lower.startsWith(OPEN)) {
          const next = rest[OPEN.length];
          if (next === undefined) return false;
          if (next === '>' || isWhitespace(next)) {
            buf = rest;
            wrappedNextOpen = true;
            continue;
          }
        }
        const dm = /^doc:\s*(create|replace|insert|delete|rewrite_selection)(?=\s|\/|>|$)/i.exec(
          rest
        );
        if (dm) {
          const op = dm[1].toLowerCase();
          buf = rest.slice(dm[0].length);
          state = State.TagHead;
          headParts = Array.from(` op="${op}"`);
          headQuote = null;
          currentWrapped = true;
          return true;
        }
      }
      if (isProperPrefix(buf, OPEN)) return false;
      if (buf.slice(0, OPEN.length).toLowerCase() === OPEN) {
        const next = buf[OPEN.length];
        if (next === undefined) return false; // `<doc` 跨包，待定
        if (next === '>' || isWhitespace(next)) {
          currentWrapped = wrappedNextOpen;
          wrappedNextOpen = false;
          buf = buf.slice(OPEN.length);
          state = State.TagHead;
          headParts = [];
          headQuote = null;
          return true;
        }
        pushText(events, OPEN); // `<docx` 等
        buf = buf.slice(OPEN.length);
        continue;
      }
      // 模型偶发写成 `<<doc ...>>`：吞掉多余的 `<` 后按正常标签解析
      if (buf.slice(1, OPEN.length + 1).toLowerCase() === OPEN) {
        const next = buf[OPEN.length + 1];
        if (next === undefined) return false;
        if (next === '>' || isWhitespace(next)) {
          buf = buf.slice(1);
          continue;
        }
      }

      // 可能是跨包的 `<doc`/`</doc` 前缀（`<`、`<d`、`</`、`</d`…）
      // 仅当剩余输入整体就是前缀时才待定（后面还有字符则说明不是标签）
      if (isProperPrefix(buf.toLowerCase(), OPEN) || isProperPrefix(buf.toLowerCase(), CLOSE))
        return false;

      pushText(events, '<');
      buf = buf.slice(1);
    }
    buf = '';
    return false;
  };

  /** 消费 TAG_HEAD 态 */
  const stepHead = (events: DocStreamEvent[]): boolean => {
    for (let i = 0; i < buf.length; i++) {
      const c = buf[i];
      headParts.push(c);
      if (headParts.length > MAX_HEAD_LENGTH) {
        events.push({ type: 'invalid', text: OPEN + headParts.join('') });
        buf = buf.slice(i + 1);
        headParts = [];
        headQuote = null;
        state = State.Text;
        return true;
      }
      if (headQuote) {
        if (c === headQuote) headQuote = null;
        continue;
      }
      if (c === '"' || c === "'") {
        headQuote = c;
        continue;
      }
      if (c === '“' || c === '‘') {
        headQuote = c === '“' ? '”' : '’';
        continue;
      }
      if (c === '>') {
        const head = headParts.join('');
        const headText = head.slice(0, -1);
        const parsed = /\s--\s*$/.test(headText)
          ? ({ error: 'HTML 注释未包含有效 <doc> 标签' } as const)
          : parseDocOpenTag(headText);
        buf = buf.slice(i + 1);
        // 容忍模型写成 `<<doc ...>>`：吞掉紧跟换行的多余 `>`
        if (buf[0] === '>' && (buf[1] === '\n' || buf[1] === '\r')) {
          buf = buf.slice(1);
        }
        headParts = [];
        if ('error' in parsed) {
          // 注释包装里的非法/空标签属于 HTML 注释本身，不把变形后的标签外显
          if (!currentWrapped) events.push({ type: 'invalid', text: OPEN + head });
          wrappedNextOpen = false;
          currentWrapped = false;
          state = State.Text;
        } else {
          curIndex = tags.length;
          bodyParts = [];
          tags.push({ index: curIndex, attrs: parsed.attrs, body: '' });
          events.push({ type: 'open', index: curIndex, attrs: parsed.attrs, raw: OPEN + head });
          if (/\/\s*$/.test(headText.trimEnd())) {
            // 自闭合标签（常见于 delete）：立即按空正文闭合
            events.push({ type: 'close', index: curIndex, raw: '' });
            curIndex = -1;
            state = State.Text;
          } else {
            state = State.Body;
          }
        }
        return true;
      }
    }
    buf = '';
    return false;
  };

  /** 消费 BODY 态：只识别 `</doc>`（允许 `</doc >`），其余 `<doc` 均为正文 */
  const stepBody = (events: DocStreamEvent[]): boolean => {
    const n = buf.length;
    let i = 0;
    while (i < n) {
      const idx = buf.toLowerCase().indexOf(CLOSE, i);
      if (idx === -1) {
        // 保留可能是 `</doc` 前缀的尾部
        let keep = 0;
        for (let k = Math.min(MAX_PENDING, n - i); k >= 1; k--) {
          if (isProperPrefix(buf.slice(n - k).toLowerCase(), CLOSE)) {
            keep = k;
            break;
          }
        }
        emitBody(events, buf.slice(i, n - keep));
        buf = keep ? buf.slice(n - keep) : '';
        return false;
      }
      if (idx > i) emitBody(events, buf.slice(i, idx));

      let j = idx + CLOSE.length;
      while (j < n && isWhitespace(buf[j])) j++;
      if (j >= n) {
        // 闭合标签可能跨包，待定
        buf = buf.slice(idx);
        return false;
      }
      if (buf[j] === '>') {
        tags[curIndex].body = bodyParts.join('');
        events.push({ type: 'close', index: curIndex, raw: '</doc>' });
        bodyParts = [];
        curIndex = -1;
        let end = j + 1;
        while (buf[end] === '>') end++;
        buf = buf.slice(end);
        if (currentWrapped) {
          commentSuffixPending = true;
          currentWrapped = false;
        }
        state = State.Text;
        return true;
      }
      // `</docx` 等：按正文
      emitBody(events, CLOSE);
      i = idx + CLOSE.length;
    }
    buf = '';
    return false;
  };

  const run = (events: DocStreamEvent[]) => {
    while (true) {
      if (state === State.Text) {
        if (!stepText(events)) return;
      } else if (state === State.TagHead) {
        if (!stepHead(events)) return;
      } else {
        if (!stepBody(events)) return;
      }
    }
  };

  return {
    push(chunk: string): DocStreamEvent[] {
      if (!chunk) return [];
      buf += chunk;
      const events: DocStreamEvent[] = [];
      run(events);
      return events;
    },
    end(): DocStreamEvent[] {
      const events: DocStreamEvent[] = [];
      if (state === State.Text) {
        pushText(events, buf);
      } else if (state === State.TagHead) {
        // 标签头未闭合：不是有效标签，整体回放
        events.push({ type: 'invalid', text: OPEN + headParts.join('') + buf });
        headParts = [];
      } else {
        tags[curIndex].body = bodyParts.join('');
        events.push({ type: 'unclosed', index: curIndex });
        bodyParts = [];
      }
      buf = '';
      curIndex = -1;
      state = State.Text;
      return events;
    },
    /** 当前是否有尚未闭合的标签（截断续写判定） */
    isOpen: () => state !== State.Text,
    tags
  };
}
