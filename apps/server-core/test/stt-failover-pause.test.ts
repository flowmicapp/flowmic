// STT-FAILOVER — how often the second service is dialled across pauses: each time for a reason, and not again and again.
//
// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §4.1 (within one recording, item 3)
//
// `stt-failover.test.ts` says over real sockets and in real time that no word is lost when the change of route falls in
// a pause. It cannot say how often the second service was dialled: a busy machine ends a connection by itself. So that
// is asserted here, on a fake clock: the REAL orchestrator, ladder and route choice, and two scripted services.

import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { log } from '../src/log';
import { AudioSession } from '../src/stt/audio/session';
import { SttEngineOrchestrator } from '../src/stt/orchestrator-core';
import { RecordingFailover } from '../src/stt/recording-failover';
import type { EngineState, SttEngine } from '../src/stt/engines/base';
import type { PickedRoute, PoolFailover } from '../src/stt/pool-routing';
import { CHUNK_BYTES, CHUNK_MS, FakeClock, T0, drain } from './fixtures/stt-outage-harness';

/** Writes one word per chunk of voice, at once; from [muteFromMs] on it keeps the connection and answers nothing. */
class Leg extends EventEmitter implements SttEngine {
  readonly id = 'soniox' as const;
  readonly interimShape = 'cumulative' as const;
  private _state: EngineState = 'closed';
  private readonly seqs: number[] = [];
  private answered = 0;
  constructor(private readonly clock: FakeClock, readonly route: string, readonly bornAt: number, private readonly muteFromMs: number) { super(); }
  get state(): EngineState { return this._state; }
  get ackedAudioMs(): number { return this.answered * CHUNK_MS; }
  async open(): Promise<void> { this._state = 'open'; }
  private words(): string { return this.seqs.slice(0, this.answered).filter(spoken).map((s) => `w${s} `).join(''); }
  push(chunk: Buffer): void {
    this.seqs.push(chunk.readUInt32LE(0));
    if (this.seqs.length * CHUNK_MS > this.muteFromMs) return;
    this.answered = this.seqs.length;
    this.emit('interim', { kind: 'interim', text: this.words(), confidence: 1, language: 'en', audio_proc_ms: this.ackedAudioMs, hypothesis_last_word_ms: this.ackedAudioMs });
  }
  flush(): Promise<void> {
    if (this._state !== 'open' || this.seqs.length * CHUNK_MS > this.muteFromMs) return new Promise(() => undefined); // never answers
    return new Promise((resolve) => { this.clock.setTimeout(() => { this.emit('final', { kind: 'final', text: this.words(), confidence: 1, language: 'en', duration_ms: 0, audio_proc_floor_ms: this.ackedAudioMs }); resolve(); }, 200); });
  }
  async close(): Promise<void> { this._state = 'closed'; }
}

const SECONDS = 40;
/** Speech from 0, 12, 24 and 34 s; the pauses between are longer than the 3 s after which a leg is hung up. */
const PAUSES: [number, number][] = [[6_000, 12_000], [18_000, 24_000], [30_000, 34_000]];
const spoken = (seq: number): boolean => !PAUSES.some(([a, b]) => seq * CHUNK_MS >= a && seq * CHUNK_MS < b);

afterEach(() => { vi.restoreAllMocks(); });

it('🔴 the first service goes silent before a pause: the second is dialled for what is owed, for the row cut, and once after each later pause', async () => {
  for (const m of ['info', 'warn', 'error'] as const) vi.spyOn(log, m).mockImplementation(() => undefined);
  const clock = new FakeClock(T0);
  const route = (id: string): PickedRoute => ({ id, routing: {} as PickedRoute['routing'] });
  const pool = { stallMs: 2_000, circuit: { noteFailure: () => undefined }, pick: () => route('first'), other: (_: string, id: string) => (id === 'first' ? route('second') : null) } as unknown as PoolFailover;
  const failover = new RecordingFailover(pool, 'en');
  const session = new AudioSession({ now: clock.nowFn, setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout, hardLimitMs: 3_600_000 });
  session.start();
  const legs: Leg[] = [];
  const orch = new SttEngineOrchestrator(session, () => {
    failover.routeForLeg('en');
    const id = (failover as unknown as { current: string }).current;
    const leg = new Leg(clock, id, clock.now - T0, id === 'first' ? 5_600 : Infinity); legs.push(leg); return leg;
  }, { now: clock.nowFn, setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout, softSegmentMs: 3_600_000, softSegmentGraceMs: 3_600_000,
    shouldFeedEngine: (c) => spoken(c.seq), idleHangupMs: 3_000, continuous: true, reconnectUnbounded: true, failover });
  const text: string[] = []; const errors: unknown[] = [];
  orch.on('final', (f: { text: string }) => text.push(f.text)); orch.on('error', (e) => errors.push(e));
  await orch.start({ language: 'en', mode: 'realtime' });
  for (let seq = 0; seq * CHUNK_MS < SECONDS * 1_000; seq++) {
    const payload = Buffer.alloc(CHUNK_BYTES, spoken(seq) ? 0x40 : 0); payload.writeUInt32LE(seq, 0);
    orch.pushChunk({ seq, ts_ms: clock.now, payload });
    await clock.advance(CHUNK_MS);
  }
  const done = orch.stop(); await drain(); await clock.advance(60_000); await done; await orch.close();

  // 10.6 s: the first did not answer its closing flush, and what it owed is handed over at once. 10.8 s is not a second
  // try: the row is cut there, and every row cut opens a new connection. After that, one for each time speech returns.
  expect(legs.map((l) => `${l.route} at ${l.bornAt / 1_000} s`)).toEqual(['first at 0 s', 'second at 10.6 s', 'second at 10.8 s', 'second at 24 s', 'second at 34 s']);
  const words = new Set([...text.join('').matchAll(/w(\d+)/g)].map((m) => Number(m[1])));
  expect([...words], 'and none of the speech is missing').toEqual(Array.from({ length: SECONDS * 1_000 / CHUNK_MS }, (_, i) => i).filter(spoken));
  expect(errors).toEqual([]);
});
