// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §5 (the polish check: what a long text may cost)
//
// The two character diffs the polish check reads (stt-polish-guard.ts `diffChars`,
// stt-polish-guard-cjk.ts `hunksOf`), answered without the full table.
//
// The table those two filled had one cell for every pair of characters, so its
// time and its memory grew with the SQUARE of the text. Here a table row is a
// row of bits, 32 cells to a word (Myers 1999 / Hyyro 2003 for the edit
// distance, Crochemore 2001 for the common subsequence); only a band around the
// diagonal is filled, wide enough for the differences there are (Ukkonen 1985);
// and only every BLOCK_ROWS-th row is kept, the walk back recomputes the block it
// is in. Time grows with the length times the number of differences, memory with
// the length.
//
// Why a band gives the same script: a cell outside it only ever counts as worse
// than it is, and every cell of every shortest script lies within D columns of
// the diagonal (D = the differences). So once D fits in the band, the cells the
// walk stands on are exact, and a neighbour that is no part of a shortest script
// cannot look like one. The walk asks the same questions in the same order as
// the table did, so the answer is the same script and not merely one of the same
// length: `stt-char-diff.test.ts` compares both with the table versions.

/** One step of an edit script, first to last. */
export const OP_EQ = 0;
export const OP_SUB = 1;
export const OP_DEL = 2;
export const OP_INS = 3;

/** Words of bits computed or set so far: the cost test counts work, not time. */
export const diffWords = { count: 0 };

/** A character that stands in more places than this keeps a row of its own: setting
 *  500 bits again for every row of the text cost more than comparing. At 60,000
 *  characters these rows are 7 MB at the most. */
const OFTEN = 64;

/** Rows between two kept rows. */
const BLOCK_ROWS = 512;

/** For each character of `b` (from `from`, `m` of them): the places where it stands, as bits. */
class Places {
  private readonly lists = new Map<string, number[]>();
  private readonly dense = new Map<string, Uint32Array>();
  private readonly scratch: Uint32Array;
  private filled: readonly number[] = [];

  constructor(b: readonly string[], from: number, m: number, private readonly words: number, reverse: boolean) {
    for (let j = 0; j < m; j++) {
      const c = b[reverse ? from + m - 1 - j : from + j]!;
      const l = this.lists.get(c);
      if (l === undefined) this.lists.set(c, [j]); else l.push(j);
    }
    this.scratch = new Uint32Array(words);
  }

  /** Valid until the next call. */
  of(c: string): Uint32Array {
    const kept = this.dense.get(c);
    if (kept !== undefined) return kept;
    const at = this.lists.get(c) ?? [];
    if (at.length > Math.min(this.words, OFTEN)) {
      const row = new Uint32Array(this.words);
      for (const j of at) row[j >>> 5]! |= 1 << (j & 31);
      this.dense.set(c, row);
      return row;
    }
    diffWords.count += this.filled.length + at.length;
    for (const j of this.filled) this.scratch[j >>> 5] = 0;
    for (const j of at) this.scratch[j >>> 5]! |= 1 << (j & 31);
    this.filled = at;
    return this.scratch;
  }
}

/** Bits set in one word. */
function ones(x: number): number {
  let v = x - ((x >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}
/** Bits set in a row, columns [32 * lo, m). */
function onesFrom(row: Uint32Array, lo: number, m: number): number {
  let n = 0;
  for (let w = lo; w < row.length; w++) n += ones(w === row.length - 1 && (m & 31) !== 0 ? row[w]! & ((1 << (m & 31)) - 1) : row[w]!);
  return n;
}

/** The band to try first (columns to each side); it doubles until the differences fit. */
const FIRST_BAND = 128;
/** Past this share of the row (one quarter to each side) the band is the whole row. */
const WHOLE_ROW = 4;

/**
 * The least any cell of a row can be, from its left end `at` and what each word
 * of it adds. No later cell is less than the least of a row before it: past the
 * band this says early that the band is too narrow. It only ever saves work: a
 * band given up too soon would be a wider one, with the same script.
 */
function leastOf(at: number, lo: number, hi: number, adds: (w: number) => number): number {
  let least = at;
  for (let w = lo; w < hi; w++) {
    const next = at + adds(w);
    least = Math.min(least, (at + next - 32) / 2); // 32 steps of one lead from the one to the other
    at = next;
  }
  return least;
}

const bit = (row: Uint32Array, base: number, j: number): boolean => ((row[base + (j >>> 5)]! >>> (j & 31)) & 1) === 1;

/**
 * The edit script `a[from, from+n)` -> `b[from, from+m)` with the fewest single
 * character changes. Where several are as short, walking back from the end: equal
 * characters stand, then a replacement, then a deletion, then an insertion.
 */
export function editOps(a: readonly string[], b: readonly string[], from: number, n: number, m: number): Uint8Array {
  if (n === 0 || m === 0) return new Uint8Array(n + m).fill(n === 0 ? OP_INS : OP_DEL);
  const words = (m + 31) >>> 5;
  const places = new Places(b, from, m, words, false);
  // Going along b: the next cell is one more (pv) / one less (mv).
  const pv = new Uint32Array(words);
  const mv = new Uint32Array(words);
  const blocks = Math.ceil(n / BLOCK_ROWS);
  const keptPv = new Uint32Array(blocks * words);
  const keptMv = new Uint32Array(blocks * words);
  // Bits of the block being walked. `same`: the cell equals its diagonal neighbour. `up`: it is one more than the cell above.
  const same = new Uint32Array(Math.min(n, BLOCK_ROWS) * words);
  const up = new Uint32Array(same.length);

  let band = 0;
  /** Rows [r0, r1) from the state in pv / mv, within the band and the first `width` words. Returns what the band's left edge grew by. */
  const run = (r0: number, r1: number, width: number, record: boolean): number => {
    let edge = 0;
    let lo = Math.max(0, (r0 - 1 - band) >> 5);
    for (let i = r0; i < r1; i++) {
      const eqRow = places.of(a[from + i]!);
      const base = (i - r0) * words;
      for (const first = Math.max(0, (i - band) >> 5); lo < first; lo++) edge += ones(pv[lo]!) - ones(mv[lo]!);
      const end = Math.min(width, ((i + band) >>> 5) + 1);
      diffWords.count += Math.max(0, end - lo);
      edge += 1;
      let plus = 1; // the left edge grows by one with every row (exact in the first column, never too good elsewhere)
      let minus = 0;
      for (let w = lo; w < end; w++) {
        const p = pv[w]!;
        const q = mv[w]!;
        const eq = eqRow[w]! | minus;
        const x = (((eq & p) + p) ^ p) | eq;
        let ph = q | ~(x | p);
        let mh = p & x;
        if (record) { same[base + w] = x | q; up[base + w] = ph; }
        const v = eqRow[w]! | q;
        const nextPlus = ph >>> 31;
        const nextMinus = mh >>> 31;
        ph = (ph << 1) | plus;
        mh = (mh << 1) | minus;
        pv[w] = mh | ~(v | ph);
        mv[w] = ph & v;
        plus = nextPlus;
        minus = nextMinus;
      }
    }
    return edge;
  };

  widen: for (band = Math.max(FIRST_BAND, Math.abs(n - m)); ; band *= 2) {
    if (band * WHOLE_ROW > m) band = n + m;
    pv.fill(0xffffffff);
    mv.fill(0);
    let edge = 0;
    for (let k = 0; k < blocks; k++) {
      keptPv.set(pv, k * words);
      keptMv.set(mv, k * words);
      const done = Math.min(n, (k + 1) * BLOCK_ROWS);
      edge += run(k * BLOCK_ROWS, done, words, false);
      if (leastOf(edge, Math.max(0, (done - 1 - band) >> 5), Math.min(words, ((done - 1 + band) >>> 5) + 1), (w) => ones(pv[w]!) - ones(mv[w]!)) > band) continue widen;
    }
    const lo = Math.max(0, (n - 1 - band) >> 5);
    if (edge + onesFrom(pv, lo, m) - onesFrom(mv, lo, m) <= band) break;
  }

  const ops = new Uint8Array(n + m);
  let at = ops.length;
  let i = n;
  let j = m;
  for (let k = blocks - 1; k >= 0 && i > 0 && j > 0; k--) {
    const r0 = k * BLOCK_ROWS;
    const width = ((j - 1) >>> 5) + 1; // the walk never goes right again
    pv.set(keptPv.subarray(k * words, k * words + width));
    mv.set(keptMv.subarray(k * words, k * words + width));
    run(r0, i, width, true);
    while (i > r0 && j > 0) {
      const base = (i - 1 - r0) * words;
      if (a[from + i - 1] === b[from + j - 1]) { ops[--at] = OP_EQ; i -= 1; j -= 1; }
      else if (!bit(same, base, j - 1)) { ops[--at] = OP_SUB; i -= 1; j -= 1; }
      else if (bit(up, base, j - 1)) { ops[--at] = OP_DEL; i -= 1; }
      else { ops[--at] = OP_INS; j -= 1; }
    }
  }
  while (i > 0) { ops[--at] = OP_DEL; i -= 1; }
  while (j > 0) { ops[--at] = OP_INS; j -= 1; }
  return ops.subarray(at);
}

/**
 * The script `a[from, from+n)` -> `b[from, from+m)` that keeps the most characters
 * (no replacements). Where several keep as many, walking from the start: equal
 * characters stand, then an insertion, then a deletion.
 */
export function keepOps(a: readonly string[], b: readonly string[], from: number, n: number, m: number): Uint8Array {
  if (n === 0 || m === 0) return new Uint8Array(n + m).fill(n === 0 ? OP_INS : OP_DEL);
  const words = (m + 31) >>> 5;
  const places = new Places(b, from, m, words, true); // from the end, so that the walk goes from the start
  // A zero bit: the common subsequence is one longer with this character of b than without it.
  const v = new Uint32Array(words);
  const blocks = Math.ceil(n / BLOCK_ROWS);
  const kept = new Uint32Array(blocks * words);
  const rows = new Uint32Array(Math.min(n, BLOCK_ROWS) * words);

  let band = 0;
  /** As in {@link editOps}; the left edge does not grow (exact in the first column, never too good elsewhere), so this returns only what it passed over. */
  const run = (r0: number, r1: number, width: number, record: boolean): number => {
    let edge = 0;
    let lo = Math.max(0, (r0 - 1 - band) >> 5);
    for (let i = r0; i < r1; i++) {
      const eqRow = places.of(a[from + n - 1 - i]!);
      const base = (i - r0) * words;
      for (const first = Math.max(0, (i - band) >> 5); lo < first; lo++) edge += 32 - ones(v[lo]!);
      const end = Math.min(width, ((i + band) >>> 5) + 1);
      diffWords.count += Math.max(0, end - lo);
      let carry = 0;
      for (let w = lo; w < end; w++) {
        const x = v[w]!;
        const u = x & eqRow[w]!;
        const sum = x + (u >>> 0) + carry;
        carry = sum > 0xffffffff ? 1 : 0;
        v[w] = sum | (x & ~eqRow[w]!);
        if (record) rows[base + w] = v[w]!;
      }
    }
    return edge;
  };

  widen: for (band = Math.max(FIRST_BAND, Math.abs(n - m)); ; band *= 2) {
    if (band * WHOLE_ROW > m) band = n + m;
    v.fill(0xffffffff);
    let edge = 0;
    for (let k = 0; k < blocks; k++) {
      kept.set(v, k * words);
      const done = Math.min(n, (k + 1) * BLOCK_ROWS);
      edge += run(k * BLOCK_ROWS, done, words, false);
      const left = Math.max(0, (done - 1 - band) >> 5);
      if (leastOf(done + 32 * left - 2 * edge, left, Math.min(words, ((done - 1 + band) >>> 5) + 1), (w) => 2 * ones(v[w]!) - 32) > band) continue widen;
    }
    const lo = Math.max(0, (n - 1 - band) >> 5);
    const common = edge + (m - 32 * lo) - onesFrom(v, lo, m);
    if (n + m - 2 * common <= band) break;
  }

  const ops = new Uint8Array(n + m);
  let at = 0;
  let i = n; // characters of a / b still ahead
  let j = m;
  for (let k = blocks - 1; k >= 0 && i > 0 && j > 0; k--) {
    const r0 = k * BLOCK_ROWS;
    const width = ((j - 1) >>> 5) + 1;
    v.set(kept.subarray(k * words, k * words + width));
    run(r0, i, width, true);
    while (i > r0 && j > 0) {
      if (a[from + n - i] === b[from + m - j]) { ops[at++] = OP_EQ; i -= 1; j -= 1; }
      else if (bit(rows, (i - 1 - r0) * words, j - 1)) { ops[at++] = OP_INS; j -= 1; }
      else { ops[at++] = OP_DEL; i -= 1; }
    }
  }
  while (j > 0) { ops[at++] = OP_INS; j -= 1; }
  while (i > 0) { ops[at++] = OP_DEL; i -= 1; }
  return ops.subarray(0, at);
}

/** Letters of a word from which its spelling is compared with {@link editCount}; shorter ones keep the small table. */
export const LONG_WORD = 64;

/** The fewest single character changes that make `b` of `a`. */
export function editCount(a: readonly unknown[], b: readonly unknown[]): number {
  let n = 0;
  for (const op of editOps(a as readonly string[], b as readonly string[], 0, a.length, b.length)) if (op !== OP_EQ) n += 1;
  return n;
}

/** Are there more than `limit` of `xs` for which `test` holds? Stops at the first one too many. */
export function moreThan<T>(limit: number, xs: readonly T[], test: (x: T) => boolean): boolean {
  let n = 0;
  return xs.some((x) => { if (test(x)) n += 1; return n > limit; });
}
