// 04 §3.3-c (2026-12-11) — `focus_category` on `audio:start` and `compose:start`.
//
// The wire half only: whatever the speaker sends, the frame still parses, and a
// present key survives the parse so the relay can tell "declared" from "absent".
// What the relay does with the value is pinned in
// `apps/server-core/test/focus-category-stt.test.ts` and
// `apps/server-core/test/focus-category-compose.test.ts`.

import { describe, expect, it } from 'vitest';
import type { AnyZodObject } from 'zod';
import { AudioStartSchema, ComposeStartSchema } from '../src/index';

const baseAudio = {
  sample_rate: 16_000 as const,
  channels: 1 as const,
  encoding: 'pcm_s16le' as const,
  mode: 'realtime' as const,
  source_lang: 'en',
};
const baseCompose = { task: 'organize' as const, source_text: 'hello there' };

const VALUES: ReadonlyArray<[string, unknown]> = [
  ['coding', 'coding'],
  ['email', 'email'],
  ['chat', 'chat'],
  ['other', 'other'],
  ['an unknown string', 'banana'],
  ['an empty string', ''],
  ['a number', 42],
  ['null', null],
  ['an object', { category: 'coding' }],
];

describe.each([
  ['audio:start', AudioStartSchema, baseAudio],
  ['compose:start', ComposeStartSchema, baseCompose],
] as const)('%s.focus_category', (_name, schema, base) => {
  it.each(VALUES)('%s: the frame parses and non-category values sanitize to other', (_label, value) => {
    const r = schema.safeParse({ ...base, focus_category: value });
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect('focus_category' in r.data).toBe(true);
    const expected = value === 'coding' || value === 'email' || value === 'chat' ? value : 'other';
    expect((r.data as Record<string, unknown>).focus_category).toBe(expected);
  });

  it('oversized object in focus_category is sanitized to other', () => {
    const r = schema.safeParse({ ...base, focus_category: { nested: 'C'.repeat(2_000_000) } });
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect((r.data as Record<string, unknown>).focus_category).toBe('other');
  });

  it('absent stays absent', () => {
    const r = schema.safeParse(base);
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect('focus_category' in r.data).toBe(false);
  });

  it('a relay without the field strips it and still accepts the frame', () => {
    const old = (schema as AnyZodObject).omit({ focus_category: true });
    const r = old.safeParse({ ...base, focus_category: 'coding' });
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect('focus_category' in r.data).toBe(false);
  });
});
