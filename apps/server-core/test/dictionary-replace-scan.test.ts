// Integration review finding 1 (2026-12-16): the replacer's scan.
//
// Card R2 compiled every surface into ONE `giu` alternation with a lookbehind
// per alternative. V8 tries all of them at every position, so the cost grew
// with the list: 691 forms (100 terms x 8 aliases + every pack, the largest
// list a client may send) took 3.9 s on 5,000 characters and 48.8 s on 50,000,
// synchronously on the event loop. compose/dictionary-replace.ts now asks an
// index which surfaces can start at each position and tries only those.
//
// The cost test compares the code with itself (a ratio), not with a clock
// budget, so a slow machine does not turn it red: the list-size ratio was
// about 1.3 after the fix and in the tens of thousands before it.
//
// REVERSE CONTROLS (run with `npx vitest run test/dictionary-replace-scan.test.ts`,
// finding 1b: against 56a73531f every step test is red (no step counter) and
// the shared-start ratio test is red (seconds against milliseconds);
// against the R2 code, 93e052ef9): the cost ratio test red (ratio ~10^4); the
// protected non-BMP test hangs until the test timeout (an infinite loop: a
// skipped match on a surrogate pair set lastIndex inside the pair and V8 moved
// it back to the same start). Seen 2026-12-16.
import { describe, expect, it } from 'vitest';
import { DICTIONARY_PACKS, composeDictionary } from '@flowmic/protocol';
import { buildDictionaryReplacer, caseKey, isCaseless, type TermRule } from '../src/compose/dictionary-replace';

const HAN = '的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运农指几九区强放决西被干做必战先回则任取据处府';
const packRules = (ids: readonly string[]): TermRule[] =>
  composeDictionary(ids).map((e) => ({ canonical: e.term, ...(e.aliases ? { aliases: [...e.aliases] } : {}) }));
const bigList = (): TermRule[] => [
  ...Array.from({ length: 100 }, (_, i) => ({
    canonical: `T${i}${['Mic', 'Desk', 'Forge'][i % 3]}`,
    aliases: Array.from({ length: 8 }, (_, k) => (k % 2 ? HAN.slice((i * 8 + k) % 380, ((i * 8 + k) % 380) + 3) : `t${i} ${['mike', 'desk', 'forge', 'cell'][k % 4]} ${k}`)),
  })),
  ...packRules(DICTIONARY_PACKS.map((p) => p.id)),
];
const BASE = '今天我们开会讨论了部署到库伯耐提斯的方案，然后用飞麦克记录客户的需求，nova desk 和 kube forge 都要升级到最新版本。';
const textOf = (n: number): string => BASE.repeat(Math.ceil(n / BASE.length) + 1).slice(0, n);

interface Run { rep: ReturnType<typeof buildDictionaryReplacer>; text: string; best: number }

/** How many times one run costs what the other costs. The two take turns, so a
 *  busy machine slows both, and each keeps its cheapest of 40 runs (best of five,
 *  one after the other, read 10.45 for a linear 4 beside a full check, 2026-12-28).
 *  One list means one replacer: of two, V8 may compile only one while the machine
 *  is busy, and the other stays about three times slower (16.3 for a linear 4).
 *  While the ratio is 10 or more they go on for up to 10 s; code that is slow in
 *  earnest gets no better by it. */
function costRatio(one: [TermRule[], string], other: [TermRule[], string]): number {
  const rep = buildDictionaryReplacer(one[0]);
  const [a, b] = [
    { rep, text: one[1], best: Infinity },
    { rep: other[0] === one[0] ? rep : buildDictionaryReplacer(other[0]), text: other[1], best: Infinity },
  ] as [Run, Run];
  const ratio = (): number => a.best / Math.max(b.best, 0.01);
  for (const r of [a, b]) r.rep.apply(r.text);
  const from = performance.now();
  for (let k = 0; k < 5 || ((k < 40 || ratio() >= 10) && performance.now() - from < 10_000); k += 1) {
    for (const r of [a, b]) {
      const t0 = performance.now();
      r.rep.apply(r.text);
      r.best = Math.min(r.best, performance.now() - t0);
    }
  }
  return ratio();
}

describe('the scan costs about the same for a long list as for a short one', () => {
  it('691 forms vs 23 forms on the same 2,000 characters: ratio under 10', () => {
    const big = bigList();
    expect(buildDictionaryReplacer(big).ruleCount).toBe(691);
    const small = packRules(DICTIONARY_PACKS.slice(0, 2).map((p) => p.id));
    const text = textOf(2000);
    const ratio = costRatio([big, text], [small, text]);
    expect(ratio).toBeLessThan(10);
  }, 120_000);

  it('and grows with the text, not faster: 8,000 vs 2,000 characters on 691 forms, ratio under 10 (linear is 4)', () => {
    const big = bigList();
    expect(costRatio([big, textOf(8000)], [big, textOf(2000)])).toBeLessThan(10);
  }, 120_000);
});

// Integration review finding 1b (2026-12-16): the first fix indexed only the
// literal start of each surface, up to its first optional space, and ran each
// candidate's regex. 800 aliases "的"x34 + " " + suffix all hung on one node:
// 1.6 s on 5,000 characters, 16 s on 50,000 (main: 3 ms). The scan now walks
// whole surfaces in a trie; these lists are the ones the review named, and the
// test counts the scan's own steps (no clock): per character of text, at most
// a small multiple of the longest form (40 characters by schema).
const id36 = (i: number, k: number): string => (i * 8 + k).toString(36).padStart(2, '0');
const terms = (alias: (i: number, k: number) => string): TermRule[] =>
  Array.from({ length: 100 }, (_, i) => ({ canonical: `Term${i}x`, aliases: Array.from({ length: 8 }, (_, k) => alias(i, k)) }));
/** 800 forms that are the same 37 characters with 3 spaces in different gaps:
 *  the one shape where several forms end at one node (deterministic). */
const spacedAlike = (): TermRule[] => {
  const triples: number[][] = [];
  for (let x = 0; x < 36; x += 1) for (let y = x + 1; y < 36; y += 1) for (let z = y + 1; z < 36; z += 1) triples.push([x, y, z]);
  // C(36, 3) = 7,140 gap sets; every eighth one gives 800 distinct forms.
  const forms = Array.from({ length: 800 }, (_, f) => {
    const gaps = new Set(triples[f * 8]!);
    let s = '';
    for (let j = 0; j < 37; j += 1) { s += '的'; if (gaps.has(j)) s += ' '; }
    return s;
  });
  return Array.from({ length: 100 }, (_, i) => ({ canonical: `Term${i}x`, aliases: forms.slice(i * 8, i * 8 + 8) }));
};
const STEP_CASES: Array<[string, () => TermRule[], (n: number) => string]> = [
  ['800 forms sharing "的"x34 before a space', () => terms((i, k) => '的'.repeat(34) + ' ' + HAN[(i * 8 + k) % 380]! + id36(i, k)), (n) => '的'.repeat(n)],
  ['800 mixed forms sharing "的"x36 before a Latin suffix', () => terms((i, k) => '的'.repeat(36) + 'z' + id36(i, k)), (n) => '的'.repeat(n)],
  ['800 forms "a a a … a" + suffix (main itself takes 5 s on 50,000)', () => terms((i, k) => 'a '.repeat(17) + 's' + id36(i, k)), (n) => 'a '.repeat(n / 2)],
  ['forms that are prefixes of each other', () => [{ canonical: 'Chain', aliases: [...Array.from({ length: 40 }, (_, l) => 'a'.repeat(l + 1)), ...Array.from({ length: 38 }, (_, l) => '的'.repeat(l + 1) + 'a')] }], (n) => ('的'.repeat(39) + 'ab').repeat(Math.ceil(n / 41)).slice(0, n)],
  ['a text of blanks only', () => terms((i, k) => '的'.repeat(34) + ' ' + HAN[(i * 8 + k) % 380]! + id36(i, k)), (n) => ' \t　'.repeat(n).slice(0, n)],
  ['800 forms that are the same characters spaced differently, blanks in every gap', spacedAlike, (n) => '的 '.repeat(n / 2)],
  ['691 forms (100 terms x 8 aliases + every pack) on ordinary text', bigList, textOf],
  ['691 forms on one repeated letter', bigList, (n) => 'a'.repeat(n)],
  ['691 forms on a. repeated', bigList, (n) => 'a.'.repeat(n / 2)],
  ['691 forms on a- repeated', bigList, (n) => 'a-'.repeat(n / 2)],
  ['691 forms on repeated digits', bigList, (n) => '1'.repeat(n)],
];

describe('the scan does a bounded amount of work per character, whatever the list', () => {
  for (const [name, rules, text] of STEP_CASES) {
    it(`${name}: steps per character ≤ 3 x 40, same at 5,000 and 50,000 characters`, () => {
      const rep = buildDictionaryReplacer(rules());
      const perChar: number[] = [];
      for (const n of [5_000, 50_000]) {
        const t = text(n);
        rep.apply(t);
        expect(typeof rep.lastScanSteps).toBe('number');
        perChar.push(rep.lastScanSteps! / t.length);
      }
      expect(perChar[0]).toBeGreaterThan(0.5); // the counter is not blind
      expect(Math.max(...perChar)).toBeLessThanOrEqual(120);
      expect(perChar[1]! / perChar[0]!).toBeLessThan(1.2); // linear in the text
    }, 120_000);
  }

  it('the forms named in the review keep their meaning (positive control)', () => {
    const rep = buildDictionaryReplacer(STEP_CASES[0]![1]());
    const form = '的'.repeat(34) + ' ' + HAN[3]! + id36(0, 3);
    expect(rep.apply(`说${form}了`)).toBe('说Term0x了');
    expect(rep.apply(`说${form.replace(' ', '　\t')}了`)).toBe('说Term0x了');
    const spaced = spacedAlike();
    const one = spaced[5]!.aliases![2]!;
    expect(buildDictionaryReplacer(spaced).ruleCount).toBe(900);
    expect(buildDictionaryReplacer(spaced).apply(one.replace(/ /g, ''))).toBe('Term0x'); // no blanks: the first form in order wins
    expect(buildDictionaryReplacer(spaced).apply(one)).toBe('Term5x'); // blanks where only that form allows them
    expect(buildDictionaryReplacer(spaced).apply('的 '.repeat(36) + '的')).toBe('的 '.repeat(36) + '的'); // no form allows blanks everywhere
  });

  it('800 forms sharing a long start cost about what 23 forms cost on the same 2,000 characters: ratio under 10', () => {
    const shared = STEP_CASES[0]![1]();
    const small = packRules(DICTIONARY_PACKS.slice(0, 2).map((p) => p.id));
    const text = '的'.repeat(2000);
    expect(costRatio([shared, text], [small, text])).toBeLessThan(10);
  }, 120_000);
});

// Review of 0fba9e379: the index compiled one RegExp per new character class,
// so 100 x 9 forms of 40 distinct ideographs (36,000 characters, a valid list)
// cost 140-230 ms and 17.5 MB to build (main 1-8 ms). A caseless character is
// its own class and needs no RegExp. Counted, not timed.
describe('building the index for many distinct caseless characters', () => {
  const ideographs = (): TermRule[] => {
    const cps: number[] = [];
    for (let cp = 0x4e00; cp <= 0x9fff && cps.length < 36_000; cp += 1) cps.push(cp);
    for (let cp = 0x3400; cp <= 0x4dbf && cps.length < 36_000; cp += 1) cps.push(cp);
    for (let cp = 0x20000; cps.length < 36_000; cp += 1) cps.push(cp);
    let q = 0;
    const form = (): string => String.fromCodePoint(...cps.slice(q, (q += 40)));
    return Array.from({ length: 100 }, () => ({ canonical: form(), aliases: Array.from({ length: 8 }, form) }));
  };

  it('compiles no RegExp per character (36,000 distinct ideographs)', () => {
    const rules = ideographs();
    const Original = globalThis.RegExp;
    let built = 0;
    globalThis.RegExp = new Proxy(Original, { construct(target, args, newTarget) { built += 1; return Reflect.construct(target, args, newTarget); } });
    let rep: ReturnType<typeof buildDictionaryReplacer>;
    try { rep = buildDictionaryReplacer(rules); } finally { globalThis.RegExp = Original; }
    expect(rep.ruleCount).toBe(800);
    expect(built).toBeLessThan(50);
    // positive control: the counter sees a cased list's classes
    built = 0;
    globalThis.RegExp = new Proxy(Original, { construct(target, args, newTarget) { built += 1; return Reflect.construct(target, args, newTarget); } });
    try { buildDictionaryReplacer([{ canonical: 'Kubernetes', aliases: ['kube rnetes'] }]); } finally { globalThis.RegExp = Original; }
    expect(built).toBeGreaterThan(5);
    // and the forms still replace
    const alias = rules[7]!.aliases![3]!;
    expect(rep.apply(`说${alias}了`)).toBe(`说${rules[7]!.canonical}了`);
  });

  it('isCaseless(c) ⇒ c is alone in its `iu` class, for ALL code points', () => {
    const esc = (x: string): string => x.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
    const all: string[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp += 1) if (cp < 0xd800 || cp > 0xdfff) all.push(String.fromCodePoint(cp));
    // lone surrogates last, lows before highs, so no two of them pair up
    for (let cp = 0xdc00; cp <= 0xdfff; cp += 1) all.push(String.fromCharCode(cp));
    for (let cp = 0xd800; cp <= 0xdbff; cp += 1) all.push(String.fromCharCode(cp));
    const ALL = all.join('');
    const alone = all.filter(isCaseless);
    expect(alone.length).toBeGreaterThan(1_000_000);
    // A `iu` class [block] matches every character whose class meets the
    // block; if each member is alone, that is exactly the block's own members.
    const extras: number[] = [];
    for (let k = 0; k < alone.length; k += 32_768) {
      const block = alone.slice(k, k + 32_768);
      const hits = ALL.match(new RegExp(`[${block.map(esc).join('')}]`, 'giu'))?.length ?? 0;
      if (hits !== block.length) extras.push(k);
    }
    expect(extras).toEqual([]);
    // positive control: the same count sees a cased character's partners
    expect(ALL.match(new RegExp('[k]', 'giu'))?.length).toBe(3); // k, K, Kelvin sign
  }, 120_000);
});

describe('what the scan must keep', () => {
  it('a match that cuts into a correct term is skipped, also on a character outside the BMP', () => {
    const rules: TermRule[] = [{ canonical: 'creamnode', aliases: ['𠀀𠀁'] }, { canonical: '𠀀𠀁 中继' }];
    expect(buildDictionaryReplacer(rules).apply('𠀀𠀁 中继')).toBe('𠀀𠀁 中继');
    // positive control: outside the protected term the alias still applies
    expect(buildDictionaryReplacer(rules).apply('𠀀𠀁中')).toBe('creamnode中');
  });

  it('case-insensitive matching reaches every character the regex `iu` flag treats as equal', () => {
    // Kelvin sign and K, long s and s, final sigma and sigma, micro sign and mu.
    const rep = buildDictionaryReplacer([{ canonical: 'Kubectl' }, { canonical: 'Stop' }, { canonical: 'σοφία' }, { canonical: 'μs' }]);
    expect(rep.apply('run Kubectl now')).toBe('run Kubectl now');
    expect(rep.apply('ſtop here')).toBe('Stop here');
    expect(rep.apply('ΣΟΦΊΑ')).toBe('σοφία');
    expect(rep.apply('5 µs')).toBe('5 μs');
  });

  it('caseKey gives every pair the `iu` flag treats as equal the same key (all cased code points)', () => {
    const cased: string[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp += 1) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const c = String.fromCodePoint(cp);
      if (c.toLowerCase() !== c || c.toUpperCase() !== c) cased.push(c);
    }
    const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const keyGroups = new Map<string, string[]>();
    for (const c of cased) { const k = caseKey(c); keyGroups.set(k, [...(keyGroups.get(k) ?? []), c]); }
    const misses: string[] = [];
    // Each character's `iu` class, read off one regex over every cased character.
    for (const a of cased) {
      const re = new RegExp(`^${esc(a)}$`, 'iu');
      const key = caseKey(a);
      for (const b of cased) if (b !== a && re.test(b) && caseKey(b) !== key) misses.push(`${a}~${b}`);
    }
    expect(cased.length).toBeGreaterThan(2000); // the sweep is not blind
    expect(misses).toEqual([]);
  }, 120_000);
});
