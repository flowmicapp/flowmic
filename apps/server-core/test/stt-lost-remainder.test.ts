// NR-443 (second half) — the speech service fails in the middle of a recording, on ONE route, and the rest is not
// made good: a client that declared `stt.segment_not_transcribed` is always told, before the final text. And the relay
// goes on trying until the release, one dial at a time with growing waits, so that a service that comes back is used.
//
// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §4.2 (the rules and the measurements)
//   docs/rebuild/15-TRANSCRIPTION-FINALS.md, the NR-443 block (what each client is told)
//
// Drives the REAL orchestrator + AudioSession + ring + ladder on a fake clock. The leg is Soniox-shaped: it reports a
// processed position, writes one word per chunk (`w<seq>`, so a lost chunk is a missing number), and answers the
// end-of-stream with a final. Each test names the fault it scripts. Every 「declared」 row has its undeclared twin:
// that client must get what it gets today, and the twin is also the proof that words really were lost.

import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { log } from '../src/log';
import { AudioSession } from '../src/stt/audio/session';
import { SttSessionBridge } from '../src/engine/stt-session';
import { SttEngineOrchestrator } from '../src/stt/orchestrator-core';
import { SttEngineError, type EngineState, type SttEngine } from '../src/stt/engines/base';
import { HeardAudioLedger } from '../src/stt/heard-audio';
import { CONTINUOUS_RING_MAX_BYTES } from '../src/stt/replay-debt';
import { STT_REPLAY_SHORT_EVENT } from '../src/stt/orchestrator-replay';
import { DIAL_UNDER_WAY_WAIT_MS } from '../src/stt/orchestrator-terminal';
import { CHUNK_BYTES, CHUNK_MS, FakeClock, T0, drain } from './fixtures/stt-outage-harness';

interface Fault {
  /** The dial itself is refused. */
  refuse?: boolean;
  /** The dial takes this long to open, or to be refused. */
  openMs?: number;
  /** It opens, and answers the first audio with this error (429, 503: both reach the relay as retryable). */
  refuseAudio?: boolean;
  /** It stops answering after this much audio, and never says so. */
  silentFromMs?: number;
  /** Its position moves but no word comes back until this much audio (a first word still half heard). */
  noWordBeforeMs?: number;
  /** Position and words trail the audio by this much of the clock. */
  lagMs?: number;
  /** The session dies at the end-of-stream: no final, no error (Soniox `intentionalClose`). */
  flushDies?: boolean;
  /** The end-of-stream is answered with a retryable error. */
  flushFails?: boolean;
}

const refusal = (): SttEngineError => new SttEngineError('STT_ENGINE_TIMEOUT', 'the service is busy', true);

class Leg extends EventEmitter implements SttEngine {
  readonly id = 'soniox' as const;
  readonly interimShape = 'cumulative' as const;
  private _state: EngineState = 'closed';
  readonly seqs: number[] = [];
  private answered = 0;
  readonly bornAt: number;
  constructor(private readonly clock: FakeClock, private readonly f: Fault) { super(); this.bornAt = clock.now; }
  get state(): EngineState { return this._state; }
  get ackedAudioMs(): number { return this.answered * CHUNK_MS; }
  /** From the first byte of the dial to its verdict. */
  dialling = false;
  async open(): Promise<void> {
    this.dialling = true;
    if (this.f.openMs) await new Promise<void>((r) => { this.clock.setTimeout(r, this.f.openMs!); });
    this.dialling = false;
    if (this.f.refuse) throw new Error('connect refused');
    this._state = 'open';
  }
  private words(): string { return this.answered * CHUNK_MS < (this.f.noWordBeforeMs ?? 0) ? '' : this.seqs.slice(0, this.answered).map((s) => `w${s} `).join(''); }
  push(chunk: Buffer): void {
    this.seqs.push(chunk.readUInt32LE(0));
    if (this.f.refuseAudio) { if (this.seqs.length === 1) this.clock.setTimeout(() => this.drop(), 0); return; }
    const n = this.seqs.length;
    if (n * CHUNK_MS > (this.f.silentFromMs ?? Infinity)) return;
    const answer = (): void => {
      if (this._state !== 'open') return;
      this.answered = n;
      const text = this.words();
      this.emit('interim', { kind: 'interim', text, confidence: 1, language: 'en', audio_proc_ms: this.ackedAudioMs, ...(text !== '' ? { hypothesis_last_word_ms: this.ackedAudioMs } : {}) });
    };
    if (this.f.lagMs) this.clock.setTimeout(answer, this.f.lagMs); else answer();
  }
  flush(): Promise<void> {
    if (this._state !== 'open') return Promise.resolve(); // a refused session: no final, no error (Soniox `intentionalClose`)
    return new Promise((resolve) => {
      if (this.seqs.length * CHUNK_MS > (this.f.silentFromMs ?? Infinity)) return; // never answers
      this.clock.setTimeout(() => {
        if (this.f.flushDies) { this._state = 'failed'; resolve(); return; }
        if (this.f.flushFails) { this.emit('error', refusal()); resolve(); return; }
        this.answered = this.seqs.length;
        this.emit('final', { kind: 'final', text: this.words(), confidence: 1, language: 'en', duration_ms: 0, audio_proc_floor_ms: this.ackedAudioMs });
        resolve();
      }, 200 + (this.f.flushFails ? 0 : this.f.lagMs ?? 0));
    });
  }
  closed = false;
  async close(): Promise<void> { this.closed = true; this._state = 'closed'; }
  drop(): void { this._state = 'failed'; this.emit('error', refusal()); }
}

interface Said { at: number; event: string; code?: string; retryable?: boolean; text?: string; is_segment?: boolean; unheard_from_ms?: number }

async function record(o: {
  declared: boolean; seconds: number; faults: (dial: number, atMs: number) => Fault; continuous?: boolean; rotateAtMs?: number; rowsEndAtPauses?: boolean;
  silence?: (seq: number) => boolean; during?: (seq: number, legs: Leg[], session: AudioSession) => void; atEnd?: (session: AudioSession) => void;
}): Promise<{ said: Said[]; legs: Leg[]; shown: Set<number>; lost: number[]; shorts: number; frames: unknown[]; atOnce: number; releasedAt: number }> {
  const clock = new FakeClock(T0);
  const session = new AudioSession({ now: clock.nowFn, setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout, hardLimitMs: 3_600_000 });
  session.start();
  const legs: Leg[] = []; let shorts = 0; let atOnce = 0;
  const orch = new SttEngineOrchestrator(session, () => { const l = new Leg(clock, o.faults(legs.length, clock.now - T0)); legs.push(l); atOnce = Math.max(atOnce, 1 + legs.filter((x) => x.dialling || x.state === 'open').length - (l.state === 'open' ? 1 : 0)); return l; }, {
    now: clock.nowFn, setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout,
    ...(o.rowsEndAtPauses ? {} : { softSegmentMs: o.rotateAtMs ?? 3_600_000, softSegmentGraceMs: o.rotateAtMs ? 1_000 : 3_600_000 }),
    shouldFeedEngine: (c) => o.silence?.(c.seq) !== true, // the gate, as `engine-factory.ts` hands it over
    ...(o.continuous ? { continuous: true, reconnectUnbounded: true } : {}),
  });
  orch.segmentNotTranscribedDeclared = o.declared;
  vi.spyOn(log, 'info').mockImplementation(() => undefined);
  vi.spyOn(log, 'warn').mockImplementation((m: string) => { if (m === STT_REPLAY_SHORT_EVENT) shorts += 1; });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const said: Said[] = []; const frames: unknown[] = [];
  for (const event of ['final', 'error', 'interim', 'engine-status', 'error-suppressed']) orch.on(event, (p: Record<string, unknown>) => {
    frames.push([clock.now - T0, event, p]);
    if (event === 'final' || event === 'error') said.push({ at: clock.now - T0, event, ...p } as Said);
  });
  await orch.start({ language: 'en', mode: 'realtime' });
  const n = (o.seconds * 1_000) / CHUNK_MS;
  for (let seq = 0; seq < n; seq++) {
    const payload = Buffer.alloc(CHUNK_BYTES, o.silence?.(seq) ? 0 : 0x40); payload.writeUInt32LE(seq, 0);
    o.during?.(seq, legs, session);
    orch.pushChunk({ seq, ts_ms: clock.now, payload });
    await clock.advance(CHUNK_MS);
  }
  const releasedAt = clock.now - T0; const done = orch.stop(); await drain();
  await clock.advance(300_000); await done; await orch.close(); o.atEnd?.(session);
  const shown = new Set(said.filter((s) => s.event === 'final').flatMap((s) => [...(s.text ?? '').matchAll(/w(\d+)/g)].map((m) => Number(m[1]))));
  const lost = Array.from({ length: n }, (_, i) => i).filter((i) => !shown.has(i) && !o.silence?.(i));
  return { said, legs, shown, lost, shorts, frames, atOnce, releasedAt };
}
const errors = (s: Said[]): string[] => s.filter((x) => x.event === 'error').map((x) => `${x.code}${x.retryable ? ' (retryable)' : ''}`);
/** The last thing before the terminal final is an error the phone shows. */
const toldBeforeFinal = (s: Said[]): boolean => {
  const fin = s.findIndex((x) => x.event === 'final' && x.is_segment === false);
  return fin > 0 && s.slice(0, fin).some((x) => x.event === 'error' && x.retryable === false);
};

afterEach(() => { vi.restoreAllMocks(); });

describe('NR-443 — a hole in the middle of a press is said', () => {
  // The service goes silent after 4 s without closing. A pause ends the row, the relay waits for the silent leg to its
  // cap, and the next leg is healthy to the end. With the pause at 40 s of 96 the ring had let go of the oldest
  // unanswered audio: 51 of 193 words missing with nothing said, when a reviewer measured this shape.
  const silentUntil = (pause: number, seconds: number) => ({ seconds, rowsEndAtPauses: true, silence: (seq: number) => seq >= pause * 5 && seq < pause * 5 + 10, faults: (d: number): Fault => (d === 0 ? { silentFromMs: 4_000 } : {}) });
  const silent = silentUntil(40, 96);

  it('🔴 declared, back within three minutes: the ring still has it all, so no word is missing and nothing is said', async () => {
    const r = await record({ ...silent, declared: true });
    expect(r.shorts).toBe(0);
    expect(r.lost).toEqual([]);
    expect(errors(r.said)).toEqual([]);
  });

  it('🔴 declared, later than that: STT_SEGMENT_NOT_TRANSCRIBED before the final, once, and no claim about where', async () => {
    const r = await record({ ...silentUntil(200, 260), declared: true });
    expect(r.shorts, 'precondition: the ring no longer held what the next leg was owed').toBe(1);
    expect(r.lost.length, 'precondition: words are missing').toBeGreaterThan(20);
    expect(Math.max(...r.lost), 'the hole is in the middle: the end was transcribed').toBeLessThan(400);
    expect(errors(r.said)).toEqual(['STT_SEGMENT_NOT_TRANSCRIBED']);
    expect(toldBeforeFinal(r.said)).toBe(true);
    expect(r.said.find((s) => s.event === 'error')).not.toHaveProperty('unheard_from_ms'); // that field is where a TAIL begins
  });

  it('undeclared, back within three minutes: words are missing and nothing is said, as before', async () => {
    const r = await record({ ...silent, declared: false });
    expect(r.lost.length).toBeGreaterThan(20);
    expect(errors(r.said)).toEqual([]);
  });

  it('a long recording is not given that code for a hole in the middle: its phone would take it for the tail', async () => {
    const r = await record({ ...silent, seconds: 260, rowsEndAtPauses: false, silence: () => false, faults: (d) => (d === 0 ? {} : d < 12 ? { refuse: true } : {}), continuous: true, declared: true,
      during: (seq, legs) => { if (seq === 20) legs[0]!.drop(); } });
    expect(r.shorts, 'precondition: the outage outlasted the 180 s the ring holds').toBe(1);
    expect(r.lost.length).toBeGreaterThan(20);
    expect(errors(r.said)).toEqual([]);
    const back = r.frames.filter((f) => (f as [number, string, { status?: string }])[2].status === 'ready').at(-1) as [number, string, { replayed_ms: number }];
    expect(back[2].replayed_ms, 'what it reads instead: how far back the replay reached').toBeLessThan(200_000);
  });

  it('audio that left the ring but was answered, or was silence, is not a loss', () => {
    const h = new HeardAudioLedger();
    for (const seq of [0, 1, 4]) h.noteAccepted(seq); // 2 and 3: the gate called them silence
    h.noteFed(0, CHUNK_BYTES, 200); h.noteFed(1, CHUNK_BYTES, 400); h.endLeg(400);
    h.noteEvicted(0, 3); expect(h.voiceLost).toBe(false);
    h.noteEvicted(0, 4); expect(h.voiceLost).toBe(true);
    h.reset(); expect(h.voiceLost).toBe(false);
  });

  it('🔴 answered audio whose text was cut off for the next leg to write is a loss when it has left the ring', () => {
    const h = new HeardAudioLedger();
    h.noteAccepted(0); h.noteFed(0, CHUNK_BYTES, 200); h.endLeg(200);
    h.noteEvicted(0, 0, true); expect(h.voiceLost).toBe(true);
  });
});

describe('NR-443 — a service that refuses is tried again until the release, further and further apart', () => {
  const refusing = { faults: (d: number): Fault => (d === 0 ? {} : { refuseAudio: true }), during: (seq: number, legs: Leg[]): void => { if (seq === 20) legs[0]!.drop(); } };
  const gaps = (legs: Leg[]): number[] => legs.slice(1).map((l, i) => Math.round((l.bornAt - (i === 0 ? T0 + 4_000 : legs[i]!.bornAt)) / 1_000));

  it('🔴 a press, declared: the waits grow, the last dial is at the release, the loss is said once and the words that came are kept', async () => {
    for (const fault of [{ refuseAudio: true }, { refuse: true }]) {
      const r = await record({ ...refusing, faults: (d) => (d === 0 ? {} : fault), seconds: 60, declared: true });
      expect(gaps(r.legs).slice(0, 5)).toEqual([1, 2, 4, 8, 16]);
      expect(r.legs.length, 'the cold open, those five, and one at the release').toBe(7);
      expect(r.legs.at(-1)!.bornAt - T0).toBe(r.releasedAt);
      expect(r.atOnce).toBe(1);
      expect(errors(r.said.filter((s) => s.retryable !== true)), 'a retryable error is a diagnostic to the phone').toEqual(['STT_SEGMENT_NOT_TRANSCRIBED']);
      expect(toldBeforeFinal(r.said)).toBe(true);
      expect([...r.shown]).toEqual(Array.from({ length: 20 }, (_, i) => i));
      const again = r.frames.filter((f) => (f as [number, string, { status?: string }])[2].status === 'reconnecting');
      expect(again.length).toBeGreaterThan(4);
      for (const f of again) expect((f as [number, string, object])[2]).not.toHaveProperty('retry_max');
    }
  });

  it('🔴 the service is back after 12 s, past the third dial: declared, every word is there and nothing is said', async () => {
    for (const fault of [{ refuseAudio: true }, { refuse: true }] as Fault[]) for (const seconds of [18, 40]) {
      const r = await record({ ...refusing, faults: (d, at) => (d > 0 && at < 16_000 ? fault : {}), seconds, declared: true });
      expect(r.lost, `${JSON.stringify(fault)} ${seconds} s`).toEqual([]);
      expect(errors(r.said)).toEqual([]);
      expect(r.atOnce).toBe(1);
    }
  });

  it('undeclared, every dial refused: three more, then STT_NETWORK_DROP, although the service came back, as before', async () => {
    const r = await record({ ...refusing, faults: (d, at) => (d > 0 && at < 16_000 ? { refuse: true } : {}), seconds: 40, declared: false });
    expect(gaps(r.legs)).toEqual([1, 2, 4]);
    expect(errors(r.said)).toEqual(['STT_NETWORK_DROP']);
    expect(r.lost.length).toBeGreaterThan(100);
  });

  it('🔴 a dial under way at the release is the last one, and it is waited for: opened, no word is missing; refused, the loss is said', async () => {
    // Dropped at 4 s; the next dials start at 5, 7 and 11 s, and the release comes 1 s into the third.
    const slow = (last: Fault) => ({ ...refusing, faults: (d: number): Fault => (d === 0 ? {} : d < 3 ? { refuse: true } : { ...last, openMs: 3_000 }), seconds: 12 });
    const opened = await record({ ...slow({}), declared: true });
    expect(opened.legs.length).toBe(4);
    expect(opened.legs[3]!.bornAt - T0, 'precondition: it was dialling when the release came').toBe(11_000);
    expect(opened.lost).toEqual([]);
    expect(errors(opened.said)).toEqual([]);
    const refused = await record({ ...slow({ refuse: true }), declared: true });
    expect(refused.legs.length, 'no second dial after it').toBe(4);
    expect(errors(refused.said)).toEqual(['STT_SEGMENT_NOT_TRANSCRIBED']);
    expect(refused.said.at(-1)).toMatchObject({ event: 'final', is_segment: false });
    const undeclared = await record({ ...slow({}), declared: false });
    expect(undeclared.said.at(-1)!.at, 'as before: it does not wait').toBeLessThan(12_500);
    expect(undeclared.lost.length).toBeGreaterThan(20);
  });

  it('🔴 a dial under way at the release that does not answer is waited for 2 s, no longer: then the loss is said and the final follows', async () => {
    // As above: the third dial starts at 11 s and the release comes at 12 s. Uncapped, it is waited for until 16 s.
    const last = (openMs: number) => record({ ...refusing, faults: (d) => (d === 0 ? {} : d < 3 ? { refuse: true } : { openMs }), seconds: 12, declared: true });
    for (const openMs of [120_000, 3_500]) { // never answers; answers half a second too late
      const r = await last(openMs);
      expect(r.legs[3]!.bornAt - T0, 'precondition: it was dialling when the release came').toBe(11_000);
      expect(r.said.at(-1), `${openMs} ms`).toMatchObject({ event: 'final', is_segment: false, at: r.releasedAt + DIAL_UNDER_WAY_WAIT_MS });
      expect(errors(r.said)).toEqual(['STT_SEGMENT_NOT_TRANSCRIBED']);
      expect(toldBeforeFinal(r.said)).toBe(true);
      expect(r.legs.length, 'no second dial after it').toBe(4);
      expect(r.legs[3]!.closed, 'the half-open leg was closed').toBe(true);
      expect(r.legs[3]!.seqs, 'and was never given the sound').toEqual([]);
    }
    const inTime = await last(2_800); // 1.8 s after the release
    expect(inTime.lost).toEqual([]);
    expect(errors(inTime.said)).toEqual([]);
  });

  it('🔴 a leg that answered and then ended normally gives the count back', async () => {
    // Four failures in a row, then a leg that serves until the row is cut at 40 s. The leg born there is refused at
    // once: that is a new failure, and the wait after it is 1 s. Had the old count gone on it would be 16 s.
    const r = await record({ seconds: 50, declared: true, rotateAtMs: 36_000, during: refusing.during,
      faults: (d) => (d === 0 || d === 5 ? {} : d < 5 || d === 6 ? { refuse: true } : {}) });
    const [, , , , , served, refused, next] = r.legs;
    expect(served!.seqs.length, 'precondition: it served for a while').toBeGreaterThan(20);
    expect(refused!.bornAt - T0, 'precondition: its end was the row cut').toBeGreaterThan(35_000);
    expect(next!.bornAt - refused!.bornAt).toBe(1_000);
    expect(r.lost).toEqual([]);
  });

  it('undeclared: once a second until the release, as before', async () => {
    const r = await record({ ...refusing, seconds: 60, declared: false });
    expect(r.legs.length).toBeGreaterThan(40);
    expect(new Set(gaps(r.legs).slice(0, 40))).toEqual(new Set([1]));
  });

  it('🔴 a long recording, declared: it goes on trying, but the waits grow to 30 s', async () => {
    const r = await record({ ...refusing, seconds: 120, continuous: true, declared: true });
    expect(gaps(r.legs).slice(0, 7)).toEqual([1, 2, 4, 8, 16, 30, 30]);
    expect(toldBeforeFinal(r.said)).toBe(true);
  });

  it('a leg that answered has a whole budget again: five failures with speech in between never end a press', async () => {
    const r = await record({ seconds: 60, declared: true, faults: () => ({}), during: (seq, legs) => { if (seq > 0 && seq % 50 === 0) legs.at(-1)!.drop(); } });
    expect(r.legs.length).toBe(6);
    expect(errors(r.said)).toEqual([]);
    expect(r.lost).toEqual([]);
  });
});

describe('NR-443 — the sound that waits for the service is bounded, and let go of at the end', () => {
  it('🔴 a press holds at most 185 s of it (5.9 MB), and nothing once it is over', async () => {
    let most = 0; let left = -1;
    await record({ seconds: 240, declared: true, faults: (d) => (d === 0 ? {} : { refuse: true }),
      during: (seq, legs, s) => { if (seq === 20) legs[0]!.drop(); most = Math.max(most, s.heldAudioBytes); }, atEnd: (s) => { left = s.heldAudioBytes; } });
    expect(most, 'precondition: it was full').toBeGreaterThan(5_900_000);
    expect(most).toBeLessThanOrEqual(CONTINUOUS_RING_MAX_BYTES + CHUNK_BYTES);
    expect(left).toBe(0);
  });

  it('🔴 a phone that went away for good, and a recording that was given up: the bridge is thrown away without a release, and the sound with it', async () => {
    let held: AudioSession | null = null;
    vi.spyOn(log, 'info').mockImplementation(() => undefined); vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const clock = new FakeClock(T0);
    const bridge = new SttSessionBridge({
      build: (session: AudioSession) => { held = session; const orchestrator = new SttEngineOrchestrator(session, () => new Leg(clock, {}), {}); orchestrator.segmentNotTranscribedDeclared = true; return { orchestrator, isByok: false, gated: false }; },
      emitter: { emit: () => undefined }, userId: 'u', mode: 'realtime', sourceLang: 'en', onComplete: () => undefined, levelIntervalMs: 0,
    });
    await new Promise((r) => setTimeout(r, 5));
    for (let seq = 0; seq < 10; seq++) bridge.pushChunk(seq, Buffer.alloc(CHUNK_BYTES, 0x40).toString('base64'), seq * CHUNK_MS);
    expect(held!.heldAudioBytes, 'precondition').toBe(10 * CHUNK_BYTES);
    bridge.dispose(); // what the registry calls when the 30 s for a dropped phone are over, and after a failed finish
    expect(held!.heldAudioBytes).toBe(0);
  });

  it('undeclared: about 27 s of it, as before', async () => {
    let most = 0;
    await record({ seconds: 60, declared: false, faults: (d) => (d === 0 ? {} : { refuse: true }), during: (seq, legs, s) => { if (seq === 20) legs[0]!.drop(); most = Math.max(most, s.heldAudioBytes); } });
    expect(most).toBeLessThan(28_000 * 32);
  });
});

describe('NR-443 — a leg we have no word of has answered nothing', () => {
  // The leg changed at 3 s had taken in 3 s and not written a word, and dies while it closes.
  const wordless = { seconds: 12, rotateAtMs: 2_000, faults: (d: number): Fault => (d === 0 ? { noWordBeforeMs: 10_000, flushDies: true } : {}) };

  it('🔴 declared: the next leg hears all of it again, and no word is missing', async () => {
    const r = await record({ ...wordless, declared: true });
    expect(r.legs[1]!.seqs[0]).toBe(0);
    expect(r.lost).toEqual([]);
    expect(errors(r.said)).toEqual([]);
  });

  it('undeclared: its position is taken for an answer, and what it had taken in is gone, as before', async () => {
    const r = await record({ ...wordless, declared: false });
    expect(r.lost.length).toBeGreaterThan(10);
    expect(errors(r.said)).toEqual([]);
  });
});

describe('NR-443 — the end of the recording never leaves the phone waiting', () => {
  // Refused at the very end-of-stream, with an error the engine calls retryable, before any word.
  const refusedAtTheEnd = { seconds: 2, faults: (): Fault => ({ noWordBeforeMs: 10_000, lagMs: 600, flushFails: true }) };

  it('🔴 declared: the loss is said and the final follows', async () => {
    const r = await record({ ...refusedAtTheEnd, declared: true });
    expect(errors(r.said)).toEqual(['STT_ENGINE_TIMEOUT (retryable)', 'STT_SEGMENT_NOT_TRANSCRIBED']);
    expect(toldBeforeFinal(r.said)).toBe(true);
  });

  it('undeclared: the retryable error alone, and no final, as before', async () => {
    const r = await record({ ...refusedAtTheEnd, declared: false });
    expect(errors(r.said)).toEqual(['STT_ENGINE_TIMEOUT (retryable)']);
    expect(r.said.filter((s) => s.event === 'final')).toEqual([]);
  });

  it('silent until the release (book 06, RC-2): the words are withheld and STT_ENGINE_TIMEOUT is said, to every client', async () => {
    for (const declared of [true, false]) for (const continuous of [true, false]) {
      const r = await record({ seconds: 9, declared, continuous, faults: () => ({ silentFromMs: 4_000 }) });
      expect(errors(r.said), `declared ${declared} long ${continuous}`).toEqual(['STT_ENGINE_TIMEOUT']);
      expect(r.said.filter((s) => s.event === 'final')).toEqual([]);
    }
  });
});

describe('NR-443 — nothing changes when nothing fails', () => {
  it('a healthy press and a healthy long recording: the same frames at the same instants, declared or not', async () => {
    for (const continuous of [false, true]) {
      const run = (declared: boolean): Promise<{ frames: unknown[] }> => record({ seconds: 40, continuous, declared, rotateAtMs: 10_000, faults: () => ({ lagMs: 400 }) });
      const a = await run(true); const b = await run(false);
      expect(a.frames.length).toBeGreaterThan(100);
      expect(a.frames).toEqual(b.frames);
    }
  });
});
