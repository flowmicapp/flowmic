// The closed-class counter of the polish check (stt-polish-guard.ts §3.2),
// split out verbatim so the declared-term licence (stt-polish-guard-licence.ts)
// counts meaning-bearing words with the same matcher without an import cycle.

import { CLOSED_CLASS_TERMS, WORD_BOUNDARY_TERMS } from './stt-polish-guard-terms';
import { closedClassSurface } from './stt-polish-guard-words';

// ─── §3.2 closed-class matching (K-independent hard gate) ───────────
//
// Term tables live in stt-polish-guard-terms.ts (WP8 P1-2). Two strategies,
// same as the legacy guard: substring (zh/ja/digits/`n't`) and Unicode
// letter-boundary (en/fr/es/de/ko/ru). `\b` was ASCII-only, so it could not
// see Cyrillic or Hangul; the lookaround is the same strategy, not a third.
// English hits are unchanged — pinned by stt-polish-guard-langs.test.ts.

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Count occurrences of every closed-class term in `text`. zh/ja terms +
 *  digits are counted as plain substrings (no word boundaries);
 *  space-separated terms use a case-insensitive Unicode letter-boundary;
 *  `n't` is a boundary-less suffix substring.
 *  QP-1: counted on [[closedClassSurface]] — lexicalized compounds (会议,
 *  觉得, 特别, 非常 …) masked and apostrophe-less negative contractions
 *  (dont, cant …) normalized — see stt-polish-guard-words.ts. */
// ML-1: compiled once per term, not once per call (the repair readings run
// the whole check once per reading). Same pattern, same flags.
const BOUNDARY_RE = new Map<string, RegExp>();
export function boundaryRe(term: string): RegExp {
  let re = BOUNDARY_RE.get(term);
  if (re === undefined) {
    re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(term)}(?![\\p{L}\\p{N}_])`, 'giu');
    BOUNDARY_RE.set(term, re);
  }
  return re;
}

export function closedClassMultiset(input: string): Map<string, number> {
  const out = new Map<string, number>();
  const text = closedClassSurface(input);
  const lower = text.toLowerCase();
  for (const term of CLOSED_CLASS_TERMS) {
    let count: number;
    if (term === "n't") {
      count = lower.split("n't").length - 1;
    } else if (WORD_BOUNDARY_TERMS.has(term)) {
      count = (text.match(boundaryRe(term)) ?? []).length;
    } else {
      count = text.split(term).length - 1;
    }
    out.set(term, count);
  }
  return out;
}
