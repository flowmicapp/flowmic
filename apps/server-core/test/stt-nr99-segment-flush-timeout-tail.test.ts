// NR-99 — a long recording's row is cut while the vendor is behind, and the retiring leg's flush ends on the
// CAP, without the vendor's final. Is the tail of that row (handed to the leg, never answered) transcribed
// again and delivered once, or lost without a word?
//
// SPEC-REF:
//   docs/strategy/2026-08-27-next-release-feature-and-optimization-ledger.md (NR-99 row)
//   apps/server-core/src/stt/orchestrator-core.ts `flushFinal` (RC-L: a flush without `engineFinal` records the
//     leg's answered floor, `noteLegUnanswered`)
//   apps/server-core/src/stt/orchestrator-replay.ts `spendUnansweredFloor` (the next leg is replayed from there)
//   apps/server-core/src/stt/orchestrator-flush.ts `flushAndEmitFinal` (a row's flush and its final)
//   apps/server-core/src/stt/flush-final.ts `raceFlushFinal` (the cap, its warn line, `withholdOnTimeout`)
//
// Drives the REAL orchestrator + AudioSession + ring with a Soniox-shaped fake leg:
//   · speech is words with stream times (fixtures/stt-word-leg.ts `words`); a leg knows a word only if it was
//     handed the chunks holding its start and its end;
//   · the vendor answers `LAG_MS` behind what it was handed: interims carry only the words that END at or before
//     the processed position, with `finalized_text`, `hypothesis_last_word_ms` and `audio_proc_ms`, as Soniox's
//     non-final tokens do; audio after the end-of-stream frame is never transcribed (measured for Soniox,
//     fixtures/stt-outage-harness.ts HANGUP-2 block);
//   · the vendor's processed position moves only as audio is handed to it (a vendor that is behind): across a
//     pause the gate feeds nothing, so the leg's last second of words is still unanswered when the row cuts;
//   · the row cuts at 'pause' (the gate closed 600 ms, past the 10 s deadline), which is a Soniox leg's row cut
//     in production: the sentence arm reads '' for a leg that finalises only at flush (`orchestrator-core.ts`
//     `shouldCut` call, `legFinalsOnlyAtFlush`);
// The cap is production's (no explicit `engineFlushTimeoutMs`): `networkFlushCapMs` of the backlog.
//
// REVERSE CONTROL (card RL-4 report): the RC-L call in `flushFinal` (`noteLegUnanswered` on a flush without
// `engineFinal`) removed ⇒ the three segment rows below go red: the tail words are in no row.

import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { log } from '../src/log';
import { AudioSession } from '../src/stt/audio/session';
import { SttEngineOrchestrator } from '../src/stt/orchestrator-core';
import type { EngineState, SttEngine } from '../src/stt/engines/base';
import { STT_CUT_EVENT } from '../src/stt/cut-log';
import { FakeClock, T0 } from './fixtures/stt-outage-harness';
import { CHUNK_BYTES, CHUNK_MS, OPEN_MS, chunkOf, gateSaysVoice, tok, words, type Word } from './fixtures/stt-word-leg';

const LAG_MS = 1_000;
const ANSWER_MS = 400;
const LATE_MS = 20_000;
const FLUSH_TIMEOUT_WARN = 'stt.flush timeout — using accumulated offline finals';

type FlushMode = 'answer' | 'stall' | 'late';

class TailLeg extends EventEmitter implements SttEngine {
  readonly id = 'soniox' as const;
  readonly interimShape = 'cumulative' as const;
  readonly finalsOnlyAtFlush = true as const;
  private _state: EngineState = 'closed';
  readonly seqs: number[] = [];
  private procMs = 0;
  private eosAt: number | null = null;
  private stalled = false;
  /** The late final's text, once it went out (nobody may be listening by then). */
  lateFinal: string | null = null;
  flushes = 0;
  constructor(private readonly ws: readonly Word[],
    private readonly clock: FakeClock, private readonly mode: FlushMode) { super(); }
  get state(): EngineState { return this._state; }
  get ackedAudioMs(): number { return this.procMs; }
  async open(): Promise<void> { await new Promise<void>((r) => { this.clock.setTimeout(r, OPEN_MS); }); this._state = 'open'; }
  /** Words this leg heard whole within its first [limit] chunks, in its own clock. */
  private heard(limit: number): { w: Word; ls: number; le: number }[] {
    const pos = (t: number): number | null => { const k = this.seqs.indexOf(chunkOf(t)); return k < 0 || k >= limit ? null : k * CHUNK_MS + (t % CHUNK_MS); };
    const out: { w: Word; ls: number; le: number }[] = [];
    for (const w of this.ws) { const ls = pos(w.s); const le = pos(w.e - 1); if (ls !== null && le !== null) out.push({ w, ls, le: le + 1 }); }
    return out.sort((a, b) => a.ls - b.ls);
  }
  private text(ws: { w: Word }[]): string { return ws.map((x) => tok(x.w)).join(''); }
  push(chunk: Buffer): void {
    this.seqs.push(chunk.readUInt32LE(0));
    if (this.stalled) return;
    const limit = this.eosAt ?? this.seqs.length;
    this.procMs = Math.max(this.procMs, Math.min(limit, this.seqs.length) * CHUNK_MS - LAG_MS);
    const ws = this.heard(limit).filter((x) => x.le <= this.procMs);
    if (ws.length === 0) return;
    const text = this.text(ws);
    this.emit('interim', { kind: 'interim', confidence: 1, language: 'zh', text, finalized_text: text, hypothesis_last_word_ms: ws[ws.length - 1]!.le, audio_proc_ms: this.procMs });
  }
  async flush(): Promise<void> {
    this.flushes += 1;
    const eos = this.seqs.length; this.eosAt = eos;
    if (this.mode === 'stall') { this.stalled = true; return new Promise<void>(() => { /* the vendor never answers */ }); }
    if (this.mode === 'late') this.stalled = true;
    await new Promise<void>((r) => { this.clock.setTimeout(r, this.mode === 'late' ? LATE_MS : ANSWER_MS); });
    this.procMs = eos * CHUNK_MS;
    const ws = this.heard(eos);
    const text = this.text(ws);
    if (this.mode === 'late') this.lateFinal = text;
    this.emit('final', { kind: 'final', text, confidence: 1, language: 'zh', duration_ms: 0, audio_proc_floor_ms: this.procMs,
      ...(ws.length > 0 ? { first_word_ms: ws[0]!.ls, last_word_ms: ws[ws.length - 1]!.le } : {}) });
  }
  async close(): Promise<void> { this._state = 'closed'; }
}

interface Final { text: string; is_segment: boolean; segment_idx: number }
interface Run {
  finals: Final[]; rows: Final[]; all: string; errors: Record<string, unknown>[];
  cuts: Record<string, unknown>[]; timeoutWarns: Record<string, unknown>[]; legs: TailLeg[];
}

/** One long recording of [ws] until [untilMs], then a release. Leg k flushes per `modes[k]` ('answer' past the list). */
async function run(ws: readonly Word[], untilMs: number, modes: readonly FlushMode[]): Promise<Run> {
  const clock = new FakeClock(T0);
  const session = new AudioSession({ now: clock.nowFn, setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout, hardLimitMs: 600_000 });
  session.start();
  const legs: TailLeg[] = [];
  const orch = new SttEngineOrchestrator(session, () => { const l = new TailLeg(ws, clock, modes[legs.length] ?? 'answer'); legs.push(l); return l; }, {
    now: clock.nowFn, setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout,
    softSegmentMs: 10_000, softSegmentGraceMs: 60_000, // the row is due at 10 s; no leg rotation in these runs
    continuous: true, reconnectUnbounded: true,
    idleHangupMs: 3_000, shouldFeedEngine: (c: { seq: number }) => gateSaysVoice(ws, c.seq), // a quiet room, as production wires the gate
  });
  const finals: Final[] = []; const errors: Record<string, unknown>[] = [];
  const cuts: Record<string, unknown>[] = []; const timeoutWarns: Record<string, unknown>[] = [];
  vi.spyOn(log, 'info').mockImplementation((msg: string, f?: Record<string, unknown>) => { if (msg === STT_CUT_EVENT) cuts.push(f ?? {}); });
  vi.spyOn(log, 'warn').mockImplementation((msg: string, f?: Record<string, unknown>) => { if (msg === FLUSH_TIMEOUT_WARN) timeoutWarns.push(f ?? {}); });
  orch.on('final', (f: Final) => finals.push(f));
  orch.on('error', (e: Record<string, unknown>) => errors.push(e));
  for (const e of ['engine-status', 'interim', 'error-suppressed']) orch.on(e, () => { /* listeners mandatory */ });
  const started = orch.start({ language: 'zh', mode: 'realtime' });
  await clock.advance(OPEN_MS);
  await started;
  for (let seq = 0; seq * CHUNK_MS < untilMs; seq++) {
    const payload = Buffer.alloc(CHUNK_BYTES, 0x40);
    payload.writeUInt32LE(seq, 0);
    orch.pushChunk({ seq, ts_ms: clock.now, payload });
    await clock.advance(CHUNK_MS);
  }
  const stopped = orch.stop();
  await clock.advance(LATE_MS + 10_000);
  await stopped;
  return { finals, rows: finals.filter((f) => f.is_segment), all: finals.map((f) => f.text).join(''), errors, cuts, timeoutWarns, legs };
}

/** Every word id in [text], in order (`w12 ` → 12). */
const ids = (text: string): number[] => [...text.matchAll(/w(\d+)/g)].map((m) => Number(m[1]));
const said = (ws: readonly Word[]): string => ws.map(tok).join('');

afterEach(() => { vi.restoreAllMocks(); });

// Words of 400 ms with 200 ms breaths (fixtures/stt-word-leg.ts). Word 18 ends at 11.2 s, then 1 s without a word:
// the row is due at 10 s, so it cuts at 'pause' 600 ms into that silence. Words 19..48 run 12.2–30.0 s, a second 1 s
// pause, words 49..63 from 31.0 s. Leg 0 has been handed words 0..18 whole; the vendor, 1 s behind in leg audio,
// has answered only up to word 16 or so when its flush goes out.
const WS = [...words(0, 11_200), ...words(12_200, 30_000, 19), ...words(31_000, 40_000, 49)];
const ALL = WS.map((w) => w.i);
/** Was every chunk of word [i] handed to leg [k]? */
const handedWhole = (r: Run, k: number, i: number): boolean => { const h = new Set(r.legs[k]!.seqs); return h.has(chunkOf(WS[i]!.s)) && h.has(chunkOf(WS[i]!.e - 1)); };

describe('NR-99 — a row cut, the retiring leg\'s flush ends on the cap', () => {
  it('🔴 the row\'s unanswered tail is transcribed again and delivered once, at the head of the next row', async () => {
    const r = await run(WS, 40_000, ['stall']);
    // Preconditions: a pause cut, its flush timed out.
    expect(r.cuts[0]).toMatchObject({ kind: 'segment', reason: 'pause', timed_out: true });
    expect(r.legs[0]!.flushes).toBe(1);
    // Positive control on the premise: leg 0 was handed word 18 whole, and row 0 does not have it (the tail).
    expect(handedWhole(r, 0, 18)).toBe(true);
    const row0 = ids(r.rows[0]!.text);
    expect(row0.length).toBeGreaterThan(0);
    expect(row0.at(-1)!).toBeLessThan(18);
    // The claim: the next row starts with the first word row 0 lacks, and every word comes out exactly once, in order.
    expect(ids(r.finals[1]!.text)[0]).toBe(row0.at(-1)! + 1);
    expect(ids(r.all)).toEqual(ALL);
    expect(r.all).toBe(said(WS));
    expect(r.errors).toEqual([]);
  });

  it('two time-outs in a row (rows 0 and 1): both tails land once, at the head of the row after', async () => {
    const r = await run(WS, 40_000, ['stall', 'stall']);
    expect(r.cuts.filter((c) => c.kind === 'segment' && c.reason === 'pause' && c.timed_out === true)).toHaveLength(2);
    expect(r.rows.length).toBe(2);
    // Positive control: each retiring leg was handed its row's last word whole, and its row lacks it.
    expect(handedWhole(r, 0, 18) && handedWhole(r, 1, 48)).toBe(true);
    const row0 = ids(r.rows[0]!.text); const row1 = ids(r.rows[1]!.text);
    expect(row0.at(-1)!).toBeLessThan(18);
    expect(row1.at(-1)!).toBeLessThan(48);
    expect(row1[0]).toBe(row0.at(-1)! + 1);
    expect(ids(r.finals[2]!.text)[0]).toBe(row1.at(-1)! + 1);
    expect(ids(r.all)).toEqual(ALL);
    expect(r.errors).toEqual([]);
  });

  it('the late final (20 s after the flush, past the cap) is not delivered a second time', async () => {
    const r = await run(WS, 40_000, ['late']);
    expect(r.cuts[0]).toMatchObject({ kind: 'segment', reason: 'pause', timed_out: true });
    // Positive control: the late final did go out, and it carries the tail row 0 lacks.
    expect(r.legs[0]!.lateFinal).not.toBeNull();
    expect(ids(r.legs[0]!.lateFinal!)).toContain(18);
    expect(ids(r.rows[0]!.text)).not.toContain(18);
    expect(ids(r.all)).toEqual(ALL);
    expect(r.errors).toEqual([]);
  });

  it('control: the same cut with the flush ANSWERED ⇒ row 0 holds words 0..18, nothing timed out', async () => {
    const r = await run(WS, 40_000, ['answer']);
    expect(r.cuts[0]).toMatchObject({ kind: 'segment', reason: 'pause', timed_out: false });
    expect(ids(r.rows[0]!.text)).toEqual(ALL.slice(0, 19));
    expect(r.all).toBe(said(WS));
    expect(r.timeoutWarns).toEqual([]);
  });
});

describe('NR-99 — the LAST row: the release\'s flush ends on the cap', () => {
  it('the last row is withheld and SAID (STT_ENGINE_TIMEOUT, not retryable); the rows before it are intact', async () => {
    // Rows 0 and 1 answer; the leg the release flushes (leg 2) stalls.
    const r = await run(WS, 35_000, ['answer', 'answer', 'stall']);
    expect(r.rows.map((x) => ids(x.text))).toEqual([ALL.slice(0, 19), ALL.slice(19, 49)]);
    expect(r.legs).toHaveLength(3);
    expect(r.legs[2]!.flushes).toBe(1);
    expect(handedWhole(r, 2, 49)).toBe(true); // positive control: the last row had words
    // No terminal final; one error frame that names the timeout.
    expect(r.finals.filter((f) => !f.is_segment)).toEqual([]);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatchObject({ code: 'STT_ENGINE_TIMEOUT', retryable: false });
    expect(r.cuts.find((c) => c.kind === 'stop')).toMatchObject({ timed_out: true });
  });
});

describe('NR-99 — a time-out leaves a trace an operator can count, with no words of the person', () => {
  it('one `stt.flush timeout` warn per timed-out flush, and the `stt.cut` line says timed_out; neither carries text', async () => {
    const r = await run(WS, 40_000, ['stall', 'stall']);
    expect(r.timeoutWarns).toHaveLength(2);
    for (const w of r.timeoutWarns) {
      expect(Object.keys(w).sort()).toEqual(['cap_ms', 'chars', 'engine', 'withheld']);
      expect(w).toMatchObject({ engine: 'soniox', withheld: false });
    }
    expect(r.cuts.filter((c) => c.timed_out === true)).toHaveLength(2);
    expect(JSON.stringify([...r.timeoutWarns, ...r.cuts])).not.toMatch(/w\d+ /);
  });
});
