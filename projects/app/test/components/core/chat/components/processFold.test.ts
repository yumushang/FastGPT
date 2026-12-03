import { describe, it, expect } from 'vitest';
import {
  splitProcessAndAnswer,
  countProcessTools,
  hasVisibleAnswer,
  hasPendingConfirm
} from '@/components/core/chat/components/processFold';
import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';

const tool = (name = 'T', response = 'r'): AIChatItemValueItemType => ({
  tools: [{ id: 't1', toolName: name, toolAvatar: '', params: '{}', response, functionName: 't' }]
});

describe('splitProcessAndAnswer', () => {
  it('pure text → no fold', () => {
    expect(splitProcessAndAnswer([{ text: { content: '答' } }])).toBe(0);
  });

  it('empty array → no fold', () => {
    expect(splitProcessAndAnswer([])).toBe(0);
  });

  it('reasoning + tool + text → process prefix 2', () => {
    const values: AIChatItemValueItemType[] = [
      { reasoning: { content: '想' } },
      tool(),
      { text: { content: '答' } }
    ];
    expect(splitProcessAndAnswer(values)).toBe(2);
  });

  it('intermediate text before last tool goes to process', () => {
    const values: AIChatItemValueItemType[] = [
      { text: { content: '中间' } },
      tool(),
      { text: { content: '最终' } }
    ];
    expect(splitProcessAndAnswer(values)).toBe(2);
  });

  it('merged {reasoning,text} is body, not anchor', () => {
    const values: AIChatItemValueItemType[] = [
      tool(),
      { reasoning: { content: '想' }, text: { content: '答' } }
    ];
    expect(splitProcessAndAnswer(values)).toBe(1);
  });

  it('explicit trailing isFinal wins over position', () => {
    const values: AIChatItemValueItemType[] = [
      { text: { content: '过程' } },
      tool(),
      { text: { content: '答', isFinal: true } }
    ];
    expect(splitProcessAndAnswer(values)).toBe(2);
  });

  it('explicit isFinal works when tools stripped (share history)', () => {
    const values: AIChatItemValueItemType[] = [
      { text: { content: '过程' } },
      { text: { content: '答', isFinal: true } }
    ];
    expect(splitProcessAndAnswer(values)).toBe(1);
  });

  it('interactive group → no fold', () => {
    expect(splitProcessAndAnswer([{ interactive: { type: 'userSelect' } as any }])).toBe(0);
  });

  it('stepId / plan / stepTitle guard → no fold', () => {
    expect(splitProcessAndAnswer([tool(), { stepId: 's1', text: { content: '答' } }])).toBe(0);
    expect(splitProcessAndAnswer([tool(), { plan: { task: 'x', steps: [] } as any }])).toBe(0);
  });

  it('record ends with anchor → body empty, processLen still splits', () => {
    const values: AIChatItemValueItemType[] = [{ text: { content: '答' } }, tool()];
    expect(splitProcessAndAnswer(values)).toBe(2);
    expect(hasVisibleAnswer(values, 2)).toBe(false);
  });

  it('empty text placeholder alone → no fold', () => {
    expect(splitProcessAndAnswer([{ text: { content: '' } }])).toBe(0);
  });
});

describe('countProcessTools / hasVisibleAnswer / hasPendingConfirm', () => {
  it('counts tools in process prefix only', () => {
    const values: AIChatItemValueItemType[] = [tool(), tool(), { text: { content: '答' } }];
    expect(countProcessTools(values, 2)).toBe(2);
  });

  it('hasVisibleAnswer detects trailing text', () => {
    const values: AIChatItemValueItemType[] = [tool(), { text: { content: '答' } }];
    expect(hasVisibleAnswer(values, 1)).toBe(true);
    expect(hasVisibleAnswer(values, 2)).toBe(false);
  });

  it('hasPendingConfirm detects waiting confirm tool', () => {
    const waiting: AIChatItemValueItemType[] = [
      tool('user_confirm', '等待用户确认：xxx'),
      { text: { content: '' } }
    ];
    expect(hasPendingConfirm(waiting, 1)).toBe(true);
    const done: AIChatItemValueItemType[] = [tool('user_confirm', '已确认答案')];
    expect(hasPendingConfirm(done, 1)).toBe(false);
  });
});
