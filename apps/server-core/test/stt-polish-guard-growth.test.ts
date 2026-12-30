// What the whole polish check costs on text made to be slow (06 §5, block of
// 2026-12-28). A relay has one thread for everybody: "cat cat cat…" answered
// with "sun sun sun…" at 40,000 characters held it for more than five minutes,
// because a word, a pattern or a place was compared with every other one.
//
// No time limit: a busy machine is slow with everything. Each row is a text and
// an answer at two lengths, one four times the other, and what is compared is:
//   - how often each block of the check runs (V8's block coverage), the same
//     number on any machine. Not in it: stt-char-diff.ts and
//     stt-guard-near-words.ts, which compare 32 letters at a time and count
//     their own steps (their tests), and work inside a regular expression;
//   - for the texts that patterns were slow on, the processor time of this
//     thread, long against short, the least of a few tries.
//
// REVERSE CONTROL (this file against the check as it was at b0ee9a374), red:
//   - steps: a word answered with another 15.9, words of the same letters 16.0,
//     one Latin word 15.7, fillers 12.8, negations and a clause 11.8, number
//     words 7.6 (now 2.8 to 4.1, every row);
//   - steps, with only main-guard/stt-polish-guard-cjk.ts as it was: Korean words
//     answered with others 29.3, Russian words 6.9 (now 4.0 both);
//   - time: every row, 15.2, 16.4, 8.1, 15.6 and 7.2 (now under 5).
// The other rows were in order before and are here to stay so.
// Not seen here (NR-445): a `justBefore` that hands over the whole text, and a
// `kept` that keeps nothing. Both leave every row green.
import { Session } from 'node:inspector';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkMeaningPreserved } from '../src/stt/stt-polish-guard';

let seed = 7;
const rnd = (n: number): number => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return Math.floor(seed / 65536) % n; };
const over = (unit: string) => (n: number): string => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
/** Text made of pieces drawn by lot. */
const drawn = (piece: () => string) => (n: number): string => { let s = ''; while (s.length < n) s += piece(); return s.slice(0, n); };
const letters = (n: number, from = 'abcdefghijklmnopqrstuvwxyz'): string => Array.from({ length: n }, () => from[rnd(from.length)]).join('');
/** The letters of one word in another order: as long as the others and of the same letters. */
const shuffled = (word: string): string => { const l = [...word]; for (let i = l.length - 1; i > 0; i--) { const j = rnd(i + 1); [l[i], l[j]] = [l[j]!, l[i]!]; } return l.join(''); };
const dropLast = (raw: string): string => raw.slice(0, -1);

type Make = (n: number) => string;
type Row = [name: string, language: string, raw: Make, answer: Make | null, terms?: readonly string[]];
const SUN = over('sun ');
const ROWS: Row[] = [
  // repeated words
  ['a word, answered with another', 'en', over('cat '), SUN],
  ['words of the same letters, all different', 'en', drawn(() => `${shuffled('abcdefghijklmnopqrstuvwxyzabcdefghijklmn')} `), drawn(() => `${shuffled('abcdefghijklmnopqrstuvwxyzabcdefghijklmn')} `)],
  ['fillers, answered with a word of the list', 'en', over('um '), SUN, ['sun', 'cat']],
  ['a Chinese word, set apart', 'zh', over('打开'), (n) => [...over('打开')(n)].join(' ').slice(0, n)],
  ['Korean words, all different', 'ko', drawn(() => `${String.fromCharCode(0xac00 + rnd(11_000), 0xac00 + rnd(11_000))} `), null],
  ['Korean words, answered with others', 'ko', drawn(() => `${Array.from({ length: 8 }, () => String.fromCharCode(0xac00 + rnd(140))).join('')} `), drawn(() => `${Array.from({ length: 8 }, () => String.fromCharCode(0xac00 + rnd(140))).join('')} `)],
  ['Russian words, answered with others', 'ru', drawn(() => `в${letters(4, 'абвгдежзийкл')} `), drawn(() => `в${letters(4, 'абвгдежзийкл')} `)],
  ['negations and a clause', 'ja', over('行きません、'), null],
  // one giant word
  ['one Latin word', 'en', (n) => letters(n), SUN],
  ['one French word of n\'', 'fr', over("n'"), null],
  ['one Russian word of ё', 'ru', over('ё'), null],
  ['one Russian word', 'ru', (n) => letters(n, 'абвгдежзийклмнопрстуф'), null],
  ['one Korean word', 'ko', over('안'), null],
  // only punctuation, only spaces
  ['quotation marks', 'en', (n) => `a${over('"')(n)}b`, null],
  ['full stops', 'en', (n) => `a${over('.')(n)}b`, null],
  ['spaces', 'fr', (n) => `a${over(' ')(n)}b`, null],
  ['line ends', 'en', (n) => `a${over('\n')(n)}b`, null],
  // only digits
  ['digits', 'en', (n) => letters(n, '0123456789'), null],
  ['thousands', 'en', (n) => `1${over(',000')(n)}`, null],
  ['Chinese digits', 'zh', over('一'), null],
  ['number words', 'en', over('twenty five '), null],
  // scripts mixed
  ['all scripts', 'zh', over('cat 打开不三한국 дом カタ，5 comma '), null],
  ['spoken commands', 'zh', over('逗号三点'), (n) => over('，3.')(n >> 1)],
];

const text = ([, , raw, answer]: Row, n: number): [string, string] => { const r = raw(n).trim(); return [r, (answer === null ? dropLast(r) : answer(n)).trim()]; };
const check = ([raw, answer]: [string, string], [, language, , , terms]: Row): void => {
  checkMeaningPreserved(raw, answer, { strength: 'smooth', language, lineBreaks: true, declaredTerms: terms });
};

const session = new Session();
interface Script { url: string; functions: { ranges: { count: number }[] }[] }
const post = (method: string, params: object = {}): { result: Script[] } => {
  let out: unknown;
  session.post(method, params, (err, r) => { if (err) throw err; out = r; }); // answered at once for a session of one's own thread
  return out as { result: Script[] };
};
const FILES = /\/stt\/(?!stt-char-diff|stt-guard-near-words)[^?]*\.ts/u;
/** How many times a block of the check ran. */
function steps(run: () => void): number {
  post('Profiler.takePreciseCoverage'); // sets the counts back
  run();
  return post('Profiler.takePreciseCoverage').result.filter((s) => FILES.test(s.url))
    .flatMap((s) => s.functions.flatMap((f) => f.ranges)).reduce((sum, r) => sum + r.count, 0);
}

describe('four times the text is about four times the steps', () => {
  beforeAll(() => { session.connect(); post('Profiler.enable'); post('Profiler.startPreciseCoverage', { callCount: true, detailed: true }); });
  afterAll(() => { post('Profiler.stopPreciseCoverage'); post('Profiler.disable'); session.disconnect(); });
  it.each(ROWS)('%s', (...row) => {
    const [small, large] = [text(row, 2_500), text(row, 10_000)];
    check(small, row); // the lists are read once per process
    const [one, four] = [steps(() => check(small, row)), steps(() => check(large, row))];
    expect(one).toBeGreaterThan(1_000); // the counter sees the work at all
    expect(four / one).toBeGreaterThan(2); // the long one was read too, not refused at the first word
    expect(four / one).toBeLessThan(5); // measured 2.8 to 4.1
  }, 120_000);
});

/** Processor time of this thread for one check, in milliseconds: the least of `tries`. */
function cost(line: [string, string], row: Row, tries: number): number {
  let least = Infinity;
  for (let k = 0; k < tries; k++) {
    const before = process.cpuUsage();
    check(line, row);
    const used = process.cpuUsage(before);
    least = Math.min(least, (used.user + used.system) / 1000);
  }
  return least;
}

describe('nor does a pattern read the text again from every place in it', () => {
  // The texts one pattern after another was slow on, and nothing else is.
  const PATTERNS: Row[] = [
    ['a Russian word of ё', 'ru', over('ё'), null],
    ['a Russian word', 'ru', (n) => letters(n, 'абвгдежзийклмнопрстуф'), null],
    ["a French word of n'", 'fr', over("n'"), null],
    ['spaces, in French', 'fr', (n) => `a${over(' ')(n)}b`, null],
    ['a Chinese number of 万', 'zh', over('万'), null],
  ];
  it.each(PATTERNS)('%s', (...row) => {
    const [small, large] = [text(row, 2_500), text(row, 10_000)];
    cost(small, row, 3); // the code is warm
    const growth = (): number => {
      const one = cost(small, row, 5);
      const four = cost(large, row, 2);
      return four < 40 ? 0 : four / one; // so little is not to be measured
    };
    let grew = growth();
    if (grew >= 7) grew = Math.min(grew, growth());
    expect(grew).toBeLessThan(7);
  }, 120_000);
});
