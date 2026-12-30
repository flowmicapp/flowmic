// 04 §3.4-b (2026-12-29) — `trial_limit` on `compose:error`.
//
// The wire half: the three values survive the parse, and anything else reads as "no
// such field" while the frame itself still arrives. It ends a run, so a frame lost over
// a value from a later relay would leave the row waiting for its watchdog.
// Which rule sends which value: apps/server-core/test/trial-compose-cap.test.ts.
//
// REVERSE CONTROL: without `.catch(undefined)` in protocol-schemas-compose.ts the
// unknown values red (the frame refused); without the field the three known ones red.

import { describe, expect, it } from 'vitest';
import { safeParseEvent, TRIAL_LIMITS } from '../src/index';

const base = { code: 'QUOTA_EXCEEDED', message: 'trial limit: length', request_id: 'r-1' };

describe('compose:error.trial_limit', () => {
  it('is one of three', () => { expect(TRIAL_LIMITS).toEqual(['text_too_long', 'visitor_spent', 'day_spent']); });

  it.each(TRIAL_LIMITS)('%s survives the parse', (trial_limit) => {
    const r = safeParseEvent('compose:error', { ...base, trial_limit });
    expect(r.success && r.data).toEqual({ ...base, trial_limit });
  });

  it.each([['a later value', 'hour_spent'], ['an empty string', ''], ['null', null], ['a number', 1], ['an object', { is: 'day_spent' }]])(
    '%s: the frame arrives and says nothing about a limit', (_label, value) => {
      const r = safeParseEvent('compose:error', { ...base, trial_limit: value });
      expect(r.success).toBe(true);
      expect(r.success && (r.data as { trial_limit?: unknown }).trial_limit).toBeUndefined();
    });

  it('stays absent when it was absent', () => {
    const r = safeParseEvent('compose:error', base);
    expect(r.success && Object.keys(r.data as object)).toEqual(Object.keys(base));
  });
});
