// NR-448 — the connection to the speech service is open and the service has stopped answering.
//
// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §4.3 (the switch, the clock, the limits, the line that is written)
//   docs/rebuild/15-TRANSCRIPTION-FINALS.md, the NR-448 block (what the person sees)
//
// Drives the REAL orchestrator, AudioSession, ring and ladder on a fake clock. The leg is Soniox-shaped: it reports a
// processed position, writes one word per 200 ms chunk (`w<seq>`), and answers the end of the stream with a final. A
// service that has gone silent answers nothing, not even the end of the stream, and raises no error.
// The same rules through the real adapter and the production wiring: `stt-stall-watch-service.test.ts`.

import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { log } from '../src/log';
import { AudioSession } from '../src/stt/audio/session';
import { SttEngineOrchestrator } from '../src/stt/orchestrator-core';
import { SttEngineError, type EngineState, type SttEngine } from '../src/stt/engines/base';
import { bootStallWatch, StallWatch, STALL_WATCH_ENV, RECORDING_STALL_MS, FLUSH_STALL_MS, LAST_FLUSH_STALL_MS, LONG_HOLD_MAX, type StallWatchMode } from '../src/stt/stall-watch';
import { RecordingFailover } from '../src/stt/recording-failover';
import type { PickedRoute, PoolFailover } from '../src/stt/pool-routing';
import { STT_REPLAY_SHORT_EVENT } from '../src/stt/orchestrator-replay';
import { CHUNK_BYTES, CHUNK_MS, FakeClock, T0, drain } from './fixtures/stt-outage-harness';

interface Fault {
  /** Moments of the recording between which this leg answers nothing. */ silent?: [number, number];
  /** The dial is refused after so long. */ refuseMs?: number;
  /** The dial needs so long. */ openMs?: number;
  /** It is so many chunks behind; after the end of the stream it works through them, one every so many ms. */ behind?: { chunks: number; everyMs: number };
  /** It raises an error at this moment. */ breakAt?: number;
  /** It raises an error so long after it was opened. */ breakAfterMs?: number;
  /** It says its words once more while it is being closed. */ talksOnClose?: boolean;
  /** An engine that reports no position. */ blind?: boolean;
  /** It says how far it has heard and has not written a word yet. */ wordless?: boolean;
  /** It answers so many chunks and then nothing any more. */ only?: number;
}

class Leg extends EventEmitter implements SttEngine {
  readonly id = 'soniox' as const; readonly interimShape = 'cumulative' as const; readonly finalsOnlyAtFlush = true;
  private _state: EngineState = 'closed'; readonly seqs: number[] = []; private answered = 0; readonly bornAt: number; closedAt: number | null = null; flushedAt: number | null = null;
  constructor(private readonly clock: FakeClock, private readonly f: Fault) { super(); this.bornAt = clock.now - T0; if (f.breakAt !== undefined) clock.setTimeout(() => this.breakNow(), f.breakAt - this.bornAt); if (f.silent) clock.setTimeout(() => this.answer(), Math.max(0, Math.min(f.silent[1] - this.bornAt, 1e9))); }
  private breakNow(): void { if (this._state === 'open') { this._state = 'failed'; this.emit('error', new SttEngineError('STT_ENGINE_TIMEOUT', 'the service is busy', true)); } }
  get state(): EngineState { return this._state; }
  get ackedAudioMs(): number | undefined { return this.f.blind ? undefined : this.answered * CHUNK_MS; }
  private mute(): boolean { const at = this.clock.now - T0; return this.answered >= (this.f.only ?? Infinity) || (this.f.silent !== undefined && at >= this.f.silent[0] && at < this.f.silent[1]); }
  async open(): Promise<void> {
    if (this.f.openMs) await new Promise<void>((r) => { this.clock.setTimeout(r, this.f.openMs!); });
    if (this.f.refuseMs !== undefined) { await new Promise<void>((r) => { this.clock.setTimeout(r, this.f.refuseMs!); }); throw new Error('connect refused'); }
    this._state = 'open'; if (this.f.breakAfterMs !== undefined) this.clock.setTimeout(() => this.breakNow(), this.f.breakAfterMs);
  }
  words(): string { return this.f.wordless ? '' : this.seqs.slice(0, this.answered).map((s) => `w${s} `).join(''); }
  private answer(): void {
    const upTo = Math.min(this.f.only ?? Infinity, this.seqs.length - (this.f.behind?.chunks ?? 0)); if (this._state !== 'open' || this.mute() || this.answered >= upTo) return;
    this.answered = upTo;
    this.emit('interim', { kind: 'interim', text: this.words(), confidence: 1, language: 'en', audio_proc_ms: this.answered * CHUNK_MS, ...(this.f.wordless ? {} : { hypothesis_last_word_ms: this.answered * CHUNK_MS }) });
  }
  push(chunk: Buffer): void { this.seqs.push(chunk.readUInt32LE(0)); this.answer(); }
  flush(): Promise<void> {
    if (this._state !== 'open') return Promise.resolve();
    this.flushedAt = this.clock.now - T0;
    if (this.f.behind) { const { everyMs } = this.f.behind; const step = (): void => { this.answered = Math.min(this.seqs.length, this.answered + 1); if (this._state === 'open') this.clock.setTimeout(step, everyMs); }; this.clock.setTimeout(step, everyMs); return new Promise(() => undefined); }
    return new Promise((resolve) => { const say = (): void => {
      if (this._state !== 'open') { resolve(); return; }
      if (this.mute()) { this.clock.setTimeout(say, 100); return; }
      this.answered = this.seqs.length;
      this.emit('final', { kind: 'final', text: this.words(), confidence: 1, language: 'en', duration_ms: 0, audio_proc_floor_ms: this.answered * CHUNK_MS });
      resolve();
    }; this.clock.setTimeout(say, 200); });
  }
  async close(): Promise<void> {
    if (this.f.talksOnClose && this._state === 'open') { this.answered = this.seqs.length; this.emit('interim', { kind: 'interim', text: `OLD ${this.words()}`, confidence: 1, language: 'en', audio_proc_ms: this.answered * CHUNK_MS }); this.emit('final', { kind: 'final', text: `OLD ${this.words()}`, confidence: 1, language: 'en', duration_ms: 0 }); }
    this._state = 'closed'; this.closedAt ??= this.clock.now - T0;
  }
}

interface Pressed { legs: Leg[]; events: [number, string, Record<string, unknown>][]; text: string; words: number[]; errors: string[]; releasedAt: number; endedAt: number; lines: Record<string, unknown>[]; acts: Record<string, unknown>[] }
const picked = (id: string): PickedRoute => ({ id, routing: {} as PickedRoute['routing'] });
const TWO_ROUTES = { stallMs: RECORDING_STALL_MS, circuit: { noteFailure: () => undefined }, pick: () => picked('first'), other: (_: string, id: string) => (id === 'first' ? picked('second') : null) } as unknown as PoolFailover;
/** One press. [fault] answers for each dial; [quiet] = stretches of the recording in which nobody speaks. */
async function press(o: { seconds: number; /** A second route is configured and its switch is on. */ twoRoutes?: boolean; watch?: StallWatchMode; fault: (dial: number, atMs: number) => Fault; declared?: boolean; quiet?: [number, number][]; continuous?: boolean; cut?: { softMs: number; graceMs: number }; leaveAfterMs?: number; /** What is left of the month. */ minutesMs?: number; warned?: (m: string, x?: unknown) => void }): Promise<Pressed> {
  const clock = new FakeClock(T0); const lines: Record<string, unknown>[] = []; const acts: Record<string, unknown>[] = [];
  vi.spyOn(log, 'info').mockImplementation((m: string, x?: unknown) => { if (m === 'stt.stall summary') lines.push(x as Record<string, unknown>); if (m.startsWith('stt.stall one more')) acts.push(x as Record<string, unknown>); });
  vi.spyOn(log, 'warn').mockImplementation(o.warned ?? (() => undefined)); vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const session = new AudioSession({ now: clock.nowFn, setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout, hardLimitMs: 3_600_000 }); if (o.minutesMs !== undefined) session.setQuotaBudgetMs(o.minutesMs); session.start();
  const legs: Leg[] = []; const at = (): number => clock.now - T0; let speaking = true;
  const failover = o.twoRoutes ? new RecordingFailover(TWO_ROUTES, 'en') : undefined;
  const orch = new SttEngineOrchestrator(session, () => { failover?.routeForLeg('en'); const l = new Leg(clock, o.fault(legs.length, at())); legs.push(l); return l; }, {
    now: clock.nowFn, setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout, softSegmentMs: o.cut?.softMs ?? 600_000, softSegmentGraceMs: o.cut?.graceMs ?? 600_000, shouldFeedEngine: () => speaking,
    ...(o.continuous ? { continuous: true } : {}), ...(o.watch ? { stallWatch: o.watch } : {}), ...(failover ? { failover } : {}),
  });
  orch.segmentNotTranscribedDeclared = o.declared !== false;
  const events: Pressed['events'] = [];
  for (const e of ['interim', 'final', 'error', 'engine-status']) orch.on(e, (p: Record<string, unknown>) => { events.push([at(), e, { ...p }]); });
  const started = orch.start({ language: 'en', mode: 'realtime' }); await drain();
  const n = (o.seconds * 1_000) / CHUNK_MS; const said: number[] = [];
  for (let seq = 0; seq < n; seq++) {
    const t = seq * CHUNK_MS; speaking = !(o.quiet ?? []).some(([a, b]) => t >= a && t < b); if (speaking) said.push(seq);
    const payload = Buffer.alloc(CHUNK_BYTES, 0x40); payload.writeUInt32LE(seq, 0);
    orch.pushChunk({ seq, ts_ms: clock.now, payload }); await clock.advance(CHUNK_MS);
  }
  const releasedAt = at(); let endedAt = -1; const done = orch.stop().then(() => { endedAt = at(); }); await drain(); if (o.leaveAfterMs !== undefined) { await clock.advance(o.leaveAfterMs); orch.removeAllListeners(); void orch.close(); } await clock.advance(200_000); await started; await done; await orch.close(); await orch.close();
  const rows = new Map<unknown, string>(); for (const [, e, p] of events) if (e === 'interim' || e === 'final') rows.set(p['segment_idx'], String(p['text']));
  const text = [...rows.values()].join(' '); const words = [...text.matchAll(/w(\d+)/g)].map((m) => Number(m[1]));
  return { legs, events, text, words, errors: events.filter(([, e]) => e === 'error').map(([t, , p]) => `${String(p['code'])}${p['retryable'] ? ' retryable' : ''}@${t - releasedAt}`), releasedAt, endedAt, lines, acts };
}
const all = (seconds: number): number[] => Array.from({ length: seconds * 5 }, (_, i) => i);
const finals = (p: Pressed): number => p.events.filter(([, e, x]) => e === 'final' && x['is_segment'] === false).length;
const EVER = 1e9;

afterEach(() => { vi.restoreAllMocks(); });

describe('the switch', () => {
  const read = (v: string | undefined): { mode: StallWatchMode | null; said: string[]; warned: string[] } => {
    const said: string[] = [], warned: string[] = [];
    vi.spyOn(log, 'info').mockImplementation((m: string, x?: unknown) => { said.push(`${m} ${JSON.stringify(x ?? {})}`); });
    vi.spyOn(log, 'warn').mockImplementation((m: string, x?: unknown) => { warned.push(`${m} ${JSON.stringify(x ?? {})}`); });
    return { mode: bootStallWatch(v === undefined ? {} : { [STALL_WATCH_ENV]: v }), said, warned };
  };
  it.each([undefined, '', '  ', 'off'])('%j is off, and nothing is written', (v) => { expect(read(v)).toEqual({ mode: null, said: [], warned: [] }); });
  it.each(['observe', 'on', ' on '] as const)('%j is read, and the log says so once', (v) => {
    const r = read(v); expect(r.mode).toBe(v.trim()); expect(r.said).toHaveLength(1); expect(r.said[0]).toContain(v.trim()); expect(r.warned).toEqual([]);
  });
  it.each(['true', '1', 'ON', 'observed', 'sekret-1'])('%j is not known: off, a warning that names the key and not the value, and no refusal to start', (v) => {
    const r = read(v); expect(r.mode).toBeNull(); expect(r.said).toEqual([]); expect(r.warned).toHaveLength(1);
    expect(r.warned[0]).toContain(STALL_WATCH_ENV); if (v.length > 4) expect(r.warned[0]).not.toContain(v);
  });
});

describe('the clock', () => {
  const LEG = {};
  /** Chunks of 200 ms: [seconds, position gained per second, owed ms, handed over]. Returns when (s) it said "stalled", or null. */
  const run = (parts: [number, number, number, boolean?][], limit = RECORDING_STALL_MS): number | null => {
    const w = new StallWatch('on'); let pos = 0, t = 0;
    for (const [s, gain, owed, fed] of parts) for (let i = 0; i < s * 5; i++) { t += 200; w.chunkStep(t); pos += gain / 5; if (w.recording(LEG, pos, owed, 200, fed !== false, limit)) return t / 1000; }
    return null;
  };
  it('six seconds without moving, with two seconds unanswered: stalled, not a moment sooner', () => {
    expect(run([[10, 1000, 400], [20, 0, 2000]])).toBe(16);
    expect(run([[10, 1000, 400], [20, 0, 1999]]), 'too little unanswered: it may be a pause').toBeNull();
  });
  it('a healthy stop of 5.8 s after a second in which it moved is not one: the second before does not count', () => {
    expect(run([[10, 1000, 400], [1, 300, 2000], [5.8, 0, 3000], [3, 2000, 2000], [5.8, 0, 3000], [3, 2000, 2000]])).toBeNull();
    expect(run([[10, 1000, 400], [1, 300, 2000], [6.2, 0, 3000]]), 'control: a longer one is').not.toBeNull();
  });
  it('creeping is not moving: a fifth of real time is stalled, a third is a slow service', () => {
    expect(run([[60, 200, 9000]])).not.toBeNull();
    expect(run([[60, 334, 9000]])).toBeNull();
  });
  it('sound the gate keeps back does not count while less than 2 s is unanswered', () => {
    expect(run([[10, 1000, 400], [30, 0, 400, false], [3, 0, 2000]]), 'the first slow answer after a pause for thought').toBeNull();
    expect(run([[10, 1000, 400], [30, 0, 2200, false]]), 'a short sentence nobody answered, then a pause').toBe(16);
  });
  it('one chunk adds at most 0.4 s, however long nothing came: the relay or the phone\'s network was held up', () => {
    const w = new StallWatch('on'); expect([w.chunkStep(1_000), w.chunkStep(1_200), w.chunkStep(9_000), w.chunkStep(9_000), w.chunkStep(9_300)]).toEqual([0, 200, 400, 0, 300]);
  });
  it('a new connection starts from zero', () => {
    const w = new StallWatch('on'); const a = {}, b = {}; for (let i = 0; i < 20; i++) w.recording(a, 0, 3000, 200, true, null);
    expect(w.recording(b, 0, 3000, 200, true, 4_000)).toBe(false); expect(w.recording(a, 0, 3000, 200, true, 1), 'control').toBe(false);
    for (let i = 0; i < 19; i++) expect(w.recording(a, 0, 3000, 200, true, 4_000)).toBe(false); expect(w.recording(a, 0, 3000, 200, true, 4_000)).toBe(true);
  });
  it('silence from before the release counts only when 2 s were unanswered by then', () => {
    const at = (owed: number): number => { const w = new StallWatch('on'); w.recording(LEG, 1, 3000, 0, true, null); for (let i = 0; i < 15; i++) w.recording(LEG, 1, 3000, 200, true, null); w.flushBegins(LEG, 1, owed, true); return w.flushStillMs; };
    expect(at(2_000)).toBe(3_000); expect(at(1_800)).toBe(0);
  });
});

describe('while recording', () => {
  const silentFrom = (ms: number) => (dial: number): Fault => (dial === 0 ? { silent: [ms, EVER], talksOnClose: true } : {});
  it('on: given up after 6 s, dialled again, every word once, and what the old connection still says is not heard', async () => {
    const p = await press({ seconds: 40, watch: 'on', fault: silentFrom(20_000) });
    expect(p.legs).toHaveLength(2); expect(p.legs[0]!.closedAt).toBeGreaterThanOrEqual(25_800); expect(p.legs[0]!.closedAt).toBeLessThan(26_400); expect(p.legs[1]!.bornAt - p.legs[0]!.closedAt!).toBeLessThanOrEqual(1_000);
    expect(p.words).toEqual(all(40)); expect(p.text).not.toContain('OLD'); expect(p.errors).toEqual([]);
    expect(p.events.filter(([, e]) => e === 'engine-status').map(([, , s]) => s['status'])).toEqual(['ready', 'reconnecting', 'ready']);
    expect(p.lines[0]).toMatchObject({ stops: 1, would_stop_recording: true, recording_moved_again: false });
  });
  it('observe: nothing is done, everything the client gets is what it gets with the switch off, and the line says how long', async () => {
    const [off, seen] = [await press({ seconds: 40, fault: silentFrom(20_000) }), await press({ seconds: 40, watch: 'observe', fault: silentFrom(20_000) })];
    expect(seen.events).toEqual(off.events); expect(seen.endedAt).toBe(off.endedAt); expect(seen.legs).toHaveLength(1); expect(off.errors, 'control: that recording is lost').toHaveLength(1);
    expect(off.lines).toEqual([]); expect(seen.lines).toHaveLength(1);
    expect(seen.lines[0]).toMatchObject({ stops: 0, would_stop_recording: true, would_stop_release: true }); expect(seen.lines[0]!['still_ms']).toBeGreaterThan(19_000);
  });
  it('the line has these fields and no other, and only numbers and yes or no', async () => {
    const p = await press({ seconds: 20, watch: 'observe', fault: () => ({ silent: [10_000, 13_800] }) });
    expect(Object.keys(p.lines[0]!).sort()).toEqual(['cut_moved_again', 'cut_still_ms', 'first_answer_ms', 'no_first_answer_ms', 'owed_ms', 'quiet_owed_max_ms', 'quiet_owed_ms', 'quiet_still_ms', 'recording_moved_again', 'release_moved_again', 'release_still_ms', 'release_wait_ms', 'still_ms', 'stops', 'would_stop_cut', 'would_stop_recording', 'would_stop_release']);
    for (const v of Object.values(p.lines[0]!)) expect(v === null || ['number', 'boolean'].includes(typeof v)).toBe(true);
    expect(p.lines[0]).toMatchObject({ would_stop_recording: false, would_stop_cut: false, would_stop_release: false, stops: 0, release_wait_ms: 200 });
    expect(p.lines[0]!['still_ms']).toBeGreaterThan(3_400); expect(p.lines[0]!['still_ms']).toBeLessThan(4_200);
  });
  it('on: healthy stops of 3.85 s and of 5 s cost nothing', async () => {
    const p = await press({ seconds: 60, watch: 'on', fault: () => ({ silent: [20_000, 25_000] }) });
    expect(p.legs).toHaveLength(1); expect(p.words).toEqual(all(60)); expect(p.lines[0]).toMatchObject({ stops: 0, would_stop_recording: false });
  });
  it('on: a pause for thought is not a silence of the service', async () => {
    const p = await press({ seconds: 30, watch: 'on', quiet: [[10_000, 16_000]], fault: () => ({ silent: [15_900, 20_600] }) }); // the first answer after the pause is slow, too
    expect(p.lines[0]).toMatchObject({ stops: 0 }); expect(p.legs).toHaveLength(1);
  });
  it('on: a connection that needed long to open is not judged for that time', async () => {
    const p = await press({ seconds: 20, watch: 'on', fault: () => ({ openMs: 4_800, silent: [0, 7_600] }) }); // its first answer 2.8 s after it opened
    expect(p.legs).toHaveLength(1); expect(p.words).toEqual(all(20)); expect(p.lines[0]).toMatchObject({ stops: 0 });
  });
  it('an engine that reports no position is left alone in every mode, and no line is written', async () => {
    for (const watch of ['observe', 'on'] as const) { const p = await press({ seconds: 40, watch, fault: () => ({ blind: true, silent: [20_000, EVER] }) }); expect(p.legs).toHaveLength(1); expect(p.lines).toEqual([]); }
  });
  it('on: silent on every connection: it goes on trying, and the end is said', async () => {
    const p = await press({ seconds: 90, watch: 'on', fault: (_d, at) => ({ silent: [Math.max(at, 10_000), EVER] }) });
    expect(p.legs.length).toBeGreaterThan(4); expect(p.errors).toHaveLength(1); expect(p.errors[0]).toMatch(/^STT_ENGINE_TIMEOUT@/); expect(finals(p)).toBe(0); expect(p.endedAt - p.releasedAt).toBeLessThanOrEqual(12_000);
    expect(p.legs.every((l) => l.closedAt !== null)).toBe(true);
  });
});

describe('after the release', () => {
  const lastSecond = (more: (dial: number) => Fault) => (dial: number): Fault => (dial === 0 ? { silent: [19_000, EVER] } : more(dial));
  it('on: four seconds without an answer, one more connection, the whole text', async () => {
    const p = await press({ seconds: 20, watch: 'on', fault: lastSecond(() => ({})) });
    expect(p.legs).toHaveLength(2); expect(p.words).toEqual(all(20)); expect(p.errors).toEqual([]); expect(finals(p)).toBe(1); expect(p.endedAt - p.releasedAt).toBeLessThanOrEqual(5_000);
    expect(p.acts).toEqual([expect.objectContaining({ ended: 'answered' })]); expect(p.lines[0]).toMatchObject({ would_stop_release: true });
    const off = await press({ seconds: 20, fault: lastSecond(() => ({})) }); expect(off.legs, 'control').toHaveLength(1); expect(off.errors).toHaveLength(1); expect(finals(off)).toBe(0);
  });
  it('on: silence that began well before the release is part of the four seconds', async () => {
    const p = await press({ seconds: 20, watch: 'on', fault: (d) => (d === 0 ? { silent: [16_600, EVER] } : {}) });
    expect(p.words).toEqual(all(20)); expect(p.legs[1]!.bornAt - p.releasedAt).toBeLessThanOrEqual(1_000);
  });
  it('on: the new connection is silent too: one dial, not two, and the end is said within 11 s', async () => {
    const p = await press({ seconds: 20, watch: 'on', fault: lastSecond(() => ({ silent: [0, EVER] })) });
    expect(p.legs).toHaveLength(2); expect(p.errors).toHaveLength(1); expect(p.errors[0]).toMatch(/^STT_ENGINE_TIMEOUT@/); expect(finals(p)).toBe(0); expect(p.endedAt - p.releasedAt).toBeLessThanOrEqual(11_000); expect(p.acts).toEqual([expect.objectContaining({ ended: 'silent' })]);
  });
  it('on: the new connection does not open: the end is said within 7 s, not after the usual 5 s of a dial', async () => {
    const p = await press({ seconds: 20, watch: 'on', fault: lastSecond(() => ({ openMs: 60_000 })) });
    expect(p.legs).toHaveLength(2); expect(p.errors).toHaveLength(1); expect(p.endedAt - p.releasedAt).toBeLessThanOrEqual(7_100); expect(p.acts).toEqual([expect.objectContaining({ ended: 'no_connection' })]); expect(p.legs[1]!.closedAt).not.toBeNull();
  });
  it('on: with little unanswered the ordinary 3 s come first, and the same one connection follows', async () => {
    const p = await press({ seconds: 20, watch: 'on', fault: (d) => (d === 0 ? { silent: [19_500, EVER] } : {}) });
    expect(p.legs).toHaveLength(2); expect(p.legs[1]!.bornAt - p.releasedAt).toBeLessThan(3_900); expect(p.words).toEqual(all(20)); expect(p.errors).toEqual([]);
  });
  it('on: the new connection breaks under the last words: that is said once', async () => {
    const p = await press({ seconds: 20, watch: 'on', fault: lastSecond(() => ({ silent: [0, EVER], breakAfterMs: 300 })) });
    expect(p.legs).toHaveLength(2); expect(p.errors).toHaveLength(1); expect(p.errors[0]).toMatch(/^STT_ENGINE_TIMEOUT@/); expect(finals(p)).toBe(0);
  });
  it('on: the recording is thrown away while the new connection is being made: nobody is told anything, nothing stays open', async () => {
    const p = await press({ seconds: 20, watch: 'on', leaveAfterMs: 4_000, fault: lastSecond(() => ({ openMs: 1_500 })) });
    expect(p.legs).toHaveLength(2); expect(p.errors).toEqual([]); expect(finals(p)).toBe(0); expect(p.legs.every((l) => l.closedAt !== null)).toBe(true);
  });
  it('on: a service that is behind and moving is waited for, as today', async () => {
    const p = await press({ seconds: 20, watch: 'on', fault: () => ({ behind: { chunks: 20, everyMs: 500 } }) }); // 4 s behind, at 0.4 of real time: 10 s of work, and the cap is 7 s
    const off = await press({ seconds: 20, fault: () => ({ behind: { chunks: 20, everyMs: 500 } }) });
    expect(p.legs).toHaveLength(1); expect(p.acts).toEqual([]); expect(p.events).toEqual(off.events); expect(p.errors[0]).toMatch(/^STT_ENGINE_TIMEOUT@7/);
  });
  it('on: a dial already made for this release was the one', async () => {
    // Given up at about 6 s; the release falls into the dial that follows, and the connection it opens is silent.
    const p = await press({ seconds: 8, watch: 'on', fault: (d) => (d === 0 ? { silent: [400, EVER] } : { openMs: 900, silent: [0, EVER] }) });
    expect(p.legs).toHaveLength(2); expect(p.legs[1]!.bornAt).toBeLessThan(p.releasedAt); expect(p.acts).toEqual([]); expect(p.errors).toHaveLength(1); expect(p.endedAt - p.releasedAt).toBeLessThanOrEqual(15_000);
  });
});

describe('at a row cut', () => {
  const cut = { softMs: 10_000, graceMs: 3_000 };
  it('on: the flush of the cut waits 4 s for a silent service, not 3 s and everything it owes, and the words go to the next connection', async () => {
    const at = async (watch?: StallWatchMode): Promise<{ p: Pressed; waited: number }> => { const p = await press({ seconds: 30, ...(watch ? { watch } : {}), cut, quiet: [[11_000, 12_000]], fault: (d) => (d === 0 ? { silent: [8_000, EVER] } : {}) }); return { p, waited: p.legs[0]!.closedAt! - p.legs[0]!.flushedAt! }; };
    const [on, off] = [await at('on'), await at()];
    expect(on.waited).toBeLessThanOrEqual(FLUSH_STALL_MS); expect(off.waited, 'control').toBeGreaterThan(FLUSH_STALL_MS + 500);
    expect(on.p.words).toEqual(all(30)); expect(on.p.lines[0]).toMatchObject({ would_stop_cut: true });
  });
  it('on: a healthy service that needs 3 s for the flush of a cut is waited for: the sound that keeps coming does not count a second time', async () => {
    const p = await press({ seconds: 30, watch: 'on', cut, quiet: [[11_000, 12_000]], fault: (d) => (d === 0 ? { silent: [11_000, 14_400] } : {}) });
    expect(p.legs[0]!.flushedAt).toBeGreaterThan(10_900); expect(p.legs[0]!.flushedAt).toBeLessThan(12_100); expect(p.lines[0]).toMatchObject({ stops: 0, would_stop_cut: false }); expect(p.legs[0]!.closedAt! - p.legs[0]!.flushedAt!).toBeGreaterThan(2_000); expect(p.words).toContain(149);
  });
});

describe('a client that is not told about losses', () => {
  const stopped = (second: Fault) => (d: number): Fault => (d === 0 ? { silent: [10_000, EVER] } : second);
  it('on: released while the new connection is being dialled: it is waited for, and the text is whole', async () => {
    const p = await press({ seconds: 17.4, watch: 'on', declared: false, fault: stopped({ openMs: 900 }) });
    expect(p.legs[1]!.bornAt, 'the dial really was under way').toBeLessThan(p.releasedAt); expect(p.words).toEqual(all(17.4)); expect(p.errors).toEqual([]);
  });
  it('on: that dial fails: the recording ends as it did before the watch, never as a text with its end missing and not a word about it', async () => {
    const p = await press({ seconds: 17.4, watch: 'on', declared: false, fault: stopped({ refuseMs: 900 }) });
    expect(p.errors).toHaveLength(1); expect(p.errors[0]).toMatch(/^STT_ENGINE_TIMEOUT@/); expect(finals(p)).toBe(0);
    const told = await press({ seconds: 17.4, watch: 'on', fault: stopped({ refuseMs: 900 }) }); expect(told.errors[0], 'a client that declared it gets its own code, and the text').toMatch(/^STT_SEGMENT_NOT_TRANSCRIBED@/); expect(finals(told)).toBe(1);
  });
  it('on: the last connection breaks while the last words are fetched: the end is said, not left to the phone\'s own 15 s', async () => {
    const p = await press({ seconds: 17.6, watch: 'on', declared: false, fault: stopped({ silent: [0, EVER], breakAfterMs: 500 }) });
    expect(p.errors.filter((e) => !e.includes('retryable'))).toEqual([expect.stringMatching(/^STT_ENGINE_TIMEOUT@/)]); expect(finals(p)).toBe(0);
  });
  it('on: the same when not one word had been heard before', async () => {
    const p = await press({ seconds: 7.6, watch: 'on', declared: false, fault: (d) => (d === 0 ? { silent: [0, EVER] } : { silent: [0, EVER], breakAfterMs: 500 }) });
    expect(p.lines[0]).toMatchObject({ stops: 1 }); expect(p.errors.filter((e) => !e.includes('retryable'))).toEqual([expect.stringMatching(/^STT_ENGINE_TIMEOUT@/)]); expect(finals(p)).toBe(0);
  });
  it('on: the same when the silence was noticed at a row cut', async () => {
    const p = await press({ seconds: 14, watch: 'on', declared: false, cut: { softMs: 10_000, graceMs: 3_000 }, quiet: [[11_000, 12_000]], fault: (d) => (d === 0 ? { silent: [8_000, EVER] } : { refuseMs: 100 }) });
    expect(p.lines[0]).toMatchObject({ would_stop_cut: true, would_stop_recording: false }); expect(p.errors.filter((e) => !e.includes('retryable')).length).toBeGreaterThan(0);
  });
  it('on: once a later connection has answered, a connection that breaks by itself is again today\'s case', async () => {
    const p = await press({ seconds: 27.4, watch: 'on', declared: false, fault: (d) => (d === 0 ? { silent: [10_000, EVER] } : d === 1 ? { breakAt: 26_000 } : { refuseMs: 900 }) });
    expect(p.lines[0]).toMatchObject({ stops: 1 }); expect(finals(p)).toBe(1); expect(p.errors).toEqual([]);
  });
  it('on: a connection that broke by itself keeps today\'s rule (book 15 §6 G-23)', async () => {
    const broke = (d: number): Fault => (d === 0 ? { breakAt: 16_000 } : { refuseMs: 900 });
    const [on, off] = [await press({ seconds: 17.4, watch: 'on', declared: false, fault: broke }), await press({ seconds: 17.4, declared: false, fault: broke })];
    expect(on.events).toEqual(off.events); expect(finals(on)).toBe(1); expect(on.errors).toEqual([]);
  });
});

// What the independent review found, or found untested.

describe('would it have been wrong? what the line answers in observe', () => {
  const line = async (seconds: number, silent: [number, number], more: Partial<Parameters<typeof press>[0]> = {}): Promise<Record<string, unknown>> => {
    const p = await press({ seconds, watch: 'observe', fault: (d) => (d === 0 ? { silent } : {}), ...more }); expect(p.lines).toHaveLength(1); expect(p.lines[0]!['stops']).toBe(0); return p.lines[0]!;
  };
  it('while recording: it came back by itself, it never came back, the limit was not reached', async () => {
    expect(await line(40, [20_000, 28_000])).toMatchObject({ would_stop_recording: true, recording_moved_again: true, cut_moved_again: null, release_moved_again: null });
    expect(await line(40, [20_000, EVER])).toMatchObject({ would_stop_recording: true, recording_moved_again: false });
    expect(await line(40, [20_000, 25_000])).toMatchObject({ would_stop_recording: false, recording_moved_again: null });
  });
  it('one that came back and one that did not: the no is not hidden, whichever was first', () => {
    const said: Record<string, unknown>[] = []; vi.spyOn(log, 'info').mockImplementation((_m: string, x?: unknown) => { said.push(x as Record<string, unknown>); });
    for (const back of [[true, false], [false, true], [true, true]]) {
      const w = new StallWatch('observe');
      for (const b of back) { const leg = {}; w.recording(leg, 1_000, 3_000, 0, true, null); for (let i = 0; i < 40; i++) w.recording(leg, 1_000, 3_000, 200, true, null); if (b) w.recording(leg, 3_000, 1_000, 200, true, null); }
      w.end();
    }
    expect(said.map((l) => [l['would_stop_recording'], l['recording_moved_again']])).toEqual([[true, false], [true, false], [true, true]]);
  });
  it('it came back only for the closing words: that is back', async () => { expect(await line(40, [30_000, 40_500])).toMatchObject({ would_stop_recording: true, recording_moved_again: true }); });
  it('at the release: an answer later than the limit is written down, with the yes', async () => {
    expect(await line(20, [16_600, 23_000])).toMatchObject({ would_stop_release: true, release_moved_again: true });
    expect(await line(20, [16_600, EVER])).toMatchObject({ would_stop_release: true, release_moved_again: false });
    expect(await line(20, [18_000, 21_800])).toMatchObject({ would_stop_release: false, release_moved_again: null });
  });
  it('at a row cut: the same', async () => {
    const cut = { cut: { softMs: 10_000, graceMs: 3_000 }, quiet: [[11_000, 12_000]] as [number, number][] };
    expect(await line(30, [8_000, 16_000], cut)).toMatchObject({ would_stop_cut: true, cut_moved_again: true });
    expect(await line(30, [8_000, EVER], cut)).toMatchObject({ would_stop_cut: true, cut_moved_again: false });
    expect(await line(30, [11_000, 14_000], cut)).toMatchObject({ would_stop_cut: false, cut_moved_again: null });
  });
  it('a cut that ran into its ordinary cap while the service stood still counts', async () => {
    const w = new StallWatch('observe'); const leg = {}; w.recording(leg, 5_000, 200, 200, true, null);
    w.flushBegins(leg, 5_000, 200, false); for (let i = 0; i < 12; i++) w.flushTick(leg, 5_000, 250); w.flushEnds(leg, false, 3_200);
    const moved = new StallWatch('observe'); moved.recording(leg, 5_000, 200, 200, true, null);
    moved.flushBegins(leg, 5_000, 200, false); for (let i = 0; i < 12; i++) moved.flushTick(leg, 5_000 + 300 * i, 250); moved.flushEnds(leg, false, 3_200);
    const said: unknown[] = []; vi.spyOn(log, 'info').mockImplementation((_m: string, x?: unknown) => { said.push(x); }); w.end(); moved.end();
    expect(said).toEqual([expect.objectContaining({ would_stop_cut: true, cut_moved_again: false, stops: 0 }), expect.objectContaining({ would_stop_cut: false, cut_moved_again: null })]);
  });
  it('we ended the recording (minutes used up): nobody was waiting, so no waiting time', async () => {
    expect(await line(20, [EVER, EVER], { minutesMs: 15_000 })).toMatchObject({ release_wait_ms: null, release_still_ms: null, would_stop_release: false });
  });
});

describe('how long a new connection takes for its first answer', () => {
  const said = async (o: Partial<Parameters<typeof press>[0]> & { fault: (d: number, atMs: number) => Fault }): Promise<[unknown, unknown]> => { const p = await press({ seconds: 20, watch: 'observe', ...o }); expect(p.lines).toHaveLength(1); return [p.lines[0]!['first_answer_ms'], p.lines[0]!['no_first_answer_ms']]; };
  it('the slowest of the recording, from the first sound it was given, not from the dial', async () => {
    const [slow, none] = await said({ fault: () => ({ openMs: 2_000, silent: [0, 5_000] }) }); expect(slow).toBeGreaterThanOrEqual(2_800); expect(slow).toBeLessThanOrEqual(3_200); expect(none).toBeNull();
    expect((await said({ fault: () => ({}) }))[0]).toBeLessThanOrEqual(200);
    const [second] = await said({ fault: (d, atMs) => (d === 0 ? { breakAt: 10_000 } : { silent: [0, atMs + 3_600] }) }); expect(second).toBeGreaterThanOrEqual(3_400); expect(second).toBeLessThanOrEqual(4_000);
    const [first] = await said({ fault: (d) => (d === 0 ? { silent: [0, 3_000], breakAt: 10_000 } : {}) }); expect(first, 'the slowest, not the last').toBeGreaterThanOrEqual(2_800);
  });
  it('the closing words are a first answer, also when the position never moved; and no sound means no number', async () => {
    const out: Record<string, unknown>[] = []; vi.spyOn(log, 'info').mockImplementation((_m: string, x?: unknown) => { out.push(x as Record<string, unknown>); });
    const w = new StallWatch('observe'); const leg = {}; w.flushBegins(leg, 0, 800, true); for (let i = 0; i < 6; i++) w.flushTick(leg, 0, 250); w.flushEnds(leg, true, null); w.end();
    expect(out[0]).toMatchObject({ first_answer_ms: 1_500, no_first_answer_ms: null });
    expect(await said({ quiet: [[0, 20_000]], fault: () => ({}) })).toEqual([null, null]);
  });
  it('one that never answers has its own number: the slowest must not vanish', async () => {
    const [slow, none] = await said({ seconds: 5, fault: () => ({ silent: [0, EVER] }) }); expect(slow).toBeNull(); expect(none).toBeGreaterThanOrEqual(7_000);
    expect(await said({ seconds: 5, watch: 'on', fault: (d) => (d === 0 ? { silent: [0, EVER] } : {}) })).toEqual([expect.any(Number), expect.any(Number)]);
  });
  it('an answer that comes only with the closing words counts', async () => {
    const [slow, none] = await said({ seconds: 2, fault: () => ({ silent: [0, 3_500] }) }); expect(slow).toBeGreaterThanOrEqual(3_200); expect(slow).toBeLessThanOrEqual(3_800); expect(none).toBeNull();
  });
  it('a pause right after the first sound does not count: the service has nothing to do', async () => {
    const [slow] = await said({ quiet: [[400, 9_000]], fault: () => ({ silent: [0, 9_300] }) }); expect(slow).toBeLessThan(1_500);
  });
  it('nor does a hole in the network of the phone', () => {
    const w = new StallWatch('observe'); const leg = {}; const out: Record<string, unknown>[] = []; vi.spyOn(log, 'info').mockImplementation((_m: string, x?: unknown) => { out.push(x as Record<string, unknown>); });
    w.chunkStep(0); w.recording(leg, 0, 200, w.chunkStep(200), true, null); w.recording(leg, 400, 0, w.chunkStep(9_000), true, null); w.end();
    expect(out[0]).toMatchObject({ first_answer_ms: 600, no_first_answer_ms: null });
  });
});

describe('the last connection', () => {
  const slow = (firstAnswerMs: number) => (dial: number, atMs: number): Fault => (dial === 0 ? { silent: [19_000, EVER] } : { silent: [0, atMs + firstAnswerMs] });
  it('on: the connection dialled after the release is given 6 s for its first answer', async () => {
    const p = await press({ seconds: 20, watch: 'on', fault: slow(5_300) });
    expect(p.legs).toHaveLength(2); expect(p.words).toEqual(all(20)); expect(p.errors).toEqual([]); expect(p.lines[0], 'that is the other connection; the silent one never came back').toMatchObject({ would_stop_release: true, release_moved_again: false });
  });
  it('… also when its ordinary cap is shorter, because hardly anything was unanswered', async () => {
    const p = await press({ seconds: 20, watch: 'on', fault: (d, atMs) => (d === 0 ? { silent: [19_700, EVER] } : { silent: [0, atMs + 5_300] }) });
    expect(p.legs).toHaveLength(2); expect(p.words).toEqual(all(20)); expect(p.errors).toEqual([]);
  });
  it('… and not more: after that the end is said', async () => {
    const p = await press({ seconds: 20, watch: 'on', fault: slow(60_000) });
    expect(p.errors).toHaveLength(1); const waited = p.endedAt - p.legs[1]!.bornAt; expect(waited).toBeGreaterThan(LAST_FLUSH_STALL_MS - 500); expect(waited).toBeLessThanOrEqual(LAST_FLUSH_STALL_MS + 500);
  });
  it('… the same when that connection was dialled by the older way: the silence was judged before the release, and the dials that followed failed', async () => {
    const fault = (firstAnswerMs: number) => (d: number, atMs: number): Fault => (d === 0 ? { silent: [12_000, EVER] } : atMs < 20_000 ? { refuseMs: 100 } : { silent: [0, atMs + firstAnswerMs] });
    const p = await press({ seconds: 20, watch: 'on', fault: fault(5_300) }); const last = p.legs.at(-1)!;
    expect(p.acts, 'not by the watch').toEqual([]); expect(last.bornAt, 'after the release').toBeGreaterThanOrEqual(p.releasedAt);
    expect(p.words).toEqual(all(20)); expect(p.errors.filter((e) => !e.includes('retryable'))).toEqual([]);
    const not = await press({ seconds: 20, watch: 'on', fault: fault(60_000) }); expect(finals(not)).toBe(0); expect(not.endedAt - not.legs.at(-1)!.bornAt, 'and not more').toBeLessThanOrEqual(LAST_FLUSH_STALL_MS + 700);
  });
  it('observe: that connection gets what it gets today', async () => {
    const fault = (d: number, atMs: number): Fault => (d === 0 ? { breakAt: 19_600 } : atMs < 20_000 ? { refuseMs: 100 } : { silent: [0, atMs + 60_000] });
    const [seen, off] = [await press({ seconds: 20, watch: 'observe', fault }), await press({ seconds: 20, fault })]; expect(off.legs.at(-1)!.bornAt, 'dialled after the release').toBeGreaterThanOrEqual(off.releasedAt);
    expect(off.endedAt - off.legs.at(-1)!.bornAt, 'today it waits longer than our 6 s').toBeGreaterThan(LAST_FLUSH_STALL_MS + 1_000); expect(seen.events).toEqual(off.events); expect(seen.endedAt).toBe(off.endedAt);
  });
  it('on: the minutes run out while the service is silent: one new connection is made, and the last words come', async () => {
    const p = await press({ seconds: 25, watch: 'on', minutesMs: 20_000, fault: (d) => (d === 0 ? { silent: [18_000, EVER] } : {}) });
    expect(p.legs).toHaveLength(2); expect(p.legs[1]!.bornAt, 'after the end, not while recording').toBeGreaterThan(20_000); expect(p.errors).toEqual([]); expect(finals(p)).toBe(1);
    expect(p.words.length).toBeGreaterThanOrEqual(99); expect(p.words).toEqual(all(20).slice(0, p.words.length)); // the chunk of the very moment may be on either side
    const off = await press({ seconds: 25, minutesMs: 20_000, fault: (d) => (d === 0 ? { silent: [18_000, EVER] } : {}) }); expect(off.errors, 'control: with the switch off those words are refused').toHaveLength(1);
  });
});

describe('a client that is not told, and a silence longer than 27 s', () => {
  /** Every connection is silent from 10 s to 48 s, then the service is well again. */
  const away = (d: number): Fault => ({ silent: d === 0 ? [10_000, EVER] : [0, 48_000] });
  const full = async (body: () => Promise<void>): Promise<void> => {
    const others = Array.from({ length: LONG_HOLD_MAX }, () => { const w = new StallWatch('on'); w.noteStop({}); expect(w.holdLonger()).toBe(true); return w; });
    try { await body(); } finally { others.forEach((w) => w.end()); }
  };
  it('on: the sound is kept until a connection has answered it, and nothing is missing', async () => {
    const p = await press({ seconds: 70, watch: 'on', declared: false, fault: away });
    expect(p.words).toEqual(all(70)); expect(p.errors).toEqual([]); expect(finals(p)).toBe(1);
  });
  it('on: when twenty recordings already keep theirs, the hole is there and it is said: no text with a gap', async () => {
    await full(async () => {
      const p = await press({ seconds: 70, watch: 'on', declared: false, fault: away });
      expect(p.errors.filter((e) => !e.includes('retryable'))).toEqual([expect.stringMatching(/^STT_ENGINE_TIMEOUT@/)]); expect(finals(p)).toBe(0);
      const long = await press({ seconds: 70, watch: 'on', declared: false, continuous: true, fault: away }); expect(long.words, 'a long recording keeps 180 s as it always did').toEqual(all(70));
    });
    const p = await press({ seconds: 70, watch: 'on', declared: false, fault: away }); expect(p.words, 'the places are free again').toEqual(all(70));
  });
  it('a place is taken only when sound is asked for, and given back when the words are answered or the recording is closed', () => {
    const w = (): StallWatch => new StallWatch('on'); const taken: StallWatch[] = [];
    for (let i = 0; i < LONG_HOLD_MAX; i++) { const x = w(); x.noteStop({}); expect(x.holdLonger()).toBe(true); expect(x.holdLonger()).toBe(true); taken.push(x); }
    const next = w(); expect(next.holdLonger(), 'nothing was ended').toBe(false); next.noteStop({}); expect(next.holdLonger()).toBe(false);
    const leg = {}; taken[0]!.recording(leg, 1_000, 5_000, 200, true, null); expect(next.holdLonger(), 'answered something, still far behind').toBe(false);
    taken[0]!.recording(leg, 2_000, 1_999, 200, true, null); expect(next.holdLonger()).toBe(true); expect(taken[0]!.holdLonger(), 'nothing owed any more').toBe(false);
    taken[1]!.end(); taken[1]!.end(); const third = w(); third.noteStop({}); expect(third.holdLonger()).toBe(true); const fourth = w(); fourth.noteStop({}); expect(fourth.holdLonger(), 'closing twice frees one place').toBe(false);
    expect(taken[1]!.holdLonger(), 'closed').toBe(false); [next, third, fourth, ...taken].forEach((x) => x.end());
    const seen = new StallWatch('observe'); seen.noteStop({}); expect(seen.holdLonger(), 'observe keeps nothing').toBe(false);
  });
  it('on: a hole a long recording has is filled by its phone, so it is not an error', async () => {
    const p = await press({ seconds: 280, watch: 'on', declared: false, continuous: true, fault: (d) => ({ silent: d === 0 ? [10_000, EVER] : [0, 230_000] }) });
    expect(p.words).not.toEqual(all(280)); expect(finals(p)).toBe(1); expect(p.errors).toEqual([]);
  });
  it('on: a connection that said how far it had heard and not one word has answered nothing', async () => {
    const at = (watch?: StallWatchMode) => press({ seconds: 20, ...(watch ? { watch } : {}), declared: false, fault: (d) => (d === 0 ? { wordless: true, silent: [2_000, EVER], breakAt: 8_600 } : {}) });
    expect((await at('on')).words).toEqual(all(20)); expect((await at()).words[0], 'control: today those two seconds are gone').toBeGreaterThan(0);
    expect((await at('observe')).events, 'only on: observe changes nothing').toEqual((await at()).events);
  });
  it('on: what was dropped had been heard and held no word: the text comes, and no error', async () => {
    // Noise for 20 s: a connection hears it all and writes nothing. It goes silent, and the first good connection comes when the start of the noise is gone.
    const until = (ms: number) => (d: number): Fault => (d === 0 ? { wordless: true, silent: [20_000, EVER] } : { silent: [0, ms] }); const short = vi.fn();
    const run = async (ms: number): Promise<Pressed> => { let p!: Pressed; await full(async () => { p = await press({ seconds: 70, watch: 'on', declared: false, fault: until(ms), warned: short }); }); return p; };
    const p = await run(44_000); const dropped = short.mock.calls.filter(([m]) => m === STT_REPLAY_SHORT_EVENT).map(([, x]) => x as { ring_oldest_seq: number });
    expect(dropped.length, 'something really was dropped').toBeGreaterThan(0); expect(Math.max(...dropped.map((x) => x.ring_oldest_seq)), 'nothing nobody had heard').toBeLessThanOrEqual(100);
    expect(p.errors.filter((e) => !e.includes('retryable'))).toEqual([]); expect(finals(p)).toBe(1); expect(p.words.slice(-250)).toEqual(all(70).slice(100));
    const lost = await run(56_000); expect(lost.errors.filter((e) => !e.includes('retryable')), 'control: later on it is words that are gone').toEqual([expect.stringMatching(/^STT_ENGINE_TIMEOUT@/)]);
  });
  it('on: a cut that ran into its ordinary cap, and no connection after it: the end is said', async () => {
    const p = await press({ seconds: 14, watch: 'on', declared: false, cut: { softMs: 10_000, graceMs: 3_000 }, quiet: [[11_000, 12_000]], fault: (d) => (d === 0 ? { silent: [10_900, EVER] } : { refuseMs: 100 }) });
    expect(p.lines[0]).toMatchObject({ would_stop_cut: true, stops: 1 }); expect(p.errors.filter((e) => !e.includes('retryable')).length).toBeGreaterThan(0);
  });
});

describe('two routes, and every connection answers 1 s of sound and then nothing', () => {
  // The last connection answers everything it gets. By then the relay has kept about 27 s of the sound: words are gone for good.
  // The person lets go at every second of two rounds of redials: only right after one does the last connection finish with a text.
  // Without the watch this hole is still open, as it always was (book 06 §4.1): open the two switches together.
  it('🔴 with the watch on, a client that declared nothing never gets a text with words missing and no message', async () => {
    let missing = 0; let whole = 0;
    for (let seconds = 50; seconds <= 63; seconds += 1) {
      const p = await press({ seconds, declared: false, twoRoutes: true, watch: 'on', fault: (_, at) => (at < seconds * 1_000 - 1_500 ? { only: 5 } : {}) });
      expect(p.legs.length, 'it did connect again').toBeGreaterThan(3);
      if (all(seconds).every((w) => p.words.includes(w))) { whole += 1; continue; }
      missing += 1; expect(p.errors.at(-1), `released at ${seconds} s`).toMatch(/^STT_ENGINE_TIMEOUT@/); expect(finals(p), `released at ${seconds} s`).toBe(0);
    }
    expect(missing, 'in some of them words were missing').toBeGreaterThan(1); expect(whole, 'and some were saved whole').toBeGreaterThan(1);
  });
});
