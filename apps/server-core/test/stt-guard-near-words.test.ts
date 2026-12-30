// The polish check looks for a near spelling of every word that left a changed
// stretch among the words that came into it, and reads what stands before every
// word, number and command. Both were done in the plain way: every word against
// every word, and a pattern over the whole text so far (06 §5, block of
// 2026-12-28). Pinned here:
//   - the quick answer is the one the plain way gives;
//   - the comparison of words costs about four times as much for four times the text
//     (stt-polish-guard-growth.test.ts asks that of the whole check).
//
// REVERSE CONTROLS (each seen red with this file, then put back):
//   - the part of the table in `within` one block too narrow ⇒ the first case;
//   - `nearWords` without the words that begin alike ⇒ the second case;
//   - `nearWords` keeps no answer, or compares a word as often as it is there ⇒ the work case;
//   - `sentenceStartsAt` or `digitBefore` stops at a space, `blankRanges` passes over a range
//     that overlaps the one before, `firstAround` takes only the last span ⇒ their cases;
//   - `countNePlus` allows three words between ⇒ the last case.
import { describe, expect, it } from 'vitest';
import { blankRanges, digitBefore, firstAround, runStart, sentenceStartsAt } from '../src/stt/stt-guard-look-back';
import { nearSet, nearSteps, nearWords } from '../src/stt/stt-guard-near-words';
import { lemmaClasses, lemmaCount } from '../src/stt/stt-polish-guard-lemmas';

let seed = 20261229;
const rnd = (n: number): number => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return Math.floor(seed / 65536) % n; };
const pick = <T>(xs: readonly T[]): T => xs[rnd(xs.length)]!;
const many = <T>(n: number, f: (i: number) => T): T[] => Array.from({ length: n }, (_v, i) => f(i));

/** The table, cell by cell. */
function distance(a: readonly string[], b: readonly string[]): number {
  let above = many(b.length + 1, (j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(above[j]! + 1, row[j - 1]! + 1, above[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    above = row;
  }
  return above[b.length]!;
}
/** A word and what becomes of it when some letters change and a piece moves. */
function twoWords(longest: number): [string[], string[]] {
  const letters = [...'abcdefgh'].slice(0, 1 + rnd(8));
  const a = many(1 + rnd(longest), () => pick(letters));
  const b = [...a];
  for (let k = rnd(1 + (a.length >> 1)); k > 0; k--) {
    const at = rnd(b.length + 1);
    const how = rnd(4);
    if (how === 0) b.splice(at, 1); else if (how === 1) b.splice(at, 0, pick(letters)); else if (how === 2) b.splice(at, 1, pick(letters));
    else { const piece = b.splice(at, rnd(40)); b.splice(rnd(b.length + 1), 0, ...piece); }
  }
  return [a, b];
}

describe('the quick comparison of words answers as the plain one', () => {
  it('nearSet: is the distance at most the limit?', () => {
    let near = 0;
    let asked = 0;
    for (let r = 0; r < 1500; r++) {
      const [a, b] = twoWords(r % 5 === 0 ? 260 : 45);
      if (b.length === 0) continue;
      const d = distance(a, b);
      for (const limit of [d - 1, d, d + 1, rnd(a.length + 1), Math.floor(a.length / 3)]) {
        if (limit < 0) continue;
        const is = nearSet([{ letters: b, size: b.length, of: null }], () => limit)(a, a.length, () => true);
        expect([a.join(''), b.join(''), limit, is]).toEqual([a.join(''), b.join(''), limit, d <= limit]);
        asked += 1;
        if (is) near += 1;
      }
    }
    expect(near).toBeGreaterThan(asked / 10);
    expect(near).toBeLessThan(asked * 0.9);
  }, 60_000);

  it('nearWords: the same family, and not refused', () => {
    const stem = (w: string): string => w.replace(/s$/u, '');
    const except = (w: string, u: string): boolean => w.length % 3 === 0 && u.startsWith('a');
    const family = (a: string, b: string): boolean => {
      if (distance([...a], [...b]) <= Math.max(1, Math.floor(Math.max([...a].length, [...b].length) / 3))) return true;
      let p = 0;
      while (p < a.length && p < b.length && a[p] === b[p]) p += 1;
      return p >= 4 && p >= 0.6 * Math.min(a.length, b.length);
    };
    let yes = 0;
    let byStart = 0;
    for (let r = 0; r < 400; r++) {
      const made = many(12, () => (rnd(3) === 0 ? pick(['import', 'export', 'internationalisation', 'interval', 'дом', '3', 'été', 'étés', 'cats']) : twoWords(11)[1].join('')));
      const words = made.map((w) => (rnd(4) === 0 ? `${w.slice(0, 5)}${twoWords(14)[0].join('')}` : w)).filter((w) => w !== '');
      const near = nearWords(words, stem, except);
      for (const w of [...words.slice(0, 3), ...many(6, () => twoWords(11)[0].join('')), 'internal', 'cat']) {
        const plain = words.some((u) => /^\p{Script=Latin}/u.test(u) && family(stem(w), stem(u)) && !except(w, u));
        expect([w, words, near(w)]).toEqual([w, words, plain]);
        if (plain) yes += 1;
        if (plain && !words.some((u) => distance([...stem(w)], [...stem(u)]) <= Math.max(1, Math.floor(Math.max(stem(w).length, stem(u).length) / 3)))) byStart += 1;
      }
    }
    expect(yes).toBeGreaterThan(300);
    expect(byStart).toBeGreaterThan(5); // some are kin only by how they begin
  });

  it('four times the words are about four times the work', () => {
    const work = (words: readonly string[], asked: readonly string[]): number => {
      const before = nearSteps.count;
      const near = nearWords(words, (w) => w, () => false);
      for (const w of asked) near(w);
      return nearSteps.count - before;
    };
    // One word over and over: compared once. (The plain way: 16 times.)
    expect(work(many(12_000, () => 'sun'), many(12_000, () => 'cat'))).toBeLessThan(20);
    // One word that is the whole text: 32 letters at a time.
    const giant = (n: number, letters: string): string => many(n, () => pick([...letters])).join('');
    expect(work([giant(20_000, 'abcdefgh')], [giant(20_000, 'abcdefgh')])).toBeLessThan(20_000 * 700);
    // Words of few different letters, all different: words whose lengths or letters say no are passed over.
    const different = (n: number, letters: string): string[] => many(n, (i) => [...i.toString(letters.length)].map((c) => letters[Number.parseInt(c, 36)]).join('').padStart(6, letters[0]));
    expect(work(different(4_000, 'abcdefgh'), different(4_000, 'ijklmnop'))).toBeLessThan(4_000 * 4_000 + 100_000);
  });
});

describe('what stands before a place, read from that place', () => {
  const PIECES = ['a', 'b1', ' ', '. ', '“', '不', '3', '   ', 'word ', '’', "'", '-', '𝒳', '😀', '\n', '(', '３', '。', "n'"];
  it('says what the pattern over the text so far says', () => {
    let yes = 0;
    for (let r = 0; r < 3000; r++) {
      const s = many(1 + rnd(14), () => pick(PIECES)).join('');
      const at = rnd(s.length + 1);
      const sofar = s.slice(0, at);
      const starts = /(?:^|[.!?:;。！？\n«»“"])[\s\p{Pi}\p{Ps}]*$/u.test(sofar);
      if (starts) yes += 1;
      expect([s, at, sentenceStartsAt(s, at)]).toEqual([s, at, starts]);
      expect([s, at, digitBefore(s, at)]).toEqual([s, at, /\d\s*$/u.test(sofar)]);
      for (const one of ["[-'’]", '\\p{L}', '[\\p{L}\\p{N} ]']) {
        expect([s, at, one, runStart(s, at, new RegExp(one, 'u'))]).toEqual([s, at, one, new RegExp(`(?:${one})*$`, 'u').exec(sofar)!.index]);
      }
    }
    expect(yes).toBeGreaterThan(300);
  });
  it('blankRanges blanks as one range after another did', () => {
    for (let r = 0; r < 500; r++) {
      const s = many(30, () => pick(PIECES)).join('');
      const ranges = many(rnd(6), () => { const at = rnd(s.length); return [at, at + rnd(s.length - at + 1)] as const; });
      let plain = s;
      for (const [at, end] of ranges) plain = plain.slice(0, at) + ' '.repeat(end - at) + plain.slice(end);
      expect(blankRanges(s, ranges)).toBe(plain);
    }
  });
  it('firstAround finds the first of the spans that holds a place', () => {
    let found = 0;
    for (let r = 0; r < 2000; r++) {
      const spans = many(1 + rnd(4), () => { let at = 0; return many(rnd(6), () => { at += rnd(4); const from = at; at += 1 + rnd(5); return [from, at] as [number, number]; }); }).flat();
      const from = rnd(30) - 1;
      const to = from + rnd(5);
      const plain = spans.findIndex(([s, e]) => from >= s && to <= e);
      if (plain >= 0) found += 1;
      expect([spans, from, to, firstAround(spans)(from, to)]).toEqual([spans, from, to, plain]);
    }
    expect(found).toBeGreaterThan(300);
  });
});

describe('the words of a language counted without reading a stretch twice', () => {
  const PARTS = ['ne ', "n'", 'n’', 'plus', 'plus ', 'est ', 'pas ', 'personne', 'personne ', 'une ', 'la  ', 'on ', 'peut ', 'peut', 'pouvons ', 'plus-', 'qu’', 'été ', ', ', '. ', '   ', 'a', "l'", 'nous ', 'doit ', 'devons ', 'devrait '];
  it('count says how often the pattern matches', () => {
    const counted = lemmaClasses('fr').filter((c) => c.count !== undefined);
    expect(counted.length).toBeGreaterThan(10);
    const seen = new Set<string>();
    for (let r = 0; r < 4000; r++) {
      const text = many(1 + rnd(12), () => pick(PARTS)).join('');
      for (const c of counted) {
        const plain = text.match(c.re)?.length ?? 0;
        if (plain > 0) seen.add(c.key);
        if (lemmaCount(c, text) !== plain) expect([text, c.key, lemmaCount(c, text)]).toEqual([text, c.key, plain]);
      }
    }
    expect(seen).toContain('fr:ne-plus');
    expect(seen).toContain('fr:personne');
    expect(seen.size).toBeGreaterThan(4);
  });
});
