import z from 'zod';
import type { ChatCompletionTool } from '../../../ai/llm/type';

export const CONFIRM_TOOL_NAME = 'user_confirm';

export const ConfirmOptionSchema = z.union([
  z.string(),
  z.object({ label: z.string().min(1), description: z.string().optional() })
]);

export const ConfirmQuestionSchema = z.object({
  question: z.string().min(1),
  detail: z.string().optional(),
  options: z.array(ConfirmOptionSchema).optional(),
  multiple: z.boolean().optional()
});

export const ConfirmToolSchema = z.object({
  questions: z.array(ConfirmQuestionSchema).min(1).max(5)
});

export type ConfirmQuestionType = z.infer<typeof ConfirmQuestionSchema>;
export type ConfirmOptionType = { label: string; description?: string };

export const normalizeConfirm = (
  questions: ConfirmQuestionType[]
): { question: string; detail?: string; options: ConfirmOptionType[]; multiple: boolean }[] =>
  questions
    .map((q) => {
      const options = (q.options ?? [])
        .map((o) =>
          typeof o === 'string'
            ? { label: o.trim() }
            : { label: o.label.trim(), description: o.description?.trim() || undefined }
        )
        .filter((o) => o.label);
      const seen = new Set<string>();
      const detail = q.detail?.trim();
      return {
        question: q.question.trim(),
        detail: detail || undefined,
        options: options.filter((o) => (seen.has(o.label) ? false : (seen.add(o.label), true))),
        multiple: q.multiple === true
      };
    })
    .filter((q) => q.question);

export const confirmToolsMap = {
  [CONFIRM_TOOL_NAME]: {
    name: {
      'zh-CN': '人工确认',
      'zh-Hant': '人工確認',
      en: 'UserConfirm'
    },
    avatar: 'core/workflow/template/userSelect',
    toolDescription:
      'Ask the user to confirm or choose. Use when a decision, approval or preference is required from the user.'
  }
};

export const CONFIRM_SKIP_RESPONSE = '用户跳过本次确认，请按默认策略继续执行。';
export const CONFIRM_EMPTY_RESPONSE = '用户未提供有效答案，请重新询问或按默认策略继续。';

// resume 回流与持久化回写共用，保证模型当次所见与后续历史还原的 tool 结果一致
export const getConfirmToolResponseText = (answers: unknown): string => {
  const obj = answers && typeof answers === 'object' ? (answers as Record<string, unknown>) : {};
  if (obj.skip === true) return CONFIRM_SKIP_RESPONSE;
  const hasAnswer = Object.values(obj).some((v) =>
    Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== ''
  );
  if (!hasAnswer) return CONFIRM_EMPTY_RESPONSE;
  return JSON.stringify(obj, null, 2);
};

export const CONFIRM_TOOL: ChatCompletionTool = {
  type: 'function',
  function: {
    name: CONFIRM_TOOL_NAME,
    description:
      'Ask the user one or more confirmation questions and WAIT for their answers. Call this when you need a user decision, approval, or choice before proceeding (e.g. confirm an action, pick among alternatives). Questions render as a docked card with flat numbered options (single choice), inline checkboxes (multiple choice), or a free-text input when no options are given; users may also type a custom answer or skip. Do NOT use it for pure information questions you can answer yourself. Do NOT call it in parallel with other tools. The tool result contains the user answers keyed by question index, or a skip notice. Formatting rules: write each `question` as one short sentence (about 40 characters or fewer) ending with a question mark; move scope, context, outlines or examples into the optional `detail` field (multi-line allowed) instead of stuffing them into `question`; keep option labels short and attach a short one-line `description` to an option when its label alone is ambiguous.',
    parameters: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          description: '1-5 questions to ask the user in one confirmation.',
          items: {
            type: 'object',
            properties: {
              question: {
                type: 'string',
                description: 'Short single-sentence question ending with a question mark.'
              },
              detail: {
                type: 'string',
                description:
                  'Optional supporting context displayed under the question: scope, ranges, outlines, examples. Multi-line allowed; it does not affect the answer format.'
              },
              options: {
                type: 'array',
                items: {
                  anyOf: [
                    { type: 'string' },
                    {
                      type: 'object',
                      properties: {
                        label: { type: 'string' },
                        description: { type: 'string' }
                      },
                      required: ['label']
                    }
                  ]
                },
                description:
                  'Choices as plain strings or {label, description} objects. Omit or leave empty for a free-text question.'
              },
              multiple: {
                type: 'boolean',
                description: 'true = allow selecting multiple options (checkboxes).'
              }
            },
            required: ['question']
          }
        }
      },
      required: ['questions']
    }
  }
};
