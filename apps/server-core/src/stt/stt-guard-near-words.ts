// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §5 (the polish check: what a long text may cost)
//
// The content check asks, for every word that left a changed stretch, whether
// one of the words that came into it is nearly spelled like it, and the Hangul
// and Cyrillic checks ask it of the whole text. A stretch can be
// the whole text, so that is every word against every word: 40,000 characters
// of "cat cat cat" answered with "sun sun sun" held the relay for five minutes.
// Here a word that is there many times is compared once, words whose lengths or
// letters already say no are not compared, and the rest is compared 32 letters
// at a time. The answer is the one the plain comparison gave
// (stt-guard-near-words.test.ts compares the two).

/** Steps taken so far (a word looked at, 32 letters compared): the cost test counts work, not time. */
export const nearSteps = { count: 0 };

const LATIN = /^\p{Script=Latin}/u;

function ones(x: number): number {
  let v = x - ((x >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

/** One of the words looked through: its letters as numbers, which letters it has (32 classes), and what it stands for. */
interface Known<T> { letters: Int32Array; mask: number; of: T }
/** Words of one length: in letters, and as the caller measures it. */
interface SameLength<T> { letters: number; size: number; list: Known<T>[] }

/**
 * Looks through `words` for one whose letters differ from the given ones in at
 * most `limit(size, its size)` places and that `accept` takes. The order of the
 * words does not matter to the answer.
 */
export function nearSet<T>(
  words: Iterable<{ letters: readonly string[]; size: number; of: T }>,
  limit: (a: number, b: number) => number,
): (letters: readonly string[], size: number, accept: (of: T) => boolean) => boolean {
  const ids = new Map<string, number>();
  const read = (from: readonly string[]): { letters: Int32Array; mask: number } => {
    const letters = Int32Array.from(from, (c) => {
      let id = ids.get(c);
      if (id === undefined) { id = ids.size; ids.set(c, id); }
      return id;
    });
    let mask = 0;
    for (const id of letters) mask |= 1 << (id & 31);
    return { letters, mask };
  };
  const byLength = new Map<string, SameLength<T>>();
  for (const { letters, size, of } of words) {
    const key = `${letters.length}:${size}`;
    let same = byLength.get(key);
    if (same === undefined) { same = { letters: letters.length, size, list: [] }; byLength.set(key, same); }
    same.list.push({ ...read(letters), of });
  }

  /** The same for a word of up to 32 letters, which most are. */
  const withinShort = (n: number, at: Uint32Array, b: Int32Array, limit: number): boolean => {
    nearSteps.count += b.length;
    const last = 1 << (n - 1);
    let p = -1;
    let q = 0;
    let far = n;
    for (let j = 0; j < b.length; j++) {
      const here = at[b[j]!]! | 0;
      const x = (((here & p) + p) ^ p) | here;
      const ph = q | ~(x | p);
      const mh = p & x;
      if ((ph & last) !== 0) far += 1; else if ((mh & last) !== 0) far -= 1;
      if (far - (b.length - 1 - j) > limit) return false;
      const v = here | q;
      const up = (ph << 1) | 1;
      p = (mh << 1) | ~(v | up);
      q = up & v;
    }
    return far <= limit;
  };
  let pv = new Uint32Array(0);
  let mv = new Uint32Array(0);
  /**
   * Is the edit distance of `a` (its letters' places in `at`, `width` numbers
   * each) and `b` at most `limit`? Only the part of the table is filled that a
   * way of at most `limit` changes can pass: one that leaves the straight line
   * between the two ends has to come back to it. Outside it the table counts as
   * too high, never as too low, so a yes is always a true one.
   */
  const within = (n: number, at: Uint32Array, width: number, b: Int32Array, limit: number): boolean => {
    if (pv.length < width) { pv = new Uint32Array(width); mv = new Uint32Array(width); }
    pv.fill(0xffffffff, 0, width);
    mv.fill(0, 0, width);
    const longer = n - b.length;
    const aside = (limit - Math.abs(longer)) >> 1;
    if (aside < 0) return false;
    const above = Math.min(0, longer) - aside;
    const below = Math.max(0, longer) + aside;
    let bottom = (Math.min(n, 1 + below) - 1) >>> 5;
    let far = Math.min(n, (bottom + 1) * 32); // the distance at the last row of block `bottom`
    for (let j = 0; j < b.length; j++) {
      const top = Math.max(0, j + above) >>> 5;
      const reach = (Math.min(n, j + 1 + below) - 1) >>> 5;
      if (reach > bottom) { far += Math.min(n, (reach + 1) * 32) - (bottom + 1) * 32; bottom = reach; }
      nearSteps.count += bottom - top + 1;
      const last = bottom === width - 1 ? 1 << ((n - 1) & 31) : 1 << 31;
      const base = b[j]! * width;
      let plus = 1;
      let minus = 0;
      for (let k = top; k <= bottom; k++) {
        const p = pv[k]!;
        const q = mv[k]!;
        const here = at[base + k]!;
        const eq = here | minus;
        const x = (((eq & p) + p) ^ p) | eq;
        let ph = q | ~(x | p);
        let mh = p & x;
        if (k === bottom) { if ((ph & last) !== 0) far += 1; else if ((mh & last) !== 0) far -= 1; }
        const v = here | q;
        const nextPlus = ph >>> 31;
        const nextMinus = mh >>> 31;
        ph = (ph << 1) | plus;
        mh = (mh << 1) | minus;
        pv[k] = mh | ~(v | ph);
        mv[k] = ph & v;
        plus = nextPlus;
        minus = nextMinus;
      }
      if (bottom === width - 1 && far - (b.length - 1 - j) > limit) return false;
    }
    return far <= limit;
  };

  return (from, size, accept) => {
    const w = read(from);
    const n = w.letters.length;
    if (n === 0) return false;
    const width = (n + 31) >>> 5;
    const at = new Uint32Array(ids.size * width);
    for (let i = 0; i < n; i++) at[w.letters[i]! * width + (i >>> 5)]! |= 1 << (i & 31);
    for (const same of byLength.values()) {
      const most = limit(size, same.size);
      if (Math.abs(n - same.letters) > most) continue;
      nearSteps.count += same.list.length;
      for (const u of same.list) {
        // Every letter that only one of the two has costs a change.
        if (ones(w.mask & ~u.mask) > most || ones(u.mask & ~w.mask) > most) continue;
        if ((width === 1 ? withinShort(n, at, u.letters, most) : within(n, at, width, u.letters, most)) && accept(u.of)) return true;
      }
    }
    return false;
  };
}

/** How many letters may differ between two stems for one to be a misspelling of the other. */
const mayDiffer = (a: number, b: number): number => Math.max(1, Math.floor(Math.max(a, b) / 3));

/**
 * For the Latin-script words among `words`: is there one that belongs to the same
 * family as `w` (at most a third of the letters differ, or they begin alike) and
 * is not refused by `except`? Order and repetition do not matter to the answer.
 */
export function nearWords(
  words: readonly string[],
  stem: (w: string) => string,
  except: (w: string, u: string) => boolean,
): (w: string) => boolean {
  const known = [...new Set(words)].filter((w) => LATIN.test(w)).map((word) => {
    const s = stem(word);
    const letters = [...s];
    return { letters, size: letters.length, of: { word, stem: s } };
  });
  const alike = nearSet(known, mayDiffer);
  const byStart = new Map<string, { word: string; stem: string }[]>();
  for (const { of } of known) {
    if (of.stem.length < 4) continue;
    const start = of.stem.slice(0, 4);
    const l = byStart.get(start);
    if (l === undefined) byStart.set(start, [of]); else l.push(of);
  }

  const search = (word: string): boolean => {
    const own = stem(word);
    const letters = [...own];
    if (alike(letters, letters.length, (u) => !except(word, u.word))) return true;
    for (const u of own.length >= 4 ? byStart.get(own.slice(0, 4)) ?? [] : []) {
      nearSteps.count += 1;
      const shorter = Math.min(own.length, u.stem.length);
      let p = 4;
      while (p < 0.6 * shorter && own[p] === u.stem[p]) { p += 1; if ((p & 31) === 0) nearSteps.count += 1; }
      if (p >= 0.6 * shorter && !except(word, u.word)) return true;
    }
    return false;
  };
  const answers = new Map<string, boolean>();
  return (w) => {
    let answer = answers.get(w);
    if (answer === undefined) { answer = search(w); answers.set(w, answer); }
    return answer;
  };
}
