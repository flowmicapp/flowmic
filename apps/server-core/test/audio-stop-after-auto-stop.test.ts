// `audio:stop` arriving while the relay's own ending of the same recording is still
// waiting for the speech engine.
//
// SPEC-REF:
//   docs/rebuild/15-TRANSCRIPTION-FINALS.md §2.0-d, block 2026-12-24
//   src/stt/orchestrator-terminal.ts `stopRecording` / `handleAutoStop`
//   src/socket/handlers/audio.handler.ts `audio:stop` (`finish()`, then `dispose()`)
//
// A ceiling (minutes used up, or the length limit of one recording) makes the relay
// close the recording itself: `audio:auto-stopped`, a last flush, the closing final.
// Two clients send `audio:stop` into that flush: the web page always (it answers
// `audio:auto-stopped` with one), and the phone app when the finger comes up before
// that frame has reached it. `finish()` used to return at once and the session was
// torn down under the flush: no final, no error, nothing.
//
// Real audio handler, real bridge, real orchestrator, real AudioSession, one fake
// clock. Only the engine is a stand-in, so that its answer takes a known time.

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Socket } from 'socket.io';
import type { SttEngineId } from '@flowmic/protocol';
import { RoomStore } from '../src/room/store';
import { registerAudioHandlers, type AudioHandlerDeps } from '../src/socket/handlers/audio.handler';
import { AudioSessionRegistry } from '../src/engine/audio-registry';
import { SttSessionBridge } from '../src/engine/stt-session';
import type { SttSessionDeps } from '../src/engine/stt-session-deps';
import { SttEngineOrchestrator } from '../src/stt/orchestrator-core';
import type { AudioSession } from '../src/stt/audio/session';
import type { SttEngine, EngineState } from '../src/stt/engines/base';
import type { QuotaGuard } from '../src/billing/quota-guard';
import type { UsageTracker } from '../src/billing/usage-tracker';
import type { LlmEvent } from '../src/compose/llm';

const START = { sample_rate: 16000, channels: 1, encoding: 'pcm_s16le', mode: 'realtime', source_lang: 'en' };
const CHUNK_MS = 200;
const CEILING_MS = 3_000;
const ANSWER_MS = 600;
const SENTENCE = 'the last sentence of the recording';

interface Frame { event: string; payload: Record<string, unknown>; at: number }

class FakeSocket {
  data: { auth?: unknown; roomUuid?: string } = {};
  private readonly handlers = new Map<string, (payload: unknown, ack?: unknown) => void>();
  constructor(readonly id: string) {}
  on(event: string, cb: (payload: unknown, ack?: unknown) => void): this { this.handlers.set(event, cb); return this; }
  emit(): boolean { return true; }
  fire(event: string, payload?: unknown): void { this.handlers.get(event)?.(payload, () => undefined); }
}

type Answer = 'words' | 'nothing' | 'error';

/** Answers its flush ANSWER_MS later, or never ('nothing'), or with a failure. */
class SlowLeg extends EventEmitter implements SttEngine {
  readonly id: SttEngineId = 'soniox';
  private _state: EngineState = 'closed';
  flushes = 0;
  constructor(private readonly answer: Answer) { super(); }
  get state(): EngineState { return this._state; }
  async open(): Promise<void> { this._state = 'open'; }
  push(): void { /* heard */ }
  flush(): Promise<void> {
    this.flushes += 1;
    return new Promise<void>((resolve) => {
      if (this.answer === 'nothing') return;
      setTimeout(() => {
        if (this._state !== 'open') return;
        if (this.answer === 'error') this.emit('error', Object.assign(new Error('refused'), { code: 'STT_ENGINE_TIMEOUT' }));
        else this.emit('final', { kind: 'final', text: SENTENCE, confidence: 0.9, language: 'en', duration_ms: CEILING_MS });
        resolve();
      }, ANSWER_MS);
    });
  }
  async close(): Promise<void> { this._state = 'closed'; }
}

type Ceiling = 'quota_budget' | 'session_cap' | null;

function harness(ceiling: Ceiling, answer: Answer = 'words', extra: Partial<SttSessionDeps> = {}) {
  const store = new RoomStore<FakeSocket>();
  store.joinPc('room-1', new FakeSocket('pc'));
  const guard: QuotaGuard = { ensureQuota() {}, remainingSttMs: () => Infinity, continuousCapMs: () => Infinity };
  const usage: UsageTracker = { recordSttUsage() {}, recordLlmUsage() {}, recordQuotaRefusal() {} };
  const frames: Frame[] = [];
  const legs: SlowLeg[] = [];
  const bills: unknown[][] = [];
  let disposed = 0;
  let onAutoStopped: () => void = () => undefined;
  const sttFactory = (): unknown => {
    const bridge = new SttSessionBridge({
      build: (session: AudioSession) => {
        if (ceiling === 'quota_budget') session.setQuotaBudgetMs(CEILING_MS);
        if (ceiling === 'session_cap') session.setSessionCapMs(CEILING_MS);
        return {
          orchestrator: new SttEngineOrchestrator(session, () => { const l = new SlowLeg(answer); legs.push(l); return l; }, {}),
          isByok: false, gated: false,
        };
      },
      emitter: { emit: (event: string, payload: unknown) => {
        if (event === 'stt:level') return;
        frames.push({ event, payload: payload as Record<string, unknown>, at: Date.now() });
        if (event === 'audio:auto-stopped') onAutoStopped();
      } },
      userId: 'u1', mode: 'realtime', sourceLang: 'en',
      onComplete: (...args: unknown[]) => { bills.push(args); },
      ...extra,
    } as SttSessionDeps);
    const dispose = bridge.dispose.bind(bridge);
    bridge.dispose = (): void => { disposed += 1; dispose(); };
    return bridge;
  };
  const mob = new FakeSocket('mob-sock');
  mob.data = { auth: { kind: 'mobile', userId: 'u1', pairingId: 'mob-1' }, roomUuid: 'room-1' };
  store.joinMobile('room-1', 'mob-1', mob);
  registerAudioHandlers(mob as unknown as Socket, {
    io: {}, guard, usageTracker: usage, store, sessions: new AudioSessionRegistry(), sttFactory,
  } as unknown as AudioHandlerDeps);
  const stop = (payload: unknown = {}): void => mob.fire('audio:stop', payload);
  return {
    mob, frames, legs, bills, stop,
    disposed: (): number => disposed,
    whenAutoStopped: (fn: () => void): void => { onAutoStopped = fn; },
    of: (event: string): Array<Record<string, unknown>> => frames.filter((f) => f.event === event).map((f) => f.payload),
  };
}

const LOUD = ((): string => {
  const b = Buffer.alloc(CHUNK_MS * 32);
  for (let i = 0; i < b.length; i += 2) b.writeInt16LE(i % 64 < 32 ? 8_000 : -8_000, i);
  return b.toString('base64');
})();

type Rig = ReturnType<typeof harness>;

/** Speak for `ms`, 200 ms at a time. */
async function speak(h: Rig, ms: number): Promise<void> {
  h.mob.fire('audio:start', START);
  await vi.advanceTimersByTimeAsync(0);
  for (let t = 0, seq = 0; t < ms; t += CHUNK_MS, seq += 1) {
    h.mob.fire('audio:chunk', { seq, data_b64: LOUD, ts_ms: t });
    await vi.advanceTimersByTimeAsync(CHUNK_MS);
  }
}

/** A frame without the two values that differ from run to run by design. */
const plain = (f: Frame): unknown => ({ event: f.event, at: f.at, payload: { ...f.payload, utterance_id: undefined } });

describe('a stop that arrives while the relay is already closing the recording', () => {
  beforeEach(() => { vi.useFakeTimers({ now: 1_000_000 }); });
  afterEach(() => { vi.useRealTimers(); });

  for (const ceiling of ['quota_budget', 'session_cap'] as const) {
    it(`${ceiling}: the web page answers the cut with a stop, and the last sentence still arrives`, async () => {
      const h = harness(ceiling);
      h.whenAutoStopped(() => { setTimeout(() => h.stop({ discard: false }), 40); }); // one short round trip
      await speak(h, CEILING_MS);
      await vi.advanceTimersByTimeAsync(100);
      expect(h.of('audio:auto-stopped'), 'precondition: the relay ended it').toHaveLength(1);
      expect(h.of('stt:final'), 'precondition: the engine has not answered yet').toHaveLength(0);
      expect(h.disposed(), 'not torn down under the flush').toBe(0);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.of('stt:final')).toMatchObject([{ text: SENTENCE, is_segment: false, ended_normally: false }]);
      expect(h.legs.map((l) => l.flushes), 'the engine was asked once').toEqual([1]);
      expect(h.bills, 'billed once').toHaveLength(1);
      expect(h.disposed(), 'and then torn down').toBe(1);
    });
  }

  it('the finger comes up in the same instant as the cut', async () => {
    const h = harness('quota_budget');
    h.whenAutoStopped(() => h.stop()); // before the relay has even begun its flush
    await speak(h, CEILING_MS);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.of('stt:final')).toMatchObject([{ text: SENTENCE, is_segment: false }]);
    expect(h.disposed()).toBe(1);
  });

  it('the sentence is still polished', async () => {
    const h = harness('quota_budget', 'words', {
      polish: {
        llm: { cfg: { protocol: 'openai-compatible', endpoint: 'http://test.invalid/v1', api_key: 'EMPTY', model: 'test-model' }, source: 'user' },
        deps: { budgetMs: 10_000, streamerFor: () => async function* (): AsyncGenerator<LlmEvent> {
          await new Promise((r) => { setTimeout(r, 300); });
          yield { kind: 'done', full: 'The last sentence of the recording.' };
        } },
      },
    });
    h.whenAutoStopped(() => { setTimeout(() => h.stop(), 40); });
    await speak(h, CEILING_MS);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.of('stt:final')).toMatchObject([{ is_segment: false, polish: 'applied', text: 'The last sentence of the recording.' }]);
  });

  it('an engine that refuses is reported, and the recording is not charged', async () => {
    const h = harness('quota_budget', 'error');
    h.whenAutoStopped(() => { setTimeout(() => h.stop(), 40); });
    await speak(h, CEILING_MS);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.of('stt:error')).toHaveLength(1);
    expect(h.bills).toHaveLength(1);
    expect(h.bills[0]![3], 'the same verdict as any other failed recording (book 22 §4.10)').toMatchObject({ kind: 'engine_error' });
  });

  it('an engine that never answers is reported when its time is up', async () => {
    const h = harness('quota_budget', 'nothing');
    h.whenAutoStopped(() => { setTimeout(() => h.stop(), 40); });
    await speak(h, CEILING_MS);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.frames.filter((f) => f.event === 'stt:error' || f.event === 'stt:final').length).toBeGreaterThan(0);
    expect(h.disposed()).toBe(1);
  });

  it('the frames are the same, at the same times, whether or not a stop arrives', async () => {
    const run = async (withStop: boolean): Promise<unknown[]> => {
      vi.setSystemTime(1_000_000);
      const h = harness('quota_budget');
      if (withStop) h.whenAutoStopped(() => { setTimeout(() => h.stop(), 40); });
      await speak(h, CEILING_MS);
      await vi.advanceTimersByTimeAsync(5_000);
      return h.frames.map(plain);
    };
    const without = await run(false);
    expect(without.length).toBeGreaterThan(2);
    expect(await run(true)).toEqual(without);
  });

  it('control: thrown away after the cut ⇒ still no final', async () => {
    const h = harness('quota_budget');
    h.whenAutoStopped(() => { setTimeout(() => h.stop({ discard: true }), 40); });
    await speak(h, CEILING_MS);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.of('stt:final')).toHaveLength(0);
    expect(h.disposed()).toBe(1);
  });

  it('control: an ordinary release, no ceiling', async () => {
    const h = harness(null);
    await speak(h, CEILING_MS);
    const releasedAt = Date.now();
    h.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.of('audio:auto-stopped')).toHaveLength(0);
    expect(h.of('stt:final')).toMatchObject([{ text: SENTENCE, ended_normally: true }]);
    expect(h.frames.find((f) => f.event === 'stt:final')!.at - releasedAt).toBe(ANSWER_MS);
    expect(h.legs.map((l) => l.flushes)).toEqual([1]);
    expect(h.bills).toHaveLength(1);
  });
});
