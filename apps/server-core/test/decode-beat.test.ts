// 06 §3.1 ⑧ (LANG-MATCH): what was said while the model loaded is written down in
// one go, and that can take a minute. The phone gives up after 15 s without a
// frame, says there is no transcript, and the text comes all the same.
//
// Real: the handler, bridge, orchestrator, stop watchdog and the built-in engine.
// Replaced: the native add-on, by one that takes its time.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const at = vi.hoisted(() => ({ model: null as unknown, checkMs: 0 }));
vi.mock('../src/stt/sherpa/model-resolve', async (orig) => ({
  ...(await orig<typeof import('../src/stt/sherpa/model-resolve')>()),
  resolveReadyModelForLanguage: () => new Promise((r) => { setTimeout(() => r(at.model), at.checkMs); }),
  resolveReadyPreviewForLanguage: async () => null,
}));
vi.mock('../src/stt/sherpa/model-word-list', () => ({ wordListState: async () => 'ok' }));

import { DECODE_BEAT_MS, DECODE_STALL_MS } from '../src/stt/decode-beat';
import { SherpaLocalEngine, type SherpaModule } from '../src/stt/engines/sherpa-local';
import { localFlushCapMs } from '../src/stt/flush-final';
import { catalogModelById, SENSE_VOICE_MODEL_ID } from '../src/stt/sherpa/model-catalog';
import { CHUNK_MS, harness, PHONE_PATIENCE_MS, say, START, statuses, textOf, voiced, type Frame } from './fixtures/local-press';

const WHISPER = 'sherpa-onnx-whisper-turbo';
const LOAD_MS = 40_000;
type Decode = (audioMs: number, nth: number) => Promise<void>;
const wait = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
const errorsOf = (frames: Frame[]): Frame[] => frames.filter((f) => f.event === 'stt:error');

/** The add-on, with a load and decodes that take their time. */
function addon(loadMs: number, decode: Decode): () => SherpaModule {
  let nth = 0;
  return () => ({ OfflineRecognizer: class {
    static async createAsync(): Promise<unknown> {
      await wait(loadMs);
      return {
        createStream: () => { const s = { ms: 0, acceptWaveform: (w: { samples: Float32Array }) => { s.ms = w.samples.length / 16; } }; return s; },
        decode: () => {}, decodeAsync: (s: { ms: number }) => decode(s.ms, nth += 1), getResult: (s: { ms: number }) => ({ text: `${s.ms}` }),
      };
    }
  } as never });
}

/** A press of [speechMs], all of it said before the model is ready. */
async function pressed(modelId: string, speechMs: number, decode: Decode): Promise<{ frames: Frame[]; released: number; ready: number }> {
  at.model = { row: catalogModelById(modelId)!, dir: `/beat/${modelId}/${Math.random()}` };
  at.checkMs = Math.max(0, speechMs + 1_000 - LOAD_MS);
  const h = harness(() => new SherpaLocalEngine({ id: 'sherpa-local', language: 'en', sample_rate: 16_000 }, { loadAddon: addon(LOAD_MS, decode) }));
  await say(h.mob, speechMs / CHUNK_MS);
  const released = Date.now();
  await vi.advanceTimersByTimeAsync(400_000);
  const ready = statuses(h.frames).find((f) => f.payload.status === 'ready');
  expect(ready, 'the model came in').toBeDefined();
  return { frames: h.frames, released, ready: ready!.at };
}
/** The longest the phone hears nothing, from the release to the answer. Every
 *  `stt:` frame starts its clock again (ptt_inbound.dart `onSttActivity`). */
function longestSilence(frames: Frame[], from: number, until: number): number {
  const times = [from, ...frames.filter((f) => f.event.startsWith('stt:')).map((f) => f.at).filter((t) => t > from && t <= until), until];
  return Math.max(...times.slice(1).map((t, i) => t - times[i]!));
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('while what was said during the load is written down', () => {
  it.each([
    // The measured speed of the pack, and a computer half as fast (flush-final.ts).
    [WHISPER, 20_000, 0.57], [WHISPER, 44_000, 0.57], [WHISPER, 90_000, 0.57], [WHISPER, 150_000, 0.57], [WHISPER, 150_000, 1.2],
    // Not cut into pieces: one long decode is just as silent.
    [SENSE_VOICE_MODEL_ID, 150_000, 0.3],
  ])('%s, %i ms said, %f s of work per second: the phone never waits too long', async (model, speechMs, speed) => {
    const { frames, released, ready } = await pressed(model, speechMs, (ms) => wait(ms * speed));
    const finals = frames.filter((f) => f.event === 'stt:final' && f.payload.text !== '');
    expect(finals).toHaveLength(1);
    expect(finals[0]!.payload.text!.split(' ').reduce((sum, n) => sum + Number(n), 0), 'all of it').toBe(speechMs);
    expect(finals[0]!.at - ready, 'control: the work itself takes its time').toBeGreaterThan(speechMs * speed - 10);
    expect(longestSilence(frames, released, finals[0]!.at)).toBeLessThan(PHONE_PATIENCE_MS);
    expect(errorsOf(frames)).toEqual([]);
    const seen = statuses(frames);
    const after = seen.slice(seen.findIndex((f) => f.payload.status === 'ready'));
    expect(new Set(after.map((f) => f.payload.status)), 'not "loading": it is loaded').toEqual(new Set(['ready']));
    expect(after.at(-1)!.at, 'over when the text is out').toBeLessThanOrEqual(finals[0]!.at);
  });

  it('a piece that never comes back: the beat ends, so the phone can give up, and the timeout is said', async () => {
    const done = 20_000;
    const { frames, ready } = await pressed(WHISPER, 90_000, (_ms, nth) => (nth === 1 ? wait(done) : new Promise(() => {})));
    const last = statuses(frames).at(-1)!;
    expect(last.at - ready, 'control: it went on past the first piece').toBeGreaterThan(done + PHONE_PATIENCE_MS);
    expect(last.at - ready).toBeLessThanOrEqual(done + DECODE_STALL_MS + DECODE_BEAT_MS);
    expect(errorsOf(frames)[0]!.payload).toMatchObject({ code: 'STT_ENGINE_TIMEOUT', retryable: false });
    expect(errorsOf(frames)[0]!.at - ready).toBe(localFlushCapMs(90_000));
    expect(textOf(frames).join('')).toBe('');
  });

  // 44 s on a model that is ready are two parts, each with its own wait for the
  // engine: the error of the first is said, then the second is asked for.
  it('an engine that hangs on the first of two parts: nothing says "still at it" after the error', async () => {
    at.model = { row: catalogModelById(WHISPER)!, dir: `/beat/hung/${Math.random()}` };
    at.checkMs = 0;
    const asked: number[] = [];
    const h = harness(() => new SherpaLocalEngine({ id: 'sherpa-local', language: 'en', sample_rate: 16_000 }, { loadAddon: addon(100, (ms) => { asked.push(ms); return new Promise(() => {}); }) }));
    await say(h.mob, 44_000 / CHUNK_MS);
    const released = Date.now();
    await vi.advanceTimersByTimeAsync(400_000);
    const failed = errorsOf(h.frames)[0]!;
    expect(failed.payload).toMatchObject({ code: 'STT_ENGINE_TIMEOUT', retryable: false });
    expect(asked.length, 'control: both parts were asked for').toBe(2);
    expect(statuses(h.frames).filter((f) => f.at > released && f.at <= failed.at).length, 'control: the beat ran').toBeGreaterThan(2);
    expect(statuses(h.frames).filter((f) => f.at > failed.at).map((f) => f.at - failed.at)).toEqual([]);
    expect(new Set(errorsOf(h.frames).map((f) => f.payload.code)), 'and no second reason').toEqual(new Set(['STT_ENGINE_TIMEOUT']));
    expect(textOf(h.frames).join('')).toBe('');
  });

  it('a decode that fails: nothing says "still at it" after the error', async () => {
    const { frames, ready } = await pressed(WHISPER, 90_000, async (_ms, nth) => { await wait(12_000); if (nth === 2) throw new Error('native'); });
    const failed = errorsOf(frames)[0]!;
    expect(failed.at - ready).toBe(24_000);
    expect(statuses(frames).filter((f) => f.at > ready && f.at <= failed.at).length, 'control: the beat ran').toBeGreaterThan(2);
    expect(statuses(frames).filter((f) => f.at > failed.at)).toEqual([]);
  });

  it('somebody who goes on speaking: it ends with each part that is written down', async () => {
    at.model = { row: catalogModelById(WHISPER)!, dir: `/beat/held/${Math.random()}` };
    at.checkMs = 0;
    const parts: number[] = []; // when each was done
    const h = harness(() => new SherpaLocalEngine({ id: 'sherpa-local', language: 'en', sample_rate: 16_000 }, { loadAddon: addon(100, async (ms) => { await wait(ms * 0.3); parts.push(Date.now()); }) }));
    h.mob.fire('audio:start', START, () => {});
    for (let seq = 0; seq < 100_000 / CHUNK_MS; seq += 1) {
      h.mob.fire('audio:chunk', { seq, data_b64: voiced(seq), ts_ms: seq * CHUNK_MS });
      await vi.advanceTimersByTimeAsync(CHUNK_MS);
    }
    const [first, ...beats] = statuses(h.frames).filter((f) => f.payload.status === 'ready').map((f) => f.at);
    expect(first).toBeDefined();
    expect(parts.length, 'control: parts were written down while speaking').toBeGreaterThan(1);
    expect(beats.length, 'control: and the beat ran').toBeGreaterThan(0);
    // 30 s of sound take 9 s here, so every beat has its part within that time.
    for (const b of beats) expect(parts.some((p) => p >= b && p - b < 9_000), `a beat at ${b - first!} ms`).toBe(true);
  });
});
