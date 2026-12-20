// Card R2 (2026-12-16, FlowMic Solo round) — `heard_as` on an object-form
// scenario-card term. Contract: docs/rebuild/04-PROTOCOL-SPEC.md §3.3-d.
//
// Pins: additive (every card that parsed before parses to the same value);
// tolerant (a malformed or over-long `heard_as` is cleaned entry by entry and
// never refuses the card, and so never refuses `audio:start` /
// `compose:start`); round-trip stable (the overlay re-parses the parsed value);
// `aliases` stays strict (control); and the term object is not `.strict()`,
// which is why an OLD relay strips `heard_as` instead of refusing the frame.

import { describe, expect, it } from 'vitest';
import { safeParseEvent } from '../src/protocol-schemas';
import {
  ScenarioCardSchema,
  SCENARIO_MAX_HEARD_AS_PER_TERM,
  SCENARIO_MAX_LABEL_LEN,
  aliasesOf,
  heardAsOf,
  termOf,
} from '../src/scenario';

const base = { professions: [], domains: [], packs: [] };
const baseStart = { sample_rate: 16_000, channels: 1, encoding: 'pcm_s16le', mode: 'realtime', source_lang: 'zh' } as const;

function card(terms: unknown[]): unknown {
  return { ...base, terms };
}

describe('heard_as: well-formed', () => {
  it('parses, trims like aliases, and is read through heardAsOf', () => {
    const r = ScenarioCardSchema.safeParse(card([
      { term: 'FlowMic Solo', aliases: ['飞麦克'], heard_as: ['  flowmic 烧录 ', 'flow mix solo'] },
      'bare',
      { term: 'Creem' },
    ]));
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.data.terms.map(termOf)).toEqual(['FlowMic Solo', 'bare', 'Creem']);
    expect(aliasesOf(r.data.terms[0]!)).toEqual(['飞麦克']);
    expect(heardAsOf(r.data.terms[0]!)).toEqual(['flowmic 烧录', 'flow mix solo']);
    expect(heardAsOf(r.data.terms[1]!)).toEqual([]);
    expect(heardAsOf(r.data.terms[2]!)).toEqual([]);
  });

  it('absent heard_as leaves the parsed card byte-identical to before (no key appears)', () => {
    const input = card(['a', { term: 'b' }, { term: 'c', aliases: ['x'] }]);
    const r = ScenarioCardSchema.parse(input);
    expect(JSON.stringify(r)).toBe(JSON.stringify(input));
    for (const t of r.terms) if (typeof t !== 'string') expect(Object.keys(t)).not.toContain('heard_as');
  });
});

describe('heard_as: tolerant — never refuses the card', () => {
  const longForm = 'x'.repeat(SCENARIO_MAX_LABEL_LEN + 1);
  const cases: Array<[string, unknown, string[]]> = [
    ['not an array (string)', 'cream', []],
    ['not an array (object)', { a: 1 }, []],
    ['null', null, []],
    ['non-string entries dropped', ['cream', 7, null, { x: 1 }, 'creme'], ['cream', 'creme']],
    ['blank entries dropped', ['  ', '', 'cream'], ['cream']],
    ['over-long entry dropped, the rest kept', [longForm, 'cream'], ['cream']],
    ['exactly 40 characters kept', ['y'.repeat(SCENARIO_MAX_LABEL_LEN)], ['y'.repeat(SCENARIO_MAX_LABEL_LEN)]],
    ['more than 8: first 8 kept', Array.from({ length: 12 }, (_, i) => `f${i}`), Array.from({ length: SCENARIO_MAX_HEARD_AS_PER_TERM }, (_, i) => `f${i}`)],
    ['empty array', [], []],
  ];
  for (const [name, heardAs, expected] of cases) {
    it(name, () => {
      const r = ScenarioCardSchema.safeParse(card([{ term: 'Creem', aliases: ['克里姆'], heard_as: heardAs }]));
      expect(r.success).toBe(true);
      if (!r.success) return;
      expect(heardAsOf(r.data.terms[0]!)).toEqual(expected);
      expect(aliasesOf(r.data.terms[0]!)).toEqual(['克里姆']);
      if (expected.length === 0) expect((r.data.terms[0] as { heard_as?: unknown }).heard_as).toBeUndefined();
    });
  }

  it('a garbage heard_as does not refuse audio:start or compose:start', () => {
    const prefs = { 'scenario.card': card([{ term: 'Creem', heard_as: ['x'.repeat(500), 42, 'cream'] }]) };
    const a = safeParseEvent('audio:start', { ...baseStart, prefs });
    expect(a.success).toBe(true);
    const c = safeParseEvent('compose:start', { task: 'organize', source_text: 'hi', prefs });
    expect(c.success).toBe(true);
  });

  it('round-trip: the parsed card parses to itself (the session overlay re-reads it)', () => {
    const first = ScenarioCardSchema.parse(card([{ term: 'Creem', heard_as: [' cream ', 9, 'x'.repeat(41), 'creme'] }, 'b']));
    const second = ScenarioCardSchema.parse(JSON.parse(JSON.stringify(first)));
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });
});

describe('controls', () => {
  it('aliases stay strict: an over-long alias still refuses the card (unchanged)', () => {
    expect(ScenarioCardSchema.safeParse(card([{ term: 'a', aliases: ['x'.repeat(SCENARIO_MAX_LABEL_LEN + 1)] }])).success).toBe(false);
  });

  it('the term object is not .strict(): an unknown key is stripped, not refused (what an old relay does to heard_as)', () => {
    const r = ScenarioCardSchema.safeParse(card([{ term: 'a', some_future_field: ['x'] }]));
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.terms[0]).toEqual({ term: 'a' });
  });

  it('an invalid term is still refused even when heard_as is fine', () => {
    expect(ScenarioCardSchema.safeParse(card([{ term: '   ', heard_as: ['cream'] }])).success).toBe(false);
  });
});
