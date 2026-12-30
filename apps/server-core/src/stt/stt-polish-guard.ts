// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §5 (final pipeline last stage — the
//     opt-in polish's meaning-preservation guard is what keeps it from degrading
//     into a rewrite/summarize feature)
//   docs/archive/strategy/R4-PRIVATE-TASK-CARDS.md WP-R4-6 (opt-in LLM polish layer)
//   Ported VERBATIM from legacy apps/server/src/stt/stt-polish-guard.ts
//     (F-3073 track-B safety gate). Carrying code over takes priority over rewriting it: `checkMeaningPreserved` +
//     its closed-class / cardinality machinery is the PROVEN, adversarially-
//     calibrated guard — the closed-class token sets, the EDIT_DISTANCE_FLOOR=8 /
//     RATIO_MIN_LEN=10 calibration, and the openClassTokenDelta GAP-2 fix are the
//     legacy implementation carried byte-for-byte, not a re-derivation.
//     Divergence from legacy: WP8 P1-2 extended the closed-class TABLES
//     (stt-polish-guard-terms.ts) to the spoken set and generalised the
//     word-boundary matcher from ASCII `\b` to a Unicode letter-boundary so
//     Cyrillic and Hangul are visible. Cardinality calibration is untouched.
//   docs/decisions/2026-07-20-wp4c-polish-guard-calibration.md (legacy calibration)
//
// This file owns ONLY the §3 meaning-preservation guard: `checkMeaningPreserved`
// is the make-or-break mechanism — a two-part accept/reject verdict that
// `polishFinalText` (stt-polish.ts) must honour before ever letting a polished
// string replace the raw final. Split out to respect the file-size cap.

import { firstAround, kept } from './stt-guard-look-back';
import { editOps, OP_DEL, OP_EQ, OP_SUB } from './stt-char-diff';
import { DEFAULT_POLISH_STRENGTH, type PolishStrength } from '@flowmic/protocol';
import {
  CLOSED_CLASS_CATEGORIES,
  CLOSED_CLASS_TERMS,
  WORD_BOUNDARY_TERMS,
} from './stt-polish-guard-terms';
import { lexicalDrift, numberDrift, readNumbers } from './stt-polish-guard-numbers';
import { checkMeaningPreserved as mainMeaning } from './main-guard/stt-polish-guard';
import { boundaryRe, closedClassMultiset } from './stt-polish-guard-closed-count';
import { closedWordDrift, negationScopeDrift } from './stt-polish-guard-closed-words';
import { numberSubjectSwap } from './stt-polish-guard-numctx';
import { contentDrift, introducedTermSpans, pluralDrift } from './stt-polish-guard-content';
import { numberWordChars, numberWordCount } from './stt-polish-guard-numwords';
import { lemmaClasses, lemmaCount, replacedByLemma } from './stt-polish-guard-lemmas';
import { droppedClause, negationClauseDrift, registerDrift } from './stt-polish-guard-structure';
import { categoryDefaultTerms } from './coding-terms';
import { repairReadings, repairSurvives } from './stt-polish-guard-repair';
import { baseLanguage, languageDrift } from './stt-polish-guard-lang';
import { dictationEdits, maskCommands, type SpanHunk } from './stt-polish-guard-dictation';
import { scriptContentDrift } from './stt-polish-guard-cjk';
import { nameSwap } from './stt-polish-guard-names';
import { termHoldsNumber } from './stt-polish-guard-licence';
import {
  blankSpans, cleanDeclaredForms, cleanDeclaredTerms, declaredTermUnits, hasIntroducedTerm, lemmaDriftOutsideUnits,
  NO_TERM_UNITS, stripUnitTerms, TERM_UNITS_MAX_TEXT, TERM_UNITS_TOO_LONG, termMatches, termView,
  validUnitCopies, type TermUnit,
} from './stt-polish-guard-termunits';
import { dropsAmountCharacter } from './stt-polish-guard-amount';
import { turnedMeaning } from './stt-polish-guard-opposites';
import type { GuardOpts } from './stt-polish-guard-opts';

export {
  CLOSED_CLASS_ADDED,
  CLOSED_CLASS_GUARDED_LANGS,
  CLOSED_CLASS_TERMS,
  WORD_BOUNDARY_TERMS,
  isClosedClassGuarded,
} from './stt-polish-guard-terms';
export { closedClassMultiset } from './stt-polish-guard-closed-count';
export type { GuardOpts } from './stt-polish-guard-opts';

// ─── §3.1 cardinality bound (necessary, not sufficient) ──────────────

const EDIT_DISTANCE_FLOOR = 8;
const EDIT_DISTANCE_RATIO = 0.15;
export const RATIO_MIN_LEN = 10;
const OPEN_CLASS_K = 2;

// ─── card C8: the `smooth` calibration ──────────────────────────────────────
//
// 🔴 WHAT IS *NOT* RELAXED, AND WHY EACH ONE IS LOAD-BEARING AT THIS STRENGTH.
// The card's instruction was that smooth "cannot simply drop
// checkMeaningPreserved", because this guard is also what catches a model that
// obeyed an instruction smuggled into the transcript rather than correcting it.
// So exactly one axis moves, and these stay at their strict values:
//   · §3.2 CLOSED-CLASS MULTISET — untouched, K-independent, still rejects on
//     ANY drift. This is the meaning-inversion gate: negation, quantifiers,
//     numerals, digits, modals. "I did not ship it" -> "I shipped it" is a
//     one-token edit that no distance bound will ever catch, and it is the
//     single most damaging thing a smoothing pass can do. Note this also keeps
//     every DIGIT pinned in every language, which is the one part of the
//     closed-class set that is script-independent (see the per-language note on
//     CLOSED_CLASS_TERMS).
//   · the PROTECTED-TERMS check — untouched. It lives in the caller
//     (stt-polish.ts `protectedTermDrift`) and never consults the strength: a
//     dictionary term is the user's explicit configuration, and "smoother" is
//     not a licence to undo it.
//   · the LENGTH-RATIO UPPER bound (1.5) — untouched. Smoothing REMOVES; a
//     smoothed output that grew by half is adding content, which is the
//     signature of a model that answered the transcript instead of tidying it.
//     Only the LOWER bound moves, and only because deletion is the licensed
//     operation.
//
// 🔴 THE NUMBERS ARE MEASURED, NOT PICKED. Against the `realtime` corpus,
// staged input -> golden_good, read out of [[GuardMetrics]] (dev box
// dev-pc-a, 2026-08-17, n=46 measurable pairs):
//
//     family         n    max distRatio   lengthRatio     max openClass
//     filler        10        0.450       [0.55, 0.843]        9
//     runon         10        0.136       [1.02, 1.095]        2
//     homophone      9        0.154       [0.917, 1.077]       1
//     numeric        7        0.133       [1.016, 1.133]       1
//     code_switch    6        0.044       [1.00, 1.026]        0
//     interrogative  2        0.069       [1.00, 1.034]        0
//     negation       1        0.045       [1.045, 1.045]       0
//     declarative    1        0.033       [1.00, 1.00]         0
//
// Two things fall out of that table and both are load-bearing:
//   1. THE RELAXATION IS TARGETED. Every family except `filler` sits far under
//      even the STRICT bounds, so widening them changes nothing for those cases
//      — the smooth calibration is not a blanket loosening, it is sized to the
//      one operation the owner asked for.
//   2. THE GATE BEING KEPT NEVER FIRED. On the strict bounds this family was
//      admitted 0 of 10 (7 `edit-distance-exceeded`, 3
//      `open-class-delta-exceeded`) and NOT ONE rejection was a closed-class
//      drift. So the axis that stays is the axis that was never the obstacle.
//
// ⚠️ HEADROOM, AND WHERE IT IS DELIBERATELY GENEROUS. The distance and length
// bounds sit just past the observed worst case (0.450 -> 0.5, 0.55 -> 0.4).
// `openClassK` is set to 12 against an observed max of 9, which is more slack
// than the others, and the reason is the sample rather than the statistic: those
// ten cases are Chinese and English only. A filler run tokenizes differently in
// a language whose fillers are not single characters, and `countMixedTokens`
// treats a run of non-Han characters as ONE token — so a Japanese えーと or a
// Russian ну may well count differently from 呃. Under-sizing K would produce
// false rejects in exactly the languages this card is trying to stop assuming
// about, and a guard that refuses correct work is the one that gets loosened
// until it never fires (this file's own history). Revisit when the corpus has
// non-zh/en filler cases; the number to re-read is `openClassDelta`.
//
// ⚠️ WHAT THIS COSTS, STATED PLAINLY: a wider distance bound means a smooth-mode
// rewrite that preserves every closed-class token can travel further before
// being refused. That is the trade the owner asked for, and the honest place to
// say so is the user-facing copy ("no longer word-for-word what was said"), not
// a guard tuned to pretend the trade does not exist.
const SMOOTH_EDIT_DISTANCE_FLOOR = 16;
const SMOOTH_EDIT_DISTANCE_RATIO = 0.5;
const SMOOTH_LENGTH_RATIO_MIN = 0.4;
const SMOOTH_OPEN_CLASS_K = 12;
// QP-1 (2026-10-13): the smooth open-class limit scales with the input. A FIXED
// K=12 was sized on short corpus cases; a long ramble legitimately loses more
// filler tokens. Tokyo relay 2026-09-29..10-13: accepted smooth polishes ran up
// to 0.17-0.22 open-class tokens per input character (n=74, all under the floor
// because they were short), and the long smooth rejects that had a clean
// distance bound sat at 0.05-0.19 (14-35 tokens on 93-340 chars, distance far
// under its own bound, e.g. 20 vs 136). 0.15 still refused two of those
// (0.162, 0.194); 0.2 matches what correct filler removal is observed to cost
// and stays well inside the 0.5 distance ratio this strength already allows.
// A live re-run (DeepSeek, 2026-10-13) still saw one correct smoothing at 0.25
// (21 tokens / 83 chars). Deliberately NOT chased: a smooth reject now falls
// back to one strict polish (stt-polish.ts), so a tight K costs the smoothing,
// not the correction, while a loose K would admit content rewrites for good.
const SMOOTH_OPEN_CLASS_PER_CHAR = 0.2;

/** The tunable half of the guard, per strength. The strict column is the
 *  verbatim legacy calibration and must not move: this table exists so that a
 *  new strength is a new ROW, never an edit to the existing one. */
interface GuardBounds {
  editFloor: number;
  editRatio: number;
  lengthRatioMin: number;
  lengthRatioMax: number;
  openClassK: number;
  /** QP-1: K grows to ceil(perChar * input length) when that is larger. 0 = fixed K. */
  openClassPerChar: number;
}

const STRICT_BOUNDS: GuardBounds = {
  editFloor: EDIT_DISTANCE_FLOOR,
  editRatio: EDIT_DISTANCE_RATIO,
  lengthRatioMin: 0.5,
  lengthRatioMax: 1.5,
  openClassK: OPEN_CLASS_K,
  openClassPerChar: 0,
};

const SMOOTH_BOUNDS: GuardBounds = {
  editFloor: SMOOTH_EDIT_DISTANCE_FLOOR,
  editRatio: SMOOTH_EDIT_DISTANCE_RATIO,
  lengthRatioMin: SMOOTH_LENGTH_RATIO_MIN,
  lengthRatioMax: 1.5,
  openClassK: SMOOTH_OPEN_CLASS_K,
  openClassPerChar: SMOOTH_OPEN_CLASS_PER_CHAR,
};

export function boundsFor(strength: PolishStrength): GuardBounds {
  return strength === 'smooth' ? SMOOTH_BOUNDS : STRICT_BOUNDS;
}

/** The open-class limit for an input of `rawLen` codepoints (QP-1). */
export function openClassLimit(bounds: GuardBounds, rawLen: number): number {
  return Math.max(bounds.openClassK, Math.ceil(bounds.openClassPerChar * rawLen));
}

/** Numeral characters and digits are compared as numbers by the numbers gate
 *  (stt-polish-guard-numbers.ts), not as characters (QP-1). */
const NUMBER_TERMS: ReadonlySet<string> = new Set([...CLOSED_CLASS_CATEGORIES.numeral, ...CLOSED_CLASS_CATEGORIES.digit]);
// R1 (Solo round): curly quotes too; a model that writes “词库” for "磁库"
// changed the quote style, not two words.
const PUNCT_RE = /[“”‘’，。,.\s！？!?、；;：:""''「」『』()（）~～…·\-—_]/gu;
/** R1: counted inside a declared-term unit only when they are negations or numbers. */
const UNIT_EXEMPT: ReadonlySet<string> = new Set([...CLOSED_CLASS_CATEGORIES.quantifier, ...CLOSED_CLASS_CATEGORIES.modal]
  .filter((t) => !(CLOSED_CLASS_CATEGORIES.negation as readonly string[]).includes(t)));

interface DiffHunk { rawText: string; polText: string }
interface DiffResult { distance: number; hunks: DiffHunk[] }
interface DiffSpans extends DiffResult { polStarts: number[]; spans: SpanHunk[] }

/** diffChars plus each hunk's offsets (UTF-16), as the checks below read them. */
function diffSpans(a: string, b: string): DiffSpans {
  const polStarts: number[] = [];
  const spans: SpanHunk[] = [];
  const r = diffChars(a, b, (h, rawStart, polStart) => {
    polStarts.push(polStart);
    spans.push({ rawStart, rawEnd: rawStart + h.rawText.length, polStart, polEnd: polStart + h.polText.length });
  });
  return { ...r, polStarts, spans };
}

/** Pairs of characters the full Levenshtein tables would have had so far (stt-char-diff.ts fills
 *  no table; the cost test of the term units still counts in these, not in time). */
export const diffWork = { cells: 0 };

/** Levenshtein distance with backtrace (stt-char-diff.ts), operating on Unicode codepoints
 *  (not UTF-16 code units) so CJK / astral characters diff correctly.
 *  Returns both the scalar edit distance (§3.1 bullet 1) and the
 *  contiguous changed regions ("hunks", fed into `openClassTokenDelta`
 *  below for the §3.1 bullet 4 open-class check — a hunk is a region with
 *  no shared character, NOT a content-word boundary, so it is tokenized
 *  rather than counted directly; see the GAP-2 note on that function). */
export function diffChars(a: string, b: string, onHunk?: (h: DiffHunk, rawStart: number, polStart: number) => void): DiffResult {
  const A = [...a];
  const B = [...b];
  let pre = 0;
  let preRawU16 = 0;
  let prePolU16 = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) {
    preRawU16 += A[pre]!.length;
    prePolU16 += B[pre]!.length;
    pre += 1;
  }
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) {
    suf += 1;
  }
  const n = A.length - pre - suf;
  const m = B.length - pre - suf;
  diffWork.cells += (n + 1) * (m + 1);
  if (n === 0 && m === 0) return { distance: 0, hunks: [] };

  type Op = { op: 'eq' | 'sub' | 'del' | 'ins'; a?: string; b?: string };
  const ops: Op[] = [];
  let distance = 0;
  let i = pre;
  let j = pre;
  for (const op of editOps(A, B, pre, n, m)) {
    if (op !== OP_EQ) distance += 1;
    if (op === OP_EQ) ops.push({ op: 'eq', a: A[i++], b: B[j++] });
    else if (op === OP_SUB) ops.push({ op: 'sub', a: A[i++], b: B[j++] });
    else if (op === OP_DEL) ops.push({ op: 'del', a: A[i++] });
    else ops.push({ op: 'ins', b: B[j++] });
  }

  const hunks: DiffHunk[] = [];
  let curRaw = '';
  let curPol = '';
  let inHunk = false;
  let rawPos = preRawU16;
  let polPos = prePolU16;
  let rawStart = 0;
  let polStart = 0;
  for (const o of ops) {
    if (o.op === 'eq') {
      if (inHunk) { hunks.push({ rawText: curRaw, polText: curPol }); onHunk?.(hunks[hunks.length - 1]!, rawStart, polStart); curRaw = ''; curPol = ''; inHunk = false; }
      rawPos += o.a!.length; polPos += o.b!.length;
      continue;
    }
    if (!inHunk) { rawStart = rawPos; polStart = polPos; }
    inHunk = true;
    rawPos += o.a?.length ?? 0; polPos += o.b?.length ?? 0;
    if (o.op === 'sub') { curRaw += o.a; curPol += o.b; }
    else if (o.op === 'del') { curRaw += o.a; }
    else { curPol += o.b; }
  }
  if (inHunk) { hunks.push({ rawText: curRaw, polText: curPol }); onHunk?.(hunks[hunks.length - 1]!, rawStart, polStart); }

  return { distance, hunks };
}

/**
 * 🔴 card A8 — this used to strip EVERY closed-class term with a blanket
 * `split(term).join('')`, i.e. a plain substring match with no word boundary
 * at all — even for the WORD_BOUNDARY_TERMS (en/fr/es/de/ko/ru) that
 * `closedClassMultiset` above already knows must be boundary-checked. A term
 * like "not" then matched INSIDE "nothing" (`"nothing".split("not").join('')`
 * → `"hing"`), and "no" matched INSIDE "nowhere" (→ `"where"`) — any word that
 * happens to start or end with a closed-class term's letters lost that
 * fragment, whether or not it was ever a separate word. This silently WIDENS
 * the open-class token-delta gate for exactly the Latin-script languages it
 * exists to protect, because the stripped remainder is what §3.1's cardinality bound
 * counts as "real" content.
 *
 * Fix: the SAME per-term strategy `closedClassMultiset` uses — word-boundary
 * regex for `WORD_BOUNDARY_TERMS`, plain substring for everything else
 * (zh/ja/digits/`n't`, none of which have a script-level word boundary to
 * check). One rule, read from the same table, so the two cannot drift apart a
 * second time.
 */
export function stripClosedClassAndPunct(s: string): string {
  let out = s;
  for (const term of CLOSED_CLASS_TERMS) {
    if (WORD_BOUNDARY_TERMS.has(term)) {
      out = out.replace(boundaryRe(term), '');
    } else {
      out = out.split(term).join('');
    }
  }
  return out.replace(PUNCT_RE, '');
}

export function countHan(s: string): number {
  let n = 0;
  for (const ch of s) if (/\p{Script=Han}/u.test(ch)) n += 1;
  return n;
}

/** Counts open-class "tokens" in an already closed-class+punctuation-
 *  stripped fragment: every Han character is its OWN token (Chinese has
 *  no whitespace word boundary, so per-character is the same granularity
 *  the §3.2 closed-class gate already uses); a contiguous run of non-Han
 *  characters (a Latin/digit word) counts as a single token. */
function countMixedTokens(s: string): number {
  const chars = [...s];
  let count = 0;
  let i = 0;
  while (i < chars.length) {
    if (/\p{Script=Han}/u.test(chars[i]!)) { count += 1; i += 1; continue; }
    let j = i + 1;
    while (j < chars.length && !/\p{Script=Han}/u.test(chars[j]!)) j += 1;
    count += 1;
    i = j;
  }
  return count;
}

/**
 * §3.1 bullet 2 fix (GAP-2, adversarial review of legacy commit 7f123b5): the
 * open-class bound must count CHANGED open-class TOKENS, not the number of
 * contiguous diff hunks. Counting hunks is a facade — adjacent open-class
 * substitutions with no shared character between them collapse into a single
 * hunk (no `eq` op breaks the run), so a full-phrase multi-word meaning change
 * (`他很高兴`->`她真开心`, i.e. "he was quite happy" -> "she was truly delighted", a
 * meaning-changing edit) was wrongly counted as "1 change" and admitted by `K=2`.
 *
 * A hunk whose stripped raw side is PURELY Han and whose stripped polished side
 * is PURELY non-Han (or vice versa) is this product's dominant open-class case —
 * an ASR homophone corrected to its Latin brand-name spelling (`打开飞麦克`->
 * `打开FlowMic`, i.e. the mis-heard "打开飞麦克" corrected to "打开FlowMic" /
 * "open FlowMic") — and counts as exactly ONE token. Same-script hunks
 * (Han<->Han or Latin<->Latin, the `他很高兴` ["he was quite happy"] shape) get NO such exemption.
 */
export function openClassTokenDelta(rawStripped: string, polStripped: string): number {
  const rawLen = [...rawStripped].length;
  const polLen = [...polStripped].length;
  const rawHan = countHan(rawStripped);
  const polHan = countHan(polStripped);
  const rawIsPureHan = rawLen > 0 && rawHan === rawLen;
  const polIsPureHan = polLen > 0 && polHan === polLen;
  const rawIsPureOther = rawLen > 0 && rawHan === 0;
  const polIsPureOther = polLen > 0 && polHan === 0;
  if ((rawIsPureHan && polIsPureOther) || (rawIsPureOther && polIsPureHan)) return 1;
  return Math.max(countMixedTokens(rawStripped), countMixedTokens(polStripped));
}

/**
 * What the §3.1 bounds actually measured on this pair.
 *
 * 🔴 THIS EXISTS BECAUSE "rejected" IS NOT AN ACTIONABLE FACT. The repo's own
 * no-silent-failure rule is not satisfied by recording THAT something failed,
 * only by recording enough to act on it — the same argument that put `budgetMs`
 * and `elapsedMs` on the polish timeout line after a budget that could never fit
 * the job survived a whole release. `edit-distance-exceeded` alone cannot tell
 * you whether the model rewrote the sentence or whether the bound is one
 * character too tight, and those have opposite fixes.
 *
 * It is also how the C8 calibration was set: the smooth bounds are the observed
 * worst case over the corpus's own `filler` family, read out of this field,
 * rather than round numbers chosen for comfort.
 *
 * ⚠️ Diagnostics only. Nothing branches on these — the verdict is `ok`.
 * Populated on accepts as well as rejects, because a distribution of ACCEPTED
 * distances is what tells you how much headroom a bound really has.
 *
 * ⚠️ ABSENT in exactly two cases, both of which are "the §3.1 bounds were never
 * consulted": an identical pair (returns early, nothing was measured) and a
 * §3.2 closed-class rejection (that gate is K-independent and runs before the
 * diff, so computing a distance there would be work done only to fill in a
 * field). Absent means NOT MEASURED — it does not mean zero, and a reader must
 * not render it as one.
 */
export interface GuardMetrics {
  distance: number;
  editBound: number;
  /** polished/raw by codepoint count. Only enforced at/above RATIO_MIN_LEN. */
  lengthRatio: number;
  openClassDelta: number;
  openClassK: number;
}

export interface GuardResult {
  ok: boolean;
  reason?: string;
  metrics?: GuardMetrics;
  /** NR-245: accepted against a reading of the input with an explicit
   *  self-correction applied (smooth only, stt-polish-guard-repair.ts). */
  selfCorrection?: true;
}

/**
 * How many characters of divergence are explained by the user's own vocabulary.
 *
 * A term counts only when it is ABSENT from the input and PRESENT in the output
 * — i.e. the model introduced it. A term that was already in both was never part
 * of the delta, and giving it an allowance would hand out budget for work nobody
 * did.
 */
export function declaredTermAllowance(raw: string, polished: string, terms: readonly string[]): number {
  if (!Array.isArray(terms)) return 0;
  let allowance = 0;
  const seen = new Set<string>();
  for (const raw_term of terms) {
    if (typeof raw_term !== 'string') continue;
    const term = raw_term.trim();
    if (term.length === 0 || seen.has(term)) continue;
    seen.add(term);
    if (!polished.includes(term)) continue;
    if (raw.includes(term)) continue;
    allowance += [...term].length;
  }
  return allowance;
}

/** NR-245: inputs longer than this are not searched for self-corrections. */
export const REPAIR_MAX_CHARS = 400;

/**
 * NR-245: Smooth may resolve an explicit self-correction ("at 2, no wait, 3"
 * -> "at 3"). The input is read as written first; when that is refused under
 * smooth, each reading of the input with one explicit repair applied (the
 * reparandum and marker removed, the repair kept) is checked by the SAME
 * guard — so the repair's own numbers, negations, terms and content words
 * must all survive. Strict never takes this path: it keeps both values.
 */
interface BranchOutcome { result: GuardResult; units: TermUnit[]; view: string }

const EN_NUM_PART_RE = /(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion)/iu;

function safeMainMeaning(rawText: string, polishedText: string, opts: GuardOpts): GuardResult {
  try {
    return mainMeaning(rawText, polishedText, opts);
  } catch {
    return { ok: false, reason: 'guard-error' };
  }
}

function lemmaDriftNonExempt(raw: string, pol: string, lang: string | undefined): string | null {
  for (const cls of lemmaClasses(lang)) {
    if (cls.cat === 'quantifier' || cls.cat === 'modal') continue;
    if (lemmaCount(cls, raw) !== lemmaCount(cls, pol)) return cls.key;
  }
  return null;
}

export function checkMeaningPreserved(rawText: string, polishedText: string, opts: GuardOpts = {}): GuardResult {
  const verdict = judgeAsWritten(rawText, polishedText, opts);
  if (!verdict.ok) return verdict;
  // Asked for every client after everything else accepted; both only ever refuse.
  // NR-435: 发票金额 may not become 发票金. A self-correction may drop what it corrects.
  const change = verdict.selfCorrection !== true && dropsAmountCharacter(rawText, polishedText)
    ? 'amount' : turnedMeaning(rawText, polishedText, opts.language);
  return change === null ? verdict
    : { ok: false, reason: `closed-class-drift:${change}`, ...(verdict.metrics ? { metrics: verdict.metrics } : {}) };
}

function judgeAsWritten(rawText: string, polishedText: string, opts: GuardOpts): GuardResult {
  if (rawText === polishedText) return { ok: true };
  const safeOpts: GuardOpts = opts.declaredTerms !== undefined || opts.declaredForms !== undefined
    ? {
        ...opts,
        ...(opts.declaredTerms !== undefined ? { declaredTerms: cleanDeclaredTerms(opts.declaredTerms) } : {}),
        ...(opts.declaredForms !== undefined ? { declaredForms: cleanDeclaredForms(opts.declaredForms) } : {}),
      }
    : opts;
  // Past TERM_UNITS_MAX_TEXT main's verdict stands anyway, so skip branchMeaning and its quadratic diff.
  if (rawText.length > TERM_UNITS_MAX_TEXT || polishedText.length > TERM_UNITS_MAX_TEXT) {
    return safeMainMeaning(rawText, polishedText, safeOpts);
  }
  const declared = safeOpts.declaredTerms ?? [];
  const known = [...declared, ...categoryDefaultTerms(safeOpts.appCategory)];
  // R6(a): with no introduced known term, no unit exists — return mainMeaning without running a second diff,
  // checking only the branch's cheap number readers.
  if (known.length === 0 || !hasIntroducedTerm(rawText, polishedText, known)) {
    const m = safeMainMeaning(rawText, polishedText, safeOpts);
    if (!m.ok) return m;
    if (m.selfCorrection === true) {
      const b = branchMeaning(rawText, polishedText, safeOpts);
      return b.result.ok ? m : b.result;
    }
    const lang = baseLanguage(safeOpts.language);
    const rawNum = maskCommands(rawText, lang);
    const polNum = maskCommands(polishedText, lang);
    if (numberDrift(rawNum, polNum, lang, [])) return { ok: false, reason: 'closed-class-drift:number' };
    if (numberSubjectSwap(rawNum, polNum, lang)) return { ok: false, reason: 'closed-class-drift:number-subject' };
    if (lang !== undefined && (
      numberWordChars(rawNum, lang, false) !== numberWordChars(rawNum, lang, true)
      || numberWordChars(polNum, lang, false) !== numberWordChars(polNum, lang, true)
      || numberWordCount(rawNum, lang, false) !== numberWordCount(rawNum, lang, true)
      || numberWordCount(polNum, lang, false) !== numberWordCount(polNum, lang, true)
    )) {
      const b = branchMeaning(rawText, polishedText, safeOpts);
      return b.result.ok ? m : b.result;
    }
    return m;
  }

  // R1: new check accepts only when main accepts the output, OR there is at least one L1/L2 unit
  // with exact copy count and main accepts the view with unit terms stripped.
  const out = branchMeaning(rawText, polishedText, safeOpts);
  if (!out.result.ok) return out.result;
  if (out.units.length > 0 && validUnitCopies(rawText, polishedText, out.units)) {
    const vm = safeMainMeaning(rawText, out.view, stripUnitTerms(safeOpts, out.units));
    if (vm.ok) return out.result;
    const pm = safeMainMeaning(rawText, polishedText, safeOpts);
    return pm.ok ? out.result : vm;
  }
  const pm = safeMainMeaning(rawText, polishedText, safeOpts);
  return pm.ok ? out.result : pm;
}

function branchMeaning(rawText: string, polishedText: string, opts: GuardOpts): BranchOutcome {
  const out = checkReading(rawText, polishedText, opts);
  if (out.result.ok || (opts.strength ?? DEFAULT_POLISH_STRENGTH) !== 'smooth') return out;
  if ([...rawText].length > REPAIR_MAX_CHARS || [...polishedText].length > REPAIR_MAX_CHARS) return out;
  if (!(out.result.reason ?? '').startsWith('closed-class-drift:')) return out;
  for (const reading of repairReadings(rawText, baseLanguage(opts.language))) {
    if (!repairSurvives(reading, polishedText)) continue;
    if (lemmaDriftNonExempt(reading.text, polishedText, baseLanguage(opts.language)) !== null) continue;
    const r = checkReading(reading.text, polishedText, opts, true);
    if (r.result.ok) return { ...r, result: { ...r.result, selfCorrection: true } };
  }
  return out;
}

function checkReading(
  rawText: string,
  polishedText: string,
  opts: GuardOpts = {},
  languageChecked = false,
): BranchOutcome {
  const fail = (reason: string, metrics?: GuardMetrics): BranchOutcome => ({
    result: { ok: false, reason, ...(metrics ? { metrics } : {}) }, units: [], view: polishedText,
  });
  if (rawText === polishedText) return { result: { ok: true }, units: [], view: polishedText };

  const bounds = boundsFor(opts.strength ?? DEFAULT_POLISH_STRENGTH);
  const into = languageChecked ? null : languageDrift(rawText, polishedText, opts.language);
  if (into !== null) return fail(`language-drift:${into}`);

  const lang = baseLanguage(opts.language);
  const declared = opts.declaredTerms ?? [];
  const known = [...declared, ...categoryDefaultTerms(opts.appCategory)];
  const declaredKeys = new Set(declared.map((t) => t.trim().toLowerCase()));
  const codingOnly = categoryDefaultTerms(opts.appCategory).filter((t) => !declaredKeys.has(t.trim().toLowerCase()));

  // R6(c): run cheap unit-invariant closed-class, word, scope, plural, and number checks BEFORE diff/sound work.
  const rawClosed = closedClassMultiset(rawText);
  const polClosed = closedClassMultiset(polishedText);
  for (const term of CLOSED_CLASS_TERMS) {
    if (NUMBER_TERMS.has(term) || replacedByLemma(term, lang) || UNIT_EXEMPT.has(term)) continue;
    if ((rawClosed.get(term) ?? 0) !== (polClosed.get(term) ?? 0)) return fail(`closed-class-drift:${term}`);
  }
  const nonExemptLemma = lemmaDriftNonExempt(rawText, polishedText, lang);
  if (nonExemptLemma !== null) return fail(`closed-class-drift:${nonExemptLemma}`);
  const lexical = lexicalDrift(rawText, polishedText);
  if (lexical !== null) return fail(`closed-class-drift:${lexical}`);
  const word = closedWordDrift(rawText, polishedText);
  if (word !== null) return fail(`closed-class-drift:${word}`);
  const scope = negationScopeDrift(rawText, polishedText);
  if (scope !== null) return fail(`closed-class-drift:scope:${scope}`);
  if (pluralDrift(rawText, polishedText) !== null) return fail('closed-class-drift:plural');

  const rawNum = maskCommands(rawText, lang);
  const polNum = maskCommands(polishedText, lang);
  const tooLong = rawText.length > TERM_UNITS_MAX_TEXT || polishedText.length > TERM_UNITS_MAX_TEXT;
  const mayAffectNumbers = known.length > 0 && declared.some((t) =>
    termMatches(polishedText, t.trim()).length > 0 && (termHoldsNumber(t, lang) || EN_NUM_PART_RE.test(t)));
  if (!mayAffectNumbers) {
    if (numberDrift(rawNum, polNum, lang, declared)) return fail('closed-class-drift:number');
    if (numberSubjectSwap(rawNum, polNum, lang)) return fail('closed-class-drift:number-subject');
  }

  let diff: DiffSpans | undefined;
  const getDiff = (): DiffSpans => (diff ??= diffSpans(rawText, polishedText));
  const termUnits = known.length > 0 && hasIntroducedTerm(rawText, polishedText, known)
    ? (tooLong ? TERM_UNITS_TOO_LONG : declaredTermUnits(rawText, polishedText, known, declared, opts.declaredForms, getDiff().spans, lang))
    : NO_TERM_UNITS;
  if (termUnits.refused) return fail('closed-class-drift:term-not-sound-alike');
  if (termUnits.overEverydayWord === true) return fail('closed-class-drift:term-over-everyday-word');
  const inUnits = termUnits.units.length > 0;
  const rawOutside = inUnits ? blankSpans(rawText, termUnits.units.map((u) => u.raw)) : rawText;
  const polOutside = inUnits ? blankSpans(polishedText, termUnits.units.map((u) => u.pol)) : polishedText;
  const rawClosedOut = inUnits ? closedClassMultiset(rawOutside) : rawClosed;
  const polClosedOut = inUnits ? closedClassMultiset(polOutside) : polClosed;
  for (const term of CLOSED_CLASS_TERMS) {
    if (NUMBER_TERMS.has(term) || replacedByLemma(term, lang) || !UNIT_EXEMPT.has(term)) continue;
    if ((rawClosedOut.get(term) ?? 0) !== (polClosedOut.get(term) ?? 0)) return fail(`closed-class-drift:${term}`);
  }
  const lemma = lemmaDriftOutsideUnits(rawText, polishedText, rawOutside, polOutside, lang);
  if (lemma !== null) return fail(`closed-class-drift:${lemma}`);

  if (mayAffectNumbers) {
    const spelledUnits = termUnits.units.filter((u) => u.spelled === true);
    const takeOut = (t: string, at: readonly (readonly [number, number])[]): string =>
      at.reduce((x, [a, b]) => x.slice(0, a) + '·'.repeat(b - a) + x.slice(b), t);
    const unitRawSpans = termUnits.units.map((u) => u.raw);
    if (numberDrift(takeOut(rawNum, spelledUnits.map((u) => u.raw)), takeOut(polNum, spelledUnits.map((u) => u.pol)), lang, tooLong ? [] : declared, unitRawSpans)) {
      return fail('closed-class-drift:number');
    }
    if (numberSubjectSwap(rawNum, polNum, lang)) return fail('closed-class-drift:number-subject');
  }

  const { distance, spans: hunkSpans } = getDiff();
  const dictation = dictationEdits(rawText, polishedText, lang, hunkSpans, opts.lineBreaks);
  const excused = dictation.refused === null ? dictation.excused : dictation.commands;
  const tv = termView(rawText, polishedText, termUnits, codingOnly, known, hunkSpans, diffChars);
  const viewDiff = tv.diff ?? getDiff();
  const viewNum = tv.view === polishedText ? polNum : tv.view === rawText ? rawNum : maskCommands(tv.view, lang);
  if (tv.view !== rawText && contentDrift(rawText, tv.view, tv.contentTerms, lang, excused) !== null) return fail('closed-class-drift:content');
  const script = scriptContentDrift(rawNum, polNum, lang, excused)
    ?? (viewNum === polNum || viewNum === rawNum ? null : scriptContentDrift(rawNum, viewNum, lang, excused));
  if (script !== null) return fail(`closed-class-drift:${script}`);
  if (nameSwap(rawText, polishedText, tv.nameTerms, lang, excused)) return fail('closed-class-drift:name');
  if (negationClauseDrift(rawText, polishedText, lang)) return fail('closed-class-drift:negation-clause');
  if (registerDrift(rawText, polishedText, lang)) return fail('closed-class-drift:register');
  if (droppedClause(rawNum, polNum, lang) || (viewNum !== polNum && viewNum !== rawNum && droppedClause(rawNum, viewNum, lang))) {
    return fail('closed-class-drift:clause');
  }
  if (dictation.refused !== null) return fail(`closed-class-drift:${dictation.refused}`);

  const rawLen = [...rawText].length;
  const polLen = [...polishedText].length;
  const legacyAllowance = tv.legacy ? declaredTermAllowance(rawText, polishedText, declared) : 0;
  const allowance = legacyAllowance + Math.max(0, distance - viewDiff.distance);
  const spelled = (m: boolean): number => Math.max(0, numberWordChars(rawNum, lang, m) - numberWordChars(viewNum, lang, m));
  const numberAllowance = lang === undefined ? 0 : Math.min(spelled(false), spelled(true));
  const editBound = Math.max(bounds.editFloor, bounds.editRatio * rawLen) + allowance + numberAllowance + dictation.chars;

  const spanAround = firstAround(introducedTermSpans(rawText, tv.view, tv.tokenTerms));
  const termsUsed = new Set<number>();
  const stripped = kept(stripClosedClassAndPunct); // the same comma may have come in a thousand times
  let openClassDelta = termUnits.units.length;
  viewDiff.hunks.forEach((h, k) => {
    const start = viewDiff.polStarts[k] ?? -1;
    const span = spanAround(start, start + h.polText.length);
    if (span >= 0) { termsUsed.add(span); return; }
    openClassDelta += openClassTokenDelta(stripped(h.rawText), stripped(h.polText));
  });
  openClassDelta += termsUsed.size;
  const words = (m: boolean): number => Math.max(0, numberWordCount(rawNum, lang, m) - numberWordCount(viewNum, lang, m));
  if (numberAllowance > 0) openClassDelta = Math.max(0, openClassDelta - Math.min(words(false), words(true)));
  if (dictation.words > 0) openClassDelta = Math.max(0, openClassDelta - dictation.words);
  const metrics: GuardMetrics = {
    distance,
    editBound,
    lengthRatio: polLen / Math.max(1, rawLen),
    openClassDelta,
    openClassK: openClassLimit(bounds, rawLen),
  };

  if (distance > editBound) return fail('edit-distance-exceeded', metrics);

  if (rawLen >= RATIO_MIN_LEN) {
    const ratio = (cut: number): number => Math.max(1, polLen - cut + numberAllowance + dictation.chars) / Math.max(1, rawLen);
    const out = (r: number): boolean => r > bounds.lengthRatioMax || r < bounds.lengthRatioMin;
    const mainCut = !inUnits && !tv.legacy && declared.length > 0 && (readNumbers(rawNum, lang).nonArabic.length === 0 || readNumbers(rawNum, lang, true).nonArabic.length === 0)
      ? declaredTermAllowance(rawText, polishedText, declared) : 0;
    if (out(ratio(tv.legacy ? legacyAllowance : polLen - [...tv.view].length)) || (mainCut > 0 && ratio(mainCut) < bounds.lengthRatioMin)) {
      return fail('length-ratio-exceeded', metrics);
    }
  }

  const hanRaw = countHan(rawText);
  const hanPol = countHan(tv.view);
  if (Math.abs(hanRaw - hanPol) > editBound) return fail('han-count-exceeded', metrics);

  if (openClassDelta > metrics.openClassK) return fail('open-class-delta-exceeded', metrics);

  return { result: { ok: true, metrics }, units: termUnits.units, view: tv.view };
}
