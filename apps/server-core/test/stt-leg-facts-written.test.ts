// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §4.1 item 3
//
// card STT-FAILOVER — where the words this recording has written so far END, which is what a leg on the other service
// is told to leave out. Kept by `LegFacts` over the life of the recording; read through the replay of the next leg.

import { describe, expect, it } from 'vitest';
import { LegFacts } from '../src/stt/leg-facts';
import type { InterimResult } from '../src/stt/engines/base';

const CHUNK = 200;
const interim = (text: string, last: number | null): InterimResult => ({ kind: 'interim', text, confidence: 1, language: 'en', ...(last !== null ? { hypothesis_last_word_ms: last } : {}) });
/** A leg handed chunks [from]..[to], from its own zero. */
const feed = (f: LegFacts, from: number, to: number): void => { for (let s = from; s <= to; s++) f.noteLegChunk(s, (s - from + 1) * CHUNK); };
/** The next leg re-hears from chunk [from]: how much of its head is already written (its own clock)? */
const next = (f: LegFacts, from: number, to: number): number | null => { f.reset(); f.beginReplay(true, true); feed(f, from, to); return f.endReplay(); };

describe('LegFacts: the end of what is written', () => {
  it('is the end of the last word of the draft of the leg that went', () => {
    const f = new LegFacts(); f.resetRecording();
    feed(f, 0, 19); f.noteInterim(interim('one two', 2_640));
    expect(next(f, 4, 19)).toBe(2_640 - 4 * CHUNK);
  });
  it('a draft the service took back is still on the screen, so its end stands', () => {
    const f = new LegFacts(); f.resetRecording();
    feed(f, 0, 19); f.noteInterim(interim('one two three', 2_640)); f.noteInterim(interim('one', 900));
    expect(next(f, 4, 19)).toBe(2_640 - 4 * CHUNK);
  });
  it('a draft that was rewritten is not: the new one counts', () => {
    const f = new LegFacts(); f.resetRecording();
    feed(f, 0, 19); f.noteInterim(interim('one two three', 2_640)); f.noteInterim(interim('won', 900));
    expect(next(f, 4, 19)).toBe(900 - 4 * CHUNK);
  });
  it('is kept over a leg that wrote nothing, and moves on with the one that did', () => {
    const f = new LegFacts(); f.resetRecording();
    feed(f, 0, 19); f.noteInterim(interim('one', 2_640));
    expect(next(f, 10, 19)).toBe(2_640 - 10 * CHUNK);
    expect(next(f, 12, 30)).toBe(2_640 - 12 * CHUNK);
    f.noteInterim(interim('two', 1_500));
    expect(next(f, 15, 30)).toBe(12 * CHUNK + 1_500 - 15 * CHUNK);
  });
  it('text without a time makes the whole answer unknown, and a new recording starts clean', () => {
    const f = new LegFacts(); f.resetRecording();
    feed(f, 0, 19); f.noteInterim(interim('one', null));
    expect(next(f, 4, 19)).toBeNull();
    f.resetRecording();
    feed(f, 0, 19); f.noteInterim(interim('one', 2_640));
    expect(next(f, 4, 19)).toBe(2_640 - 4 * CHUNK);
  });
});
