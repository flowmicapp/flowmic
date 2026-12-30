// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §3.1 ⑧ (LANG-MATCH)
//
// A Whisper model writes down the first 30 seconds of what it is given and drops
// the rest without saying so (loader-config.ts `maxDecodeAudioMsFor`). A leg is
// normally ended before that (segment-boundary.ts `legAudioBudgetMs`), but what
// was said while the model was being checked and loaded arrives in one go and
// can be minutes long. So it is decoded in pieces, cut where it is quietest.

import { PCM_BYTES_PER_MS } from '../tuning-env';

/** How far back from the longest allowed piece the cut may move to find a pause. */
const LOOK_BACK_MS = 10_000;
const WINDOW_MS = 200;

/** [pcm] (16 kHz s16le mono) in pieces of at most [maxMs]; nothing is left out
 *  and nothing is in two pieces. No limit, or short enough: one piece. */
export function decodePieces(pcm: Buffer, maxMs: number | undefined): Buffer[] {
  if (maxMs === undefined) return [pcm];
  const max = maxMs * PCM_BYTES_PER_MS;
  const pieces: Buffer[] = [];
  let from = 0;
  while (pcm.length - from > max) {
    const cut = quietestCut(pcm, from + max - Math.min(LOOK_BACK_MS, maxMs / 2) * PCM_BYTES_PER_MS, from + max);
    pieces.push(pcm.subarray(from, cut));
    from = cut;
  }
  pieces.push(pcm.subarray(from));
  return pieces;
}

/** The middle of the quietest 200 ms between the two byte offsets. */
function quietestCut(pcm: Buffer, from: number, to: number): number {
  const window = WINDOW_MS * PCM_BYTES_PER_MS;
  let best = to - window / 2;
  let least = Infinity;
  for (let at = from; at + window <= to; at += window / 2) {
    let sum = 0;
    for (let i = at; i < at + window; i += 2) sum += Math.abs(pcm.readInt16LE(i));
    if (sum < least) { least = sum; best = at + window / 2; }
  }
  return best;
}

/** A quiet voice can stay below the level that counts as silence (real
 *  recordings with a peak of 185 are transcribed right), but it comes and goes,
 *  and the sound of a room does not. How far the loudest 100 ms stand out from the
 *  quiet ones: under [SPEECH_RISE] nobody speaks. [ROOM_RMS] keeps a digital
 *  zero from making a hiss stand out. */
export function speechRise(pcm: Buffer): number {
  const frame = 100 * PCM_BYTES_PER_MS;
  const levels: number[] = [];
  for (let at = 0; at + frame <= pcm.length; at += frame) {
    let sum = 0;
    let squares = 0;
    for (let i = at; i < at + frame; i += 2) { const v = pcm.readInt16LE(i); sum += v; squares += v * v; }
    const n = frame / 2;
    levels.push(Math.sqrt(Math.max(0, squares / n - (sum / n) ** 2)));
  }
  if (levels.length === 0) return 0;
  levels.sort((a, b) => a - b);
  return levels.at(-1)! / Math.max(ROOM_RMS, levels[Math.floor(levels.length / 10)]!);
}
export const SPEECH_RISE = 3;
/** A shorter piece always goes to the model: the end of a sentence is too short
 *  to have a pause in it, and without one a quiet voice looks like a room. */
export const SHORTEST_SILENT_PIECE_MS = 5_000;
const ROOM_RMS = 8;

/** Scripts written without spaces between words. */
const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef]/u;

export function joinPieces(texts: readonly string[]): string {
  let out = '';
  for (const raw of texts) {
    const text = raw.trim();
    if (text === '') continue;
    const glue = out === '' || NO_SPACES.test(out.slice(-1)) || NO_SPACES.test(text.slice(0, 1)) ? '' : ' ';
    out += glue + text;
  }
  return out;
}
