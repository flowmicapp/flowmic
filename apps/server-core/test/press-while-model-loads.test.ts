// 06 §3.1 ⑦ (LANG-MATCH step 2): the packs we now suggest take up to a quarter
// of a minute to load, more on a slow computer. A press in that time must not
// lose words, must not end in success with nothing, and the phone must keep
// hearing that we are at it.
//
// Real: audio.handler, SttSessionBridge, the orchestrator, the stop watchdog.
// Replaced: the engine, by one whose open() takes as long as the case says.

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SttEngineId } from '@flowmic/protocol';
import type { EngineOpenOptions, EngineState, OpenPhase, SttEngine } from '../src/stt/engines/base';
import { LOCAL_MODEL_CHECK_TIMEOUT_MS, LOCAL_MODEL_ENGINE_SPAWN_TIMEOUT_MS } from '../src/stt/orchestrator-types';
import { AUDIO_STOP_FINISH_WATCHDOG_MS } from '../src/socket/handlers/audio.handler';
import { CHUNK_BYTES, CHUNK_MS, PHONE_PATIENCE_MS, START, harness as press, say, statuses, textOf, voiced, type Frame } from './fixtures/local-press';

/** Goes through `steps` (a number is one load), then transcribes: its "words" are
 *  the bytes it was given. */
type Step = readonly [OpenPhase, number];
class LoadingEngine extends EventEmitter implements SttEngine {
  private _state: EngineState = 'closed';
  heard = 0;
  constructor(private readonly steps: number | readonly Step[], readonly id: SttEngineId = 'sherpa-local') { super(); }
  get state(): EngineState { return this._state; }
  async open(opts: EngineOpenOptions = {}): Promise<void> {
    const wait = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
    if (typeof this.steps === 'number') await wait(this.steps);
    else for (const [phase, ms] of this.steps) { opts.onPhase?.(phase); await wait(ms); }
    this._state = 'open';
  }
  push(chunk: Buffer): void { this.heard += chunk.length; }
  async flush(): Promise<void> {
    if (this._state !== 'open' || this.heard === 0) return;
    this.emit('final', { kind: 'final', text: `heard ${this.heard}`, confidence: 1, language: 'de', duration_ms: 1 });
    this.heard = 0;
  }
  async close(): Promise<void> { this._state = 'closed'; }
}

const harness = (steps: number | readonly Step[]): ReturnType<typeof press> => press(() => new LoadingEngine(steps));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('pressed, spoken and released while the model is still loading', () => {
  it.each([13_000, 40_000, 58_000])('a load of %i ms: every word is in the transcript', async (loadMs) => {
    const h = harness(loadMs);
    await say(h.mob, 10); // two seconds of speech
    await vi.advanceTimersByTimeAsync(loadMs - 2_000 - 1);
    expect(h.isDisposed(), 'nobody gives up while the model loads').toBe(false);
    expect(textOf(h.frames), 'and nobody says it is done').toEqual([]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(textOf(h.frames).join(' ')).toBe(`heard ${10 * CHUNK_BYTES}`);
    expect(h.isDisposed()).toBe(true);
  });

  it('the phone hears "loading" often enough not to give up, and nothing of it after "ready"', async () => {
    const h = harness(40_000);
    await say(h.mob, 10);
    await vi.advanceTimersByTimeAsync(60_000);
    const seen = statuses(h.frames);
    const loading = seen.filter((f) => f.payload.status === 'loading');
    const ready = seen.find((f) => f.payload.status === 'ready')!;
    expect(loading.length).toBeGreaterThan(2);
    const times = [...loading.map((f) => f.at), ready.at];
    for (let i = 1; i < times.length; i += 1) expect(times[i]! - times[i - 1]!).toBeLessThan(PHONE_PATIENCE_MS);
    expect(seen.at(-1)).toBe(ready);
  });

  it.each([
    ['the model comes in at 7 s', 7_000, 'ready'],
    ['the model never comes in', 10 * LOCAL_MODEL_ENGINE_SPAWN_TIMEOUT_MS, 'failed'],
  ])('somebody who goes on speaking hears no "loading" after the answer: %s', async (_name, loadMs, answer) => {
    // Held past the answer: a release ends the session, and a beat that went
    // on would then be lost for that reason and not for ours.
    const h = harness(loadMs);
    h.mob.fire('audio:start', START, () => {});
    for (let seq = 0; seq < (LOCAL_MODEL_ENGINE_SPAWN_TIMEOUT_MS + 20_000) / CHUNK_MS; seq += 1) {
      h.mob.fire('audio:chunk', { seq, data_b64: voiced(seq), ts_ms: seq * CHUNK_MS });
      await vi.advanceTimersByTimeAsync(CHUNK_MS);
    }
    const heard = statuses(h.frames).map((f) => f.payload.status);
    expect(heard.filter((s) => s === 'loading').length, 'the beat ran').toBeGreaterThan(1);
    expect(heard.at(-1)).toBe(answer);
  });

  it('a load that never ends is a failure that is said, not silence and not success', async () => {
    const h = harness(10 * LOCAL_MODEL_ENGINE_SPAWN_TIMEOUT_MS);
    await say(h.mob, 10);
    await vi.advanceTimersByTimeAsync(LOCAL_MODEL_ENGINE_SPAWN_TIMEOUT_MS + 30_000);
    expect(textOf(h.frames).join('')).toBe('');
    const seen = statuses(h.frames);
    expect(seen.at(-1)!.payload.status, 'the last word is the failure').toBe('failed');
    expect(h.frames.some((f) => f.event === 'stt:error')).toBe(true);
    expect(h.isDisposed()).toBe(true);
  });
});

it.each([
  ['a service that does not answer gets the time it always had', 'soniox', true],
  ['a model that loads gets more', 'sherpa-local', false],
] as const)('%s after the release', async (_name, id, givenUp) => {
  const h = press(() => new LoadingEngine(10 * LOCAL_MODEL_ENGINE_SPAWN_TIMEOUT_MS, id));
  await say(h.mob, 10);
  await vi.advanceTimersByTimeAsync(AUDIO_STOP_FINISH_WATCHDOG_MS + 1_000);
  expect(h.isDisposed()).toBe(givenUp);
});

// 06 §3.1 ⑧: the check of the files and the load have a limit each.
const CHECK = LOCAL_MODEL_CHECK_TIMEOUT_MS;
const LOAD = LOCAL_MODEL_ENGINE_SPAWN_TIMEOUT_MS;
const never = 10 * (CHECK + LOAD);
const errorsOf = (frames: Frame[]): Frame[] => frames.filter((f) => f.event === 'stt:error');
/** The longest the phone hears nothing about the engine, from [from] to the last such frame. */
function longestSilence(frames: Frame[], from: number): number {
  const at = [from, ...statuses(frames).map((f) => f.at)];
  return Math.max(...at.slice(1).map((t, i) => t - at[i]!));
}

describe('the model\'s files are checked first, and that has its own limit', () => {
  it.each([
    ['a check longer than the load may take', [['check', LOAD + 20_000], ['load', 20_000]]],
    ['both just inside their limits', [['check', CHECK - 1_000], ['load', LOAD - 1_000]]],
    ['the first model does not load and the next one does', [['check', 40_000], ['load', 20_000], ['check', 40_000], ['load', 20_000]]],
  ] as const)('released early: %s, and every word is there', async (_name, steps) => {
    const h = harness(steps as readonly Step[]);
    const from = Date.now();
    await say(h.mob, 10);
    const total = steps.reduce((sum, [, ms]) => sum + ms, 0);
    await vi.advanceTimersByTimeAsync(total - 2_000 - 1);
    expect(h.isDisposed(), 'nobody gives up meanwhile').toBe(false);
    expect(errorsOf(h.frames)).toEqual([]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(textOf(h.frames).join(' ')).toBe(`heard ${10 * CHUNK_BYTES}`);
    expect(longestSilence(h.frames, from)).toBeLessThan(PHONE_PATIENCE_MS);
  });

  it('somebody who speaks through the longest wait there can be loses nothing of it', async () => {
    const h = harness([['check', CHECK - 1_000], ['load', LOAD - 1_000]]);
    const chunks = (CHECK + LOAD) / CHUNK_MS;
    await say(h.mob, chunks);
    await vi.advanceTimersByTimeAsync(5_000);
    const heard = textOf(h.frames).reduce((sum, t) => sum + Number(/\d+/.exec(t)?.[0] ?? 0), 0);
    expect(heard).toBe(chunks * CHUNK_BYTES);
    expect(errorsOf(h.frames)).toEqual([]);
  });

  it.each([
    ['the check never ends', [['check', never]], CHECK],
    ['the load never ends', [['check', 50_000], ['load', never]], 50_000 + LOAD],
    ['one model after the other: the checks count together', [['check', CHECK - 10_000], ['load', 5_000], ['check', never]], CHECK + 5_000],
    ['one model after the other: the loads count together', [['check', 5_000], ['load', LOAD - 10_000], ['check', 5_000], ['load', never]], LOAD + 10_000],
  ] as const)('%s: the phone is told, at the limit and not before', async (_name, steps, limit) => {
    const h = harness(steps as readonly Step[]);
    const from = Date.now();
    await say(h.mob, 10);
    await vi.advanceTimersByTimeAsync(limit - 2_000 - 1);
    expect(errorsOf(h.frames), 'not before').toEqual([]);
    expect(statuses(h.frames).at(-1)!.payload.status).toBe('loading');
    await vi.advanceTimersByTimeAsync(2);
    // The first one is what the phone shows: it ends the wait, and what follows
    // it (nothing reached an engine) finds nobody waiting any more.
    // Not STT_NETWORK_DROP: there is no connection here that could have dropped.
    expect(errorsOf(h.frames)[0]!.payload).toMatchObject({ code: 'STT_ENGINE_TIMEOUT', retryable: false });
    expect(statuses(h.frames).at(-1)!.payload.status).toBe('failed');
    expect(longestSilence(h.frames, from)).toBeLessThan(PHONE_PATIENCE_MS);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(statuses(h.frames).at(-1)!.payload.status, 'and nothing says "loading" after that').toBe('failed');
    expect(textOf(h.frames).join('')).toBe('');
  });
});
