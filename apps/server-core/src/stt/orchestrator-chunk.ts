// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §2 (soft segmentation, replay), §4.1 (the stall watch of a second route)
//
// ── WHY THIS FILE EXISTS ────────────────────────────────────────────────────
// `orchestrator-core.ts` stood at 792 of its 800 lines and the next merge went over
// (integ/relay-1228, 2026-12-30; D-14). The part moved here is the second half of
// `pushChunk`: what happens to a chunk once `AudioSession` has taken it. That is the
// gate's one reading, the pause account, the row cut, and the feed to the engine. It is a
// VERBATIM structural split: the body below is byte for byte what stood in the class,
// `this` included (hence the `this` parameter). `pushChunk` keeps the first half and
// calls {@link routeTakenChunk} at the exact point this block used to sit.

import type { EngineSubscriber } from './orchestrator-types';
import type { SoftSegmentCadence } from './segment-boundary';
import type { SegmentPauseAccount } from './segment-pause';
import type { FunasrSpanClosureFeeder } from './funasr-span-closure';
import type { HeardAudioLedger } from './heard-audio';
import type { EngineIdleHangup } from './engine-idle-hangup';
import type { LegFacts } from './leg-facts';
import type { ClosedRunTail } from './pause-cut-boundary';
import type { OverdueCandidate, OverdueCut } from './overdue-cut';
import type { RecordingFailover } from './recording-failover';
import { watchChunk, type StallHost } from './orchestrator-stall';
import { gateOpenPreroll, type GatePrerollHost } from './gate-preroll'; // RC-T
import { PCM_BYTES_PER_MS } from './tuning-env';
import { errorPlace } from '../obs/no-text';

type TakenIntake = 'fed' | 'deduped' | 'refused';

/** What this half of `pushChunk` reads and writes on the orchestrator. Satisfied by passing
 *  the orchestrator itself through a cast (see `asRolloverHost` for the idiom). */
export interface TakenChunkHost {
  readonly engine: EngineSubscriber | null;
  readonly rolloverWork: Promise<void> | null;
  readonly failover: RecordingFailover | undefined;
  readonly cadence: SoftSegmentCadence;
  readonly pauseAccount: SegmentPauseAccount;
  readonly spanClosure: FunasrSpanClosureFeeder;
  readonly heard: HeardAudioLedger;
  readonly idle: EngineIdleHangup;
  readonly legFacts: LegFacts;
  readonly closedRunTail: ClosedRunTail;
  readonly overdue: OverdueCut;
  readonly continuous: boolean;
  readonly legFinalsOnlyAtFlush: boolean;
  readonly currentSegmentIdx: number;
  readonly segmentStartMs: number;
  readonly offlineAccum: string;
  readonly onlineDraft: string;
  readonly cutDeferred: boolean;
  lastEngineFedSeq: number;
  engineFedBytes: number;
  legFedBytes: number;
  sessionFedBytes: number;
  voiceBytesCaptured: number;
  unheardVoice: boolean;
  now(): number;
  shouldFeedEngine(c: { seq: number; ts_ms: number; payload: Buffer }): boolean;
  wordGapHeld(): boolean;
  cutRow(past: OverdueCandidate | null, deferredFloor?: number | null): void;
  enforceLegAudioBudget(): void;
  asStallHost(): StallHost;
}

/** The second half of `pushChunk` (orchestrator-core.ts), moved VERBATIM. [intake] is what the first half decided
 *  (`ChunkIntake`), handed back untouched. Spelled out below: importing that type from the class file would be a cycle, and a
 *  value added there and not here does not compile at the call. */
export function routeTakenChunk(this: TakenChunkHost, c: { seq: number; ts_ms: number; payload: Buffer }, intake: TakenIntake): TakenIntake {
    // VAD gate (master-plan §2.3): silence is buffered (above) but NOT pushed to
    // a metered streaming engine → it never accrues billed session time. The seq
    // is still marked fed so a replay/rollover won't re-inject it.
    //
    // 🔴 card RT-2 MOVED THIS OUT of the `engine !== null` block, and the move is a
    // fix, not a tidy-up. The gate answers "is this audio worth sending to the vendor" — a question
    // whose answer does not depend on whether a leg happens to be attached right
    // now. Inside the block, silence arriving with NO leg (hung up, mid-redial,
    // or a ladder rung in flight) stayed unmarked, and RT-3's retention pin
    // deliberately keeps unmarked audio "whatever its age" ⇒ the next leg was
    // replayed the ENTIRE silence, unbounded by the 5 s window. RT-2 makes that
    // routine (every pause), but the ladder could already reach it.
    const feed = this.shouldFeedEngine(c);
    // card CR-12-D — classify this chunk for the pause account HERE, off the
    // same single read of `feed` that decides everything below. Two reads of the
    // gate could disagree, and the whole licence to ADD the withheld half to the
    // engine's word gap is that no chunk is in both (`segment-pause.ts` header).
    // card HANGUP-1: a withheld chunk behind unheard voice is replayed WITH it (see below), so it lands in a leg's clock.
    this.pauseAccount.noteChunk(feed || this.unheardVoice, c.payload.length / PCM_BYTES_PER_MS, this.engineFedBytes / PCM_BYTES_PER_MS);
    // 🔴 card SEG-1/SEG-4 — THE ONE PLACE A ROW IS ENDED (timers only rotate
    // legs now). On the CHUNK path, not in the engine's `final` handler: that
    // handler runs inside the vendor adapter's callback and a rollover issues
    // `engine.flush()`, i.e. it would re-enter the adapter from its own event.
    // ~200 ms chunks ⇒ one chunk of latency, every cut on a stack we own.
    // `feed` is passed, not re-derived (one gate reading per chunk); the cadence
    // owns the silence RUN too (SEG-3) — measured, not one instant reading.
    // card RC-4 — CONFIRMED text = the bank + this leg's vendor-finalised prefix (never
    // the draft), and the engine's own word gap as the third arm (`segmentCutDecision`).
    // card RC-4 follow-up — the overdue arm, only for an engine that can cut its final at a time, and never
    // while a rollover is in flight: a second, refused cut would undo the first one's pending limit (`cutRow`).
    const overdue = this.engine?.limitFinalTo && this.rolloverWork === null ? this.overdue.decide({ segmentIdx: this.currentSegmentIdx, rowAgeMs: this.now() - this.segmentStartMs,
      legFedMs: this.legFedBytes / PCM_BYTES_PER_MS, facts: this.legFacts, legId: this.engine }) : null;
    // ⚠️ 更正（RC-D，2026-09-24）：the RC-4 lines above said CONFIRMED = bank + prefix for every engine. For an engine that
    // declares `finalsOnlyAtFlush` (Soniox) the sentence arm now reads '' — prefix AND bank (book 06 §2 RC-D block).
    const cut = this.cadence.shouldCut(feed, this.now(), this.legFinalsOnlyAtFlush ? '' : this.offlineAccum + this.legFacts.finalizedText,
      this.wordGapHeld() ? null : this.pauseAccount.liveWordGap(this.legFacts.liveWords(this.engineFedBytes / PCM_BYTES_PER_MS)), overdue?.kind ?? null, // RC-U, NR-474: held while the vendor is behind
      this.continuous ? { rowAgeMs: this.now() - this.segmentStartMs, rowText: this.offlineAccum + this.onlineDraft } : null); // card RC-E (a cut during a hang-up flush is refused in `startRollover`)
    // F-2 Fix A: feed ~1 s of zeros to FunASR AFTER the silence-run is updated
    // and BEFORE startRollover, so a pause-cut flush can wait on a span the
    // runtime has actually been shown. Client silence still does not go through.
    if (feed) this.spanClosure.noteOpen();
    else this.spanClosure.noteClosed(this.engine, this.now(), this.cadence.gateClosedMs(this.now()));
    // card HANGUP-1: never past voice no leg has heard — the mark would bury it (`rewindToFlushBoundary`).
    // 🔴 card HANGUP-2: and it moves BEFORE the cut takes its boundary. A pause cut is decided ON a withheld
    // chunk; marking it after `startRollover` put that silent chunk above the boundary, so the replay handed
    // it to the new leg — a vendor fed 200 ms the gate had refused, and a leg that was never EMPTY to the
    // hang-up's empty-leg rule (`flushAndCloseLegForSilence`; test/stt-empty-leg-and-owed-voice.test.ts).
    // ⚠️ 更正（RC-5a，2026-09-24）：the HANGUP-2 half above is kept as written, but the silent
    // chunk it keeps out of the new leg is now handed to it on purpose: a row cut decided on a
    // withheld chunk takes its boundary below the closed run's last ≤1 s (`pause-cut-boundary.ts`),
    // because the next syllable's onset can hide in that tail. The empty-leg rule reads voice now.
    if (!feed && !this.unheardVoice) this.lastEngineFedSeq = Math.max(this.lastEngineFedSeq, c.seq);
    // card RC-1 × RC-5a (integration): a cut refused while the leg opened runs on the first chunk after, and it runs
    // through `cutRow` so its boundary still takes RC-5a's floor. A FED chunk ends the withheld run, so for that
    // chunk the floor is read before `note` — the run's tail is where the onset sits (test/stt-deferred-cut-onset.test.ts).
    const deferredFloor = this.cutDeferred && feed ? this.closedRunTail.boundaryBelow(this.lastEngineFedSeq) : null;
    if (feed) gateOpenPreroll(this as unknown as GatePrerollHost); // card RC-T — the gate just opened: the closed run's last ≤400 ms first (`gate-preroll.ts`)
    this.closedRunTail.note(feed, c.seq, c.payload.length / PCM_BYTES_PER_MS);
    if (cut || this.cutDeferred) this.cutRow(cut && this.cadence.lastCutReason === 'overdue' ? overdue : null, deferredFloor);
    this.idle.noteChunk(feed, c.payload.length / PCM_BYTES_PER_MS); // card IDLE-1: silence is counted in RECEIVED audio, off the same gate reading
    watchChunk(this.asStallHost(), feed); // cards STT-FAILOVER, NR-448 — before this chunk is handed to a leg that no longer answers
    if (!feed) return intake;
    // card fix-022 / G-23: the gate just said this audio is worth sending, so this
    // is the ONE site that can record "the user really did speak" — and it is the same
    // predicate the feed below consults, which is what stops the two from ever
    // becoming different opinions about what counts as speech.
    this.voiceBytesCaptured += c.payload.length; this.heard.noteAccepted(c.seq); // RC-Q: the gate's one reading
    const legBytesBefore = this.legFedBytes;
    if (this.engine && this.engine.state === 'open') {
      try { this.engine.startStream?.(); this.engine.push(c.payload, c.ts_ms); this.engineFedBytes += c.payload.length; this.legFedBytes += c.payload.length; this.sessionFedBytes += c.payload.length; this.heard.noteFed(c.seq, c.payload.length, this.legFedBytes / PCM_BYTES_PER_MS); this.heard.settle(this.engine.ackedAudioMs); this.lastEngineFedSeq = Math.max(this.lastEngineFedSeq, c.seq); this.unheardVoice = false; this.idle.arm(); } catch (err) { console.error('[SttEngineOrchestrator] pushChunk engine.push error (reconnect ladder will handle):', errorPlace(err)); }
      if (this.legFedBytes > legBytesBefore) this.legFacts.noteLegChunk(c.seq, this.legFedBytes / PCM_BYTES_PER_MS); // RC-4 overdue
      // card NR-60 — AFTER the feed, because the number it reads is「what this
      // leg has been handed」and this chunk is part of it.
      this.enforceLegAudioBudget();
    } else this.unheardVoice = true; // card HANGUP-1: no open leg — this waits for a replay
    // ⚠️ The verdict is about the SESSION, not the engine. A frame the VAD gate
    // held back, or one buffered while an engine is being reconnected, is in the
    // pipeline and will be replayed — the receipt's `fed_frames` answers 「did we
    // take your audio」, never 「did a vendor already hear it」.
    return intake;
}
