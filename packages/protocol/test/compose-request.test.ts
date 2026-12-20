// 04 §3.4-a (2026-12-16) — `compose:start.request` and `compose:done.request_applied`.
//
// The wire half only. What the relay does with a request (prompt, guard,
// echo) is pinned in `apps/server-core/test/compose-request.test.ts`.
//
// 🔴 The opposite stance to `focus-category.test.ts`, deliberately: a malformed
// focus_category is ignored, a malformed request makes the frame invalid,
// because organizing by a dropped or truncated request would replace the
// person's text with a rewrite of a sentence they never said (04 §3.4-a).

import { describe, expect, it } from 'vitest';
import type { AnyZodObject } from 'zod';
import { COMPOSE_REQUEST_MAX_CHARS, ComposeDoneSchema, ComposeStartSchema, safeParseEvent } from '../src/index';

const base = { task: 'organize' as const, source_text: 'we meet on friday at 3 and then go to the airport' };

describe('compose:start.request', () => {
  it('a request round-trips verbatim (zod parse keeps the exact string)', () => {
    for (const request of ['make it shorter', '语气客气一点', '改成三点', 'Mach es kürzer', '  padded  ']) {
      const r = safeParseEvent('compose:start', { ...base, request });
      expect(r.success, request).toBe(true);
      if (!r.success) continue;
      expect((r.data as Record<string, unknown>).request).toBe(request);
    }
  });

  it('absent stays absent', () => {
    const r = ComposeStartSchema.safeParse(base);
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect('request' in r.data).toBe(false);
  });

  it(`exactly ${COMPOSE_REQUEST_MAX_CHARS} code points is accepted, counted as code points not UTF-16 units`, () => {
    expect(COMPOSE_REQUEST_MAX_CHARS).toBe(500);
    const han = '短'.repeat(COMPOSE_REQUEST_MAX_CHARS);
    expect(ComposeStartSchema.safeParse({ ...base, request: han }).success).toBe(true);
    // 500 emoji are 1000 UTF-16 units: still 500 characters to a person.
    const emoji = '😀'.repeat(COMPOSE_REQUEST_MAX_CHARS);
    expect(emoji.length).toBe(1000);
    expect(ComposeStartSchema.safeParse({ ...base, request: emoji }).success).toBe(true);
  });

  it('non-string or >500 code-point request refuses the whole frame on every task (organize, translate, draft_polish)', () => {
    const tasks = [
      { task: 'organize' as const, source_text: 'we meet on friday' },
      { task: 'translate' as const, source_text: '你好', target_lang: 'en' },
      { task: 'draft_polish' as const, source_text: 'hello' },
    ];
    for (const frame of tasks) {
      for (const request of [null, 42, { text: 'shorter' }, 'a'.repeat(COMPOSE_REQUEST_MAX_CHARS + 1), '😀'.repeat(COMPOSE_REQUEST_MAX_CHARS + 1), ' '.repeat(COMPOSE_REQUEST_MAX_CHARS + 1), 'a'.repeat(5_000_000)]) {
        expect(safeParseEvent('compose:start', { ...frame, request }).success, `${frame.task}:${typeof request}`).toBe(false);
      }
      const blankOk = safeParseEvent('compose:start', { ...frame, request: '   ' });
      expect(blankOk.success).toBe(true);
    }
  });

  it('a relay without the field strips it silently and still accepts the frame (why request_applied exists)', () => {
    const old = (ComposeStartSchema as AnyZodObject).omit({ request: true });
    const r = old.safeParse({ ...base, request: 'make it shorter' });
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect('request' in r.data).toBe(false);
  });
});

describe('compose:done.request_applied', () => {
  it('true round-trips; absent stays absent', () => {
    const on = ComposeDoneSchema.safeParse({ output_text: 'x', task: 'organize', request_applied: true });
    expect(on.success).toBe(true);
    if (on.success) expect(on.data.request_applied).toBe(true);
    const off = ComposeDoneSchema.safeParse({ output_text: 'x', task: 'organize' });
    expect(off.success).toBe(true);
    if (off.success) expect('request_applied' in off.data).toBe(false);
  });

  it('false is not a value the relay can send (the field only ever says yes)', () => {
    expect(ComposeDoneSchema.safeParse({ output_text: 'x', request_applied: false }).success).toBe(false);
  });
});
