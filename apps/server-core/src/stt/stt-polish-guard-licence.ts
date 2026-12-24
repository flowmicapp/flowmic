// The one rule for when a stretch of what was said may become a declared-term
// unit of the polish check (stt-polish-guard-termunits.ts declaredTermUnits).
// Contract: docs/rebuild/04-PROTOCOL-SPEC.md §3.3-d (L1 and L2).
//
// L1: heard stretch and term hold the same letters and numbers in the same
// order (case aside; decimals require one decimal of same value and fraction
// length); heard gaps may only hold inline blanks/hyphens or the term's exact
// mark, and the term may add only hyphens or (between letters) . _ / '.
// L2: heard stretch matches a declared alias / heard-as form strictly (case
// and inline blanks free; any other character must match; numbers must agree).
// Sound-only stretches hold no licence (2026-12-17: L3 removed; old check decides).

import { HAN_CONNECTIVES } from './stt-polish-guard-cjk-tables';
import { closedWordSpans } from './stt-polish-guard-closed-words';
import { foldYo, lemmaClasses } from './stt-polish-guard-lemmas';
import { numberMark } from './stt-polish-guard-number-marks';
import { lexicalWordSpans, MASK, readNumbers, type NumberReading } from './stt-polish-guard-numbers';
import { isOrdinaryWord } from './stt-polish-guard-ordinary';
import { isRealWord } from './stt-polish-guard-realwords';
import { BARE_NEGATION_WORDS } from './stt-polish-guard-repair';
import { CLOSED_CLASS_TERMS, WORD_BOUNDARY_TERMS } from './stt-polish-guard-terms';
import { closedClassSurface } from './stt-polish-guard-words';
import { TurnMemo } from './turn-memo';

/** A number as said or written: UTF-16 offsets into the text it was read from. */
export interface NumberRun { at: number; end: number }

const flat = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
const LINE_BREAK = /[\r\n\u2028\u2029\u0085]/u;
const INLINE_SPACE_RE = /[ \t\u00a0\u3000]+/gu;
const foldWidth = (s: string): string => s.normalize('NFC').replace(/[Ａ-Ｚａ-ｚ０-９]/gu, (c) => c.normalize('NFKC'));
const SPOKEN_DECIMAL_GAP = /^[ \t\u00a0\u3000]*(?:point|dot|komma|punkt|virgule|coma|punto|точка|запятая|点|點|てん|점)[ \t\u00a0\u3000]*$/iu;
const HAN_DECIMAL_DIGITS: Readonly<Record<string, string>> = Object.assign(Object.create(null) as Record<string, string>, {
  零: '0', 〇: '0', 一: '1', 幺: '1', 二: '2', 两: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9',
});
/** What may stand between two numbers of one run: two point five, twenty o five, 三点五, 20 二. */
const RUN_GLUE = /^(?:[\s\-.,·]|and|point|dot|o|oh|et|y|und|komma|virgule|coma|punto|точка|запятая|点)*$/iu;

/** The number runs of `text`, adjacent readings joined into one run. */
export function numberRuns(text: string, lang: string | undefined): NumberRun[] {
  const out: NumberRun[] = [];
  for (const s of [...readNumbers(text, lang).spans].sort((x, y) => x.at - y.at)) {
    const last = out[out.length - 1];
    if (last !== undefined && (s.at <= last.end || RUN_GLUE.test(text.slice(last.end, s.at)))) last.end = Math.max(last.end, s.end);
    else out.push({ at: s.at, end: s.end });
  }
  return out;
}

const LATIN_WORD = /\p{Script=Latin}+(?:['’]\p{Script=Latin}+)*/gu;

/**
 * A well-formed Roman numeral (fourth review: "final fantasy VII" -> Final
 * Fantasy VIII fell to the ear). Two letters or more, any case, unless the word
 * lists say it is a word (mix, mi); a single I, V or X only after a Latin word,
 * where it stands as a number after a name (flow mic V). `at`: its start in raw.
 */
export function romanNumeral(w: string, raw: string, at: number, lang: string | undefined): boolean {
  const low = w.toLowerCase();
  if (!ROMAN.test(low)) return false;
  if (low.length >= 2) return !isOrdinaryWord(w, lang) && !isRealWord(w);
  return /^[ivx]$/u.test(low) && /\p{Script=Latin}[\p{L}\p{N}]*\s+$/u.test(raw.slice(Math.max(0, at - 40), at));
}
const ROMAN = /^(?=[mdclxvi])m{0,3}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/u;


/**
 * Proof of 2026-12-17, kind A (coordinator rule): the changed letters around a
 * term's stretch [sa, se) of raw: every hunk the stretch touches and, outward
 * from it with no unchanged letter between, every hunk that leaves no letter in
 * the output. A sub-stretch that leaves one of them outside holds no licence:
 * the heard span still fits the term without that word, so the word is not
 * part of the term's sound ("바로 flow mic" -> FlowMic, "здесь flow mic"),
 * at either end, in any script, for several words in a row.
 */
export interface RawHunk { rawStart: number; rawEnd: number; polStart: number; polEnd: number }
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
export function changedAround(raw: string, pol: string, hunks: readonly RawHunk[], [sa, se]: readonly [number, number],
  others: readonly (readonly [number, number])[] = [], self?: readonly [number, number]): [number, number][] {
  const out: [number, number][] = [];
  let a = sa;
  let b = se;
  let first = -1;
  let last = -1;
  let lo = 0;
  let hi = hunks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (hunks[mid]!.rawEnd <= sa) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < hunks.length && hunks[i]!.rawStart < se; i++) {
    const h = hunks[i]!;
    out.push([h.rawStart, h.rawEnd]);
    if (first < 0) first = i;
    last = i;
  }
  if (first < 0) { first = lo; last = lo - 1; }
  // A hunk inside another term's stretch is that term's (the striped wedgehook -> the Stripe webhook).
  const vanishes = (h: RawHunk): boolean => !LETTER_OR_DIGIT.test(pol.slice(h.polStart, h.polEnd))
    && !others.some((o) => o !== self && h.rawStart < o[1] && o[0] < h.rawEnd);
  // The text between a hunk and the region holds no whole unchanged word: a letter there
  // belongs to a word the diff cut ("opened and deep seek" aligns the d of "and" with "opened").
  const WORD = /\p{Script=Han}|[\p{L}\p{N}]+/gu;
  const run = (c: string | undefined): boolean => c !== undefined && /[\p{L}\p{N}]/u.test(c) && !/\p{Script=Han}/u.test(c);
  const gapOk = (x: number, y: number): boolean => [...raw.slice(x, y).matchAll(WORD)].every((m) => {
    const p = x + m.index, q = p + m[0].length;
    return !/\p{Script=Han}/u.test(m[0]) && ((p === x && run(raw[x - 1])) || (q === y && run(raw[y])));
  });
  for (let i = first - 1; i >= 0; i--) {
    const h = hunks[i]!;
    if (h.rawEnd > a || !gapOk(h.rawEnd, a) || !vanishes(h)) break;
    out.push([h.rawStart, h.rawEnd]); a = h.rawStart;
  }
  for (let i = last + 1; i < hunks.length; i++) {
    const h = hunks[i]!;
    if (h.rawStart < b || !gapOk(b, h.rawStart) || !vanishes(h)) break;
    out.push([h.rawStart, h.rawEnd]); b = h.rawEnd;
  }
  return out;
}

/**
 * Fourth review, full proof (coordinator decision): a term that holds a number
 * (a digit, a number word of any language we read, a Roman numeral) gets no
 * licence by ear: "flow mic is one of" -> FlowMic One and "flow mic 一刻" ->
 * FlowMic One both read 1 on each side and hid the rest. Its stretch is a unit
 * only when it is the term's own spelling (sameSpelling) or a declared form.
 */
export function termHoldsNumber(term: string, lang: string | undefined): boolean {
  return memo(`n\0${lang ?? ''}\0${term}`, () => [lang, 'fr', 'es', 'de'].some((l) => readNumbers(term, l).values.length > 0)
    || [...term.matchAll(LATIN_WORD)].some((m) => romanNumeral(m[0], term, m.index, lang)));
}

// Per-term answers, asked once per stretch and sub-stretch. isMeaningOnlyForm asks about
// stretches the speaker said, so they last one synchronous run (turn-memo.ts).
const TERM_MEMO = new TurnMemo<boolean | string>(2_000);
function memo<T extends boolean | string>(key: string, f: () => T): T {
  const hit = TERM_MEMO.get(key);
  if (hit !== undefined) return hit as T;
  const v = f();
  TERM_MEMO.set(key, v);
  return v;
}

/** The stretch spells the term under L1 (case, inline blanks, and allowed
 *  separators/number forms aside). */
export function sameSpelling(heard: string, term: string, lang: string | undefined): boolean {
  return l1LicenceOk(heard, term, lang);
}

/**
 * Proof of 2026-12-17, kind B: the written forms of the term's number that count
 * as its spelling. Digits always; besides, the term's own number words ("one"
 * for FlowMic One), or, for a number the term writes in digits, a number word in
 * the term's own script ("eleven" for Windows 11). A number word of another
 * script is no spelling of it ("FlowMic 하나", "formula 一", "office 三百六十五").
 * Encoded as "w|<words>" or "s|<script>".
 */
function numberForms(term: string, lang: string | undefined): string {
  const r = readNumbers(term, lang);
  const words = r.spans.map((sp) => r.surface.slice(sp.at, sp.end)).filter((w) => !isArabicSpan(w));
  if (words.length > 0) return `w|${words.map((w) => flat(w)).join('|')}`;
  return `s|${scriptOf(term.replace(/[0-9]/gu, ''))}`;
}
function scriptOf(x: string): string {
  const c = /\p{L}/u.exec(x)?.[0] ?? '';
  for (const [k, re] of [['L', /\p{Script=Latin}/u], ['H', /\p{Script=Han}/u], ['K', /\p{Script=Hangul}/u], ['J', /[\p{Script=Hiragana}\p{Script=Katakana}]/u], ['C', /\p{Script=Cyrillic}/u]] as const) if (re.test(c)) return k;
  return 'O';
}
function formAllowed(w: string, forms: string): boolean {
  if (isArabicSpan(w)) return true;
  if (forms.startsWith('w|')) return forms.slice(2).split('|').includes(flat(w));
  return [...w].filter((c) => /\p{L}/u.test(c)).every((c) => scriptOf(c) === forms.slice(2));
}

type NumAtom =
  | { kind: 'int'; value: string; digits?: string; scale: string; pct: boolean; mark: string }
  | { kind: 'dec'; intVal: string; intDigits?: string; frac: string; scale: string; pct: boolean; mark: string };

type Atom = { kind: 'letter'; ch: string } | NumAtom;

interface TokenSeq { atoms: Atom[]; gaps: string[] }

function tokenizePlain(s: string): TokenSeq {
  const atoms: Atom[] = [];
  const gaps: string[] = [];
  let gap = '';
  for (const ch of foldWidth(s)) {
    if (/\p{L}/u.test(ch)) {
      gaps.push(gap);
      gap = '';
      atoms.push({ kind: 'letter', ch: ch.toLowerCase() });
    } else {
      gap += ch;
    }
  }
  gaps.push(gap);
  return { atoms, gaps };
}

const ARABIC_ATOM_RE = /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?:\s*(万|萬|亿|億|千|百|k|hundred|thousand|million|billion))?(\s*%)?$/iu;
const FRAC_SCALE_RE = /(?:^\d+\s*[\p{L}]|[十百千万萬亿億]|(?<![\p{L}\p{N}_])(?:k|m|b|hundred|thousand|million|billion|tausend|hundert|mille|mil|ciento|cien|тысяч[аи]?|тыс|млн|млрд)(?![\p{L}\p{N}_]))/iu;

function isArabicSpan(w: string): boolean {
  return /^[0-9\s.,]+$/u.test(w) || ARABIC_ATOM_RE.test(w.trim());
}

function canonScale(s: string | undefined): string {
  if (s === undefined || s === '') return '';
  const low = s.toLowerCase();
  if (low === '萬') return '万';
  if (low === '億') return '亿';
  return low;
}

function spokenFracDigits(rawFrac: string, values: readonly string[]): string | null {
  const t = rawFrac.trim();
  if (t.length === 0 || FRAC_SCALE_RE.test(t) || /\b(?:and|et|y|und|и)\b/iu.test(t)) return null;
  if (/^[0-9]+$/u.test(t)) return t;
  if (/^[零〇一幺二两三四五六七八九]+$/u.test(t)) {
    let out = '';
    for (const c of t) out += HAN_DECIMAL_DIGITS[c]!;
    return out;
  }
  if (values.length > 0 && values.every((v) => /^[0-9]$/u.test(v))) return values.join('');
  return null;
}

interface NumSpan { at: number; end: number; atom: NumAtom }

function trailingPct(r: NumberReading, at: number, end: number, values: readonly string[]): { raw: string; end: number; pct: boolean; vals: string[] } | null {
  const raw = r.surface.slice(at, end);
  const pctMatch = /^([\s\S]*?)\s*%$/u.exec(raw);
  if (pctMatch !== null) return { raw: pctMatch[1]!, end, pct: true, vals: values.map((v) => v.replace(/%$/u, '')) };
  if (values.some((v) => v.endsWith('%'))) {
    const after = /^\s*%/u.exec(r.surface.slice(end));
    if (after === null) return null;
    return { raw, end: end + after[0].length, pct: true, vals: values.map((v) => v.replace(/%$/u, '')) };
  }
  return { raw, end, pct: false, vals: [...values] };
}

function buildNumberAtoms(s: string, r: NumberReading, forms?: string): NumSpan[] | null {
  if (r.values.some((v) => v === 'rep' || v.startsWith('han:') || v.startsWith('en:'))) return null;
  const grouped: { at: number; end: number; v: string[] }[] = [];
  const byPlace = new Map<string, { at: number; end: number; v: string[] }>();
  for (const sp of [...r.spans].sort((a, b) => a.at - b.at || a.end - b.end)) {
    if (forms !== undefined && !formAllowed(r.surface.slice(sp.at, sp.end), forms)) continue;
    const k = `${sp.at}:${sp.end}`;
    let entry = byPlace.get(k);
    if (entry === undefined) {
      entry = { at: sp.at, end: sp.end, v: [] };
      byPlace.set(k, entry);
      grouped.push(entry);
    }
    entry.v.push(sp.value);
  }

  const foldedOrig = foldWidth(s);
  const numAtoms: NumSpan[] = [];
  for (let i = 0; i < grouped.length; i++) {
    const g = grouped[i]!;
    const rawSpan = r.surface.slice(g.at, g.end);
    const ar = ARABIC_ATOM_RE.exec(rawSpan.trim());
    const mark = numberMark(r.surface, g.at, g.end);
    if (ar !== null && ar[2] !== undefined) {
      const whole = ar[1]!.replace(/,/gu, '');
      numAtoms.push({
        at: g.at,
        end: g.end,
        atom: { kind: 'dec', intVal: BigInt(whole).toString(), intDigits: whole, frac: ar[2]!, scale: canonScale(ar[3]), pct: ar[4] !== undefined, mark },
      });
      continue;
    }

    const g2 = grouped[i + 1];
    if (g2 !== undefined && SPOKEN_DECIMAL_GAP.test(r.surface.slice(g.end, g2.at))) {
      const g2Info = trailingPct(r, g2.at, g2.end, g2.v);
      const isSynthHalf = g2Info !== null && g2Info.raw.trim() === '30' && !foldedOrig.includes('30');
      if (!isSynthHalf) {
        if (g.v.length !== 1 || g.v[0]!.endsWith('%') || (ar !== null && (ar[3] !== undefined || ar[4] !== undefined))) return null;
        if (g2Info === null || numberMark(r.surface, g2.at, g2.end) !== '') return null;
        const frac = spokenFracDigits(g2Info.raw, g2Info.vals);
        if (frac === null) return null;
        const intDigits = ar !== null ? ar[1]!.replace(/,/gu, '') : undefined;
        const intVal = intDigits !== undefined ? BigInt(intDigits).toString() : g.v[0]!;
        numAtoms.push({
          at: g.at,
          end: g2Info.end,
          atom: { kind: 'dec', intVal, ...(intDigits !== undefined ? { intDigits } : {}), frac, scale: '', pct: g2Info.pct, mark },
        });
        i += 1;
        continue;
      }
    }

    if (ar !== null) {
      const whole = ar[1]!.replace(/,/gu, '');
      numAtoms.push({
        at: g.at,
        end: g.end,
        atom: { kind: 'int', value: BigInt(whole).toString(), digits: whole, scale: canonScale(ar[3]), pct: ar[4] !== undefined, mark },
      });
      continue;
    }

    const gInfo = trailingPct(r, g.at, g.end, g.v);
    if (gInfo === null) return null;
    numAtoms.push({
      at: g.at,
      end: gInfo.end,
      atom: { kind: 'int', value: gInfo.vals.join('\u0002'), scale: '', pct: gInfo.pct, mark },
    });
  }
  return numAtoms;
}

function tokenizeNumbered(s: string, lang: string | undefined, forms?: string): TokenSeq | null {
  const r = readNumbers(s, lang, false);
  const rM = readNumbers(s, lang, true);
  const nfkc = s.normalize('NFKC');
  const added = (c: string): boolean => r.surface.split(c).length > nfkc.split(c).length;
  if (r.surface.includes(MASK) || rM.values.some((v) => v === 'rep' || v.startsWith('han:') || v.startsWith('en:')) || added('−') || added('%')) {
    return null;
  }
  const numAtoms = buildNumberAtoms(s, r, forms);
  if (numAtoms === null) return null;

  const atoms: Atom[] = [];
  const gaps: string[] = [];
  let gap = '';
  const pushChunk = (chunk: string): void => {
    for (const ch of foldWidth(chunk)) {
      if (/\p{L}/u.test(ch)) {
        gaps.push(gap);
        gap = '';
        atoms.push({ kind: 'letter', ch: ch.toLowerCase() });
      } else {
        gap += ch;
      }
    }
  };
  let pos = 0;
  for (const n of numAtoms) {
    if (n.at > pos) pushChunk(r.surface.slice(pos, n.at));
    gaps.push(gap);
    gap = '';
    atoms.push(n.atom);
    pos = n.end;
  }
  if (pos < r.surface.length) pushChunk(r.surface.slice(pos));
  gaps.push(gap);
  return { atoms, gaps };
}

function digitsMatch(aDigits: string | undefined, aVal: string, bDigits: string | undefined): boolean {
  if (aDigits === undefined) return true;
  return bDigits !== undefined ? aDigits === bDigits : aDigits === aVal;
}

function atomEqual(a: Atom, b: Atom): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'letter' && b.kind === 'letter') return a.ch === b.ch;
  if (a.kind === 'int' && b.kind === 'int') {
    if (!digitsMatch(a.digits, a.value, b.digits)) return false;
    return a.value === b.value && a.scale === b.scale && a.pct === b.pct && a.mark === b.mark;
  }
  if (a.kind === 'dec' && b.kind === 'dec') {
    if (!digitsMatch(a.intDigits, a.intVal, b.intDigits)) return false;
    return a.intVal === b.intVal && a.frac === b.frac && a.scale === b.scale && a.pct === b.pct && a.mark === b.mark;
  }
  return false;
}

function gapOk(hg: string, tg: string, left: Atom | undefined, right: Atom | undefined): boolean {
  if (LINE_BREAK.test(hg) || LINE_BREAK.test(tg)) return hg === tg;
  const hm = hg.replace(INLINE_SPACE_RE, '');
  const tm = tg.replace(INLINE_SPACE_RE, '');
  if (hm === tm) return true;
  if (left === undefined || right === undefined) return false;
  const betweenLetters = left.kind === 'letter' && right.kind === 'letter';
  const bothNumbers = left.kind !== 'letter' && right.kind !== 'letter';
  const heardOk = hm === '' || (betweenLetters && /^[-‐]+$/u.test(hm)) || (!betweenLetters && !bothNumbers && /^[-‐]$/u.test(hm));
  if (!heardOk) return false;
  return tm === '' || (!bothNumbers && /^[-‐]$/u.test(tm)) || (betweenLetters && /^[._/'’]$/u.test(tm));
}

/** R3/R4 L1 licence: same letters & numbers in order, strict separator/symbol rules. */
export function l1LicenceOk(heardAll: string, term: string, lang: string | undefined): boolean {
  if (LINE_BREAK.test(heardAll) && !LINE_BREAK.test(term)) return false;
  const numbered = termHoldsNumber(term, lang);
  const hSeq = numbered ? tokenizeNumbered(heardAll, lang, memo(`w\0${lang ?? ''}\0${term}`, () => numberForms(term, lang))) : tokenizePlain(heardAll);
  const tSeq = numbered ? tokenizeNumbered(term, lang) : tokenizePlain(term);
  if (hSeq === null || tSeq === null) return false;
  if (hSeq.atoms.length !== tSeq.atoms.length) return false;
  for (let i = 0; i < hSeq.atoms.length; i++) {
    if (!atomEqual(hSeq.atoms[i]!, tSeq.atoms[i]!)) return false;
  }
  for (let i = 0; i < hSeq.gaps.length; i++) {
    if (!gapOk(hSeq.gaps[i]!, tSeq.gaps[i]!, hSeq.atoms[i - 1], hSeq.atoms[i])) return false;
  }
  return true;
}

const LEMMA_LANGS = ['fr', 'es', 'de', 'ru', 'ko', 'ja'] as const;
const LATIN_LEMMA_LANGS = ['fr', 'es', 'de'] as const;
const NUM_LANGS = [undefined, 'fr', 'es', 'de'] as const;
const HAN_CONN_LIST: readonly string[] = HAN_CONNECTIVES.flat();
const JA_CONJ_LIST: readonly string[] = ['しかし', 'だが', 'けれども', 'けれど', 'けど', 'そして', 'または', 'あるいは', 'だから', 'なので', 'もし'];
const WORD_CONJ_LIST: readonly string[] = [
  'and', 'or', 'but', 'nor', 'if', 'while', 'because', 'although', 'though', 'unless', 'since', 'whether', 'than', 'yet', 'so',
  'et', 'ou', 'mais', 'car', 'parce', 'que', 'quand', 'si', 'donc', 'puis',
  'y', 'o', 'pero', 'porque', 'aunque', 'cuando', 'sino',
  'und', 'oder', 'aber', 'denn', 'weil', 'dass', 'ob', 'wenn', 'obwohl', 'damit', 'sondern',
  'и', 'или', 'но', 'а', 'да', 'либо', 'что', 'чтобы', 'когда', 'если', 'потому',
  '그리고', '그래서', '그런데', '근데', '하지만', '그러나', '또는', '혹은', '및',
];
const NEG_CONTR_RE = /(?<![\p{L}\p{N}_'])(?:\p{L}+n['’]t|(?:do|does|did|ca|wo|is|are|was|were|could|should|would|have|has|had|must|need)nt)(?![\p{L}\p{N}_'])/giu;
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const LATIN_CHAR_RE = /\p{Script=Latin}/u;
const CYRILLIC_CHAR_RE = /\p{Script=Cyrillic}/u;
const HANGUL_CHAR_RE = /\p{Script=Hangul}/u;
const DIGIT_CHAR_RE = /[0-9]/u;
const EXTRA_NEGATION_WORDS: readonly string[] = [
  'ne', 'não', 'nao', 'nem', 'nenhum', 'nenhuma', 'nenhuns', 'nenhumas', 'ninguém', 'ninguem', 'sem',
  'niet', 'nee', 'geen', 'nooit', 'niets', 'niks', 'niemand', 'zonder',
  'niente', 'nulla', 'mai', 'nessuno', 'nessuna', 'né', 'neanche', 'nemmeno', 'neppure', 'senza',
  'keinen', 'keinem', 'keines', 'keins', 'nimmer', 'ningún', 'нету', '아니에요', '아닙니다',
  '沒', '沒有', '別', '無', '毋', 'いいえ', 'いえ',
];
const SUB_CLOSED_TERMS = CLOSED_CLASS_TERMS.filter((t) => t !== "n't" && !WORD_BOUNDARY_TERMS.has(t));
const CJK_NEGATIONS = [...BARE_NEGATION_WORDS, ...EXTRA_NEGATION_WORDS].filter((w) => CJK_CHAR_RE.test(w));
const BOUNDARY_WORD_SET: ReadonlySet<string> = new Set(
  [...WORD_BOUNDARY_TERMS, ...BARE_NEGATION_WORDS, ...EXTRA_NEGATION_WORDS, ...WORD_CONJ_LIST, 'one']
    .filter((w) => !CJK_CHAR_RE.test(w))
    .map((w) => foldYo(w.toLowerCase())),
);

interface LatinLemmaMatchers { simpleRe: RegExp; personneRe: RegExp; spaceRes: readonly RegExp[] }
let cachedLatinLemmas: LatinLemmaMatchers | undefined;
function latinLemmaMatchers(): LatinLemmaMatchers {
  if (cachedLatinLemmas !== undefined) return cachedLatinLemmas;
  const PREFIX = '(?<![\\p{L}\\p{N}_])(?:';
  const SUFFIX = ')(?![\\p{L}\\p{N}_])';
  const parts: string[] = [];
  let personneRe = /personne/giu;
  const spaceRes: RegExp[] = [];
  for (const l of LATIN_LEMMA_LANGS) {
    for (const cls of lemmaClasses(l)) {
      const src = cls.re.source;
      if (cls.key === 'fr:personne') { personneRe = cls.re; continue; }
      if (cls.re.source.includes('\\s')) {
        // Multi-word `tener que`, `hay que`, `nulle part`, `ne plus`, or `fr` modal `ON` lookbehinds:
        // extract any unconditional single-word alternative for `fr` modals; keep full regex for spaced strings.
        if (l === 'fr' && src.includes('on\\s')) {
          for (const piece of src.split(PREFIX).slice(1)) {
            const end = piece.indexOf(SUFFIX);
            if (end >= 0) parts.push(piece.slice(0, end));
          }
          continue;
        }
        spaceRes.push(cls.re);
      } else if (src.startsWith(PREFIX) && src.endsWith(SUFFIX)) {
        parts.push(src.slice(PREFIX.length, -SUFFIX.length));
      } else {
        spaceRes.push(cls.re);
      }
    }
  }
  cachedLatinLemmas = { simpleRe: new RegExp(`^(?:${parts.join('|')})$`, 'iu'), personneRe, spaceRes };
  return cachedLatinLemmas;
}

/** True when `text` has letters/digits and every one belongs to known meaning words or numbers (any language). */
export function isMeaningOnlyForm(text: string): boolean {
  return memo(`m\0${text}`, () => computeMeaningOnlyForm(text));
}

function computeMeaningOnlyForm(text: string): boolean {
  const s = foldWidth(text);
  if (!/[\p{L}\p{N}]/u.test(s)) return false;
  const covered = new Uint8Array(s.length);
  const mark = (a: number, b: number): void => {
    const lo = Math.max(0, a);
    const hi = Math.min(s.length, b);
    for (let i = lo; i < hi; i++) covered[i] = 1;
  };
  const markRe = (str: string, re: RegExp): void => {
    for (const m of str.matchAll(re)) mark(m.index, m.index + m[0].length);
  };
  const markSub = (str: string, sub: string): void => {
    for (let p = str.indexOf(sub); p >= 0; p = str.indexOf(sub, p + 1)) mark(p, p + sub.length);
  };

  markRe(s, NEG_CONTR_RE);
  const sNoContr = s.replace(NEG_CONTR_RE, (m) => ' '.repeat(m.length));
  const surf = closedClassSurface(sNoContr);
  const hasCjk = CJK_CHAR_RE.test(s);
  const hasDigit = DIGIT_CHAR_RE.test(s);
  if (hasCjk || hasDigit) {
    for (const term of SUB_CLOSED_TERMS) {
      if (DIGIT_CHAR_RE.test(term) ? hasDigit : hasCjk) markSub(surf, term);
    }
  }
  const hasLatin = LATIN_CHAR_RE.test(s);
  const matchers = hasLatin ? latinLemmaMatchers() : null;
  const yo = foldYo(s);
  for (const str of [surf, yo]) {
    for (const m of str.matchAll(/[\p{L}\p{N}_]+/gu)) {
      const tok = m[0];
      if (tok.includes('_')) continue;
      if (BOUNDARY_WORD_SET.has(tok.toLowerCase()) || (matchers !== null && matchers.simpleRe.test(tok))) {
        mark(m.index, m.index + tok.length);
      }
    }
  }
  if (matchers !== null) {
    if (/\s/u.test(yo)) {
      for (const re of matchers.spaceRes) markRe(yo, re);
    }
    if (yo.toLowerCase().includes('personne')) markRe(yo, matchers.personneRe);
  }
  for (const l of LEMMA_LANGS) {
    if (l === 'fr' || l === 'es' || l === 'de') continue;
    if (l === 'ru' && !CYRILLIC_CHAR_RE.test(yo)) continue;
    if (l === 'ko' && !HANGUL_CHAR_RE.test(yo)) continue;
    if (l === 'ja' && !hasCjk) continue;
    for (const cls of lemmaClasses(l)) markRe(yo, cls.re);
  }
  for (const [a, b] of closedWordSpans(s)) mark(a, b);
  if (hasCjk) {
    for (const [a, b] of lexicalWordSpans(s)) mark(a, b);
    for (const w of CJK_NEGATIONS) markSub(s, w);
    for (const w of HAN_CONN_LIST) markSub(s, w);
    for (const w of JA_CONJ_LIST) markSub(s, w);
  }
  for (const l of NUM_LANGS) {
    const r = readNumbers(s, l, false);
    if (r.spans.length === 0) continue;
    if (r.surface.length === s.length) {
      for (const sp of r.spans) {
        if (!r.surface.slice(sp.at, sp.end).includes(MASK)) mark(sp.at, sp.end);
      }
    } else {
      let rem = r.surface;
      for (const sp of [...r.spans].sort((a, b) => b.at - a.at)) {
        rem = rem.slice(0, sp.at) + ' '.repeat(sp.end - sp.at) + rem.slice(sp.end);
      }
      if (s.includes('零下')) rem = rem.replace(/¤−/gu, '  ');
      if (!/[\p{L}\p{N}]/u.test(rem) && !rem.includes(MASK)) return true;
    }
  }
  let i = 0;
  for (const ch of s) {
    if (/[\p{L}\p{N}]/u.test(ch) && covered[i] === 0) return false;
    i += ch.length;
  }
  return true;
}

/** Canonicalize a string for L2: case and inline blanks are free; all other chars (including line breaks) stay exact. */
export function l2Canon(s: string): string {
  return foldWidth(s).toLowerCase().replace(INLINE_SPACE_RE, '');
}

const sameAtoms = (a: readonly NumSpan[] | null, b: readonly NumSpan[] | null): boolean =>
  a !== null && b !== null && a.length === b.length && a.every((v, i) => atomEqual(v.atom, b[i]!.atom));

/** R5 L2 licence: strict match against declared forms, keeping number equivalence intact. */
export function l2LicenceOk(heardAll: string, forms: readonly string[], term: string, lang: string | undefined): boolean {
  const hc = l2Canon(heardAll);
  if (hc.length === 0) return false;
  const matching = forms.filter((f) => l2Canon(f) === hc);
  if (matching.length === 0) return false;
  if (isMeaningOnlyForm(heardAll) || matching.every((f) => isMeaningOnlyForm(f))) return false;
  const hf = buildNumberAtoms(heardAll, readNumbers(heardAll, lang, false));
  const tf = buildNumberAtoms(term, readNumbers(term, lang, false));
  const ht = buildNumberAtoms(heardAll, readNumbers(heardAll, lang, true));
  const tt = buildNumberAtoms(term, readNumbers(term, lang, true));
  return sameAtoms(hf, tf) && sameAtoms(ht, tt);
}

/** Kept for compatibility with any internal caller: delegates to l1LicenceOk. */
export function numberedLicenceOk(heardAll: string, term: string, lang: string | undefined): boolean {
  return l1LicenceOk(heardAll, term, lang);
}

/** Kept for compatibility with any internal caller: delegates to l1LicenceOk. */
export function plainLicenceOk(heardAll: string, term: string): boolean {
  return l1LicenceOk(heardAll, term, undefined);
}

