import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as protocol from '@flowmic/protocol';
import * as terms from '../src/stt/stt-polish-guard-terms';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { PolishStrength, LlmConfig } from '@flowmic/protocol';
import { checkMeaningPreserved } from '../src/stt/stt-polish-guard';
import { buildStutterTerms, checkMeaningPreservedV2, STUTTER_TERMS } from '../src/stt/stt-polish-guard-v2';
import { polishFinalText } from '../src/stt/stt-polish';
import { log } from '../src/log';

/** Pairs v1 and the shadow both refuse that QP-1 now accepts, each with why. */
const QP1_NEWLY_ACCEPTED = new Map<string, string>([
  ['nr118-029', 'three -> 3: equal value; English number words are compared by value'],
  ['nr118-058', '二点五 -> 2点5: the same values either side of 点'],
  ['nr118-059', "三点 -> 3点: the same value whether 点 is o'clock or a point"],
  ['nr118-060', '一个 -> 1个: the same value'],
  ['nr118-066', '跑得 -> 跑地: a particle swap, not a modal; the guard is not a grammar checker'],
  ['nr118-098', '跑的去 -> 跑得去: the same, a particle, not a modal'],
]);
interface Pair { id: string; lang: string; strength: PolishStrength; raw: string; polished: string; v1: boolean; v2: boolean; family: string; why: string }
const pairs: Pair[] = readFileSync(new URL('./fixtures/polish-guard-v2-pairs.jsonl', import.meta.url), 'utf8').trim().split('\n').map(l => JSON.parse(l) as Pair);
const baseSource = readFileSync(new URL('./fixtures/polish-guard-v1-base.txt', import.meta.url), 'utf8');
const baseline: { checkMeaningPreserved?: typeof checkMeaningPreserved } = {};
runInNewContext(ts.transpileModule(baseSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
  exports: baseline, require: (name: string) => { if (name === '@flowmic/protocol') return protocol; if (name === './stt-polish-guard-terms') return terms; throw new Error('unexpected baseline import'); },
});
afterAll(() => {
  console.log('NR118 corpus:', JSON.stringify({ n: pairs.length, live_accept: pairs.filter(p => p.v1).length, live_reject: pairs.filter(p => !p.v1).length, shadow_accept: pairs.filter(p => p.v2).length, shadow_reject: pairs.filter(p => !p.v2).length, newly_accepted: pairs.filter(p => !p.v1 && p.v2).length, qp1_live_accept: pairs.filter(p => checkMeaningPreserved(p.raw, p.polished, { strength: p.strength }).ok).length }));
});
describe('NR118 synthetic corpus: shadow rules and unchanged live delivery', () => {
  it('has at least sixty synthetic pairs and the frozen v1 baseline is intact', () => {
    expect(pairs.length).toBeGreaterThanOrEqual(60);
    // Frozen verbatim from 338ec85c; works in shallow clones without that git object.
    expect(createHash('sha256').update(baseSource.replace(/\r\n/g, '\n')).digest('hex')).toBe('16111baa2efcc1083e55dbf20ed564c84a5e311d8e2c8d4eef40c2f87a1003c6');
    // QP-1 (2026-10-13) moved the LIVE guard on purpose (numbers by value,
    // word-level modal/negation, contractions, scaled smooth K), so the old
    // "live source == v1 base" pin is retired. What stays pinned per pair below:
    // live is never stricter than v1 on this corpus, and every pair that v1 AND
    // the shadow both call harmful is still refused unless it is named in
    // QP1_NEWLY_ACCEPTED with the reason.
  });
  for (const p of pairs) it(`${p.id}: ${p.raw} → ${p.polished}`, async () => {
    const opts = { strength: p.strength, language: p.lang };
    const base = baseline.checkMeaningPreserved!(p.raw, p.polished, opts);
    const liveVerdict = checkMeaningPreserved(p.raw, p.polished, opts);
    if (base.ok) expect(liveVerdict.ok, 'QP-1 is never stricter than v1 here').toBe(true);
    if (!p.v1 && !p.v2) expect(liveVerdict.ok, `harmful pair newly accepted: ${p.id}`).toBe(QP1_NEWLY_ACCEPTED.has(p.id));
    const shadow = checkMeaningPreservedV2(p.raw, p.polished, opts);
    expect(base.ok, 'frozen v1 corpus decision').toBe(p.v1);
    // The shadow answers "ok" whenever the live guard does, so a pair QP-1 now
    // accepts reads as a shadow accept too.
    expect(shadow.ok, 'shadow decision').toBe(p.v2 || QP1_NEWLY_ACCEPTED.has(p.id));
    if (base.ok) expect(shadow.ok, 'monotonicity').toBe(true);
    // A refused smooth result gets one strict attempt with the same text (QP-1 fallback).
    const fallback = !liveVerdict.ok && p.strength === 'smooth';
    const delivered = liveVerdict.ok || (fallback && checkMeaningPreserved(p.raw, p.polished, { ...opts, strength: 'strict' }).ok);
    const cfg: LlmConfig = { protocol: 'openai-compatible', endpoint: 'http://synthetic.invalid', model: 'synthetic', api_key: 'unused' };
    const info = vi.spyOn(log, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      const live = await polishFinalText(p.raw, cfg, { ...opts, streamerFor: () => async function* () { yield { kind: 'done', full: p.polished }; } });
      expect(live.skipReason === 'guard_reject', 'production decides with the live guard').toBe(!delivered);
      expect(live.text).toBe(delivered ? p.polished : p.raw);
      for (let turn = 0; turn < 2; turn += 1) await new Promise<void>(resolve => setImmediate(resolve)); // one guard line per turn (NR-371)
      expect(info.mock.calls.filter(([name]) => name === 'stt.polish.guard')).toHaveLength(fallback ? 2 : 1);
    } finally { info.mockRestore(); warn.mockRestore(); }
  });
  it('admits no golden_bad rejected by v1 at either strength', () => {
    const corpus = readFileSync(new URL('../../../verify/eval/cases/realtime.jsonl', import.meta.url), 'utf8').trim().split('\n').map(l => JSON.parse(l) as { input: string; golden_bad: string; lang: string; id: string });
    let rejected = 0;
    for (const row of corpus) for (const strength of ['strict', 'smooth'] as const) {
      if (!baseline.checkMeaningPreserved!(row.input, row.golden_bad, { strength }).ok) {
        rejected++;
        expect(checkMeaningPreservedV2(row.input, row.golden_bad, { strength, language: row.lang }).ok, row.id).toBe(false);
      }
    }
    expect(rejected).toBeGreaterThan(0);
  });

  it('filters negation terms out even when they are offered to stutter collapse', () => {
    const negation = terms.CLOSED_CLASS_CATEGORIES.negation;
    const built = buildStutterTerms([...STUTTER_TERMS, ...negation]);
    expect(negation.filter(term => built.includes(term))).toEqual([]);
  });

  it('checks exact negation counts before collapsing a repeated Japanese modal', () => {
    const result = checkMeaningPreservedV2(
      'なければならないなければならない',
      'なければならない',
      { strength: 'strict', language: 'ja' },
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('closed-class-drift');
  });
});
