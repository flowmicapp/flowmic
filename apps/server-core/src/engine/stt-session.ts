// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §2 (four-layer robustness — events stt:interim/final/
//     error/engine-status; audio:auto-stopped), §3 (interim=offlineAccum+
//     onlineDraft; stt:level amplitude), §4 (BYOK billing determination)
//   docs/strategy/2026-07-23-relaunch-master-plan.md §2.3 (VAD gating)
//   CLAUDE.md red line: no silent failure
//
// The bridge that implements the SttOrchestrator SEAM (engine/orchestrator.ts)
// on top of the stt/ engine driver. Owns one AudioSession + one VadGate + one
// SttEngineOrchestrator per audio:start..audio:stop run; adapts driver events
// onto whitelisted socket emits; drives stt:level from the VAD amplitude; and
// calls the single recordSttUsage seam (onComplete) exactly once at settle.

import { randomUUID } from 'node:crypto';
import type { SttOrchestrator } from './orchestrator';
import { AudioSession } from '../stt/audio/session';
import { OpusIntake, type AudioPiece } from '../stt/audio/opus-intake';
import { VadGate } from '../stt/vad-gate';
import type { SttEngineOrchestrator } from '../stt/orchestrator-core';
import type { StartInput } from '../stt/orchestrator-types';

// Moved VERBATIM to ./stt-session-pcm.ts (800-line cap — see that file's header).
import { peakSample16 } from './stt-session-pcm';
// Moved under the 800-line cap to ./stt-session-polish.ts (see that file's header).
import { polishWireForFinal, runPolishedFinal, segmentKeepsPreSeg1Contract, type PolishedFinalContext } from './stt-session-polish';
import { OrderedOutbox } from './stt-session-outbox'; // card SEG-1
import { DeliveredSeam } from './stt-session-seam'; // card SEAM-2
import { PolishTimingTally, type PolishClock } from './stt-session-polish-timing'; // card INC-1c
import { PolishSpeculation } from './stt-session-speculation'; // card INC-1f
import { unitPolishFor, type UnitPolish } from './stt-session-units'; // card POL-3
import { resolveByokLlm, type SelectedLlmConfig } from '../compose/llm-config';
import { log } from '../log';
import { engineMessageForLog, errorPlace } from '../obs/no-text';
import { trace, traceEnabled, tracedText } from '../trace/pipeline-trace';
// 🔴 W8-4 — the origin → reason table lives beside this file, not in it; the
// 800-line cap forced the split and the module header says so. `onAutoStopped`
// (moved to ./stt-session-auto-stopped.ts, same cap) is its one caller.
import { onAutoStopped } from './stt-session-auto-stopped';
// Split out for the same reason (file-size cap), and re-exported UNCHANGED so
// every existing importer of these two names — `engine/stt-factory.ts` takes
// `SttEmitter` from here — keeps working without being touched.
import type { SttSessionDeps } from './stt-session-deps';
export type { SttEmitter, SttSessionDeps } from './stt-session-deps';
import { kickDetachedPolish } from './stt-session-detached-polish';
import { kickRefine } from './stt-session-refine';
import { FrameTally } from './stt-session-intake';
import { CoverageReceiptTally } from './stt-session-receipt';
import { reportColdOpenRejection } from './stt-session-cold-open';
import { EngineFailureLatch } from './stt-engine-failure'; // NR-138 item 5 — book 22 §4.10

interface OInterim { text: string; confidence: number; language: string; segment_idx: number; acked_audio_ms?: number; stable_text?: string } // stable_text: card INC-1f, internal only // acked_audio_ms: card RC-2, `stt/engine-backlog.ts`
// `empty_reason` (card EMPTY-1): present ONLY on a terminal final that carries no
// text and whose emptiness nothing else explained. Produced by
// `stt/empty-final-cause.ts`; forwarded verbatim, never re-derived here.
interface OFinal extends OInterim { is_segment: boolean; duration_ms: number; empty_reason?: string; pause_before_ms?: number; seam_open?: true; seam_from?: number } // seam_*: card SEAM-2, internal
interface OError { code: string; message: string; retryable: boolean; unheard_from_ms?: number; sentence_follows?: true } // unheard_from_ms: card RC4-S5 (owed-voice-verdict.ts); sentence_follows: NR-478, internal, never on the wire
import type { StillReady } from '../stt/decode-beat';
import { engineStatusProgress, type EngineStatusPayload as OStatus } from '../stt/engine-session'; // NR-96: the one copy site for the retry fields

const BYTES_PER_MS = 32; // 16 kHz mono s16le

function clamp01(n: unknown): number { const x = Number(n); return Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0; }
function nonNegInt(n: unknown): number { const x = Number(n); return Number.isFinite(x) ? Math.max(0, Math.round(x)) : 0; }
function nonEmpty(s: unknown, fallback: string): string { return typeof s === 'string' && s.length > 0 ? s : fallback; }
function round2(n: number): number { return Math.round(n * 100) / 100; }

/** 2026-09-03 (owner Q2 b, design D7 ①) — the id ONE recording is known by on
 *  the wire: minted once per session, stamped on the terminal `stt:final` and
 *  on the `stt:refined` that follows it, so the phone can put the second
 *  draft on the row the first draft made. Same construction as the trace id
 *  (trace/pipeline-trace.ts newTraceId) with a longer tail: a trace id only
 *  has to be unique within one log, this one has to be unique within a
 *  phone's whole timeline. NOT `request_id`/`entry_id` — those are delivery
 *  ids the phone mints; this one names a recording. */
export function newUtteranceId(): string {
  return randomUUID().replace(/-/g, '').slice(0, 16);
}

export class SttSessionBridge implements SttOrchestrator {
  private readonly session: AudioSession;
  private readonly vad: VadGate;
  private readonly orchestrator: SttEngineOrchestrator;
  private readonly isByok: boolean;
  private readonly gated: boolean;
  private readonly startPromise: Promise<void>;
  /** The seam's `opening` (engine/orchestrator.ts). Offline models only: they alone say `loading` (orchestrator-spawn.ts). */
  opening = false;
  private readonly now: () => number;
  private totalAudioMs = 0; get receivedAudioMs(): number { return this.totalAudioMs; }
  private lastLevelMs = Number.NEGATIVE_INFINITY;
  private billed = false; get settled(): boolean { return this.billed; } // NR-360 — ended by itself, nothing left to discard
  private readonly pieces: OpusIntake; // 04 §3.3-f — base64 PCM or Opus in, PCM out
  private readonly intake = new FrameTally(); // audit F3 — fed vs dropped frames; the counting rule is argued in stt-session-intake.ts
  private readonly receipt = new CoverageReceiptTally(); // card CV-1 — the terminal final's coverage receipt; every rule is in stt-session-receipt.ts
  private readonly failure = new EngineFailureLatch(); // NR-138 item 5 — is this session charged at all (book 22 §4.10)

  private totalBytes = 0;
  private peakSample = 0;
  private disposed = false;
  /** D7 ① — see [[newUtteranceId]]. Fixed for the session's lifetime. */
  private readonly utteranceId = newUtteranceId();
  /**
   * 🔴 D7 ② — "the emitter is closed": the latch the refine emit is gated on,
   * REPLACING the old `this.disposed` check there (the account of why that
   * check ate every normal-path refine is on [[kickRefine]]).
   *
   * It is set by [[dispose]] ONLY when [[finish]] has NOT taken ownership of
   * the teardown — i.e. on the six non-finish dispose paths [[dispose]]'s own
   * header enumerates (grace expiry, a deliberate leave, a same-key
   * supersede, `stopAll`, and the two unpaired-local branches). Every one of
   * those is either "the phone's socket is gone" or "a new utterance began
   * before this one ever produced a terminal final" — and a refine only
   * exists after a terminal final. The normal `finish().finally(dispose)`
   * chain leaves it OPEN: the socket is alive, the phone is waiting, and the
   * frame goes out through the emitter's per-frame `resolveSocket`.
   */
  private emitterClosed = false;
  /** True from the moment [[finish]] is entered. The one bit that tells a
   *  finish-chain `dispose()` apart from a socket-gone `dispose()`. */
  private finishing = false;
  /** D7 ② — the in-flight second pass, held as a field so it is a THING (a
   *  test can await it, a reader can find it) rather than a dangling `void`.
   *  🔴 Deliberately NOT awaited by [[finish]]: audio.handler races finish()
   *  against AUDIO_STOP_FINISH_WATCHDOG_MS (20 s) and a batch re-transcription
   *  of a long utterance can take longer than that, so awaiting it here would
   *  turn every refined utterance into a watchdog-forced dispose. */
  private pendingRefine: Promise<void> | null = null;
  // A2-5 — the two character counts the metering seam now carries
  // ([[SttCharCounts]]). Two counters and not one: they are incremented at two
  // different MOMENTS on purpose — `transcriptChars` when the text is computed,
  // `deliveredChars` inside the emit — so "transcribed but not yet delivered" is a state the pair
  // can express instead of one they average away.
  private transcriptChars = 0;
  private deliveredChars = 0;
  private readonly seamHead = new DeliveredSeam(); // card SEAM-2 — next-row lower-casing judged on the delivered text (stt-session-seam.ts)
  // WP-R4-6: the in-flight polished TERMINAL-final emit (null when polish is off,
  // delivery is detached, or no terminal final has arrived). The terminal final is
  // the LAST event of the run, so awaiting it before settle()/teardown reorders
  // nothing — every interim and soft-segment final was already emitted ahead of it.
  // (Card SEG-1: or is queued ahead of it in [[outbox]], which finish() drains next.)
  private pendingFinal: Promise<void> | null = null;
  // Card SEG-1 — interims, finals and stt:error leave through this, so a
  // soft-segment final held for its polish is never overtaken (stt-session-outbox.ts).
  private readonly outbox = new OrderedOutbox(() => !this.disposed);
  private heldNotice: (() => void) | null = null; // card NR-478 — see [[sayHeldNotice]]
  private readonly polishTiming: PolishTimingTally; // card INC-1c — observation only (stt-session-polish-timing.ts)
  private readonly speculation: PolishSpeculation | null; // card INC-1f — null unless armed (stt-session-speculation.ts)
  private readonly units: UnitPolish | null; // card POL-3 — null unless FLOWMIC_POLISH_STAGES=context arms it (stt-session-units.ts)

  constructor(private readonly deps: SttSessionDeps) {
    this.now = deps.now ?? Date.now;
    this.pieces = new OpusIntake(this.now);
    this.polishTiming = new PolishTimingTally(this.now, deps.onPolishTiming);
    this.speculation = deps.polishSpeculative === true && deps.polish !== undefined && this.polishDelivery() === 'sync'
      ? new PolishSpeculation({ polish: deps.polish, meter: (p, r) => this.meterPolish(p, r), utteranceId: this.utteranceId, pure: (raw, language) => (deps.finalText ? deps.finalText(raw, { isSegment: true, language }) : raw) })
      : null;
    this.units = unitPolishFor(deps);
    this.vad = new VadGate();
    // 🔴 fix-025 retired the per-account ceiling mechanism and fix-027 removed
    // its dep (`SttSessionDeps.hardLimitMs`) — there is no per-account
    // engine-session ceiling any more, so `AudioSession` is always built with
    // its own default (AUDIO_DEFAULTS.hard_limit_ms). The remaining-budget
    // ceiling arrives through `setQuotaBudgetMs`, called from
    // `stt-factory.ts`'s `withQuotaBudget` wrapper around `deps.build`.
    this.session = new AudioSession({ now: this.now });

    // May throw SttConfigMissingError synchronously → propagates out of the sync
    // sttFactory call so the audio handler emits stt:error + fails the ack (#16).
    const built = deps.build(this.session, deps.sourceLang, deps.userId, this.vad);
    this.orchestrator = built.orchestrator;
    this.isByok = built.isByok;
    this.gated = built.gated;

    this.wireEvents();
    this.session.start();
    // card P2-5/WP-1: `target_lang` used to be spread in here conditionally.
    // Deleted along with the `StartInput.target_lang` field it fed — nothing
    // in orchestrator-core.ts ever read it back (see that type's own header).
    const input: StartInput = { language: deps.sourceLang, mode: deps.mode };
    // Engine connect is async; spawn failures already surface via the 'error'
    // handler (→ stt:error). Catch the rejection so a connect failure is never
    // an unhandled promise rejection (fail-loud already happened via emit).
    //
    // 🔴 card K-7 — "already surface via the 'error' handler" is true of EVERY
    // cold-open failure EXCEPT ONE, and the exception used to land here as a
    // bare `.catch(() => undefined)`. See [[onColdOpenRejection]].
    this.startPromise = this.orchestrator.start(input).catch((err: unknown) => this.onColdOpenRejection(err))
      .finally(() => { this.opening = false; });
  }

  /** 🔴 card K-7 — the async cold-open failure nobody was told about. Rule, account and
   *  body moved VERBATIM to `stt-session-cold-open.ts` (800-line cap, card RC-1b); this
   *  wrapper keeps the name the constructor comment above cites. */
  private onColdOpenRejection(err: unknown): void { reportColdOpenRejection(this.deps, err); }

  private wireEvents(): void {
    const o = this.orchestrator;
    o.on('interim', (e: OInterim) => this.speculation?.onInterim(nonNegInt(e.segment_idx), String(e.text ?? ''), e.stable_text, nonEmpty(e.language, this.deps.sourceLang)));
    o.on('interim', (e: OInterim) => this.outbox.emit(() => this.deps.emitter.emit('stt:interim', {
      text: String(e.text ?? ''),
      confidence: clamp01(e.confidence),
      language: nonEmpty(e.language, this.deps.sourceLang),
      segment_idx: nonNegInt(e.segment_idx),
      ...(typeof e.acked_audio_ms === 'number' ? { acked_audio_ms: nonNegInt(e.acked_audio_ms) } : {}),
    })));
    // FINAL path (06 §5): dictionary replace → normalizer → (opt-in) polish, THEN
    // fan-out. The processed text is what mobile + PC + the mobile-driven
    // history:create all see — one text, no raw-vs-processed split brain.
    // `is_segment` gates the normalizer's terminal punctuation (soft-segment
    // finals stay open) AND whether polish runs (WP-R4-6 ③: polish ONLY the
    // utterance-closing final, is_segment=false). Card SEG-1 (2026-10-13): no longer —
    // a soft-segment final that carries words is polished too, except on continuous recordings.
    o.on('final', (e: OFinal) => {
      const isSegment = Boolean(e.is_segment);
      const language = nonEmpty(e.language, this.deps.sourceLang);
      const raw = this.seamHead.head(String(e.text ?? ''), e.seam_from, language); // card SEAM-2
      const pure = this.deps.finalText
        ? this.deps.finalText(raw, { isSegment, language })
        : raw;
      // Trace the ONE comparison that settles "did my dictionary do anything":
      // raw is what the engine said, pure is what the two pure stages made of
      // it. Equal digests ⇒ neither the replacer nor the normalizer touched this
      // sentence, and that is a fact about this utterance rather than an
      // inference from the rule count.
      if (traceEnabled()) {
        const id = this.deps.traceId ?? 'no-session';
        trace('stt.final.raw', id, { is_segment: isSegment, language, ...tracedText(raw) });
        trace('stt.final.pure', id, { is_segment: isSegment, changed: pure !== raw, ...tracedText(pure) });
      }
      // Card EMPTY-1 — the ONE line that answers 「the row vanished, why」 after the
      // fact. It is traced whether or not a reason exists: a terminal final with no
      // text and NO reason is itself the finding (an `stt:error` spoke instead, or a
      // relay stripped the field), and a stage that only prints on the happy path
      // cannot tell those apart from 「the classifier never ran」.
      if (traceEnabled() && !isSegment && pure === '') {
        trace('stt.empty.cause', this.deps.traceId ?? 'no-session',
          { empty_reason: e.empty_reason ?? null, language });
      }
      // A2-5 — counted HERE, at the moment the text exists, and counted for EVERY
      // final including soft-segment ones: "how many characters did this utterance transcribe to in total" is a property of
      // the utterance, not of the last frame of it. Interims are deliberately NOT
      // counted — they are drafts of the same words and adding them would report a
      // number several times larger than anything the user said.
      this.transcriptChars += pure.length;
      if (isSegment && pure.trim() !== '') this.polishTiming.noteSegment(); // card POL-1 — makes the terminal final's stage 'tail'
      const emptyReason = !isSegment && pure === '' && typeof e.empty_reason === 'string' && e.empty_reason !== ''
        ? e.empty_reason
        : undefined;
      const base = {
        confidence: clamp01(e.confidence),
        language,
        segment_idx: nonNegInt(e.segment_idx),
        is_segment: isSegment,
        duration_ms: nonNegInt(e.duration_ms),
        // D7 ① — the TERMINAL final names the recording; soft-segment finals
        // (one row each, book 15 §2.0-c) deliberately do not, so a phone that
        // keys rows on this id cannot attach the second draft to a segment.
        // card CV-1 — the coverage receipt rides the TERMINAL final only, for the same reason `utterance_id` does (stt-session-receipt.ts).
        ...(isSegment ? {} : { utterance_id: this.utteranceId, ...this.receipt.fields({ session: this.session, acceptedFrames: this.intake.fed, droppedFrames: this.intake.dropped, finishing: this.finishing, disposed: this.disposed, echo: this.deps.recovery }) }),
        // Card EMPTY-1 — carried through, not judged here. The orchestrator is the
        // only layer holding the two facts the verdict needs (bytes the feed gate
        // accepted, and whether an `stt:error` already went out on this recording);
        // re-deriving either one from `pure.length` at this seam would be a second
        // opinion about the same question, which is how the two come to disagree.
        ...(emptyReason ? { empty_reason: emptyReason } : {}),
        // Card CR-12-D — forwarded verbatim, never re-derived: the orchestrator
        // holds the only clock this number is meaningful in (`stt/segment-pause.ts`).
        // Absent stays absent — absence is its own answer there, not 0.
        ...(typeof e.pause_before_ms === 'number' ? { pause_before_ms: nonNegInt(e.pause_before_ms) } : {}),
      };
      // 🔴 RT-1, as ruled by the primary owner 2026-08-07 (option (c)). owner's async
      // ruling "show it immediately after transcribing … directly replace the
      // already-displayed text" needs BOTH halves to be a
      // product: show early AND replace late. The replacing half has no safe
      // carrier yet ([[runDetachedPolish]]), and shipping the showing half alone
      // would bill a user for a correction they never receive — a NEW state,
      // worse than today, not a degrade to the status quo.
      //
      // So production stays SYNCHRONOUS and the detached mechanism sits beside
      // it, complete and test-driven, until its activation triple is met. The
      // choice is a dep, not a comment, so a census can enforce it — see
      // [[SttSessionDeps.polishDelivery]] and the tripwire in
      // test/polish-delivery-census.test.ts.
      if (this.deps.polish && !isSegment && this.polishDelivery() === 'sync') {
        // Terminal final + polish ON: run the bounded LLM polish on the PURE
        // two-stage text, THEN emit — so every consumer reads the SAME post-polish
        // text. Tracked so finish()/onAutoStopped await it before settle()/
        // teardown. The .catch is the last-resort guard so an in-flight polish
        // teardown can NEVER surface an uncaught rejection (seam ③).
        this.pendingFinal = this.runPolishedFinal(pure, base).catch((err) => {
          log.error('stt.polish terminal-final emit failed unexpectedly', { error: errorPlace(err) });
        });
      } else if (this.deps.polish && isSegment && this.polishDelivery() === 'sync' && !segmentKeepsPreSeg1Contract(this.deps) && pure.trim() !== '') {
        // 🔴 Card SEG-1 — a soft-segment final that carries words is polished
        // through the SAME path as the terminal one (own budget, same guard, same
        // Smooth→Strict fallback, metered once) and leaves with its own honest
        // signal. Before this it left bare and unmarked, and in realtime it is its
        // OWN row (book 15 §2.0-c), so the user read unpolished text with no mark.
        // Continuous recordings and recovery legs keep the old contract ([[segmentKeepsPreSeg1Contract]]).
        this.polishSegmentFinal(pure, base, e.seam_open === true);
      } else {
        // Interim, empty soft-segment, continuous/recovery soft-segment, polish-OFF, and the detached mode: emit now.
        this.outbox.emit(() => this.emitFinal(pure, { ...base, ...this.polishWireForFinal(isSegment) }));
        // The utterance has SETTLED. Fire-and-forget the second pass — it must
        // never delay, gate or alter the final above (06 §5), which is already
        // delivered and already on the user's screen.
        //
        // 🔴 IT IS KICKED FROM THE TWO PLACES A FINAL IS DELIVERED, not from one
        // place after the branch, and that is the 2026-09-04 change: the pass
        // smooths THE TEXT THE USER HAS. On the sync-polish path that text does
        // not exist yet here — it is the polished string, minted inside
        // [[runPolishedFinal]], which kicks the pass itself once it has emitted.
        // Kicking from a single site above the branch would smooth the PURE text
        // instead, i.e. hand the phone a second draft that silently undoes the
        // correction pass and that no stage of the pipeline ever produced.
        if (!isSegment) this.kickRefine(pure);
      }
      if (!isSegment && this.polishDelivery() === 'detached') this.kickPolish(pure);
    });
    o.on('error', (e: OError) => {
      const code = nonEmpty(e.code, 'STT_NETWORK_DROP');
      this.failure.noteError(code); // NR-138 item 5 — a SPOKEN engine error is a failure fact (the suppressed one below is not)
      const say = (): void => this.deps.emitter.emit('stt:error', {
        code,
        message: nonEmpty(e.message, nonEmpty(e.code, 'STT engine error')),
        retryable: Boolean(e.retryable),
        ...(typeof e.unheard_from_ms === 'number' ? { unheard_from_ms: e.unheard_from_ms } : {}), // card RC4-S5
      });
      if (e.sentence_follows === true) this.heldNotice = say; else this.outbox.emit(() => { this.sayHeldNotice(); say(); });
    });
    // Card ENG-4 (2026-08-15) — a refusal we deliberately do NOT put on the wire
    // (the vendor said "no audio received" about a recording our own gate found
    // no speech in; the honest sentence is the one the empty final already
    // triggers). It is logged rather than dropped: 「不说给用户听」 and
    // 「当作没发生过」 are different things, and only the first one is the fix.
    // ⚠️ This is what a grep for the vendor's own words will hit now, so the
    // ops trail keeps working — the same reason `stt.error emitted` exists.
    o.on('error-suppressed', (e: OError) => log.info('stt.no-voice: vendor refused an empty session', {
      code: e.code,
      message: engineMessageForLog(e.message),
      note: 'our feed gate accepted 0 bytes — the phone says 「没有听到语音」 off the empty final instead',
    }));
    o.on('engine-status', (e: OStatus | StillReady | { provider: string; status: 'loading' }) => {
      if (e.status === 'loading') this.opening = true;
      if (e.status === 'ready' && !('still' in e)) this.failure.noteRecovered(); // NR-138 item 5 — a recovered engine hands the verdict on
      // Card SEG-1 — through the outbox: the phone clears its reconnect chip on any LATER interim
      // (engine_reconnect_state.dart), so a held interim released after this status would hide it.
      this.outbox.emit(() => this.deps.emitter.emit('stt:engine-status', { provider: nonEmpty(e.provider, 'unknown'), status: e.status, ...engineStatusProgress(e) }));
    });
    // 🔴 W8-4: `limit_origin` is READ, and `reason` on this same payload is
    // deliberately NOT. The driver's `reason` is `AudioSession.autoStop`'s own
    // internal literal — hard-coded `'hard_limit'` at `stt/audio/session.ts`
    // `onHardLimit` — so consuming it would move the exact constant this card
    // deletes one layer down and call it 「carrying the value through」.
    // `orchestrator-core.ts` `handleAutoStop` is the ONE producer of this event
    // and stamps `limit_origin` from `session.limitOrigin` on every emit.
    o.on('auto-stopped', (e: { limit_origin?: unknown }) => {
      // Nobody waits for this ending, so an error in it is caught here: an unhandled rejection shuts the relay
      // down for everybody (error-handling.ts `onFatal`). Not billed yet ⇒ the later `dispose()` settles.
      this.onAutoStopped(e?.limit_origin).catch((err: unknown) => {
        log.error('the ending of a recording the relay stopped has failed', { user_id: this.deps.userId, error: errorPlace(err) });
      });
    });
  }

  /** Default `'sync'` — see [[SttSessionDeps.polishDelivery]]. Read through one
   *  accessor so the census has a single literal to police. */
  private polishDelivery(): 'sync' | 'detached' {
    return this.deps.polishDelivery ?? 'sync';
  }

  /**
   * The polish LLM's metering seam — ONE copy, shared by both delivery modes.
   *
   * owner's plan: "meter it exactly as billed when polish completes". Metered on EVERY path the model answered
   * on, including a guard reject: the tokens were spent before we judged the
   * output, so billing records cost, not verdicts. `usage` absent = the provider
   * did not say, and an absent number must not be recorded as a zero (that would
   * read as "ran free").
   *
   * Deliberately not duplicated per mode. Two copies of a billing call is how the
   * numbers drift, and the census in billing-call-sites.test.ts counts FILES —
   * it would not have caught a second copy in here.
   *
   * 🔴 The try/catch is required in `'detached'` (the meter reaches a synchronous
   * node:sqlite write behind a FK with foreign_keys=ON and runs after settle(),
   * inside no caller's frame — an escaped throw reaches installProcessGuards →
   * onFatal → exit). In `'sync'` it is ALSO load-bearing, for a different reason,
   * and this is a defect it FIXES rather than preserves: the pre-RT-1 code set
   * `signal = polishWireSignal(result)` BEFORE calling the meter, so a throwing
   * meter fell into the outer catch, reverted `text` to the pure two-stage
   * string — and emitted it still carrying `polish:'applied'`. A frame that says
   * the polish applied while carrying un-polished text is exactly R11
   * ("every status word must be able to answer 'on what grounds do you say
   * that'"). Now the meter cannot corrupt the
   * signal, and the money loss is named, greppable and carries the user id.
   */
  private meterPolish(polish: { llm: SelectedLlmConfig }, result: { usage?: { tokensIn: number; tokensOut: number } }): void {
    if (!result.usage) return;
    try {
      // 🔴 T7-b: this used to pass `this.isByok` — the STT routing's flag — into
      // the LLM meter. Two different keys were answering one question: a user
      // with a BYOK **STT** key got their platform **LLM** polish tokens waived,
      // because their microphone key excused their token spend. This repo's #1 bug shape
      // (one value answering two questions) — both LLM meter sites derive the flag from the config
      // the call actually spent tokens on (compose: compose/index.ts byok →
      // compose.handler.ts commitLlmUsage; polish: here).
      // 🔴 M4 on top: the judgement is by PROVENANCE (resolveByokLlm over the
      // SelectedLlmConfig snapshotted at audio:start), never by key shape — a
      // platform managed key is metered however many characters it has.
      this.deps.onPolishUsage?.(result.usage.tokensIn, result.usage.tokensOut, resolveByokLlm(polish.llm));
    } catch (err) {
      // Same treatment, and the same reason, as dispose()'s settle() guard:
      // money lost must be greppable, never a thrown stack.
      log.error('llm usage NOT recorded — the polish meter threw', {
        user_id: this.deps.userId,
        delivery: this.polishDelivery(),
        error: errorPlace(err),
      });
    }
  }

  /** Wiring only. The SHIPPED sync polish path moved to `stt-session-polish.ts`
   *  under the 800-line cap; that file's header enumerates every mechanical edit
   *  the move made. `disposed` is handed over as a THUNK so the emit reads it
   *  after the polish answered, not when the pass was kicked; the meter, the emit
   *  and the refine kick stay THIS session's single seams. */
  private runPolishedFinal(pureText: string, base: Parameters<typeof runPolishedFinal>[2]): Promise<void> {
    const clock = this.polishTiming.begin(false); // card INC-1c
    return (this.units?.tail ?? runPolishedFinal)( // card POL-3: the tail carries the earlier rows as context
      this.polishContext(clock, {
        // Card SEG-1 — through the outbox: synchronous when nothing is held, else
        // behind the soft-segment finals still waiting for their polish.
        emitFinal: (text, rest): void => this.outbox.emit(() => this.emitTimed(clock, text, rest)),
        kickRefine: (text): void => this.outbox.emit(() => this.kickRefine(text)),
      }),
      pureText,
      base,
    );
  }

  private polishContext(clock: PolishClock, exits: Pick<PolishedFinalContext, 'emitFinal' | 'kickRefine'>): PolishedFinalContext {
    return {
      clock,
      ...(this.speculation !== null ? { speculation: this.speculation } : {}),
      polish: this.deps.polish!,
      userId: this.deps.userId,
      meter: (p, r): void => this.meterPolish(p, r),
      disposed: (): boolean => this.disposed,
      ...exits,
    };
  }

  /** Card SEG-1 — polish a soft-segment final, holding its place in the outbox so
   *  nothing emitted after it can overtake it. The slot is filled in `finally`
   *  (a no-op when the session was torn down mid-polish), never left open. The
   *  second pass is NOT kicked: it smooths the terminal utterance only. */
  private polishSegmentFinal(pureText: string, base: Parameters<typeof runPolishedFinal>[2], openEnd: boolean): void {
    const fill = this.outbox.reserve();
    const clock = this.polishTiming.begin(true); // card INC-1c — the hold starts here
    if (this.units !== null) return this.units.segment(this.polishContext(clock, { emitFinal: (t, r): void => this.emitTimed(clock, t, r), kickRefine: (): void => undefined }), pureText, base, fill); // card POL-3
    let frame: () => void = () => undefined;
    void runPolishedFinal(
      this.polishContext(clock, {
        emitFinal: (text, rest): void => { frame = (): void => this.emitTimed(clock, text, rest); },
        kickRefine: (): void => undefined,
      }),
      pureText,
      base,
      openEnd, // card SEAM-2
    ).catch((err: unknown) => {
      log.error('stt.polish segment-final emit failed unexpectedly', { error: errorPlace(err) });
    }).finally(() => fill(frame));
  }

  /** Card NR-478 (book 15 §2.0-d, block 2026-12-29) — say the gap notice kept back by `on('error')`, once: directly
   *  before the sentence ([[emitFinal]]) or, when none comes, at the session's end ([[settle]]). */
  private sayHeldNotice(): void { const say = this.heldNotice; this.heldNotice = null; say?.(); }

  /**
   * A2-5 — the ONE place a `stt:final` leaves this bridge, and the ONE place
   * `deliveredChars` moves.
   *
   * 🔴 THE COUNTER IS INSIDE THE EMIT, not beside its two call sites, and that
   * placement is the whole assertion. Beside them, "how many characters did we send out" would be a
   * number maintained by remembering — and the `disposed` early-return one line
   * up in [[runPolishedFinal]] is exactly the branch a person maintaining it by
   * hand forgets, so a torn-down session would report characters it never sent.
   * Counted here, 「delivered」 cannot be true of anything that did not go out.
   *
   * ⚠️ It counts `text`, i.e. what is ON THE FRAME — post-polish, post-pipeline.
   * That is deliberately NOT the same string `transcriptChars` summed, and the
   * gap between them is a measurement rather than a discrepancy.
   */
  private emitFinal(text: string, rest: Record<string, unknown>): void {
    if (rest.is_segment !== true) this.sayHeldNotice(); // card NR-478
    this.deliveredChars += text.length;
    this.failure.noteDelivered(text); // NR-138 item 5 — a usable transcript reached the wire: bill normally
    this.seamHead.noteDelivered(text, rest); // card SEAM-2
    // The last record of the chain, and deliberately here rather than at the two
    // call sites — for the same reason `deliveredChars` is: a `delivered` line
    // emitted beside a call site would be a claim maintained by remembering, and
    // the `disposed` early-return above is precisely the branch that gets
    // forgotten. Inside the emit, "delivered" cannot be traced for anything that
    // did not go out.
    if (traceEnabled()) {
      trace('delivered', this.deps.traceId ?? 'no-session', {
        polish: rest.polish ?? 'applied-or-off',
        polish_reason: rest.polish_reason,
        ...tracedText(text),
      });
    }
    // Card EMPTY-1 invariant, enforced at the ONE exit rather than trusted at the
    // two call sites: `empty_reason` explains an ABSENT transcript, so a frame that
    // carries text may not carry one. A GUARD, not a prediction — the only way here
    // is the polish layer turning an empty string into words, which we do not
    // believe happens; if it ever does, the honest outcome is a final with text and
    // no explanation, never one that says both.
    const wire = { ...rest };
    if (text !== '') delete wire.empty_reason;
    this.deps.emitter.emit('stt:final', { text, ...wire });
  }

  /** Card INC-1c — the polished exit: [[emitFinal]], then the clock reads the wait. */
  private emitTimed(clock: PolishClock, text: string, rest: Record<string, unknown>): void {
    this.emitFinal(text, rest);
    this.polishTiming.emitted(clock, typeof rest.utterance_id === 'string' ? rest.utterance_id : undefined, text.length);
  }

  /** Wiring only — moved to `stt-session-polish.ts` under the 800-line cap
   *  (header there enumerates the edits). */
  private polishWireForFinal(isSegment: boolean): ReturnType<typeof polishWireForFinal> {
    return polishWireForFinal(this.deps, isSegment);
  }

  /** Wiring only. The pass itself — and the whole account of why it computes a
   *  correction and delivers nothing — moved to `stt-session-detached-polish.ts`
   *  under the 800-line cap; that file's header enumerates every mechanical edit
   *  the move made. `this.now` and `this.meterPolish` are handed over so the pass
   *  keeps using THIS session's clock and the SINGLE metering seam. */
  private kickPolish(pureText: string): void {
    kickDetachedPolish(this.deps.polish, pureText, this.now, (p, r) => this.meterPolish(p, r));
  }

  /** Wiring only — the auto-stop ending moved to `stt-session-auto-stopped.ts`
   *  under the 800-line cap (header there enumerates the edits). */
  private onAutoStopped(limitOrigin: unknown): Promise<void> {
    this.polishTiming.noteStop(); // card INC-1c
    this.speculation?.releaseKick(); // card INC-1f
    return onAutoStopped({ receipt: this.receipt, deps: this.deps, orchestrator: this.orchestrator, pendingFinal: () => this.pendingFinal, outbox: this.outbox, vad: this.vad, settle: () => this.settle() }, limitOrigin);
  }

  /** Wiring only — the pass itself, and the account of why it now delivers on
   *  the normal stop path, moved to `stt-session-refine.ts` under the 800-line
   *  cap; that file's header enumerates every mechanical edit. The latch is
   *  handed over as a THUNK so the emit reads it when the batch engine answers,
   *  not when the pass was kicked. */
  private kickRefine(deliveredText: string): void {
    this.pendingRefine = kickRefine(
      {
        refine: this.deps.refine,
        emitter: this.deps.emitter,
        utteranceId: this.utteranceId,
        emitterClosed: (): boolean => this.emitterClosed,
        meter: (llm, result): void => this.meterPolish(llm, result),
        ...(this.deps.traceId !== undefined ? { traceId: this.deps.traceId } : {}),
      },
      deliveredText,
      // 🔴 THE WHOLE UTTERANCE'S AUDIO, not the closing final's `duration_ms`.
      // Card N1-B1b in one line: the floor decides whether THIS RECORDING is
      // long enough to be worth smoothing, and a user who releases two seconds
      // past a soft-segment rollover produced a terminal final of ~2 s while the
      // recording ran for ten minutes. `shouldRefine`'s own doc carries the full
      // account.
      this.totalAudioMs,
    );
  }

  /** SEG-1 (R5) — the live session's contiguous-seq watermark, for the
   *  mobile:reconnect ack (`audio_last_contiguous_seq`). A plain read of
   *  {@link AudioSession}'s own SeqTracker — the SAME tracker hasObserved()
   *  dedupes the ring replay with (orchestrator-core.ts), so the number the
   *  phone trims against and the number the server dedupes against cannot
   *  drift apart. One production reader:
   *  AudioSessionRegistry.peekLastContiguousSeq. */
  get lastContiguousSeq(): number {
    return this.session.seq.lastContiguousSeq;
  }

  /** Card S2-02 — a plain read of {@link AudioSession.quotaDeadlineAt}, the same
   *  field `nextCeiling` arms the hard-limit timer from. One production reader:
   *  the while-streaming `billing:budget` tick (socket/handlers/budget-frames). */
  get quotaDeadlineAt(): number | null { return this.session.quotaDeadlineAt; }
  /** Codex item 4 — the seam's `fedAudioMs` (engine/orchestrator.ts), read straight off the orchestrator. */
  get fedAudioMs(): number { return this.orchestrator.fedAudioMs; }

  pushChunk(seq: number, piece: AudioPiece, tsMs: number): void {
    if (this.disposed) { this.intake.noteBridgeDrop(); return; } // card CV-1: taken off the wire, went nowhere
    const payload = this.pieces.toPcm(seq, piece); // from here on it is PCM, whichever way it travelled
    if (payload === null || payload.length === 0) { this.intake.noteBridgeDrop(); return; }
    this.totalBytes += payload.length;
    const peak = peakSample16(payload);
    if (peak > this.peakSample) this.peakSample = peak;
    this.totalAudioMs += payload.length / BYTES_PER_MS;
    // VAD gate: update state + amplitude + billing BEFORE the orchestrator
    // reads vad.admitChunk; retain earlier speech/padding even if it ends closed.
    this.vad.process(payload);
    this.maybeEmitLevel(tsMs);
    // 🔴 Audit F3 — COUNTED ON THE PIPELINE'S ANSWER, not before asking it. The
    // count used to happen above this line, so a frame that arrived past the
    // terminal fence (or past AudioSession's state guard) was reported to the
    // phone as fed while it went nowhere — and `fed_frames` is what the phone
    // checks before deleting its only copy of the audio.
    this.intake.note(this.orchestrator.pushChunk({ seq, ts_ms: tsMs, payload }), payload.length); // NR-224: bytes for coverage
  }

  private maybeEmitLevel(tsMs: number): void {
    const interval = this.deps.levelIntervalMs ?? 200;
    if (tsMs - this.lastLevelMs < interval) return;
    this.lastLevelMs = tsMs;
    this.deps.emitter.emit('stt:level', { amplitude_db: round2(this.vad.lastAmplitudeDb) });
  }

  async finish(): Promise<void> {
    if (this.disposed) return;
    // D7 ② — from here on a dispose() is the finish chain's own teardown, not
    // a socket-gone teardown; see [[emitterClosed]]. Set BEFORE any await so
    // the watchdog-forced dispose (audio.handler) is classified the same way.
    this.finishing = true;
    this.deps.onStopped?.(this.totalAudioMs);
    this.polishTiming.noteStop(); // card INC-1c — engine_final_ms starts at the release
    this.speculation?.releaseKick(); // card INC-1f — overlaps the engine's closing flush
    // The intake tally (owner 2026-07-27: "is this a mobile-side issue"). `peak` is the
    // loudest PCM16 sample of the whole utterance on a 0..32767 scale: a few
    // hundred is a quiet room's noise floor, an exact 0 across thousands of
    // bytes is a muted/dead capture, and chunks:0 means the phone never sent
    // audio at all. Emitted BEFORE the awaits so it lands even if the flush
    // throws — a diagnostic that only prints on the happy path is no diagnostic.
    // 🔴 2026-09-03 — `gatedMs` is what this line used to print AS `voicedMs`
    // (`vad.sessionMs`: wall time the gate held open, hangover included — the
    // BILLED figure). The real voiced counter was never on the line at all, so a
    // reader comparing 「voicedMs」 to the vendor's 「no audio」 was comparing the
    // wrong pair (trace report 2026-09-03 §4-1). Both are printed now, each under
    // its own name; logs older than this date carry gatedMs under the old key.
    log.info('audio intake', {
      chunks: this.intake.fed,
      bytes: this.totalBytes,
      peak: this.peakSample,
      audioMs: Math.round(this.totalAudioMs),
      gatedMs: Math.round(this.vad.sessionMs),
      voicedMs: Math.round(this.vad.voicedMs),
      gate_closures: this.vad.closures, // card RC-6 — as of this line; the tail closes at vad.finish()
    });
    await this.startPromise;
    await this.orchestrator.stop();
    // WP-R4-6: orchestrator.stop() flushed the terminal final, which (polish ON,
    // delivery 'sync') set pendingFinal synchronously inside its 'final' handler.
    // Await it so the polished stt:final is emitted BEFORE billing/settle and
    // BEFORE the audio handler's .finally(dispose) tears the session down.
    // 🔴 Under `'detached'` this is null and the wait is gone — that IS the async
    // shape, and it is exactly why activating it needs the triple on
    // [[SttSessionDeps.polishDelivery]] rather than a flag flip.
    await this.pendingFinal;
    await this.outbox.drained(); // card SEG-1 — and every held soft-segment final behind it
    this.vad.finish();
    this.settle();
  }

  /** Call the single recordSttUsage seam exactly once. Managed-streaming
   *  sessions bill the GATED session ms (silence excluded); others bill the raw
   *  audio ms. Standalone / BYOK make onComplete a NOOP downstream.
   *  ⚠️ 更正（RC-1b，2026-09-24）：原为上一句「bill the GATED session ms」——that number is the wall time the
   *  gate held open, whether or not any engine was there to hear it (CR-12-E A1: billed 5.50 min, 1:57
   *  transcribed). Managed streaming now bills `min(gate-open ms, audio actually handed to an engine)`:
   *  no engine ⇒ not billed; a ladder replay that re-feeds heard audio ⇒ not billed twice. Book 22 §4.9.
   *
   *  🔴 A2-5 — it now also hands over the two character counts. They are read at
   *  SETTLE and not accumulated by the meter, because settle is the one moment
   *  "this utterance" is over on BOTH endings (`finish()` and `dispose()`), and the
   *  counters are plain fields of this object rather than something a caller has
   *  to remember to pass. A dispose-path settle therefore reports whatever was
   *  transcribed before the teardown — which is the honest number, and the one
   *  that explains a bill for audio the user never saw text for.
   *
   *  A CHARGE THAT FAILS ENDS HERE, on all three endings (`finish()`, `onAutoStopped()`, `dispose()`): an error in
   *  the log that names the account, never a throw. It is one recording's money, and it may not cost anybody else
   *  the relay (book 22 §6; relay 0.5.11 went down on the auto-stop ending, 2026-12-24). The hold is already back
   *  (`stt-session-allowance.ts` `settle`). */
  private settle(): void {
    this.sayHeldNotice(); // card NR-478: no sentence came after all, or the session is torn down before it
    if (this.billed) return;
    this.billed = true;
    const durationMs = this.gated ? Math.min(this.vad.sessionMs, this.orchestrator.uniqueFedAudioMs) : this.totalAudioMs; // card RC-1b; Codex item 5: UNIQUE fed audio (book 22 §4.9 correction)
    const chars = { transcript: this.transcriptChars, delivered: this.deliveredChars };
    // NR-138 item 5 (book 22 §4.10) — an engine failure with no usable transcript settles UNCHARGED: the fact goes
    // down the seam and every layer below obeys it (hold released, no increment, no claim). Passed only when present.
    const failure = this.failure.verdict();
    const ms = Math.max(0, Math.round(durationMs));
    try {
      if (failure) this.deps.onComplete(ms, this.isByok, chars, failure);
      else this.deps.onComplete(ms, this.isByok, chars, undefined, { uniqueMs: this.intake.fedBytes / BYTES_PER_MS }); // NR-224
    } catch (err) {
      // "or only in part": without an operation the meter makes several writes that no transaction holds together.
      log.error('stt usage NOT recorded, or only in part — the meter threw', { user_id: this.deps.userId, ms, error: errorPlace(err) });
    }
  }

  /** NR-138 item 5 — the relay gave up on [[finish]] (its watchdog fired, or it rejected): an engine-failure fact,
   *  noted by `socket/handlers/audio.handler.ts` BEFORE it disposes, so the dispose-path settle reads it. */
  noteFinishFailure(kind: 'finish_watchdog' | 'finish_failed'): void { this.failure.noteFinishFailure(kind); }

  /**
   * Tear down without emitting further events — and SETTLE.
   *
   * W1.5-P1a. `settle()` used to hang off `finish()` and `onAutoStopped()` only,
   * i.e. off the two CLEAN endings. Every unclean ending tore the engine down
   * having billed nothing, although the audio had already been streamed to the
   * vendor and the vendor had already been paid for it. SIX production paths
   * reach here without a `finish()` — enumerated from the callers, not recalled:
   *   · audio-registry.ts `beginGrace` expiry timer → `dispose(key)`
   *     — the phone dropped and never came back inside the grace window;
   *   · audio-registry.ts `expireGraceNow()` → `dispose(key)`
   *     — the user backed out of the instance list (bootstrap.ts, on a
   *       deliberate leave). The MOST FREQUENT non-stop ending, not an edge;
   *   · audio-registry.ts `put()` → `dispose(key)`
   *     — a new audio:start supersedes the previous utterance on the same key;
   *   · audio-registry.ts `stopAll()` → `dispose(key)`
   *     — SIGTERM / fatal shutdown, so every deploy flushes in-flight sessions;
   *   · audio.handler.ts `audio:start` local branch — supersede, unpaired;
   *   · audio.handler.ts `disconnect` local branch.
   * 🔴 An earlier version of this comment listed FOUR and called them verified.
   * Two were missing, and both are ones the seam catches anyway — which is the
   * argument for the seam, stated by its own counterexample: patching call
   * sites is how the fifth and sixth get missed. What is billable is the
   * consumption, not the tidiness of the goodbye.
   *
   * ORDER IS LOAD-BEARING, and it is the reverse of the obvious one. Teardown
   * runs FIRST and `settle()` LAST, and `settle()` never throws:
   * `deps.onComplete` reaches a SYNCHRONOUS node:sqlite write
   * (usage.repo increment; usage_records.user_id is a FK and foreign_keys=ON),
   * so it can throw on a deleted account, SQLITE_BUSY or disk I/O. `finish()`
   * has a caller that catches (audio.handler `finish().catch(...)`). This one
   * does not (nor had the auto-stop ending, which this comment used to deny):
   * three of the six paths above come from a bare `setTimeout` or a shutdown loop, where an
   * uncaught throw is FATAL — error-handling.ts `onFatal` closes the process
   * and exits non-zero. Unbillable audio must never be able to take the relay
   * down, strand a vendor websocket, or eat the owed `pc:mobile-left`.
   *
   * It cannot double-CALL the meter: `settle()` latches on `billed`, so the
   * ordinary `finish()` → `.finally(dispose)` chain settles once.
   * ⚠️ That latch guards CALLS, not MILLISECONDS — see the two accounts in
   * docs/archive/strategy/2026-08-06-w15-copy-and-artifacts-ledger.md §6: a reconnect
   * replays the phone's ring buffer and those ms are counted again, and
   * `totalAudioMs`/`vad.sessionMs` measure what the phone OFFERED us, not what
   * the vendor received. Both predate this change and both are worse on this
   * path than on `finish()`, because this is the drop path. Do not read the
   * sentence above as 「the number is right」 — it only says the seam fires once.
   *
   * It does not invent a bill: `recordSttUsage` already drops standalone, BYOK
   * and `duration_ms <= 0` (all three pinned in managed-default-billing.test.ts).
   * That guard lives at the meter and this path deliberately does not grow a
   * second copy of it.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pieces.close();
    // D7 ② — close the refine emitter ONLY on the non-finish paths above (the
    // socket is gone, or the utterance was superseded before it ever had a
    // terminal final). After finish() the socket is alive and the pending
    // second pass is still owed to the phone — see [[emitterClosed]].
    if (!this.finishing) this.emitterClosed = true;
    this.speculation?.dispose(); // card INC-1f — cancel background pieces, use none
    // An unclean ending is the ONLY billing path with no `audio intake` line,
    // i.e. the only one that could produce a disputed charge with no evidence
    // of what it charged for. Decided before settle() moves the latch.
    const unclean = !this.billed;
    void this.orchestrator.close();
    if (this.session.state !== 'closed') {
      try { this.session.finalize(); } catch (err) { console.error('[SttSessionBridge] session.finalize error:', errorPlace(err)); }
    }
    this.vad.finish();
    if (unclean) {
      log.info('audio intake (torn down without a stop — billed on the dispose path)', {
        chunks: this.intake.fed,
        bytes: this.totalBytes,
        peak: this.peakSample,
        audioMs: Math.round(this.totalAudioMs),
        gatedMs: Math.round(this.vad.sessionMs), // same pair, same names as the `finish()` line above
        voicedMs: Math.round(this.vad.voicedMs),
        gate_closures: this.vad.closures, // card RC-6
      });
    }
    // Book 22 §4.10 item 4 (MAIN extension 2026-10-01): torn down while the relay shuts down ⇒ the relay cut it off.
    if (!this.billed) this.failure.noteTeardown();
    this.settle(); // catches its own error: see ORDER above
  }
}
