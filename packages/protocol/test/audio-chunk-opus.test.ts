// 04 §3.3-f (2026-12-28) — the compressed spelling of `audio:chunk`.
//
// The wire half only. What the server does with one is pinned in
// apps/server-core/test/audio-opus-intake.test.ts and audio-opus-wire.test.ts.
//
// REVERSE CONTROL (2026-12-28): the two arms of the union swapped ⇒ "carries both"
// red (the frame loses its `data_b64`); `.max(AUDIO_OPUS_MAX_SAMPLES)` removed ⇒
// "more than a second" red; `.max(AUDIO_OPUS_MAX_B64_CHARS)` removed ⇒ "a body longer"
// red. `npx vitest run test/audio-chunk-opus.test.ts`.

import { describe, expect, it } from 'vitest';
import { AUDIO_OPUS_MAX_B64_CHARS, AUDIO_OPUS_MAX_SAMPLES, AudioChunkSchema, EVENT_SCHEMAS } from '../src/index';

const pcm = { seq: 3, ts_ms: 600, data_b64: 'AAAA' };
const opus = { seq: 3, ts_ms: 600, opus_b64: 'AAAA', samples: 3200 };

describe('audio:chunk, two spellings', () => {
  it('the PCM frame every published client sends parses to exactly itself', () => {
    expect(AudioChunkSchema.parse(pcm)).toEqual(pcm);
    expect(EVENT_SCHEMAS['audio:chunk']).toBe(AudioChunkSchema);
  });
  it('the compressed frame parses to exactly itself', () => {
    expect(AudioChunkSchema.parse(opus)).toEqual(opus);
  });
  it('a frame that carries both is read as PCM, as it always was', () => {
    expect(AudioChunkSchema.parse({ ...opus, data_b64: 'AAAA' })).toEqual(pcm);
  });
  it.each<[string, Record<string, unknown>]>([
    ['neither spelling', { seq: 3, ts_ms: 600 }],
    ['compressed without its sample count', { seq: 3, ts_ms: 600, opus_b64: 'AAAA' }],
    ['an empty body', { ...opus, opus_b64: '' }],
    ['no samples', { ...opus, samples: 0 }],
    ['a fraction of a sample', { ...opus, samples: 1.5 }],
    ['more than a second in one chunk', { ...opus, samples: AUDIO_OPUS_MAX_SAMPLES + 1 }],
    ['a body longer than a second of PCM', { ...opus, opus_b64: 'A'.repeat(AUDIO_OPUS_MAX_B64_CHARS + 1) }],
  ])('refused: %s', (_label, frame) => {
    expect(AudioChunkSchema.safeParse(frame).success).toBe(false);
  });
  it('and the limits themselves are allowed (the control for the two rows above)', () => {
    expect(AudioChunkSchema.safeParse({ ...opus, samples: AUDIO_OPUS_MAX_SAMPLES, opus_b64: 'A'.repeat(AUDIO_OPUS_MAX_B64_CHARS) }).success).toBe(true);
  });
});
