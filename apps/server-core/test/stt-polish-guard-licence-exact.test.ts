// Split from stt-polish-guard-licence.test.ts: remaining number grids, full proof, and Roman numerals.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type GuardOpts } from '../src/stt/stt-polish-guard';
import { breathe, CATEGORIES, NEXT, NS, numberOpts, ok, say, STRENGTHS, yieldWorker } from './helpers/stt-polish-guard-licence';

afterEach(yieldWorker);

describe('a term "<word> M" over a spoken N != M is never accepted', () => {
  for (const [next, w, W] of NEXT.slice(3)) {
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

  it('M = N: every case 56a73531f accepted is still accepted (the floor)', async () => {
    const floor = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'polish-guard-licence-number-floor.json'), 'utf8')) as { accepted: string[] };
    const now = new Set<string>();
    let i = 0;
    for (const [next, w, W] of NEXT) for (const N of NS) for (const s of STRENGTHS) for (const cat of CATEGORIES) {
      await breathe(i++);
      if (ok(`我们升级到${w} ${say(N)}${next}`, `我们升级到${W} ${N}${next}`, numberOpts(`${W} ${N}`, s, cat))) now.add(`${N}|${next}|${s}|${cat ?? '-'}`);
    }
    // R4 (2026-12-17): "two point five" is a valid spoken decimal for 2.5, so all floor cases are licensed.
    const MAIN_DECIDES: string[] = [];
    expect(floor.accepted.filter((k) => !now.has(k))).toEqual(MAIN_DECIDES);
    expect(floor.accepted.length).toBeGreaterThan(300); // the floor file is not empty
  }, 120_000);

  it('the review cases', () => {
    for (const s of STRENGTHS) {
      const o = (t: string): GuardOpts => ({ strength: s, language: 'zh-CN', lineBreaks: false, declaredTerms: [t] });
      expect(ok('把价格改成plan forty nine元', '把价格改成Plan 40元', o('Plan 40'))).toBe(false);
      expect(ok('我们升级到node twenty two了', '我们升级到Node 20了', o('Node 20'))).toBe(false);
      expect(ok('我们升级到node twenty-two了', '我们升级到Node 20了', o('Node 20'))).toBe(false);
      expect(ok('我们升级到node twenty one了', '我们升级到Node 20了', o('Node 20'))).toBe(false);
      expect(ok('iphone twenty one已经出了', 'iPhone 20已经出了', o('iPhone 20'))).toBe(false);
      expect(ok('我们升级到node twenty了', '我们升级到Node 20了', o('Node 20'))).toBe(true);
      expect(ok('把价格改成plan forty nine元', '把价格改成Plan 49元', o('Plan 49'))).toBe(true);
      expect(ok('iphone twenty one已经出了', 'iPhone 21已经出了', o('iPhone 21'))).toBe(true);
    }
  });
});

// Fourth review, full proof (coordinator decision): a term holding a number gets no
// licence by ear, only its own spelling (number written either way) or a declared
// form; the number check runs main's reader too, with those units taken out.
// [raw, polished, language, declared terms, branch strict+smooth, main 547fb222c strict+smooth]
// (A = accepted, r = refused; main measured once, 0 paid calls). The reviewer's rows
// (ab89a5db8c1a315c4) and the proof's own, then right forms that must stay accepted.
const NUMBERED_TERM_ROWS: Array<readonly [string, string, string, string[], string, string]> = [
  ["这是我的一隅之见", "这是我的One", "zh-CN", [], "rr", "rr"],
  ["这是我的一隅之见", "这是我的One", "zh-CN", ["FlowMic One"], "rr", "rr"],
  ["这是FlowMic 一箭之仇的版本", "这是FlowMic One的版本", "zh-CN", [], "rr", "rr"],
  ["他为了 FlowMic 一己之私改了配置", "他为了FlowMic One改了配置", "zh-CN", [], "rr", "rr"],
  ["我们今天用flow mic 一隅之见录一段", "我们今天用FlowMic One录一段", "zh-CN", [], "rr", "rr"],
  ["我们今天用flow mic 一隅之见录一段", "我们今天用FlowMic One录一段", "zh-CN", ["FlowMic One"], "rr", "rr"],
  ["FlowMic 일등이에요", "FlowMic One이에요", "ko", [], "rr", "rr"],
  ["FlowMic 일등이에요", "FlowMic One이에요", "ko", ["FlowMic One"], "rr", "rr"],
  ["flow mic is one of many", "FlowMic One is many", "en", ["FlowMic One"], "rr", "rr"],
  ["flow mic is one of the best", "FlowMic One is the best", "en", ["FlowMic One"], "rA", "rA"],
  ["flow mic is one of a kind", "FlowMic One is a kind", "en", ["FlowMic One"], "rA", "rA"],
  ["flow mic is one of a kind", "FlowMic One of a kind", "en", ["FlowMic One"], "rA", "rA"],
  ["flow mic is two of a kind", "FlowMic Two is a kind", "en", ["FlowMic Two"], "rA", "rA"],
  ["我们今天用flow mic 一刻多录一段，然后发给大家看看", "我们今天用FlowMic One录一段，然后发给大家看看", "zh-CN", ["FlowMic One"], "rr", "rr"],
  ["我们今天用flow mic 一录一段，然后发给大家看看", "我们今天用FlowMic One录一段，然后发给大家看看", "zh-CN", ["FlowMic One"], "rr", "rr"],
  ["我在看 formula 一刻", "我在看Formula One", "zh-CN", ["Formula One"], "rr", "rr"],
  ["我用 windows 十", "我用 Windows 11", "zh-CN", ["Windows 11"], "rr", "rr"],
  ["we use office three sixty", "we use Office 365", "en", ["Office 365"], "rr", "rr"],
  ["我在看 formula one 的比赛", "我在看Formula Two的比赛", "zh-CN", ["Formula Two"], "rr", "rr"],
  ["用 flow mic one 录一段", "用FlowMic One录一段", "zh-CN", ["FlowMic One"], "AA", "rr"],
  ["我在看 formula 一 的比赛", "我在看Formula One的比赛", "zh-CN", ["Formula One"], "rr", "rr"], // kind B: a number word of another script is no spelling,
  // Already spelled, only the case and a blank change: no unit, so main's verdict (main AND this check).
  ["我在看 formula one 的比赛", "我在看Formula One的比赛", "zh-CN", ["Formula One"], "rr", "rr"],
  ["我用 windows eleven", "我用 Windows 11", "zh-CN", ["Windows 11"], "AA", "rr"],
  ["我们升级到node twenty two了", "我们升级到Node 22了", "zh-CN", ["Node 22"], "AA", "rr"],
  ["flow mic two is out", "FlowMic Two is out", "en", ["FlowMic Two"], "AA", "rr"],
  ["我们用 office 三百六十五", "我们用 Office 365", "zh-CN", ["Office 365"], "rr", "rr"], // kind B: a number word of another script is no spelling,
  ["we use office three hundred and sixty five", "we use Office 365", "en", ["Office 365"], "AA", "rr"],
];

describe('fourth review, full proof: a term holding a number, and both number readers', () => {
  it('each row keeps its measured verdict; the branch accepts where main refuses only for a term\'s own spelling', () => {
    const own = new Set(NUMBERED_TERM_ROWS.filter(([, , , , b]) => b === 'AA').map(([raw]) => raw));
    for (const [raw, pol, language, terms, b, m] of NUMBERED_TERM_ROWS) {
      (['strict', 'smooth'] as const).forEach((strength, k) => {
        const now = ok(raw, pol, { strength, language, lineBreaks: false, declaredTerms: terms }) ? 'A' : 'r';
        expect({ raw, terms, strength, now }).toEqual({ raw, terms, strength, now: b[k] });
        if (now === 'A' && m[k] === 'r') expect({ raw, own: own.has(raw) }).toEqual({ raw, own: true });
      });
    }
  });
});

describe('fourth review, addition 1: a Roman numeral licenses only as a whole word of the term', () => {
  const o = (t: string, language = 'en'): GuardOpts => ({ strength: 'strict', language, lineBreaks: false, declaredTerms: [t] });
  it('a changed numeral gets main\'s verdict (main refuses each)', () => {
    const cases: Array<readonly [string, string, string, string]> = [
      ['we play final fantasy VII', 'We play Final Fantasy VIII', 'Final Fantasy VIII', 'en'],
      ['我们在玩 final fantasy VII', '我们在玩 Final Fantasy VIII', 'Final Fantasy VIII', 'zh-CN'],
      ['flow mic II is out', 'FlowMic III is out', 'FlowMic III', 'en'],
      ['flow mic V is out', 'FlowMic X is out', 'FlowMic X', 'en'],
      ['我们在玩 IV flow mic 了', '我们在玩 FlowMic II 了', 'FlowMic II', 'zh-CN'], // the numeral left outside the unit
      ['rocky III is out', 'Rocky II is out', 'Rocky II', 'en'], // no unit: main's lower length bound stands
      ['rocky II is out', 'Rocky VII is out', 'Rocky VII', 'en'],
      ['flow II mic is out', 'FlowMic is out', 'FlowMic', 'en'], // a numeral inside the stretch, not in the term
      ['IV flow mic is out', 'FlowMic is out', 'FlowMic', 'en'], // a numeral the shorter stretch leaves outside
    ];
    for (const [raw, pol, term, lang] of cases) expect({ raw, ok: ok(raw, pol, o(term, lang)) }).toEqual({ raw, ok: false });
  });
  it('the same numeral, and a word made of those letters, keep the licence', () => {
    expect(ok('flow mic III is out', 'FlowMic III is out', o('FlowMic III'))).toBe(true);
    expect(ok('Yesterday I opened flow mic mix and the notes were all there.', 'Yesterday I opened FlowMic Mix and the notes were all there.', o('FlowMic Mix'))).toBe(true);
  });
});
