// Split from stt-polish-guard-licence.test.ts: number runs and first half of N != M checks.
import { afterEach, describe, expect, it } from 'vitest';
import { numberRuns } from '../src/stt/stt-polish-guard-licence';
import { breathe, CATEGORIES, NEXT, NS, numberOpts, ok, say, STRENGTHS, yieldWorker } from './helpers/stt-polish-guard-licence';

afterEach(yieldWorker);

// ─── numbers: a number run is one run, taken whole or not at all ──

describe('a number run is one run, taken whole or not at all', () => {
  const runs = (t: string, lang: string): string[] => numberRuns(t, lang).map((r) => t.slice(r.at, r.end));
  it('every way of writing one number is one run', () => {
    expect(runs('plan forty nine元', 'zh')).toEqual(['forty nine']);
    expect(runs('one hundred and five', 'en')).toEqual(['one hundred and five']);
    expect(runs('two point five', 'en')).toEqual(['two point five']);
    expect(runs('twenty o five', 'en')).toEqual(['twenty o five']);
    expect(runs('twenty-two了', 'zh')).toEqual(['twenty-two']);
    expect(runs('版本20 二', 'zh')).toEqual(['20 二']);
    expect(runs('三点五版', 'zh')).toEqual(['三点五']);
    expect(runs('cost 1,000.5 usd', 'en')).toEqual(['1,000.5']);
    expect(runs('价格２０元', 'zh')).toEqual(['２０']);
    expect(runs('vingt-deux了', 'fr')).toEqual(['vingt-deux']);
  });
  it('a stretch that cuts a run holds no licence, on either side of the term', () => {
    const chk = (raw: string, pol: string, term: string): boolean =>
      ok(raw, pol, { strength: 'strict', language: 'zh-CN', lineBreaks: false, declaredTerms: [term] });
    expect(chk('把价格改成plan 40 9元', '把价格改成Plan 40元', 'Plan 40')).toBe(false);
    expect(chk('把价格改成plan forty nine元', '把价格改成Plan 49元', 'Plan 49')).toBe(true);
    expect(chk('买了3 2 node 20', '买了Node 20', 'Node 20')).toBe(false);
    expect(chk('上传到one drive', '上传到OneDrive', 'OneDrive')).toBe(true);
  });
});

describe('a term "<word> M" over a spoken N != M is never accepted', () => {
  for (const [next, w, W] of NEXT.slice(0, 3)) {
    it(`${w} N${JSON.stringify(next)} x every M != N, strict and smooth, with and without coding`, async () => {
      const accepted: string[] = [];
      let i = 0;
      for (const N of NS) for (const M of NS) {
        if (M === N) continue;
        for (const s of STRENGTHS) for (const cat of CATEGORIES) {
          await breathe(i++);
          if (ok(`我们升级到${w} ${say(N)}${next}`, `我们升级到${W} ${M}${next}`, numberOpts(`${W} ${M}`, s, cat))) accepted.push(`${N}->${M} ${s} ${cat ?? '-'}`);
        }
      }
      expect(accepted).toEqual([]);
    }, 120_000); // a grid of thousands of checks: seconds on a quiet machine
  }
});
