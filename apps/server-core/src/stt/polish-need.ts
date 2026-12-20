// 04 §3.3-e (2026-12-16) — "polish only when this line needs it".
//
// A speaking client that opts in (`audio:start.polish_when === 'needed'`, read
// by [[readPolishWhen]]) asks the relay to skip the language model for a line
// that is already clean, so the final leaves at once instead of waiting
// ~0.5-1.1 s for a model that would return it unchanged. The bridge
// (engine/stt-session-polish.ts `runPolishedFinal`) asks [[polishNeed]] once
// per line, the same granularity the polish already has (each soft-segment
// row and the closing row on their own).
//
// 🔴 THE DIRECTION OF EVERY DOUBT IS "NEEDED". A wrong "needed" costs the
// person half a second; a wrong "not needed" lands a mis-recognised word, a
// filler or a dictated "comma" that the polish would have fixed, with nothing
// to tell them. So every rule below fires on a SIGN, never on the absence of
// one, and the function answers "not needed" only when no rule fired.
//
// WHAT THE RULES ARE TUNED ON (runs over every corpus that exists, 2026-12-16;
// script and raw numbers in flowmic-solo/.local/eval-r2/R3/): each rule exists
// because a line the polish really changed in WORDS would otherwise have been
// skipped. The residual (lines the rules pass whose words the model changed) is
// listed in that report item by item; the remainder of what the polish does to
// passed lines is punctuation, spacing or letter case only.
//
// Pure: no I/O, no clock, no state. Inputs are the line's text, the session's
// declared language and the engine's reported one, the session's vocabulary
// (canonical spelling + every declared wrong form), and the cleanup level.

import type { PolishStrength } from '@flowmic/protocol';
import type { TermRule } from '../compose/dictionary-replace';
import { commandLanguages, dictationCommandRegExp } from './stt-polish-guard-dictation-words';
import { buildNeedEar, type NeedEar } from './polish-need-ear';

/** The `polish_reason` a line skipped by this rule carries (with
 *  `polish:'skipped'`). Deliberately NOT in stt-polish.ts `PolishSkipReason`:
 *  that union names why a polish attempt (or its arming) failed, and this is not
 *  a failure — the model was never asked. Only a session that sent
 *  `polish_when:'needed'` can receive it (04 §3.3-e). */
export const NOT_NEEDED_REASON = 'not_needed';

/** The one value of `audio:start.polish_when` the relay acts on. */
export const POLISH_WHEN_NEEDED = 'needed';

/** True iff the frame carries `polish_when` as its own key with exactly the
 *  value 'needed'. Anything else (absent, another string, a non-string) is
 *  today's behaviour and never a reason to refuse the frame (04 §3.3-e). */
export function readPolishWhen(frame: object): boolean {
  return Object.hasOwn(frame, 'polish_when') && (frame as { polish_when?: unknown }).polish_when === POLISH_WHEN_NEEDED;
}

/** One vocabulary entry as the decision reads it. `wrongForms` = every spelling
 *  the session declared as a mis-hearing of the term: the card's `aliases`, the
 *  packs' curated homophones, and `heard_as` when a term carries it. */
export interface NeedTerm {
  canonical: string;
  wrongForms: readonly string[];
}


export interface PolishNeedInput {
  /** `audio:start.source_lang`, frozen for the session. */
  sessionLang: string;
  /** The language this final reports (engine observation or the session's). */
  language: string;
  terms: readonly NeedTerm[];
  strength: PolishStrength;
  /** The recording's sound check (polish-need-ear.ts), built once per recording. */
  ear?: NeedEar;
}

/** Why a line needs the polish — the first rule that fired. Forensic only: it
 *  goes to the log and the eval, never to the wire. */
export type NeedRule =
  | 'empty' | 'language' | 'script' | 'entity' | 'no_punct' | 'long_run'
  | 'filler' | 'repeat' | 'restart' | 'correction' | 'spoken_punct'
  | 'term_wrong_form' | 'term_spelling' | 'term_sound' | 'mixed' | 'fragment' | 'case';

export type PolishNeed = { needed: true; rule: NeedRule } | { needed: false };

/** What a session that opted in carries to the bridge (SttSessionDeps.polish.need).
 *  Present ⇔ `polish_when:'needed'` AND polish is armed; the one production
 *  writer is engine/stt-factory.ts through [[polishNeedArg]]. */
export interface PolishNeedGate {
  sessionLang: string;
  terms: readonly NeedTerm[];
  ear?: NeedEar;
}

/** The session's vocabulary as the decision reads it, from the SAME rules the
 *  deterministic replacer and the polish check use (compose/scenario-context.ts
 *  `resolveReplacementRules`): canonical, `aliases`, and `heardAs` when the rule
 *  carries it (card R2, 04 §3.3-d, stt/declared-forms.ts). Read tolerantly: a
 *  rule without the field, or a build without card R2, yields aliases only. */
export function needTermsOf(rules: readonly TermRule[]): NeedTerm[] {
  return rules.map((r) => {
    const heard = (r as { heardAs?: unknown }).heardAs;
    const heardAs = Array.isArray(heard) ? heard.filter((h): h is string => typeof h === 'string') : [];
    return { canonical: r.canonical, wrongForms: [...(r.aliases ?? []), ...heardAs] };
  });
}

/** The polish dep's `need` field for a session, spread into it: `{}` when the
 *  session did not opt in, so the dep stays byte-identical to today. */
export function polishNeedArg(polishWhen: 'needed' | undefined, sessionLang: string, rules: readonly TermRule[], makeEar: (terms: readonly NeedTerm[]) => NeedEar = buildNeedEar): { need?: PolishNeedGate } {
  if (polishWhen !== POLISH_WHEN_NEEDED) return {};
  const terms = needTermsOf(rules);
  // The ear precomputes every term's sound here, once for the recording.
  return { need: { sessionLang, terms, ear: makeEar(terms) } };
}

const NEEDED = (rule: NeedRule): PolishNeed => ({ needed: true, rule });

// ── language ────────────────────────────────────────────────────────────────

/** 'zh' | 'en' for a tag the rules were measured on, else null. Simplified
 *  Chinese only: a Traditional tag (zh-TW / zh-HK / zh-Hant) was not measured. */
export function measuredLanguage(tag: string): 'zh' | 'en' | null {
  const t = tag.trim().toLowerCase().replace(/_/gu, '-');
  if (/^zh(?:-(?:cn|sg|hans|hans-cn|hans-sg))?$/u.test(t)) return 'zh';
  if (/^en(?:-[a-z0-9]+)*$/u.test(t)) return 'en';
  return null;
}

// ── script and entity signs ─────────────────────────────────────────────────

const HAN = /\p{Script=Han}/gu;
const OTHER_SCRIPT = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Thai}\p{Script=Devanagari}]/u;
/** A token where letters and digits are glued ("RTS4090", "409048G", "H100"):
 *  the polish prompt repairs exactly these (rule 4), and a clean-looking one
 *  cannot be told from a mis-recognised one by text alone. */
const LETTER_DIGIT = /[A-Za-z][0-9]|[0-9][A-Za-z]/u;

// ── punctuation ─────────────────────────────────────────────────────────────

const ANY_PUNCT = /[，。！？；：、,.!?;:…]/u;
// Negative lookbehind keeps failed end-of-line checks from restarting across repeated terminal marks.
const TERMINAL = /(?<![。！？.!?…])[。！？.!?…]+["”’)）」』]*$/u;
/** A Chinese line longer than this many units (Han characters + Latin words)
 *  with no punctuation inside it. Measured (strict, all corpora): up to 19
 *  units without a mark the polish returned 55 of 61 lines unchanged and added
 *  a comma to 2; from 20 units it added punctuation to most. */
const ZH_SHORT_UNITS = 18;
/** The longest stretch between two marks, same reading. */
const ZH_RUN_UNITS = 20;
/** English: no length effect was visible up to 19 words (strict); these are
 *  set where the corpora run out, so longer lines are polished as today. */
const EN_SHORT_WORDS = 16;
const EN_RUN_WORDS = 24;

function zhUnits(s: string): number {
  return (s.match(HAN)?.length ?? 0) + (s.match(/[A-Za-z0-9]+(?:['’.-][A-Za-z0-9]+)*/gu)?.length ?? 0);
}

function enWords(s: string): number {
  return s.match(/[\p{L}\p{N}]+(?:['’.-][\p{L}\p{N}]+)*/gu)?.length ?? 0;
}

// ── fillers, repeats, restarts, corrections ─────────────────────────────────

const ZH_FILLER = /[嗯呃唔]|额(?=[，,。\s]|$)|(?:^|[，,。！？])\s*(?:就是|然后|反正|怎么说)[，,]|(?:那个|这个)[，,]|那个那个|这个这个|就是说|然后呢|的话呢|怎么说呢|你知道吧|你知道吗/u;
const ZH_FILLER_SMOOTH = /(?:^|[，,])\s*(?:然后|就是|那么|所以说|其实|基本上|反正)/u;
const EN_FILLER = /(?<![\p{L}'’-])(?:u+h*m+|u+h+|uhm|erm+|er|ah+|hmm+|mm+|huh)(?![\p{L}'’-])|\byou know\b|\blike,|,\s*like\b|\bI mean\b/iu;
const EN_FILLER_SMOOTH = /\b(?:basically|actually|literally|kind of|sort of|you see|well,|so,)|^(?:okay|ok|so|well|right|alright)\b|(?:^|[.!?,]\s*)so\s/iu;
/** A Chinese stutter: a pronoun / function word said twice ("我我", "就就"). */
const ZH_STUTTER = /([我你他她它这那就是在有要把])\1(?!\1)/u;
/** Two to four Han characters said twice in a row (这个这个, 我们我们; also the
 *  verb reduplication 研究研究, which is natural — the cost of not telling the
 *  two apart is half a second, the other way round it is a kept stutter).
 *  Not 一X一X (一个一个, 一步一步): a fixed pattern the polish must keep. */
const ZH_REPEAT = /(?!一)(\p{Script=Han}{2,4})\1/u;
const EN_REPEAT = /(?<![\p{L}'’])([\p{L}'’]+)\s+\1(?![\p{L}'’])/iu;
/** A word cut off and restarted ("the- the", "I— I"), or a dash inside the line. */
const EN_RESTART = /[\p{L}]-\s|\s[-–—]\s|[\p{L}][–—]/u;
const ZH_CORRECTION = /不对|不是不是|我是说|我的意思是|应该说|应该是说|哦不|啊不|说错了|更正|重说|准确地说|确切地说|改一下|改成|算了|等一下|不是[^，。！？,.!?]{1,12}[，,]?\s*(?:而)?是/u;
const EN_CORRECTION = /\bno,?\s+wait\b|\bwait,?\s+no\b|\bI mean\b|\bsorry\b|\bscratch that\b|\blet me rephrase\b|\bor rather\b|\bactually,?\s+no\b|\bno,?\s+no\b|\bcorrection\b|\bI meant\b|\bmake that\b|\bI'?m sorry\b|,\s*no,\s/iu;

// ── spoken punctuation and layout ───────────────────────────────────────────

/** Chinese dictation words. The dictation tables in
 *  stt-polish-guard-dictation-words.ts carry no Chinese entry; these are the
 *  words a Chinese speaker says for a mark or a layout break. */
const ZH_SPOKEN_PUNCT = /逗号|句号|问号|感叹号|叹号|冒号|分号|顿号|引号|括号|省略号|破折号|书名号|换行|下一行|另起一行|新段落|另起一段|回车|空格/u;

// ── vocabulary ──────────────────────────────────────────────────────────────

const LATIN_TERM = /^[\p{Script=Latin}\p{N}\s'’.+#&_-]+$/u;
const LATIN_WORD_RE = /[\p{Script=Latin}\p{N}]+(?:['’.+#-][\p{Script=Latin}\p{N}]+)*/gu;
const HAN_RUN_RE = /\p{Script=Han}+/gu;
const SPECIAL_CASE_FOLD = /[\u0130\u017f\u1e9b\u212a]/u;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

// Han/kana neighbours act as boundaries; only Latin letters and digits continue a Latin word.
const LATIN_BOUND = '[\\p{Script=Latin}\\p{N}]';

let edPrev = new Int32Array(64);
let edCur = new Int32Array(64);

function editDistanceFast(a: string, b: string, cap: number): number {
  const n = a.length;
  const m = b.length;
  if (Math.abs(n - m) > cap) return cap + 1;
  if (m + 1 > edPrev.length) {
    edPrev = new Int32Array(m + 32);
    edCur = new Int32Array(m + 32);
  }
  for (let j = 0; j <= m; j += 1) edPrev[j] = j;
  for (let i = 1; i <= n; i += 1) {
    const ca = a.charCodeAt(i - 1);
    edCur[0] = i;
    let rowMin = i;
    for (let j = 1; j <= m; j += 1) {
      const v1 = edPrev[j]! + 1;
      const v2 = edCur[j - 1]! + 1;
      const v3 = edPrev[j - 1]! + (ca === b.charCodeAt(j - 1) ? 0 : 1);
      const v = v1 < v2 ? (v1 < v3 ? v1 : v3) : (v2 < v3 ? v2 : v3);
      edCur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > cap) return cap + 1;
    const tmp = edPrev; edPrev = edCur; edCur = tmp;
  }
  return edPrev[m]!;
}

function charMask32(s: string): number {
  let m = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c >= 97 && c <= 122) m |= 1 << (c - 97);
    else if (c < 128) m |= 1 << 26;
    else m |= 1 << 27;
  }
  return m;
}

function maskCompatible(aMask: number, bMask: number, cap: number): boolean {
  const d1 = aMask & ~bMask;
  const d2 = bMask & ~aMask;
  if (cap === 1) return (d1 & (d1 - 1)) === 0 && (d2 & (d2 - 1)) === 0;
  const r1 = d1 & (d1 - 1);
  const r2 = d2 & (d2 - 1);
  return (r1 & (r1 - 1)) === 0 && (r2 & (r2 - 1)) === 0;
}

interface PreparedWrongForm {
  trimmed: string;
  noWsLower: string;
  containsCanonical: boolean;
  isLatin: boolean;
  specialCaseFold: boolean;
  regex: RegExp | null;
}

interface PreparedTerm {
  canonical: string;
  wrongFormsRef: readonly string[];
  isLatin: boolean;
  hasLatinLetter: boolean;
  canonicalHasSpecialFold: boolean;
  canonicalWithoutRe: RegExp | null;
  wrongForms: PreparedWrongForm[];
  lettersLower: string;
  lettersCount: number;
  misspelledRe: RegExp | null;
  target: string;
  targetCap: number;
  targetMask: number;
  latinMaxWindow: number;
  hanChars: string[] | null;
}

const preparedTermCache = new WeakMap<NeedTerm, PreparedTerm>();

function prepareTerm(term: NeedTerm): PreparedTerm {
  const hit = preparedTermCache.get(term);
  if (hit !== undefined && hit.canonical === term.canonical.trim() && hit.wrongFormsRef === term.wrongForms) {
    return hit;
  }
  const canonical = term.canonical.trim();
  const isLatin = LATIN_TERM.test(canonical);
  const canonicalLower = canonical.toLowerCase();
  const canonicalHasSpecialFold = SPECIAL_CASE_FOLD.test(canonical);

  const wrongForms: PreparedWrongForm[] = [];
  for (let i = 0; i < term.wrongForms.length; i += 1) {
    const trimmed = term.wrongForms[i]!.trim();
    if (trimmed.length === 0 || trimmed === canonical) continue;
    const formIsLatin = LATIN_TERM.test(trimmed);
    const trimmedLower = trimmed.toLowerCase();
    // A wrong form that contains canonical ("轻记录仪" for "轻记录", "Flow Mic" for "Flow")
    // cannot match standalone canonical, so search the original text before cutting canonical out.
    const containsCanonical = isLatin && formIsLatin
      ? trimmedLower !== canonicalLower && trimmedLower.includes(canonicalLower)
      : trimmed.includes(canonical);
    wrongForms.push({
      trimmed,
      noWsLower: trimmedLower.replace(/\s+/gu, ''),
      containsCanonical,
      isLatin: formIsLatin,
      specialCaseFold: SPECIAL_CASE_FOLD.test(trimmed),
      regex: null,
    });
  }

  let lettersLower = '';
  let lettersCount = 0;
  let target = '';
  let targetCap = 1;
  let targetMask = 0;
  let latinMaxWindow = 2;
  let hanChars: string[] | null = null;

  if (isLatin) {
    const noSep = canonical.replace(/[\s._-]+/gu, '');
    lettersCount = [...noSep].length;
    if (lettersCount >= 2) lettersLower = noSep.toLowerCase();
    target = canonicalLower.replace(/[\s._-]+/gu, '');
    if (target.length >= 4) {
      targetCap = target.length >= 8 ? 2 : 1;
      targetMask = charMask32(target);
      latinMaxWindow = Math.max(1, canonical.split(/\s+/u).length) + 1;
    }
  } else {
    const all = [...canonical];
    const han = all.filter((c) => /\p{Script=Han}/u.test(c));
    if (han.length >= 3 && han.length === all.length) hanChars = han;
  }

  const prepared: PreparedTerm = {
    canonical,
    wrongFormsRef: term.wrongForms,
    isLatin,
    hasLatinLetter: /[A-Za-z]/u.test(canonical),
    canonicalHasSpecialFold,
    canonicalWithoutRe: null,
    wrongForms,
    lettersLower,
    lettersCount,
    misspelledRe: null,
    target,
    targetCap,
    targetMask,
    latinMaxWindow,
    hanChars,
  };
  preparedTermCache.set(term, prepared);
  return prepared;
}

interface LatinSpanEntry {
  span: string;
  minSize: number;
  mask: number;
}

interface HanPairHit {
  ch: string[];
  pos: number;
}

interface HanWindowIndex {
  adjPairs: Map<string, HanPairHit[]>;
  skipPairs: Map<string, HanPairHit[]>;
}

class PreparedText {
  readonly lower: string;
  readonly noWsLower: string;
  readonly noSepLower: string;
  readonly hasSpecialCaseFold: boolean;
  private cleanWordsCache: string[] | null = null;
  private latinByLenCache: Map<number, LatinSpanEntry[]> | null = null;
  private hanIndexCache: HanWindowIndex | null = null;

  constructor(readonly raw: string) {
    this.lower = raw.toLowerCase();
    this.noWsLower = this.lower.replace(/\s+/gu, '');
    this.noSepLower = this.lower.replace(/[\s._-]+/gu, '');
    this.hasSpecialCaseFold = SPECIAL_CASE_FOLD.test(raw);
  }

  private getCleanWords(): string[] {
    if (this.cleanWordsCache !== null) return this.cleanWordsCache;
    const words = this.raw.match(LATIN_WORD_RE) ?? [];
    const cleaned = new Array<string>(words.length);
    for (let i = 0; i < words.length; i += 1) {
      cleaned[i] = words[i]!.toLowerCase().replace(/[._-]+/gu, '');
    }
    this.cleanWordsCache = cleaned;
    return cleaned;
  }

  getLatinSpans(maxWindowSize: number, maxWindowLen: number): Map<number, LatinSpanEntry[]> {
    if (this.latinByLenCache !== null) return this.latinByLenCache;
    const cw = this.getCleanWords();
    const bySpan = new Map<string, LatinSpanEntry>();
    const byLen = new Map<number, LatinSpanEntry[]>();
    for (let i = 0; i < cw.length; i += 1) {
      let span = '';
      let len = 0;
      const limit = Math.min(maxWindowSize, cw.length - i);
      for (let size = 1; size <= limit; size += 1) {
        const w = cw[i + size - 1]!;
        span += w;
        len += w.length;
        if (len > maxWindowLen) break;
        if (len < 3) continue;
        const existing = bySpan.get(span);
        if (existing === undefined) {
          const entry: LatinSpanEntry = { span, minSize: size, mask: charMask32(span) };
          bySpan.set(span, entry);
          let bucket = byLen.get(len);
          if (bucket === undefined) { bucket = []; byLen.set(len, bucket); }
          bucket.push(entry);
        } else if (size < existing.minSize) {
          existing.minSize = size;
        }
      }
    }
    this.latinByLenCache = byLen;
    return byLen;
  }

  getHanIndex(): HanWindowIndex {
    if (this.hanIndexCache !== null) return this.hanIndexCache;
    const adjPairs = new Map<string, HanPairHit[]>();
    const skipPairs = new Map<string, HanPairHit[]>();
    const runs = this.raw.match(HAN_RUN_RE);
    if (runs !== null) {
      const seenRun = new Set<string>();
      for (let ri = 0; ri < runs.length; ri += 1) {
        const run = runs[ri]!;
        if (run.length < 3 || seenRun.has(run)) continue;
        seenRun.add(run);
        const ch = [...run];
        if (ch.length < 3) continue;
        for (let i = 0; i + 1 < ch.length; i += 1) {
          const k2 = ch[i]! + ch[i + 1]!;
          let b2 = adjPairs.get(k2);
          if (b2 === undefined) { b2 = []; adjPairs.set(k2, b2); }
          b2.push({ ch, pos: i });
          if (i + 2 < ch.length) {
            const k3 = ch[i]! + ch[i + 2]!;
            let b3 = skipPairs.get(k3);
            if (b3 === undefined) { b3 = []; skipPairs.set(k3, b3); }
            b3.push({ ch, pos: i });
          }
        }
      }
    }
    this.hanIndexCache = { adjPairs, skipPairs };
    return this.hanIndexCache;
  }
}

/** The term's canonical spelling with every occurrence cut out, so a wrong
 *  form that is a piece of the canonical ("Flow" in "FlowMic") is only found
 *  where the canonical is NOT. Uses word boundaries for Latin terms so unrelated
 *  words containing `canonical` ("Docker" for "Doc") are not split. */
function withoutCanonicalFast(text: string, pt: PreparedTerm): string {
  if (!text.includes(pt.canonical)) return text;
  if (pt.isLatin) {
    if (pt.canonicalWithoutRe === null) {
      pt.canonicalWithoutRe = new RegExp(`(?<!${LATIN_BOUND})${escapeRe(pt.canonical)}(?!${LATIN_BOUND})`, 'gu');
    }
    return text.replace(pt.canonicalWithoutRe, '\u0000');
  }
  return text.split(pt.canonical).join('\u0000');
}

function matchWrongForm(tp: PreparedText, wf: PreparedWrongForm): boolean {
  if (!wf.isLatin) return tp.raw.includes(wf.trimmed);
  if (!wf.specialCaseFold && !tp.hasSpecialCaseFold && !tp.noWsLower.includes(wf.noWsLower)) {
    return false;
  }
  if (wf.regex === null) {
    wf.regex = new RegExp(`(?<!${LATIN_BOUND})${escapeRe(wf.trimmed).replace(/\s+/gu, '\\s*')}(?!${LATIN_BOUND})`, 'iu');
  }
  return wf.regex.test(tp.raw);
}

/** The canonical written another way: other case, or split / joined at a space,
 *  hyphen, dot or underscore ("flowmic", "Flow Mic", "work tree"). */
function matchMisspelledCanonical(tp: PreparedText, pt: PreparedTerm): boolean {
  if (pt.lettersCount < 2) return false;
  if (!pt.canonicalHasSpecialFold && !tp.hasSpecialCaseFold && !tp.noSepLower.includes(pt.lettersLower)) {
    return false;
  }
  if (pt.misspelledRe === null) {
    const letters = [...pt.canonical.replace(/[\s._-]+/gu, '')];
    pt.misspelledRe = new RegExp(`(?<!${LATIN_BOUND})${letters.map(escapeRe).join('[\\s._-]?')}(?!${LATIN_BOUND})`, 'giu');
  }
  pt.misspelledRe.lastIndex = 0;
  for (const m of tp.raw.matchAll(pt.misspelledRe)) {
    if (m[0] !== pt.canonical) return true;
  }
  return false;
}

function looksLikeLatinIndexed(byLen: Map<number, LatinSpanEntry[]>, pt: PreparedTerm): boolean {
  const { target, targetCap, targetMask, latinMaxWindow } = pt;
  const minL = Math.max(3, target.length - targetCap);
  const maxL = target.length + targetCap;
  for (let len = minL; len <= maxL; len += 1) {
    const bucket = byLen.get(len);
    if (bucket === undefined) continue;
    for (let i = 0; i < bucket.length; i += 1) {
      const entry = bucket[i]!;
      if (entry.minSize > latinMaxWindow || entry.span === target) continue;
      if (!maskCompatible(entry.mask, targetMask, targetCap)) continue;
      if (editDistanceFast(entry.span, target, targetCap) <= targetCap) return true;
    }
  }
  return false;
}

function looksLikeHanIndexed(idx: HanWindowIndex, han: readonly string[]): boolean {
  const len = han.length;
  // Mismatch at k >= 2 ⇒ [0] and [1] match.
  const b01 = idx.adjPairs.get(han[0]! + han[1]!);
  if (b01 !== undefined) {
    for (let bi = 0; bi < b01.length; bi += 1) {
      const { ch, pos } = b01[bi]!;
      if (pos + len > ch.length) continue;
      let diff = 0;
      for (let k = 2; k < len && diff <= 1; k += 1) {
        if (ch[pos + k] !== han[k]) diff += 1;
      }
      if (diff === 1) return true;
    }
  }
  // Mismatch at k === 0 ⇒ [1] and [2] match.
  const b12 = idx.adjPairs.get(han[1]! + han[2]!);
  if (b12 !== undefined) {
    for (let bi = 0; bi < b12.length; bi += 1) {
      const { ch, pos } = b12[bi]!;
      const start = pos - 1;
      if (start < 0 || start + len > ch.length || ch[start] === han[0]) continue;
      let ok = true;
      for (let k = 3; k < len; k += 1) {
        if (ch[start + k] !== han[k]) { ok = false; break; }
      }
      if (ok) return true;
    }
  }
  // Mismatch at k === 1 ⇒ [0] and [2] match.
  const b02 = idx.skipPairs.get(han[0]! + han[2]!);
  if (b02 !== undefined) {
    for (let bi = 0; bi < b02.length; bi += 1) {
      const { ch, pos } = b02[bi]!;
      if (pos + len > ch.length || ch[pos + 1] === han[1]) continue;
      let ok = true;
      for (let k = 3; k < len; k += 1) {
        if (ch[pos + k] !== han[k]) { ok = false; break; }
      }
      if (ok) return true;
    }
  }
  return false;
}

/** The built-in look-alike check, used when no phonetic matcher is supplied and
 *  in addition to one: a Latin span one edit away from a Latin term of 4+
 *  letters (two edits from 8+), compared case-insensitively over the same
 *  number of words, or with the spaces dropped ("FlowMix" ~ "FlowMic",
 *  "Sonics" ~ "Soniox", "work tree" ~ "WorkTree"); a Han span of the term's
 *  length (3+) that differs from it in one character. */
export function looksLikeTerm(text: string, term: NeedTerm): boolean {
  const pt = prepareTerm(term);
  if (pt.isLatin) {
    if (pt.target.length < 4) return false;
    const words = text.match(LATIN_WORD_RE);
    if (words === null) return false;
    const cw = new Array<string>(words.length);
    for (let i = 0; i < words.length; i += 1) cw[i] = words[i]!.toLowerCase().replace(/[._-]+/gu, '');
    const { target, targetCap, targetMask, latinMaxWindow } = pt;
    const maxLen = target.length + targetCap;
    const minLen = Math.max(1, target.length - targetCap);
    for (let i = 0; i < cw.length; i += 1) {
      let span = '';
      const limit = Math.min(latinMaxWindow, cw.length - i);
      for (let size = 1; size <= limit; size += 1) {
        span += cw[i + size - 1]!;
        if (span.length > maxLen) break;
        if (span.length < minLen || span === target) continue;
        if (!maskCompatible(charMask32(span), targetMask, targetCap)) continue;
        if (editDistanceFast(span, target, targetCap) <= targetCap) return true;
      }
    }
    return false;
  }
  if (pt.hanChars === null) return false;
  const idx = new PreparedText(text).getHanIndex();
  return looksLikeHanIndexed(idx, pt.hanChars);
}

function vocabularyRule(text: string, input: PolishNeedInput): NeedRule | null {
  if (input.terms.length === 0) return null;
  const prepared: PreparedTerm[] = [];
  let maxLatinWindow = 0;
  let maxLatinLen = 0;
  for (let i = 0; i < input.terms.length; i += 1) {
    const pt = prepareTerm(input.terms[i]!);
    if (pt.canonical.length === 0) continue;
    prepared.push(pt);
    if (pt.target.length >= 4) {
      if (pt.latinMaxWindow > maxLatinWindow) maxLatinWindow = pt.latinMaxWindow;
      const needed = pt.target.length + pt.targetCap;
      if (needed > maxLatinLen) maxLatinLen = needed;
    }
  }
  if (prepared.length === 0) return null;

  const basePrep = new PreparedText(text);
  let restCacheKey = '';
  let restPrepCache: PreparedText | null = null;
  const getRestPrep = (pt: PreparedTerm): PreparedText => {
    const rest = withoutCanonicalFast(text, pt);
    if (rest === text) return basePrep;
    if (restPrepCache !== null && restCacheKey === rest) return restPrepCache;
    restCacheKey = rest;
    restPrepCache = new PreparedText(rest);
    return restPrepCache;
  };

  for (let i = 0; i < prepared.length; i += 1) {
    const pt = prepared[i]!;
    let restPrep: PreparedText | null = null;
    for (let wi = 0; wi < pt.wrongForms.length; wi += 1) {
      const wf = pt.wrongForms[wi]!;
      const targetPrep = wf.containsCanonical ? basePrep : (restPrep ??= getRestPrep(pt));
      if (matchWrongForm(targetPrep, wf)) return 'term_wrong_form';
    }
    if (pt.isLatin && matchMisspelledCanonical(basePrep, pt)) return 'term_spelling';
    if (pt.target.length >= 4) {
      const rp = restPrep ?? getRestPrep(pt);
      const maxWin = rp === basePrep ? maxLatinWindow : pt.latinMaxWindow;
      const maxLen = rp === basePrep ? maxLatinLen : pt.target.length + pt.targetCap;
      if (looksLikeLatinIndexed(rp.getLatinSpans(maxWin, maxLen), pt)) return 'term_sound';
    } else if (pt.hanChars !== null) {
      const rp = restPrep ?? getRestPrep(pt);
      if (looksLikeHanIndexed(rp.getHanIndex(), pt.hanChars)) return 'term_sound';
    }
  }
  return null;
}

/** The sound check, asked LAST (only of a line every other rule passed): it is
 *  the one rule whose cost grows with the vocabulary. A declared wrong form
 *  never reaches it: [[vocabularyRule]] makes any of them trigger, everyday
 *  word or not. */
function earRule(text: string, input: PolishNeedInput): NeedRule | null {
  return input.ear?.(text) === true ? 'term_sound' : null;
}

function hasUndeclaredLatin(text: string, terms: readonly NeedTerm[]): boolean {
  if (!/[A-Za-z]/u.test(text)) return false;
  const latinCanonicals: string[] = [];
  for (let i = 0; i < terms.length; i += 1) {
    const pt = prepareTerm(terms[i]!);
    if (pt.hasLatinLetter) latinCanonicals.push(pt.canonical);
  }
  if (latinCanonicals.length === 0) return true;
  latinCanonicals.sort((a, b) => b.length - a.length);
  let rest = text;
  // Longest first, so "FlowMic Solo" is cut before "FlowMic".
  for (let i = 0; i < latinCanonicals.length; i += 1) {
    const c = latinCanonicals[i]!;
    if (rest.includes(c)) rest = rest.split(c).join(' ');
  }
  return /[A-Za-z]/u.test(rest);
}

// ── the decision ────────────────────────────────────────────────────────────

/**
 * Does this line need the polish? `{ needed: false }` only when no rule fired.
 * See the file header for the direction of doubt and the evidence.
 */
export function polishNeed(text: string, input: PolishNeedInput): PolishNeed {
  const t = text.trim();
  // Nothing to judge: today's path decides what an empty line carries.
  if (t.length === 0) return NEEDED('empty');
  // Beyond 2,000 chars a line always needs polish (same direction of doubt);
  // bounds worst-case runtime across all rules and terms.
  if (t.length > 2_000) return NEEDED('long_run');
  const lang = measuredLanguage(input.language);
  if (lang === null || measuredLanguage(input.sessionLang) === null) return NEEDED('language');

  // ── script / entity
  if (OTHER_SCRIPT.test(t)) return NEEDED('script');
  const hanCount = t.match(HAN)?.length ?? 0;
  if (lang === 'en' && hanCount > 0) return NEEDED('script');
  if (lang === 'zh' && hanCount === 0) return NEEDED('script');
  if (LETTER_DIGIT.test(t)) return NEEDED('entity');

  // ── spoken punctuation and layout (before the punctuation rules: a dictated
  // "comma" is itself the reason a line has no comma)
  if (ZH_SPOKEN_PUNCT.test(t)) return NEEDED('spoken_punct');
  for (const l of commandLanguages(lang)) {
    if (dictationCommandRegExp(l)?.test(t) === true) return NEEDED('spoken_punct');
  }

  // ── fillers, repeats, restarts, corrections
  if (lang === 'zh') {
    if (ZH_FILLER.test(t) || (input.strength === 'smooth' && ZH_FILLER_SMOOTH.test(t))) return NEEDED('filler');
    if (ZH_STUTTER.test(t) || ZH_REPEAT.test(t)) return NEEDED('repeat');
    if (ZH_CORRECTION.test(t)) return NEEDED('correction');
  }
  // English inside a Chinese line is read by the English rules too.
  if (EN_FILLER.test(t) || (input.strength === 'smooth' && EN_FILLER_SMOOTH.test(t))) return NEEDED('filler');
  if (EN_REPEAT.test(t)) return NEEDED('repeat');
  if (lang === 'en' && EN_RESTART.test(t)) return NEEDED('restart');
  if (EN_CORRECTION.test(t)) return NEEDED('correction');

  // ── punctuation
  const body = t.replace(TERMINAL, '');
  const runs = body.split(/[，。！？；：、,.!?;:…—–"“”()（）]+/u);
  if (lang === 'zh') {
    if (!ANY_PUNCT.test(body) && zhUnits(body) > ZH_SHORT_UNITS) return NEEDED('no_punct');
    if (runs.some((r) => zhUnits(r) > ZH_RUN_UNITS)) return NEEDED('long_run');
  } else {
    if (!ANY_PUNCT.test(body) && enWords(body) > EN_SHORT_WORDS) return NEEDED('no_punct');
    if (runs.some((r) => enWords(r) > EN_RUN_WORDS)) return NEEDED('long_run');
    // A sentence that starts in lower case: the engine's own sentence casing
    // failed, which it rarely does on a clean line.
    if (/^[\p{Ll}]/u.test(t)) return NEEDED('case');
  }

  // ── vocabulary
  const vocab = vocabularyRule(t, input);
  if (vocab !== null) return NEEDED(vocab);
  // A Latin word in a Chinese line that is not one of the session's own terms,
  // written exactly as declared. Measured: this is where the polish changes
  // words most (product names heard as other English words, a stray letter,
  // an English word standing in for a Chinese one), and a text rule cannot
  // tell a right one from a wrong one without the term list.
  if (lang === 'zh' && hasUndeclaredLatin(t, input.terms)) return NEEDED('mixed');

  // ── fragments: one character, or a lone Latin scrap in a Chinese line
  const bare = t.replace(/[\p{P}\s]+/gu, '');
  if ([...bare].length <= 1) return NEEDED('fragment');

  const ear = earRule(t, input);
  if (ear !== null) return NEEDED(ear);
  return { needed: false };
}
