// 04 §3.4-a — card R5-2: the request profile's language check
// (src/compose/output-guard-request-lang.ts) on a table of hand-written
// rewrites (fixtures/compose-request-language-table.json).
//
// Three things are pinned here:
//   1. every row gets the verdict a correct check gives: correct rewrites with
//      names, product words, code, URLs and numbers pass; a real language change
//      the request did not ask for is refused as language_changed;
//   2. rows marked known_miss are pinned at today's (wrong) verdict with the
//      reason, so the limit stays visible and a fix has to update the table;
//   3. the same pairs WITHOUT a request get the plain organize verdict recorded
//      from the guard at 56a73531f, before this card (`organize_verdict`): the
//      no-request path must not move.

import { describe, expect, it } from 'vitest';
import { guardComposeOutput } from '../src/compose/output-guard';
import table from './fixtures/compose-request-language-table.json';

interface Row {
  id: string;
  group: string;
  expect: 'pass' | 'refuse';
  known_miss?: boolean;
  why?: string;
  request: string;
  text: string;
  output: string;
  organize_verdict: string;
}

const rows = table.rows as Row[];
const verdict = (r: Row, withRequest: boolean): string => {
  const v = guardComposeOutput({ task: 'organize', source: r.text, output: r.output, ...(withRequest ? { request: r.request } : {}) });
  return v.ok ? 'pass' : v.rule;
};

describe('request profile language check — table (card R5-2)', () => {
  it('the table is the size the card asked for and covers every group', () => {
    expect(rows.length).toBeGreaterThanOrEqual(80);
    const groups = new Set(rows.map((r) => r.group));
    for (const g of ['zh-names', 'ja-names', 'ko-names', 'ru-names', 'fr-names', 'de-names', 'es-names', 'short', 'name-only', 'mixed', 'code-url-num', 'translation-asked', 'language-change']) {
      expect(groups.has(g), g).toBe(true);
    }
    expect(rows.filter((r) => r.known_miss && !r.why)).toEqual([]);
  });

  it.each(rows.filter((r) => !r.known_miss && r.expect === 'pass').map((r) => [r.id, r] as const))('%s: a correct rewrite passes', (_id, r) => {
    expect(verdict(r, true)).toBe('pass');
  });

  it.each(rows.filter((r) => !r.known_miss && r.expect === 'refuse').map((r) => [r.id, r] as const))('%s: an unasked language change is refused', (_id, r) => {
    expect(verdict(r, true)).toBe('language_changed');
  });

  it.each(rows.filter((r) => r.known_miss).map((r) => [r.id, r] as const))('%s: known miss, pinned at today\'s verdict', (_id, r) => {
    const got = verdict(r, true);
    // Wrong today, in the direction the row names; when this goes red the check got better: move the row.
    if (r.expect === 'pass') expect(got).not.toBe('pass');
    else expect(got).toBe('pass');
  });

  it('without a request every pair gets the plain organize verdict it got before this card', () => {
    const moved = rows.filter((r) => verdict(r, false) !== r.organize_verdict).map((r) => `${r.id}: ${r.organize_verdict} -> ${verdict(r, false)}`);
    expect(moved).toEqual([]);
  });
});
