// Card SONIOX-VOCAB (2026-12-26) — a leg connects when it is born and its vendor
// session starts on the first voiced audio.
//
// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §2 (the SONIOX-VOCAB block)
//
// THE CLAIM IS ABOUT WHAT THE VENDOR RECEIVES, leg by leg, so each case reads the
// list of frames that reached the vendor: 'start' (the start request), a chunk's
// seq, 'end' (end-of-stream). Expected lists are written out from the scenario,
// never derived from the code under test.
//
// "The first chunk pushed" is NOT "the first voice": the relay also hands a leg
// silence the gate refused (the ≤400 ms before the gate opens, a ladder's 5 s
// replay). One refused stretch does start a leg: the tail a row cut hands over,
// because a word too quiet for the gate can be in it. The four births are driven one
// by one because each reaches the leg by a different road.
//
// The engine is Soniox-shaped and keeps the held start the way the real adapter
// does; the adapter's own half is packages/stt-cloud/test/soniox-hold-start.test.ts
// (a private package this public test may not import).
//
// REVERSE CONTROLS (`vitest run test/stt-start-on-voice.test.ts`; each undone alone):
//   ① orchestrator-spawn.ts: `open()` without `holdStart` ⇒ the no-voice cases red;
//   ② orchestrator-core.ts pushChunk: no `startStream` ⇒ every voiced case red;
//   ③ orchestrator-replay.ts: `startStream` on every chunk ⇒ the silent-ladder case
//      red; no `gateUnfed` ⇒ the row-cut tail and quiet-word cases red; never ⇒ the redial case red (its voice is in the replay);
//      without `unheardVoice` ⇒ the owed-voice case red;
//   ④ orchestrator-core.ts noteLegUnanswered without `startHeld` ⇒ the dropped
//      silent leg is reported as speech that was not transcribed.

import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { SttEngineId } from '@flowmic/protocol';
import { AudioSession } from '../src/stt/audio/session';
import { SttEngineOrchestrator } from '../src/stt/orchestrator-core';
import { PRESS_ENGINE_IDLE_HANGUP_MS } from '../src/stt/orchestrator-types';
import { SttEngineError, unexpectedCloseError, type EngineOpenOptions, type EngineState, type SttEngine } from '../src/stt/engines/base';
import { HeardAudioLedger } from '../src/stt/heard-audio';
import { LegFacts } from '../src/stt/leg-facts';
import { replayIntoLeg, type ReplayIntoLegHost } from '../src/stt/orchestrator-replay';
import { CHUNK_MS, FakeClock, T0, drain, frame } from './fixtures/stt-outage-harness';

type VendorFrame = 'start' | 'end' | number;
const word = (seq: number): string => `w${seq} `;

/** One vendor connection. Hears words only in the chunks [voiced] names. */
class HoldingLeg extends EventEmitter implements SttEngine {
  readonly id: SttEngineId = 'soniox';
  readonly interimShape = 'cumulative' as const;
  readonly finalsOnlyAtFlush = true;
  readonly received: VendorFrame[] = [];
  state: EngineState = 'closed';
  startHeld = false;
  private held: Buffer[] = [];
  private flushed = false;
  constructor(private readonly voiced: ReadonlySet<number>, private readonly refusal: SttEngineError | null, private readonly connected: () => Promise<void> = () => Promise.resolve()) { super(); }

  get audio(): number[] { return this.received.filter((f): f is number => typeof f === 'number'); }
  get ackedAudioMs(): number { return this.audio.length * CHUNK_MS; }

  async open(opts: EngineOpenOptions = {}): Promise<void> {
    await this.connected(); // a real connect never finishes inside the call: audio of that instant takes the replay road
    this.state = 'open';
    this.startHeld = opts.holdStart === true;
    if (!this.startHeld) this.received.push('start');
  }
  startStream(): void {
    if (!this.startHeld || this.flushed) return;
    this.startHeld = false;
    this.received.push('start');
    for (const c of this.held.splice(0)) this.deliver(c);
  }
  push(chunk: Buffer): void {
    if (this.startHeld) this.held.push(chunk); else this.deliver(chunk);
  }
  private text(): string { return this.audio.filter((s) => this.voiced.has(s)).map(word).join('').trim(); }
  private deliver(chunk: Buffer): void {
    this.received.push(chunk.readUInt16LE(0));
    if (this.refusal) {
      if (this.state === 'open') { this.state = 'failed'; this.emit('error', this.refusal); }
      return;
    }
    const text = this.text();
    if (text !== '') this.emit('interim', { kind: 'interim', text, confidence: 0.9, language: 'en' });
  }
  async flush(): Promise<void> {
    this.flushed = true;
    if (this.startHeld) return;
    this.received.push('end');
    // What Soniox answers an end-of-stream on a session that got no audio (live, 2026-12-26).
    if (this.audio.length === 0) { this.emit('error', new SttEngineError('STT_NO_ENGINE_REACHED', '[invalid_request] No audio received.', false)); return; }
    this.emit('final', { kind: 'final', text: this.text(), confidence: 0.9, language: 'en', duration_ms: 0 });
  }
  async close(): Promise<void> { this.state = 'closed'; }
  drop(): void { this.state = 'failed'; this.emit('error', unexpectedCloseError('harness')); }
}

interface RigOptions { /** every leg after the first */ connectMs?: number; gated?: boolean; softSegmentMs?: number; idleHangupMs?: number; refusal?: SttEngineError }

async function makeRig(o: RigOptions = {}) {
  const clock = new FakeClock(T0);
  const session = new AudioSession({ now: clock.nowFn, setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout, hardLimitMs: 300_000 });
  session.start();
  const voiced = new Set<number>();
  const legs: HoldingLeg[] = [];
  let speaking = false;
  const orch = new SttEngineOrchestrator(
    session,
    () => { const e = new HoldingLeg(voiced, o.refusal ?? null, o.connectMs === undefined || legs.length === 0 ? undefined : () => new Promise<void>((r) => { clock.setTimeout(r, o.connectMs!); })); legs.push(e); return e; },
    {
      now: clock.nowFn, setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout,
      softSegmentMs: o.softSegmentMs ?? 600_000,
      idleHangupMs: o.idleHangupMs ?? PRESS_ENGINE_IDLE_HANGUP_MS,
      ...(o.gated === false ? {} : { shouldFeedEngine: (): boolean => speaking }),
    },
  );
  orch.segmentNotTranscribedDeclared = true; // so an owed word would be said out loud
  const finals: string[] = [];
  const errors: string[] = [];
  orch.on('final', (f: { text: string }) => finals.push(f.text));
  orch.on('error', (e: { code: string; retryable: boolean }) => errors.push(`${e.code}:${e.retryable}`));
  orch.on('error-suppressed', (e: { code: string }) => errors.push(`suppressed:${e.code}`));
  await orch.start({ language: 'en', mode: 'realtime' });
  let seq = 0;
  const pump = async (n: number, voice: boolean): Promise<void> => {
    speaking = voice;
    for (let i = 0; i < n; i++) {
      if (voice) voiced.add(seq);
      orch.pushChunk({ seq, ts_ms: clock.now, payload: frame(seq) });
      seq += 1;
      await clock.advance(CHUNK_MS);
    }
  };
  return {
    clock, legs, orch, finals, errors, voiced,
    speak: (n: number) => pump(n, true),
    quiet: (n: number) => pump(n, false),
    release: async () => { const p = orch.stop(); await drain(); await clock.advance(20_000); await p; },
    /** Time the release itself needed, with no clock movement allowed. */
    releaseAtOnce: async (): Promise<boolean> => { let done = false; void orch.stop().then(() => { done = true; }); await drain(); await drain(); return done; },
  };
}
const range = (a: number, b: number): number[] => Array.from({ length: b - a }, (_, i) => a + i);

describe('a press with no voice', () => {
  it('connects, tells the vendor nothing, and settles at once with an empty result and no error', async () => {
    const rig = await makeRig();
    await rig.quiet(8);
    expect(rig.legs).toHaveLength(1);
    expect(rig.legs[0]!.state).toBe('open'); // connected at the press: the wait for the first word does not grow
    expect(await rig.releaseAtOnce()).toBe(true);
    expect(rig.legs[0]!.received).toEqual([]);
    expect(rig.finals).toEqual(['']);
    expect(rig.errors).toEqual([]);
  });

  it('is hung up after its silence without a word to the vendor', async () => {
    const rig = await makeRig({ idleHangupMs: 1_000 });
    await rig.quiet(8);
    expect(rig.legs[0]!.state).toBe('closed');
    expect(rig.legs[0]!.received).toEqual([]);
    await rig.release();
    expect(rig.legs).toHaveLength(1);
    expect(rig.finals).toEqual(['']);
    expect(rig.errors).toEqual([]);
  });
});

describe('the four ways a leg is born', () => {
  it('cold open: the start request, the 400 ms before the gate opened, then the voice', async () => {
    const rig = await makeRig();
    await rig.quiet(6);
    expect(rig.legs[0]!.received).toEqual([]);
    await rig.speak(3);
    expect(rig.legs[0]!.received).toEqual(['start', 4, 5, 6, 7, 8]);
    await rig.release();
    expect(rig.legs[0]!.received.at(-1)).toBe('end');
    expect(rig.finals).toEqual(['w6 w7 w8']);
  });

  it('row cut: the tail handed to the new leg starts it, and the next voice follows in order', async () => {
    const rig = await makeRig({ softSegmentMs: 2_000 });
    await rig.speak(12);
    await rig.quiet(6); // the cut lands on 15; leg 1 is handed the closed run's tail
    expect(rig.legs).toHaveLength(2);
    expect(rig.legs[1]!.state).toBe('open');
    expect(rig.legs[1]!.received).toEqual(['start', ...range(12, 16)]); // what the gate refuses later never goes out live
    await rig.speak(2);
    expect(rig.legs[1]!.received).toEqual(['start', ...range(12, 20)]);
    await rig.release();
    expect(rig.finals).toEqual([range(0, 12).map(word).join('').trim(), 'w18 w19']);
    expect(rig.errors).toEqual([]);
  });

  it('row cut, then nothing more is said: a word too quiet for the gate, in the tail, is not lost', async () => {
    const rig = await makeRig({ softSegmentMs: 2_000 });
    await rig.speak(12);
    rig.voiced.add(13); // said, and refused by the gate
    await rig.quiet(6);
    expect(await rig.releaseAtOnce()).toBe(true);
    expect(rig.legs).toHaveLength(2);
    expect(rig.finals.join(' ').trim().split(/\s+/)).toEqual([...range(0, 12), 13].map((s) => `w${s}`));
    expect(rig.errors).toEqual([]);
  });

  it('row cuts over a long silence: legs nobody spoke into close without a vendor error', async () => {
    // connecting takes longer than a chunk, so later silence has moved past the tail and the leg is handed nothing
    const rig = await makeRig({ softSegmentMs: 2_000, idleHangupMs: 60_000, connectMs: 300 });
    await rig.speak(12);
    await rig.quiet(40);
    await rig.release();
    expect(rig.legs.length).toBeGreaterThanOrEqual(3);
    expect(rig.legs.slice(1).flatMap((l) => l.received)).toEqual([]);
    expect(rig.finals.join('').trim()).toBe(range(0, 12).map(word).join('').trim());
    expect(rig.errors).toEqual([]);
  });

  it('redial after a silence hang-up: the voice that caused it is in the replay, and starts the leg', async () => {
    const rig = await makeRig({ idleHangupMs: 1_000 });
    await rig.speak(3);
    await rig.quiet(6);
    expect(rig.legs[0]!.state).toBe('closed');
    await rig.speak(1); // 9 — dials; it is handed over by the replay, not live
    expect(rig.legs).toHaveLength(2);
    expect(rig.legs[1]!.received[0]).toBe('start');
    expect(rig.legs[1]!.audio.at(-1)).toBe(9);
    expect(rig.legs[1]!.audio).toEqual(range(rig.legs[1]!.audio[0]!, 10)); // in order, no hole
    await rig.release();
    expect(rig.finals.join('').trim()).toBe('w0 w1 w2 w9');
  });

  it('ladder rung: a 5 s replay of silence does not start the leg, and nothing is reported as lost', async () => {
    const rig = await makeRig();
    await rig.quiet(8);
    rig.legs[0]!.drop();
    await rig.quiet(8); // the 1 s rung has opened leg 1 and replayed the window
    expect(rig.legs).toHaveLength(2);
    expect(rig.legs[1]!.received).toEqual([]);
    await rig.release();
    expect(rig.legs).toHaveLength(2);
    expect(rig.finals).toEqual(['']);
    expect(rig.errors).toEqual([]);
  });

  it('ladder rung: a replay with voice in it starts the leg, and no word is lost', async () => {
    const rig = await makeRig();
    await rig.speak(4);
    rig.legs[0]!.drop();
    await rig.speak(8);
    expect(rig.legs[1]!.received).toEqual(['start', ...range(0, 12)]);
    await rig.release();
    expect(rig.finals.join('').trim()).toBe(range(0, 12).map(word).join('').trim());
  });
});

describe('a replay that owes voice', () => {
  // Faint words: the gate refused the chunks, an earlier leg heard words in them and
  // never got to deliver them (`unheardVoice`). Losing them is worse than one start
  // request, so the debt starts the leg whatever the gate said chunk by chunk.
  const replayFaint = (unheardVoice: boolean): VendorFrame[] => {
    const leg = new HoldingLeg(new Set([1, 2]), null);
    leg.state = 'open'; leg.startHeld = true;
    const host = {
      engine: leg, terminated: false, terminalizing: false, lastEngineFedSeq: 0, engineFedBytes: 0, sessionFedBytes: 0,
      legHeardUpToSeq: -1, legFedBytes: 0, unheardVoice, pendingOverdueFloor: null, unansweredFloorSeq: null, retiringFloorSeq: null,
      heard: new HeardAudioLedger(), replayWindowMs: 5_000, legFacts: new LegFacts(), pauseAccount: { noteLegReplay: () => undefined },
      session: { replayTail: () => [0, 1, 2].map((seq) => ({ seq, ts_ms: T0, payload: frame(seq) })) }, idle: { arm: () => undefined },
    };
    replayIntoLeg(host as unknown as ReplayIntoLegHost, false); // a ladder rung's replay
    return leg.received;
  };

  it('starts the leg on audio the gate had refused; without the debt the same audio does not', () => {
    expect(replayFaint(true)).toEqual(['start', 0, 1, 2]);
    expect(replayFaint(false)).toEqual([]);
  });
});

describe('what does not change', () => {
  it('no gate (a user\'s own recognition settings): the first chunk starts the leg, voiced or not', async () => {
    const rig = await makeRig({ gated: false });
    expect(rig.legs[0]!.received).toEqual([]);
    await rig.quiet(1);
    expect(rig.legs[0]!.received).toEqual(['start', 0]);
  });

  it('a refusal that answers the late start request reaches the client with its own code', async () => {
    const rig = await makeRig({ refusal: new SttEngineError('STT_ENGINE_AUTH_FAIL', '[unauthenticated] x', false) });
    await rig.quiet(4);
    expect(rig.errors).toEqual([]);
    await rig.speak(1);
    expect(rig.errors).toEqual(['STT_ENGINE_AUTH_FAIL:false']);
    expect(rig.legs).toHaveLength(1); // not retryable ⇒ no rung, as before
  });

  it('a retryable refusal climbs the ladder', async () => {
    const rig = await makeRig({ refusal: new SttEngineError('STT_ENGINE_TIMEOUT', '[service_unavailable] x', true) });
    await rig.quiet(4);
    await rig.speak(1);
    await rig.clock.advance(1_000);
    expect(rig.legs).toHaveLength(2);
    expect(rig.legs[1]!.received[0]).toBe('start');
  });
});
