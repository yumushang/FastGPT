import { describe, expect, it, vi } from 'vitest';
import { dispatchAnswer } from '@fastgpt/service/core/workflow/dispatch/tools/answer';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';

describe('dispatchAnswer blank-line separator', () => {
  it('prefixes two newlines for segment separation and counts tracker', () => {
    const push = vi.fn();
    const tracker = { count: 0 };
    const res: any = dispatchAnswer({
      workflowStreamResponse: push,
      streamTracker: tracker,
      params: { text: '正文' }
    } as any);
    expect(res.data.answerText).toBe('\n\n正文');
    expect(res[DispatchNodeResponseKeyEnum.nodeResponse].textOutput).toBe('正文');
    expect(push).toHaveBeenCalledWith(expect.objectContaining({ event: 'fastAnswer' }));
    expect(push.mock.calls[0][0].data.choices[0].delta.content).toBe('\n\n正文');
    expect(push.mock.calls[0][0].data.choices[0].delta.isFinal).toBe(true);
    expect(tracker.count).toBe(1);
  });

  it('no tracker / no stream: still returns prefixed text without push', () => {
    const res: any = dispatchAnswer({ params: { text: 'X' } } as any);
    expect(res.data.answerText).toBe('\n\nX');
  });
});
