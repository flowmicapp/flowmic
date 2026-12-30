// A speaker who corrects himself, for the opposites and units check (04 §3.3-d,
// block of 2026-12-28): "turn on the lights, I mean off" -> "Turn off the
// lights". The word he kept moves into the place of the word he took back, and
// that looks like a change of meaning. It is his own when all of this holds:
//   · the text has the words of a correction, and the polish dropped them;
//   · the word written was said right after them, in the same clause;
//   · the word it replaced was said before them, not long before;
//   · the polish does not hold it more often than he said it.
// So "increase it, I mean decrease" may become "decrease it", and never
// "decrease it" -> "increase it". Pure, no I/O.

/** What is said to take a word back. The text is folded: lower case, simplified, no Latin accents. */
const CUES = new RegExp([
  // A bare negation must be set off, as in stt-polish-guard-repair.ts.
  '不对(?=[,，、。.\\s是应])|[哦噢喔啊]不(?:对|是)?(?=[,，、。.\\s是])|不是(?=[,，、。.\\s])|我是说|我的意思是|说错了|应该是|应该说',
  '(?<!\\p{L})(?:no,?\\s+wait|wait,?\\s+no|i\\s+meant?|sorry|or\\s+rather|scratch\\s+that|make\\s+that|actually|je\\s+veux\\s+dire|pardon|plutot|quiero\\s+decir|digo|perdon|mejor\\s+dicho|ich\\s+meine|entschuldigung|besser\\s+gesagt|то\\s+есть|вернее|точнее|извините)(?!\\p{L})',
  '(?<=[,，、.。]\\s*)(?:no|non|nein|нет)(?=\\s*[,，])',
  '(?:いや|じゃなくて|ではなくて|間違え|違う|違った)|(?<!\\p{L})아니(?:요|야|라)?(?!\\p{L})',
].join('|'), 'gu');
const CLAUSE_END = /[,，、。.;；!！?？\n]/u;
/** How far back the word taken back may stand, in characters. */
const MAX_BACK = 60;

/** One correction: where its words begin, where they end, and where the clause after them ends. */
export interface Correction { from: number; to: number; end: number }

/** The corrections of `raw` (folded), or none when the polish kept as many of their words. */
export function corrections(raw: string, pol: string): Correction[] {
  const found = [...raw.matchAll(CUES)];
  if (found.length === 0 || [...pol.matchAll(CUES)].length >= found.length) return [];
  // One walk over the text for all of them: thousands of these words may stand in one clause.
  let end = 0;
  return found.map((m) => {
    const from = m.index;
    let to = from + m[0].length;
    while (to < raw.length && (CLAUSE_END.test(raw[to]!) || /\s/u.test(raw[to]!))) to += 1;
    end = Math.max(end, to);
    while (end < raw.length && !CLAUSE_END.test(raw[end]!)) end += 1;
    return { from, to, end };
  });
}

/** Something said or written that carries a meaning, and where; in the order of the text. */
interface Placed { at: number; marks: readonly number[] }
/** Where in the ascending `at` the first value from `x` on stands. */
function firstFrom(at: readonly number[], x: number): number {
  let [lo, hi] = [0, at.length];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (at[mid]! < x) lo = mid + 1; else hi = mid;
  }
  return lo;
}
function byMark(list: readonly Placed[]): Map<number, Set<number>> {
  const out = new Map<number, Set<number>>();
  for (const { at, marks } of list) for (const mark of marks) {
    let set = out.get(mark);
    if (set === undefined) out.set(mark, set = new Set());
    set.add(at);
  }
  return out;
}

/** Asks: did the speaker himself put a word with one of these marks in the place of `replaced`?
 *  The texts are read once; an answer looks at the corrections within MAX_BACK of the word replaced
 *  and no others, so the cost grows with the length of the text and not with its square. */
export function hisOwnWords(
  all: readonly Correction[], said: readonly Placed[], written: readonly Placed[],
): (marks: readonly number[], replaced: readonly Placed[]) => boolean {
  if (all.length === 0) return () => false;
  const [saidAt, writtenAt] = [byMark(said), byMark(written)];
  const from = all.map((c) => c.from);
  const places = (index: ReadonlyMap<number, ReadonlySet<number>>, marks: readonly number[]): number[] =>
    [...new Set(marks.flatMap((m) => [...(index.get(m) ?? [])]))].sort((x, y) => x - y);
  const known = new Map<string, number[] | null>();
  return (marks, replaced) => {
    const key = marks.join();
    let at = known.get(key);
    if (at === undefined) {
      at = places(saidAt, marks);
      if (places(writtenAt, marks).length > at.length) at = null; // written more often than he said it
      known.set(key, at);
    }
    if (at === null) return false;
    let [first, last] = [Infinity, -Infinity];
    for (const x of replaced) { first = Math.min(first, x.at); last = Math.max(last, x.at); }
    for (let i = firstFrom(from, last + 1); i < all.length && from[i]! <= first + MAX_BACK; i++) {
      const next = at[firstFrom(at, all[i]!.to)];
      if (next !== undefined && next < all[i]!.end) return true;
    }
    return false;
  };
}
