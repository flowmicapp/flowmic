// R1 (Solo round, 2026-12-16): a declared term written over what the speech
// engine heard, judged as ONE unit by the polish check (stt-polish-guard.ts).
//
// Why: with the user's word list the polish model writes the right term for
// 96% of the engine's misses, and the check let only 86% through (R5 study,
// flowmic-solo .local/research-2026-12-16/R5-terms.md §3). Each refusal was a
// mechanical fault, not a meaning change:
//   · 今天用 flowmic 烧录 -> FlowMic Solo: "solo" is a Spanish quantifier in
//     the closed-class table, counted in every session language;
//   · FlowMeet Solo -> FlowMic Solo: the length check subtracted the whole
//     length of every term the output introduced (FlowMic and FlowMic Solo,
//     overlapping, twice) and never added back the text they replaced, so a
//     same-length repair looked too short;
//   · 用GripGrab搜 -> 用 ripgrep 搜: the spaces around the term counted as
//     new words.
// And it accepted a listed word written over something that does not sound
// like it: 光标 -> Cursor (a translation), 麦克风 -> FlowMic, Zuri -> 周子涵.
//
// The unit. A stretch of the output that is exactly a term on this
// recording's own list that the input did not contain, mapped back through the
// character diff to the input stretch it replaced. It is a repair, a unit, when
// that stretch IS one of the term's declared aliases; or when it SOUNDS like
// the term (stt-polish-guard-phonetic.ts; Latin over Latin: or is spelled
// alike) and is not an ordinary word (stt-polish-guard-ordinary.ts); or when
// it is one of its heard-as hints, ordinary word or not (integration round,
// variant C: the hint is the user's own statement; keeping an everyday hint
// out of the PROMPT is what stops "cream" in a coffee sentence,
// compose/scenario-context.ts). Never when one of its words and one of the
// term's differ by a negating or opposite prefix (real / Unreal). And only
// when it matches L1 (same spelling / own number forms) or L2 (a declared
// form), subject to the number/symbol rules in stt-polish-guard-licence.ts;
// sound-only stretches make no unit and fall back to main (noOpinion).
// Inside the unit only:
//   · quantifier and modal words are not counted (negations and numbers still
//     are: a term never licenses one of those);
//   · the edit allowance is the unit's own edit, the length allowance its
//     growth (term minus what it replaced), once per unit;
//   · the content check does not read the replaced stretch, and the spaces
//     around the term belong to it (open-class count); a line break does not.
// A declared term outside a unit licenses nothing (stt-polish-guard.ts).
// When the replaced stretch is in the OTHER script (Han heard, a Latin term
// written, or the reverse) and is not a unit, the polish is refused: that is a
// translation or a swap into a listed word, not a repair of a mishearing. This
// refusal also covers the coding default list in a code editor; that list
// makes no units and keeps its older, narrower excuses.
// Everything else is judged exactly as before: same-script stretches that do
// not sound alike (速度化 -> 产品化, Stripe -> Creem) get no unit and no new
// refusal; a term inserted where nothing was replaced gets no unit.

import { lemmaClasses, lemmaCount } from './stt-polish-guard-lemmas';
import { phoneticDistance, SOUND_ALIKE_MAX, soundKeys } from './stt-polish-guard-phonetic';
import { parseHanNumber } from './stt-polish-guard-numbers';
import { polarPair } from './stt-polish-guard-soundalike';
import { isOrdinaryWord } from './stt-polish-guard-ordinary';
import { changedAround, isMeaningOnlyForm, l1LicenceOk, l2Canon, l2LicenceOk, termHoldsNumber } from './stt-polish-guard-licence';
import type { DeclaredTermForms } from './declared-forms';
import type { GuardOpts } from './stt-polish-guard-opts';

export interface UnitHunk { rawStart: number; rawEnd: number; polStart: number; polEnd: number }

export interface TermUnit {
  /** The term as the output wrote it. */
  term: string;
  /** UTF-16 offsets in the output: the term, widened over adjacent spaces. */
  pol: readonly [number, number];
  /** UTF-16 offsets in the output: the exact term span before widening. */
  polCore: readonly [number, number];
  /** UTF-16 offsets in the input: the stretch the term replaced, widened over adjacent spaces. */
  raw: readonly [number, number];
  /** Codepoints the unit added (term minus what it replaced), at least 0. */
  growth: number;
  /** Which licence admitted the unit (R1 requires L1 or L2 only). */
  licence: 'L1' | 'L2';
  /** A term holding a number written over its own spelling (flow mic one ->
   *  FlowMic One): the number readers read the text with this unit taken out. */
  spelled?: true;
}

export interface TermUnits {
  units: TermUnit[];
  /** A listed term written over a stretch in the other script that does not sound like it. */
  refused: boolean;
  /** A declared term written over a stretch that only sounds (or is spelled)
   *  like it and is an everyday word: the list denied the unit, and that
   *  denial is final (integration round trace; see declaredTermUnits). */
  overEverydayWord?: boolean;
  /** No opinion: the sentence is judged exactly as main judged it (the
   *  before-R1 whole-term allowance, spelling excuse and one token, main's
   *  length bound; see termView). When the phonetic match could not read a
   *  declared term or what it replaced (Hangul, kana, a stretch too long to
   *  judge), when a stretch holds no licence (stt-polish-guard-licence.ts), or
   *  past TERM_UNITS_MAX_TEXT. */
  noOpinion?: boolean;
}

export const NO_TERM_UNITS: TermUnits = { units: [], refused: false };

const HAN = /\p{Script=Han}/u;
const LATIN = /\p{Script=Latin}/u;
const cp = (s: string): number => [...s].length;
const flat = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

const WORDISH = /[\p{Script=Latin}\p{N}]/u;
/** x and y are both Latin letters or digits: a word goes on across them. A
 *  Latin term inside a longer Latin word is not that term (PR in Prisma,
 *  Stripe in striped); a particle written onto it is (Claude Code로, FlowMicを). */
const joins = (x: string | undefined, y: string | undefined): boolean => x !== undefined && y !== undefined
  && WORDISH.test(x) && WORDISH.test(y);

const termRegex = (term: string): RegExp =>
  new RegExp(term.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'giu');

/** Each place `term` stands in `text` as a word of its own (UTF-16 offsets, Turkish-İ safe). */
export function termMatches(text: string, term: string): [number, number][] {
  const out: [number, number][] = [];
  if (term.length === 0) return out;
  for (const m of text.matchAll(termRegex(term))) {
    const at = m.index;
    const end = at + m[0].length;
    if (!joins(text[at - 1], m[0][0]) && !joins(m[0][m[0].length - 1], text[end])) out.push([at, end]);
  }
  return out;
}

/** Fast check for R6(a): whether `pol` introduces any term from `terms` absent from `raw`. */
export function hasIntroducedTerm(raw: string, pol: string, terms: readonly string[]): boolean {
  if (!Array.isArray(terms)) return false;
  for (const t of terms) {
    if (typeof t !== 'string') continue;
    const term = t.trim();
    if (term.length === 0) continue;
    if (termMatches(pol, term).length > 0 && termMatches(raw, term).length === 0) return true;
  }
  return false;
}

/** Where, in `pol` (case-insensitive UTF-16 offsets on `pol`), each term the input did not contain sits. */
function termSpans(raw: string, pol: string, terms: readonly string[]): [number, number][] {
  if (!Array.isArray(terms)) return [];
  const out: [number, number][] = [];
  const seen = new Set<string>();
  for (const t of terms) {
    if (typeof t !== 'string') continue;
    const term = t.trim();
    const low = term.toLowerCase();
    if (term.length === 0 || seen.has(low)) continue;
    seen.add(low);
    const hits = termMatches(pol, term);
    if (hits.length === 0 || termMatches(raw, term).length > 0) continue;
    for (const hit of hits) out.push(hit);
  }
  out.sort((x, y) => (x[0] - y[0]) || (y[1] - x[1]));
  const merged: [number, number][] = [];
  for (const s of out) {
    const last = merged[merged.length - 1];
    if (last !== undefined && s[0] < last[1]) last[1] = Math.max(last[1], s[1]);
    else merged.push([s[0], s[1]]);
  }
  return merged;
}

function lowerBound<T>(arr: readonly T[], pred: (x: T) => boolean): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pred(arr[mid]!)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** The input stretch the output span [s, e) replaced, widened to every diff hunk it touches. */
function rawStretch(s: number, e: number, hunks: readonly UnitHunk[]): [number, number] | null {
  const iA = lowerBound(hunks, (h) => !(h.polEnd <= s && !(h.polStart === h.polEnd && h.polStart === s)));
  let a = s + (iA > 0 ? hunks[iA - 1]!.rawEnd - hunks[iA - 1]!.polEnd : 0);
  const iB = lowerBound(hunks, (h) => h.polEnd > e);
  let b = e + (iB > 0 ? hunks[iB - 1]!.rawEnd - hunks[iB - 1]!.polEnd : 0);
  let touched = false;
  for (let i = lowerBound(hunks, (h) => h.polEnd > s); i < hunks.length; i++) {
    const h = hunks[i]!;
    if (h.polStart >= e) break;
    const overlaps = h.polStart < e && s < h.polEnd;
    const deletionInside = h.polStart === h.polEnd && h.polStart > s && h.polStart < e;
    if (overlaps || deletionInside) { touched = true; a = Math.min(a, h.rawStart); b = Math.max(b, h.rawEnd); }
  }
  return touched && a < b ? [a, b] : null;
}

/** The input under the output's [s, e): an end inside a hunk takes that hunk's end,
 *  an end in equal text maps by the offset of the hunks before it. */
function heardRange(s: number, e: number, hunks: readonly UnitHunk[], found: readonly [number, number]): [number, number] {
  const shiftAt = (x: number): number => {
    const idx = lowerBound(hunks, (h) => h.polEnd > x);
    return idx > 0 ? hunks[idx - 1]!.rawEnd - hunks[idx - 1]!.polEnd : 0;
  };
  const into = (x: number, end: boolean): UnitHunk | undefined => {
    const idx = lowerBound(hunks, (h) => (end ? h.polEnd >= x : h.polEnd > x));
    const h = hunks[idx];
    if (h === undefined) return undefined;
    return (end ? h.polStart < x && x <= h.polEnd : h.polStart <= x && x < h.polEnd) ? h : undefined;
  };
  let lo = into(s, false)?.rawStart ?? s + shiftAt(s);
  let hi = into(e, true)?.rawEnd ?? e + shiftAt(e);
  for (let i = lowerBound(hunks, (h) => h.polEnd > s); i < hunks.length; i++) {
    const h = hunks[i]!;
    if (h.polStart >= e) break;
    if ((h.polStart < e && s < h.polEnd) || (h.polStart === h.polEnd && h.polStart > s && h.polStart < e)) {
      lo = Math.min(lo, h.rawStart);
      hi = Math.max(hi, h.rawEnd);
    }
  }
  return lo < hi ? [lo, hi] : [found[0], found[1]];
}

const latinJoin = (x: string | undefined, y: string | undefined): boolean => x !== undefined && y !== undefined && /\p{Script=Latin}/u.test(x) && /\p{Script=Latin}/u.test(y);

const CJK_BOUNDARY = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const QUOTE_OR_BRACKET = /["'“”‘’「」『』()（）\[\]【】《》〈〉]/u;
const SENTENCE_PUNCT = /[.,;:?!。，；：？！．]/u;

function isQuoteBoundary(raw: string, i: number): boolean {
  const c = raw[i]!;
  if (!QUOTE_OR_BRACKET.test(c)) return false;
  if ((c === "'" || c === '’') && /\p{L}/u.test(raw[i - 1] ?? '') && /\p{L}/u.test(raw[i + 1] ?? '')) return false;
  return true;
}

function samePunctKind(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  if (a === b) return true;
  return [/[,，、]/u, /[.。．]/u, /[?？]/u, /[!！]/u, /[:：]/u, /[;；]/u].some((re) => re.test(a) && re.test(b));
}

/** Extend [a0, b0) up to neighbouring whitespace, CJK, delimiters, or sentence punctuation at word ends.
 *  Never trims away leading/trailing marks or line breaks that disappeared from `pol`. */
function extendLicenceSpan(
  raw: string,
  pol: string,
  [s, e]: readonly [number, number],
  [a0, b0]: readonly [number, number],
): [number, number] {
  let a = a0;
  let b = b0;
  while (a < b && SPACE.test(raw[a]!)) a += 1;
  while (b > a && SPACE.test(raw[b - 1]!)) b -= 1;
  if (a >= b) return [a, b];
  while (a > 0) {
    const c = raw[a - 1]!;
    if (/\s/u.test(c) || CJK_BOUNDARY.test(c) || isQuoteBoundary(raw, a - 1)) break;
    if (SENTENCE_PUNCT.test(c) || c === '、') {
      const keepDecimal = c === '.' && /\p{N}/u.test(raw[a] ?? '') && (a - 2 < 0 || /[\p{N}\s]/u.test(raw[a - 2]!));
      const keepNumSep = (c === ',' || c === '、') && /\p{N}/u.test(raw[a - 2] ?? '') && /\p{N}/u.test(raw[a] ?? '');
      if (!keepDecimal && !keepNumSep) break;
    }
    a -= 1;
  }
  while (b < raw.length) {
    const c = raw[b]!;
    if (/\s/u.test(c) || CJK_BOUNDARY.test(c) || isQuoteBoundary(raw, b)) break;
    if (SENTENCE_PUNCT.test(c) || c === '、') {
      const keepInternal = /\p{N}/u.test(raw[b - 1] ?? '') && /\p{N}/u.test(raw[b + 1] ?? '');
      if (!keepInternal) break;
    }
    b += 1;
  }
  while (a < b && SPACE.test(raw[a]!)) a += 1;
  while (b > a && SPACE.test(raw[b - 1]!)) b -= 1;
  if (a < b && isQuoteBoundary(raw, a) && s > 0 && isQuoteBoundary(pol, s - 1)) a += 1;
  if (b > a && isQuoteBoundary(raw, b - 1) && e < pol.length && isQuoteBoundary(pol, e)) b -= 1;
  if (a < b && (SENTENCE_PUNCT.test(raw[a]!) || raw[a] === '、') && s > 0 && samePunctKind(raw[a], pol[s - 1])) a += 1;
  if (b > a && (SENTENCE_PUNCT.test(raw[b - 1]!) || raw[b - 1] === '、') && e < pol.length && samePunctKind(raw[b - 1], pol[e])) b -= 1;
  while (a < b && SPACE.test(raw[a]!)) a += 1;
  while (b > a && SPACE.test(raw[b - 1]!)) b -= 1;
  return [a, b];
}

/** The input sub-stretches of [a, b) on unit boundaries (a Han character or a whole word). */
function subStretches(raw: string, a: number, b: number): [number, number][] {
  const units: [number, number][] = [];
  for (const m of raw.slice(a, b).matchAll(/\p{Script=Han}|[\p{L}\p{N}]+/gu)) units.push([a + m.index, a + m.index + m[0].length]);
  const out: [number, number][] = [];
  for (let i = 0; i < units.length; i++) for (let j = i; j < units.length && j < i + 12; j++) out.push([units[i]![0], units[j]![1]]);
  return out;
}

// Spaces only: a line break next to the term is not part of it (a PC types it
// as Enter), so it stays in the text the rest of the check reads.
const SPACE = /[ \t\u00a0\u3000]/u;

function widen(text: string, [a, b]: readonly [number, number]): [number, number] {
  let s = a;
  let e = b;
  while (s > 0 && SPACE.test(text[s - 1]!)) s -= 1;
  while (e < text.length && SPACE.test(text[e]!)) e += 1;
  return [s, e];
}

/**
 * A word heard and a word of the term that differ by a negating or opposite
 * prefix (real / Unreal, descend / Ascend, outbound / Inbound): close in sound
 * and spelling, opposite in meaning. Such a stretch is never a unit, not even
 * when it is a declared wrong form.
 */
function polar(heard: string, term: string): boolean {
  const hw = heard.toLowerCase().match(/\p{L}+/gu) ?? [];
  const tw = term.toLowerCase().match(/\p{L}+/gu) ?? [];
  return polarPair(flat(heard), flat(term)) || hw.some((a) => tw.some((b) => polarPair(a, b)));
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
}

/**
 * Latin heard, Latin term, spelled alike: the content check's old excuse for
 * a known term (stt-polish-guard-content.ts byTerm: edit distance at most 0.4
 * of the longer spelling, at most 3 x term + 3 letters heard), kept here for
 * what the ear misses ("cube control" / kubectl, where "ctl" is read as a
 * word). Now confined to the one replaced stretch, to a term of at least four
 * letters, and to a term the engine heard as MORE words than it has: one word
 * for another (workflow / worktree, MB / GB) is a different word, not a split.
 */
function spelledAlike(heard: string, term: string): boolean {
  if (/\p{Script=Han}/u.test(heard + term)) return false;
  const words = (x: string): number => (x.match(/[\p{L}\p{N}]+/gu) ?? []).length;
  if (words(heard) <= words(term)) return false;
  const h = heard.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const t = term.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  if (t.length < 4 || h.length === 0 || h.length > 3 * t.length + 3) return false;
  return editDistance(h, t) <= Math.ceil(0.4 * Math.max(h.length, t.length));
}

/** Past this many UTF-16 units of input or output checkMeaningPreserved returns
 *  main's verdict directly before running branchMeaning or the quadratic diff.
 *  The constant stays exported for callers/tests (stt-polish-guard-termunits-cost.test.ts). */
export const TERM_UNITS_MAX_TEXT = 2_000;
/** A text past TERM_UNITS_MAX_TEXT: main's verdict. */
export const TERM_UNITS_TOO_LONG: TermUnits = { units: [], refused: false, noOpinion: true };
/** A replaced stretch longer than this (code points) is not one mishearing. */
const MAX_STRETCH = 40;
const NO_OPINION: TermUnits = { units: [], refused: false, noOpinion: true };

const MAX_EAR_CALLS = 120;
const EN_ONES: Readonly<Record<string, number>> = Object.assign(Object.create(null) as Record<string, number>, {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
  eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19,
});
const EN_TENS: Readonly<Record<string, number>> = Object.assign(Object.create(null) as Record<string, number>, {
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
});

/**
 * `heard` with small spoken numbers written as digits (十六 -> 16, twenty two
 * -> 22, 0-99 in English, any Chinese numeral run that is one value), so a
 * term with digits can be compared (iPhone 16 / 爱疯十六, Node 22 / note twenty
 * two). Only used for a term that has digits; the value still has to match
 * (爱疯十六 never sounds like iPhone 15), and the number check compares every
 * number of the sentence anyway.
 */
function spokenDigits(heard: string): string {
  const en = heard.replace(/\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[\s-]+(one|two|three|four|five|six|seven|eight|nine))?\b|\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen)\b/giu,
    (m, tens?: string, unit?: string, one?: string) => {
      if (one !== undefined) return String(EN_ONES[one.toLowerCase()]);
      return String(EN_TENS[tens!.toLowerCase()]! + (unit === undefined ? 0 : EN_ONES[unit.toLowerCase()]!));
    });
  return en.replace(/[零〇一二两三四五六七八九十百千]+/gu, (m) => { const v = parseHanNumber(m); return v === null ? m : ` ${v} `; });
}

/** The ear's distance from `heard` to `term`; null when it cannot read one
 *  side (Hangul, kana, Cyrillic, or a term with digits where the stretch says
 *  no number it can read): no opinion. A side it reads but that is too short
 *  to compare (爱 / AI) is compared and not alike (Infinity). A term with
 *  digits is compared after spokenDigits. */
function earDistance(heard: string, term: string): number | null {
  const h = /[0-9]/u.test(term) ? spokenDigits(heard) : heard;
  if (/[0-9]/u.test(term) && !/[0-9]/u.test(h)) return null;
  if (soundKeys(h) === null || soundKeys(term) === null) return null;
  return phoneticDistance(h, term) ?? Number.POSITIVE_INFINITY;
}

/** More than four words, or longer than 24 code points: a phrase, not a term. */
function sentenceLike(term: string): boolean {
  return (term.match(/[\p{L}\p{N}]+/gu) ?? []).length > 4 || cp(term) > 24;
}

/** Drop malformed non-string entries so user/caller term lists never throw. */
export function cleanDeclaredTerms(terms: readonly string[] | undefined): string[] {
  return Array.isArray(terms) ? terms.filter((t): t is string => typeof t === 'string') : [];
}

/** Normalize malformed declaredForms entries (missing arrays, nulls, non-strings). */
export function cleanDeclaredForms(forms: readonly DeclaredTermForms[] | undefined): DeclaredTermForms[] | undefined {
  if (forms === undefined) return undefined;
  if (!Array.isArray(forms)) return [];
  const out: DeclaredTermForms[] = [];
  for (const f of forms) {
    if (f === null || typeof f !== 'object' || typeof f.term !== 'string') continue;
    out.push({
      term: f.term,
      aliases: Array.isArray(f.aliases) ? f.aliases.filter((x: unknown): x is string => typeof x === 'string') : [],
      heardAs: Array.isArray(f.heardAs) ? f.heardAs.filter((x: unknown): x is string => typeof x === 'string') : [],
    });
  }
  return out;
}

function formMap(
  forms: readonly DeclaredTermForms[] | undefined,
  pick: (f: DeclaredTermForms) => readonly string[] | undefined,
  onlyTerms: ReadonlySet<string>,
): Map<string, Map<string, string[]>> {
  const out = new Map<string, Map<string, string[]>>();
  if (onlyTerms.size === 0 || !Array.isArray(forms)) return out;
  for (const f of forms) {
    if (f === null || typeof f !== 'object' || typeof f.term !== 'string') continue;
    const key = f.term.trim().toLowerCase();
    if (!onlyTerms.has(key)) continue;
    const list = pick(f);
    if (!Array.isArray(list)) continue;
    let byCanon = out.get(key);
    if (byCanon === undefined) {
      byCanon = new Map<string, string[]>();
      out.set(key, byCanon);
    }
    for (const w of list) {
      if (typeof w !== 'string') continue;
      const c = l2Canon(w);
      if (c.length === 0) continue;
      const arr = byCanon.get(c);
      if (arr === undefined) byCanon.set(c, [w]);
      else arr.push(w);
    }
  }
  return out;
}

const PURE_HAN = /^\p{Script=Han}+$/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

function hunkPure(pol: string, s: number, e: number, hunks: readonly UnitHunk[]): boolean {
  for (let i = lowerBound(hunks, (h) => h.polEnd > s); i < hunks.length; i++) {
    const h = hunks[i]!;
    if (h.polStart >= e) break;
    if (LETTER_OR_DIGIT.test(pol.slice(h.polStart, s)) || LETTER_OR_DIGIT.test(pol.slice(e, h.polEnd))) return false;
  }
  return true;
}

/** R1: verify every unit is L1/L2 and the output introduces no extra copies of any unit's term. */
export function validUnitCopies(raw: string, pol: string, units: readonly TermUnit[]): boolean {
  if (units.length === 0) return false;
  const byTerm = new Map<string, TermUnit[]>();
  for (const u of units) {
    if (u.licence !== 'L1' && u.licence !== 'L2') return false;
    const key = u.term.trim().toLowerCase();
    const list = byTerm.get(key) ?? [];
    list.push(u);
    byTerm.set(key, list);
  }
  const cores = units.map((u) => u.polCore).sort((x, y) => x[0] - y[0] || y[1] - x[1]);
  const maxEnds: number[] = [];
  let maxE = -1;
  for (const [, end] of cores) {
    if (end > maxE) maxE = end;
    maxEnds.push(maxE);
  }
  const strictlyInsideUnit = (a: number, b: number): boolean => {
    const idx = lowerBound(cores, (c) => c[0] > a) - 1;
    for (let j = idx; j >= 0 && maxEnds[j]! >= b; j--) {
      const [c0, c1] = cores[j]!;
      if (c0 <= a && b <= c1 && (c0 < a || b < c1)) return true;
    }
    return false;
  };
  for (const group of byTerm.values()) {
    const term = group[0]!.term.trim();
    const rawCount = termMatches(raw, term).length;
    const polHits = termMatches(pol, term).filter(([a, b]) => !strictlyInsideUnit(a, b));
    if (polHits.length - rawCount !== group.length) return false;
  }
  return true;
}

/** R1: remove the licensed units' terms from `declaredTerms` and `declaredForms` when judging the view. */
export function stripUnitTerms(opts: GuardOpts, units: readonly TermUnit[]): GuardOpts {
  const unitTerms = new Set(units.map((u) => u.term.trim().toLowerCase()));
  const cleanedForms = cleanDeclaredForms(opts.declaredForms);
  return {
    ...opts,
    declaredTerms: cleanDeclaredTerms(opts.declaredTerms).filter((t) => !unitTerms.has(t.trim().toLowerCase())),
    ...(cleanedForms !== undefined
      ? { declaredForms: cleanedForms.filter((f) => !unitTerms.has(f.term.trim().toLowerCase())) }
      : {}),
  };
}

/**
 * The declared-term units of this polish, and whether one of them is a
 * cross-script substitution that does not sound alike. `known` is the guard's
 * known-term list (refusal); `declared` the terms of this recording's own list
 * (units); `forms` their declared wrong forms (GuardOpts.declaredForms, card
 * R2); `hunks` the guard's own character diff (UTF-16 offsets).
 *
 * A replaced stretch makes a unit when it is one of the term's aliases (always
 * replaced, the user's explicit rule) or one of its heard-as hints, or when it
 * sounds like the term AND is not an ordinary word of the language
 * (stt-polish-guard-ordinary.ts). Never when one of its words and one of the
 * term's differ by a negating or opposite prefix (polar, above).
 */
export function declaredTermUnits(
  raw: string,
  pol: string,
  known: readonly string[],
  declared: readonly string[],
  forms: readonly DeclaredTermForms[] | undefined,
  hunks: readonly UnitHunk[],
  lang?: string,
): TermUnits {
  // A text this long is not judged term by term (cost, see TERM_UNITS_MAX_TEXT).
  if (raw.length > TERM_UNITS_MAX_TEXT || pol.length > TERM_UNITS_MAX_TEXT) return TERM_UNITS_TOO_LONG;
  const units: TermUnit[] = [];
  const isDeclared = new Set(cleanDeclaredTerms(declared).map((t) => t.trim().toLowerCase()));
  const claimedRaw: [number, number][] = [];
  let earBudget = MAX_EAR_CALLS;
  let noOpinion = false;
  const spans = termSpans(raw, pol, known).map(([s, e]) => {
    const found = rawStretch(s, e, hunks);
    if (found === null) return { s, e, stretch: null, heardSpan: null }; // inserted, nothing replaced: judged as before
    // The stretch ends where the heard word ends (Stripe over "striped").
    const stretch: [number, number] = [found[0], found[1]];
    while (stretch[0] > 0 && joins(raw[stretch[0] - 1], raw[stretch[0]])) stretch[0] -= 1;
    while (stretch[1] < raw.length && joins(raw[stretch[1] - 1], raw[stretch[1]])) stretch[1] += 1;
    // The heard span of the licence: the replaced stretch, to the ends of its Latin words only.
    const heardSpan = heardRange(s, e, hunks, found);
    while (heardSpan[0] > 0 && latinJoin(raw[heardSpan[0] - 1], raw[heardSpan[0]])) heardSpan[0] -= 1;
    while (heardSpan[1] < raw.length && latinJoin(raw[heardSpan[1] - 1], raw[heardSpan[1]])) heardSpan[1] += 1;
    return { s, e, stretch, heardSpan };
  });
  const occurringOwn = new Set<string>();
  for (const x of spans) {
    if (x.stretch === null) continue;
    const term = pol.slice(x.s, x.e);
    const low = term.toLowerCase();
    if (isDeclared.has(low) && !sentenceLike(term)) occurringOwn.add(low);
  }
  const aliasForms = formMap(forms, (f) => f.aliases, occurringOwn);
  const heardForms = formMap(forms, (f) => f.heardAs, occurringOwn);
  const allStretches = spans.flatMap((x) => (x.stretch !== null ? [x.stretch] : []));
  for (const { s, e, stretch, heardSpan } of spans) {
    if (stretch === null || heardSpan === null) continue;
    const term = pol.slice(s, e);
    // A sentence on the list is not a vocabulary word (review of the merged
    // branch, vt-en-117: a six-word term hid Anna -> Hanna): no unit, no licence.
    const own = isDeclared.has(term.toLowerCase()) && !sentenceLike(term);
    const aliases = aliasForms.get(term.toLowerCase());
    const hints = heardForms.get(term.toLowerCase());

    // R6(b): decide L1/L2 FIRST, before any phonetic work.
    if (own) {
      const around = changedAround(raw, pol, hunks, stretch, allStretches, stretch);
      const span = extendLicenceSpan(raw, pol, [s, e], around.reduce<[number, number]>((t, [x, y]) => [Math.min(t[0], x), Math.max(t[1], y)], [heardSpan[0], heardSpan[1]]));
      const heardAll = raw.slice(span[0], span[1]);
      const l1 = l1LicenceOk(heardAll, term, lang);
      const canonAll = l2Canon(heardAll);
      const formsList = canonAll.length > 0 ? [...(aliases?.get(canonAll) ?? []), ...(hints?.get(canonAll) ?? [])] : [];
      const l2 = !l1 && formsList.length > 0 && l2LicenceOk(heardAll, formsList, term, lang);
      const claimIdx = lowerBound(claimedRaw, (c) => c[1] > span[0]);
      const unclaimed = claimIdx >= claimedRaw.length || claimedRaw[claimIdx]![0] >= span[1];
      if (span[0] < span[1] && (l1 || l2) && !polar(heardAll, term) && hunkPure(pol, s, e, hunks) && unclaimed) {
        claimedRaw.splice(claimIdx, 0, span);
        const p = widen(pol, [s, e]);
        const r = widen(raw, span);
        const spelled = l1 && termHoldsNumber(term, lang);
        units.push({
          term,
          pol: p,
          polCore: [s, e],
          raw: r,
          growth: Math.max(0, cp(pol.slice(p[0], p[1])) - cp(raw.slice(r[0], r[1]))),
          licence: l1 ? 'L1' : 'L2',
          ...(spelled ? { spelled: true as const } : {}),
        });
        continue;
      }
    }

    if (cp(raw.slice(stretch[0], stretch[1])) > MAX_STRETCH) {
      if (own) noOpinion = true;
      continue;
    }
    const fullHeard = raw.slice(stretch[0], stretch[1]);
    const crossScript = (HAN.test(fullHeard) && !LATIN.test(fullHeard) && LATIN.test(term) && !HAN.test(term))
      || (LATIN.test(fullHeard) && !HAN.test(fullHeard) && HAN.test(term) && !LATIN.test(term));
    // R6(b): coding default same-script stretches cannot trigger any refusal or licence.
    if (!own && !crossScript) continue;
    // R6(d): cap sound comparisons per call; once reached, stretch gets no licence / no excuse.
    if (earBudget <= 0) continue;

    let matched = false;
    let denied = false;
    let soundAlike = false;
    let capped = false;
    const termHanLen = PURE_HAN.test(term) ? cp(term) : 0;
    const fullInSubs = stretch[0] < stretch[1];
    const subs = subStretches(raw, stretch[0], stretch[1]);
    const candidates: readonly [number, number][] = fullInSubs && !subs.some(([a, b]) => a === stretch[0] && b === stretch[1])
      ? [stretch, ...subs] : subs;
    for (const sub of candidates) {
      const heard = raw.slice(sub[0], sub[1]);
      if (polar(heard, term)) continue;
      const canon = l2Canon(heard);
      const formMatches = own && canon.length > 0 ? [...(aliases?.get(canon) ?? []), ...(hints?.get(canon) ?? [])] : [];
      const declaredForm = formMatches.some((w) => !isMeaningOnlyForm(w));
      if (declaredForm) { matched = true; break; }
      let near = spelledAlike(heard, term);
      if (!near && !(termHanLen > 0 && PURE_HAN.test(heard) && (cp(heard) > 3 * termHanLen + 2 || termHanLen > 3 * cp(heard) + 2))) {
        if (earBudget <= 0) { capped = true; break; }
        earBudget -= 1;
        const d = earDistance(heard, term);
        near = d !== null && d <= SOUND_ALIKE_MAX + 1e-9;
      }
      if (!near) continue;
      soundAlike = true;
      if (!own) break;
      if (isOrdinaryWord(heard, lang)) denied = true;
      else { matched = true; break; }
    }

    if (matched) { noOpinion = true; continue; }
    if (denied) return { units: [], refused: false, overEverydayWord: true };
    if (soundAlike || capped) continue;
    if (earBudget <= 0) continue;
    earBudget -= 1;
    if (earDistance(fullHeard, term) === null) { if (own) noOpinion = true; continue; }
    if (crossScript) return { units: [], refused: true };
  }
  return noOpinion ? NO_OPINION : { units, refused: false };
}

/** The guard's character diff (stt-polish-guard.ts diffChars), passed in. */
export type CharDiff = (a: string, b: string,
  onHunk?: (h: { rawText: string; polText: string }, rawStart: number, polStart: number) => void) => { distance: number };

/** The input against the view: distance, hunks, and where each hunk starts in the view. */
export interface ViewDiff { distance: number; hunks: { rawText: string; polText: string }[]; polStarts: number[] }

export interface TermView {
  /** The output with each unit's term put back to the stretch it replaced:
   *  what is left is the polish's own edit, and the content, clause, length,
   *  distance and open-class checks read that (review finding 3: the clause
   *  the diff folded into the term's chunk counts as a deletion). */
  view: string;
  /** The input against `view`; null when the view is the output itself. */
  diff: ViewDiff | null;
  /** Terms the content check may excuse a word by (stt-polish-guard-content.ts). */
  contentTerms: readonly string[];
  /** Terms the name check accepts as new names. */
  nameTerms: readonly string[];
  /** Terms an introduced occurrence of which is one open-class token. */
  tokenTerms: readonly string[];
  /** No opinion (TermUnits.noOpinion): the caller adds the before-R1 whole-term allowance. */
  legacy: boolean;
}

/**
 * How the rest of the check reads this polish, given its term units. The
 * view's diff is not a second diff of the whole text (that doubles a cost
 * quadratic in its length): the guard's own alignment is kept wherever it
 * matched text no unit touches, and only the stretches between such matches
 * are diffed again. Linear in the text for a fixed stretch size.
 */
export function termView(raw: string, pol: string, tu: TermUnits, codingOnly: readonly string[], known: readonly string[],
  hunks: readonly UnitHunk[], diff: CharDiff): TermView {
  if (tu.noOpinion === true) return { view: pol, diff: null, contentTerms: known, nameTerms: known, tokenTerms: known, legacy: true };
  const terms = { contentTerms: codingOnly, nameTerms: [...codingOnly, ...tu.units.map((u) => u.term)], tokenTerms: codingOnly, legacy: false };
  if (tu.units.length === 0) return { view: pol, diff: null, ...terms };
  // What the view has in place of each unit; two units may share the space between them.
  const units = [...tu.units].sort((x, y) => x.pol[0] - y.pol[0]);
  const backs = units.map((u, i) => {
    const next = units[i + 1];
    const shared = next !== undefined && next.pol[0] < u.pol[1];
    const text = raw.slice(u.raw[0], u.raw[1]);
    return { a: u.pol[0], e: shared ? next.pol[0] : u.pol[1], text: shared ? text.replace(/[ \t\u00a0\u3000]+$/u, '') : text };
  });
  const out: ViewDiff = { distance: 0, hunks: [], polStarts: [] };
  let view = '';
  let segR = 0;
  let segP = 0;
  let k = 0; // first back not yet put in the view
  const flush = (rEnd: number, pEnd: number): void => {
    let piece = '';
    let at = segP;
    for (; k < backs.length && backs[k]!.a < pEnd; k++) { piece += pol.slice(at, backs[k]!.a) + backs[k]!.text; at = backs[k]!.e; }
    piece += pol.slice(at, pEnd);
    if (segR === rEnd && piece.length === 0) return;
    const base = view.length;
    out.distance += diff(raw.slice(segR, rEnd), piece, (h, _rs, ps) => { out.hunks.push(h); out.polStarts.push(base + ps); }).distance;
    view += piece;
  };
  let r = 0;
  let p = 0;
  let j = 0; // sweep over backs for the runs
  const run = (r0: number, p0: number, len: number): void => {
    while (j < backs.length && backs[j]!.e <= p0) j += 1;
    if (len === 0 || (j < backs.length && backs[j]!.a < p0 + len)) return; // touched: part of a stretch
    flush(r0, p0);
    view += pol.slice(p0, p0 + len);
    segR = r0 + len;
    segP = p0 + len;
  };
  for (const h of hunks) { run(r, p, h.polStart - p); r = h.rawEnd; p = h.polEnd; }
  run(r, p, pol.length - p);
  flush(raw.length, pol.length);
  return { view, diff: out, ...terms };
}

/** `text` with every span replaced by spaces of the same UTF-16 length. */
export function blankSpans(text: string, spans: readonly (readonly [number, number])[]): string {
  let out = text;
  for (const [a, b] of spans) out = out.slice(0, a) + ' '.repeat(b - a) + out.slice(b);
  return out;
}

/**
 * lemmaDrift (stt-polish-guard-lemmas.ts) with the quantifier and modal classes
 * read on the text outside the units (es "solo" inside "FlowMic Solo").
 * Negation and time classes are always read on the whole text. With no units
 * the outside texts are the inputs and this is lemmaDrift.
 */
export function lemmaDriftOutsideUnits(
  raw: string, pol: string, rawOutside: string, polOutside: string, lang: string | undefined,
): string | null {
  for (const cls of lemmaClasses(lang)) {
    const inUnitExempt = cls.cat === 'quantifier' || cls.cat === 'modal';
    const [a, b] = inUnitExempt ? [rawOutside, polOutside] : [raw, pol];
    if (lemmaCount(cls, a) !== lemmaCount(cls, b)) return cls.key;
  }
  return null;
}
