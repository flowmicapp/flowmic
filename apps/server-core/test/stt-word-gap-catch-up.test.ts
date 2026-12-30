// card NR-474 — while the vendor works through audio it was handed late, the word-gap arm does not end the row.
//
// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §2 (NR-474 block, under RC-U)
//   apps/server-core/src/stt/engine-backlog.ts `VendorCatchUp`
//
// THE DEFECT. A long recording; the service stops answering; somebody pauses for 3 s or more and speaks on; the new
// connection is handed all of it at once and works through it. When its position passes the pause, the arm saw a 3 s
// gap and cut at the LIVE edge, seconds after the pause and wherever a word happened to be. The old connection got the
// first piece of that word, the new one the rest, neither wrote it, and nobody was told.
//
// Drives the REAL orchestrator, AudioSession, ring and hang-up on a fake clock. The leg works through its audio at a
// set speed, writes a word only if it was handed all of it, and hears nothing behind the end-of-stream frame (as
// Soniox does, `fixtures/stt-outage-harness.ts` HANGUP-2). Nothing here depends on how busy the machine is.
//
// REVERSE CONTROL: `CATCH_UP_STARTS_MS` back at 5,000 (what the arm read before) ⇒ every row marked 🔴 is red
// (the one about the pause still running: with the word of the hold left out of `VendorCatchUp`).

import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { log } from '../src/log';
import { AudioSession } from '../src/stt/audio/session';
import { SttEngineOrchestrator } from '../src/stt/orchestrator-core';
import type { EngineState, SttEngine } from '../src/stt/engines/base';
import { STT_CUT_EVENT } from '../src/stt/cut-log';
import { CATCH_UP_ENDS_MS, CATCH_UP_STARTS_MS, VendorCatchUp } from '../src/stt/engine-backlog';
import { FakeClock, T0 } from './fixtures/stt-outage-harness';
import { CHUNK_BYTES, CHUNK_MS, chunkOf, gateSaysVoice, tok, words, type Word } from './fixtures/stt-word-leg';

interface Service {
  /** Times real time at which it works through what it has. */ speed: number;
  /** It never comes closer to the live edge than this. */ behindMs?: number;
  /** After this much audio it answers nothing any more. */ silentAtMs?: number;
}
const TICK_MS = 100;
/** Final words trail the position by this much (4.1–5.3 s measured, book 06 §2 RC-4 block). */
const FINALS_TRAIL_MS = 4_500;

class CatchUpLeg extends EventEmitter implements SttEngine {
  readonly id = 'soniox' as const; readonly interimShape = 'cumulative' as const; readonly finalsOnlyAtFlush = true as const;
  private _state: EngineState = 'closed';
  readonly seqs: number[] = [];
  private done = 0; private said = 0; private spans = 0; private limit = Infinity; private ending: (() => void) | null = null;
  constructor(private readonly ws: readonly Word[], private readonly clock: FakeClock, private readonly s: Service) { super(); }
  get state(): EngineState { return this._state; }
  get ackedAudioMs(): number { return this.said; }
  private get fed(): number { return this.seqs.length * CHUNK_MS; }
  async open(): Promise<void> { await new Promise<void>((r) => { this.clock.setTimeout(r, 50); }); this._state = 'open'; this.clock.setTimeout(this.tick, TICK_MS); }
  push(chunk: Buffer): void { if (this.ending === null) this.seqs.push(chunk.readUInt32LE(0)); }
  limitFinalTo(ms: number | null): void { this.limit = ms ?? Infinity; }
  /** The words handed over whole, in this leg's own clock. */
  private heard(): { w: Word; start_ms: number; end_ms: number }[] {
    const at = (t: number): number => { const k = this.seqs.indexOf(chunkOf(t)); return k < 0 ? NaN : k * CHUNK_MS + (t % CHUNK_MS); };
    return this.ws.map((w) => ({ w, start_ms: at(w.s), end_ms: at(w.e - 1) + 1 })).filter((x) => x.end_ms - x.start_ms === x.w.e - x.w.s);
  }
  private readonly tick = (): void => {
    if (this._state !== 'open') return;
    this.clock.setTimeout(this.tick, TICK_MS);
    if (this.fed >= (this.s.silentAtMs ?? Infinity)) return;
    const upTo = this.ending ? this.fed : this.fed - (this.s.behindMs ?? CHUNK_MS);
    this.done = Math.max(this.done, Math.min(upTo, this.done + TICK_MS * this.s.speed));
    this.said = this.done;
    const now = this.heard().filter((x) => x.end_ms <= this.done);
    if (this.ending && this.done >= this.fed) {
      const kept = now.filter((x) => x.start_ms < this.limit);
      this.emit('final', { kind: 'final', text: kept.map((x) => tok(x.w)).join(''), confidence: 1, language: 'en', duration_ms: 0,
        ...(kept.length > 0 ? { first_word_ms: kept[0]!.start_ms, last_word_ms: kept.at(-1)!.end_ms } : {}) });
      this.ending(); this._state = 'closed'; return;
    }
    if (now.length === 0) return;
    const finals = now.filter((x) => x.end_ms <= this.done - FINALS_TRAIL_MS);
    this.emit('interim', { kind: 'interim', confidence: 1, language: 'en', text: now.map((x) => tok(x.w)).join(''), finalized_text: '',
      hypothesis_last_word_ms: now.at(-1)!.end_ms, audio_proc_ms: this.done, finalized_word_spans: finals.slice(this.spans).map(({ start_ms, end_ms }) => ({ start_ms, end_ms })) });
    this.spans = finals.length;
  };
  flush(): Promise<void> { return new Promise((r) => { this.ending = r; }); }
  async close(): Promise<void> { this._state = 'closed'; }
}

interface Cut { kind: string; reason: string | null; boundary_seq: number }
interface Told { written: number[]; cuts: Cut[]; errors: unknown[]; legs: CatchUpLeg[]; rows: string[]; rowMs: number[] }

/** One long recording. [arrives] = when chunk [seq] reaches the relay (default: as it is spoken). */
async function record(ws: readonly Word[], o: { seconds: number; service: (dial: number) => Service; /** No quiet: the gate never closes. */ noisyRoom?: boolean; arrives?: (ms: number) => number }): Promise<Told> {
  const clock = new FakeClock(T0); const cuts: Cut[] = []; const legs: CatchUpLeg[] = []; const rows: string[] = []; const rowMs: number[] = []; const errors: unknown[] = [];
  vi.spyOn(log, 'info').mockImplementation((m: string, f?: unknown) => { if (m === STT_CUT_EVENT) cuts.push(f as Cut); });
  vi.spyOn(log, 'warn').mockImplementation(() => undefined);
  const session = new AudioSession({ now: clock.nowFn, setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout, hardLimitMs: 3_600_000 });
  session.start();
  const orch = new SttEngineOrchestrator(session, () => { const l = new CatchUpLeg(ws, clock, o.service(legs.length)); legs.push(l); return l; }, {
    now: clock.nowFn, setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout, softSegmentMs: 30_000, softSegmentGraceMs: 3_600_000,
    engineFlushTimeoutMs: 3_000, idleHangupMs: 3_000, continuous: true, reconnectUnbounded: true,
    ...(o.noisyRoom ? {} : { shouldFeedEngine: (c: { seq: number }) => gateSaysVoice(ws, c.seq) }),
  });
  orch.segmentNotTranscribedDeclared = true;
  orch.on('final', (f: { text: string; duration_ms: number }) => { rows.push(f.text); rowMs.push(f.duration_ms); });
  orch.on('error', (e: unknown) => errors.push(e));
  for (const e of ['engine-status', 'interim', 'error-suppressed']) orch.on(e, () => { /* listeners mandatory */ });
  const started = orch.start({ language: 'en', mode: 'realtime' });
  await clock.advance(60); await started;
  for (let seq = 0; seq * CHUNK_MS < o.seconds * 1_000; seq++) {
    const wait = T0 + 60 + (o.arrives?.(seq * CHUNK_MS) ?? seq * CHUNK_MS) - clock.now;
    if (wait > 0) await clock.advance(wait);
    const payload = Buffer.alloc(CHUNK_BYTES); payload.writeUInt32LE(seq, 0);
    orch.pushChunk({ seq, ts_ms: T0 + seq * CHUNK_MS, payload });
  }
  await clock.advance(CHUNK_MS);
  const stopped = orch.stop(); await clock.advance(60_000); await stopped;
  return { written: (rows.join('').match(/\d+/g) ?? []).map(Number), cuts, errors, legs, rows, rowMs };
}
const indexes = (ws: readonly Word[]): number[] => ws.map((w) => w.i);
const gaps = (r: Told): Cut[] => r.cuts.filter((c) => c.reason === 'word_gap');

afterEach(() => { vi.restoreAllMocks(); });

describe('when the hold starts and ends', () => {
  const asked = (steps: [number | null, number | null][]): boolean[] => { const c = new VendorCatchUp(); return steps.map(([b, w]) => c.holdsWordGap(b, w)); };
  it('starts above 2 s; an unknown position never holds', () => {
    expect([CATCH_UP_STARTS_MS, CATCH_UP_ENDS_MS]).toEqual([2_000, 1_000]);
    expect(asked([[0, null], [1_700, 500], [2_000, 500], [2_001, 500]])).toEqual([false, false, false, true]);
    expect(asked([[null, 500], [1_500, 500], [null, null]])).toEqual([false, false, false]);
  });
  it('ends at 1 s and at the next word: the pause that was running then is not cut on', () => {
    expect(asked([[9_000, 500], [1_500, 500], [1_001, 900], [1_000, 900], [200, 900], [200, 1_500], [1_500, 1_500]])).toEqual([true, true, true, true, true, false, false]);
    expect(asked([[9_000, 500], [900, 4_000], [200, 4_000], [200, 4_600]])).toEqual([true, true, true, false]); // it jumped over the pause in one step
    expect(asked([[9_000, 4_000], [900, 4_000], [200, 4_080], [200, null], [200, 3_990], [200, 7_600]])).toEqual([true, true, true, true, true, false]); // the same word, placed a little differently; a frame without a word
    expect(asked([[9_000, 4_000], [900, 4_000], [200, 700]])).toEqual([true, true, false]); // another connection, its own clock
  });
});

// Speech, a pause of 4.2 s, speech. The first connection answers nothing after 5.6 s of audio; the hang-up at the pause
// gives it up, and the next one is handed everything since. [shift] moves the second stretch by one chunk, so that
// whatever chunk the row is cut on, one of the three has a word beginning there.
describe('a new connection that works through a pause it was handed', () => {
  const SHIFTS = [0, 200, 400]; const SPEEDS = [6, 12, 30];
  it.each(SPEEDS)('🔴 at %d times real time: every word once, wherever the words fall', async (speed) => {
    for (const shift of SHIFTS) {
      const a = words(0, 6_000); const ws = [...a, ...words(10_200 + shift, 24_000, a.length)];
      const r = await record(ws, { seconds: 24, service: (n) => (n === 0 ? { speed: 100, silentAtMs: 5_600 } : { speed }) });
      expect(r.legs.length).toBeGreaterThan(1); // the connection was replaced
      expect({ shift, written: r.written }).toEqual({ shift, written: indexes(ws) });
      expect(r.errors).toEqual([]);
    }
  });
  it('🔴 the same when the pause is still running as it gets back in step, and speech has just begun again', async () => {
    const a = words(0, 6_000);
    for (const [speed, shift] of [[6, 400], [8, 200], [12, 0]] as const) {
      const ws = [...a, ...words(12_000 + shift, 30_000, a.length)];
      expect((await record(ws, { seconds: 30, service: (n) => (n === 0 ? { speed: 100, silentAtMs: 5_600 } : { speed }) })).written).toEqual(indexes(ws));
    }
  });
  it('and once it has caught up, the next pause ends the row again', async () => {
    // A room that is never quiet for the gate, so nothing but this arm can see the second pause.
    const a = words(0, 6_000); const b = words(10_200, 24_000, a.length); const ws = [...a, ...b, ...words(28_200, 34_200, a.length + b.length)];
    const r = await record(ws, { seconds: 35, noisyRoom: true, service: () => ({ speed: 6 }), arrives: (ms) => (ms < 4_000 ? ms : Math.max(ms, 12_400)) });
    expect(gaps(r).map((c) => c.boundary_seq * CHUNK_MS)).toEqual([expect.closeTo(27_000, -3)]);
    expect(r.written).toEqual(indexes(ws));
  });
});

describe('audio that comes late from the phone, on the same connection', () => {
  it.each([3, 6, 12])('🔴 at %d times real time: every word once', async (speed) => {
    for (const shift of [0, 200, 400]) {
      const a = words(0, 6_000); const ws = [...a, ...words(10_200 + shift, 24_000, a.length)];
      const r = await record(ws, { seconds: 24, noisyRoom: true, service: () => ({ speed }), arrives: (ms) => (ms < 4_000 ? ms : Math.max(ms, 12_400)) });
      expect({ shift, written: r.written }).toEqual({ shift, written: indexes(ws) });
    }
  });
});

describe('a recording in which nothing went wrong', () => {
  it('is cut at its pauses as before', async () => {
    const ws: Word[] = []; for (const [from, to] of [[0, 12_000], [16_200, 30_000], [34_200, 48_000], [52_200, 60_000]] as const) ws.push(...words(from, to, ws.length));
    const r = await record(ws, { seconds: 60, noisyRoom: true, service: () => ({ speed: 100 }) });
    expect(gaps(r).map((c) => c.boundary_seq)).toEqual([73, 163, 253]); // 3 s after each last word: the same three before this card
    expect(r.written).toEqual(indexes(ws));
  });
});

describe('a service that never catches up', () => {
  it('does not keep the row open for ever: the overdue arm ends it at a gap between words, no word is lost', async () => {
    // Always 3 s behind, in a room the gate never closes in, a pause of 4 s every 20 s: nothing but the overdue arm is left.
    const ws: Word[] = []; for (let t = 0; t < 400_000; t += 20_000) ws.push(...words(t, t + 16_000, ws.length));
    const r = await record(ws, { seconds: 400, noisyRoom: true, service: () => ({ speed: 100, behindMs: 3_000 }) });
    expect(gaps(r)).toEqual([]);
    expect(r.cuts.filter((c) => c.kind === 'segment').every((c) => c.reason === 'overdue')).toBe(true);
    expect(r.rows.length).toBeGreaterThanOrEqual(4);
    expect(Math.max(...r.rowMs)).toBeLessThan(130_000);
    expect(r.written).toEqual(indexes(ws));
  });
});
