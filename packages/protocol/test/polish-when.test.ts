// 04 §3.3-e (2026-12-16) — `polish_when` on `audio:start`.
//
// The wire half only: whatever the speaker sends, the frame still parses, and a
// present key survives the parse so the relay can read it. What the relay does
// with the value is pinned in `apps/server-core/test/polish-when-wiring.test.ts`.
//
// REVERSE CONTROL (2026-12-16): `polish_when: z.string().optional()` in
// protocol-schemas-audio.ts ⇒ the number / true / null / object cases red (the
// frame refused); restored ⇒ green. `npx vitest run test/polish-when.test.ts`.

import { describe, expect, it } from 'vitest';
import { AudioStartSchema, SttFinalSchema } from '../src/index';

const base = {
  sample_rate: 16_000 as const,
  channels: 1 as const,
  encoding: 'pcm_s16le' as const,
  mode: 'realtime' as const,
  source_lang: 'zh',
};

const VALUES: ReadonlyArray<[string, unknown]> = [
  ['needed', 'needed'],
  ['always', 'always'],
  ['an unknown string', 'banana'],
  ['an empty string', ''],
  ['a number', 1],
  ['true', true],
  ['null', null],
  ['an object', { when: 'needed' }],
];

describe('audio:start.polish_when', () => {
  it.each(VALUES)('%s: the frame parses and unvalidated values sanitize to undefined', (_label, value) => {
    const r = AudioStartSchema.safeParse({ ...base, polish_when: value });
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.data.polish_when).toBe(value === 'needed' ? 'needed' : undefined);
  });

  it('oversized object in polish_when is stripped to undefined rather than kept verbatim', () => {
    const r = AudioStartSchema.safeParse({ ...base, polish_when: { nested: 'B'.repeat(2_000_000) } });
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.data.polish_when).toBeUndefined();
  });

  it('absent stays absent', () => {
    const r = AudioStartSchema.safeParse(base);
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect('polish_when' in r.data).toBe(false);
  });

  it('a relay without the field strips it and still accepts the frame', () => {
    const old = AudioStartSchema.omit({ polish_when: true });
    const r = old.safeParse({ ...base, polish_when: 'needed' });
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect('polish_when' in r.data).toBe(false);
  });
});

describe('stt:final polish_reason not_needed', () => {
  it('round-trips: the reason is a permissive string, not an enum', () => {
    const frame = { text: '好的。', confidence: 1, language: 'zh', segment_idx: 0, is_segment: false, duration_ms: 900, polish: 'skipped', polish_reason: 'not_needed' };
    const r = SttFinalSchema.safeParse(frame);
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.data).toMatchObject({ polish: 'skipped', polish_reason: 'not_needed' });
    expect(SttFinalSchema.parse(JSON.parse(JSON.stringify(r.data)))).toEqual(r.data);
  });
});
