/**
 * 回复正文里的协议标签解析（移植自 ch-ai 的 doc-tag.js / wenshu-tag.js，语义保持一致）：
 *
 * 1. 文档写入协议（长报告）：
 *    <doc op="replace" block="8">新正文</doc>
 *    聊天/日志渲染时拆成普通文字和文档卡片；复制、朗读等纯文本出口用 stripDocTags 去掉标签。
 *
 * 2. AI 文书填写协议：
 *    <wenshu op="create|update" template="模板ID" name="文书名">…<field name="参数名">值</field>…</wenshu>
 *    正文渲染时拆成普通文字和文书卡片；纯文本出口用 stripWenshuTags 去掉标签。
 *
 * 纯函数、纯正则，不依赖 DOM。
 */

const DOC_OPS = ['create', 'replace', 'insert', 'delete', 'rewrite_selection', 'page'] as const;
export type DocTagOp = (typeof DOC_OPS)[number];

export type DocTagAttrs = {
  op: DocTagOp;
  title?: string;
  block?: string;
  after?: string;
  version?: string;
  // page 操作必填；其他操作不使用
  landscape?: string;
};

export type DocSegment =
  | { type: 'text'; content: string }
  | { type: 'doc'; attrs: DocTagAttrs; body: string; isComplete: boolean; raw: string };

export type WenshuTagInfo = {
  op: string;
  template: string;
  name: string;
  body: string;
  isComplete: boolean;
  raw: string;
};

export type WenshuSegment =
  | { type: 'text'; content: string }
  | { type: 'wenshu'; wenshu: WenshuTagInfo };

export type FlowSegment = DocSegment | WenshuSegment;

const ATTR_RE = /([a-zA-Z_][\w-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

const decodeAttrValue = (value: string) => {
  return value
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
};

/* ========================= <doc> 文档写入协议 ========================= */

// 标签头：<doc 后接空白或 />，属性值里的 > 不算标签头结束
const DOC_OPEN_RE = /<doc(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
const DOC_CLOSE_RE = /<\/doc\s*>/gi;
const HAS_DOC_RE = /<doc[\s/>]/i;

/** 解析标签头里的属性；没有合法 op 时返回 null，表示不是写入标签 */
function parseDocAttrs(head: string): DocTagAttrs | null {
  const attrs: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let match;
  while ((match = ATTR_RE.exec(head))) {
    attrs[match[1].toLowerCase()] = decodeAttrValue(match[2] ?? match[3] ?? match[4] ?? '');
  }
  if (!DOC_OPS.includes(attrs.op as DocTagOp)) return null;
  return {
    op: attrs.op as DocTagOp,
    title: attrs.title || undefined,
    block: attrs.block,
    after: attrs.after,
    version: attrs.version,
    // page 操作必填；其他操作不使用
    landscape: attrs.landscape
  };
}

/**
 * 拆分正文中的 <doc> 标签。
 * 兼容自闭合标签、单双引号与无引号的属性写法；没有闭合的尾部标签按未完成处理。
 * 正文里没有写入标签时返回 null。
 */
export function splitDocSegments(content?: string | null): DocSegment[] | null {
  if (!content || typeof content !== 'string' || !HAS_DOC_RE.test(content)) {
    return null;
  }
  const segments: DocSegment[] = [];
  let cursor = 0;
  let found = false;
  DOC_OPEN_RE.lastIndex = 0;
  let match;
  while ((match = DOC_OPEN_RE.exec(content))) {
    const attrs = parseDocAttrs(match[1]);
    // 提示文字里的 "<doc>" 等没有合法 op，按普通文字处理
    if (!attrs) continue;
    found = true;
    const start = match.index;
    const headEnd = DOC_OPEN_RE.lastIndex;
    if (start > cursor) {
      segments.push({ type: 'text', content: content.slice(cursor, start) });
    }
    if (/\/\s*>$/.test(match[0])) {
      segments.push({
        type: 'doc',
        attrs,
        body: '',
        isComplete: true,
        raw: content.slice(start, headEnd)
      });
      cursor = headEnd;
      continue;
    }
    DOC_CLOSE_RE.lastIndex = headEnd;
    const close = DOC_CLOSE_RE.exec(content);
    if (!close) {
      // 未闭合：仍在流式输出，或输出被中断
      segments.push({
        type: 'doc',
        attrs,
        body: content.slice(headEnd),
        isComplete: false,
        raw: content.slice(start)
      });
      cursor = content.length;
      break;
    }
    const end = DOC_CLOSE_RE.lastIndex;
    segments.push({
      type: 'doc',
      attrs,
      body: content.slice(headEnd, close.index),
      isComplete: true,
      raw: content.slice(start, end)
    });
    cursor = end;
  }
  if (!found) return null;
  if (cursor < content.length) {
    segments.push({ type: 'text', content: content.slice(cursor) });
  }
  return segments;
}

/** 去掉正文中的 <doc> 标签，只保留普通文字 */
export function stripDocTags(content?: string | null): string {
  const segments = splitDocSegments(content);
  if (!segments) return content || '';
  return segments
    .filter((segment): segment is { type: 'text'; content: string } => segment.type === 'text')
    .map((segment) => segment.content)
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 卡片标题：按操作类型说明这次修改做了什么 */
export function describeDocTag(attrs: DocTagAttrs): string {
  const block = attrs.block || '?';
  const landscape = attrs.landscape === 'true';
  switch (attrs.op) {
    case 'create':
      return attrs.title ? `新建报告「${attrs.title}」` : '新建报告';
    case 'replace':
      return `替换第 ${block} 段`;
    case 'insert':
      if (attrs.after === 'end') return '追加到文末';
      return attrs.after === '0'
        ? '在报告开头插入新段落'
        : `在第 ${attrs.after || '?'} 段后插入新段落`;
    case 'delete':
      return `删除第 ${block} 段`;
    case 'rewrite_selection':
      return '改写选中内容';
    // 只切换横向页或纵向页，不改正文
    case 'page':
      return `将第 ${block} 段设为${landscape ? '横向' : '纵向'}页`;
    default:
      return '修改报告';
  }
}

/** 卡片标题：写入的内容带横向页标记时在标题后注明 */
export function describeDocCard(attrs: DocTagAttrs): string {
  const title = describeDocTag(attrs);
  return attrs.op !== 'page' && attrs.landscape === 'true' ? `${title}（横向页）` : title;
}

/* ========================= <wenshu> 文书填写协议 ========================= */

// 标签头：<wenshu 后接空白，属性值里的 > 不算标签头结束
const WENSHU_OPEN_RE = /<wenshu(?=\s)((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
const WENSHU_CLOSE_RE = /<\/wenshu\s*>/gi;
const HAS_WENSHU_RE = /<wenshu[\s/>]/i;
const FIELD_OPEN_RE = /<field(?=\s)((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
const FIELD_CLOSE_RE = /<\/field\s*>/gi;
const WENSHU_OPEN_PREFIX = '<wenshu';
/** 正文尾部可能是 "<wenshu" 前缀的最大长度（流式时先暂扣，避免聊天里闪现半截标签） */
export const WENSHU_PENDING_MAX = WENSHU_OPEN_PREFIX.length - 1;
/** 标签外紧邻的代码块围栏：模型偶尔把标签包在代码块里 */
const FENCE_LINE_RE = /^[ \t]*(`{3,}|~{3,})[^\n]*$/;
const FENCE_TAIL_RE = /(`{3,}|~{3,})[ \t]*$/;

/** 实体转义的标签（&lt;wenshu …&gt;）还原成真实标签，否则整段会被当成普通文字显示 */
function unescapeWenshuTags(content: string): string {
  if (!/&(?:lt|#60|#x3c);\/?(?:wenshu|field)(?=[\s/>])/i.test(content)) {
    return content;
  }
  return (
    content
      // 先还原 > 和属性引号，标签名后的前瞻才看得到 > 或空白
      .replace(/&(?:gt|#62|#x3e);/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&(?:lt|#60|#x3c);(\/?wenshu|\/?field)(?=[\s/>])/gi, '<$1')
  );
}

/** 正文里是否有文书标签（含实体转义的写法） */
function hasWenshuTag(content: string): boolean {
  return HAS_WENSHU_RE.test(content) || /&(?:lt|#60|#x3c);wenshu(?=[\s/>])/i.test(content);
}

function parseWenshuHeadAttrs(head: string, nameOnly: true): { name: string };
function parseWenshuHeadAttrs(
  head: string,
  nameOnly?: false
): { op: string; template: string; name: string };
function parseWenshuHeadAttrs(head: string, nameOnly?: boolean) {
  const attrs: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let match;
  while ((match = ATTR_RE.exec(head))) {
    attrs[match[1].toLowerCase()] = decodeAttrValue(match[2] ?? match[3] ?? match[4] ?? '');
  }
  if (nameOnly) {
    return { name: attrs.name || '' };
  }
  return {
    op: attrs.op || '',
    template: attrs.template || '',
    name: attrs.name || ''
  };
}

/**
 * 标签前紧邻的围栏并入标签段：返回普通文字的新结尾位置。
 * 三种写法：标签上方单独一行围栏；标签与围栏在同一行且围栏在行首；文字后面紧跟围栏再接标签。
 */
function trimFenceBefore(content: string, index: number): number {
  if (index === 0) return index;
  const lineStart = content.lastIndexOf('\n', index - 1) + 1;
  const before = content.slice(lineStart, index);
  // 标签在行首
  if (before === '') {
    const prevEnd = lineStart - 1;
    if (prevEnd <= 0) return index;
    const prevStart = content.lastIndexOf('\n', prevEnd - 1) + 1;
    return FENCE_LINE_RE.test(content.slice(prevStart, prevEnd)) ? prevStart : index;
  }
  // 同一行：只并入标签前紧挨着的围栏本身，前面的文字保留
  const tail = FENCE_TAIL_RE.exec(before);
  return tail ? index - tail[0].length : index;
}

/** 闭合标签后紧邻的围栏并入标签段：返回标签段的结束位置（围栏前的换行保留给后面的文字） */
function skipFenceAfter(content: string, index: number): number {
  const after = content.slice(index);
  // 同一行紧跟的围栏（后面可以是换行、结尾或同一行的文字；围栏后的空白留给后面的文字）
  const inline = /^[ \t]*(`{3,}|~{3,})/.exec(after);
  if (inline) return index + inline[0].length;
  // 下一行是围栏
  const nextLine = /^\r?\n[ \t]*(`{3,}|~{3,})[ \t]*(?=\r?\n|$)/.exec(after);
  return nextLine ? index + nextLine[0].length : index;
}

/**
 * 拆分正文中的 <wenshu> 标签。
 * 兼容单双引号与无引号的属性写法、代码块围栏、实体转义；没有闭合的尾部标签按未完成处理。
 * op 为空或不认识的标签也按文书段处理，由校验判为无效并在卡片上说明原因；
 * 按普通文字显示会把整篇文书连同标签打印出来。
 * 正文里没有文书标签时返回 null。
 */
export function splitWenshuSegments(content?: string | null): WenshuSegment[] | null {
  if (!content || typeof content !== 'string' || !hasWenshuTag(content)) {
    return null;
  }
  const source = unescapeWenshuTags(content);
  const segments: WenshuSegment[] = [];
  let cursor = 0;
  let found = false;
  WENSHU_OPEN_RE.lastIndex = 0;
  let match;
  while ((match = WENSHU_OPEN_RE.exec(source))) {
    const attrs = parseWenshuHeadAttrs(match[1]);
    const start = match.index;
    const headEnd = WENSHU_OPEN_RE.lastIndex;
    const textEnd = trimFenceBefore(source, start);
    if (textEnd > cursor) {
      segments.push({ type: 'text', content: source.slice(cursor, textEnd) });
    }
    found = true;
    let body: string;
    let isComplete: boolean;
    let end: number;
    if (/\/\s*>$/.test(match[0])) {
      body = '';
      isComplete = true;
      end = headEnd;
    } else {
      WENSHU_CLOSE_RE.lastIndex = headEnd;
      const close = WENSHU_CLOSE_RE.exec(source);
      if (!close) {
        // 未闭合：仍在流式输出，或输出被中断
        segments.push({
          type: 'wenshu',
          wenshu: {
            ...attrs,
            body: source.slice(headEnd),
            isComplete: false,
            raw: source.slice(start)
          }
        });
        return segments;
      }
      body = source.slice(headEnd, close.index);
      isComplete = true;
      end = WENSHU_CLOSE_RE.lastIndex;
    }
    segments.push({
      type: 'wenshu',
      wenshu: {
        ...attrs,
        body,
        isComplete,
        raw: source.slice(start, end)
      }
    });
    cursor = skipFenceAfter(source, end);
  }
  if (!found) return null;
  if (cursor < source.length) {
    segments.push({ type: 'text', content: source.slice(cursor) });
  }
  return segments;
}

/**
 * 正文尾部是否是 "<wenshu" 的前缀（标签头还在输出）。返回暂扣的字符数。
 * 与 "field" 无关：field 在标签体内，不会出现在标签外的正文里。
 */
export function pendingWenshuPrefixLength(text?: string | null): number {
  const tail = String(text || '').slice(-WENSHU_PENDING_MAX);
  for (let len = tail.length; len >= 1; len--) {
    if (WENSHU_OPEN_PREFIX.startsWith(tail.slice(-len))) return len;
  }
  return 0;
}

/**
 * 提取标签体里已闭合的字段，按出现顺序返回；尾部未闭合的 field 忽略。
 */
export function parseWenshuFields(body?: string | null): Array<{ name: string; value: string }> {
  if (!body) return [];
  const source = unescapeWenshuTags(body);
  const fields: Array<{ name: string; value: string }> = [];
  FIELD_OPEN_RE.lastIndex = 0;
  let match;
  while ((match = FIELD_OPEN_RE.exec(source))) {
    const attrs = parseWenshuHeadAttrs(match[1], true);
    const headEnd = FIELD_OPEN_RE.lastIndex;
    const selfClosing = /\/\s*>$/.test(match[0]);
    let value = '';
    let next = headEnd;
    if (!selfClosing) {
      FIELD_CLOSE_RE.lastIndex = headEnd;
      const close = FIELD_CLOSE_RE.exec(source);
      if (!close) break;
      value = source.slice(headEnd, close.index);
      next = FIELD_CLOSE_RE.lastIndex;
    }
    fields.push({ name: attrs.name, value: value.trim() });
    FIELD_OPEN_RE.lastIndex = next;
  }
  return fields.filter((field) => field.name);
}

/**
 * 去掉标签体里的 field 标签：已闭合的替换为值，自闭合的去掉，尾部未闭合的保留。
 * 与 parseWenshuFields 的遍历逻辑一致，属性值里的 > 不会截断。
 * keepValue 为 false 时去掉整个 field（连值一起）。
 */
export function stripFieldTags(body?: string | null, { keepValue = true } = {}): string {
  if (!body) return '';
  const source = unescapeWenshuTags(body);
  let result = '';
  let cursor = 0;
  FIELD_OPEN_RE.lastIndex = 0;
  let match;
  while ((match = FIELD_OPEN_RE.exec(source))) {
    const headEnd = FIELD_OPEN_RE.lastIndex;
    const selfClosing = /\/\s*>$/.test(match[0]);
    // 标签前的普通文字
    result += source.slice(cursor, match.index);
    if (selfClosing) {
      cursor = headEnd;
      continue;
    }
    FIELD_CLOSE_RE.lastIndex = headEnd;
    const close = FIELD_CLOSE_RE.exec(source);
    if (!close) {
      // 尾部未闭合：保留剩余原文
      result += source.slice(match.index);
      return result;
    }
    if (keepValue) result += source.slice(headEnd, close.index);
    cursor = FIELD_CLOSE_RE.lastIndex;
  }
  result += source.slice(cursor);
  return result;
}

/** 去掉正文中的 <wenshu> 标签（含未闭合的尾部标签），只保留普通文字 */
export function stripWenshuTags(content?: string | null): string {
  const segments = splitWenshuSegments(content);
  if (!segments) return content || '';
  return segments
    .filter((segment): segment is { type: 'text'; content: string } => segment.type === 'text')
    .map((segment) => segment.content)
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* ========================= 组合 ========================= */

/**
 * 拆分正文中的全部协议标签（<wenshu> 与 <doc>），返回文字/卡片片段。
 * 正文里没有任何协议标签时返回 null。
 */
export function splitFlowSegments(content?: string | null): FlowSegment[] | null {
  if (!content || typeof content !== 'string') return null;
  const wenshuSegments = splitWenshuSegments(content);
  if (!wenshuSegments) {
    return splitDocSegments(content);
  }
  const result: FlowSegment[] = [];
  wenshuSegments.forEach((segment) => {
    if (segment.type === 'wenshu') {
      result.push(segment);
      return;
    }
    const docSegments = splitDocSegments(segment.content);
    if (!docSegments) {
      if (segment.content) result.push(segment);
      return;
    }
    result.push(...docSegments);
  });
  return result;
}

/**
 * 去掉正文中的所有协议标签（<doc> 与 <wenshu>），只保留普通文字。
 * 复制、朗读、预览、反馈等只需要纯文字的出口统一用它。
 */
export function stripFlowTags(content?: string | null): string {
  return stripWenshuTags(stripDocTags(content));
}
