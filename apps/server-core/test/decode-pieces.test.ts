// 06 §3.1 ⑧ (LANG-MATCH): what was said while a Whisper model was checked and
// loaded can be minutes long, and Whisper writes down 30 seconds of it.

import { describe, expect, it, vi } from 'vitest';

const at = vi.hoisted(() => ({ model: null as unknown }));
vi.mock('../src/stt/sherpa/model-resolve', async (orig) => ({
  ...(await orig<typeof import('../src/stt/sherpa/model-resolve')>()),
  resolveReadyModelForLanguage: async () => at.model,
  resolveReadyPreviewForLanguage: async () => null,
}));
vi.mock('../src/stt/sherpa/model-word-list', () => ({ wordListState: async () => 'ok' }));

import type { FinalResult } from '../src/stt/engines/base';
import { SherpaLocalEngine, SILENCE_PEAK_ABS_FLOOR, utterancePeakAbs, type SherpaModule } from '../src/stt/engines/sherpa-local';
import { decodePieces, joinPieces, SHORTEST_SILENT_PIECE_MS, SPEECH_RISE, speechRise } from '../src/stt/sherpa/decode-pieces';
import { log } from '../src/log';
import { WHISPER_MAX_DECODE_AUDIO_MS } from '../src/stt/sherpa/loader-config';
import { catalogModelById, SENSE_VOICE_MODEL_ID } from '../src/stt/sherpa/model-catalog';
import { PCM_BYTES_PER_MS } from '../src/stt/tuning-env';

const MAX = WHISPER_MAX_DECODE_AUDIO_MS;
/** Speech of [ms], quiet for 400 ms from each of [pauses]. */
function speech(ms: number, pauses: number[] = []): Buffer {
  const b = Buffer.alloc(ms * PCM_BYTES_PER_MS);
  for (let i = 0; i < b.length; i += 2) {
    const t = i / PCM_BYTES_PER_MS;
    b.writeInt16LE(pauses.some((p) => t >= p && t < p + 400) ? 0 : (i % 8 < 4 ? 8_000 : -8_000), i);
  }
  return b;
}
const ms = (b: Buffer): number => b.length / PCM_BYTES_PER_MS;

describe('a long wave in pieces the model can take', () => {
  it('no limit, or short enough: it stays whole', () => {
    const pcm = speech(MAX);
    const whole = decodePieces(pcm, MAX);
    expect(whole).toHaveLength(1);
    // Not toEqual: vitest walks a buffer byte by byte, seconds for one of this size.
    expect(whole[0]!.equals(pcm)).toBe(true);
    const long = speech(MAX + 5_000);
    expect(decodePieces(long, undefined)).toHaveLength(1);
  });

  it('nothing is left out, nothing is there twice, no piece is too long', () => {
    const pcm = speech(180_000);
    const pieces = decodePieces(pcm, MAX);
    expect(pieces.length).toBeGreaterThanOrEqual(6);
    expect(Buffer.concat(pieces).equals(pcm)).toBe(true);
    for (const p of pieces) expect(ms(p)).toBeLessThanOrEqual(MAX);
  });

  it('cuts in the pause, not in a word', () => {
    const [first] = decodePieces(speech(50_000, [23_000]), MAX);
    expect(ms(first!)).toBeGreaterThan(23_000);
    expect(ms(first!)).toBeLessThan(23_400);
  });

  it('the texts are joined the way the language is written', () => {
    expect(joinPieces(['für', ' über alles.', '', 'Ende'])).toBe('für über alles. Ende');
    expect(joinPieces(['明天下午', '三点'])).toBe('明天下午三点');
    expect(joinPieces(['내일', '오후'])).toBe('내일 오후');
  });
});

describe('the engine', () => {
  /** Writes down how many milliseconds it was given. */
  async function transcript(modelId: string, audio: number | Buffer): Promise<string> {
    at.model = { row: catalogModelById(modelId)!, dir: `/pieces/${modelId}` };
    const loadAddon = (): SherpaModule => ({ OfflineRecognizer: class {
      static async createAsync(): Promise<unknown> {
        return {
          createStream: () => { const s = { n: 0, acceptWaveform: (w: { samples: Float32Array }) => { s.n = w.samples.length / 16; } }; return s; },
          decode: () => {}, decodeAsync: async () => {}, getResult: (s: { n: number }) => ({ text: `${s.n}` }),
        };
      }
    } as never });
    const e = new SherpaLocalEngine({ id: 'sherpa-local', language: 'en', sample_rate: 16_000 }, { loadAddon });
    const finals: FinalResult[] = [];
    e.on('final', (f: FinalResult) => finals.push(f));
    await e.open();
    e.push(typeof audio === 'number' ? speech(audio) : audio);
    await e.flush();
    await e.close();
    expect(finals).toHaveLength(1);
    return finals[0]!.text;
  }

  it('Whisper is given all of it, never more than it takes at once', async () => {
    const given = (await transcript('sherpa-onnx-whisper-turbo', 70_000)).split(' ').map(Number);
    expect(given.reduce((a, b) => a + b, 0)).toBe(70_000);
    expect(Math.max(...given)).toBeLessThanOrEqual(MAX);
  });

  it('a model without that limit still hears it in one go', async () => {
    expect(await transcript(SENSE_VOICE_MODEL_ID, 70_000)).toBe('70000');
  });

  // A model writes words for silence, and the check of the whole recording does
  // not see a silent piece next to a spoken one.
  const SECOND = 1_000 * PCM_BYTES_PER_MS;
  const spoken = (): Buffer => speech(30_000);
  /** The even sound of a room, as loud as the level the models were seen to make words of. */
  function room(ms: number, level: number): Buffer {
    const b = Buffer.alloc(ms * PCM_BYTES_PER_MS);
    let x = 12_345;
    for (let i = 0; i < b.length; i += 2) { x = (x * 1_103_515_245 + 12_345) % 2_147_483_648; b.writeInt16LE(Math.round((x / 2_147_483_648 * 2 - 1) * level), i); }
    return b;
  }
  /** Quieter than what counts as silence, but coming and going like syllables. */
  function quietVoice(ms: number): Buffer {
    const b = room(ms, 20);
    for (let i = 0; i < b.length; i += 2) if (Math.floor(i / (SECOND / 4)) % 3 !== 0) b.writeInt16LE(Math.round(180 * Math.sin(i / 11)), i);
    return b;
  }

  it.each([['nothing at all', Buffer.alloc(80 * SECOND)], ['the sound of a room', room(80_000, 320)]])(
    'a silent piece is not given to the model: %s', async (_name, silence) => {
      const given = (await transcript('sherpa-onnx-whisper-turbo', Buffer.concat([spoken(), silence, spoken()]))).split(' ').map(Number);
      expect(given.length, 'control: the spoken pieces are').toBeGreaterThanOrEqual(2);
      const sum = given.reduce((a, b) => a + b, 0);
      expect(sum).toBeGreaterThanOrEqual(60_000);
      expect(sum, 'of 140 seconds, 80 of them silent').toBeLessThan(110_000);
    });

  it('a quiet voice is', async () => {
    const quiet = quietVoice(80_000);
    expect(utterancePeakAbs(quiet), 'control: below the level of the check').toBeLessThan(SILENCE_PEAK_ABS_FLOOR);
    const given = (await transcript('sherpa-onnx-whisper-turbo', Buffer.concat([spoken(), quiet, spoken()]))).split(' ').map(Number);
    expect(given.reduce((a, b) => a + b, 0)).toBe(140_000);
    expect(speechRise(quiet)).toBeGreaterThanOrEqual(SPEECH_RISE);
    expect(speechRise(Buffer.alloc(10))).toBe(0);
  });

  // The quiet end of a sentence has no pause in it, so it looks as even as a room.
  it('a short piece always is, however even it sounds', async () => {
    const end = room(4_000, 320);
    const whole = Buffer.concat([speech(27_000), end]);
    const last = decodePieces(whole, MAX).at(-1)!;
    expect(last.length / PCM_BYTES_PER_MS, 'control: the end is a piece of its own').toBeLessThan(SHORTEST_SILENT_PIECE_MS);
    expect(utterancePeakAbs(last), 'control: and quiet').toBeLessThan(SILENCE_PEAK_ABS_FLOOR);
    expect(speechRise(last), 'control: and even').toBeLessThan(SPEECH_RISE);
    const given = (await transcript('sherpa-onnx-whisper-turbo', whole)).split(' ').map(Number);
    expect(given.reduce((a, b) => a + b, 0)).toBe(31_000);
  });

  it('what is left out is in the log, in numbers only', async () => {
    const lines = vi.spyOn(log, 'info');
    try {
      const given = (await transcript('sherpa-onnx-whisper-turbo', Buffer.concat([spoken(), room(80_000, 320), spoken()]))).split(' ').map(Number);
      const left = lines.mock.calls.filter(([m]) => m.includes('left out')).map(([, f]) => f as Record<string, number>);
      expect(left.length).toBeGreaterThan(0);
      for (const f of left) {
        expect(Object.keys(f).sort()).toEqual(['at_ms', 'peak_abs', 'piece', 'piece_ms', 'pieces', 'rise']);
        expect(Object.values(f).every((v) => typeof v === 'number')).toBe(true);
        expect(f.at_ms).toBeGreaterThanOrEqual(25_000);
        expect(f.at_ms! + f.piece_ms!).toBeLessThanOrEqual(115_000);
        expect(f.peak_abs).toBeGreaterThan(300);
        expect(f.peak_abs).toBeLessThanOrEqual(320);
        expect(f.rise).toBeGreaterThan(0);
        expect(f.rise).toBeLessThan(SPEECH_RISE);
      }
      expect(left.reduce((n, f) => n + f.piece_ms!, 0) + given.reduce((a, b) => a + b, 0), 'nothing is missing without a line').toBe(140_000);
    } finally { lines.mockRestore(); }
  });
});
