import { resolveSelection } from '../../../../chat/document/selection';
import type { ChatDispatchProps } from '@fastgpt/global/core/workflow/runtime/type';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import * as documentController from '../../../../chat/document/controller';
import type { DocumentDraftPayload } from '../../type';

type Fields = Record<string, string | number>;
type Reader = Generator<void, void, string>;

// Only the registered write schemas are accepted. Resume at the exact code unit across chunks.
function* decode(root: Fields, ops: Fields[], edit: boolean, rewrite: boolean): Reader {
  let c: string = yield;
  function* space(): Reader {
    while (/^[ \t\r\n]$/.test(c)) c = yield;
  }
  function* take(expected: string): Reader {
    if (c !== expected) throw Error();
    c = yield;
    yield* space();
  }
  function* string(add: (s: string) => void): Reader {
    if (c !== '"') throw Error();
    let high = '';
    while (true) {
      c = yield;
      if (c === '"') break;
      let ch = c;
      if (c === '\\') {
        let escape: string = yield;
        if (escape === 'u') for (let i = 0; i < 4; i++) escape += yield;
        ch = JSON.parse('"\\' + escape + '"');
      } else if (c < ' ') throw Error();
      if (high) {
        if (!/[\uDC00-\uDFFF]/.test(ch)) throw Error();
        add(high + ch);
        high = '';
      } else if (/[\uD800-\uDBFF]/.test(ch)) high = ch;
      else if (/[\uDC00-\uDFFF]/.test(ch)) throw Error();
      else add(ch);
    }
    if (high) throw Error();
    c = yield;
    yield* space();
  }
  function* object(fields: Fields): Reader {
    yield* take('{');
    const allowed =
      fields !== root
        ? ['action', 'blockId', 'markdown', 'newContent', 'oldContent']
        : edit
          ? ['docId', 'expectedVersion', 'ops']
          : rewrite
            ? ['markdown']
            : ['title', 'markdown'];
    const seen = new Set<string>();
    while (true) {
      let key = '';
      yield* string((s) => {
        key += s;
      });
      if (!allowed.includes(key) || seen.has(key)) throw Error();
      seen.add(key);
      yield* take(':');
      if (key === 'ops') {
        yield* take('[');
        while (true) {
          if (ops.length >= 100) throw Error();
          const op: Fields = {};
          ops.push(op);
          yield* object(op);
          if (c !== ',') break;
          yield* take(',');
        }
        yield* take(']');
      } else if (key === 'expectedVersion' || key === 'blockId') {
        let raw = '';
        while (/[0-9]/.test(c)) {
          raw += c;
          c = yield;
        }
        const n = JSON.parse(raw);
        if (!Number.isSafeInteger(n)) throw Error();
        fields[key] = n;
        yield* space();
      } else {
        let value = '';
        const body = key === 'markdown' || key === 'newContent';
        yield* string((s) => {
          if (key === 'oldContent') return;
          if (body) fields[key] = String(fields[key] ?? '') + s;
          else {
            value += s;
            if (value.length > 200) throw Error();
          }
        });
        if (!body && key !== 'oldContent') fields[key] = value;
      }
      if (c !== ',') break;
      yield* take(',');
    }
    yield* take('}');
  }
  yield* space();
  yield* object(root);
  throw Error();
}

function draft(props: ChatDispatchProps, id: string, edit: boolean) {
  const target = props.documentContext;
  const selection = target?.selection;
  const { runningAppInfo, uid, chatId, workflowStreamResponse } = props;
  const scope = {
    teamId: runningAppInfo.teamId,
    appId: runningAppInfo.id,
    uid: uid!,
    chatId: chatId!
  };
  const root: Fields = {},
    ops: Fields[] = [];
  const parser = decode(root, ops, edit, !!selection);
  parser.next();
  let seq = 0,
    closed = false,
    size = 0,
    title: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let authorization: Promise<void> | undefined;
  let blocks: Set<number> | undefined;
  const sent = new Set<number>();
  const emit = (data: DocumentDraftPayload) =>
    workflowStreamResponse?.({ event: SseResponseEventEnum.documentDraft, data });
  const saved = () => {
    closed = true;
    clearTimeout(timer);
  };
  const fail = () => {
    if (closed) return;
    saved();
    if (seq) {
      try {
        emit({ draftId: id, seq: ++seq, phase: 'failed' });
      } catch {
        /* disconnected */
      }
    }
  };
  const flush = () => {
    if (closed) return;
    if (props.checkIsStopping?.()) return fail();
    const rows = edit ? ops : [root];
    rows.forEach((op, opIndex) => {
      const action = edit ? op.action : 'create';
      if (
        action !== 'create' &&
        action !== 'insert' &&
        action !== 'replace' &&
        action !== 'replace_text' &&
        action !== 'delete'
      )
        return;
      const blockId = op.blockId;
      if (
        edit &&
        (action === 'create' ||
          typeof blockId !== 'number' ||
          (!(action === 'insert' && blockId === 0) && !blocks?.has(blockId)))
      )
        return;
      const key = action === 'replace_text' ? 'newContent' : 'markdown';
      const text = action === 'delete' ? '' : String(op[key] ?? '');
      const nextTitle = typeof root.title === 'string' ? root.title.trim() : undefined;
      if (
        !text &&
        !(action === 'delete' && !sent.has(opIndex)) &&
        !(seq && nextTitle && title !== nextTitle)
      )
        return;
      title = nextTitle;
      sent.add(opIndex);
      op[key] = '';
      emit({
        draftId: id,
        seq: ++seq,
        phase: 'delta',
        action: selection ? 'rewrite_selection' : action,
        ...(selection && {
          docId: target.docId,
          baseVersion: target.version,
          blockId: selection.startBlockId
        }),
        text,
        opIndex,
        ...(title && { title }),
        ...(edit && {
          docId: String(root.docId),
          baseVersion: Number(root.expectedVersion),
          blockId: Number(blockId)
        })
      });
    });
  };
  const authorize = async () => {
    if (selection) {
      if (!target.docId) throw Error();
      resolveSelection(await documentController.getDocument(scope, target.docId), target);
      return;
    }
    if (!edit) {
      await documentController.resolveScope(scope);
      return;
    }
    const doc = await documentController.getDocument(scope, String(root.docId));
    if (doc.version !== root.expectedVersion || doc.docId !== root.docId) throw Error();
    blocks = new Set(doc.blocks.map((b) => b.blockId));
  };
  const push = (chunk: string) => {
    if (closed || !chunk) return;
    try {
      size += chunk.length;
      if (size > 2_000_000) return fail();
      for (let i = 0; i < chunk.length; i++) parser.next(chunk[i]);
      if (
        edit &&
        !(
          typeof root.docId === 'string' &&
          /^[\w-]{1,128}$/.test(root.docId) &&
          root.expectedVersion
        )
      ) {
        if (size > 65536) fail();
        return;
      }
      authorization ??= authorize().catch(fail);
      if (!timer)
        timer = setTimeout(() => {
          timer = undefined;
          void authorization?.then(flush).catch(fail);
        }, 50);
    } catch {
      fail();
    }
  };
  return {
    push,
    fail,
    async finish() {
      clearTimeout(timer);
      // A handle is returned whenever a preview may have been sent, so the formal
      // update can be linked and marked saved; otherwise the draft is simply closed.
      const handle = { id, saved, fail };
      if (!authorization || closed) return handle;
      await authorization.then(flush).catch(fail);
      return handle;
    }
  };
}

export function createDocumentDrafts(props: ChatDispatchProps) {
  if (
    !props.documentContext?.enabled ||
    !props.stream ||
    !props.workflowStreamResponse ||
    !props.chatId ||
    !props.uid ||
    !props.responseChatItemId
  )
    return;
  const calls = new Map<string, { name: string; state: ReturnType<typeof draft> }>();
  return {
    start(callId: string, name: string, first: string) {
      if (
        !callId ||
        (props.documentContext?.selection
          ? name !== 'doc_rewrite_selection'
          : name !== 'doc_create' && name !== 'doc_edit')
      )
        return;
      calls.get(callId)?.state.fail();
      const state = draft(
        props,
        JSON.stringify([props.responseChatItemId, callId]),
        name === 'doc_edit'
      );
      calls.set(callId, { name, state });
      // request.ts supplies the initial arguments here, then only params in append.
      state.push(first);
    },
    append(callId: string, params: string) {
      calls.get(callId)?.state.push(params);
    },
    finish(callId: string, name: string) {
      const call = calls.get(callId);
      calls.delete(callId);
      if (!call) return Promise.resolve(undefined);
      if (call.name === name) return call.state.finish();
      call.state.fail();
      return Promise.resolve(undefined);
    },
    close() {
      calls.forEach(({ state }) => state.fail());
      calls.clear();
    }
  };
}
