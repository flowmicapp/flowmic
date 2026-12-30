// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §5 (the polish check: what a long text may cost)
//
// Several readers of the polish check ask, at every word, number or command of a
// text, what stands right before it, with a pattern that ends in `$`. Given the
// whole text so far, the pattern engine tries every earlier place first, so the
// text was read once per word: 27,000 characters of Chinese took ten seconds.
// What these patterns can match is a word or two and the spaces before `at`.
// The other helpers here answer the same kind of question by walking back from
// the place asked about, or keep an answer many places share.

/** Longer than anything those patterns can match before `at`, spaces and punctuation aside. */
const WINDOW = 40;
const WORDY = /[\p{L}\p{N}]/u;
const SPACE = /\s/u;
const DIGIT = /\d/u;
const SENTENCE_MARK = /[.!?:;。！？\n«»“"]/u;
const OPENING = /[\s\p{Pi}\p{Ps}]/u;

/** Where the character (code point) that ends at `end` starts. */
function charStart(s: string, end: number): number {
  const low = s.charCodeAt(end - 1);
  if (low >= 0xdc00 && low <= 0xdfff && end > 1) {
    const high = s.charCodeAt(end - 2);
    if (high >= 0xd800 && high <= 0xdbff) return end - 2;
  }
  return end - 1;
}

/** The start of the run of characters matching `one` that ends at `end`. */
export function runStart(s: string, end: number, one: RegExp): number {
  let at = end;
  while (at > 0) {
    const from = charStart(s, at);
    if (!one.test(s.slice(from, at))) break;
    at = from;
  }
  return at;
}

/**
 * The end of `s.slice(0, at)`, for patterns anchored at its end: the spaces and
 * punctuation right before `at`, all of them, and WINDOW characters more. A
 * letter stands for what was cut away, so `^` cannot match there.
 */
export function justBefore(s: string, at: number): string {
  let end = at;
  while (end > 0) {
    const from = charStart(s, end);
    if (WORDY.test(s.slice(from, end))) break;
    end = from;
  }
  return end <= WINDOW ? s.slice(0, at) : `x${s.slice(end - WINDOW, at)}`;
}

/** Where the spaces that end at `at` begin. */
export const beforeSpaces = (s: string, at: number): number => {
  let end = at;
  while (end > 0 && SPACE.test(s[end - 1]!)) end -= 1;
  return end;
};

/** `/\d\s*$/u` on `s.slice(0, at)`. */
export function digitBefore(s: string, at: number): boolean {
  const end = beforeSpaces(s, at);
  return end > 0 && DIGIT.test(s[end - 1]!);
}

/** `/(?:^|[.!?:;。！？\n«»“"])[\s\p{Pi}\p{Ps}]*$/u` on `s.slice(0, at)`: does a sentence start at `at`? */
export function sentenceStartsAt(s: string, at: number): boolean {
  let end = at;
  while (end > 0) {
    const from = charStart(s, end);
    const c = s.slice(from, end);
    if (SENTENCE_MARK.test(c)) return true;
    if (!OPENING.test(c)) return false;
    end = from;
  }
  return true;
}

/** `s` with each [at, end) of `ranges` made spaces; the length stays. */
export function blankRanges(s: string, ranges: readonly (readonly [number, number])[]): string {
  if (ranges.length === 0) return s;
  const parts: string[] = [];
  let done = 0;
  for (const [at, end] of [...ranges].sort((x, y) => x[0] - y[0])) {
    if (end <= done) continue;
    const from = Math.max(at, done);
    parts.push(s.slice(done, from), ' '.repeat(end - from));
    done = end;
  }
  parts.push(s.slice(done));
  return parts.join('');
}

/** `read(from, to)`, asked once for each stretch: thousands of words can point at the same one, and it can be the whole text. */
export function perStretch<T>(read: (from: number, to: number) => T): (from: number, to: number) => T {
  const known = new Map<string, T>();
  return (from, to) => {
    const key = `${from}:${to}`;
    if (!known.has(key)) known.set(key, read(from, to));
    return known.get(key)!;
  };
}

/** The index of the first of `xs` (ascending by `key`) whose key is at least `x`. */
export function firstFrom<T>(xs: readonly T[], x: number, key: (v: T) => number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(xs[mid]!) < x) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** `read(x)`, asked once for each `x`: a repeated word is judged once. */
export function kept<K, V>(read: (x: K) => V): (x: K) => V {
  const known = new Map<K, V>();
  return (x) => {
    let v = known.get(x);
    if (v === undefined) { v = read(x); known.set(x, v); }
    return v;
  };
}

/**
 * The index of the first of `spans` that holds all of [from, to), or -1. The
 * spans of one term come in ascending order, and term after term: each such
 * stretch of the list is searched by halves.
 */
export function firstAround(spans: readonly (readonly [number, number])[]): (from: number, to: number) => number {
  const runs: { first: number; ends: number[] }[] = [];
  spans.forEach(([at, end], i) => {
    const before = spans[i - 1];
    if (before === undefined || at < before[0] || end < before[1]) runs.push({ first: i, ends: [] });
    runs[runs.length - 1]!.ends.push(end);
  });
  return (from, to) => {
    for (const { first, ends } of runs) {
      const k = firstFrom(ends, to, (end) => end);
      if (k < ends.length && spans[first + k]![0] <= from) return first + k;
    }
    return -1;
  };
}
