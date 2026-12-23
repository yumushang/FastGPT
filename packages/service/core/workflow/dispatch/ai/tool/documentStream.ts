import { ZodError } from 'zod';

export type DocTagAttrs = {
  op: 'create' | 'replace' | 'insert' | 'delete' | 'rewrite_selection';
  title?: string;
  block?: number;
  after?: number | 'end';
  version?: number;
  doc?: string;
};

export type DocStreamEvent =
  | { type: 'text'; text: string } // 应外发给用户的可见文本
  | { type: 'open'; index: number; attrs: DocTagAttrs }
  | { type: 'body'; index: number; text: string } // 标签体增量（不外发）
  | { type: 'close'; index: number }
  | { type: 'invalid'; text: string } // 判定不是标签，按可见文本原样回放
  | { type: 'unclosed'; index: number };

const DOC_OPS: DocTagAttrs['op'][] = ['create', 'replace', 'insert', 'delete', 'rewrite_selection'];
const OPEN = '<doc';
const CLOSE = '</doc';
/** TEXT/BODY 态需保留待定的最长尾部（`</do` 等） */
const MAX_PENDING = CLOSE.length - 1;
const MAX_HEAD_LENGTH = 1024;

export const UNCLOSED_DOCUMENT_NOTICE = '[文档写入中断：输出未完成，正文未保存]';
export const DEFAULT_DOCUMENT_FAILED_NOTICE = '[文档写入失败：正文未保存]';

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
    case 'delete': {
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
  options: { includeComments?: boolean } = {}
): string {
  content = normalizeWrappedTagText(content);
  let out = '';
  let pos = 0;
  let tagIndex = 0;

  const replacementOf = (index: number): string => {
    const r = replacements[index];
    if (!r) return DEFAULT_DOCUMENT_FAILED_NOTICE;
    if ('error' in r) return r.error;
    const comment = options.includeComments === false ? '' : r.comment?.trim();
    return comment ? `${r.receipt}\n\n${comment}` : r.receipt;
  };

  while (true) {
    const start = findOpen(content, pos);
    if (start === -1) return out + content.slice(pos);

    const headEnd = findHeadEnd(content, start + OPEN.length);
    if (headEnd === -1) {
      return out + content.slice(pos, start) + UNCLOSED_DOCUMENT_NOTICE;
    }
    const head = content.slice(start + OPEN.length, headEnd);
    const parsed = parseDocOpenTag(head);
    if ('error' in parsed) {
      // 属性非法：不是有效标签，按普通文本保留，继续向后找
      out += content.slice(pos, headEnd + 1);
      pos = headEnd + 1;
      continue;
    }
    const selfClosing = /\/\s*$/.test(head.trimEnd());
    const closeIdx = selfClosing ? -1 : findClose(content, headEnd + 1);
    if (!selfClosing && closeIdx === -1) {
      return out + content.slice(pos, start) + UNCLOSED_DOCUMENT_NOTICE;
    }
    const extraLt = start > pos && content[start - 1] === '<' ? 1 : 0;
    out += content.slice(pos, start - extraLt) + replacementOf(tagIndex);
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

/** 把写入异常转成给模型/用户看的简短中文说明 */
export function describeDocumentError(error: unknown): string {
  if (error instanceof ZodError || (error as { name?: string } | null)?.name === 'ZodError') {
    const issues: Array<{ path: PropertyKey[] }> = (error as ZodError).issues ?? [];
    const fields = Array.from(
      new Set(issues.map((i) => i.path.map(String).join('.')).filter(Boolean))
    );
    return fields.length ? `文档写入参数错误：${fields.join('、')}` : '文档写入参数错误';
  }

  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';

  if (/版本冲突|version conflict/i.test(message)) return '版本冲突，请重新读取大纲后再改';
  if (/段落不存在|块不存在|block not found|目标段落/i.test(message)) {
    return '目标段落不存在，请重新读取大纲';
  }
  if (/选区/.test(message)) return '缺少选区或选区已失效，请重新选择文字';
  if (/无权访问|权限|身份无效/.test(message)) return '没有该文档的写入权限';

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
          events.push({ type: 'open', index: curIndex, attrs: parsed.attrs });
          if (/\/\s*$/.test(headText.trimEnd())) {
            // 自闭合标签（常见于 delete）：立即按空正文闭合
            events.push({ type: 'close', index: curIndex });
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
        events.push({ type: 'close', index: curIndex });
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
    tags
  };
}
