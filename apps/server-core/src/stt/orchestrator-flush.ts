// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §2 (four-layer robustness: soft segmentation 30s / 5-minute hard cap /
//     engine reconnect ladder / no silent failure), §3 (spawn/flush timeout; segment dedup-merge)
//
// ── WHY THIS FILE EXISTS ────────────────────────────────────────────────────
// `orchestrator-core.ts` stood at 780 of its 800 lines and cards RC-A / RC-D /
// RC-E / RC-J (CR-12-E rerun root cause, 2026-09-24) all have to grow its chunk
// path. The family moved here is the FLUSH-AND-EMIT step: one leg's flush raced,
// its facts recorded, and its text leaving the class as a segment or terminal
// final. Behaviour is unchanged — this is a structural split, not a rewrite
// (repo convention, CLAUDE.md D-14; precedents `orchestrator-rollover.ts`,
// `orchestrator-terminal.ts`); every comment below carries the reasoning it
// carried inside the class, only the receiver changed from `this` to `host`.
//
// `flushAndEmitFinal` stays reachable under that name on the orchestrator (a thin
// wrapper that delegates here), because `RolloverHost` / `TerminalHost` call it
// by name and other files cite it by name.

import type { FinalResult } from './engines/base';
import type { SoftSegmentCadence } from './segment-boundary';
import type { SegmentPauseAccount } from './segment-pause';
import type { EngineSubscriber } from './orchestrator-types';
import type { FlushOutcome } from './flush-final';
import type { OpenSeamCarry } from './seam-artifact';
import { engineBacklogMs } from './engine-backlog';
import type { RecordingFailover } from './recording-failover';
import type { StallWatch } from './stall-watch';
import { repeatReleaseFlush, type FailoverHost } from './orchestrator-failover';
import { owesReleaseRedial, redialAtRelease, stallUnsaid, type StallHost } from './orchestrator-stall';

/** Everything the flush-and-emit step needs off the orchestrator — the same
 *  structural-interface pattern as `RolloverHost` / `TerminalHost`. */
export interface FlushEmitHost {
  engine: EngineSubscriber | null;
  terminated: boolean;
  terminalizing: boolean;
  flushErrored: boolean;
  flushing: boolean;
  accumEmittedByFinal: boolean;
  sessionProducedText: boolean;
  currentSegmentIdx: number;
  legFedBytes: number;
  readonly cadence: SoftSegmentCadence;
  readonly pauseAccount: SegmentPauseAccount;
  /** card SEAM-2 — the open-phrase fact and whether this leg's engine closes its final at end-of-stream. */
  readonly seamCarry: OpenSeamCarry;
  readonly legFinalsOnlyAtFlush: boolean;
  /** card SEAM-2 (re-review R1, review F2) — false on a long recording or a recovery leg: rows left as today, cuts still logged. */
  readonly seamRepair: boolean;
  /** card STT-FAILOVER — absent unless a second route is configured. */
  readonly failover: RecordingFailover | undefined;
  readonly segmentNotTranscribedDeclared: boolean;
  readonly unheardVoice: boolean;
  readonly terminalErrorSpoken: boolean;
  readonly continuous: boolean;
  readonly stallWatch: StallWatch | undefined; // card NR-448
  flushFinal(askEngine?: boolean, withholdOnTimeout?: boolean): Promise<FlushOutcome>;
  legVoicedBytes(): number;
  noteLegClosed(r: FinalResult): void;
  noteFlushRefused(timedOut: boolean): void;
  reportSilentEmptyFinal(text: string, timedOut: boolean): void;
  emitTerminalFinal(r: Pick<FinalResult, 'text' | 'confidence' | 'language'>, durationMs: number): boolean;
  emit(event: string, payload: unknown): boolean;
}

/** card NR-443 — will the terminal final be preceded by the owed-voice verdict (`orchestrator-terminal.ts`), or (NR-448) replaced by it? */
function owesSpokenLoss(host: FlushEmitHost): boolean {
  return (host.segmentNotTranscribedDeclared && host.unheardVoice && !host.terminalErrorSpoken) || stallUnsaid(host);
}

export async function flushAndEmitFinal(host: FlushEmitHost, isSegment: boolean, durationMs: number): Promise<boolean> {
  host.flushErrored = false; host.flushing = true;
  // card HANGUP-3 — the terminal flush takes HANGUP-2's empty-leg rule (`flushAndCloseLegForSilence`,
  // orchestrator-rollover.ts): a closing leg handed no audio is not asked, so a release within seconds
  // of a segment cut no longer earns 「No audio received」 ⇒ STT_NO_ENGINE_REACHED beside a full row.
  // Segment flushes keep asking (not ruled); a leg whose start was held answers that by itself with an
  // empty result, the vendor never asked (2026-12-26, test/stt-start-on-voice.test.ts). Pinned by test/stt-empty-leg-and-owed-voice.test.ts.
  // card RC-2 — only the TERMINAL flush of an engine that reports a processed position withholds on
  // its cap (`withholdOnTimeout`); a segment flush that refused would end a live long recording.
  let outcome = await host.flushFinal(isSegment || host.legVoicedBytes() > 0, !isSegment && engineBacklogMs(host.engine, host.legFedBytes) !== null); // RC-5a: voice, not bytes
  if (!isSegment && host.failover) outcome = await repeatReleaseFlush(host as unknown as FailoverHost, outcome); // card STT-FAILOVER
  if (!isSegment && owesReleaseRedial(host as unknown as StallHost, outcome)) outcome = await redialAtRelease(host as unknown as StallHost, outcome); // card NR-448; asked first, so the common release gains no microtask turn
  const { result: r, timedOut, refused } = outcome;
  host.flushing = false;
  // card CR-12-D — BEFORE every fence below, because this is a fact about the
  // LEG (how far its audio ran, where its words sat), and a final that is
  // withheld or dropped does not un-feed the audio. `first_word_ms` /
  // `last_word_ms` are absent on every engine but Soniox and on every flush
  // that captured no engine final; `segment-pause.ts` treats absence as its
  // own answer, never as 0.
  host.noteLegClosed(r);
  if (host.terminated || (isSegment && host.terminalizing)) return false;
  // NR-50 — a withheld local flush: NO final of any kind leaves here (an empty
  // one would be read by the phone as the flush-cap placeholder that keeps the
  // preview on screen as the transcript), and the refusal is said on the wire.
  if (refused) { host.noteFlushRefused(timedOut); return false; }
  // no empty final on a flush error — card NR-443: unless the voice it lost is about to be SAID with it. A refusal the
  // engine calls retryable is only a diagnostic to the phone, and no final followed: a press waited out the phone's own
  // 15 s net, a long recording up to its 5 minutes. The terminal final's verdict (owed-voice-verdict.ts) ends both.
  if (host.flushErrored && r.text === '' && (isSegment || !owesSpokenLoss(host))) return false;
  host.reportSilentEmptyFinal(r.text, timedOut);
  // card RT3-B: every final emitted below carries the accumulators out — see
  // `raceFlushFinal`, whose result text IS `getOfflineText()` on every branch
  // but one (timeout + a captured final that CONTAINS it as a prefix, i.e.
  // strictly more). Recording it here rather than at the two emit sites keeps
  // the fact in one place; {@link emitNoEngineTerminalFinal} is its only reader.
  host.accumEmittedByFinal = true; if (r.text !== '') host.sessionProducedText = true; // card EMPTY-1: BEFORE both exits, so one site covers segment and terminal finals alike
  if (!isSegment) return host.emitTerminalFinal(r, durationMs);
  // 🔴 card SEG-3 — the one place a segment's text leaves this class, so the one
  // place a full stop the SPAN produced (not the speaker) can be taken back off
  // on a 'leg' seam. F-2: a 'pause' cut keeps an engine-produced terminator.
  // card SEAM-2 — and, on an engine that closes its final at end-of-stream, the 「not finished」 mark our
  // own cut made it write; the head lower-casing is for a row continuing the previous one (seam-artifact.ts).
  const pauseBeforeMs = host.pauseAccount.pauseBeforeMs();
  const continues = host.seamCarry.continuation(r.text); // before cutRow: it answers for the row BEFORE this one
  const text = !host.seamRepair ? host.seamCarry.untouchedRow(r.text, host.cadence.lastCutReason, host.legFinalsOnlyAtFlush, r.language, r.closing_stop_doubted)
    : host.seamCarry.cutRow(r.text, host.cadence.lastCutReason, host.legFinalsOnlyAtFlush, r.language, host.currentSegmentIdx, r.closing_stop_doubted);
  host.emit('final', {
    text, confidence: r.confidence, language: r.language,
    segment_idx: host.currentSegmentIdx, is_segment: isSegment, duration_ms: durationMs,
    ...(pauseBeforeMs !== null ? { pause_before_ms: pauseBeforeMs } : {}),
    ...continues, ...host.seamCarry.finalField(), // card SEAM-2 — internal: the bridge reads both, the wire never carries them
  });
  return true;
}
