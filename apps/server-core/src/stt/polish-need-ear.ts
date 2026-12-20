// 04 §3.3-e — the polish_when check's ear: "does a stretch of this line sound
// like a declared term without being written as it?", for the two cases no
// spelling rule in polish-need.ts can see.
//   A. A Latin-script term heard as Chinese characters: 奥利门 for Ollama,
//      陶瑞 for Tauri, 烧录 for Solo.
//   B. A Chinese term heard as other characters of the same sound: 清记录 for
//      轻记录, 磁库 for 词库.
// A term heard as everyday words is NOT reported (看 for Qwen, 开会 for cargo):
// a sound match alone fires on ordinary speech all the time, and a skipped
// check there only costs the polish call this feature exists to save.
// Declared wrong forms (aliases, heard_as) are not this file's business:
// polish-need.ts makes any of them trigger, everyday word or not.
//
// Built ONCE per recording ([[buildNeedEar]] precomputes each term's sound);
// asked once per line, and only for a line every other rule passed.
//
// The rules, each tuned on the corpus replay of 2026-12-16 (R3 report; the
// coarse first version made 280 of 318 clean Chinese lines "needed"):
//   · Chinese text is cut into everyday words first (longest listed word from
//     the left, stt-polish-guard-ordinary.ts); a candidate stretch starts and ends on those
//     cuts, so it never splits a word (我们一 in 我们一定).
//   · A: the stretch has 2+ characters and at least one piece that is not an
//     everyday word (all-everyday stretches such as 开会 are skipped); the
//     allowed distance grows with the term's sound length, 0 for the shortest
//     and at most 0.25 ([[maxDistance]]; R1's module allows 0.3).
//   · B: terms of 2+ characters; the stretch has the term's length, is not the
//     term, is not itself an everyday word, keeps at least one of the term's
//     characters in place, and sounds the same (2 characters) or differs by at
//     most one near sound (3+ characters, raw distance <= 0.5). Without the
//     kept-character rule clean lines matched (新年 for 胶囊, 重启 for 中继);
//     every mishearing in R1's and R2's lists keeps one.
// A Chinese term heard as Latin letters is not checked.

import { isOrdinaryWord } from './stt-polish-guard-ordinary';
import { keysDistance, soundKeys } from './stt-polish-guard-phonetic';

/** True when the line holds a stretch that sounds like one of the recording's terms. */
export type NeedEar = (text: string) => boolean;

const HAN_RUN = /\p{Script=Han}+/gu;
const MAX_WORD = 4;
const MAX_SPAN = 6;
const CHAR_KEY_CACHE_MAX = 10_000;

/** Sound weight of a key, as stt-polish-guard-phonetic.ts `weight` counts it
 *  (a vowel slot V, a vowel-final r Y or a pinyin w- W weighs 0.5, every other symbol 1). */
const keyWeight = (k: string): number => [...k].reduce((n, c) => n + (c === 'V' || c === 'Y' || c === 'W' ? 0.5 : 1), 0);

/** Per alternative key: how many of each consonant symbol (V and Y are vowel
 *  slots, not counted; W is excluded from lowerBound to match historical cross-script behaviour). */
interface Sound { keys: string[]; w: number; hists: Map<string, number>[] }
const soundOf = (text: string): Sound | null => {
  const keys = soundKeys(text);
  if (keys === null || keys.length === 0) return null;
  const hists = keys.map((k) => {
    const h = new Map<string, number>();
    // W (pinyin w-) is not counted: across scripts the phonetic module turns
    // it into F at no cost (维塞尔 / Vercel), so it may not bound the distance.
    for (const c of k) if (c !== 'V' && c !== 'Y' && c !== 'W') h.set(c, (h.get(c) ?? 0) + 1);
    return h;
  });
  return { keys, w: Math.min(...keys.map(keyWeight)), hists };
};

/** A lower bound on the normalised distance, preserved verbatim as a final
 *  acceptance check so W-excluded behaviour matches the original ear 100%. */
const lowerBound = (a: Sound, b: Sound): number => {
  let best = Infinity;
  for (const ha of a.hists) for (const hb of b.hists) {
    let l1 = 0;
    for (const [c, n] of ha) l1 += Math.abs(n - (hb.get(c) ?? 0));
    for (const [c, n] of hb) if (!ha.has(c)) l1 += n;
    best = Math.min(best, l1);
  }
  return (0.25 * best) / Math.max(a.w, b.w);
};

// ── precomputed phonetic tables for fast cross-script DP & lower bounds ─────

const SYM_TO_ID: Readonly<Record<string, number>> = {
  P: 0, T: 1, K: 2, F: 3, H: 4, S: 5, R: 6, L: 7, M: 8, V: 9, Y: 10, W: 11,
};
const ID_TO_SYM = ['P', 'T', 'K', 'F', 'H', 'S', 'R', 'L', 'M', 'V', 'Y', 'W'] as const;
// Partition substitution-connected (<1 cost) cross-script classes into 6 groups:
// 0:{P}, 1:{T}, 2:{M}, 3:{S}, 4:{K,F,H,W}, 5:{R,L,Y}. V is -1.
const ID_TO_GRP6 = [0, 1, 4, 4, 4, 3, 5, 5, 2, -1, 5, 4] as const;
// Same-script groups include W on its own (since W~F is 1.0 within Han).
// 0:{P}, 1:{T}, 2:{M}, 3:{S}, 4:{K,F,H}, 5:{R,L,Y}, 6:{W}. V is -1.
const ID_TO_GRP7_SAME = [0, 1, 4, 4, 4, 3, 5, 5, 2, -1, 5, 6] as const;

const INDEL_A = new Float64Array([1, 1, 1, 1, 0.5, 1, 1, 1, 1, 0.35, 0.5, 0.5]);
const INDEL_B = new Float64Array([1, 1, 1, 1, 0.5, 1, 1, 1, 1, 0.5, 0.5, 0.5]);
const NEAR = new Set(['FH', 'HF', 'LR', 'RL', 'KH', 'HK', 'YL', 'LY']);
const SAME = new Set(['YR', 'RY']);
const SUB_CROSS = new Float64Array(144);
for (let i = 0; i < 12; i++) {
  for (let j = 0; j < 12; j++) {
    const a = ID_TO_SYM[i]!;
    const b = ID_TO_SYM[j]!;
    const ab = a + b;
    let c: number;
    if (ab === 'WF' || ab === 'FW') c = 0;
    else if (a === b || SAME.has(ab)) c = 0;
    else if (NEAR.has(ab)) c = 0.5;
    else if (a === 'V' || b === 'V') c = 1.5;
    else c = 1;
    SUB_CROSS[i * 12 + j] = c;
  }
}

interface EncodedKey {
  arr: Uint8Array;
  w: number;
  cons: number;
  grp6: Uint8Array;
  grp7Same: Uint8Array;
  sum6: number;
  sum7Same: number;
  hyw: number;
  hy: number;
}

function encodeKey(k: string): EncodedKey | null {
  const arr = new Uint8Array(k.length);
  const grp6 = new Uint8Array(6);
  const grp7Same = new Uint8Array(7);
  let w = 0;
  let cons = 0;
  let sum6 = 0;
  let sum7Same = 0;
  let hyw = 0;
  let hy = 0;
  for (let i = 0; i < k.length; i++) {
    const id = SYM_TO_ID[k[i]!];
    if (id === undefined) return null;
    arr[i] = id;
    w += id >= 9 ? 0.5 : 1;
    if (id !== 9 && id !== 10) cons++;
    if (id === 4 || id === 10 || id === 11) hyw++;
    if (id === 4 || id === 10) hy++;
    const g6 = ID_TO_GRP6[id]!;
    if (g6 >= 0) { grp6[g6]!++; sum6++; }
    const g7 = ID_TO_GRP7_SAME[id]!;
    if (g7 >= 0) { grp7Same[g7]!++; sum7Same++; }
  }
  return { arr, w, cons, grp6, grp7Same, sum6, sum7Same, hyw, hy };
}

let dpPrev = new Float64Array(128);
let dpCur = new Float64Array(128);

function keyDistCrossFast(aArr: Uint8Array, bArr: Uint8Array, maxCost: number): number {
  const n = aArr.length;
  const m = bArr.length;
  if (m + 1 > dpPrev.length) {
    dpPrev = new Float64Array(m + 64);
    dpCur = new Float64Array(m + 64);
  }
  dpPrev[0] = 0;
  for (let j = 1; j <= m; j++) dpPrev[j] = dpPrev[j - 1]! + INDEL_B[bArr[j - 1]!]!;
  for (let i = 1; i <= n; i++) {
    const ai = aArr[i - 1]!;
    const ia = INDEL_A[ai]!;
    const rowOff = ai * 12;
    const c0 = dpPrev[0]! + ia;
    dpCur[0] = c0;
    let rowMin = c0;
    for (let j = 1; j <= m; j++) {
      const bj = bArr[j - 1]!;
      const v1 = dpPrev[j]! + ia;
      const v2 = dpCur[j - 1]! + INDEL_B[bj]!;
      const v3 = dpPrev[j - 1]! + SUB_CROSS[rowOff + bj]!;
      const v = v1 < v2 ? (v1 < v3 ? v1 : v3) : (v2 < v3 ? v2 : v3);
      dpCur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxCost) return Infinity;
    const tmp = dpPrev; dpPrev = dpCur; dpCur = tmp;
  }
  return dpPrev[m]!;
}

// Memoize single-Han-char readings cleanly (capped to prevent unbounded growth).
const charKeyCache = new Map<string, string[] | null>();
function getCharKeys(ch: string): string[] | null {
  let cached = charKeyCache.get(ch);
  if (cached !== undefined) return cached;
  cached = soundKeys(ch);
  if (charKeyCache.size >= CHAR_KEY_CACHE_MAX) charKeyCache.clear();
  charKeyCache.set(ch, cached);
  return cached;
}

function collapseSoundKey(raw: string): string {
  let out = '';
  let prev = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (c === prev && c !== 'W' && !(c >= '0' && c <= '9')) continue;
    out += c;
    prev = c;
  }
  return out;
}

function fastHanKeys(chArr: readonly string[], start: number, end: number): string[] | null {
  let keys = [''];
  for (let k = start; k < end; k++) {
    const ch = chArr[k]!;
    const alts = getCharKeys(ch);
    if (alts === null || alts.length === 0) return null;
    if (alts.length === 1 || keys.length * alts.length > 16) {
      const a0 = alts[0]!;
      for (let i = 0; i < keys.length; i++) keys[i] += a0;
    } else {
      const next: string[] = [];
      for (let i = 0; i < keys.length; i++) {
        for (let j = 0; j < alts.length; j++) next.push(keys[i]! + alts[j]!);
      }
      keys = next;
    }
  }
  for (let i = 0; i < keys.length; i++) keys[i] = collapseSoundKey(keys[i]!);
  return keys;
}

/** The largest normalised distance accepted for a term of sound weight `w`:
 *  0 up to weight 2.5, 0.12 at Solo's 3, 0.24 at Ollama's 3.5 (奥利门 sits at
 *  0.22), capped at 0.25 from Cursor's 4 up. */
export function maxDistance(w: number): number {
  return Math.min(0.25, Math.max(0, (w - 2.5) * 0.24));
}

interface Piece { start: number; len: number; everyday: boolean }

/** Longest everyday word from the left; a character that starts none is a piece of its own. */
function cutCached(ch: readonly string[], isOrd: (s: string) => boolean): Piece[] {
  const out: Piece[] = [];
  for (let i = 0; i < ch.length;) {
    let n = 1;
    for (let m = Math.min(MAX_WORD, ch.length - i); m >= 2; m -= 1) {
      if (isOrd(ch.slice(i, i + m).join(''))) { n = m; break; }
    }
    const text = ch.slice(i, i + n).join('');
    out.push({ start: i, len: n, everyday: n >= 2 || isOrd(text) });
    i += n;
  }
  return out;
}

interface PreparedLatinTerm {
  w: number;
  sound: Sound;
  max: number;
  valid: EncodedKey[];
}

interface PreparedHanTerm {
  term: string;
  chars: string[];
  sound: Sound;
  valid: EncodedKey[];
  canonYR: ReadonlySet<string>;
}

export function buildNeedEar(terms: readonly { canonical: string }[]): NeedEar {
  const latin: PreparedLatinTerm[] = [];
  const latinFallback: PreparedLatinTerm[] = [];
  const han: PreparedHanTerm[] = [];

  for (const { canonical } of terms) {
    const term = canonical.trim();
    const sound = term.length === 0 ? null : soundOf(term);
    if (sound === null) continue;
    // A term with digits (GPT-4) never sounds like a run of Han characters:
    // stt-polish-guard-phonetic.ts phoneticDistance requires the digits to match.
    if (/[A-Za-z]/u.test(term) && !/[\p{Script=Han}0-9]/u.test(term)) {
      const enc = sound.keys.map(encodeKey);
      if (enc.some((e) => e === null)) {
        latinFallback.push({ w: sound.w, sound, max: maxDistance(sound.w), valid: [] });
      } else {
        const valid = (enc as EncodedKey[]).filter((e) => e.cons >= 2);
        if (valid.length > 0) latin.push({ w: sound.w, sound, max: maxDistance(sound.w), valid });
      }
    } else if (/^\p{Script=Han}{2,}$/u.test(term)) {
      const pairs = sound.keys
        .map((k) => [k, encodeKey(k)] as const)
        .filter((pair): pair is readonly [string, EncodedKey] => pair[1] !== null && pair[1].cons >= 2);
      const enc = pairs.map(([, e]) => e);
      const canonYR = new Set(pairs.map(([k]) => k.replace(/Y/gu, 'R')));
      han.push({ term, chars: [...term], sound, valid: enc, canonYR });
    }
  }
  if (latin.length === 0 && latinFallback.length === 0 && han.length === 0) return () => false;

  // Index Han terms by length and (pos, char) so each cut window only visits terms sharing >= 1 char.
  const hanByLenPos = new Map<number, Array<Map<string, PreparedHanTerm[]>>>();
  const hanSizes = new Set<number>();
  for (const h of han) {
    const n = h.chars.length;
    hanSizes.add(n);
    let posArr = hanByLenPos.get(n);
    if (posArr === undefined) {
      posArr = Array.from({ length: n }, () => new Map<string, PreparedHanTerm[]>());
      hanByLenPos.set(n, posArr);
    }
    for (let pos = 0; pos < n; pos++) {
      const c = h.chars[pos]!;
      let arr = posArr[pos]!.get(c);
      if (arr === undefined) { arr = []; posArr[pos]!.set(c, arr); }
      arr.push(h);
    }
  }

  return (text) => {
    const runs = text.match(HAN_RUN);
    if (runs === null || runs.length === 0) return false;

    const seenRun = new Set<string>();
    const ordMemo = new Map<string, boolean>();
    const isOrd = (s: string): boolean => {
      let r = ordMemo.get(s);
      if (r === undefined) { r = isOrdinaryWord(s); ordMemo.set(s, r); }
      return r;
    };

    const hasLatin = latin.length > 0 || latinFallback.length > 0;
    const hasHan = han.length > 0;

    interface KeyEntry {
      sa: EncodedKey;
      minSw: number;
      maxSw: number;
      spans: Sound[];
    }
    const bySum6: KeyEntry[][] = [];
    const maxBucketW: number[] = [];
    const byKey = new Map<string, KeyEntry>();
    const seenSpan = new Map<string, boolean>(); // span -> valid (false when soundOf was null)

    const seenHeard = new Set<string>();
    const seenFallbackSpans: Sound[] = [];

    for (let ri = 0; ri < runs.length; ri++) {
      const run = runs[ri]!;
      if (seenRun.has(run)) continue;
      seenRun.add(run);
      const ch = [...run];
      const pieces = cutCached(ch, isOrd);

      if (hasLatin) {
        for (let i = 0; i < pieces.length; i++) {
          const start = pieces[i]!.start;
          let len = 0;
          let rare = false;
          let spanStr = '';
          for (let j = i; j < pieces.length; j++) {
            const pLen = pieces[j]!.len;
            const prevEnd = start + len;
            len += pLen;
            for (let p = prevEnd; p < start + len; p++) spanStr += ch[p]!;
            if (!pieces[j]!.everyday) rare = true;
            if (len > MAX_SPAN) break;
            if (len < 2 || !rare) continue;
            const prevValid = seenSpan.get(spanStr);
            if (prevValid === false) break;
            if (prevValid === true) continue;

            const keys = fastHanKeys(ch, start, start + len);
            if (keys === null || keys.length === 0) {
              seenSpan.set(spanStr, false);
              break;
            }
            seenSpan.set(spanStr, true);

            const enc: Array<EncodedKey | null> = new Array(keys.length);
            let sw = Infinity;
            let anyFallback = false;
            for (let qi = 0; qi < keys.length; qi++) {
              const e = encodeKey(keys[qi]!);
              enc[qi] = e;
              if (e === null) anyFallback = true;
              else if (e.w < sw) sw = e.w;
            }
            const spanSound = soundOfFromKeys(keys, anyFallback ? Infinity : sw);
            if (anyFallback || latinFallback.length > 0) seenFallbackSpans.push(spanSound);
            if (anyFallback) continue;

            for (let qi = 0; qi < keys.length; qi++) {
              const e = enc[qi]!;
              if (e === null || e.cons < 2) continue;
              const kStr = keys[qi]!;
              const entry = byKey.get(kStr);
              if (entry === undefined) {
                const created: KeyEntry = { sa: e, minSw: sw, maxSw: sw, spans: [spanSound] };
                byKey.set(kStr, created);
                let list = bySum6[e.sum6];
                if (list === undefined) { bySum6[e.sum6] = list = []; maxBucketW[e.sum6] = 0; }
                list.push(created);
                if (sw > maxBucketW[e.sum6]!) maxBucketW[e.sum6] = sw;
              } else {
                if (sw < entry.minSw) entry.minSw = sw;
                if (sw > entry.maxSw) entry.maxSw = sw;
                entry.spans.push(spanSound);
                if (sw > maxBucketW[e.sum6]!) maxBucketW[e.sum6] = sw;
              }
            }
          }
        }
      }

      if (hasHan && ch.length >= 2) {
        const cuts = new Set<number>([0]);
        let at = 0;
        for (let pi = 0; pi < pieces.length; pi++) {
          at += pieces[pi]!.len;
          cuts.add(at);
        }
        for (const n of hanSizes) {
          if (ch.length < n) continue;
          const posArr = hanByLenPos.get(n)!;
          for (let i = 0; i + n <= ch.length; i++) {
            if (!cuts.has(i) || !cuts.has(i + n)) continue;
            let heard = '';
            for (let k = 0; k < n; k++) heard += ch[i + k]!;
            if (seenHeard.has(heard)) continue;
            seenHeard.add(heard);
            if (isOrd(heard)) continue;

            // Collect candidate Han terms sharing at least one positional character.
            const candidates = new Set<PreparedHanTerm>();
            for (let k = 0; k < n; k++) {
              const bucket = posArr[k]!.get(ch[i + k]!);
              if (bucket === undefined) continue;
              for (let bi = 0; bi < bucket.length; bi++) {
                const x = bucket[bi]!;
                if (x.term !== heard) candidates.add(x);
              }
            }
            if (candidates.size === 0) continue;

            const keys = fastHanKeys(ch, i, i + n);
            if (keys === null) continue;
            const encKeys = keys.map(encodeKey).filter((e): e is EncodedKey => e !== null && e.cons >= 2);
            if (encKeys.length === 0) continue;
            const canonSet = n === 2 ? new Set(keys.filter((_, qi) => encodeKey(keys[qi]!)?.cons! >= 2).map((k) => k.replace(/Y/gu, 'R'))) : null;

            for (const x of candidates) {
              if (n === 2) {
                let maybeZero = false;
                for (const ky of x.canonYR) {
                  if (canonSet!.has(ky)) { maybeZero = true; break; }
                }
                if (!maybeZero) continue;
                const d = keysDistance(keys, x.sound.keys);
                if (d !== null && d === 0) return true;
              } else {
                // Lower-bound filter using same-script groups (including W separately).
                const maxAllowedDist = 0.5 / x.sound.w + 1e-9;
                let lbPass = false;
                for (let ai = 0; ai < encKeys.length && !lbPass; ai++) {
                  const ea = encKeys[ai]!;
                  for (let bi = 0; bi < x.valid.length; bi++) {
                    const eb = x.valid[bi]!;
                    const kw = ea.w > eb.w ? ea.w : eb.w;
                    const ga = ea.grp7Same;
                    const gb = eb.grp7Same;
                    const l1 =
                      Math.abs(ga[0]! - gb[0]!) + Math.abs(ga[1]! - gb[1]!) + Math.abs(ga[2]! - gb[2]!) +
                      Math.abs(ga[3]! - gb[3]!) + Math.abs(ga[4]! - gb[4]!) + Math.abs(ga[5]! - gb[5]!) +
                      Math.abs(ga[6]! - gb[6]!);
                    let lb = 0.5 * l1;
                    if (eb.sum7Same > ea.sum7Same) {
                      const rem = eb.sum7Same - ea.sum7Same;
                      if (rem > eb.hyw) lb += 0.5 * (rem - eb.hyw);
                    } else if (ea.sum7Same > eb.sum7Same) {
                      const rem = ea.sum7Same - eb.sum7Same;
                      if (rem > ea.hyw) lb += 0.5 * (rem - ea.hyw);
                    }
                    if (lb / kw <= maxAllowedDist) { lbPass = true; break; }
                  }
                }
                if (!lbPass) continue;
                const d = keysDistance(keys, x.sound.keys);
                if (d !== null && d * x.sound.w <= 0.5 + 1e-9) return true;
              }
            }
          }
        }
      }
    }

    if (hasLatin) {
      const maxSum6 = bySum6.length - 1;
      for (let ti = 0; ti < latin.length; ti++) {
        const x = latin[ti]!;
        const wMin = x.w * 0.5;
        const wMax = x.w * 1.8;
        for (let bi = 0; bi < x.valid.length; bi++) {
          const xb = x.valid[bi]!;
          const gb = xb.grp6;
          const sumB = xb.sum6;
          const hywB = xb.hyw;
          for (let sumA = 0; sumA <= maxSum6; sumA++) {
            const list = bySum6[sumA];
            if (list === undefined) continue;
            const maxSaW = maxBucketW[sumA]!;
            const maxKw = maxSaW > xb.w ? maxSaW : xb.w;
            const maxBucketCost = (x.max + 1e-9) * maxKw;
            if (sumB > sumA) {
              const rem = sumB - sumA;
              const excess = rem > hywB ? rem - hywB : 0;
              if (0.5 * rem + 0.5 * excess > maxBucketCost) continue;
            } else if (sumA > sumB) {
              const rem = sumA - sumB;
              if (0.5 * rem > maxBucketCost) continue;
            }

            for (let k = 0; k < list.length; k++) {
              const entry = list[k]!;
              if (entry.minSw > wMax || entry.maxSw < wMin) continue;
              const sa = entry.sa;
              const kw = sa.w > xb.w ? sa.w : xb.w;
              const maxCost = (x.max + 1e-9) * kw;
              const ga = sa.grp6;
              const l1 =
                Math.abs(ga[0]! - gb[0]!) + Math.abs(ga[1]! - gb[1]!) + Math.abs(ga[2]! - gb[2]!) +
                Math.abs(ga[3]! - gb[3]!) + Math.abs(ga[4]! - gb[4]!) + Math.abs(ga[5]! - gb[5]!);
              let minLb = 0.5 * l1;
              if (sumB > sumA) {
                const rem = sumB - sumA;
                if (rem > hywB) minLb += 0.5 * (rem - hywB);
              } else if (sumA > sumB) {
                const rem = sumA - sumB;
                if (rem > sa.hyw) minLb += 0.5 * (rem - sa.hyw);
              }
              if (minLb > maxCost) continue;
              const d = keyDistCrossFast(sa.arr, xb.arr, maxCost) / kw;
              if (d <= x.max + 1e-9) {
                // Verify weight bounds + original W-excluding lowerBound across the span(s) owning this key.
                for (let si = 0; si < entry.spans.length; si++) {
                  const ss = entry.spans[si]!;
                  if (ss.w <= wMax && ss.w >= wMin && lowerBound(ss, x.sound) <= x.max + 1e-9) {
                    return true;
                  }
                }
              }
            }
          }
        }
      }

      if (latinFallback.length > 0 || seenFallbackSpans.length > 0) {
        const allLatin = [...latin, ...latinFallback];
        for (const ss of seenFallbackSpans) {
          for (const x of allLatin) {
            if (ss.w > x.w * 1.8 || ss.w < x.w * 0.5 || lowerBound(ss, x.sound) > x.max + 1e-9) continue;
            const d = keysDistance(ss.keys, x.sound.keys, true, false);
            if (d !== null && d <= x.max + 1e-9) return true;
          }
        }
      }
    }

    return false;
  };
}

function soundOfFromKeys(keys: string[], wKnown: number): Sound {
  const hists = keys.map((k) => {
    const h = new Map<string, number>();
    for (const c of k) if (c !== 'V' && c !== 'Y' && c !== 'W') h.set(c, (h.get(c) ?? 0) + 1);
    return h;
  });
  return {
    keys,
    w: Number.isFinite(wKnown) ? wKnown : Math.min(...keys.map(keyWeight)),
    hists,
  };
}
