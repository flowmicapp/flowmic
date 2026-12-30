// NR-446 — while somebody talks without a pause, the clock no longer changes the connection to Soniox every 45 s.
// NR-448 — that is so only while the stall watch is `on` (book 06 §4.3): a long-lived connection that goes silent must be
// noticed by something, so with the switch off or on `observe` the change is still made. One switch, there is no second.
//
// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §2 item 2, the NR-446 block (what ends a connection now, what a break costs)
//   docs/rebuild/15-TRANSCRIPTION-FINALS.md, the NR-446 block (what the person sees)
//
// Drives the REAL orchestrator, AudioSession, ring and ladder on a fake clock. The leg writes one word per 200 ms chunk
// (`w<seq>`), so a chunk nobody transcribed is a missing number. `finalsOnlyAtFlush` is what the Soniox adapter declares
// (`packages/stt-cloud/src/engines/soniox.ts`) and is the one fact the rule reads; its twin without it keeps the change.

import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { log } from '../src/log';
import { AudioSession } from '../src/stt/audio/session';
import { SttEngineOrchestrator } from '../src/stt/orchestrator-core';
import { SttEngineError, type EngineState, type SttEngine } from '../src/stt/engines/base';
import type { StallWatchMode } from '../src/stt/stall-watch';
import { CHUNK_BYTES, CHUNK_MS, FakeClock, T0, drain } from './fixtures/stt-outage-harness';

class Leg extends EventEmitter implements SttEngine {
  readonly id = 'soniox' as const;
  readonly interimShape = 'cumulative' as const;
  readonly finalsOnlyAtFlush?: boolean;
  private _state: EngineState = 'closed';
  readonly seqs: number[] = [];
  constructor(private readonly clock: FakeClock, atFlushOnly: boolean, private readonly refuse: boolean) { super(); if (atFlushOnly) this.finalsOnlyAtFlush = true; }
  get state(): EngineState { return this._state; }
  get ackedAudioMs(): number { return this.seqs.length * CHUNK_MS; }
  async open(): Promise<void> { if (this.refuse) throw new Error('connect refused'); this._state = 'open'; }
  private words(): string { return this.seqs.map((s) => `w${s} `).join(''); }
  push(chunk: Buffer): void {
    this.seqs.push(chunk.readUInt32LE(0));
    this.emit('interim', { kind: 'interim', text: this.words(), confidence: 1, language: 'en', audio_proc_ms: this.ackedAudioMs, hypothesis_last_word_ms: this.ackedAudioMs });
  }
  flush(): Promise<void> {
    if (this._state !== 'open') return Promise.resolve();
    return new Promise((resolve) => { this.clock.setTimeout(() => {
      this.emit('final', { kind: 'final', text: this.words(), confidence: 1, language: 'en', duration_ms: 0, audio_proc_floor_ms: this.ackedAudioMs });
      resolve();
    }, 200); });
  }
  async close(): Promise<void> { this._state = 'closed'; }
  breakNow(): void { this._state = 'failed'; this.emit('error', new SttEngineError('STT_ENGINE_TIMEOUT', 'the service is busy', true)); }
}

/** One unbroken press, on the cadence production uses (30 s + 15 s). The connection breaks at [breakAtMs] and dials are refused for [outMs]. */
async function press(o: { seconds: number; atFlushOnly: boolean; breakAtMs?: number; outMs?: number; watch?: StallWatchMode | null }): Promise<{ legs: Leg[]; served: Leg[]; lost: number[]; errors: string[]; replayedMs: number }> {
  const clock = new FakeClock(T0);
  const session = new AudioSession({ now: clock.nowFn, setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout, hardLimitMs: 3_600_000 });
  session.start();
  const legs: Leg[] = []; const from = o.breakAtMs ?? Infinity; const to = from + (o.outMs ?? 0);
  const orch = new SttEngineOrchestrator(session, () => { const at = clock.now - T0; const l = new Leg(clock, o.atFlushOnly, at >= from && at < to); legs.push(l); return l; }, {
    now: clock.nowFn, setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout, softSegmentMs: 30_000, softSegmentGraceMs: 15_000, shouldFeedEngine: () => true,
    ...(o.watch === null ? {} : { stallWatch: o.watch ?? 'on' }),
  });
  orch.segmentNotTranscribedDeclared = true;
  vi.spyOn(log, 'info').mockImplementation(() => undefined); vi.spyOn(log, 'warn').mockImplementation(() => undefined); vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const texts: string[] = []; const errors: string[] = []; let replayedMs = 0;
  orch.on('final', (p: { text: string }) => texts.push(p.text));
  orch.on('error', (p: { code: string; retryable: boolean }) => errors.push(p.code));
  orch.on('engine-status', (p: { status: string; replayed_ms?: number }) => { if (p.status === 'ready') replayedMs = Math.max(replayedMs, p.replayed_ms ?? 0); });
  await orch.start({ language: 'en', mode: 'realtime' });
  const n = (o.seconds * 1_000) / CHUNK_MS;
  for (let seq = 0; seq < n; seq++) {
    if (seq * CHUNK_MS === o.breakAtMs) legs.at(-1)!.breakNow();
    const payload = Buffer.alloc(CHUNK_BYTES, 0x40); payload.writeUInt32LE(seq, 0);
    orch.pushChunk({ seq, ts_ms: clock.now, payload });
    await clock.advance(CHUNK_MS);
  }
  const done = orch.stop(); await drain(); await clock.advance(60_000); await done; await orch.close();
  const shown = new Set(texts.flatMap((t) => [...t.matchAll(/w(\d+)/g)].map((m) => Number(m[1]))));
  return { legs, served: legs.filter((l) => l.seqs.length > 0), lost: Array.from({ length: n }, (_, i) => i).filter((i) => !shown.has(i)), errors, replayedMs };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('NR-446 — the clock does not change a connection that finalises only at the end of the stream', () => {
  it('Soniox: 110 s without a pause are heard by one connection', async () => {
    const r = await press({ seconds: 110, atFlushOnly: true });
    expect(r.legs).toHaveLength(1);
    expect(r.legs[0]!.seqs).toHaveLength(110_000 / CHUNK_MS);
    expect(r.lost).toEqual([]); expect(r.errors).toEqual([]);
  });

  it.each([null, 'observe'] as const)('Soniox with the stall watch %j: still changed every 45 s, nothing is lost', async (watch) => {
    const r = await press({ seconds: 110, atFlushOnly: true, watch });
    expect(r.legs).toHaveLength(3); expect(r.legs[0]!.seqs.length * CHUNK_MS).toBeGreaterThanOrEqual(45_000 - CHUNK_MS); expect(r.legs[0]!.seqs.length * CHUNK_MS).toBeLessThan(46_000);
    expect(r.lost).toEqual([]); expect(r.errors).toEqual([]);
  });

  it('a service that does not declare it (the user\'s own FunASR, Deepgram, …) is still changed every 45 s', async () => {
    const r = await press({ seconds: 110, atFlushOnly: false });
    expect(r.legs).toHaveLength(3); // 45 s, 90 s
    expect(r.legs[0]!.seqs.length * CHUNK_MS).toBeGreaterThanOrEqual(45_000 - CHUNK_MS); expect(r.legs[0]!.seqs.length * CHUNK_MS).toBeLessThan(46_000);
    expect(r.lost).toEqual([]);
  });
});

describe('NR-446 — a connection that breaks after 100 s costs what a young one costs', () => {
  it.each([{ outMs: 0 }, { outMs: 8_000 }, { outMs: 40_000 }])('the service is away for $outMs ms: only the outage is replayed, nothing is lost, nothing is said', async ({ outMs }) => {
    const old = await press({ seconds: 170, atFlushOnly: true, breakAtMs: 100_000, outMs });
    expect(old.served[0]!.seqs.length * CHUNK_MS).toBe(100_000); // the connection really was 100 s old
    const young = await press({ seconds: 85, atFlushOnly: true, breakAtMs: 15_000, outMs });
    expect(young.served[0]!.seqs.length * CHUNK_MS).toBe(15_000);
    expect(old.replayedMs).toBe(young.replayedMs); // age does not enter
    expect(old.replayedMs).toBeGreaterThanOrEqual(outMs); expect(old.replayedMs).toBeLessThan(outMs * 1.75 + 6_000);
    for (const r of [old, young]) { expect(r.lost).toEqual([]); expect(r.errors).toEqual([]); }
  });
});
