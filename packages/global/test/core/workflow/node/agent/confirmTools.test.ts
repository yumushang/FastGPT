import { describe, expect, it } from 'vitest';
import {
  CONFIRM_EMPTY_RESPONSE,
  CONFIRM_SKIP_RESPONSE,
  getConfirmToolResponseText
} from '@fastgpt/global/core/workflow/node/agent/confirmTools';

describe('getConfirmToolResponseText', () => {
  it('formats a single answer as pretty JSON', () => {
    expect(getConfirmToolResponseText({ q0: '业务口径' })).toBe(
      JSON.stringify({ q0: '业务口径' }, null, 2)
    );
  });

  it('formats multi-question answers (string + array)', () => {
    const answers = { q0: '业务口径', q1: ['A', 'B'] };
    expect(getConfirmToolResponseText(answers)).toBe(JSON.stringify(answers, null, 2));
  });

  it('returns skip notice when skip is true', () => {
    expect(getConfirmToolResponseText({ skip: true })).toBe(CONFIRM_SKIP_RESPONSE);
  });

  it('skip takes precedence over present answers', () => {
    expect(getConfirmToolResponseText({ skip: true, q0: 'X' })).toBe(CONFIRM_SKIP_RESPONSE);
  });

  it('returns empty notice for empty object', () => {
    expect(getConfirmToolResponseText({})).toBe(CONFIRM_EMPTY_RESPONSE);
  });

  it('returns empty notice for blank string / empty array values', () => {
    expect(getConfirmToolResponseText({ q0: '', q1: [] })).toBe(CONFIRM_EMPTY_RESPONSE);
    expect(getConfirmToolResponseText({ q0: null, q1: undefined })).toBe(CONFIRM_EMPTY_RESPONSE);
  });

  it('normalizes non-object input to empty notice', () => {
    expect(getConfirmToolResponseText('业务口径')).toBe(CONFIRM_EMPTY_RESPONSE);
    expect(getConfirmToolResponseText(null)).toBe(CONFIRM_EMPTY_RESPONSE);
    expect(getConfirmToolResponseText(undefined)).toBe(CONFIRM_EMPTY_RESPONSE);
  });
});
