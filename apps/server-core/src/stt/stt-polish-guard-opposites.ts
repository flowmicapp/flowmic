// A polish that wrote the opposite of what was said, another unit of measure,
// or another permission (04 §3.3-d, block of 2026-12-28).
//
// Why: the content check compares Chinese and Japanese by sound and by edit
// budget, and other languages by spelling, so it accepted
//   '访问量增加了' -> '访问量减少了', '老板允许上线' -> '老板禁止上线',
//   '每次吃两百毫克' -> '每次吃两百克', 'это надо выключить' -> 'включить'.
// Every user meets this, with or without a vocabulary. A change of that kind is a repair of the
// hearing only when the two sound the same, and no pair of the list does.
//
// What is read, and nothing else:
//   · opposites: the two texts are laid side by side; in a stretch the polish
//     rewrote, a word of one side of a group where the other side was said. A
//     word that was only dropped, repeated or moved is not judged here;
//   · units: the units after numbers, in order; one replaced by another;
//   · a name eaten by an English word: 张瑞sign -> 张resign.
// A word the speaker himself put in the place of another is his (stt-polish-guard-corrected.ts).
//
// It only ever refuses, and it is asked after everything else accepted
// (stt-polish-guard.ts checkMeaningPreserved). Pure, no I/O.

import { TRAD_SIMP_PAIR_LIST } from './stt-polish-guard-cjk-tables';
import { corrections, hisOwnWords, type Correction } from './stt-polish-guard-corrected';
import { baseLanguage } from './stt-polish-guard-lang';
import { endsName } from './stt-polish-guard-name-end';
import { readNumbers } from './stt-polish-guard-numbers';
import { AFTER, MORE_TRADITIONAL, OPPOSITES } from './stt-polish-guard-opposites-data';
import { UNITS } from './stt-polish-guard-units-data';

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー]/u;
const pairsOf = (list: readonly string[]): [string, string][] => list.filter((p) => [...p].length === 2).map((p) => { const [s, t] = [...p] as [string, string]; return [t, s]; });
const TO_SIMPLIFIED: ReadonlyMap<string, string> = new Map([...pairsOf(TRAD_SIMP_PAIR_LIST), ...pairsOf(MORE_TRADITIONAL.trim().split(/\s+/u))]);

/** Lower case, accents off Latin letters, ё as е; Chinese to simplified when asked. Keeps no offsets. */
function fold(s: string, simplify: boolean): string {
  const plain = s.normalize('NFC').toLowerCase().replace(/ё/gu, 'е').replace(/’/gu, "'")
    .replace(/[À-ɏ]/gu, (c) => c.normalize('NFD').replace(/\p{M}/gu, ''))
    .replace(/(?<![\p{L}.])([ap])\.[^\S\n]?m(?:\.|(?!\p{L}))/gu, '$1m'); // 5 p.m., 5 p. m.
  return simplify ? [...plain].map((c) => TO_SIMPLIFIED.get(c) ?? c).join('') : plain;
}

/** What a word stands for: `group:side` of an opposite, or the line numbers of a unit. */
type Marks = readonly number[];
interface Lexicon {
  whole: Map<string, number[]>;
  stems: Map<string, number[]>;
  /** Read only where a word begins (Korean). */
  starts: Map<string, number[]>;
  /** Read only within so many words after another word (turn it on). */
  after: Map<string, { mark: number; word: RegExp; not: RegExp | undefined; within: number }[]>;
  longest: number;
}

function lexicon(): Lexicon { return { whole: new Map(), stems: new Map(), starts: new Map(), after: new Map(), longest: 0 }; }
function put(lex: Lexicon, word: string, mark: number): void {
  const key = word.replace(/^\^|\*$/gu, '');
  const table = word.endsWith('*') ? lex.stems : word.startsWith('^') ? lex.starts : lex.whole;
  table.set(key, [...(table.get(key) ?? []), mark]);
  lex.longest = Math.max(lex.longest, key.length);
}

/** A mark is group * SIDES + side. */
const SIDES = 4;
const opposites = new Map<string, Lexicon>();
function oppositesOf(lang: string): Lexicon {
  let lex = opposites.get(lang);
  if (lex === undefined) {
    lex = lexicon();
    const lines = (OPPOSITES[lang] ?? '').trim().split('\n');
    for (const [g, line] of lines.entries()) {
      for (const [side, words] of line.split('/').entries()) for (const w of words.trim().split(/\s+/u)) put(lex, w, g * SIDES + side);
    }
    for (const [n, { after, not, within, words }] of (AFTER[lang] ?? []).entries()) {
      for (const [side, list] of words.split('/').entries()) for (const w of list.trim().split(/\s+/u)) {
        lex.after.set(w, [...(lex.after.get(w) ?? []), { mark: (lines.length + n) * SIDES + side, word: after, not, within }]);
      }
    }
    opposites.set(lang, lex);
  }
  return lex;
}
let units: { free: Lexicon; counted: Lexicon } | null = null;
function unitTables(): { free: Lexicon; counted: Lexicon } {
  if (units === null) {
    units = { free: lexicon(), counted: lexicon() };
    for (const [i, line] of UNITS.trim().split('\n').entries()) {
      for (const w of line.split(/\s+/u)) {
        // A counted word is asked for only after a number, a free one always.
        if (w.startsWith('~')) put(units.counted, w.slice(1), i);
        else { put(units.free, w, i); put(units.counted, w, i); }
      }
    }
  }
  return units;
}

function wordMarks(lex: Lexicon, w: string): number[] {
  const out = [...(lex.whole.get(w) ?? [])];
  for (let n = Math.min(w.length, lex.longest); n >= 3; n--) out.push(...(lex.stems.get(w.slice(0, n)) ?? []));
  return out;
}
/** The longest listed word that begins at `i` of a text without spaces. */
function longestAt(lex: Lexicon, s: string, i: number): { end: number; marks: Marks } | null {
  const begins = lex.starts.size > 0 && !/\p{Script=Hangul}/u.test(s[i - 1] ?? '');
  for (let n = Math.min(lex.longest, s.length - i); n >= 1; n--) {
    const w = s.slice(i, i + n);
    const marks = lex.whole.get(w) ?? (begins ? lex.starts.get(w) : undefined);
    if (marks !== undefined) return { end: i + n, marks };
  }
  return null;
}

interface Tok { text: string; at: number; marks: Marks }
/** A word of an alphabet, digits, or one character. */
const PIECE = /[\p{Script=Latin}\p{Script=Cyrillic}]+(?:'[\p{Script=Latin}]+)*|\p{Nd}+|[^\s\p{P}]/uy;

function read(s: string, lexes: readonly Lexicon[]): Tok[] {
  const out: Tok[] = [];
  const beside = (l: Lexicon, w: string): number[] => (l.after.get(w) ?? [])
    .filter((a) => {
      const near = out.slice(-a.within).reverse().find((t) => a.word.test(t.text) || a.not?.test(t.text) === true);
      return near !== undefined && a.word.test(near.text);
    }).map((a) => a.mark);
  for (let i = 0; i < s.length;) {
    if (CJK.test(s[i]!)) {
      const hits = lexes.map((l) => longestAt(l, s, i)).filter((h) => h !== null);
      const end = Math.max(i + 1, ...hits.map((h) => h.end));
      out.push({ text: s.slice(i, end), at: i, marks: hits.filter((h) => h.end === end).flatMap((h) => h.marks) });
      i = end;
      continue;
    }
    PIECE.lastIndex = i;
    const w = PIECE.exec(s)?.[0];
    if (w === undefined) { i += 1; continue; }
    out.push({ text: w, at: i, marks: lexes.flatMap((l) => [...wordMarks(l, w), ...beside(l, w)]) });
    i += w.length;
  }
  return out;
}

/** Stretches where the two lists differ, as index pairs: a [i, j) became b [k, l). */
interface Gap { i: number; j: number; k: number; l: number }
/** Table cells past which the lists are not laid side by side (a text of about 700 characters rewritten whole). */
const MAX_CELLS = 500_000;
function gaps<T>(a: readonly T[], b: readonly T[], same: (x: T, y: T) => boolean): Gap[] | null {
  let pre = 0;
  while (pre < a.length && pre < b.length && same(a[pre]!, b[pre]!)) pre += 1;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && same(a[a.length - 1 - suf]!, b[b.length - 1 - suf]!)) suf += 1;
  const n = a.length - pre - suf;
  const m = b.length - pre - suf;
  if ((n + 1) * (m + 1) > MAX_CELLS) return null;
  const w = m + 1;
  const dp = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) dp[i * w + j] = same(a[pre + i]!, b[pre + j]!) ? dp[(i + 1) * w + j + 1]! + 1 : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
  }
  const out: Gap[] = [];
  for (let i = 0, k = 0; i < n || k < m;) {
    if (i < n && k < m && same(a[pre + i]!, b[pre + k]!)) { i += 1; k += 1; continue; }
    const g = { i: pre + i, j: 0, k: pre + k, l: 0 };
    while ((i < n || k < m) && !(i < n && k < m && same(a[pre + i]!, b[pre + k]!))) {
      if (k >= m || (i < n && dp[(i + 1) * w + k]! >= dp[i * w + k + 1]!)) i += 1; else k += 1;
    }
    out.push({ ...g, j: pre + i, l: pre + k });
  }
  return out;
}

const marksIn = (toks: readonly Tok[]): Set<number> => new Set(toks.flatMap((t) => t.marks));
/** A side written in the stretch where only another side of its group was said, and not by the speaker's own correction. */
function turned(said: readonly Tok[], written: readonly Tok[], his: (marks: readonly number[], replaced: Tok[]) => boolean): boolean {
  const s = marksIn(said);
  const w = marksIn(written);
  if (s.size === 0 || w.size === 0) return false;
  for (const mark of w) {
    const group = Math.floor(mark / SIDES);
    const sides = [...s].filter((x) => Math.floor(x / SIDES) === group);
    if (sides.length === 0 || sides.includes(mark)) continue;
    // "with out" written "without" changed the spacing only.
    if (said.map((t) => t.text).join('') === written.map((t) => t.text).join('')) return false;
    if (!his([mark], said.filter((t) => t.marks.some((x) => sides.includes(x))))) return true;
  }
  return false;
}

/** The lists to read: the session language, English everywhere, and the scripts on the page. */
function languagesOf(text: string, lang: string | undefined): string[] {
  const out = new Set(['en']);
  if (lang !== undefined && OPPOSITES[lang] !== undefined) out.add(lang);
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) out.add('ja');
  else if (lang !== 'ja' && /\p{Script=Han}/u.test(text)) out.add('zh');
  if (/\p{Script=Hangul}/u.test(text)) out.add('ko');
  if (/\p{Script=Cyrillic}/u.test(text)) out.add('ru');
  return [...out];
}

function turnsAWordAround(raw: string, pol: string, lang: string | undefined): boolean {
  const langs = languagesOf(raw + pol, lang);
  const simplify = langs.includes('zh');
  const lexes = langs.map(oppositesOf);
  const [r, p] = [fold(raw, simplify), fold(pol, simplify)];
  const said = read(r, lexes);
  const written = read(p, lexes);
  const order = (toks: readonly Tok[]): string => toks.filter((t) => t.marks.length > 0).map((t) => t.marks.join('+')).join(' ');
  if (order(said) === order(written)) return false;
  const his = hisOwnWords(corrections(r, p), said, written);
  const same = (x: Tok, y: Tok): boolean => x.text === y.text;
  // Two opposites exchanged (收入增加支出减少 -> 收入减少支出增加): word for word, the rest the same (so no correction was tidied).
  const wordForWord = said.map((t, i) => ({ t, u: written[i] ?? t })).filter(({ t, u }) => !same(t, u));
  if (said.length === written.length && wordForWord.length > 0 && wordForWord.every(({ t, u }) => turned([t], [u], () => false))) return true;
  const listed = (toks: readonly Tok[]): Tok[] => toks.filter((t) => t.marks.length > 0);
  // Long and rewritten from end to end: only the listed words are laid side by side.
  const [a, b, all] = [[said, written] as const, [listed(said), listed(written)] as const]
    .map(([x, y]) => [x, y, gaps(x, y, same)] as const).find(([, , g]) => g !== null) ?? [said, written, null];
  return (all ?? []).some((g) => turned(a.slice(g.i, g.j), b.slice(g.k, g.l), his));
}

/** What may stand before a unit in a script without spaces: a digit, a numeral, "half", "how many". */
const NUMERALS = '零〇一二两兩三四五六七八九十百千万萬亿億半几幾数數多每몇반';
const COUNT_BEFORE = new RegExp(`[\\p{Nd}${NUMERALS}]\\s*[个個余多]?\\s*$`, 'u');
const HANGUL_COUNT = /(?:[\p{Nd}일이삼사오육칠팔구십백천만억한두세네몇반]|다섯|여섯|일곱|여덟|아홉|열)\s*$/u;

/** 90 square metres, 90 m², 90㎡ and 90 m^2 are one unit; the sign and the words become the letters m2, km3.
 *  A letter of these scripts beside it makes another word; a character (90㎡的, 90 m²です) does not. */
const WORD = '\\p{Script=Latin}\\p{Script=Cyrillic}';
const METRE = '(kilo|centi|zenti|milli|mili|кило|санти|милли)?(?:met(?:er|re|ro)s?|метр\\p{L}*)';
const SHORT = '([kcmксм])?[mм]';
const alone = (body: string): RegExp => new RegExp(`(?<![${WORD}])(?:${body})(?![${WORD}])`, 'gu');
const POWERS: readonly (readonly [RegExp, '2' | '3'])[] = [
  [alone(`(?:square|sq\\.?|квадратн\\p{L}*|кв\\.?)\\s*${METRE}`), '2'], [alone(`(?:cubic|cu\\.?|кубическ\\p{L}*|куб\\.?)\\s*${METRE}`), '3'],
  [alone(`${METRE}\\s+(?:carres?|cuadrados?)`), '2'], [alone(`${METRE}\\s+(?:cubes?|cubicos?)`), '3'],
  [alone('quadrat(kilo|zenti|milli)?meter\\p{L}*'), '2'], [alone('kubik(kilo|zenti|milli)?meter\\p{L}*'), '3'],
  [alone(`(?:square|sq\\.?|кв\\.?)\\s*${SHORT}`), '2'], [alone(`(?:cubic|cu\\.?|куб\\.?)\\s*${SHORT}`), '3'],
];
const CYRILLIC_SHORT = new RegExp(`(?<![${WORD}])([ксм]?)м([23])(?![${WORD}\\p{Nd}])`, 'gu');
const PREFIX: Readonly<Record<string, string>> = { k: 'k', к: 'k', c: 'c', z: 'c', с: 'c', m: 'm', м: 'm' };
function foldUnits(s: string): string {
  let out = s.replace(/[\u3380-\u33DF]/gu, (c) => c.normalize('NFKC').toLowerCase())
    .replace(/\u2103|°\s*c(?![a-z])/gu, ' celsius ').replace(/\u2109|°\s*f(?![a-z])/gu, ' fahrenheit ')
    .replace(/(?<=\p{L})(?:²|\^2)/gu, '2').replace(/(?<=\p{L})(?:³|\^3)/gu, '3');
  if (/кв|куб|sq|cu|carre|quad|kubik/u.test(out)) {
    for (const [re, power] of POWERS) out = out.replace(re, (_all, prefix: string | undefined) => `${PREFIX[prefix?.[0] ?? ''] ?? ''}m${power}`);
  }
  return out.replace(CYRILLIC_SHORT, (_all, prefix: string, power: string) => `${PREFIX[prefix] ?? ''}m${power}`);
}

interface UnitSaid { at: number; marks: number[] }
/** A word, a length with its power, or a number. */
const UNIT_PIECE = /^(?:o'clock|[kcm]?m[23](?![\p{Script=Latin}\p{Script=Cyrillic}\p{Nd}])|[\p{Script=Latin}\p{Script=Cyrillic}µμ]+|\p{Nd}+(?:[.,]\p{Nd}+)*)/u;
/** The units of `s` in order: after a number, or that can be nothing else. */
function unitMarks(s: string, lang: string | undefined): UnitSaid[] {
  const { free, counted } = unitTables();
  const out: UnitSaid[] = [];
  const isNumber = new Map<string, boolean>();
  let last = '';
  for (let i = 0; i < s.length;) {
    if (CJK.test(s[i]!)) {
      const before = s.slice(Math.max(0, i - 6), i);
      const after = COUNT_BEFORE.test(before) || (/\p{Script=Hangul}/u.test(s[i]!) && HANGUL_COUNT.test(before));
      const hit = longestAt(after ? counted : free, s, i);
      if (hit !== null) out.push({ at: i, marks: [...hit.marks] });
      i = hit?.end ?? i + 1;
      last = '';
      continue;
    }
    if ('$€£¥₩₽'.includes(s[i]!)) { out.push({ at: i, marks: [...(free.whole.get(s[i]!) ?? [])] }); i += 1; continue; }
    const w = UNIT_PIECE.exec(s.slice(i, i + 40))?.[0];
    if (w === undefined) { if (!/[\s-]/u.test(s[i]!)) last = ''; i += 1; continue; }
    let marks = wordMarks(free, w);
    if (marks.length === 0) {
      const asked = wordMarks(counted, w);
      if (asked.length > 0 && last !== '') {
        if (!isNumber.has(last)) isNumber.set(last, /^\p{Nd}/u.test(last) || readNumbers(last, lang).spans.length > 0);
        if (isNumber.get(last) === true) marks = asked;
      } else if (asked.length > 0 && COUNT_BEFORE.test(s.slice(Math.max(0, i - 4), i))) marks = asked;
    }
    if (marks.length > 0) out.push({ at: i, marks });
    last = w;
    i += w.length;
  }
  return out;
}
/** Units named after a correction without their number: "five dollars, I mean euros". */
function unitsNamed(s: string, own: readonly Correction[], known: readonly UnitSaid[]): UnitSaid[] {
  const { counted } = unitTables();
  const out: UnitSaid[] = [];
  const taken = new Set(known.map((k) => k.at));
  let done = 0; // corrections in one clause end together: "sorry, I mean euros" names euros once
  for (const { to, end } of own) {
    const start = Math.max(to, done);
    done = Math.max(done, end);
    for (let i = start; i < end;) {
      const w = CJK.test(s[i]!) ? null : UNIT_PIECE.exec(s.slice(i, end))?.[0];
      const hit = w === null ? longestAt(counted, s.slice(0, end), i) : { end: i + (w ?? ' ').length, marks: w === undefined || w.length < 2 ? [] : wordMarks(counted, w) };
      if (hit !== null && hit.marks.length > 0 && !taken.has(i)) out.push({ at: i, marks: [...hit.marks] });
      i = hit?.end ?? i + 1;
    }
  }
  return out;
}

function changesAUnit(raw: string, pol: string, lang: string | undefined): boolean {
  const simplify = lang !== 'ja' && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(raw + pol);
  const [r, p] = [foldUnits(fold(raw, simplify)), foldUnits(fold(pol, simplify))];
  const said = unitMarks(r, lang);
  const written = unitMarks(p, lang);
  if (said.length === 0 || written.length === 0) return false;
  const share = (x: readonly number[], y: readonly number[]): boolean => x.some((v) => y.includes(v));
  const changed = (gaps(said, written, (x, y) => share(x.marks, y.marks)) ?? []).filter((g) => g.i < g.j && g.k < g.l);
  if (changed.length === 0) return false;
  const own = corrections(r, p);
  const his = hisOwnWords(own, [...said, ...unitsNamed(r, own, said)], written);
  return changed.some((g) => !written.slice(g.k, g.l).every((u) => his(u.marks, said.slice(g.i, g.j))));
}

/** 张瑞sign -> 张resign: the end of a name became the start of an English word (its end: at most LONGEST_END letters). */
const LONGEST_END = 24;
const GLUED = /(\p{Script=Han}{1,2})[ \t]*([a-z]{2,})/gu;
function eatsAName(raw: string, pol: string): boolean {
  const r = raw.toLowerCase();
  const p = pol.toLowerCase();
  if (!/\p{Script=Han}/u.test(r) || !/[a-z]/u.test(p)) return false;
  const count = (s: string): Map<string, number> => {
    const n = new Map<string, number>();
    for (const w of s.match(/[a-z]+/gu) ?? []) n.set(w, (n.get(w) ?? 0) + 1);
    return n;
  };
  const known = count(r);
  const now = count(p);
  const fresh = [...now.keys()].filter((w) => !known.has(w));
  if (fresh.length === 0) return false;
  // How the new words end, and which two characters stand together: asked for every name of the text.
  const ends = new Set(fresh.flatMap((w) => Array.from({ length: Math.max(0, Math.min(w.length - 2, LONGEST_END - 1)) }, (_v, i) => w.slice(-i - 2))));
  const joined = p.replace(/[ \t]/gu, '');
  const pairs = new Set(Array.from({ length: joined.length }, (_v, i) => joined.slice(i, i + 2)));
  for (const m of r.matchAll(GLUED)) {
    const end = m[2]!;
    if ((now.get(end) ?? 0) >= known.get(end)!) continue; // still written as it was said
    if (!ends.has(end)) continue;
    if (end === 'port' && /^[ \t]*[口号號]/u.test(r.slice(m.index + m[0].length))) return true; // the port itself
    for (let n = m[1]!.length; n >= 1; n--) {
      const eaten = m[1]!.slice(-n);
      const at = m.index + m[1]!.length - n;
      const before = /[\p{Script=Han} \t]*$/u.exec(r.slice(Math.max(0, at - 6), at))![0].replace(/[ \t]/gu, '');
      // Eaten: the characters, with what stands before them, are no longer there.
      if (before !== '' && !pairs.has(before.slice(-1) + eaten[0]!) && endsName(before, eaten)) return true;
    }
  }
  return false;
}

/** The reason this polish changes the meaning in one of the three ways, or null. */
export function turnedMeaning(raw: string, pol: string, language: string | undefined): 'opposite' | 'unit' | 'name' | null {
  if (raw === pol) return null;
  const lang = baseLanguage(language);
  if (turnsAWordAround(raw, pol, lang)) return 'opposite';
  if (changesAUnit(raw, pol, lang)) return 'unit';
  return eatsAName(raw, pol) ? 'name' : null;
}
