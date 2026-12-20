// R1 (Solo round, 2026-12-16): "does what was heard sound like this declared
// term?" across scripts. Pure, no I/O, no session state.
//
// Why: the speech engine writes a term the user declared as whatever it
// heard: 烧录 for "Solo", 奥利玛 for "Ollama", FlowMeet for "FlowMic". The
// polish model puts the term back, and the polish check must tell that repair
// (the spans sound alike) from a translation or a swap into a listed word
// (光标 -> Cursor, 麦克风 -> FlowMic, Zuri -> 周子涵), which do not. The sibling
// stt-polish-guard-soundalike.ts answers a different question (one Latin word
// for another in ONE language's spelling rules) and is left as it is.
//
// How: both sides become a string of rough sounds, then a weighted edit
// distance decides.
//   · Han characters are read through the Unihan table (han-pinyin.txt, one
//     toneless syllable each; a character with several attested readings, such
//     as 重 zhong/chong, tries each). A syllable becomes initial + vowel +
//     coda, and the confusions speech engines make are folded to one sound:
//     zh/z, ch/c, sh/s and j/q/x (all one sibilant), n/l, in/ing, en/eng,
//     an/ang (the -ng coda is read as -n).
//   · Latin words are folded by spelling, roughly as English is read: b/p, d/t,
//     g/k/hard c/q, f/v/ph are each one sound; s, z, soft c, sh, ch, j and
//     soft g (and dge) are the same sibilant as above; w and y before vowels
//     are not sounds; a final silent e is dropped; doubled letters count once.
//   · Every vowel run is one vowel slot, whatever its quality: the spelling of
//     English vowels says too little to compare (Cursor, Solo, Creem).
//   · Spaces, case and punctuation are ignored; digits must match as written.
//     A mixed Han and Latin span ("flowmic 烧录") is one sequence.
// Costs: a different consonant 1, a near one 0.5 (f~h, l~r, k~h), a vowel slot
// added or dropped 0.5 (transliteration adds vowels: Stripe -> si-te-lai-pu),
// an h or a vowel-final r added or dropped 0.5, any other consonant added or
// dropped 1. The
// distance is divided by the weight of the longer side (consonant 1, vowel
// 0.5); SOUND_ALIKE_MAX is the most that still counts as the same word.
//
// Fails closed: a character the table does not have (supplementary-plane Han,
// kana, Hangul, Cyrillic) makes soundsLike answer false, never true. A side
// with fewer than two consonants is too short to judge (Go vs 狗 would match
// anything with one k) and also answers false.
//
// Cost, stated: this is a coarse ear. It cannot tell homophones apart (黄桃 and
// 黄条 are one sound), and it ignores vowel quality, so two words with the same
// consonants in the same order match (Docker / 打卡 da-ka). The polish check
// uses it only where the output wrote a term the user declared for this
// recording, never as a licence on its own.

import { HAN_PINYIN_TABLE } from './stt-polish-guard-pinyin-data';

/** The largest normalised distance that still counts as "sounds like".
 *  Measured 2026-12-16 (R1): the 32 distinct mishearings of declared terms in
 *  the R5 synthetic-speech runs sit at 0.00-0.22 when they cross scripts
 *  (烧录/Solo 0, 奥利门/Ollama 0.22) and up to 0.33 Latin to Latin (Zuri/Tauri);
 *  of 71,450 pairs of an unrelated Han stretch (1-4 characters from the same
 *  sentences) and a Latin term, 0.20% pass at 0.30 and 0.58% at 0.34, the
 *  step being one-syllable spans at exactly 1/3. */
export const SOUND_ALIKE_MAX = 0.3;

const MAX_READINGS_COMBOS = 16;

let readingTable: Map<string, readonly string[]> | null = null;

/** Every toneless reading of `ch`, primary first; undefined when not in the table. */
export function hanReadings(ch: string): readonly string[] | undefined {
  if (readingTable === null) {
    const t = new Map<string, string[]>();
    const others: [string, string][] = [];
    for (const line of HAN_PINYIN_TABLE.split('\n')) {
      if (line.length === 0 || line.startsWith('#')) continue;
      const [syl, primary = '', other = ''] = line.split('\t');
      for (const c of primary) t.set(c, [syl!]);
      for (const c of other) others.push([c, syl!]);
    }
    for (const [c, syl] of others) { const r = t.get(c); if (r !== undefined && !r.includes(syl)) r.push(syl); }
    readingTable = t;
  }
  return readingTable.get(ch);
}

// Sound symbols: P T K F H S R L M (consonant classes), V (vowel slot), Y (an
// r after a vowel in a Latin word, which transliteration drops: Cursor ->
// ke-se, Docker -> dao-ke), and digits as themselves.
const PINYIN_INITIAL: readonly [string, string][] = [
  ['zh', 'S'], ['ch', 'S'], ['sh', 'S'], ['b', 'P'], ['p', 'P'], ['m', 'M'], ['f', 'F'], ['d', 'T'], ['t', 'T'],
  ['n', 'L'], ['l', 'L'], ['g', 'K'], ['k', 'K'], ['h', 'H'], ['j', 'S'], ['q', 'S'], ['x', 'S'], ['r', 'R'],
  ['z', 'S'], ['c', 'S'], ['s', 'S'], ['y', ''], ['w', 'W'],
];

function pinyinSounds(syl: string): string {
  const init = PINYIN_INITIAL.find(([p]) => syl.startsWith(p) && syl.length > p.length);
  const head = init?.[1] ?? '';
  const fin = syl.slice(init?.[0].length ?? 0);
  if (!/[aeiouv]/u.test(fin)) return head + latinSounds(fin); // m, n, ng, hm, hng
  const coda = /(?:ng|n)$/u.test(fin) ? 'L' : fin === 'er' ? 'Y' : '';
  return `${head}V${coda}`;
}

/** Rough sounds of one Latin word (lowercase letters, digits). */
function latinSounds(word: string): string {
  let w = word;
  if (w.length > 3 && /[^aeiouy]e$/u.test(w)) w = w.slice(0, -1);
  w = w.replace(/^kn/u, 'n').replace(/^wr/u, 'r').replace(/^ps/u, 's').replace(/gh/gu, '')
    .replace(/ph/gu, 'f').replace(/th/gu, 't').replace(/[sc]h/gu, 's').replace(/ck/gu, 'k').replace(/qu/gu, 'k')
    .replace(/dge?/gu, 'j').replace(/x/gu, 'ks').replace(/ng(?![aeiouy])/gu, 'n')
    .replace(/c(?=[eiy])/gu, 's').replace(/g(?=[eiy])/gu, 'j');
  let out = '';
  for (let k = 0; k < w.length; k++) {
    const c = w[k]!;
    const vowelNext = /[aeiou]/u.test(w[k + 1] ?? '');
    let s: string;
    if (/[aeiou]/u.test(c)) s = 'V';
    else if (c === 'y') s = vowelNext ? '' : 'V';
    else if (c === 'w') s = '';
    else if (c === 'r' && /[aeiouy]/u.test(w[k - 1] ?? '') && !vowelNext) s = 'Y';
    else if (/[0-9]/u.test(c)) s = c;
    else s = ({ b: 'P', p: 'P', d: 'T', t: 'T', k: 'K', g: 'K', c: 'K', q: 'K', f: 'F', v: 'F', h: 'H',
      s: 'S', z: 'S', j: 'S', r: 'R', l: 'L', n: 'L', m: 'M' } as Record<string, string>)[c] ?? '';
    out += s;
  }
  return out;
}

const HAN = /\p{Script=Han}/u;

/** Each alternative sound string of `text`, or null when a character is unknown. */
/** soundKeys is pure and asked for the same words again and again (every
 *  sub-stretch of every term occurrence, every recording): remembered, up to
 *  KEY_CACHE_MAX strings, then forgotten all at once. */
const KEY_CACHE = new Map<string, readonly string[] | null>();
const KEY_CACHE_MAX = 20_000;

export function soundKeys(text: string): string[] | null {
  const hit = KEY_CACHE.get(text);
  if (hit !== undefined) return hit === null ? null : [...hit];
  const keys = computeSoundKeys(text);
  if (KEY_CACHE.size >= KEY_CACHE_MAX) KEY_CACHE.clear();
  KEY_CACHE.set(text, keys);
  return keys === null ? null : [...keys];
}

function computeSoundKeys(text: string): string[] | null {
  // Units in order: a Han character (with its readings) or a Latin/digit word.
  const units: string[][] = [];
  const t = text.normalize('NFKC').toLowerCase();
  const re = /\p{Script=Han}|[a-z0-9]+|[^\s\p{P}\p{S}]/gu;
  for (const m of t.matchAll(re)) {
    const u = m[0];
    if (HAN.test(u)) {
      const r = hanReadings(u);
      if (r === undefined) return null;
      units.push([...new Set(r.map(pinyinSounds))]);
    } else if (/^[a-z0-9]+$/u.test(u)) {
      units.push([latinSounds(u)]);
    } else {
      return null; // another script: not judged
    }
  }
  let keys = [''];
  for (const alts of units) {
    const next: string[] = [];
    for (const k of keys) for (const a of (keys.length * alts.length > MAX_READINGS_COMBOS ? alts.slice(0, 1) : alts)) next.push(k + a);
    keys = next;
  }
  return keys.map((k) => k.replace(/V+/gu, 'V').replace(/([PTKFHSRLMY])\1+/gu, '$1'));
}

const NEAR: ReadonlySet<string> = new Set(['FH', 'HF', 'LR', 'RL', 'KH', 'HK', 'YL', 'LY']);
const SAME: ReadonlySet<string> = new Set(['YR', 'RY']);
const WEAK = (c: string): boolean => c === 'V' || c === 'H' || c === 'Y' || c === 'W';
const weight = (c: string): number => (c === 'V' || c === 'Y' || c === 'W' ? 0.5 : 1);
const indel = (c: string): number => (WEAK(c) ? 0.5 : 1);
const sub = (a: string, b: string): number => (a === b || SAME.has(a + b) ? 0
  : NEAR.has(a + b) ? 0.5 : (a === 'V' || b === 'V') ? 1.5 : 1);

// A Chinese syllable cannot carry a consonant cluster, so a Latin word written
// in Han gets a vowel after every consonant (Rockstore -> 洛克斯托, l-o k-e
// s-i t-o). Dropping that vowel slot on the Han side costs 0.35 instead of 0.5
// when the other side is Latin; same-script comparisons are unchanged.
// Measured (R1, 2026-12-16): 洛克斯托 / Rockstore 0.33 -> 0.28; random Han
// n-grams of the R5 corpus against its Latin terms read as sound-alike 140 ->
// 181 of 58,560 pairs (0.24% -> 0.31%); R5 positives unchanged (28 of 32).
const EPENTHETIC = 0.35;

function keyDistance(a: string, b: string, aEpenthetic = false, bEpenthetic = false): number {
  const indelA = (c: string): number => (aEpenthetic && c === 'V' ? EPENTHETIC : indel(c));
  const indelB = (c: string): number => (bEpenthetic && c === 'V' ? EPENTHETIC : indel(c));
  // W is only ever pinyin's w- (English w is silent in these keys). Chinese
  // has no v and writes it with a w- syllable (Vercel -> 维塞尔, Vultr -> 沃尔特尔,
  // Volvo -> 沃尔沃): across scripts W and F are one sound.
  const cross = aEpenthetic || bEpenthetic;
  const subst = (x: string, y: string): number => (cross && (x + y === 'WF' || x + y === 'FW') ? 0 : sub(x, y));
  let prev = [0];
  for (let j = 1; j <= b.length; j++) prev[j] = prev[j - 1]! + indelB(b[j - 1]!);
  for (let i = 1; i <= a.length; i++) {
    const cur = [prev[0]! + indelA(a[i - 1]!)];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + indelA(a[i - 1]!), cur[j - 1]! + indelB(b[j - 1]!), prev[j - 1]! + subst(a[i - 1]!, b[j - 1]!));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

const consonants = (k: string): number => k.replace(/[VY]/gu, '').length;
const keyWeight = (k: string): number => [...k].reduce((n, c) => n + weight(c), 0);

/**
 * Normalised phonetic distance between `heard` and `term` (0 = same sound),
 * the smallest over the readings of any polyphonic Han character; null when
 * either side holds a character this module cannot read or is too short to
 * judge (fewer than two consonants).
 */
export function phoneticDistance(heard: string, term: string): number | null {
  const a = soundKeys(heard);
  const b = soundKeys(term);
  if (a === null || b === null) return null;
  // Digits are read as written, never as a sound: GPT 5 is not GPT-4.
  const digits = (s: string): string => s.normalize('NFKC').replace(/[^0-9]/gu, '');
  if (digits(heard) !== digits(term)) return 1;
  const hanOnly = (s: string): boolean => HAN.test(s) && !/[a-z]/iu.test(s);
  const latinOnly = (s: string): boolean => /[a-z]/iu.test(s) && !HAN.test(s);
  return keysDistance(a, b, hanOnly(heard) && latinOnly(term), hanOnly(term) && latinOnly(heard));
}

/**
 * The same distance from sound keys already made with [[soundKeys]], for a
 * caller that compares one side many times (polish-need-ear.ts keeps each
 * declared term's keys for a whole recording). It does NOT compare digits:
 * the caller keeps sides whose digits differ apart, as [[phoneticDistance]] does.
 * `aEp` / `bEp`: that side is Han-only and the other Latin-only, so a dropped
 * vowel slot on it costs EPENTHETIC (the caller knows the scripts, keys do not).
 */
export function keysDistance(a: readonly string[], b: readonly string[], aEp = false, bEp = false): number | null {
  let best: number | null = null;
  for (const x of a) {
    for (const y of b) {
      if (consonants(x) < 2 || consonants(y) < 2) continue;
      const d = keyDistance(x, y, aEp, bEp) / Math.max(keyWeight(x), keyWeight(y));
      if (best === null || d < best) best = d;
    }
  }
  return best;
}

/** Does `heard` sound like `term`? Spaces, case and punctuation are ignored. */
export function soundsLike(heard: string, term: string): boolean {
  const d = phoneticDistance(heard, term);
  // Inclusive, with room for float error (1.35 / 4.5 is 0.30000000000000004).
  return d !== null && d <= SOUND_ALIKE_MAX + 1e-9;
}

export interface SoundAlikeSpan {
  /** UTF-16 offsets into the text. */
  start: number;
  end: number;
  /** text.slice(start, end) */
  heard: string;
  /** The term it sounds like, as given. */
  term: string;
}

const MAX_SPAN_UNITS = 12;

/**
 * The stretches of `text` that sound like one of `terms`, without overlaps,
 * in text order. A stretch is whole units (a Han character, or a whole Latin
 * word with its inner spaces): never part of a word, never across punctuation.
 * A stretch that already contains the term as written (ignoring case and
 * spaces) is not reported. When two candidates overlap, the closer sound wins, then the
 * longer one. Cost grows with text length x terms x 12; meant for one
 * sentence, not a document.
 */
export function findSoundAlikeSpans(text: string, terms: readonly string[]): SoundAlikeSpan[] {
  const units: { start: number; end: number }[][] = [[]];
  for (const m of text.matchAll(/\p{Script=Han}|[\p{L}\p{N}]+|[\p{P}\p{S}]/gu)) {
    if (/^[\p{P}\p{S}]$/u.test(m[0])) { units.push([]); continue; }
    units[units.length - 1]!.push({ start: m.index, end: m.index + m[0].length });
  }
  const flat = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
  const found: (SoundAlikeSpan & { d: number })[] = [];
  for (const term0 of terms) {
    const term = term0.trim();
    const termKeys = soundKeys(term);
    if (term.length === 0 || termKeys === null) continue;
    const termWeight = Math.min(...termKeys.map(keyWeight));
    for (const run of units) {
      for (let i = 0; i < run.length; i++) {
        for (let j = i; j < run.length && j < i + MAX_SPAN_UNITS; j++) {
          const start = run[i]!.start;
          const end = run[j]!.end;
          const heard = text.slice(start, end);
          if (flat(heard).includes(flat(term))) continue;
          const hk = soundKeys(heard);
          if (hk === null) break;
          const w = Math.min(...hk.map(keyWeight));
          if (w > termWeight * 1.8) break;
          if (w < termWeight * 0.5) continue;
          const d = phoneticDistance(heard, term);
          if (d !== null && d <= SOUND_ALIKE_MAX) found.push({ start, end, heard, term: term0, d });
        }
      }
    }
  }
  found.sort((x, y) => (x.d - y.d) || ((y.end - y.start) - (x.end - x.start)) || (x.start - y.start));
  const taken: SoundAlikeSpan[] = [];
  for (const f of found) {
    if (taken.some((t) => f.start < t.end && t.start < f.end)) continue;
    taken.push({ start: f.start, end: f.end, heard: f.heard, term: f.term });
  }
  return taken.sort((x, y) => x.start - y.start);
}
